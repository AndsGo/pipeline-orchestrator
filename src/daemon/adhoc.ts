import { atText, isFeishuUserOpenId } from '../feishu/card.js';
import { DROPPED } from '../feishu/port.js';
import { checkRbacPreFlight } from '../rbac/guard.js';
import {
  describeLastRun,
  readInterruptedRunFor,
  readLastRunFor,
  runByCard,
  stripQuote,
} from '../followup.js';
import { listOutputRecords } from '../output/records.js';
import { type ChatRef, chatIdOf, outputMatchesOrigin, rootIdOf } from '../ports.js';
import { isProgressCardEnabled } from '../progress.js';
import { describeProjects, resolveProject } from '../projects.js';
import { composeInterviewPrompt, listReqs } from '../requirements.js';
import { executeShortcut, findProjectShortcut } from '../shortcuts.js';
import { getThread, sessionFresh, THREAD_SESSION_MAX_TOOL_TURNS } from '../threads.js';
import { isContinuePreviousRequest } from './businessRoute.js';
import type { DaemonContext } from './context.js';
import {
  buildRolloverPrompt,
  isBusinessAudience,
  isExplicitMutationRequest,
} from './promptAssembly.js';
import { requirementForThread } from './reqFlow.js';
import { execAdhoc } from './runOrchestrator.js';

export {
  buildRolloverPrompt,
  compactSheetNote,
  composeAdhocPrompt,
  composeBusinessDiagnosticGuard,
  composeMaxTurnsRescuePrompt,
  extractMeaningfulTextClues,
  formatBusinessRunFailure,
  hasSavedImages,
  isBusinessAudience,
  isContextMissingAskBack,
  isContextOverflowError,
  isExplicitMutationRequest,
  isExplicitScopeOrExportRequest,
  isMaxTurnsExhausted,
  isMetaChitchatQuery,
  stripImageDirectivesForTextFallback,
  type ComposeAdhocPromptParams,
} from './promptAssembly.js';
export { draftRequirementFromChat, execAdhoc, type ExecAdhocOptions } from './runOrchestrator.js';

/** 续聊：把答复接回上一次单次执行——优先 --resume 真续会话，失败降级拼接（见 followup.ts 头注） */
const requirementFollowups = new Map<string, Promise<void>>();

export async function runFollowup(ctx: DaemonContext, reply: string, chat?: ChatRef, quotedMessageId?: string, requester?: string, sourceMessageId?: string): Promise<void> {
  const req = requirementForThread(rootIdOf(chat));
  if (!req) return runFollowupOnce(ctx, reply, chat, quotedMessageId, requester, sourceMessageId);
  const previous = requirementFollowups.get(req.id) ?? Promise.resolve();
  const next = previous.catch(() => {}).then(() => runFollowupOnce(ctx, reply, chat, quotedMessageId, requester, sourceMessageId));
  requirementFollowups.set(req.id, next);
  try { await next; }
  finally { if (requirementFollowups.get(req.id) === next) requirementFollowups.delete(req.id); }
}

async function runFollowupOnce(ctx: DaemonContext, reply: string, chat?: ChatRef, quotedMessageId?: string, requester?: string, sourceMessageId?: string): Promise<void> {
  const { port, projects, cfg, log } = ctx;
  const chatId = chatIdOf(chat);
  const rootId = rootIdOf(chat);
  const sourceMessageIds = [sourceMessageId, quotedMessageId].filter((id): id is string => Boolean(id?.trim()));
  if (/^(?:展开(?:依据|详情)?|查看(?:依据|详情)|给开发看|专业(?:版|模式)?|简洁(?:版|显示)?|简单说)[。！!\s]*$/.test(stripQuote(reply).trim())) {
    const records = listOutputRecords().filter((r) => outputMatchesOrigin(r, chat) && ['answer', 'intake'].includes(r.stage));
    const lastOutput = quotedMessageId ? records.find((r) => r.messageId === quotedMessageId) : records[0];
    if (lastOutput) {
      let displayed = false;
      try { displayed = port.showOutput ? await port.showOutput(lastOutput.id, /简洁|简单说/.test(reply) ? 'concise' : 'professional', chat) : false; }
      catch (e) { log(`展示已保存结果失败：${(e as Error).message}`); }
      if (!displayed) await port.notify('执行', '展开失败，原卡已保留，请稍后重试。', chat);
      return;
    }
    await port.notify('执行', '没有找到本话题可展开的已保存结果，请在原结果卡上点击展开依据。', chat);
    return;
  }
  const byCard = runByCard(quotedMessageId);
  if (byCard) log(`按引用的结果卡续会话：${describeLastRun(byCard)}（项目 ${byCard.project}）`);
  const th = getThread(rootId);
  const requirement = requirementForThread(rootId);
  if (requirement && ['梳理中', '待确认'].includes(requirement.status) &&
      (!th?.run || !sessionFresh(th) || requirement.processing === '整理失败')) {
    if (requirement.processing === '整理中') {
      await port.notify(requirement.id, '正在整理，完成后可在这里 @我 继续补充。', chat);
      return;
    }
    const project = resolveProject(projects, requirement.project);
    if (!project) {
      await port.notify(requirement.id, '需求所属项目当前不可用，请先恢复项目配置。', chat);
      return;
    }
    await execAdhoc(ctx, project, reply, `${composeInterviewPrompt(requirement, { openReqs: listReqs() })}\n\n本次补充：${reply}`, [], 0, { chat, requester: requester ?? requirement.requester });
    return;
  }
  if (th?.req && !th.run && !byCard) {
    await port.notify('需求', `${th.req} 的第一轮还在整理，结果出来后再 @我 说这句。`, chat);
    return;
  }
  const interrupted = !quotedMessageId ? readInterruptedRunFor(chatId, rootId) : null;
  const preferInterrupted = Boolean(interrupted && isContinuePreviousRequest(stripQuote(reply)));
  let last = byCard ?? (preferInterrupted ? interrupted : null) ?? th?.run ?? runByCard(rootId) ?? interrupted ?? readLastRunFor(chatId);
  const expiredInThread = !!(th?.run && last === th.run && !sessionFresh(th));
  if (expiredInThread && !last?.execution) {
    log(`话题会话到期且缺少执行配置记录（${th!.turns} 轮，最近 ${th!.lastAt}），等待用户显式新建`);
    await port.notify('执行', '原会话已超过续聊期限且缺少执行配置记录。请用 /run 发起新会话；不会根据当前默认值猜测配置。', chat);
    return;
  }
  if (!last) {
    const stale = readLastRunFor(chatId, Date.now(), Number.POSITIVE_INFINITY);
    if (!stale) {
      await port.notify('执行', '最近没有可继续的单次执行记录。直接用 /run 重新说清要做的事即可。', chat);
      return;
    }
    const CONT = '接着它';
    const pick = await port.chooseOption(
      '执行',
      `最近 24 小时内没有可继续的单次执行；再往前一次是 ${describeLastRun(stale)}（项目 ${stale.project}）。你的这句要接在它后面吗？\n> ${reply.slice(0, 120)}`,
      [CONT, '不是，我重新 /run'],
      chat,
    );
    if (pick === DROPPED) return;
    if (pick !== CONT) {
      await port.notify('执行', '好，那请用 /run 把要做的事连同背景一起说清，我从头开始。', chat);
      return;
    }
    last = stale;
  }
  const project = resolveProject(projects, last.project) ?? resolveProject(projects, cfg.defaultProject);
  if (!project) {
    await port.notify('执行', `无法确定项目（可用：${describeProjects(projects)}）`, chat);
    return;
  }
  if (!requirement) {
    if (isBusinessAudience(project.repo) && isExplicitMutationRequest(stripQuote(reply))) {
      log(`续聊业务只读模式拦截变更请求：${stripQuote(reply).slice(0, 80)}`);
      await port.notify('执行', '当前为业务只读助手，不支持在聊天里直接执行部署、发布或线上变更操作；如需运维或上线处理请联系技术负责人。', chat);
      return;
    }
    const shortcut = findProjectShortcut(project, reply);
    const rbacGate = checkRbacPreFlight({
      sender: requester ?? 'unknown',
      cmdKind: 'followup',
      project,
      text: reply,
      isShortcut: Boolean(shortcut),
    });
    if (rbacGate.auditWarning) {
      log(`  [RBAC 影子审计] sender=${requester ?? 'unknown'} role=${rbacGate.principal.role} stage=${rbacGate.stage} rule=${rbacGate.rule}`);
    }
    if (!rbacGate.allowed) {
      log(`  [RBAC 拦截] sender=${requester ?? 'unknown'} role=${rbacGate.principal.role} stage=${rbacGate.stage} rule=${rbacGate.rule}`);
      const mention = isFeishuUserOpenId(requester) ? `${atText(requester)} ` : '';
      await port.notify('权限', `${mention}${rbacGate.userMessage}`, chat);
      return;
    }
    if (shortcut) {
      log(`续聊命中项目快捷任务 ${project.alias}/${shortcut.id}`);
      await executeShortcut(ctx, project, shortcut, { commandText: reply, chat, prev: last, requester, sourceMessageIds });
      return;
    }
  }
  const origin = last.origin ?? last.command;
  const heavyNonThreadRun = !requirement && !last.interrupted && !expiredInThread && (last.toolTurns ?? 0) >= THREAD_SESSION_MAX_TOOL_TURNS && Boolean(last.execution);
  if (expiredInThread || heavyNonThreadRun) {
    const reason = expiredInThread
      ? `已满 ${th!.turns} 轮对话 / 累计 ${th!.toolTurns ?? th!.run?.toolTurns ?? 0} 轮工具调用，最近 ${th!.lastAt}`
      : `上轮单次消耗 ${last.toolTurns} 轮工具调用`;
    log(`话题会话自动轮转（${reason}）on ${project.alias}：沿用原执行配置与绑定表开启新会话`);
    await execAdhoc(ctx, project, reply, buildRolloverPrompt(reply, th, last), [], last.chain + 1, { origin, chat, prev: last, requester, sourceMessageIds });
    return;
  }
  log(`续聊（第 ${last.chain + 1} 轮${last.sessionId ? '，resume' : '，拼接'}）on ${project.alias}: ${stripQuote(reply).slice(0, 80)}`);
  if (!rootIdOf(chat) && (!port.startProgress || !isProgressCardEnabled())) await port.notify('执行', `接着上次 ${describeLastRun(last)} 继续…`, chat);
  if (last.sessionId) {
    await execAdhoc(ctx, project, reply, reply, [], last.chain + 1, { resumeSessionId: last.sessionId, origin, chat, prev: last, requester, sourceMessageIds });
    return;
  }
  if (last.execution) {
    await execAdhoc(ctx, project, reply, buildRolloverPrompt(reply, th, last), [], last.chain + 1, { origin, chat, prev: last, requester, sourceMessageIds });
    return;
  }
  await port.notify('执行', '原会话缺少可恢复的 session ID。请用 /run 发起新会话。', chat);
}
