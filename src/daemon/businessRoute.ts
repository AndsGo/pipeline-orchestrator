import { asksToCreateReq, asksToCreateTicket, DRAFT_FROM_CHAT, isReqPoolQuery, type Command } from '../commands.js';
import { outputCards, type CardAction } from '../feishu/card.js';
import {
  cleanDisplayTitle,
  INTERRUPTED_RUN_TTL_MS,
  QUOTE_MARK,
  readChatLastRun,
  readInterruptedRunFor,
  runByCard,
  sanitizeUserDisplayText,
  stripQuote,
  THREAD_LOOKBACK_MARK,
  type LastRun,
} from '../followup.js';
import { markOutputEscalated, markOutputReqOptionEscalated, readOutputRecord } from '../output/records.js';
import { mentionedProject, resolveProject, type Project } from '../projects.js';
import { findMatchingShortcut, loadProjectShortcuts } from '../shortcuts.js';
import { readSticky } from '../sticky.js';
import { getThread, type ThreadRec } from '../threads.js';
import { handleBug } from './bugFlow.js';
import { isExplicitMutationRequest } from './adhoc.js';
import type { DaemonContext } from './context.js';
import { readRbacConfiguration, resolvePrincipal } from '../rbac/policy.js';
import { appendRbacAudit } from '../rbac/guard.js';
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

/** 主线无引用指代追问的短窗口（15 分钟内紧接着机器人主线回答追问「这个商品怎么刊登」自动接回上下文） */
export const MAIN_CHAT_REFERENTIAL_TTL_MS = 15 * 60 * 1000;

const EXPLICIT_ENTITY_CODE_RE = /\b(?:AL[A-Z]\d{4,}|SKU[-_:\s]*[A-Z0-9]{4,}|SPU[-_:\s]*[A-Z0-9]{4,}|(?:OP|LS|NV|REQ|BUG)-\d+|\d{10,20})\b/i;

const CONTINUE_PREVIOUS_RE = /^(?:继续|接着(?:查|说|看|跑|办|分析)?|继续(?:查|说|看|跑|分析|排查)|继续刚(?:才)?(?:未|为|没)?(?:完成|完结|说完|查完)的?(?:回复|查询|分析|排查|内容|问题)?[\s\S]{0,24}|把刚(?:才)?(?:未|为|没)?(?:完成|完结|说完|查完)的[\s\S]{0,24}|(?:群里|本群)?(?:上面|楼上|刚才|刚刚|前面|上一条|上条)(?:那条|那个|的)?(?:未|为|没)(?:有)?(?:完成|完结|说完|查完|跑完)的?(?:回复|查询|分析|排查|内容|问题)?[，,\s]*(?:请|麻烦|帮我)?(?:继续|接着(?:查|说|办|跑|分析)?|补完|说完)[\s\S]{0,16}|查影响面[\s\S]{0,20}|导出同批清单[\s\S]{0,20})[!！?？。，,\s]*$/i;

/** 识别「继续 / 继续刚未完成的回复 / 查影响面」等显式承接上一轮的简短指令 */
export function isContinuePreviousRequest(rawText: string): boolean {
  const t = rawText.trim();
  if (!t || EXPLICIT_ENTITY_CODE_RE.test(t)) return false;
  return CONTINUE_PREVIOUS_RE.test(t);
}

/** 识别主线短窗口内缺独立主语、明确指代刚讨论对象的追问（如「如果想要让这个商品可以刊登，需要在系统中怎么做？」） */
export function isMainChatReferentialFollowup(rawText: string): boolean {
  const t = rawText.trim();
  if (!t || EXPLICIT_ENTITY_CODE_RE.test(t)) return false;
  if (/(?:这个|这款|这单|这条|这批|上面那个|上面这个|刚才那个|刚才这个|前面那个)(?:商品|产品|品|款|单|任务|报错|问题|链接|店铺|类目|属性|变体|sku|spu|情况|结果)/i.test(t)) {
    return true;
  }
  if (/(?:让这个(?:商品|产品|链接|款)?|让它)(?:可以|能|正常)?(?:刊登|上架|发布|同步|放行|通过)/i.test(t)) {
    return true;
  }
  if (/(?:这个|这款|它)(?:怎么|如何|需要在系统[\s\S]{0,10}怎么|要怎么)(?:处理|解决|操作|修改|补填|放行|审核|刊登|上架)/i.test(t)) {
    return true;
  }
  if (t.length <= 60 && /^(?:那|那么|所以|也就是说|如果是这样|这样的话)[，,\s]*(?:如果|要是|怎么|如何|需要|还能|可以|为什么|在哪|去哪)/i.test(t)) {
    return true;
  }
  return false;
}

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
  nowMs?: number;
}

export type DeterministicRouteOutcome =
  | { kind: 'guide'; project: Project | null; message: string }
  | { kind: 'command'; command: Command; reason: string };

export function routeBusinessMessage(input: DeterministicRouteInput): DeterministicRouteOutcome {
  const { text, chatId, rootId, inThread, quotedMessageId, attachments, th, projects, defaultProject, mainChatId, nowMs = Date.now() } = input;
  const own = stripQuote(text);

  // 0. 无附件与引用截图时，纯查询「需求池里有哪些需求 / 未实现的工单需求」0ms 直达 /pool（即使在需求话题内也不误吞为需求补充）
  if (!attachments?.length && !text.includes(QUOTE_MARK) && !/\[(?:图片|文件)已保存：/.test(text) && isReqPoolQuery(own)) {
    return { kind: 'command', command: { kind: 'pool' }, reason: '需求池与待办需求查询' };
  }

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
      command: { kind: 'followup', text: text.replace(/^\/(?:re|run)(?=[\s:：]|$)[\s:：]*/i, '').trim() || '继续', ...(sideEffect ? { sideEffect } : {}) },
      reason: '问答话题自动续聊',
    };
  }

  // 7. 群主线无引用短窗口续接：用户紧接着主线回答追问「这个商品怎么刊登？」或说「继续刚未完成的回复 / 群里上面没有完结的回复继续」时，自动接回本群上下文
  const cleanOwn = own.replace(/^\/(?:re|run)(?=[\s:：]|$)[\s:：]*/i, '').trim();
  if (!text.includes(QUOTE_MARK)) {
    const interruptedMain = readInterruptedRunFor(chatId, undefined, nowMs);
    if (interruptedMain && isContinuePreviousRequest(cleanOwn) && (!named?.exact || named.project.alias === interruptedMain.project)) {
      return {
        kind: 'command',
        command: { kind: 'followup', text: cleanOwn || '继续', ...(sideEffect ? { sideEffect } : {}) },
        reason: `主线断点续跑（${interruptedMain.project}）`,
      };
    }
  }
  const hasAttachmentOrQuoteOrLookback =
    Boolean(attachments?.length) ||
    text.includes(QUOTE_MARK) ||
    text.includes(THREAD_LOOKBACK_MARK) ||
    /\[(?:图片|文件)已保存：/.test(text);
  if (!hasAttachmentOrQuoteOrLookback) {
    const recentMainForContinue = readChatLastRun(chatId, nowMs, INTERRUPTED_RUN_TTL_MS);
    if (recentMainForContinue && isContinuePreviousRequest(cleanOwn) && (!named?.exact || named.project.alias === recentMainForContinue.project)) {
      return {
        kind: 'command',
        command: { kind: 'followup', text: cleanOwn || '继续', ...(sideEffect ? { sideEffect } : {}) },
        reason: `主线显式续查（${recentMainForContinue.project}）`,
      };
    }
    const recentMain = readChatLastRun(chatId, nowMs, MAIN_CHAT_REFERENTIAL_TTL_MS);
    if (recentMain && isMainChatReferentialFollowup(cleanOwn) && (!named?.exact || named.project.alias === recentMain.project)) {
      return {
        kind: 'command',
        command: { kind: 'followup', text: cleanOwn, ...(sideEffect ? { sideEffect } : {}) },
        reason: `主线短窗指代续聊（${recentMain.project}）`,
      };
    }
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
  const rbacCfg = readRbacConfiguration();
  if (rbacCfg.mode === 'enforced') {
    const proj = resolveProject(ctx.projects, record.project);
    const principal = resolvePrincipal(operator, proj, rbacCfg);
    if (principal.role === 'viewer') {
      appendRbacAudit({
        at: new Date().toISOString(),
        mode: 'enforced',
        outcome: 'denied',
        sender: operator,
        role: principal.role,
        ...(record.project ? { project: record.project } : {}),
        stage: 'command',
        rule: `escalate:${value.target}`,
        excerpt: record.title.slice(0, 120),
      });
      return 'denied';
    }
  }
  if (record.escalatedTo) {
    return outputCards(record, record.level)[0];
  }

  const cardRun: LastRun | null = runByCard(record.messageId) ?? (record.rootId ? getThread(record.rootId)?.run ?? null : null);
  const cleanQuestion = cardRun ? sanitizeUserDisplayText(cardRun.command) : cleanDisplayTitle(record.title);
  const targetChatId = record.chatId;
  const originRef = { chatId: targetChatId, rootId: record.rootId ?? record.messageId };

  // 多方案场景（>=2 个候选需求版本/拆分项）：先弹单选拍板卡（仅点击人可选），选定具体方案后再建 REQ，避免盲目建出模糊单
  if (value.target === 'req' && (record.reqOptions?.length ?? 0) >= 2) {
    const doneSet = new Set(record.escalatedOptions ?? []);
    const remaining = (record.reqOptions ?? []).filter(o => !doneSet.has(o.label));
    if (!remaining.length) {
      return outputCards(record, record.level)[0];
    }
    const questionMd = [
      `本次诊断包含 **${remaining.length}** 个可选需求方案，请点选要转入需求池的一项：`,
      '',
      ...remaining.map((o, idx) => `**${idx + 1}. ${o.label}**\n${o.summary}`),
    ].join('\n');
    const optionLabels = [...remaining.map(o => o.label), '取消'];
    void (async () => {
      try {
        const picked = await ctx.port.chooseOption('转产品需求', questionMd, optionLabels, originRef, {
          allowed: [operator],
          label: '方案选择',
          dedupeKey: `escalate:${record.id}:${operator}`,
        });
        const chosen = remaining.find(o => o.label === picked);
        if (!chosen) return;
        markOutputReqOptionEscalated(record.id, chosen.label);
        await ctx.port.refreshOutputCard?.(record.id);
        const selectedComposed = [
          '【由问答诊断升级 · 已拍板方案】',
          `选定方案（${chosen.label}）：${chosen.summary}`,
          `原始问题：${cleanQuestion}`,
          ...(record.summary ? [`初步诊断结论：${record.summary.replace(/\*\*/g, '')}`] : []),
          ...(record.risks.length ? [`风险与注意点：${record.risks.join('；')}`] : []),
        ].join('\n');
        await startReq(ctx, selectedComposed, operator, targetChatId, record.project);
      } catch (e) {
        ctx.log(`多方案转产品需求失败：${(e as Error).message}`);
        void ctx.port.notify('需求', `转产品需求失败：${(e as Error).message.slice(0, 160)}`, originRef);
      }
    })();
    return outputCards(record, record.level)[0];
  }

  const label = value.target === 'req' ? '产品需求（已在专属话题跟进）' : '系统故障（已在专属话题跟进）';
  const updated = markOutputEscalated(record.id, label);
  const singleReqOpt = value.target === 'req' && record.reqOptions?.length === 1 ? record.reqOptions[0] : null;
  const composed = [
    `【由问答诊断升级】`,
    ...(singleReqOpt ? [`拟提需求：${singleReqOpt.summary}`] : []),
    `原始问题：${cleanQuestion}`,
    ...(record.summary ? [`初步诊断结论：${record.summary.replace(/\*\*/g, '')}`] : []),
    ...(record.risks.length ? [`风险与注意点：${record.risks.join('；')}`] : []),
    ...(!singleReqOpt && record.actions.length ? [`参考建议动作：${record.actions.join('；')}`] : []),
  ].join('\n');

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
