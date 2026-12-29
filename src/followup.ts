import fs from 'node:fs';
import path from 'node:path';
import { dataDir } from './paths.js';

/**
 * 轻量续聊协议：让 /run 收尾的提问有一条"答案回得去的路"。
 *
 * /run 会话是一次性的——结尾若向人提了问题（要不要 push、未跟踪目录怎么处理），
 * 问题只存在于结果卡的文字里：没有待答卡、没有可续的会话，用户的回复会被分类器
 * 判成 answer 后因无处投递而石沉大海（实测事故）。
 *
 * 修法不是保活会话（占并发闸门、人几小时不回就资源悬挂），而是记住最近一次执行的
 * sessionId → 收到答复时 `claude -p --resume` 真续会话：完整历史从盘上恢复，零信息损失，
 * 续轮成本约为拼接模式的十分之一（2026-08-19 实测 $0.006 vs $0.23+）。
 * resume 失败（会话文件被清等）降级为拼接模式：原始任务 + 上次完整输出 + 答复拼进新会话。
 */

const lastRunFile = (): string => path.join(dataDir(), 'last-run.json');

/** 续聊有效期：隔天再回"1"大概率已不是在回上次的问题，宁可让人重新说清 */
export const FOLLOWUP_TTL_MS = 24 * 60 * 60 * 1000;

/** 上次输出注入续聊提示词的截断上限。收尾问题在末尾——截头保尾 */
const OUTPUT_CAP = 20_000;

export interface LastRun {
  /** ISO 时间（该轮执行完成时刻） */
  at: string;
  /** 项目别名（续聊要回到同一个仓库——resume 的会话文件也按 cwd 存） */
  project: string;
  /** 该轮的用户原话：首轮 = /run 指令，续轮 = 答复 */
  command: string;
  /** 会话完整输出（含收尾问题） */
  output: string;
  /** 续聊轮次：首轮 0，每续一次 +1 */
  chain: number;
  /** claude 会话 ID：优先 --resume 真续（续完不变）；缺失或失效时走拼接降级 */
  sessionId?: string;
  /** 该轮底层 CLI 实际消耗的工具/对话轮次：超水位后下一句提前切新会话，避免 --resume 70k+ 上下文触发本地模型吞吐悬崖 */
  toolTurns?: number;
  /** 是否为中途中断/达到轮次上限尚未交付最终卡片的待续会话 */
  interrupted?: boolean;
  execution?: import('./engine/configuration.js').ExecutionSnapshot;
  /** 本链条第一轮的用户原话：拼接降级时防止原始任务在第 2 轮后丢失 */
  origin?: string;
  /** 这次会话绑定的在线电子表格（会话产出表格 → 机器人建表，之后原地写回；见 feishu/sheet.ts）。跟着会话走，续法无关 */
  sheet?: { token: string; url: string; sheetId: string; title?: string; /** 附件夹（图片传这里、表里放链接），首次用到时建 */ assetsFolder?: string };
  /**
   * 整段对话（首轮到本轮，按序）。建单要带走的是全部结论，不是最后一轮——续聊时 output 逐轮覆盖，
   * 中间轮次聊出来的东西以前只存在于 data/adhoc/ 留痕里。会话本身仍靠 sessionId --resume 复用，不重放。
   */
  transcript?: Round[];
}

export interface Round {
  /** 用户原话：首轮 = /run 指令，续轮 = 答复 */
  command: string;
  output: string;
}

/** 本轮并入链条：首轮只有自己；续轮 = 上一指针的整段对话 + 本轮（旧指针无 transcript 时由其 command/output 补出） */
export function withRound(prev: LastRun | null, round: Round): Round[] {
  if (!prev) return [round];
  return [...(prev.transcript ?? [{ command: prev.command, output: prev.output }]), round];
}

function roundsOf(last: LastRun): Round[] {
  return last.transcript ?? [{ command: last.command, output: last.output }];
}

/** 按轮渲染，预算从最新一轮往前分：最新结论最重要；超预算的老轮次只留用户原话，输出以留痕位置代替 */
function renderRounds(rounds: Round[], cap: number): string[] {
  let budget = cap;
  const out: string[] = [];
  for (let i = rounds.length - 1; i >= 0; i--) {
    const r = rounds[i];
    let body: string;
    if (budget <= 0) body = '（本轮输出略，全文在编排器 data/adhoc/ 留痕）';
    else if (r.output.length > budget) {
      body = `${r.output.slice(0, budget)}\n…（后文过长已截断，全文在编排器 data/adhoc/ 留痕）`;
      budget = 0;
    } else {
      body = r.output;
      budget -= r.output.length;
    }
    out.unshift(`### 第 ${i + 1} 轮\n- ${i === 0 ? '指令' : '用户答复'}：${r.command.slice(0, 500)}\n- 输出：\n${body}`);
  }
  return out;
}

/**
 * 「/new」不带正文，或正文只是在指代刚才的对话（「按刚才聊的建单」）→ 该按对话草拟需求，而不是把这句话当需求。
 * 词面判断故意保守：句子要同时提到「刚才/上面/对话」和「建单/工单/需求」，且很短。
 */
export function isDraftFromChatRequest(requirement: string): boolean {
  const t = requirement.trim();
  if (!t) return true;
  return t.length <= 40 && /刚才|刚刚|上面|前面|上述|聊的|对话|讨论/.test(t) && /建|工单|需求|单/.test(t);
}

/** 把整段 /run 对话压成需求原文的提示词（sonnet 一次文本调用，无工具）。只要正文，不要开场白 */
export function composeRequirementDraftPrompt(last: LastRun): string {
  return [
    '下面是用户与助手在代码仓库里的一段排查/讨论对话（/run 单次执行及其续聊）。用户现在要「按这段对话建一张开发工单」。',
    '请把对话里已经达成的结论整理成一段需求原文，供后续澄清阶段使用。要求：',
    '- 只输出需求正文本身：不要开场白、标题、解释或结尾寒暄；中文；不超过 400 字。',
    '- 写清：要解决什么问题（背景一句话）、要做成什么样、范围内/范围外、对话里已确定的关键事实（文件、字段、口径原样引用）。',
    '- 用户明确说不做的事写进范围外，不要擅自扩大范围。',
    '- 对话里没有定论的点，以「待确认：…」逐条列在末尾，不要替用户拍板。',
    '',
    '## 对话记录',
    ...renderRounds(roundsOf(last), OUTPUT_CAP),
  ].join('\n');
}

/** 落盘最近一次执行指针（写失败不抛——指针丢了只是续不上聊，不能反过来影响结果送达） */
export function saveLastRun(r: LastRun, file = lastRunFile()): void {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(r), 'utf-8');
  } catch {
    /* 见上 */
  }
}

/** 读最近一次执行；无记录、损坏或超过 TTL 都返回 null（落盘是为了熬过看门狗重启 daemon） */
export function readLastRun(now = Date.now(), file = lastRunFile(), ttlMs = FOLLOWUP_TTL_MS): LastRun | null {
  try {
    const r = JSON.parse(fs.readFileSync(file, 'utf-8')) as LastRun;
    if (!r?.at || typeof r.output !== 'string' || typeof r.command !== 'string') return null;
    if (now - Date.parse(r.at) > ttlMs) return null;
    return r;
  } catch {
    return null;
  }
}

/**
 * 结果卡 ↔ 会话 的映射：机器人每发一张 /run 结果卡就记 message_id → 那轮的 LastRun。
 * 人引用哪张卡回话，就精确续哪次会话——不受「最近一次」指针和 24 小时 TTL 的限制。
 * 由来（2026-09-04 实测）：lakeghost 的结果卡被引用，却按全局指针续到了 odoo-product 的会话，两轮白花。
 */
const runSessionsFile = (): string => path.join(dataDir(), 'run-sessions.json');
const RUN_SESSIONS_CAP = 500;
const RUN_SESSIONS_TTL_MS = 60 * 24 * 60 * 60 * 1000;
const STORED_OUTPUT_CAP = 8000;

type RunSessions = Record<string, LastRun>;

function readRunSessions(file: string): RunSessions {
  try {
    const v = JSON.parse(fs.readFileSync(file, 'utf-8')) as RunSessions;
    return v && typeof v === 'object' ? v : {};
  } catch {
    return {};
  }
}

export function rememberRunCard(messageId: string, run: LastRun, file = runSessionsFile(), now = Date.now()): void {
  try {
    const all = readRunSessions(file);
    all[messageId] = { ...run, output: run.output.slice(0, STORED_OUTPUT_CAP), transcript: undefined };
    // 修剪：过期的删，超量的按时间删最老的
    const entries = Object.entries(all).filter(([, r]) => now - Date.parse(r.at) <= RUN_SESSIONS_TTL_MS);
    entries.sort((a, b) => Date.parse(a[1].at) - Date.parse(b[1].at));
    const kept = Object.fromEntries(entries.slice(-RUN_SESSIONS_CAP));
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(kept), 'utf-8');
  } catch {
    /* 记不上只是引用续聊退回按指针，不影响结果送达 */
  }
}

export function runByCard(messageId: string | undefined, file = runSessionsFile()): LastRun | null {
  if (!messageId) return null;
  const r = readRunSessions(file)[messageId];
  return r && typeof r.output === 'string' && typeof r.command === 'string' ? r : null;
}

/**
 * 按群一份指针：两个群同时聊不互相覆盖（全局那份仍写，供主群/无群上下文兜底）。
 * 群 id 只含字母数字下划线，直接进文件名。
 */
export function lastRunFileFor(chat: string): string {
  return path.join(dataDir(), `last-run.${chat.replace(/[^A-Za-z0-9_-]/g, '_')}.json`);
}

export function saveLastRunFor(chat: string | undefined, r: LastRun): void {
  saveLastRun(r);
  if (chat) saveLastRun(r, lastRunFileFor(chat));
}

/** 先看本群的指针，没有再退回全局 */
export function readLastRunFor(chat: string | undefined, now = Date.now(), ttlMs = FOLLOWUP_TTL_MS): LastRun | null {
  return (chat ? readLastRun(now, lastRunFileFor(chat), ttlMs) : null) ?? readLastRun(now, undefined, ttlMs);
}

/** 仅读指定群自己的主线指针（不回退全局，防止主线自动指代续聊跨群串台） */
export function readChatLastRun(chat: string | undefined, now = Date.now(), ttlMs = FOLLOWUP_TTL_MS): LastRun | null {
  return chat ? readLastRun(now, lastRunFileFor(chat), ttlMs) : null;
}

/** 中途中断/步数超限的待续会话有效期（30 分钟），独立存储不污染已完成的主线/话题指针 */
export const INTERRUPTED_RUN_TTL_MS = 30 * 60 * 1000;

function interruptedRunFileFor(chatId: string | undefined, rootId?: string): string | null {
  const scope = rootId ? `thread_${rootId}` : chatId ? `chat_${chatId}` : null;
  return scope ? path.join(dataDir(), `interrupted-run.${scope.replace(/[^A-Za-z0-9_-]/g, '_')}.json`) : null;
}

export function saveInterruptedRunFor(chatId: string | undefined, rootId: string | undefined, r: LastRun): void {
  const file = interruptedRunFileFor(chatId, rootId);
  if (!file) return;
  saveLastRun({ ...r, interrupted: true }, file);
}

export function readInterruptedRunFor(chatId: string | undefined, rootId?: string, now = Date.now(), ttlMs = INTERRUPTED_RUN_TTL_MS): LastRun | null {
  const file = interruptedRunFileFor(chatId, rootId);
  return file ? readLastRun(now, file, ttlMs) : null;
}

export function clearInterruptedRunFor(chatId: string | undefined, rootId?: string): void {
  const file = interruptedRunFileFor(chatId, rootId);
  if (!file) return;
  try {
    if (fs.existsSync(file)) fs.unlinkSync(file);
  } catch {
    /* ignore */
  }
}

/** 引用附件的分隔标记（feishu/port.ts 把被引用消息的正文拼在用户原话后面） */
export const QUOTE_MARK = '\n\n【用户引用的消息】';
/** 子话题指代上文时按需回看的上下文分隔标记 */
export const THREAD_LOOKBACK_MARK = '\n\n【本话题楼上刚补充的上下文】';

/** 只留用户自己说的话：记录、日志、复述都不该带着引用附件或楼上回看上下文 */
export function stripQuote(text: string): string {
  return text.split(QUOTE_MARK)[0].split(THREAD_LOOKBACK_MARK)[0].trim();
}

const SAVED_IMAGE_RE = /\[图片已保存：[^\]]+\]/g;
const SAVED_FILE_RE = /\[文件已保存：([^\n\]]+?)(?:——[^\]]*)?\]/g;
const PINNED_FILE_RE = /\n*\[群里置顶的文件 [^\]]+\]/g;

/**
 * 面向人类阅读的净化文本：保留用户原话与被引用消息的业务文字，
 * 把给模型看的本地绝对路径与 Read/Bash 工具提示替换成清爽的 `[附图]` / `[附件：文件名]`。
 */
export function sanitizeUserDisplayText(text: string): string {
  let cleaned = text.replace(PINNED_FILE_RE, '');
  cleaned = cleaned.replace(SAVED_FILE_RE, (_m, rawPath: string) => `[附件：${path.basename(rawPath.trim())}]`);
  cleaned = cleaned.replace(SAVED_IMAGE_RE, '[附图]');
  // 连续多张附图折叠为 [附图×N]
  cleaned = cleaned.replace(/(?:\[附图\]\s*){2,}/g, (seq) => {
    const count = (seq.match(/\[附图\]/g) ?? []).length;
    return `[附图×${count}]\n`;
  });
  cleaned = cleaned.replace(/【用户引用的消息】/g, '【引用内容】');
  cleaned = cleaned.replace(/【本话题楼上刚补充的上下文】[^\n]*/g, '【楼上上下文】');
  return cleaned.replace(/\n{3,}/g, '\n\n').trim();
}

/** 生成干净的单行标题（优先取有信息量的正文，绝不把本地磁盘路径塞进标题） */
export function cleanDisplayTitle(text: string, maxLen = 80): string {
  const sanitized = sanitizeUserDisplayText(text);
  const parts = sanitized
    .split(/\n*【(?:引用内容|楼上上下文)】\n*/)
    .map((s) => s.replace(/\s+/g, ' ').trim())
    .filter(Boolean);
  const own = parts[0] ?? '';
  const quoted = parts[1] ?? '';
  const ownMeaningful = own.replace(/\[附图(?:×\d+)?\]|\[附件：[^\]]+\]/g, '').trim();
  let combined = own;
  if (quoted && ownMeaningful.length <= 12) {
    combined = own ? `${own}｜${quoted}` : quoted;
  }
  return (combined || '未命名反馈').slice(0, maxLen).trim();
}

/** 卡片/日志里指代上次执行的短句：《指令前 60 字》（N 分钟前）。机制细节（第几轮）不给人看 */
export function describeLastRun(r: LastRun, now = Date.now()): string {
  const min = Math.max(0, Math.round((now - Date.parse(r.at)) / 60_000));
  const ago = min < 60 ? `${min} 分钟前` : `${Math.round(min / 60)} 小时前`;
  return `《${stripQuote(r.command).slice(0, 60)}》（${ago}）`;
}

/**
 * 建单自动附带：把最近一次 /run 的输出整理成 00-intake.md 的参考附录。
 * 由来（LS-013，2026-08-25）：「将排查的结论创建一个工单进行修复」——结论躺在 /run 续聊里，
 * 工单只带走了这一句话，分诊直接抱怨「歧义高」，14 文件清单靠人手动贴回去补救。
 * 只附同项目、未过 TTL 的记录；相关性由澄清阶段自行判断（开头已声明「无关请忽略」）。
 */
export function intakeContextFromLastRun(last: LastRun | null, projectAlias: string): string | null {
  if (!last || last.project !== projectAlias) return null;
  const rounds = roundsOf(last);
  return [
    `以下是建单前最近一次单次执行（/run）及其续聊的完整记录（共 ${rounds.length} 轮），自动附带供澄清参考；若与本需求无关请忽略。`,
    `- 完成时间：${last.at}`,
    '',
    ...renderRounds(rounds, OUTPUT_CAP),
  ].join('\n');
}

/** 拼接降级模式的正文：原始任务 + 上一轮答复（若已是续轮）+ 上次输出 + 这次答复 */
export function composeFollowupPrompt(last: LastRun, reply: string): string {
  const clipped =
    last.output.length > OUTPUT_CAP
      ? `…（前文过长已截断，以下是输出的末尾部分）\n${last.output.slice(-OUTPUT_CAP)}`
      : last.output;
  const origin = last.origin ?? last.command;
  return [
    '你之前在本仓库执行过一次任务，结尾向用户提出了待决问题；现在用户回复了。',
    '请基于下面的记录接着办完，已完成的部分不要重做。',
    '',
    '## 原始任务（本链条第一轮的用户原话）',
    origin,
    ...(last.command !== origin ? ['', '## 上一轮的用户答复', last.command] : []),
    '',
    '## 上次执行的完整输出',
    clipped,
    '',
    '## 用户这次的答复',
    reply,
    '',
    '按答复继续执行。答复没有覆盖到的待决问题：先办已明确的部分，将仍未决的项收入结构化 JSON 的 actions / detail 中（严禁在 JSON 围栏外另起正文列表）。',
  ].join('\n');
}
