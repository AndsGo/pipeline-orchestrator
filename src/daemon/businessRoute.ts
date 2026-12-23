import { asksToCreateReq, asksToCreateTicket, DRAFT_FROM_CHAT, isReqPoolQuery, type Command } from '../commands.js';
import { outputCards, type CardAction } from '../feishu/card.js';
import { cleanDisplayTitle, QUOTE_MARK, runByCard, sanitizeUserDisplayText, stripQuote, type LastRun } from '../followup.js';
import { markOutputEscalated, readOutputRecord } from '../output/records.js';
import { mentionedProject, resolveProject, type Project } from '../projects.js';
import { findMatchingShortcut, loadProjectShortcuts } from '../shortcuts.js';
import { readSticky } from '../sticky.js';
import { getThread, type ThreadRec } from '../threads.js';
import { handleBug } from './bugFlow.js';
import { isExplicitMutationRequest } from './adhoc.js';
import type { DaemonContext } from './context.js';
import { startReq } from './reqFlow.js';

/**
 * 面向非技术业务人员的零模型确定性路由（默认开启，PIPELINE_DEFAULT_ROUTE=classify 时回退旧 17 分类器）：
 * - 自然语言永不静默建 BUG / REQ / 开发工单，避免误建单与锁死话题；
 * - 专属单据话题（已由 /req、/bug、/new 显式创建）各回各家；
 * - 快捷任务（shortcuts.json）0ms 秒回；
 * - 无引用附件的纯寒暄/用法咨询 0ms 秒回「本群助手能力引导卡」；
 * - 其余一切自然语言（含引用报错截图提问）：在问答话题或引用结果卡时续聊（followup），主线直接按 /run 诊断解答。
 */

export function isDefaultRunRouteEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.PIPELINE_DEFAULT_ROUTE?.trim().toLowerCase() !== 'classify';
}

const PURE_GREETING_RE = /^(?:hello|hi|hey|你好|您好|嗨|哈喽|在吗|在不在|有人吗|帮助|怎么用|如何使用|你能做什么|你会做什么|功能|菜单)[!！?？。，,\s]*$/i;

/** 仅当无引用消息、无图片/文件附件且整句只是打招呼或问怎么用时，才算纯寒暄 */
export function isPureGreetingOrHelp(rawText: string, attachments?: string[]): boolean {
  if (attachments && attachments.length > 0) return false;
  if (rawText.includes(QUOTE_MARK) || /\[(?:图片|文件)已保存：/.test(rawText)) return false;
  return PURE_GREETING_RE.test(rawText.trim());
}

export function composeBusinessGuide(project: Project | null): string {
  const shortcuts = project ? loadProjectShortcuts(project.repo).filter((s) => s.enabled !== false) : [];
  const lines = [
    `👋 你好！我是${project ? ` **${project.alias}** ` : '本群'}业务诊断与数据小助手，**不用记复杂命令，直接 @我 说话即可**：`,
    '',
    '• **日常查数 / 报错排查**：直接描述问题，或**引用报错消息 + 商品/任务编码（如 ALJxxxxxx）** @我，我会先帮你查库定位原因和处理方式。',
    ...(shortcuts.length
      ? [`• **已开通秒回快捷任务**：${shortcuts.map((s) => `「${s.title}」`).join('、')}（直接说就行，几秒出表）。`]
      : []),
    '• **需要改系统或修故障**：排查完确认需要研发介入时，直接点结果卡片下方的 **「📝 转产品需求」** 或 **「🐞 报系统故障」** 按钮即可（研发/负责人也可直接用 `/req`、`/bug`、`/new`）。',
  ];
  return lines.join('\n');
}

export interface DeterministicRouteInput {
  text: string;
  chatId: string;
  rootId?: string;
  inThread?: boolean;
  quotedMessageId?: string;
  attachments?: string[];
  th: ThreadRec | null;
  projects: Project[];
  defaultProject: string;
  mainChatId: string;
}

export type DeterministicRouteOutcome =
  | { kind: 'guide'; project: Project | null; message: string }
  | { kind: 'command'; command: Command; reason: string };

export function routeBusinessMessage(input: DeterministicRouteInput): DeterministicRouteOutcome {
  const { text, chatId, rootId, inThread, quotedMessageId, attachments, th, projects, defaultProject, mainChatId } = input;
  const own = stripQuote(text);

  // 1. 显式建立的专属话题：各回各家
  if (th?.bug) {
    return { kind: 'command', command: { kind: 'bug', project: th.project, text }, reason: `专属故障话题 ${th.bug}` };
  }
  if (th?.ticket) {
    return { kind: 'command', command: { kind: 'note', ticket: th.ticket, text }, reason: `专属工单话题 ${th.ticket}` };
  }
  if (th?.req) {
    return { kind: 'command', command: { kind: 'followup', text }, reason: `专属需求话题 ${th.req}` };
  }

  // 解析当前消息最可能归属的项目
  const boundProject = projects.find((p) => p.chatId === chatId && chatId !== mainChatId) ?? null;
  const stickyProject = readSticky(chatId, projects);
  const named = mentionedProject(projects, text);
  const quotedCardRun = quotedMessageId ? runByCard(quotedMessageId) : null;
  const rootCardRun = inThread && rootId ? runByCard(rootId) : null;
  const preferredAlias =
    (named?.exact ? named.project.alias : undefined) ??
    quotedCardRun?.project ??
    th?.project ??
    th?.run?.project ??
    rootCardRun?.project ??
    boundProject?.alias ??
    stickyProject?.alias ??
    defaultProject;
  const preferredProject = resolveProject(projects, preferredAlias);

  // 2. 项目固化快捷任务（0ms 直达脚本）
  const hitShortcut = findMatchingShortcut(projects, text, preferredAlias);
  if (hitShortcut) {
    return {
      kind: 'command',
      command: { kind: 'run', project: hitShortcut.project.alias, text },
      reason: `快捷任务 ${hitShortcut.project.alias}/${hitShortcut.spec.id}`,
    };
  }

  // 2.5 纯查询「需求池里有哪些需求 / 未完成的需求」（无附件与引用截图时 0ms 直达 /pool，避免跑慢模型或误建 REQ）
  if (!attachments?.length && !text.includes(QUOTE_MARK) && !/\[(?:图片|文件)已保存：/.test(text) && isReqPoolQuery(own)) {
    return { kind: 'command', command: { kind: 'pool' }, reason: '需求池与待办需求查询' };
  }

  // 3. 用户在对话中明确说出「整理成需求进需求池」或「按刚才聊的建单」
  if (asksToCreateReq(own)) {
    return { kind: 'command', command: { kind: 'req', project: preferredProject?.alias, text }, reason: '明确口头转需求池' };
  }
  if (asksToCreateTicket(own)) {
    return { kind: 'command', command: { kind: 'new', repo: preferredProject?.alias, requirement: DRAFT_FROM_CHAT }, reason: '明确口头按对话建工单' };
  }

  // 4. 无引用材料的纯打招呼/问用法 → 秒回能力引导
  if (isPureGreetingOrHelp(text, attachments)) {
    return { kind: 'guide', project: preferredProject, message: composeBusinessGuide(preferredProject) };
  }

  // 5. 引用了之前的结果卡 → 精确续那张卡对应的会话
  if (quotedMessageId && quotedCardRun) {
    return {
      kind: 'command',
      command: { kind: 'followup', text: own || '继续', quotedMessageId },
      reason: `引用结果卡续聊（${quotedCardRun.project}）`,
    };
  }

  // 6. 位于已有问答话题内 → 点名其他项目时切项目新开会话，否则自动续聊；主线直接发言 → 默认开干净的新 /run 诊断
  const sideEffect = isExplicitMutationRequest(own) ? true : undefined;
  const threadProject = th?.run?.project ?? rootCardRun?.project;
  if (th?.run || rootCardRun) {
    if (named?.exact && threadProject && named.project.alias !== threadProject) {
      return {
        kind: 'command',
        command: { kind: 'run', project: named.project.alias, text, ...(sideEffect ? { sideEffect } : {}) },
        reason: `问答话题点名切换项目 ${threadProject} → ${named.project.alias}`,
      };
    }
    return {
      kind: 'command',
      command: { kind: 'followup', text: text.replace(/^\/(?:re|run)\s*/i, '').trim() || '继续', ...(sideEffect ? { sideEffect } : {}) },
      reason: '问答话题自动续聊',
    };
  }

  return {
    kind: 'command',
    command: { kind: 'run', ...(named?.exact ? { project: named.project.alias } : {}), text, ...(sideEffect ? { sideEffect } : {}) },
    reason: '默认路由 /run 诊断',
  };
}

/** 处理结果卡底部的「📝 转产品需求 / 🐞 报系统故障」一键升级按钮（立即返回卡片更新，后台开专属新话题跟进，不锁死原问答话题） */
export async function handleOutputEscalation(
  ctx: DaemonContext,
  value: CardAction,
  operator: string | undefined,
  context?: { chatId?: string; messageId?: string },
): Promise<Record<string, unknown> | 'failed' | 'denied'> {
  if (!operator || operator === 'unknown' || (value.target !== 'req' && value.target !== 'bug')) return 'denied';
  const record = readOutputRecord(value.key);
  if (!record || record.stage !== 'answer' || !record.chatId || !record.messageId) return 'denied';
  if (record.chatId !== context?.chatId || record.messageId !== context?.messageId) return 'denied';
  if (record.escalatedTo) {
    return outputCards(record, record.level)[0];
  }

  const label = value.target === 'req' ? '产品需求（已在专属话题跟进）' : '系统故障（已在专属话题跟进）';
  const updated = markOutputEscalated(record.id, label);

  const cardRun: LastRun | null = runByCard(record.messageId) ?? (record.rootId ? getThread(record.rootId)?.run ?? null : null);
  const cleanQuestion = cardRun ? sanitizeUserDisplayText(cardRun.command) : cleanDisplayTitle(record.title);
  const composed = [
    `【由问答诊断升级】`,
    `原始问题：${cleanQuestion}`,
    ...(record.summary ? [`初步诊断结论：${record.summary}`] : []),
    ...(record.risks.length ? [`风险与注意点：${record.risks.join('；')}`] : []),
  ].join('\n');

  const targetChatId = record.chatId;
  if (value.target === 'req') {
    void startReq(ctx, composed, operator, targetChatId, record.project).catch((e: Error) => {
      ctx.log(`结果卡转需求失败：${e.message}`);
      void ctx.port.notify('需求', `转产品需求失败：${e.message.slice(0, 160)}`, { chatId: targetChatId, rootId: record.rootId });
    });
  } else {
    void handleBug(ctx, composed, operator, targetChatId, { project: record.project }).catch((e: Error) => {
      ctx.log(`结果卡转故障失败：${e.message}`);
      void ctx.port.notify('故障', `转系统故障失败：${e.message.slice(0, 160)}`, { chatId: targetChatId, rootId: record.rootId });
    });
  }

  return outputCards(updated, updated.level)[0];
}
