import * as lark from '@larksuiteoapi/node-sdk';
import fs from 'node:fs';
import path from 'node:path';
import type { Answer } from '../backfill.js';
import {
  DEFAULT_TRANSIENT_CHOOSE_TTL_MS,
  DROPPED,
  PendingInteractionStore,
  splitTrailingRequest,
  type ChooseOptionOpts,
  type TextAnswerResult,
} from '../interaction/pendingStore.js';
import { resolveOutput, type OutputLevel, type OutputResolution } from '../output/configuration.js';
import { attachOutputSheet, bindOutputMessage, createOutputRecord, listOutputRecords, readOutputRecord, renderOutput, type OutputDraft, type OutputRecord } from '../output/records.js';
import { dataDir, removeFile } from '../paths.js';
import { type ChatRef, chatIdOf, type GateDecision, type GateOutputOptions, type InteractionPort, outputMatchesOrigin, rootIdOf } from '../ports.js';
import type { ProgressSnapshot } from '../progress.js';
import { getThread } from '../threads.js';
import type { OpenQuestion } from '../types.js';
import { GATE_CN } from '../voice.js';
import {
  chooseCard,
  confirmCard,
  dashboardCard,
  gateCard,
  outputCards,
  progressCard,
  questionsCard,
  resolvedCard,
  resultCard,
  statusCard,
  type CardAction,
  type QuestionItem,
} from './card.js';
import {
  attachmentRef,
  downloadQuotedResource,
  fetchPinnedFiles,
  fetchQuotedMessage,
  fetchRecentChatContext,
  fetchRecentThreadContext,
  filterThreadLookbackItems,
  isBotMentioned,
  isThreadChitchatNoise,
  MAIN_CHAT_LOOKBACK_WINDOW_MS,
  needsMainChatExplicitLookback,
  needsThreadContextLookback,
  parseMessageText,
  renderCardText,
  renderQuotedItems,
  THREAD_LOOKBACK_WINDOW_MS,
  type QuotedItem,
  type QuotedResourceRef,
  type ThreadListItem,
} from './contextLookback.js';
import { SheetService } from './sheet.js';
import { FeishuTransport, textMessage, type DeliveryTarget } from './transport.js';

export {
  attachmentRef,
  DEFAULT_TRANSIENT_CHOOSE_TTL_MS,
  DROPPED,
  filterThreadLookbackItems,
  isBotMentioned,
  isThreadChitchatNoise,
  MAIN_CHAT_LOOKBACK_WINDOW_MS,
  needsMainChatExplicitLookback,
  needsThreadContextLookback,
  parseMessageText,
  renderCardText,
  renderQuotedItems,
  splitTrailingRequest,
  textMessage,
  THREAD_LOOKBACK_WINDOW_MS,
  type ChooseOptionOpts,
  type QuotedItem,
  type QuotedResourceRef,
  type TextAnswerResult,
  type ThreadListItem,
};

export interface FeishuConfig {
  appId: string;
  appSecret: string;
  /** 编排器消息投递的群 chat_id（bot 须已入群） */
  chatId: string;
}

/** 一张卡上的一组问题（合并卡片：任一项被回答后原位更新，其余按钮保留） */
interface QuestionGroup {
  ticket: string;
  items: QuestionItem[];
  messageId?: string;
}

/** 只有明确 @bot 的群消息才交给 daemon 处理。 */
export interface IncomingMessage {
  chatId: string;
  text: string;
  sender: string;
  messageId: string;
  /** 消息里是否 @ 了机器人——@了就一定要回应，这是群里最基本的礼貌 */
  mentioned: boolean;
  /** 引用回复时被引用消息的 ID：引用的是机器人发过的结果卡 → 精确续那次会话（见 followup.runByCard） */
  quotedMessageId?: string;
  /** 话题根消息 id（message.root_id）。只有 inThread 为真时才是话题——普通引用回复也带 root_id */
  rootId?: string;
  /** 消息在话题里（message.thread_id 非空）。话题 = 会话：见 src/threads.ts */
  inThread: boolean;
  reportedAt?: string;
  attachments?: string[];
}

export function feishuConfigFromEnv(): FeishuConfig {
  const { FEISHU_APP_ID, FEISHU_APP_SECRET, FEISHU_CHAT_ID } = process.env;
  if (!FEISHU_APP_ID || !FEISHU_APP_SECRET || !FEISHU_CHAT_ID) {
    throw new Error('FeishuPort 需要环境变量 FEISHU_APP_ID / FEISHU_APP_SECRET / FEISHU_CHAT_ID');
  }
  return { appId: FEISHU_APP_ID, appSecret: FEISHU_APP_SECRET, chatId: FEISHU_CHAT_ID };
}

/**
 * 飞书交互端口薄门面：组合渠道无关 PendingInteractionStore、纯传输层 FeishuTransport
 * 与飞书引用/回看解析模块 contextLookback。回调路由与 SDK 解耦，handleCardAction 可单测。
 */
export class FeishuPort implements InteractionPort {
  onBugAction?: (value: CardAction, note: string | undefined, actor: string | undefined, context?: { chatId?: string; messageId?: string }) => Promise<Record<string, unknown> | 'failed'>;
  onEscalateAction?: (value: CardAction, operator: string | undefined, context?: { chatId?: string; messageId?: string }) => Promise<Record<string, unknown> | 'failed' | 'denied'>;
  onReqFeedbackAction?: (value: CardAction, note: string | undefined, operator: string | undefined, context?: { chatId?: string; messageId?: string }) => Promise<Record<string, unknown> | 'failed' | 'denied'>;
  routeChat?: (ticketOrAlias: string) => string | undefined;
  routeThread?: (ticket: string) => string | undefined;
  quietMain?: (ticket: string) => boolean;

  private pendingStore?: PendingInteractionStore<QuestionGroup>;
  private transportSvc?: FeishuTransport;
  private sheetSvc?: SheetService;
  private outputByMessage?: Map<string, string>;

  constructor(
    private client: lark.Client,
    private ws: lark.WSClient | null,
    private cfg: FeishuConfig,
  ) {}

  /** 懒初始化：兼容单测用 Object.create(FeishuPort.prototype) 绕过构造函数实例化 */
  private store(): PendingInteractionStore<QuestionGroup> {
    return (this.pendingStore ??= new PendingInteractionStore<QuestionGroup>());
  }

  private transport(): FeishuTransport {
    return (this.transportSvc ??= new FeishuTransport(this.client, this.cfg.chatId));
  }

  private outputMap(): Map<string, string> {
    return (this.outputByMessage ??= new Map<string, string>());
  }

  static async create(cfg: FeishuConfig, onMessage?: (m: IncomingMessage) => void): Promise<FeishuPort> {
    const client = new lark.Client({ appId: cfg.appId, appSecret: cfg.appSecret });
    const ws = new lark.WSClient({ appId: cfg.appId, appSecret: cfg.appSecret });
    const port = new FeishuPort(client, ws, cfg);

    let botOpenId: string | undefined;
    try {
      const info = (await client.request({ method: 'GET', url: '/open-apis/bot/v3/info' })) as { bot?: { open_id?: string }; data?: { bot?: { open_id?: string } } };
      botOpenId = info?.bot?.open_id ?? info?.data?.bot?.open_id;
    } catch {
      /* 见下一行日志 */
    }
    if (!botOpenId) console.log('[feishu] 未取到机器人 open_id，消息指令已停用；卡片按钮仍可操作');

    const handlers: Record<string, (data: never) => Promise<unknown>> = {
      'card.action.trigger': (async (data: { action?: { value?: unknown; form_value?: Record<string, string> }; operator?: { open_id?: string }; context?: { open_chat_id?: string; open_message_id?: string } }) => {
        const update = await port.handleCardAction(
          data?.action?.value as CardAction | undefined,
          data?.action?.form_value,
          data?.operator?.open_id,
          { chatId: data?.context?.open_chat_id, messageId: data?.context?.open_message_id },
        );
        if (update === 'denied') {
          const actionKind = (data?.action?.value as CardAction | undefined)?.kind;
          const denyMsg = actionKind === 'req-feedback'
            ? '这张交付验收卡仅限需求提出人或处理人确认'
            : '这张卡只有指定的人能处理（需求排期卡只认项目负责人）';
          return { toast: { type: 'warning', content: denyMsg } };
        }
        if (update === 'failed') {
          const actionKind = (data.action?.value as CardAction)?.kind;
          const errMsg = actionKind === 'bug'
            ? 'Bug操作未完成，请查看提示并使用最新材料'
            : actionKind === 'escalate'
              ? '转单未完成，请稍后重试'
              : actionKind === 'req-feedback'
                ? '验收反馈未完成，请稍后重试'
                : '展开失败，原卡已保留，请稍后重试';
          return { toast: { type: 'error', content: errMsg } };
        }
        return update
          ? { toast: { type: 'success', content: '已收到' }, card: { type: 'raw', data: update } }
          : { toast: { type: 'info', content: '该卡片已处理或已过期' } };
      }) as (data: never) => Promise<unknown>,
    };
    if (onMessage) {
      handlers['im.message.receive_v1'] = (async (data: {
        message?: {
          chat_id?: string;
          content?: string;
          message_id?: string;
          message_type?: string;
          parent_id?: string;
          root_id?: string;
          thread_id?: string;
          mentions?: Array<{ key?: string; id?: string | { open_id?: string }; name?: string }>;
          create_time?: string;
        };
        sender?: { sender_id?: { open_id?: string } };
      }) => {
        const parsed = parseMessageText(data?.message?.content, data?.message?.message_type);
        let mentions = data?.message?.mentions;
        if (botOpenId && !mentions?.length && parsed?.mentioned && data.message?.message_id) {
          try {
            const full = await client.im.message.get({ path: { message_id: data.message.message_id } });
            mentions = full.data?.items?.[0]?.mentions;
          } catch { /* An unverified mention cannot authorize a command. */ }
        }
        const mentioned = isBotMentioned(mentions, botOpenId);
        if (!mentioned) {
          console.log(`[feishu] 忽略未明确 @机器人的消息 ${data.message?.message_id ?? '-'}`);
          return { code: 0 };
        }
        if (parsed) {
          let text = parsed.text;
          const attachments: string[] = [];
          if (parsed.images?.length) {
            const mid = data.message?.message_id ?? '';
            const saved = await Promise.all(parsed.images.map((k) => port.downloadQuotedResource({ messageId: mid, fileKey: k, marker: '', kind: 'image' })));
            attachments.push(...saved.filter((item): item is string => !!item));
            const lines = saved.map((s) => (s ? `[图片已保存：${s}——可用 Read 工具查看]` : '[图片，下载失败未解析]'));
            text = [text, ...lines].filter(Boolean).join('\n');
          }
          const inThread = !!data.message?.thread_id;
          const quoteIsThreadRoot = inThread && !!data.message?.parent_id && data.message.parent_id === data.message.root_id && !!getThread(data.message.root_id);
          if (data.message?.root_id || data.message?.thread_id) {
            console.log(`[feishu] 消息 ${data.message?.message_id} root=${data.message?.root_id ?? '-'} thread=${data.message?.thread_id ?? '-'} parent=${data.message?.parent_id ?? '-'}`);
          }
          let hasExplicitQuote = false;
          if (data.message?.parent_id && !quoteIsThreadRoot) {
            const quoted = await port.fetchQuoted(data.message.parent_id, attachments);
            if (quoted) {
              hasExplicitQuote = true;
              text = `${text}\n\n【用户引用的消息】\n${quoted}`;
            } else {
              void port.notify('引用', '你引用的那条消息我没能拉取到内容（可能过久或权限不足），下面只按你这句话本身处理。如需分析引用内容，请粘成文字重发。');
            }
          }
          if (inThread && data.message?.thread_id && !hasExplicitQuote && needsThreadContextLookback(text, false)) {
            const msgNowMs = data.message?.create_time && Number.isFinite(Number(data.message.create_time))
              ? Number(data.message.create_time)
              : Date.now();
            const lookback = await port.fetchRecentThreadContext(data.message.thread_id, {
              currentMessageId: data.message?.message_id ?? '',
              rootId: data.message?.root_id,
              botOpenId,
              nowMs: msgNowMs,
              attachments,
            });
            if (lookback) {
              text = `${text}\n\n【本话题楼上刚补充的上下文】（仅提取与当前指令直接相关的核心问题，忽略无关讨论）\n${lookback}`;
            }
          } else if (!inThread && data.message?.chat_id && !hasExplicitQuote && needsMainChatExplicitLookback(text, false)) {
            const msgNowMs = data.message?.create_time && Number.isFinite(Number(data.message.create_time))
              ? Number(data.message.create_time)
              : Date.now();
            const lookback = await port.fetchRecentChatContext(data.message.chat_id, {
              currentMessageId: data.message?.message_id ?? '',
              botOpenId,
              nowMs: msgNowMs,
              attachments,
            });
            if (lookback) {
              text = `${text}\n\n【本话题楼上刚补充的上下文】（来自本群主线近 45 分钟楼上相关发言，仅提取与当前指令直接相关的核心问题，忽略无关讨论）\n${lookback}`;
            }
          }
          onMessage({
            chatId: data.message?.chat_id ?? '',
            text,
            mentioned,
            sender: data.sender?.sender_id?.open_id ?? 'unknown',
            messageId: data.message?.message_id ?? '',
            quotedMessageId: data.message?.parent_id,
            rootId: data.message?.root_id,
            inThread,
            attachments,
            ...(data.message?.create_time && Number.isFinite(Number(data.message.create_time)) ? { reportedAt: new Date(Number(data.message.create_time)).toISOString() } : {}),
          });
        }
        return { code: 0 };
      }) as (data: never) => Promise<unknown>;
    }

    ws.start({ eventDispatcher: new lark.EventDispatcher({}).register(handlers) });
    return port;
  }

  private async pointMain(ticket: string, what: string): Promise<void> {
    const { chatId, rootId } = this.targetFor(ticket);
    if (!rootId || !this.quietMain?.(ticket)) return;
    await this.transport().postMsg(`[${ticket}] 需要你决策：${what}（卡在 ${ticket} 的话题里）`, { chatId });
  }

  private chatFor(ticketOrAlias: string, explicit?: ChatRef): string | undefined {
    return chatIdOf(explicit) ?? this.routeChat?.(ticketOrAlias);
  }

  private targetFor(ticketOrAlias: string, explicit?: ChatRef): DeliveryTarget {
    if (explicit !== undefined) return { chatId: chatIdOf(explicit), rootId: rootIdOf(explicit) };
    return { chatId: this.routeChat?.(ticketOrAlias), rootId: this.routeThread?.(ticketOrAlias) };
  }

  react(messageId: string, emoji: 'Get' | 'DONE' | 'THUMBSUP' | 'GLANCE' = 'Get'): Promise<void> {
    return this.transport().react(messageId, emoji);
  }

  pinnedFiles(chatId: string, limit = 3): Promise<Array<{ name: string; path: string }>> {
    return fetchPinnedFiles(this.client, chatId, limit);
  }

  sheets(): SheetService {
    return (this.sheetSvc ??= new SheetService(this.client));
  }

  sendFiles(ticketOrAlias: string, files: string[], to?: ChatRef): Promise<{ sent: string[]; failed: string[] }> {
    return this.transport().sendFiles(files, this.targetFor(ticketOrAlias, to));
  }

  handleCardAction(
    value: CardAction | undefined,
    formValue?: Record<string, string>,
    operator?: string,
    context?: { chatId?: string; messageId?: string },
  ): Record<string, unknown> | null | 'denied' | Promise<Record<string, unknown> | 'failed' | 'denied'> {
    if (!value?.key) return null;
    if (value.kind === 'bug') return this.onBugAction ? this.onBugAction(value, formValue?.note?.trim(), operator, context) : 'denied';
    if (value.kind === 'escalate') return this.onEscalateAction ? this.onEscalateAction(value, operator, context) : 'denied';
    if (value.kind === 'req-feedback') return this.onReqFeedbackAction ? this.onReqFeedbackAction(value, formValue?.note?.trim(), operator, context) : 'denied';
    if (value.kind === 'output') {
      if (value.level !== 'concise' && value.level !== 'professional') return null;
      const record = readOutputRecord(value.key);
      if (!record || (record.stage === 'confirmation' && record.sourceRef) || !record.chatId || !record.messageId || record.chatId !== context?.chatId || record.messageId !== context?.messageId) return 'denied';
      const cards = outputCards(record, value.level);
      const target = { chatId: record.chatId, rootId: record.rootId };
      const needsAttachment = value.level === 'professional' && record.detail.length > 6000 && !this.hasOutputAttachment(record.id);
      if (cards.length > 1 || needsAttachment) {
        return this.transport().prepareOutputUpdate(cards, target).then(async (card) => {
          if (card !== 'failed' && needsAttachment) await this.sendOutputAttachment(record, target);
          return card;
        });
      }
      return cards[0];
    }
    const note = formValue?.note?.trim() || undefined;
    const outcome = this.store().resolveByAction(
      value.key,
      () => (value.kind === 'gate' ? (value.decision ?? 'reject') : (value.answer ?? '')),
      note,
      operator,
    );
    if (outcome.status === 'missing') return null;
    if (outcome.status === 'denied') return 'denied';
    const { entry: p, result } = outcome;
    if (p.group) {
      const item = p.group.items.find((i) => i.key === value.key);
      if (item) {
        item.answer = result;
        item.note = note;
      }
      return questionsCard(p.group.ticket, p.group.items);
    }
    return resolvedCard(p.resolvedTitle, p.contextBody, result, note);
  }

  sendBugCard(card: Record<string, unknown>, to: ChatRef): Promise<string | undefined> {
    return this.transport().postCard(card, to);
  }

  sendReqDeliveryCard(card: Record<string, unknown>, to: ChatRef): Promise<string | undefined> {
    return this.transport().postCard(card, to);
  }

  pendingLabels(ticket?: string): string[] {
    return this.store().pendingLabels(ticket);
  }

  dropPending(ticket: string): number {
    return this.store().dropPending(ticket);
  }

  tryAnswerByText(
    text: string,
    allowFreeText = false,
    onlyTicket?: string,
    sender?: string,
    origin?: { chatId?: string; rootId?: string },
  ): TextAnswerResult {
    return this.store().tryAnswerByText(text, allowFreeText, onlyTicket, sender, origin, (group, key, matched) => {
      const item = group.items.find((i) => i.key === key);
      if (item) {
        item.answer = matched.answer;
        item.note = matched.note;
      }
      if (group.messageId) void this.transport().patchCard(group.messageId, questionsCard(group.ticket, group.items));
    });
  }

  async askQuestions(ticket: string, questions: OpenQuestion[]): Promise<Answer[]> {
    const target = this.targetFor(ticket);
    const s = this.store();
    const group: QuestionGroup = {
      ticket,
      items: questions.map((q) => ({ q, key: s.nextKey(`ans:${ticket}:${q.id}`) })),
    };
    const waits = group.items.map((it) =>
      s.waitFor(it.key, `${ticket} ${it.q.id} 已回答`, `**${it.q.question}**`, {
        kind: 'answer',
        label: it.q.id,
        options: it.q.options,
        group,
        ticket,
        chatId: target.chatId ?? this.cfg.chatId,
        rootId: target.rootId,
      }).then(({ value, note }) => ({ id: it.q.id, question: it.q.question, answer: value, note })),
    );
    group.messageId = await this.transport().postCard(questionsCard(ticket, group.items), target);
    await this.pointMain(ticket, `回答 ${group.items.length} 个问题`);
    return Promise.all(waits);
  }

  async confirmGate(
    ticket: string,
    gate: string,
    summary: string,
    concerns: string[],
    detail?: string,
    opts?: GateOutputOptions,
  ): Promise<GateDecision> {
    const key = this.store().nextKey(`gate:${ticket}:${gate}`);
    const target = this.targetFor(ticket);
    const wait = this.store().waitFor(key, `${ticket} 卡点 ${gate} 已处理`, summary, {
      kind: 'gate',
      label: gate,
      ticket,
      allowed: opts?.allowed,
      chatId: target.chatId ?? this.cfg.chatId,
      rootId: target.rootId,
    });
    const record = createOutputRecord({ repo: opts?.repo, project: opts?.project, stage: 'confirmation', title: `${ticket} ${gate}`,
      summary, detail: opts?.fullDetail ?? detail ?? summary, risks: concerns,
      actions: opts?.actions ?? ['通过后继续后续流程；驳回后按意见修订，再次确认。'], evidence: [], materialRevision: opts?.materialRevision, sourceRef: ticket },
      { chatId: target.chatId ?? this.cfg.chatId, rootId: target.rootId }, opts?.resolution ?? resolveOutput(opts?.repo, 'confirmation'));
    const display = outputCards(record, 'concise');
    const firstBody = ((display[0].elements as Array<{ text?: { content?: string } }>)[0].text?.content) ?? renderOutput(record, 'concise');
    const card = gateCard(ticket, gate, firstBody, [], key, record.level === 'professional' ? detail?.slice(0, 3000) : undefined);
    const base = process.env.PREVIEW_BASE_URL?.trim().replace(/\/+$/, '');
    if (base) (card.elements as Record<string, unknown>[]).push({ tag: 'div', text: { tag: 'lark_md', content: `[查看${opts?.materialRevision === undefined ? '' : `第 ${opts.materialRevision} 版`}完整材料](${base}/#/outputs/${encodeURIComponent(record.id)})` } });
    const mid = await this.transport().postCard(card, target);
    if (mid) bindOutputMessage(record.id, mid);
    for (const continuation of display.slice(1)) await this.transport().postCard(continuation, target);
    const fullDetail = opts?.fullDetail ?? detail;
    if (fullDetail?.trim()) await this.sendOutput({ repo: opts?.repo, project: opts?.project, stage: 'confirmation', title: `${ticket} ${gate} · 材料`, summary: `此卡只展示材料；通过、驳回请使用原确认卡。${fullDetail.length > 6000 ? '完整材料较长，另附 Markdown 文件。' : ''}`, detail: fullDetail, risks: concerns, actions: [], evidence: [], materialRevision: opts?.materialRevision }, { ...target, chatId: target.chatId ?? this.cfg.chatId }, { level: 'concise', source: record.levelSource, revision: record.configRevision });
    await this.pointMain(ticket, `${GATE_CN[gate] ?? gate} 通过 / 驳回`);
    const { value, note } = await wait;
    return { approved: value === 'approve', note, ...(value === DROPPED ? { dropped: true } : {}) };
  }

  async notify(ticket: string, message: string, to?: ChatRef): Promise<void> {
    await this.transport().postMsg(`[${ticket}] ${message}`, this.targetFor(ticket, to));
  }

  async broadcast(ticket: string, message: string, force = false): Promise<void> {
    const rootId = this.routeThread?.(ticket);
    if (!rootId) return this.notify(ticket, message);
    if (!force && this.quietMain?.(ticket)) {
      await this.transport().postMsg(`[${ticket}] ${message}`, { rootId });
      return;
    }
    await Promise.all([
      this.transport().postMsg(`[${ticket}] ${message}\n（卡片与详情在 ${ticket} 的话题里）`, { chatId: this.routeChat?.(ticket) }),
      this.transport().postMsg(`[${ticket}] ${message}`, { rootId }),
    ]);
  }

  openTicketThread(ticket: string, headline: string): Promise<string | undefined> {
    return this.transport().postMsg(`[${ticket}] ${headline}`, { chatId: this.routeChat?.(ticket) });
  }

  openThread(chatId: string, text: string): Promise<string | undefined> {
    return this.transport().postMsg(text, { chatId });
  }

  async sendReport(ticket: string, title: string, markdown: string): Promise<void> {
    await this.sendResult(`${title} · ${ticket}`, markdown, undefined, this.chatFor(ticket));
  }

  private downloadQuotedResource(ref: QuotedResourceRef): Promise<string | null> {
    return downloadQuotedResource(this.client, ref);
  }

  fetchQuoted(messageId: string, attachments?: string[]): Promise<string | null> {
    return fetchQuotedMessage(this.client, messageId, attachments);
  }

  fetchRecentThreadContext(
    threadId: string,
    opts: { currentMessageId: string; rootId?: string; botOpenId?: string; nowMs?: number; attachments?: string[] },
  ): Promise<string | null> {
    return fetchRecentThreadContext(this.client, threadId, opts);
  }

  fetchRecentChatContext(
    chatId: string,
    opts: { currentMessageId: string; botOpenId?: string; nowMs?: number; attachments?: string[] },
  ): Promise<string | null> {
    return fetchRecentChatContext(this.client, chatId, opts);
  }

  async sendResult(title: string, body: string, footer?: string, to?: ChatRef): Promise<string | undefined> {
    if (body.length <= 600) return this.transport().postMsg(`[${title}] ${body}${footer ? `\n\n${footer}` : ''}`, this.targetFor(title, to));
    const clipped = body.length > 8000 ? body.slice(0, 8000) + '\n\n…（输出过长已截断）' : body;
    return this.transport().postCard(resultCard(title, clipped, footer), this.targetFor(title, to));
  }

  private outputAttachmentPath(id: string): string {
    return path.join(dataDir(), 'outputs', `${id}.md`);
  }

  private hasOutputAttachment(id: string): boolean {
    return fs.existsSync(this.outputAttachmentPath(id));
  }

  private shouldAttachOutputDetail(record: OutputRecord, level: OutputLevel): boolean {
    if (record.detail.length <= 6000) return false;
    return record.stage === 'confirmation' || level === 'professional' || !record.summary.trim();
  }

  private async sendOutputAttachment(record: OutputRecord, to: { chatId: string; rootId?: string }): Promise<void> {
    if (this.hasOutputAttachment(record.id)) return;
    const file = this.outputAttachmentPath(record.id);
    fs.writeFileSync(file, record.detail, 'utf-8');
    const uploaded = await this.sendFiles(record.sourceRef ?? record.project ?? record.title, [file], to);
    if (uploaded.failed.length) {
      removeFile(file);
      await this.notify(record.title, '⚠ 完整材料附件发送失败；原文已保存，请稍后重发。审批前请确认已看到完整依据。', to);
    }
  }

  async sendOutput(draft: OutputDraft, to?: ChatRef, resolution?: OutputResolution, opts?: { replaceMessageId?: string }): Promise<string | undefined> {
    const target = this.targetFor(draft.sourceRef ?? draft.project ?? draft.title, to);
    const record = createOutputRecord(draft, { chatId: target.chatId ?? this.cfg.chatId, rootId: target.rootId }, resolution);
    const cards = outputCards(record);
    let mid: string | undefined;
    if (opts?.replaceMessageId) {
      const patched = await this.transport().patchCard(opts.replaceMessageId, cards[0]);
      if (patched) mid = opts.replaceMessageId;
    }
    if (!mid) mid = await this.transport().postCard(cards[0], target);
    if (mid) {
      bindOutputMessage(record.id, mid);
      this.outputMap().set(mid, record.id);
    }
    for (const continuation of cards.slice(1)) await this.transport().postCard(continuation, target);
    if (this.shouldAttachOutputDetail(record, record.level)) {
      await this.sendOutputAttachment(record, { ...target, chatId: target.chatId ?? this.cfg.chatId });
    }
    return mid;
  }

  async startProgress(snapshot: ProgressSnapshot, to?: ChatRef): Promise<string | undefined> {
    try {
      return await this.transport().postCard(progressCard(snapshot), this.targetFor(snapshot.project, to));
    } catch (e) {
      console.warn(`[feishu] 进度卡发送失败（不影响主流程）：${(e as Error).message.slice(0, 120)}`);
      return undefined;
    }
  }

  updateProgress(messageId: string, snapshot: ProgressSnapshot): Promise<boolean> {
    if (!messageId) return Promise.resolve(false);
    return this.transport().patchCard(messageId, progressCard(snapshot));
  }

  finishProgressError(messageId: string, title: string, body: string, footer?: string): Promise<boolean> {
    if (!messageId) return Promise.resolve(false);
    return this.transport().patchCard(messageId, resultCard(title, body, footer, 'orange'));
  }

  async showOutput(id: string, level: OutputLevel, to?: ChatRef): Promise<boolean> {
    const record = readOutputRecord(id);
    if (!record?.messageId || record.stage === 'confirmation' || !outputMatchesOrigin(record, to ?? this.cfg.chatId)) return false;
    const cards = outputCards(record, level);
    const target = { chatId: record.chatId!, rootId: rootIdOf(to) ?? record.rootId };
    const prepared = await this.transport().prepareOutputUpdate(cards, target);
    if (prepared === 'failed') return false;
    const ok = await this.transport().patchCard(record.messageId, prepared);
    if (ok && level === 'professional' && record.detail.length > 6000) {
      await this.sendOutputAttachment(record, target);
    }
    return ok;
  }

  async updateOutputSheet(messageId: string, sheetUrl: string, sheetNote?: string, to?: ChatRef): Promise<boolean> {
    if (!messageId) return false;
    const id = this.outputMap().get(messageId) ?? listOutputRecords().find((r) => r.messageId === messageId)?.id;
    if (!id) return false;
    const current = readOutputRecord(id);
    if (!current || !outputMatchesOrigin(current, to ?? this.cfg.chatId)) return false;
    const updated = attachOutputSheet(id, sheetUrl, sheetNote);
    const cards = outputCards(updated, updated.level);
    return this.transport().patchCard(messageId, cards[0]);
  }

  async refreshOutputCard(id: string): Promise<boolean> {
    const record = readOutputRecord(id);
    if (!record?.messageId) return false;
    const cards = outputCards(record, record.level);
    return this.transport().patchCard(record.messageId, cards[0]);
  }

  async sendDashboard(config: string, runtime: string, tickets: string, to?: ChatRef): Promise<void> {
    await this.transport().postCard(dashboardCard(config, runtime, tickets), to);
  }

  async sendStatus(ticket: string, cursor: string, extra: string, timelineMd: string, to?: ChatRef): Promise<void> {
    await this.transport().postCard(statusCard(ticket, cursor, extra, timelineMd), this.targetFor(ticket, to));
  }

  async chooseOption(ticket: string, question: string, options: string[], to?: ChatRef, opts?: ChooseOptionOpts): Promise<string> {
    const key = this.store().nextKey(`choose:${ticket}`);
    const target = this.targetFor(ticket, to);
    const defaultTtl = /^REQ-\d+$/i.test(ticket) ? 0 : DEFAULT_TRANSIENT_CHOOSE_TTL_MS;
    const ttlMs = opts?.ttlMs ?? defaultTtl;
    const wait = this.store().waitFor(key, `${ticket} 已选择`, question, {
      kind: 'answer',
      label: opts?.label ?? '选择',
      options,
      ticket,
      strictOptions: true,
      allowed: opts?.allowed,
      chatId: target.chatId ?? this.cfg.chatId,
      rootId: target.rootId,
      dedupeKey: opts?.dedupeKey,
      ttlMs,
      onActor: opts?.onActor,
    });
    await this.transport().postCard(chooseCard(ticket, question, options, key), target);
    if (to === undefined) await this.pointMain(ticket, question.split('\n')[0].slice(0, 60));
    return (await wait).value;
  }

  async confirmCommand(ticket: string, what: string, to?: ChatRef): Promise<boolean> {
    const key = this.store().nextKey(`cmd:${ticket}`);
    const target = this.targetFor(ticket, to);
    const wait = this.store().waitFor(key, `${ticket} 操作已处理`, what, {
      kind: 'gate',
      label: '确认操作',
      chatId: target.chatId ?? this.cfg.chatId,
      rootId: target.rootId,
      ttlMs: DEFAULT_TRANSIENT_CHOOSE_TTL_MS,
    });
    await this.transport().postCard(confirmCard(ticket, what, key), target);
    return (await wait).value === 'approve';
  }

  close(): void {
    this.ws = null;
  }
}
