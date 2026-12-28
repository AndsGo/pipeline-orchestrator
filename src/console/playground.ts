import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { parseSlash } from '../commands.js';
import { readProjectsView } from './api.js';
import { composeBusinessGuide, handleOutputEscalation, isDefaultRunRouteEnabled, routeBusinessMessage } from '../daemon/businessRoute.js';
import { draftRequirementFromChat, execAdhoc, runFollowup } from '../daemon/adhoc.js';
import type { AdhocEntry, DaemonContext, DaemonPort } from '../daemon/context.js';
import { dispatch } from '../daemon/handlers/index.js';
import type { CardAction } from '../feishu/card.js';
import { DROPPED } from '../feishu/port.js';
import {
  clearInterruptedRunFor,
  QUOTE_MARK,
  type LastRun,
  saveLastRunFor,
  stripQuote,
} from '../followup.js';
import { provisionDemoWorkspace } from '../initWizard.js';
import { resolveOutput, type OutputLevel, type OutputResolution } from '../output/configuration.js';
import {
  attachOutputSheet,
  bindOutputMessage,
  createOutputRecord,
  hasExpandableOutput,
  readOutputRecord,
  renderOutput,
  type OutputDraft,
  type OutputRecord,
} from '../output/records.js';
import { dataDir } from '../paths.js';
import { chatIdOf, rootIdOf, type ChatRef, type GateDecision, type GateOutputOptions, type Origin } from '../ports.js';
import type { Project } from '../projects.js';
import { Semaphore } from '../semaphore.js';
import { parseCsv, trimEmpty } from '../sheetCsv.js';
import { loadProjectShortcuts } from '../shortcuts.js';
import { readSticky, writeSticky } from '../sticky.js';
import { getThread, threadOfReq, threadOfTicket } from '../threads.js';
import { formatProgressBody, type ProgressSnapshot } from '../progress.js';

export const PLAYGROUND_CHAT_ID = 'oc_playground_local';
export const PLAYGROUND_USER_ID = 'ou_playground_local_user';
export const PLAYGROUND_DEMO_ALIAS = 'demo-shop';
export const PLAYGROUND_DEMO_PREFIX = 'DS';

export interface PlaygroundCsvTable {
  name: string;
  rows: string[][];
  totalRows: number;
}

export interface PlaygroundCardButton {
  label: string;
  style: 'primary' | 'danger' | 'default';
  action:
    | { kind: 'output'; key: string; level: OutputLevel }
    | { kind: 'escalate'; key: string; target: 'req' | 'bug' };
}

export interface PlaygroundOutputView {
  outputId: string;
  title: string;
  color: 'turquoise' | 'orange';
  level: OutputLevel;
  stage: OutputRecord['stage'];
  project?: string;
  requesterTag?: string;
  markdown: string;
  sheetUrl?: string;
  sheetNote?: string;
  escalatedTo?: string;
  escalatedOptions?: string[];
  buttons: PlaygroundCardButton[];
}

export interface PlaygroundMessage {
  id: string;
  at: string;
  role: 'user' | 'bot';
  rootId?: string;
  isThreadRoot?: boolean;
  quotedMessageId?: string;
  quotedPreview?: string;
  kind: 'user' | 'notice' | 'progress' | 'result' | 'output' | 'choice' | 'confirm';
  project?: string;
  tag?: string;
  title?: string;
  text?: string;
  footer?: string;
  color?: 'turquoise' | 'orange' | 'blue' | 'green';
  outputId?: string;
  level?: OutputLevel;
  csvTables?: PlaygroundCsvTable[];
  pendingKey?: string;
  options?: string[];
  resolvedAnswer?: string;
  confirmMode?: 'command' | 'gate';
  concerns?: string[];
  detail?: string;
  resolvedDecision?: { approved: boolean; note?: string };
}

export interface PlaygroundMessageView extends PlaygroundMessage {
  outputView?: PlaygroundOutputView;
  threadBadge?: string;
}

export interface PlaygroundPreset {
  label: string;
  text: string;
  badge?: string;
}

export interface PlaygroundProjectItem {
  alias: string;
  repo: string;
  prefix: string;
  isDemo?: boolean;
}

export interface PlaygroundState {
  chatId: string;
  busy: boolean;
  busyCount: number;
  selectedProject: string;
  projects: PlaygroundProjectItem[];
  presets: PlaygroundPreset[];
  messages: PlaygroundMessageView[];
  feishuConfigured: boolean;
}

interface StoredPlaygroundSession {
  selectedProject?: string;
  messages: PlaygroundMessage[];
}

interface PendingChoice {
  key: string;
  ticket: string;
  messageId: string;
  options: string[];
  resolve: (answer: string) => void;
}

interface PendingConfirm {
  key: string;
  ticket: string;
  messageId: string;
  mode: 'command' | 'gate';
  resolveCommand?: (ok: boolean) => void;
  resolveGate?: (d: GateDecision) => void;
}

function cleanDisplayMentions(raw: string): string {
  return raw
    .replace(/<at\s+(?:user_id|id)=["']?([^"'>\s]+)["']?\s*><\/at>/gi, (_m, id: string) =>
      id === PLAYGROUND_USER_ID ? '@本地体验者' : `@${id.slice(-6)}`,
    )
    .trim();
}

function computeHeaderColor(record: OutputRecord): 'turquoise' | 'orange' {
  if (record.stage !== 'answer') return 'turquoise';
  if (!record.summary.trim()) return 'orange';
  if (
    !record.sheetUrl &&
    record.risks.length > 0 &&
    /(?:拦截|失败|报错|阻断|未下架|异常|未修复|积压|用尽|耗尽|拒单)/.test(`${record.summary} ${record.risks.join(' ')}`)
  ) {
    return 'orange';
  }
  return 'turquoise';
}

export function buildPlaygroundOutputView(record: OutputRecord, level: OutputLevel = record.level): PlaygroundOutputView {
  const visible =
    record.summary && record.detail.length > 6000
      ? { ...record, detail: `${record.detail.slice(0, 6000)}\n（详细材料过长，卡片显示前 6000 字；完整材料已保存）` }
      : record;
  const markdown = cleanDisplayMentions(renderOutput(visible, level, { includeTitle: false }));
  const buttons: PlaygroundCardButton[] = [];
  if (level === 'professional' || hasExpandableOutput(record)) {
    buttons.push({
      label: level === 'concise' ? '展开依据' : '简洁显示',
      style: 'default',
      action: { kind: 'output', key: record.id, level: level === 'concise' ? 'professional' : 'concise' },
    });
  }
  if (record.stage === 'answer' && record.escalatable && !record.escalatedTo) {
    const allReqOpts = record.reqOptions ?? [];
    const doneSet = new Set(record.escalatedOptions ?? []);
    const remainingReqOpts = allReqOpts.filter((o) => !doneSet.has(o.label));
    if (allReqOpts.length >= 2) {
      if (remainingReqOpts.length > 0) {
        buttons.push({
          label: doneSet.size > 0 ? `📝 选择其余方案转需求（${remainingReqOpts.length}）` : `📝 选择方案转需求（${remainingReqOpts.length}）`,
          style: 'default',
          action: { kind: 'escalate', key: record.id, target: 'req' },
        });
      }
    } else if (!doneSet.size) {
      buttons.push({
        label: '📝 转产品需求',
        style: 'default',
        action: { kind: 'escalate', key: record.id, target: 'req' },
      });
    }
    buttons.push({
      label: '🐞 报系统故障',
      style: 'default',
      action: { kind: 'escalate', key: record.id, target: 'bug' },
    });
  }
  return {
    outputId: record.id,
    title: record.title,
    color: computeHeaderColor(record),
    level,
    stage: record.stage,
    project: record.project,
    requesterTag: record.requesterId === PLAYGROUND_USER_ID ? '@本地体验者' : record.requesterId ? `@${record.requesterId.slice(-6)}` : undefined,
    markdown,
    sheetUrl: record.sheetUrl,
    sheetNote: record.sheetNote,
    escalatedTo: record.escalatedTo,
    escalatedOptions: record.escalatedOptions,
    buttons,
  };
}

function sampleTriggerFromPattern(pattern: string): string {
  if (/AL\[A-Z\]\\d\+/i.test(pattern)) return pattern.replace(/\\s\+/g, ' ').replace(/AL\[A-Z\]\\d\+/gi, 'ALX060816').replace(/[\\^$]/g, '');
  if (!/[\\[\]()*+?|^$]/.test(pattern)) return pattern.trim();
  return '';
}

function buildPresetsForProject(project: PlaygroundProjectItem | undefined): PlaygroundPreset[] {
  if (!project) return [{ label: '👋 查看助手能力引导', text: '你好', badge: '0ms' }];
  const presets: PlaygroundPreset[] = [];
  if (fs.existsSync(project.repo)) {
    const shortcuts = loadProjectShortcuts(project.repo).filter((s) => s.enabled !== false);
    for (const sc of shortcuts.slice(0, 3)) {
      const patterns = Array.isArray(sc.match) ? sc.match : [sc.match];
      const sample = patterns.map(sampleTriggerFromPattern).find(Boolean);
      if (sample) {
        presets.push({
          label: `⚡ ${sc.title}`,
          text: sample,
          badge: '快捷脚本',
        });
      }
    }
  }
  if (project.alias === PLAYGROUND_DEMO_ALIAS) {
    presets.push(
      {
        label: '🔍 排查 ALX060816 缺颜色拦截根因',
        text: '为什么商品 ALX060816 没有获取到颜色无法刊登？怎么处理？',
        badge: 'Agent 诊断',
      },
      {
        label: '🔍 排查 ALX060900 额度耗尽挂起',
        text: '商品 ALX060900 提交刊登提示 QUOTA_EXHAUSTED 是哪道闸门拦的？',
        badge: 'Agent 诊断',
      },
    );
  } else {
    presets.push({
      label: `🔍 梳理 ${project.alias} 核心模块与常见报错点`,
      text: `请帮我快速梳理 ${project.alias} 的核心业务目录结构与主要校验拦截入口`,
      badge: 'Agent 诊断',
    });
  }
  presets.push(
    { label: '📋 查看需求池待办需求', text: '需求池里有哪些未完成的需求？', badge: '0ms' },
    { label: '👋 助手能力引导', text: '你好', badge: '0ms' },
  );
  return presets;
}

export class PlaygroundRuntime {
  private readonly envFile: string;
  private readonly logger: (m: string) => void;
  private messages: PlaygroundMessage[] = [];
  private selectedProject = '';
  private seq = 1;
  private inflight = 0;
  private readonly sem = new Semaphore(2);
  private readonly adhoc: AdhocEntry[] = [];
  private readonly active = new Map<string, { mainRepo: string; workdir: string }>();
  private readonly pendingChoices = new Map<string, PendingChoice>();
  private readonly pendingConfirms = new Map<string, PendingConfirm>();
  private readonly startedAt = Date.now();
  readonly port: DaemonPort;
  readonly ctx: DaemonContext;

  constructor(envFile: string, logger: (m: string) => void = () => {}) {
    this.envFile = envFile;
    this.logger = logger;
    this.loadFromDisk();

    this.port = {
      notify: async (ticket: string, message: string, to?: ChatRef): Promise<void> => {
        this.appendMessage({
          role: 'bot',
          kind: 'notice',
          tag: ticket,
          text: cleanDisplayMentions(message),
          rootId: rootIdOf(to),
        });
      },
      chooseOption: async (ticket: string, question: string, options: string[], to?: ChatRef): Promise<string> => {
        const key = `choice_${randomUUID()}`;
        const msg = this.appendMessage({
          role: 'bot',
          kind: 'choice',
          tag: ticket,
          title: `${ticket} · 请点选确认`,
          text: cleanDisplayMentions(question),
          color: 'orange',
          pendingKey: key,
          options: [...options],
          rootId: rootIdOf(to),
        });
        return new Promise<string>((resolve) => {
          this.pendingChoices.set(key, { key, ticket, messageId: msg.id, options: [...options], resolve });
        });
      },
      confirmCommand: async (ticket: string, what: string, to?: ChatRef): Promise<boolean> => {
        const key = `confirm_${randomUUID()}`;
        const msg = this.appendMessage({
          role: 'bot',
          kind: 'confirm',
          confirmMode: 'command',
          tag: ticket,
          title: `${ticket} · 请确认操作`,
          text: cleanDisplayMentions(what),
          color: 'orange',
          pendingKey: key,
          rootId: rootIdOf(to),
        });
        return new Promise<boolean>((resolve) => {
          this.pendingConfirms.set(key, { key, ticket, messageId: msg.id, mode: 'command', resolveCommand: resolve });
        });
      },
      confirmGate: async (
        ticket: string,
        gate: string,
        summary: string,
        concerns: string[],
        detail?: string,
        _opts?: GateOutputOptions,
      ): Promise<GateDecision> => {
        const key = `gate_${randomUUID()}`;
        const msg = this.appendMessage({
          role: 'bot',
          kind: 'confirm',
          confirmMode: 'gate',
          tag: ticket,
          title: `${ticket} · 卡点确认（${gate}）`,
          text: cleanDisplayMentions(summary),
          concerns: concerns.length ? [...concerns] : undefined,
          detail: detail?.trim() ? detail.trim() : undefined,
          color: 'orange',
          pendingKey: key,
          rootId: threadOfReq(ticket)?.rootId ?? threadOfTicket(ticket)?.rootId,
        });
        return new Promise<GateDecision>((resolve) => {
          this.pendingConfirms.set(key, { key, ticket, messageId: msg.id, mode: 'gate', resolveGate: resolve });
        });
      },
      sendDashboard: async (config: string, runtime: string, tickets: string, to?: ChatRef): Promise<void> => {
        this.appendMessage({
          role: 'bot',
          kind: 'result',
          title: '流水线运行面板',
          text: `**配置与入口**\n${config}\n\n---\n\n**运行情况**\n${runtime}\n\n---\n\n**工单**\n${tickets}`,
          color: 'turquoise',
          rootId: rootIdOf(to),
        });
      },
      sendStatus: async (ticket: string, cursor: string, extra: string, timelineMd: string, to?: ChatRef): Promise<void> => {
        this.appendMessage({
          role: 'bot',
          kind: 'result',
          title: `${ticket} 状态`,
          text: `**当前节点：** ${cursor}\n${extra}\n\n---\n\n${timelineMd}`,
          color: 'turquoise',
          rootId: rootIdOf(to),
        });
      },
      sendResult: async (title: string, body: string, footer?: string, to?: ChatRef): Promise<string> => {
        const msg = this.appendMessage({
          role: 'bot',
          kind: 'result',
          title,
          text: cleanDisplayMentions(body),
          footer,
          color: /未完成|失败|异常/.test(title) ? 'orange' : 'turquoise',
          rootId: rootIdOf(to),
        });
        return msg.id;
      },
      pendingLabels: (ticket?: string): string[] => {
        const out: string[] = [];
        for (const c of this.pendingChoices.values()) if (!ticket || c.ticket === ticket) out.push(`${c.ticket}:待选择`);
        for (const g of this.pendingConfirms.values()) if (!ticket || g.ticket === ticket) out.push(`${g.ticket}:${g.mode === 'gate' ? '待审批' : '待确认'}`);
        return out;
      },
      sendOutput: async (draft: OutputDraft, to?: ChatRef, resolution?: OutputResolution, opts?: { replaceMessageId?: string }): Promise<string | undefined> => {
        const chatId = chatIdOf(to) ?? PLAYGROUND_CHAT_ID;
        const rootId = rootIdOf(to);
        const rec = createOutputRecord(draft, { chatId, rootId }, resolution ?? resolveOutput(draft.repo, draft.stage, draft.override));
        const replaceTarget = opts?.replaceMessageId
          ? this.messages.find((m) => m.id === opts.replaceMessageId && m.kind === 'progress')
          : undefined;
        if (replaceTarget) {
          replaceTarget.kind = 'output';
          replaceTarget.project = draft.project;
          replaceTarget.title = rec.title;
          replaceTarget.outputId = rec.id;
          replaceTarget.level = rec.level;
          replaceTarget.color = undefined;
          replaceTarget.text = undefined;
          replaceTarget.footer = undefined;
          replaceTarget.rootId = rootId;
          bindOutputMessage(rec.id, replaceTarget.id);
          this.saveToDisk();
          return replaceTarget.id;
        }
        const msg = this.appendMessage({
          role: 'bot',
          kind: 'output',
          project: draft.project,
          title: rec.title,
          outputId: rec.id,
          level: rec.level,
          rootId,
        });
        bindOutputMessage(rec.id, msg.id);
        return msg.id;
      },
      startProgress: async (snapshot: ProgressSnapshot, to?: ChatRef): Promise<string | undefined> => {
        const { bodyMd, footer } = formatProgressBody(snapshot);
        const msg: PlaygroundMessage = {
          id: `pg_msg_${this.seq++}_${randomUUID().slice(0, 8)}`,
          at: new Date().toISOString(),
          role: 'bot',
          kind: 'progress',
          project: snapshot.project,
          title: snapshot.heading,
          text: bodyMd,
          footer,
          color: 'blue',
          rootId: rootIdOf(to),
        };
        this.messages.push(msg);
        return msg.id;
      },
      updateProgress: async (messageId: string, snapshot: ProgressSnapshot): Promise<boolean> => {
        const target = this.messages.find((m) => m.id === messageId && m.kind === 'progress');
        if (!target) return false;
        const { bodyMd, footer } = formatProgressBody(snapshot);
        target.title = snapshot.heading;
        target.text = bodyMd;
        target.footer = footer;
        return true;
      },
      finishProgressError: async (messageId: string, title: string, body: string, footer?: string): Promise<boolean> => {
        const target = this.messages.find((m) => m.id === messageId && m.kind === 'progress');
        if (!target) return false;
        target.kind = 'result';
        target.color = 'orange';
        target.title = title;
        target.text = cleanDisplayMentions(body);
        target.footer = footer;
        this.saveToDisk();
        return true;
      },
      showOutput: async (id: string, level: OutputLevel): Promise<boolean> => {
        const target = [...this.messages].reverse().find((m) => m.kind === 'output' && m.outputId === id);
        if (!target) return false;
        target.level = level;
        this.saveToDisk();
        return true;
      },
      refreshOutputCard: async (id: string): Promise<boolean> => {
        const exists = this.messages.some((m) => m.kind === 'output' && m.outputId === id);
        if (exists) this.saveToDisk();
        return exists;
      },
      updateOutputSheet: async (messageId: string, sheetUrl: string, sheetNote?: string): Promise<boolean> => {
        const target = this.messages.find((m) => m.id === messageId && m.outputId);
        if (!target?.outputId) return false;
        attachOutputSheet(target.outputId, sheetUrl, sheetNote);
        this.saveToDisk();
        return true;
      },
      sendFiles: async (_ticketOrAlias: string, files: string[], to?: ChatRef): Promise<{ sent: string[]; failed: string[] }> => {
        const sent: string[] = [];
        const failed: string[] = [];
        const tables: PlaygroundCsvTable[] = [];
        for (const f of files) {
          const base = path.basename(f);
          try {
            if (/\.csv$/i.test(base) && fs.existsSync(f) && fs.statSync(f).size <= 512 * 1024) {
              const allRows = trimEmpty(parseCsv(fs.readFileSync(f, 'utf-8')));
              if (allRows.length > 0) {
                tables.push({
                  name: base,
                  rows: allRows.slice(0, 120),
                  totalRows: allRows.length,
                });
              }
            }
            sent.push(base);
          } catch {
            failed.push(base);
          }
        }
        if (tables.length) {
          const rootId = rootIdOf(to);
          const recentCard = [...this.messages]
            .reverse()
            .find((m) => m.role === 'bot' && (m.kind === 'output' || m.kind === 'result') && m.rootId === rootId);
          if (recentCard) {
            recentCard.csvTables = [...(recentCard.csvTables ?? []), ...tables];
            this.saveToDisk();
          } else {
            this.appendMessage({
              role: 'bot',
              kind: 'result',
              title: '📊 导出表格预览',
              text: `已生成本地表格附件：${tables.map((t) => `\`${t.name}\``).join('、')}`,
              csvTables: tables,
              rootId,
            });
          }
        }
        return { sent, failed };
      },
      openThread: async (_chatId: string, rootText: string): Promise<string | undefined> => {
        const msg = this.appendMessage({
          role: 'bot',
          kind: 'notice',
          tag: '新话题',
          text: cleanDisplayMentions(rootText),
          isThreadRoot: true,
        });
        return msg.id;
      },
      sendBugCard: async (card: Record<string, unknown>, to?: ChatRef): Promise<string | undefined> => {
        const headerTitle = ((card.header as { title?: { content?: string } } | undefined)?.title?.content ?? 'Bug 登记卡').trim();
        const bugMatch = /\b(BUG-\d{3,})\b/.exec(headerTitle);
        const bugLink = bugMatch ? `\n\n👉 可在控制台 [问题详情 #/bugs/${bugMatch[1]}](#/bugs/${bugMatch[1]}) 执行分诊与流转。` : '';
        const elements = Array.isArray(card.elements) ? (card.elements as Array<{ tag?: string; content?: string }>) : [];
        const bodyMd = elements
          .filter((el) => el.tag === 'markdown' && typeof el.content === 'string')
          .map((el) => el.content!)
          .join('\n\n');
        const msg = this.appendMessage({
          role: 'bot',
          kind: 'result',
          title: headerTitle,
          text: `${cleanDisplayMentions(bodyMd)}${bugLink}`,
          color: 'orange',
          rootId: rootIdOf(to),
        });
        return msg.id;
      },
      dropPending: (ticket: string): number => {
        let dropped = 0;
        for (const [k, c] of this.pendingChoices) {
          if (c.ticket === ticket) {
            this.pendingChoices.delete(k);
            this.markPendingResolved(c.messageId, { answer: '（已过期作废）' });
            c.resolve(DROPPED);
            dropped++;
          }
        }
        for (const [k, g] of this.pendingConfirms) {
          if (g.ticket === ticket) {
            this.pendingConfirms.delete(k);
            this.markPendingResolved(g.messageId, { decision: { approved: false, note: '已过期作废' } });
            g.resolveCommand?.(false);
            g.resolveGate?.({ approved: false, dropped: true });
            dropped++;
          }
        }
        return dropped;
      },
    };

    const self = this;
    this.ctx = {
      projects: [],
      cfg: { defaultProject: PLAYGROUND_DEMO_ALIAS, maxConcurrency: 2 },
      MAIN_CHAT: PLAYGROUND_CHAT_ID,
      port: this.port,
      log: (m: string) => this.logger(`[playground] ${m}`),
      active: this.active,
      sem: this.sem,
      adhoc: this.adhoc,
      startedAt: this.startedAt,
      boardOn: false,
      envFile: this.envFile,
      async startTicket(ticket: string, projectHint: string | undefined): Promise<string> {
        return `试聊沙箱仅作问答、快捷任务与需求/故障收录体验，不直接在沙箱内拉起后台开发工单（${ticket}${projectHint ? ` · ${projectHint}` : ''}）；配置飞书或运行 CLI orchestrate 后可驱动完整研发流水线。`;
      },
      execAdhoc(
        project: Project,
        commandText: string,
        corePrompt: string,
        slashRisks: string[],
        chain: number,
        opts?: { resumeSessionId?: string; origin?: string; chat?: ChatRef; prev?: LastRun; requester?: string; sourceMessageIds?: string[] },
      ): Promise<boolean> {
        return execAdhoc(self.ctx, project, commandText, corePrompt, slashRisks, chain, opts);
      },
      runFollowup(reply: string, chat?: ChatRef, quotedMessageId?: string, requester?: string, sourceMessageId?: string): Promise<void> {
        return runFollowup(self.ctx, reply, chat, quotedMessageId, requester, sourceMessageId);
      },
      draftRequirementFromChat(project: Project, last: LastRun): Promise<string | null> {
        return draftRequirementFromChat(self.ctx, project, last);
      },
    };
  }

  private sessionFile(): string {
    return path.join(dataDir(), 'playground-session.json');
  }

  private loadFromDisk(): void {
    try {
      const file = this.sessionFile();
      if (!fs.existsSync(file)) return;
      const raw = JSON.parse(fs.readFileSync(file, 'utf-8')) as StoredPlaygroundSession;
      if (Array.isArray(raw.messages)) {
        this.messages = raw.messages
          .filter((m) => m.kind !== 'progress')
          .map((m) => {
            // 进程重启后未决的内存 Promise 已消失，标记为已失效避免按钮悬空
            if (m.kind === 'choice' && !m.resolvedAnswer) return { ...m, resolvedAnswer: '（服务重启，旧待选项已关闭）' };
            if (m.kind === 'confirm' && !m.resolvedDecision) return { ...m, resolvedDecision: { approved: false, note: '服务重启，旧确认项已关闭' } };
            return m;
          });
        this.seq = this.messages.length + 1;
      }
      if (typeof raw.selectedProject === 'string') {
        this.selectedProject = raw.selectedProject;
      }
    } catch {
      this.messages = [];
    }
  }

  private saveToDisk(): void {
    try {
      const file = this.sessionFile();
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const tmp = `${file}.tmp`;
      const payload: StoredPlaygroundSession = {
        selectedProject: this.selectedProject,
        messages: this.messages.filter((m) => m.kind !== 'progress').slice(-200),
      };
      fs.writeFileSync(tmp, JSON.stringify(payload, null, 2), 'utf-8');
      fs.renameSync(tmp, file);
    } catch {
      /* ignore persistence error */
    }
  }

  private appendMessage(partial: Omit<PlaygroundMessage, 'id' | 'at'>): PlaygroundMessage {
    const msg: PlaygroundMessage = {
      ...partial,
      id: `pg_msg_${this.seq++}_${randomUUID().slice(0, 8)}`,
      at: new Date().toISOString(),
    };
    this.messages.push(msg);
    this.saveToDisk();
    return msg;
  }

  private markPendingResolved(
    messageId: string,
    res: { answer?: string; decision?: { approved: boolean; note?: string } },
  ): void {
    const msg = this.messages.find((m) => m.id === messageId);
    if (!msg) return;
    if (res.answer !== undefined) msg.resolvedAnswer = res.answer;
    if (res.decision !== undefined) msg.resolvedDecision = res.decision;
    this.saveToDisk();
  }

  /** 同步最新项目列表（含内置 demo-shop 兜底），并在需要时自动初始化 demo-shop 工作区 */
  syncProjects(ensureDemoProvisioned = false): PlaygroundProjectItem[] {
    const configured = fs.existsSync(this.envFile)
      ? readProjectsView(this.envFile).projects.filter((p) => p.alias && p.repo && fs.existsSync(path.resolve(p.repo)))
      : [];
    const items: PlaygroundProjectItem[] = configured.map((p) => ({
      alias: p.alias,
      repo: path.resolve(p.repo),
      prefix: p.prefix || 'APP',
      isDemo: p.alias === PLAYGROUND_DEMO_ALIAS,
    }));

    const demoDir = path.resolve(dataDir(), PLAYGROUND_DEMO_ALIAS);
    const hasDemo = items.some((p) => p.alias === PLAYGROUND_DEMO_ALIAS);
    if (!hasDemo) {
      if (ensureDemoProvisioned || items.length === 0 || this.selectedProject === PLAYGROUND_DEMO_ALIAS) {
        provisionDemoWorkspace(demoDir);
      }
      items.push({
        alias: PLAYGROUND_DEMO_ALIAS,
        repo: demoDir,
        prefix: PLAYGROUND_DEMO_PREFIX,
        isDemo: true,
      });
    }

    // 原地替换 ctx.projects，保持引用稳定
    const activeProjects: Project[] = items
      .filter((item) => !item.isDemo || fs.existsSync(item.repo))
      .map((item) => {
        const orig = configured.find((c) => c.alias === item.alias);
        return orig ? { ...orig, repo: item.repo } : { alias: item.alias, repo: item.repo, prefix: item.prefix };
      });
    this.ctx.projects.splice(0, this.ctx.projects.length, ...activeProjects);

    const sticky = readSticky(PLAYGROUND_CHAT_ID, activeProjects)?.alias;
    const preferred =
      (this.selectedProject && items.some((i) => i.alias === this.selectedProject) ? this.selectedProject : undefined) ??
      sticky ??
      configured[0]?.alias ??
      PLAYGROUND_DEMO_ALIAS;
    this.selectedProject = preferred;
    this.ctx.cfg.defaultProject = preferred;

    if (preferred === PLAYGROUND_DEMO_ALIAS && !fs.existsSync(demoDir)) {
      provisionDemoWorkspace(demoDir);
      if (!this.ctx.projects.some((p) => p.alias === PLAYGROUND_DEMO_ALIAS)) {
        this.ctx.projects.push({ alias: PLAYGROUND_DEMO_ALIAS, repo: demoDir, prefix: PLAYGROUND_DEMO_PREFIX });
      }
    }
    return items;
  }

  getState(): PlaygroundState {
    const projects = this.syncProjects(false);
    const currentProj = projects.find((p) => p.alias === this.selectedProject) ?? projects[0];
    const feishuConfigured = Boolean(
      process.env.FEISHU_APP_ID?.trim() && process.env.FEISHU_APP_SECRET?.trim() && process.env.FEISHU_CHAT_ID?.trim(),
    );
    const views: PlaygroundMessageView[] = this.messages.map((m) => {
      const th = m.rootId ? getThread(m.rootId) : m.isThreadRoot ? getThread(m.id) : null;
      const threadBadge = th?.req ? `需求话题 ${th.req}` : th?.bug ? `故障话题 ${th.bug}` : th?.ticket ? `工单话题 ${th.ticket}` : th?.run ? `问答话题 · ${th.run.project}` : undefined;
      if (m.kind === 'output' && m.outputId) {
        const record = readOutputRecord(m.outputId);
        if (record) {
          return {
            ...m,
            threadBadge,
            outputView: buildPlaygroundOutputView(record, m.level ?? record.level),
          };
        }
      }
      return { ...m, threadBadge };
    });
    return {
      chatId: PLAYGROUND_CHAT_ID,
      busy: this.inflight > 0,
      busyCount: this.inflight,
      selectedProject: this.selectedProject,
      projects,
      presets: buildPresetsForProject(currentProj),
      messages: views,
      feishuConfigured,
    };
  }

  private extractMessageSnippet(messageId: string): string {
    const msg = this.messages.find((m) => m.id === messageId);
    if (!msg) return '';
    if (msg.kind === 'output' && msg.outputId) {
      const rec = readOutputRecord(msg.outputId);
      if (rec) return `${rec.title}\n${rec.summary || rec.detail}`.slice(0, 500);
    }
    return (msg.text || msg.title || '').slice(0, 500);
  }

  async send(input: {
    text: string;
    project?: string;
    rootId?: string;
    quotedMessageId?: string;
    wait?: boolean;
    waitMs?: number;
  }): Promise<PlaygroundState> {
    const rawText = String(input.text ?? '').trim();
    if (!rawText) throw new Error('消息内容不能为空');

    if (input.project?.trim()) {
      this.selectedProject = input.project.trim();
    }
    const items = this.syncProjects(this.selectedProject === PLAYGROUND_DEMO_ALIAS);
    const chosen = items.find((i) => i.alias === this.selectedProject) ?? items[0];
    if (chosen) {
      if (chosen.isDemo && !fs.existsSync(chosen.repo)) {
        provisionDemoWorkspace(chosen.repo);
        this.syncProjects(true);
      }
      this.selectedProject = chosen.alias;
      this.ctx.cfg.defaultProject = chosen.alias;
      writeSticky(PLAYGROUND_CHAT_ID, chosen.alias);
    }

    const rootId = input.rootId?.trim() || undefined;
    const quotedMessageId = input.quotedMessageId?.trim() || undefined;
    const quotedSnippet = quotedMessageId ? this.extractMessageSnippet(quotedMessageId) : '';

    const userMsg = this.appendMessage({
      role: 'user',
      kind: 'user',
      project: this.selectedProject,
      text: rawText,
      rootId,
      quotedMessageId,
      quotedPreview: quotedSnippet ? quotedSnippet.replace(/\s+/g, ' ').slice(0, 90) : undefined,
    });

    const fullText = quotedSnippet && !rawText.includes(QUOTE_MARK) ? `${rawText}${QUOTE_MARK}\n${quotedSnippet}` : rawText;

    const job = this.processIncomingMessage({
      messageId: userMsg.id,
      text: fullText,
      rootId,
      quotedMessageId,
    });

    if (input.wait) {
      await job;
    } else {
      const waitMs = Math.max(0, Math.min(5_000, input.waitMs ?? 450));
      if (waitMs > 0) {
        await Promise.race([job, new Promise((r) => setTimeout(r, waitMs))]);
      }
    }
    return this.getState();
  }

  private async processIncomingMessage(m: {
    messageId: string;
    text: string;
    rootId?: string;
    quotedMessageId?: string;
  }): Promise<void> {
    this.inflight++;
    try {
      const origin: Origin = { chatId: PLAYGROUND_CHAT_ID, rootId: m.rootId };
      const th = m.rootId ? getThread(m.rootId) : null;
      const slash = parseSlash(m.text);

      // 若存在待点选卡片且用户直接打字回复了完全匹配的选项名，自动命中该选项
      if (!slash) {
        const cleanOwn = stripQuote(m.text).trim();
        const latestChoice = [...this.pendingChoices.values()].reverse()[0];
        if (latestChoice && latestChoice.options.includes(cleanOwn)) {
          await this.act({ kind: 'choose', pendingKey: latestChoice.key, answer: cleanOwn });
          return;
        }
      }

      if (slash) {
        const enriched =
          slash.kind === 'run' || slash.kind === 'followup'
            ? { ...slash, messageId: m.messageId, quotedMessageId: m.quotedMessageId }
            : slash;
        await dispatch(this.ctx, enriched, PLAYGROUND_USER_ID, origin);
        return;
      }

      if (isDefaultRunRouteEnabled()) {
        const outcome = routeBusinessMessage({
          text: m.text,
          chatId: PLAYGROUND_CHAT_ID,
          rootId: m.rootId,
          inThread: Boolean(m.rootId),
          quotedMessageId: m.quotedMessageId,
          th,
          projects: this.ctx.projects,
          defaultProject: this.ctx.cfg.defaultProject,
          mainChatId: PLAYGROUND_CHAT_ID,
        });
        if (outcome.kind === 'guide') {
          await this.port.notify(outcome.project?.alias ?? '助手', outcome.message, origin);
          return;
        }
        const cmd =
          outcome.command.kind === 'run' || outcome.command.kind === 'followup'
            ? { ...outcome.command, messageId: m.messageId, quotedMessageId: m.quotedMessageId }
            : outcome.command;
        await dispatch(this.ctx, cmd, PLAYGROUND_USER_ID, origin);
        return;
      }

      // 即使外部配置了 PIPELINE_DEFAULT_ROUTE=classify，沙箱也支持纯寒暄引导与默认 /run 体验
      const proj = this.ctx.projects.find((p) => p.alias === this.selectedProject) ?? this.ctx.projects[0] ?? null;
      if (/^(?:hello|hi|你好|您好|帮助|怎么用)$/i.test(stripQuote(m.text).trim())) {
        await this.port.notify(proj?.alias ?? '助手', composeBusinessGuide(proj), origin);
        return;
      }
      await dispatch(
        this.ctx,
        { kind: 'run', project: proj?.alias, text: m.text, messageId: m.messageId, quotedMessageId: m.quotedMessageId },
        PLAYGROUND_USER_ID,
        origin,
      );
    } catch (e) {
      this.ctx.log(`处理消息异常：${(e as Error).message}`);
      await this.port.notify('执行', `处理失败：${(e as Error).message.slice(0, 240)}`, {
        chatId: PLAYGROUND_CHAT_ID,
        rootId: m.rootId,
      });
    } finally {
      this.inflight = Math.max(0, this.inflight - 1);
      this.saveToDisk();
    }
  }

  async act(
    input:
      | { kind: 'output'; key: string; level: OutputLevel }
      | { kind: 'escalate'; key: string; target: 'req' | 'bug' }
      | { kind: 'choose'; pendingKey: string; answer: string }
      | { kind: 'confirm'; pendingKey: string; approved: boolean; note?: string }
      | { kind: 'select-project'; project: string },
  ): Promise<PlaygroundState> {
    this.syncProjects(false);
    if (input.kind === 'select-project') {
      const target = input.project.trim();
      this.selectedProject = target;
      this.syncProjects(target === PLAYGROUND_DEMO_ALIAS);
      writeSticky(PLAYGROUND_CHAT_ID, this.selectedProject);
      this.saveToDisk();
      return this.getState();
    }

    if (input.kind === 'output') {
      if (input.level !== 'concise' && input.level !== 'professional') throw new Error('展示档位不合法');
      await this.port.showOutput?.(input.key, input.level);
      return this.getState();
    }

    if (input.kind === 'escalate') {
      if (input.target !== 'req' && input.target !== 'bug') throw new Error('升级目标不合法');
      const cardMsg = [...this.messages].reverse().find((m) => m.kind === 'output' && m.outputId === input.key);
      if (!cardMsg) throw new Error('找不到对应的回复卡片');
      const cardAction: CardAction = { kind: 'escalate', key: input.key, target: input.target };
      const res = await handleOutputEscalation(this.ctx, cardAction, PLAYGROUND_USER_ID, {
        chatId: PLAYGROUND_CHAT_ID,
        messageId: cardMsg.id,
      });
      if (res === 'denied' || res === 'failed') throw new Error('当前卡片无法执行该升级操作');
      // 给异步弹出的多方案 chooseOption 卡片或新话题通知留一个微任务节拍以立即呈现在返回状态中
      await new Promise((r) => setTimeout(r, 40));
      return this.getState();
    }

    if (input.kind === 'choose') {
      const pending = this.pendingChoices.get(input.pendingKey);
      if (!pending) throw new Error('该待选项已处理或已失效');
      if (!pending.options.includes(input.answer)) throw new Error('所选答案不在候选列表中');
      this.pendingChoices.delete(input.pendingKey);
      this.markPendingResolved(pending.messageId, { answer: input.answer });
      pending.resolve(input.answer);
      await new Promise((r) => setTimeout(r, 80));
      return this.getState();
    }

    if (input.kind === 'confirm') {
      const pending = this.pendingConfirms.get(input.pendingKey);
      if (!pending) throw new Error('该待确认项已处理或已失效');
      this.pendingConfirms.delete(input.pendingKey);
      const cleanNote = input.note?.trim() || undefined;
      this.markPendingResolved(pending.messageId, { decision: { approved: Boolean(input.approved), note: cleanNote } });
      if (pending.mode === 'command') pending.resolveCommand?.(Boolean(input.approved));
      else pending.resolveGate?.({ approved: Boolean(input.approved), note: cleanNote });
      await new Promise((r) => setTimeout(r, 80));
      return this.getState();
    }

    throw new Error('未知操作类型');
  }

  reset(): PlaygroundState {
    for (const [k, c] of this.pendingChoices) {
      this.pendingChoices.delete(k);
      c.resolve(DROPPED);
    }
    for (const [k, g] of this.pendingConfirms) {
      this.pendingConfirms.delete(k);
      g.resolveCommand?.(false);
      g.resolveGate?.({ approved: false, dropped: true });
    }
    this.messages = [];
    this.seq = 1;
    clearInterruptedRunFor(PLAYGROUND_CHAT_ID);
    clearInterruptedRunFor(PLAYGROUND_CHAT_ID, undefined);
    try {
      // 清理本沙箱专属的群主线续聊指针，不影响真实飞书群指针
      const chatRunFile = path.join(dataDir(), 'last-runs', `${PLAYGROUND_CHAT_ID}.json`);
      if (fs.existsSync(chatRunFile)) fs.unlinkSync(chatRunFile);
    } catch {
      /* ignore */
    }
    this.saveToDisk();
    return this.getState();
  }
}

const runtimeCache = new Map<string, PlaygroundRuntime>();

export function getPlaygroundRuntime(envFile: string, logger?: (m: string) => void): PlaygroundRuntime {
  const cacheKey = `${path.resolve(dataDir())}::${path.resolve(envFile)}`;
  let rt = runtimeCache.get(cacheKey);
  if (!rt) {
    rt = new PlaygroundRuntime(envFile, logger);
    runtimeCache.set(cacheKey, rt);
  }
  return rt;
}
