import path from 'node:path';

/**
 * 流式进度卡片（Streaming Progress Card）纯逻辑层：
 * - 从 Claude Code / Codex CLI / OpenCode 的 stdout JSONL 事件流实时提取严格脱敏的中文业务进度；
 * - 绝不暴露原始 Bash 命令、SQL 语句、环境变量名、凭据或宿主机绝对路径；
 * - 通过串行 Promise 队列与 delay / throttle / heartbeat 控制，避免闪烁与竞态覆盖最终结果卡。
 */

export type ProgressPhase =
  | 'preparing'
  | 'searching'
  | 'reading'
  | 'querying'
  | 'reasoning'
  | 'writing'
  | 'rescuing'
  | 'exporting';

export interface ProgressEvent {
  phase: ProgressPhase;
  label: string;
  turn?: number;
}

export interface ProgressMilestone {
  phase: ProgressPhase;
  label: string;
  count: number;
  done: boolean;
}

export interface ProgressSnapshot {
  project: string;
  question: string;
  heading: string;
  elapsedSec: number;
  steps: ProgressMilestone[];
  currentStep: number;
}

export const DEFAULT_PROGRESS_DELAY_MS = 1200;
export const DEFAULT_PROGRESS_THROTTLE_MS = 2500;
export const DEFAULT_PROGRESS_HEARTBEAT_MS = 8000;
const MAX_VISIBLE_MILESTONES = 4;

const SENSITIVE_HINT_RE = /\.env|secret|token|key|passwd|password|cred|cookie|auth/i;
const ILLEGAL_HINT_CHARS_RE = /[\r\n\t"'`<>|;&$]/;

/** 仅保留不含敏感词的安全 basename，截断至 28 字符 */
export function sanitizeFileHint(rawPath: unknown): string | undefined {
  if (typeof rawPath !== 'string') return undefined;
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed === '.' || trimmed === './' || trimmed === '..') return undefined;
  const base = path.win32.basename(trimmed.replace(/\//g, '\\')).trim();
  if (!base || base === '.' || base === '..') return undefined;
  if (SENSITIVE_HINT_RE.test(base) || ILLEGAL_HINT_CHARS_RE.test(base)) return undefined;
  return base.length > 28 ? `${base.slice(0, 27)}…` : base;
}

/** 仅按意图正则归类 Bash/shell 命令，绝不回显命令原文 */
export function classifyBashIntent(command: unknown): ProgressEvent {
  const cmd = typeof command === 'string' ? command : '';
  if (/psql|psycopg|mysql|mariadb|sqlite|clickhouse|mongo|\bselect\b|\bfrom\b|query|odoo|db/i.test(cmd)) {
    return { phase: 'querying', label: '🗄️ 正在只读查询业务数据核实状态' };
  }
  if (/\.csv|\.xlsx|export|sheet|openpyxl|pandas|workbook/i.test(cmd)) {
    return { phase: 'exporting', label: '📊 正在整理并生成导出表格' };
  }
  if (/\bgit\s+(?:log|diff|show|blame|status|branch)\b/i.test(cmd)) {
    return { phase: 'searching', label: '🔎 正在核对近期代码变更记录' };
  }
  if (/\b(?:vitest|jest|pytest|unittest|npm\s+test|go\s+test)\b/i.test(cmd)) {
    return { phase: 'querying', label: '🧪 正在核验规则与校验结果' };
  }
  return { phase: 'querying', label: '⚙️ 正在执行只读分析检查' };
}

/** 工具调用事件映射为脱敏中文业务进度；噪音工具返回 null */
export function classifyToolUse(toolName: string, input?: Record<string, unknown>): ProgressEvent | null {
  const name = toolName.trim();
  if (!name) return null;

  if (name === 'Read' || name === 'read') {
    const hint = sanitizeFileHint(input?.file_path ?? input?.path ?? input?.filePath);
    if (hint && /\.(?:csv|xlsx)$/i.test(hint)) {
      return { phase: 'reading', label: `📊 正在读取表格数据（${hint}）` };
    }
    if (hint && /\.(?:png|jpe?g|webp|gif|bmp)$/i.test(hint)) {
      return { phase: 'reading', label: '🖼️ 正在查看附带截图信息' };
    }
    return { phase: 'reading', label: hint ? `📄 正在核对代码与配置（${hint}）` : '📄 正在核对相关代码与配置' };
  }

  if (name === 'Grep' || name === 'Glob' || name === 'grep' || name === 'glob') {
    const rawTarget = typeof input?.path === 'string' ? input.path.trim() : '';
    const hasExt = /\.[A-Za-z0-9]{1,8}$/.test(rawTarget);
    const hint = hasExt ? sanitizeFileHint(rawTarget) : undefined;
    return { phase: 'searching', label: hint ? `🔍 正在检索相关业务代码（${hint}）` : '🔍 正在检索相关业务代码与规则' };
  }

  if (name === 'Bash' || name === 'shell' || name === 'command_execution') {
    return classifyBashIntent(input?.command ?? input?.cmd);
  }

  if (name === 'WebFetch' || name === 'WebSearch' || name === 'webfetch' || name === 'websearch') {
    return { phase: 'searching', label: '🌐 正在查阅外部参考资料' };
  }

  if (name === 'Skill' || name === 'Agent' || name === 'Task' || name === 'skill' || name === 'subagent') {
    return { phase: 'reasoning', label: '🧩 正在调用专项排查能力' };
  }

  return null;
}

/** 解析 Claude Code `--output-format stream-json --verbose` 单行 JSON */
export function parseClaudeProgressLine(line: string): ProgressEvent | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith('{')) return null;
  let ev: Record<string, unknown>;
  try {
    ev = JSON.parse(trimmed) as Record<string, unknown>;
  } catch {
    return null;
  }
  if (!ev || typeof ev !== 'object') return null;

  if (ev.type === 'system' && ev.subtype === 'init') {
    return { phase: 'preparing', label: '⚡ 已接入工作区，正在理解问题与上下文' };
  }

  if (ev.type !== 'assistant' || ev.parent_tool_use_id) return null;
  const content = (ev.message as { content?: unknown } | undefined)?.content;
  if (!Array.isArray(content)) return null;

  let lastToolEvent: ProgressEvent | null = null;
  let textJoined = '';
  for (const block of content) {
    if (!block || typeof block !== 'object') continue;
    const item = block as { type?: unknown; name?: unknown; input?: unknown; text?: unknown };
    if (item.type === 'tool_use' && typeof item.name === 'string') {
      const classified = classifyToolUse(
        item.name,
        item.input && typeof item.input === 'object' ? (item.input as Record<string, unknown>) : undefined,
      );
      if (classified) lastToolEvent = classified;
    } else if (item.type === 'text' && typeof item.text === 'string') {
      textJoined += item.text;
    }
  }

  if (lastToolEvent) return lastToolEvent;
  if (/output-result|"\s*summary\s*"/.test(textJoined)) {
    return { phase: 'writing', label: '✍️ 正在整理结构化结论卡片' };
  }
  if (textJoined.trim().length >= 12) {
    return { phase: 'reasoning', label: '💭 正在综合分析已查明线索' };
  }
  return null;
}

/** 解析 Codex CLI `codex exec --json` 单行 JSON */
export function parseCodexProgressLine(line: string): ProgressEvent | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith('{')) return null;
  let ev: Record<string, unknown>;
  try {
    ev = JSON.parse(trimmed) as Record<string, unknown>;
  } catch {
    return null;
  }
  if (!ev || typeof ev !== 'object' || typeof ev.type !== 'string') return null;

  if (ev.type === 'thread.started') {
    return { phase: 'preparing', label: '⚡ 已启动分析会话，正在理解问题' };
  }
  if (ev.type === 'turn.started') {
    return { phase: 'reasoning', label: '💭 正在深入分析问题线索' };
  }
  if (ev.type === 'item.started' || ev.type === 'item.completed') {
    const item = ev.item as { type?: unknown; command?: unknown } | undefined;
    if (!item || typeof item.type !== 'string') return null;
    if (item.type === 'command_execution') return classifyBashIntent(item.command);
    if (item.type === 'reasoning') return { phase: 'reasoning', label: '💭 正在综合推理根因与处理建议' };
    if (item.type === 'agent_message') return { phase: 'writing', label: '✍️ 正在整理结论内容' };
    if (item.type === 'file_change') return { phase: 'writing', label: '📝 正在整理分析文件' };
  }
  return null;
}

/** 解析 OpenCode `opencode run --format json` 单行 JSON */
export function parseOpenCodeProgressLine(line: string): ProgressEvent | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith('{')) return null;
  let ev: Record<string, unknown>;
  try {
    ev = JSON.parse(trimmed) as Record<string, unknown>;
  } catch {
    return null;
  }
  if (!ev || typeof ev !== 'object' || typeof ev.type !== 'string') return null;

  const part = ev.part as { tool?: unknown; name?: unknown; input?: unknown; state?: { input?: unknown } } | undefined;
  if (ev.type === 'tool_use') {
    const toolName = typeof part?.tool === 'string' ? part.tool : typeof part?.name === 'string' ? part.name : '';
    const input = (part?.state?.input ?? part?.input) as Record<string, unknown> | undefined;
    return classifyToolUse(toolName, input && typeof input === 'object' ? input : undefined);
  }
  if (ev.type === 'step_start') {
    return { phase: 'reasoning', label: '💭 正在深入核查问题细节' };
  }
  if (ev.type === 'text') {
    return { phase: 'writing', label: '✍️ 正在整理结构化结论卡片' };
  }
  return null;
}

/** 渲染进度卡 Markdown 正文与页脚文案（不含 @提问人） */
export function formatProgressBody(snapshot: ProgressSnapshot): { bodyMd: string; footer: string } {
  const lines: string[] = [];
  const q = snapshot.question.trim();
  if (q) lines.push(`> ${q}`, '');
  for (const s of snapshot.steps.slice(-MAX_VISIBLE_MILESTONES)) {
    if (s.done) {
      lines.push(`✅ ${s.label}${s.count > 1 ? `（×${s.count}）` : ''}`);
    } else {
      lines.push(`⏳ ${s.label}${s.count > 1 ? `（第 ${s.count} 次）` : ''}`);
    }
  }
  return {
    bodyMd: lines.join('\n'),
    footer: `已耗时 ${Math.max(0, snapshot.elapsedSec)}s · 完成后将自动原位替换为正式结果卡片`,
  };
}

export function isProgressCardEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.PIPELINE_PROGRESS_CARD?.trim().toLowerCase() !== 'off';
}

function readMsEnv(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === '') return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback;
}

export interface ProgressHooks {
  start: (snapshot: ProgressSnapshot) => Promise<string | undefined>;
  update: (messageId: string, snapshot: ProgressSnapshot) => Promise<boolean>;
}

export interface ProgressControllerOpts {
  delayMs?: number;
  throttleMs?: number;
  heartbeatMs?: number;
  now?: () => number;
}

export interface ProgressStats {
  opened: boolean;
  messageId?: string;
  events: number;
  updates: number;
  elapsedSec: number;
}

/**
 * 单张进度卡的生命周期控制器：
 * - delayMs 内完成（快答/单测）：完全不发卡、不 patch；
 * - 连续高频事件按 throttleMs 节流并保证尾缘（trailing-edge）必达；
 * - stop() 立即置位 stopped、清理所有 timer 并等待在途 start/update 排空，彻底消除竞态覆盖。
 */
export class ProgressController {
  private readonly project: string;
  private readonly question: string;
  private readonly heading: string;
  private readonly hooks: ProgressHooks;
  private readonly delayMs: number;
  private readonly throttleMs: number;
  private readonly heartbeatMs: number;
  private readonly now: () => number;
  private readonly startedAt: number;

  private steps: ProgressMilestone[] = [];
  private currentStep = 0;
  private eventCount = 0;
  private updateCount = 0;
  private messageId?: string;
  private opened = false;
  private stopped = false;
  private lastPatchAt = 0;
  private dirty = false;

  private startTimer?: ReturnType<typeof setTimeout>;
  private throttleTimer?: ReturnType<typeof setTimeout>;
  private heartbeatTimer?: ReturnType<typeof setInterval>;
  private chain: Promise<void> = Promise.resolve();

  constructor(
    input: { project: string; question: string; heading?: string },
    hooks: ProgressHooks,
    opts?: ProgressControllerOpts,
  ) {
    this.project = input.project;
    this.question = input.question;
    this.heading = input.heading ?? `⏳ 正在分析 · ${input.project}`;
    this.hooks = hooks;
    this.delayMs = opts?.delayMs ?? readMsEnv(process.env.PIPELINE_PROGRESS_DELAY_MS, DEFAULT_PROGRESS_DELAY_MS);
    this.throttleMs = opts?.throttleMs ?? readMsEnv(process.env.PIPELINE_PROGRESS_THROTTLE_MS, DEFAULT_PROGRESS_THROTTLE_MS);
    this.heartbeatMs = opts?.heartbeatMs ?? readMsEnv(process.env.PIPELINE_PROGRESS_HEARTBEAT_MS, DEFAULT_PROGRESS_HEARTBEAT_MS);
    this.now = opts?.now ?? (() => Date.now());
    this.startedAt = this.now();
  }

  private snapshot(): ProgressSnapshot {
    return {
      project: this.project,
      question: this.question,
      heading: this.heading,
      elapsedSec: Math.max(0, Math.floor((this.now() - this.startedAt) / 1000)),
      steps: this.steps.slice(-MAX_VISIBLE_MILESTONES).map((s) => ({ ...s })),
      currentStep: this.currentStep,
    };
  }

  begin(): void {
    if (this.stopped || this.startTimer || this.opened) return;
    if (this.steps.length === 0) {
      this.steps.push({ phase: 'preparing', label: '⚡ 正在接入工作区，理解问题上下文', count: 1, done: false });
      this.currentStep = 1;
    }
    if (this.delayMs === 0) {
      this.enqueue(() => this.openCard());
      return;
    }
    this.startTimer = setTimeout(() => {
      this.startTimer = undefined;
      this.enqueue(() => this.openCard());
    }, this.delayMs);
    this.startTimer.unref?.();
  }

  push(ev: ProgressEvent): void {
    if (this.stopped) return;
    const last = this.steps.at(-1);
    if (last && last.label === ev.label) {
      last.count += 1;
    } else {
      if (last) last.done = true;
      this.steps.push({ phase: ev.phase, label: ev.label, count: 1, done: false });
      if (this.steps.length > MAX_VISIBLE_MILESTONES) {
        this.steps = this.steps.slice(-MAX_VISIBLE_MILESTONES);
      }
    }
    this.currentStep += 1;
    this.eventCount += 1;
    this.dirty = true;
    if (this.messageId) this.scheduleFlush();
  }

  getStats(): ProgressStats {
    return {
      opened: this.opened,
      messageId: this.messageId,
      events: this.eventCount,
      updates: this.updateCount,
      elapsedSec: Math.max(0, Math.floor((this.now() - this.startedAt) / 1000)),
    };
  }

  private enqueue(task: () => Promise<void>): void {
    this.chain = this.chain.then(task).catch(() => {});
  }

  private async openCard(): Promise<void> {
    if (this.stopped || this.opened) return;
    this.opened = true;
    try {
      const mid = await this.hooks.start(this.snapshot());
      if (!mid) return;
      this.messageId = mid;
      this.lastPatchAt = this.now();
      this.dirty = false;
      if (!this.stopped && this.heartbeatMs > 0) {
        this.heartbeatTimer = setInterval(() => {
          if (this.stopped || !this.messageId) return;
          this.dirty = true;
          this.scheduleFlush();
        }, this.heartbeatMs);
        this.heartbeatTimer.unref?.();
      }
    } catch {
      /* 进度卡属于增强体验，发送失败绝不阻断主流程 */
    }
  }

  private scheduleFlush(): void {
    if (this.stopped || !this.messageId) return;
    const elapsedSinceLast = this.now() - this.lastPatchAt;
    if (elapsedSinceLast >= this.throttleMs) {
      if (this.throttleTimer) {
        clearTimeout(this.throttleTimer);
        this.throttleTimer = undefined;
      }
      this.enqueue(() => this.flush());
      return;
    }
    if (this.throttleTimer) return;
    const wait = Math.max(0, this.throttleMs - elapsedSinceLast);
    this.throttleTimer = setTimeout(() => {
      this.throttleTimer = undefined;
      this.enqueue(() => this.flush());
    }, wait);
    this.throttleTimer.unref?.();
  }

  private async flush(): Promise<void> {
    if (this.stopped || !this.messageId || !this.dirty) return;
    this.dirty = false;
    this.lastPatchAt = this.now();
    try {
      const ok = await this.hooks.update(this.messageId, this.snapshot());
      if (ok) this.updateCount += 1;
    } catch {
      /* 忽略单次进度刷新失败 */
    }
  }

  async stop(): Promise<string | undefined> {
    this.stopped = true;
    if (this.startTimer) {
      clearTimeout(this.startTimer);
      this.startTimer = undefined;
    }
    if (this.throttleTimer) {
      clearTimeout(this.throttleTimer);
      this.throttleTimer = undefined;
    }
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = undefined;
    }
    await this.chain;
    return this.messageId;
  }
}
