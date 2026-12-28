import * as lark from '@larksuiteoapi/node-sdk';
import fs from 'node:fs';
import path from 'node:path';
import type { Answer } from '../backfill.js';
import { imFileType, isImage } from '../outbox.js';
import { dataDir, removeFile } from '../paths.js';
import { getThread } from '../threads.js';
import { GATE_CN } from '../voice.js';
import { SheetService } from './sheet.js';
import { type ChatRef, chatIdOf, type GateDecision, type GateOutputOptions, type InteractionPort, outputMatchesOrigin, rootIdOf } from '../ports.js';
import { attachOutputSheet, bindOutputMessage, createOutputRecord, listOutputRecords, readOutputRecord, renderOutput, type OutputDraft, type OutputRecord } from '../output/records.js';
import { resolveOutput, type OutputLevel, type OutputResolution } from '../output/configuration.js';
import type { OpenQuestion } from '../types.js';
import {
  chooseCard,
  confirmCard,
  dashboardCard,
  gateCard,
  questionsCard,
  resolvedCard,
  resultCard,
  outputCards,
  progressCard,
  statusCard,
  type CardAction,
  type QuestionItem,
} from './card.js';
import type { ProgressSnapshot } from '../progress.js';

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

interface Pending {
  resolve: (value: { value: string; note?: string }) => void;
  resolvedTitle: string;
  /** 替换卡片保留的原始上下文（问题/摘要）——点完不能只剩结果 */
  contextBody: string;
  kind: 'answer' | 'gate';
  /** Q1 / plan-approval，用于文字回答时定位 */
  label: string;
  options?: string[];
  group?: QuestionGroup;
  /** 所属工单，供按工单过滤待答项 */
  ticket?: string;
  /**
   * 只接受选项匹配，自由文本不落位。控制流卡（chooseOption）必开：
   * 真机事故——「它的回答我不会了」被当自由文本答案落进低置信确认卡，意外确认建了工单。
   */
  strictOptions?: boolean;
  /** 只认这些人（open_id）的回答：需求排期卡只认负责人。空 = 谁都可以 */
  allowed?: string[];
  /** 卡片投递所在的群与话题作用域，防止 A 话题弹出的临时选择卡跨话题拦截 B 话题提问 */
  chatId?: string;
  rootId?: string;
  /** 同源去重键（如同一结果卡重复点击「转产品需求」）：新卡注册时自动作废旧卡 */
  dedupeKey?: string;
  /** 实际点击或文字回答该卡片的操作人 open_id 回调 */
  onActor?: (actor: string | undefined) => void;
  /** 临时交互卡超时自动释放定时器 */
  timer?: ReturnType<typeof setTimeout>;
}

/** 临时单选控制卡默认存活时间（30 分钟未点自动释放，防止长期驻留内存锁死后续对话；REQ-* 排期卡不限时） */
export const DEFAULT_TRANSIENT_CHOOSE_TTL_MS = 30 * 60 * 1000;

export interface ChooseOptionOpts {
  allowed?: string[];
  label?: string;
  dedupeKey?: string;
  /** 超时毫秒数；传 0 表示永不过期；未传时对非 REQ-* 临时选择卡默认 30 分钟过期 */
  ttlMs?: number;
  /** 卡片归位时回传实际操作人 open_id（供排期卡等自动记录实际处理人） */
  onActor?: (actor: string | undefined) => void;
}

/** dropPending 给等待方的值：卡被作废了（需求说明出了新版，旧确认卡不再算数） */
export const DROPPED = '__dropped__';

/** 调用方给的目标可以是群 id / Origin / 已解析的 {chatId, rootId}：统一成后者 */
function asTarget(to?: ChatRef | { chatId?: string; rootId?: string }): { chatId?: string; rootId?: string } {
  if (to === undefined) return {};
  if (typeof to === 'string') return { chatId: to };
  return { chatId: to.chatId, rootId: to.rootId };
}

/**
 * 普通消息的载体：纯文本消息不渲染 markdown，**加粗** 会原样显示成星号（2026-09-23 用户反馈）。
 * 改用富文本消息的 md 标签——仍是一条普通消息而不是卡片。正文带尖括号（「/new <需求>」这类用法示例）时退回纯文本：
 * md 会把它当标签吞掉；@ 人的 <at …></at> 两种载体都认，不算
 */
export function textMessage(text: string): { msgType: 'text' | 'post'; content: string } {
  if (/<(?!at\s|\/at>)/.test(text)) return { msgType: 'text', content: JSON.stringify({ text }) };
  return { msgType: 'post', content: JSON.stringify({ zh_cn: { content: [[{ tag: 'md', text }]] } }) };
}

const APPROVE = /^(通过|同意|批准|可以|没问题|ok|approve|yes|y)/i;
const REJECT = /^(驳回|不通过|拒绝|否决|reject|no|n)/i;

export type TextAnswerResult =
  | { status: 'resolved'; label: string; answer: string; note?: string }
  | { status: 'resolved-batch'; labels: string[]; answer: string; skipped: string[]; tail?: string }
  | { status: 'ambiguous'; detail: string }
  | { status: 'none' };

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

/**
 * 飞书交互端口：WebSocket 长连接（免公网）同时承载
 *  - card.action.trigger：卡片按钮 + 表单输入回调
 *  - im.message.receive_v1：群里 @bot 的自然语言/斜杠指令
 * 回调路由与 SDK 解耦：handleCardAction 可单测。
 */
export class FeishuPort implements InteractionPort {
  onBugAction?: (value: CardAction, note: string | undefined, actor: string | undefined, context?: { chatId?: string; messageId?: string }) => Promise<Record<string, unknown> | 'failed'>;
  onEscalateAction?: (value: CardAction, operator: string | undefined, context?: { chatId?: string; messageId?: string }) => Promise<Record<string, unknown> | 'failed' | 'denied'>;
  onReqFeedbackAction?: (value: CardAction, note: string | undefined, operator: string | undefined, context?: { chatId?: string; messageId?: string }) => Promise<Record<string, unknown> | 'failed' | 'denied'>;
  private pending = new Map<string, Pending>();
  private seq = 0;

  constructor(
    private client: lark.Client,
    private ws: lark.WSClient | null,
    private cfg: FeishuConfig,
  ) {}

  static async create(cfg: FeishuConfig, onMessage?: (m: IncomingMessage) => void): Promise<FeishuPort> {
    const client = new lark.Client({ appId: cfg.appId, appSecret: cfg.appSecret });
    const ws = new lark.WSClient({ appId: cfg.appId, appSecret: cfg.appSecret });
    const port = new FeishuPort(client, ws, cfg);

    // 「@我」要按 mentions 里的 open_id 判，不能「消息里有 @ 就算」：2026-09-13 真机——同事 @ 另一位同事让查两个编号，
    // 机器人抢答了。启动时取一次机器人自己的 open_id；不能确认身份时不执行消息指令。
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
          /** 引用回复时带上被引用消息的 ID——内容要另调 API 拉（需 im:message.group_msg 权限） */
          parent_id?: string;
          /** 回复链的根消息；话题里的消息 root_id 就是话题根。普通引用回复也有，所以话题判定看 thread_id */
          root_id?: string;
          /** 消息属于某个话题时非空 */
          thread_id?: string;
          /** 被 @ 的人：key 对应正文里的 @_user_N 占位，id.open_id 才能分清 @ 的是机器人还是同事 */
          mentions?: Array<{ key?: string; id?: string | { open_id?: string }; name?: string }>;
          create_time?: string;
        };
        sender?: { sender_id?: { open_id?: string } };
      }) => {
        const parsed = parseMessageText(data?.message?.content, data?.message?.message_type);
        // Verify the addressee before downloading attachments, expanding quotes,
        // answering cards, or handing a message to the daemon.
        let mentions = data?.message?.mentions;
        if (botOpenId && !mentions?.length && parsed?.mentioned && data.message?.message_id) {
          try {
            // Some rich-text events omit mentions. Read authoritative message
            // metadata instead of treating every @ placeholder as addressing us.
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
          // 仅为已验证 @机器人的富文本下载图片，并把路径接在正文后面。
          if (parsed.images?.length) {
            const mid = data.message?.message_id ?? '';
            const saved = await Promise.all(parsed.images.map((k) => port.downloadQuotedResource({ messageId: mid, fileKey: k, marker: '', kind: 'image' })));
            attachments.push(...saved.filter((item): item is string => !!item));
            const lines = saved.map((s) => (s ? `[图片已保存：${s}——可用 Read 工具查看]` : '[图片，下载失败未解析]'));
            text = [text, ...lines].filter(Boolean).join('\n');
          }
          const inThread = !!data.message?.thread_id;
          // 话题里每条消息的 parent 都是话题根：根消息只在第一轮有价值（会话已带着它），已绑定的话题不再每句重拉重拼
          // （2026-09-11 真机：每句都拖着「【用户引用的消息】+ 文件路径」，确认卡不可读、每轮白花 token）
          const quoteIsThreadRoot = inThread && !!data.message?.parent_id && data.message.parent_id === data.message.root_id && !!getThread(data.message.root_id);
          // 真机字段取值留痕（话题回复 / 引用回复 / 话题内引用 三种形态要对得上设计稿 §3.3 的假设）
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
              // 明说而不是拿半句话硬跑：引用内容没拉到时，下游只会看到这一句话本身
              void port.notify('引用', '你引用的那条消息我没能拉取到内容（可能过久或权限不足），下面只按你这句话本身处理。如需分析引用内容，请粘成文字重发。');
            }
          }
          // 子话题指代上文按需回看（4 层抗噪漏斗）：群主线 100% 不看；有明确引用不看；自包含具体问题不看；
          // 仅当子话题内出现「分析下上面这个问题 / 看下楼上说的」且无引用时，按需回看本话题近 2 小时内过滤水词后的有效人类补充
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

  /**
   * 群路由钩子（daemon 注入）：按工单号/项目别名找绑定群。
   * 优先级：调用方显式指定的 chatId（回到消息来源群）> 本钩子（项目绑定群）> 默认主群。
   * 工单生命周期通知（阶段结果/卡点/验收问题）没有"来源消息"，全靠本钩子路由到项目群。
   */
  routeChat?: (ticketOrAlias: string) => string | undefined;
  /** 工单话题钩子（daemon 注入）：工单绑了话题就把它的卡片/进度投进话题（src/threads.ts） */
  routeThread?: (ticket: string) => string | undefined;
  /**
   * 主线安静钩子（daemon 注入，拍板 2026-09-14）：业务受众的工单，过程只进话题；主线只发「需要你决策」的指路一句和收尾。
   * 业务方看主线要的是「什么时候轮到我」，不是每个阶段的开始结束
   */
  quietMain?: (ticket: string) => boolean;

  /** 决策卡发进话题后，主线指一句路（仅安静主线的工单；卡本身不重复发，避免两处待答） */
  private async pointMain(ticket: string, what: string): Promise<void> {
    const { chatId, rootId } = this.targetFor(ticket);
    if (!rootId || !this.quietMain?.(ticket)) return;
    await this.postMsg(`[${ticket}] 需要你决策：${what}（卡在 ${ticket} 的话题里）`, { chatId });
  }

  private chatFor(ticketOrAlias: string, explicit?: ChatRef): string | undefined {
    return chatIdOf(explicit) ?? this.routeChat?.(ticketOrAlias);
  }

  /**
   * 投递目标：调用方给了来源（Origin）就回到来源——话题里问的答进话题；
   * 没给来源的是工单生命周期消息，按工单绑定的群 + 工单话题路由
   */
  private targetFor(ticketOrAlias: string, explicit?: ChatRef): { chatId?: string; rootId?: string } {
    if (explicit !== undefined) return { chatId: chatIdOf(explicit), rootId: rootIdOf(explicit) };
    return { chatId: this.routeChat?.(ticketOrAlias), rootId: this.routeThread?.(ticketOrAlias) };
  }

  /** 发到群或话题：有 rootId 走 reply + reply_in_thread（回到话题），否则 create 到群 */
  /**
   * 给某条消息加表情回应（收到=「Get」、完成=DONE；emoji_type 键见飞书 emojis-introduce，EYES 不存在——真机 231001）：话题里的「确认」不再是一条文字消息——
   * 人刚打完字，机器人再复述一遍「继续上次执行《你刚说的》」只是噪音（2026-09-11 拍板）。失败无所谓
   */
  async react(messageId: string, emoji: 'Get' | 'DONE' | 'THUMBSUP' | 'GLANCE' = 'Get'): Promise<void> {
    try {
      await this.client.im.messageReaction.create({ path: { message_id: messageId }, data: { reaction_type: { emoji_type: emoji } } });
    } catch (e) {
      // 231003 = 消息已撤回（真机：同事发完又撤回重发），不值得告警
      const code = (e as { response?: { data?: { code?: number } } }).response?.data?.code;
      if (code !== 231003) console.warn(`[feishu] 表情回应失败 ${messageId}：${code ?? ''} ${(e as Error).message.slice(0, 100)}`);
    }
  }

  /**
   * 群里置顶（pin）的文件/图片：下载到本地，返回 {文件名, 路径}。
   * 真机 2026-09-11：同事把新提示词 xlsx 甩进话题后又 pin 了它，然后 @「你可以看到刚刚 pin 的消息」——
   * 话题里的文件消息此前被丢，pin 是人能想到的最自然的「指给你看」方式，得认
   */
  async pinnedFiles(chatId: string, limit = 3): Promise<Array<{ name: string; path: string }>> {
    const out: Array<{ name: string; path: string }> = [];
    try {
      const res = (await this.client.im.pin.list({ params: { chat_id: chatId, page_size: 10 } })) as { data?: { items?: Array<{ message_id?: string }> } };
      for (const p of (res?.data?.items ?? []).slice(0, limit)) {
        if (!p.message_id) continue;
        const m = (await this.client.im.message.get({ path: { message_id: p.message_id } })) as { data?: { items?: Array<{ msg_type?: string; body?: { content?: string } }> } };
        const it = m.data?.items?.[0];
        const ref = attachmentRef(it?.msg_type, it?.body?.content, p.message_id);
        if (!ref) continue;
        const saved = await this.downloadQuotedResource(ref);
        if (saved) out.push({ name: ref.name ?? path.basename(saved), path: saved });
      }
    } catch (e) {
      console.warn(`[feishu] 读取置顶消息失败：${(e as Error).message.slice(0, 120)}`);
    }
    return out;
  }

  private sheetSvc?: SheetService;
  /** 在线电子表格服务（会话表格产物的落点，见 feishu/sheet.ts）；共用同一个 lark client */
  sheets(): SheetService {
    return (this.sheetSvc ??= new SheetService(this.client));
  }

  /**
   * 代会话发文件/图片（出件箱，见 src/outbox.ts）：先上传拿 key，再以 file/image 消息发到目标（话题就回话题）。
   * 单个失败不影响其余；返回发成功与失败的文件名供调用方通报
   */
  async sendFiles(ticketOrAlias: string, files: string[], to?: ChatRef): Promise<{ sent: string[]; failed: string[] }> {
    const target = this.targetFor(ticketOrAlias, to);
    const sent: string[] = [];
    const failed: string[] = [];
    for (const f of files) {
      const name = path.basename(f);
      try {
        // SDK 对上传接口把 data 拆开了直接返回 { file_key }（2026-09-10 实测），其他接口是 { data: {...} }——两种都认
        if (isImage(name)) {
          const res = (await this.client.im.image.create({
            data: { image_type: 'message', image: fs.createReadStream(f) },
          })) as { image_key?: string; data?: { image_key?: string } } | undefined;
          const key = res?.image_key ?? res?.data?.image_key;
          if (!key) throw new Error('上传未返回 image_key');
          await this.post('image', JSON.stringify({ image_key: key }), target);
        } else {
          const res = (await this.client.im.file.create({
            data: { file_type: imFileType(name), file_name: name, file: fs.createReadStream(f) },
          })) as { file_key?: string; data?: { file_key?: string } } | undefined;
          const key = res?.file_key ?? res?.data?.file_key;
          if (!key) throw new Error('上传未返回 file_key');
          await this.post('file', JSON.stringify({ file_key: key }), target);
        }
        sent.push(name);
      } catch (e) {
        console.warn(`[feishu] 发送文件失败 ${name}：${(e as Error).message.slice(0, 160)}`);
        failed.push(name);
      }
    }
    return { sent, failed };
  }

  /** 发一条普通消息（markdown 能渲染就渲染，见 textMessage） */
  private async postMsg(text: string, to: { chatId?: string; rootId?: string }): Promise<string | undefined> {
    const m = textMessage(text);
    if (m.msgType === 'text') return this.post(m.msgType, m.content, to);
    try {
      return await this.post(m.msgType, m.content, to);
    } catch (e) {
      // 富文本被拒（md 内容不合法等）：退回纯文本，宁可不高亮也不能丢消息
      console.warn(`[feishu] 富文本消息发送失败，改发纯文本：${(e as Error).message.slice(0, 120)}`);
      return this.post('text', JSON.stringify({ text }), to);
    }
  }

  private async post(msgType: string, content: string, to: { chatId?: string; rootId?: string }): Promise<string | undefined> {
    if (to.rootId) {
      try {
        const res = (await this.client.im.message.reply({
          path: { message_id: to.rootId },
          data: { msg_type: msgType, content, reply_in_thread: true },
        })) as { data?: { message_id?: string } } | undefined;
        return res?.data?.message_id;
      } catch (e) {
        // 话题根被删/过期：退回群主线，不能让一条消息发不出去
        console.warn(`[feishu] 话题回复失败，改发群主线：${(e as Error).message.slice(0, 120)}`);
      }
    }
    const res = (await this.client.im.message.create({
      params: { receive_id_type: 'chat_id' },
      data: { receive_id: to.chatId ?? this.cfg.chatId, msg_type: msgType, content },
    })) as { data?: { message_id?: string } } | undefined;
    return res?.data?.message_id;
  }

  /** 回调核心（纯逻辑，可单测）：按 key 归位 pending，返回更新后的卡片；未命中返回 null */
  handleCardAction(value: CardAction | undefined, formValue?: Record<string, string>, operator?: string, context?: { chatId?: string; messageId?: string }): Record<string, unknown> | null | 'denied' | Promise<Record<string, unknown> | 'failed' | 'denied'> {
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
        return this.prepareOutputUpdate(cards, target).then(async (card) => {
          if (card !== 'failed' && needsAttachment) await this.sendOutputAttachment(record, target);
          return card;
        });
      }
      return cards[0];
    }
    const p = this.pending.get(value.key);
    if (!p) return null;
    if (p.allowed?.length && operator && !p.allowed.includes(operator)) return 'denied';
    if (p.timer) clearTimeout(p.timer);
    this.pending.delete(value.key);
    const result = value.kind === 'gate' ? (value.decision ?? 'reject') : (value.answer ?? '');
    const note = formValue?.note?.trim() || undefined;
    p.onActor?.(operator);
    p.resolve({ value: result, note });
    // 合并卡片：标记该项已答并重绘整卡，其余项的按钮必须保留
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

  private nextKey(prefix: string): string {
    return `${prefix}:${Date.now()}:${++this.seq}`;
  }

  /** 发送卡片，返回 message_id（用于后续原位更新） */
  private postCard(card: Record<string, unknown>, to?: ChatRef | { chatId?: string; rootId?: string }): Promise<string | undefined> {
    return this.post('interactive', JSON.stringify(card), asTarget(to));
  }

  sendBugCard(card: Record<string, unknown>, to: ChatRef): Promise<string | undefined> {
    return this.postCard(card, to);
  }

  sendReqDeliveryCard(card: Record<string, unknown>, to: ChatRef): Promise<string | undefined> {
    return this.postCard(card, to);
  }

  /** 先确保续卡可达，再返回首卡供回调替换，失败时保留原卡的风险信息。 */
  private async prepareOutputUpdate(cards: Record<string, unknown>[], to: { chatId: string; rootId?: string }): Promise<Record<string, unknown> | 'failed'> {
    try {
      for (const continuation of cards.slice(1)) {
        if (!await this.postCard(continuation, to)) throw new Error('续卡发送未返回消息编号');
      }
      return cards[0];
    } catch (e) {
      console.warn(`[feishu] 输出展开失败，原卡已保留：${(e as Error).message}`);
      return 'failed';
    }
  }

  /** 原位更新已发出的卡片（打字回答时用——回调窗口更新只在点按钮时可用） */
  private async patchCard(messageId: string, card: Record<string, unknown>): Promise<boolean> {
    try {
      await this.client.im.message.patch({ path: { message_id: messageId }, data: { content: JSON.stringify(card) } });
      return true;
    } catch (e) {
      console.warn(`[feishu] 卡片更新失败（不影响回答已记录）：${(e as Error).message}`);
      return false;
    }
  }

  /** 发送带表单的卡片；若该租户/客户端不支持表单则自动降级为纯按钮卡片 */
  private waitFor(
    key: string,
    resolvedTitle: string,
    contextBody: string,
    meta: {
      kind: 'answer' | 'gate';
      label: string;
      options?: string[];
      group?: QuestionGroup;
      ticket?: string;
      strictOptions?: boolean;
      allowed?: string[];
      chatId?: string;
      rootId?: string;
      dedupeKey?: string;
      ttlMs?: number;
      onActor?: (actor: string | undefined) => void;
    },
  ): Promise<{ value: string; note?: string }> {
    if (meta.dedupeKey) {
      for (const [oldKey, old] of [...this.pending.entries()]) {
        if (old.dedupeKey !== meta.dedupeKey) continue;
        if (old.timer) clearTimeout(old.timer);
        this.pending.delete(oldKey);
        old.resolve({ value: DROPPED });
      }
    }
    return new Promise((resolve) => {
      const timer = meta.ttlMs && meta.ttlMs > 0
        ? setTimeout(() => {
            const cur = this.pending.get(key);
            if (!cur) return;
            this.pending.delete(key);
            cur.resolve({ value: DROPPED });
          }, meta.ttlMs)
        : undefined;
      timer?.unref?.();
      this.pending.set(key, { resolve, resolvedTitle, contextBody, ...meta, timer });
    });
  }

  /** 当前待回答项；给出 ticket 则只列该工单的（供意图识别构建现场上下文） */
  pendingLabels(ticket?: string): string[] {
    return [...this.pending.values()].filter((p) => !ticket || p.ticket === ticket).map((p) => p.label);
  }

  /** 作废某工单/需求的全部待答卡：等待方收到 DROPPED。返回作废了几张 */
  dropPending(ticket: string): number {
    let n = 0;
    for (const [key, p] of [...this.pending.entries()]) {
      if (p.ticket !== ticket) continue;
      if (p.timer) clearTimeout(p.timer);
      this.pending.delete(key);
      p.resolve({ value: DROPPED });
      n++;
    }
    return n;
  }

  private matchesOriginScope(p: Pending, onlyTicket: string | undefined, origin?: { chatId?: string; rootId?: string }): boolean {
    if (!origin) return true;
    if (origin.chatId && p.chatId && p.chatId !== origin.chatId) return false;
    if (origin.rootId) {
      if (p.rootId && p.rootId !== origin.rootId) return false;
      if (!p.rootId && (!onlyTicket || p.ticket !== onlyTicket)) return false;
      return true;
    }
    // 主线发言：不跨话题触发子话题里弹出的临时单选控制卡（strictOptions）
    if (p.strictOptions && p.rootId) return false;
    return true;
  }

  /**
   * 用群里的一句话回答待确认卡片。
   * allowFreeText=false 时只接受明确表决/选项匹配，避免把指令误当成答案；
   * 支持 "Q2 不通过 页面报500" 形式指定目标并附带说明。
   */
  tryAnswerByText(
    text: string,
    allowFreeText = false,
    onlyTicket?: string,
    sender?: string,
    origin?: { chatId?: string; rootId?: string },
  ): TextAnswerResult {
    // 工单话题里的话只可能在答这张单的卡：别让别的单的 Q1 抢答；只认指定人的卡（排期卡）不让旁人打字答掉；跨话题临时卡不串扰
    const entries = [...this.pending.entries()].filter(
      ([, p]) =>
        (!onlyTicket || p.ticket === onlyTicket) &&
        (!sender || !p.allowed?.length || p.allowed.includes(sender)) &&
        this.matchesOriginScope(p, onlyTicket, origin),
    );
    if (!entries.length) return { status: 'none' };
    const labels = () => entries.map(([, p]) => p.label).join('、');
    const body0 = text.trim();

    // 「全部通过」「都无法验证」：一次答完所有待答项
    const batch = /^(全部|都|所有|all)\s*[:：]?\s*(.+)$/i.exec(body0);
    if (batch) {
      // 「全部通过，但是我还想…」：表决后跟一段明显是新诉求的长句，别塞进每一项的备注（2026-09-04 实测：
      // 一句新交互需求被灌进 6 个 Q 的补充说明还触发验收重跑）。拆出来交给上层提示开新单
      const { verdict: want, tail } = splitTrailingRequest(batch[2].trim());
      const done: string[] = [];
      const skipped: string[] = [];
      for (const [key, p] of entries) {
        const r = this.resolveOne(key, p, want, false, sender);
        if (r) done.push(p.label);
        else skipped.push(p.label);
      }
      if (!done.length) {
        return { status: 'ambiguous', detail: `没有哪一项的选项匹配「${want}」（待回答：${labels()}）` };
      }
      return { status: 'resolved-batch', labels: done, answer: want, skipped, tail };
    }

    // 「Q1 Q3 通过」：指定一个或多个目标
    const idm = /^((?:Q\d+[\s,，、]*)+)[：:\s]+(.+)$/i.exec(body0);
    if (idm) {
      const ids = (idm[1].match(/Q\d+/gi) ?? []).map((s) => s.toUpperCase());
      const body = idm[2].trim();
      const hit = entries.filter(([, p]) => ids.includes(p.label.toUpperCase()));
      const missing = ids.filter((id) => !entries.some(([, p]) => p.label.toUpperCase() === id));
      if (!hit.length) return { status: 'ambiguous', detail: `当前没有待回答的 ${ids.join('、')}（待回答：${labels()}）` };
      const done: string[] = [];
      const skipped = [...missing];
      let note: string | undefined;
      let resolvedAnswer = body;
      for (const [key, p] of hit) {
        const r = this.resolveOne(key, p, body, allowFreeText, sender);
        if (r) {
          done.push(p.label);
          note = r.note;
          resolvedAnswer = r.answer; // 选项匹配后的规范答案（剥掉附带说明）
        } else skipped.push(p.label);
      }
      if (!done.length) return { status: 'none' };
      return done.length === 1 && !skipped.length
        ? { status: 'resolved', label: done[0], answer: resolvedAnswer, note }
        : { status: 'resolved-batch', labels: done, answer: resolvedAnswer, skipped };
    }

    if (entries.length > 1) {
      const matched = entries
        .map(([key, p]) => ({ key, p, m: this.matchOne(p, body0, allowFreeText) }))
        .filter((x): x is { key: string; p: Pending; m: { answer: string; note?: string } } => x.m !== null);
      // 没有任何一张待答卡能匹配这句话（如正常业务提问）：直接放行，绝不劫持！
      if (!matched.length) return { status: 'none' };
      const hasQuestionIds = entries.some(([, p]) => /^Q\d+$/i.test(p.label) || Boolean(p.group));
      // 多张独立单选卡（非 Q1/Q2 合并问卷、非 gate）仅唯一 1 张匹配该选项时，直接归位
      if (matched.length === 1 && !allowFreeText && !hasQuestionIds && matched[0].p.kind !== 'gate') {
        const { key, p, m } = matched[0];
        this.commitOne(key, p, m, sender);
        return { status: 'resolved', label: p.label, answer: m.answer, note: m.note };
      }
      if (hasQuestionIds) {
        const qSample = entries.find(([, p]) => /^Q\d+$/i.test(p.label))?.[1] ?? entries[0][1];
        return {
          status: 'ambiguous',
          detail: `有 ${entries.length} 项待回答（${labels()}）：请点卡片按钮，或用「${qSample.label} 通过」指明，或用「全部通过」一次答完`,
        };
      }
      const cardNames = entries
        .map(([, p]) => (p.ticket && p.ticket !== p.label ? `${p.ticket}（${p.label}）` : p.label))
        .join('、');
      return {
        status: 'ambiguous',
        detail: `当前有 ${entries.length} 张待确认卡片（${cardNames}）：请直接点击对应卡片上的按钮完成选择`,
      };
    }

    const [key, p] = entries[0];
    const r = this.resolveOne(key, p, body0, allowFreeText, sender);
    return r ? { status: 'resolved', label: p.label, answer: r.answer, note: r.note } : { status: 'none' };
  }

  /** 纯匹配试算（无副作用）：判断一句话是否能作为某待答卡的有效回答 */
  private matchOne(
    p: Pending,
    body: string,
    allowFreeText: boolean,
  ): { answer: string; note?: string } | null {
    if (p.kind === 'gate') {
      if (APPROVE.test(body)) {
        return { answer: 'approve', note: body.replace(APPROVE, '').trim() || undefined };
      }
      if (REJECT.test(body)) {
        return { answer: 'reject', note: body.replace(REJECT, '').trim() || undefined };
      }
      return null;
    }
    const opt = p.options?.find((o) => body === o) ?? p.options?.find((o) => body.startsWith(o));
    if (opt) {
      return { answer: opt, note: body.slice(opt.length).trim() || undefined };
    }
    if (allowFreeText && !p.strictOptions) {
      return { answer: body };
    }
    return null;
  }

  private commitOne(key: string, p: Pending, matched: { answer: string; note?: string }, actor?: string): void {
    if (p.timer) clearTimeout(p.timer);
    this.pending.delete(key);
    p.onActor?.(actor);
    p.resolve({ value: matched.answer, note: matched.note });
    if (p.group) {
      const item = p.group.items.find((i) => i.key === key);
      if (item) {
        item.answer = matched.answer;
        item.note = matched.note;
      }
      // 打字回答无回调窗口，主动原位更新卡片
      if (p.group.messageId) void this.patchCard(p.group.messageId, questionsCard(p.group.ticket, p.group.items));
    }
  }

  /** 把一句话解析成某一项的答案并归位；无法解析返回 null */
  private resolveOne(
    key: string,
    p: Pending,
    body: string,
    allowFreeText: boolean,
    actor?: string,
  ): { answer: string; note?: string } | null {
    const matched = this.matchOne(p, body, allowFreeText);
    if (!matched) return null;
    this.commitOne(key, p, matched, actor);
    return matched;
  }

  /** 多个问题合并成一张卡片一次发出；每项被回答后原位更新，不再刷屏 */
  async askQuestions(ticket: string, questions: OpenQuestion[]): Promise<Answer[]> {
    const target = this.targetFor(ticket);
    const group: QuestionGroup = {
      ticket,
      items: questions.map((q) => ({ q, key: this.nextKey(`ans:${ticket}:${q.id}`) })),
    };
    const waits = group.items.map((it) =>
      this.waitFor(it.key, `${ticket} ${it.q.id} 已回答`, `**${it.q.question}**`, {
        kind: 'answer',
        label: it.q.id,
        options: it.q.options,
        group,
        ticket,
        chatId: target.chatId ?? this.cfg.chatId,
        rootId: target.rootId,
      }).then(({ value, note }) => ({ id: it.q.id, question: it.q.question, answer: value, note })),
    );
    group.messageId = await this.postCard(questionsCard(ticket, group.items), target);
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
    const key = this.nextKey(`gate:${ticket}:${gate}`);
    const target = this.targetFor(ticket);
    const wait = this.waitFor(key, `${ticket} 卡点 ${gate} 已处理`, summary, {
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
    const mid = await this.postCard(card, target);
    if (mid) bindOutputMessage(record.id, mid);
    for (const continuation of display.slice(1)) await this.postCard(continuation, target);
    // 独立材料卡对业务审批人直接可达；展开不重绘审批卡，也不会丢失审批备注。
    const fullDetail = opts?.fullDetail ?? detail;
    if (fullDetail?.trim()) await this.sendOutput({ repo: opts?.repo, project: opts?.project, stage: 'confirmation', title: `${ticket} ${gate} · 材料`, summary: `此卡只展示材料；通过、驳回请使用原确认卡。${fullDetail.length > 6000 ? '完整材料较长，另附 Markdown 文件。' : ''}`, detail: fullDetail, risks: concerns, actions: [], evidence: [], materialRevision: opts?.materialRevision }, { ...target, chatId: target.chatId ?? this.cfg.chatId }, { level: 'concise', source: record.levelSource, revision: record.configRevision });
    await this.pointMain(ticket, `${GATE_CN[gate] ?? gate} 通过 / 驳回`);
    const { value, note } = await wait;
    return { approved: value === 'approve', note, ...(value === DROPPED ? { dropped: true } : {}) };
  }

  async notify(ticket: string, message: string, to?: ChatRef): Promise<void> {
    await this.postText(ticket, message, to);
  }

  /**
   * 广播：工单绑了话题时主线与话题各一份（开工/收尾/上线/闭环/挂起这类别人也要看的）；
   * 主线那份点明详情在话题里——卡片都进了话题，只盯主线的人得知道去哪找
   */
  async broadcast(ticket: string, message: string, force = false): Promise<void> {
    const rootId = this.routeThread?.(ticket);
    if (!rootId) return this.notify(ticket, message);
    // 安静主线：过程只进话题；force（收尾/挂起/上线）照旧两边都发
    if (!force && this.quietMain?.(ticket)) {
      await this.postMsg(`[${ticket}] ${message}`, { rootId });
      return;
    }
    await Promise.all([
      this.postMsg(`[${ticket}] ${message}\n（卡片与详情在 ${ticket} 的话题里）`, { chatId: this.routeChat?.(ticket) }),
      this.postMsg(`[${ticket}] ${message}`, { rootId }),
    ]);
  }

  /**
   * 开工单话题：在主线发一条根消息并返回它的 message_id；此后该工单的卡片/进度都 reply_in_thread 到它。
   * 第一条话题回复才真正建出话题（飞书没有「空话题」）
   */
  async openTicketThread(ticket: string, headline: string): Promise<string | undefined> {
    return this.postMsg(`[${ticket}] ${headline}`, { chatId: this.routeChat?.(ticket) });
  }

  /** 在指定群发一条根消息（需求话题用），返回 message_id；此后回复进它就是话题 */
  async openThread(chatId: string, text: string): Promise<string | undefined> {
    return this.postMsg(text, { chatId });
  }

  /** 发纯文本，返回 message_id（结果卡要记「这条消息 ↔ 哪次会话」，引用它就能精确续聊） */
  private postText(ticket: string, message: string, to?: ChatRef): Promise<string | undefined> {
    return this.postMsg(`[${ticket}] ${message}`, this.targetFor(ticket, to));
  }

  /** 结构化报告（验收 AC 结果表等）：复用结果卡的长文渲染 */
  async sendReport(ticket: string, title: string, markdown: string): Promise<void> {
    await this.sendResult(`${title} · ${ticket}`, markdown, undefined, this.chatFor(ticket));
  }

  /**
   * 拉取被引用消息的内容并展开成文本；父消息是合并转发时含全部子消息。
   * 可下载的图片落到 data/quoted/，文本里替换成文件路径（执行会话用 Read 工具就能看图）。
   * 失败返回 null（缺 im:message.group_msg 权限 / 消息过久），由调用方决定怎么向人交代。
   */
  async fetchQuoted(messageId: string, attachments?: string[]): Promise<string | null> {
    try {
      const res = (await this.client.im.message.get({ path: { message_id: messageId } })) as {
        data?: { items?: QuotedItem[] };
      };
      const { text, resources } = renderQuotedItems(res?.data?.items ?? []);
      let out = text;
      for (const ref of resources) {
        const saved = await this.downloadQuotedResource(ref);
        if (saved) attachments?.push(saved);
        const what = ref.kind === 'image' ? '图片' : '文件';
        out = out.replace(
          ref.marker,
          saved
            ? `[${what}已保存：${saved}——文本/图片/PDF 可用 Read 工具查看，其他格式可用 Bash 处理]`
            : `[${what}，下载失败未解析]`,
        );
      }
      return out || null;
    } catch {
      return null;
    }
  }

  /**
   * 下载引用的图片/文件到 data/quoted/（图片按 Content-Type 定扩展名，文件保留原名）；
   * 顺手清理 7 天前的旧资源。失败返回 null
   */
  private async downloadQuotedResource(ref: QuotedResourceRef): Promise<string | null> {
    try {
      const resp = await this.client.im.messageResource.get({
        params: { type: ref.kind },
        path: { message_id: ref.messageId, file_key: ref.fileKey },
      });
      const quoted = quotedDir();
      fs.mkdirSync(quoted, { recursive: true });
      for (const f of fs.readdirSync(quoted)) {
        const fp = path.join(quoted, f);
        // 文件消息落盘时保留了原始中文文件名，这里必须用 removeFile（rmSync 遇 CJK 路径会让进程无声崩掉）
        if (Date.now() - fs.statSync(fp).mtimeMs > 7 * 24 * 3600_000) removeFile(fp);
      }
      // file_key 可作文件名（字母数字下划线连字符），复用它天然去重同资源多次引用；
      // 文件消息再拼上原始文件名，扩展名跟着原名走（Read/Bash 都认得出格式）
      const keyPart = ref.fileKey.replace(/[^\w-]/g, '_');
      let name: string;
      if (ref.kind === 'image') {
        const ct = String((resp.headers as Record<string, unknown>)?.['content-type'] ?? '');
        const ext = ct.includes('jpeg') ? '.jpg' : ct.includes('webp') ? '.webp' : ct.includes('gif') ? '.gif' : '.png';
        name = `${keyPart}${ext}`;
      } else {
        const safe = (ref.name ?? 'file').replace(/[\\/:*?"<>|]/g, '_').slice(-80);
        name = `${keyPart.slice(0, 16)}_${safe}`;
      }
      const file = path.join(quoted, name);
      await resp.writeFile(file);
      return file;
    } catch {
      return null;
    }
  }

  /** 发送单次执行结果：短的走消息，长的走卡片（消息读长文很难受） */
  async sendResult(title: string, body: string, footer?: string, to?: ChatRef): Promise<string | undefined> {
    if (body.length <= 600) return this.postText(title, `${body}${footer ? `\n\n${footer}` : ''}`, to);
    const clipped = body.length > 8000 ? body.slice(0, 8000) + '\n\n…（输出过长已截断）' : body;
    return this.postCard(resultCard(title, clipped, footer), this.targetFor(title, to));
  }

  private outputByMessage = new Map<string, string>();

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
      const patched = await this.patchCard(opts.replaceMessageId, cards[0]);
      if (patched) mid = opts.replaceMessageId;
    }
    if (!mid) mid = await this.postCard(cards[0], target);
    if (mid) {
      bindOutputMessage(record.id, mid);
      this.outputByMessage.set(mid, record.id);
    }
    for (const continuation of cards.slice(1)) await this.postCard(continuation, target);
    if (this.shouldAttachOutputDetail(record, record.level)) {
      await this.sendOutputAttachment(record, { ...target, chatId: target.chatId ?? this.cfg.chatId });
    }
    return mid;
  }

  /** 发送流式进度卡（蓝色顶栏，不含 @提问人）；失败返回 undefined 不阻断主流程 */
  async startProgress(snapshot: ProgressSnapshot, to?: ChatRef): Promise<string | undefined> {
    try {
      return await this.postCard(progressCard(snapshot), this.targetFor(snapshot.project, to));
    } catch (e) {
      console.warn(`[feishu] 进度卡发送失败（不影响主流程）：${(e as Error).message.slice(0, 120)}`);
      return undefined;
    }
  }

  /** 原位刷新流式进度卡 */
  async updateProgress(messageId: string, snapshot: ProgressSnapshot): Promise<boolean> {
    if (!messageId) return false;
    return this.patchCard(messageId, progressCard(snapshot));
  }

  /** 失败收尾时将流式进度卡原位替换为橙色未完成卡，避免群里遗留死进度卡 */
  async finishProgressError(messageId: string, title: string, body: string, footer?: string): Promise<boolean> {
    if (!messageId) return false;
    return this.patchCard(messageId, resultCard(title, body, footer, 'orange'));
  }

  async showOutput(id: string, level: OutputLevel, to?: ChatRef): Promise<boolean> {
    const record = readOutputRecord(id);
    if (!record?.messageId || record.stage === 'confirmation' || !outputMatchesOrigin(record, to ?? this.cfg.chatId)) return false;
    const cards = outputCards(record, level);
    const target = { chatId: record.chatId!, rootId: rootIdOf(to) ?? record.rootId };
    const prepared = await this.prepareOutputUpdate(cards, target);
    if (prepared === 'failed') return false;
    const ok = await this.patchCard(record.messageId, prepared);
    if (ok && level === 'professional' && record.detail.length > 6000) {
      await this.sendOutputAttachment(record, target);
    }
    return ok;
  }

  async updateOutputSheet(messageId: string, sheetUrl: string, sheetNote?: string, to?: ChatRef): Promise<boolean> {
    if (!messageId) return false;
    const id = this.outputByMessage.get(messageId) ?? listOutputRecords().find(r => r.messageId === messageId)?.id;
    if (!id) return false;
    const current = readOutputRecord(id);
    if (!current || !outputMatchesOrigin(current, to ?? this.cfg.chatId)) return false;
    const updated = attachOutputSheet(id, sheetUrl, sheetNote);
    const cards = outputCards(updated, updated.level);
    return this.patchCard(messageId, cards[0]);
  }

  /** 多方案点选拍板后，原位刷新原结果卡状态（如显示已选方案或剩余可选数） */
  async refreshOutputCard(id: string): Promise<boolean> {
    const record = readOutputRecord(id);
    if (!record?.messageId) return false;
    const cards = outputCards(record, record.level);
    return this.patchCard(record.messageId, cards[0]);
  }

  /**
   * 按需回看当前飞书子话题内最近有效上下文（仅在 `needsThreadContextLookback` 判定为指代上文缺主语时调用）。
   * 失败静默返回 null，绝不阻断原指令执行。
   */
  async fetchRecentThreadContext(
    threadId: string,
    opts: { currentMessageId: string; rootId?: string; botOpenId?: string; nowMs?: number; attachments?: string[] },
  ): Promise<string | null> {
    const listFn = (this.client.im.message as unknown as { list?: (req: unknown) => Promise<{ data?: { items?: ThreadListItem[] } }> }).list;
    if (typeof listFn !== 'function') return null;
    try {
      const res = await listFn.call(this.client.im.message, {
        params: {
          container_id_type: 'thread',
          container_id: threadId,
          sort_type: 'ByCreateTimeDesc',
          page_size: 10,
        },
      });
      const picked = filterThreadLookbackItems(res?.data?.items ?? [], {
        currentMessageId: opts.currentMessageId,
        rootId: opts.rootId,
        botOpenId: opts.botOpenId,
        nowMs: opts.nowMs,
      });
      if (!picked.length) return null;
      const lines: string[] = [];
      let downloadedImages = 0;
      for (const item of picked) {
        const imgNotes: string[] = [];
        for (const imgKey of item.imageKeys) {
          if (downloadedImages >= 2) break;
          const saved = await this.downloadQuotedResource({ messageId: item.messageId, fileKey: imgKey, marker: '', kind: 'image' });
          if (saved) {
            downloadedImages++;
            opts.attachments?.push(saved);
            imgNotes.push(`[图片已保存：${saved}——文本/图片/PDF 可用 Read 工具查看]`);
          }
        }
        const body = [item.text, ...imgNotes].filter(Boolean).join(' ');
        if (body) lines.push(`- [${item.timeLabel} 同事发言] ${body}`);
      }
      return lines.length ? lines.join('\n') : null;
    } catch (e) {
      console.warn(`[feishu] 话题上下文按需回看失败（不影响主流程）：${(e as Error).message.slice(0, 100)}`);
      return null;
    }
  }

  /**
   * 仅当用户在群主线显式点出「群里上面 / 楼上那条…」且未引用时，按 45 分钟窄窗口与 4 层抗噪漏斗回看本群主线最近 3 条有效人类提问。
   */
  async fetchRecentChatContext(
    chatId: string,
    opts: { currentMessageId: string; botOpenId?: string; nowMs?: number; attachments?: string[] },
  ): Promise<string | null> {
    const listFn = (this.client.im.message as unknown as { list?: (req: unknown) => Promise<{ data?: { items?: ThreadListItem[] } }> }).list;
    if (typeof listFn !== 'function') return null;
    try {
      const res = await listFn.call(this.client.im.message, {
        params: {
          container_id_type: 'chat',
          container_id: chatId,
          sort_type: 'ByCreateTimeDesc',
          page_size: 20,
        },
      });
      const picked = filterThreadLookbackItems(res?.data?.items ?? [], {
        currentMessageId: opts.currentMessageId,
        botOpenId: opts.botOpenId,
        nowMs: opts.nowMs,
        windowMs: MAIN_CHAT_LOOKBACK_WINDOW_MS,
        limit: 3,
        mainChatOnly: true,
      });
      if (!picked.length) return null;
      const lines: string[] = [];
      let downloadedImages = 0;
      for (const item of picked) {
        const imgNotes: string[] = [];
        for (const imgKey of item.imageKeys) {
          if (downloadedImages >= 2) break;
          const saved = await this.downloadQuotedResource({ messageId: item.messageId, fileKey: imgKey, marker: '', kind: 'image' });
          if (saved) {
            downloadedImages++;
            opts.attachments?.push(saved);
            imgNotes.push(`[图片已保存：${saved}——文本/图片/PDF 可用 Read 工具查看]`);
          }
        }
        const body = [item.text, ...imgNotes].filter(Boolean).join(' ');
        if (body) lines.push(`- [${item.timeLabel} 同事发言] ${body}`);
      }
      return lines.length ? lines.join('\n') : null;
    } catch (e) {
      console.warn(`[feishu] 群主线上下文按需回看失败（不影响主流程）：${(e as Error).message.slice(0, 100)}`);
      return null;
    }
  }

  /** 发送运行面板卡片（/dashboard 指令） */
  async sendDashboard(config: string, runtime: string, tickets: string, to?: ChatRef): Promise<void> {
    await this.postCard(dashboardCard(config, runtime, tickets), to);
  }

  /** 发送状态卡片（/status 指令） */
  async sendStatus(ticket: string, cursor: string, extra: string, timelineMd: string, to?: ChatRef): Promise<void> {
    await this.postCard(statusCard(ticket, cursor, extra, timelineMd), this.targetFor(ticket, to));
  }

  /** 让人从候选里选一个（识别不确定时用，比"没听懂"友好） */
  async chooseOption(ticket: string, question: string, options: string[], to?: ChatRef, opts?: ChooseOptionOpts): Promise<string> {
    const key = this.nextKey(`choose:${ticket}`);
    const target = this.targetFor(ticket, to);
    const defaultTtl = /^REQ-\d+$/i.test(ticket) ? 0 : DEFAULT_TRANSIENT_CHOOSE_TTL_MS;
    const ttlMs = opts?.ttlMs ?? defaultTtl;
    const wait = this.waitFor(key, `${ticket} 已选择`, question, {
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
    await this.postCard(chooseCard(ticket, question, options, key), target);
    if (to === undefined) await this.pointMain(ticket, question.split('\n')[0].slice(0, 60));
    return (await wait).value;
  }

  /** 破坏性指令确认：返回是否执行 */
  async confirmCommand(ticket: string, what: string, to?: ChatRef): Promise<boolean> {
    const key = this.nextKey(`cmd:${ticket}`);
    const target = this.targetFor(ticket, to);
    const wait = this.waitFor(key, `${ticket} 操作已处理`, what, {
      kind: 'gate',
      label: '确认操作',
      chatId: target.chatId ?? this.cfg.chatId,
      rootId: target.rootId,
      ttlMs: DEFAULT_TRANSIENT_CHOOSE_TTL_MS,
    });
    await this.postCard(confirmCard(ticket, what, key), target);
    return (await wait).value === 'approve';
  }

  close(): void {
    // node-sdk WSClient 暂无公开 stop API；进程退出即断开
    this.ws = null;
  }
}

/** 引用/合并转发展开用的消息项（im.message.get 返回的 items 形状子集） */
export interface QuotedItem {
  message_id?: string;
  msg_type?: string;
  body?: { content?: string };
}

/** 待下载的资源引用（图片/文件）：marker 是先占进文本的位置，下载后原地替换成文件路径 */
export interface QuotedResourceRef {
  messageId: string;
  fileKey: string;
  marker: string;
  /** 资源接口的 type 参数：图片 image，文件/音视频 file */
  kind: 'image' | 'file';
  /** 文件消息自带的原始文件名（含扩展名），落盘时保留 */
  name?: string;
}

/** 引用内容注入指令文本的上限：够业务对话用，防止超长转发把分类与执行提示词撑爆 */
const QUOTE_CAP = 3000;

/** 引用图片的落盘目录（data/ 已 gitignore；下载时顺手清 7 天前的旧图） */
const quotedDir = (): string => path.join(dataDir(), 'quoted');

/** 合并转发子消息里的资源：飞书资源接口明确不开放（错误码 234043），只能占位说明 */
const MF_RES_PLACEHOLDER = (what: string): string =>
  `[${what}，未解析——合并转发内的${what}飞书不开放下载，如需分析请单独发]`;

/**
 * 从「表决 + 转折 + 新诉求」里把表决摘出来（纯逻辑，可单测）。
 * 只在「表决词很短 + 转折词 + 后半段明显更长」时才拆，避免误伤「通过，因为查过了」这种给表决本身的补充。
 * 返回 tail 时，上层应把它当作可能的新工单来提示，而不是当补充说明灌进每一项。
 */
export function splitTrailingRequest(text: string): { verdict: string; tail?: string } {
  const m = /^(.{1,12}?)\s*[，,。;；]?\s*(但是|但|不过|另外|另|顺便|额外|还有|以及|同时|接下来|下一步|我还想|我想再|再帮我)\s*(.{12,})$/s.exec(text.trim());
  if (!m) return { verdict: text.trim() };
  const verdict = m[1].trim().replace(/[，,。;；]$/, '');
  return { verdict, tail: `${m[2]}${m[3]}`.trim() };
}

/**
 * 卡片 JSON → 可读文字（纯逻辑，可单测）。三种形状都要认：
 * - 发出时的 v1 卡（header/elements，文字在 `content`）与 v2 卡（schema 2.0 的 body.elements）；
 * - im.message.get 拉回来的卡（2026-09-04 真机实测）：被折成 post 形状 `{title, elements:[[{tag:'text', text:'…'}]]}`，文字在 `text`。
 * 按文档顺序收集 title / content / text 三种键的字串，原样保留。
 */
export function renderCardText(content: string | undefined): string {
  if (!content) return '';
  let card: unknown;
  try {
    card = JSON.parse(content);
  } catch {
    return '';
  }
  const out: string[] = [];
  const walk = (n: unknown, key?: string): void => {
    if (Array.isArray(n)) return n.forEach((x) => walk(x));
    if (!n || typeof n !== 'object') {
      if (typeof n === 'string' && (key === 'content' || key === 'text' || key === 'title') && n.trim()) out.push(n.trim());
      return;
    }
    for (const [k, v] of Object.entries(n as Record<string, unknown>)) {
      if (k === 'url' || k === 'value' || k === 'key' || k === 'template' || k === 'tag' || k === 'type') continue;
      walk(v, k);
    }
  };
  walk(card);
  return [...new Set(out)].join('\n');
}

/**
 * 展开引用/合并转发的消息项为可读文本（纯逻辑，可单测）。
 * 合并转发的父项只有占位标题（"Merged and Forwarded Message"），跳过。
 * 可下载的资源（引用的图片/文件消息、群内富文本的图）登记进 resources，由调用方下载后替换 marker；
 * 拿不到的一律占位标注——诚实说明"这部分我没看到"，不能静默吞掉。
 */
export function renderQuotedItems(items: QuotedItem[]): { text: string; resources: QuotedResourceRef[] } {
  // 合并转发的子消息资源不可下载（234043）；其余场景（引用图片/文件消息、群内富文本）可下载
  const inMergeForward = items[0]?.msg_type === 'merge_forward';
  const resources: QuotedResourceRef[] = [];
  const mark = (
    kind: 'image' | 'file',
    what: string,
    messageId: string | undefined,
    fileKey: string | undefined,
    name?: string,
  ): string => {
    if (inMergeForward || !messageId || !fileKey) return MF_RES_PLACEHOLDER(what);
    const marker = `[${what}#${resources.length + 1}]`;
    resources.push({ messageId, fileKey, marker, kind, name });
    return marker;
  };
  const lines: string[] = [];
  for (const it of items) {
    const c = it.body?.content;
    if (it.msg_type === 'text') {
      try {
        const t = (JSON.parse(c ?? '') as { text?: string }).text?.trim();
        if (t) lines.push(t);
      } catch {
        /* 坏行跳过 */
      }
    } else if (it.msg_type === 'post') {
      lines.push(renderPost(c, (key) => mark('image', '图片', it.message_id, key)));
    } else if (it.msg_type === 'image') {
      try {
        const key = (JSON.parse(c ?? '') as { image_key?: string }).image_key;
        lines.push(mark('image', '图片', it.message_id, key));
      } catch {
        lines.push(MF_RES_PLACEHOLDER('图片'));
      }
    } else if (it.msg_type === 'file') {
      try {
        const f = JSON.parse(c ?? '') as { file_key?: string; file_name?: string };
        lines.push(mark('file', '文件', it.message_id, f.file_key, f.file_name));
      } catch {
        lines.push(MF_RES_PLACEHOLDER('文件'));
      }
    } else if (it.msg_type === 'merge_forward') {
      /* 父项占位标题，子消息随后逐条出现 */
    } else if (it.msg_type === 'interactive') {
      // 被引用的是卡片（多半是机器人自己发的问题卡/结果卡）：把卡片 JSON 里的文字抽出来，
      // 否则人引用一张问题卡说「这是原来的回复」，会话只拿到「interactive 消息，未解析」（2026-09-04 实测）
      const t = renderCardText(c);
      lines.push(t ? `【引用的卡片内容】\n${t}` : '[卡片消息，无可读文字]');
    } else {
      lines.push(`[${it.msg_type ?? '未知类型'}消息，未解析]`);
    }
  }
  const joined = lines.filter(Boolean).join('\n');
  // 截断只砍文本尾巴：marker 若被截掉，对应 resources 项替换不到也无害（replace 落空）
  const text = joined.length > QUOTE_CAP ? `${joined.slice(0, QUOTE_CAP)}\n…（引用内容过长已截断）` : joined;
  return { text, resources };
}

/** 富文本消息（post）拍平成纯文本；内嵌图片经 imgMark 决定是登记下载还是占位 */
function renderPost(content: string | undefined, imgMark: (key?: string) => string): string {
  try {
    const p = JSON.parse(content ?? '') as {
      title?: string;
      content?: Array<Array<{ tag?: string; text?: string; image_key?: string }>>;
    };
    const runs: string[] = [];
    if (p.title?.trim()) runs.push(p.title.trim());
    for (const para of p.content ?? []) {
      const line = para
        .map((r) => (r.tag === 'text' || r.tag === 'a' || r.tag === 'md' ? (r.text ?? '') : r.tag === 'img' ? imgMark(r.image_key) : ''))
        .join('');
      if (line.trim()) runs.push(line.trim());
    }
    return runs.join('\n');
  } catch {
    return '[富文本，解析失败]';
  }
}

/** 提取群消息文本与是否 @ 了机器人；去掉 @ 占位符 */
export function parseMessageText(
  content: string | undefined,
  messageType?: string,
): { text: string; mentioned: boolean; images?: string[] } | null {
  if (!content || (messageType && messageType !== 'text' && messageType !== 'post')) return null;
  try {
    // 富文本（post）优先按结构化 runs 解析——它的 .text 兜底字段里飞书会留 <p></p> 之类的
    // 段落标签，粘在斜杠命令上会把 /new 变成 /new<p></p> 判成没听懂（实测 2026-09-02，用户被迫重打）
    if (messageType === 'post') {
      const p = JSON.parse(content) as {
        title?: string;
        content?: Array<Array<{ tag?: string; text?: string; image_key?: string }>>;
        text?: string;
      };
      if (Array.isArray(p.content)) {
        let mentioned = false;
        const lines: string[] = [];
        // 粘在同一条消息里的图片（截图 + 一句话 + @ 是最常见的发法）：只回 image_key，由消息处理层下载落盘
        // （真机 2026-09-12：「你能识别出这个是涂抹商标行为吗」贴着一张图发来，img 段被丢，会话反问「这个是哪一张」）
        const images: string[] = [];
        if (p.title?.trim()) lines.push(p.title.trim());
        for (const para of p.content) {
          const line = para
            .map((r) => {
              if (r.tag === 'at') {
                mentioned = true;
                return '';
              }
              if (r.tag === 'img' && r.image_key) images.push(r.image_key);
              return r.tag === 'text' || r.tag === 'a' || r.tag === 'md' ? (r.text ?? '') : '';
            })
            .join('');
          if (line.trim()) lines.push(line.trim());
        }
        const raw = lines.join(' ');
        if (/@_user_\d+/.test(raw)) mentioned = true;
        const cleaned = raw.replace(/@_user_\d+/g, '').replace(/\s+/g, ' ').trim();
        if (!cleaned && !images.length) return null;
        return images.length ? { text: cleaned, mentioned, images } : { text: cleaned, mentioned };
      }
    }
    const parsed = JSON.parse(content) as { text?: string };
    let raw = parsed.text ?? '';
    // post 的平铺兜底：只清段落级标签（<p>/<br>）。不做全量尖括号清洗——消息里常有代码泛型（Array<string>）
    if (messageType === 'post') raw = raw.replace(/<\/?p\s*>/gi, ' ').replace(/<br\s*\/?>/gi, ' ');
    const mentioned = /@_user_\d+/.test(raw);
    const cleaned = raw.replace(/@_user_\d+/g, '').replace(/\s+/g, ' ').trim();
    return cleaned ? { text: cleaned, mentioned } : null;
  } catch {
    return null;
  }
}

export function feishuConfigFromEnv(): FeishuConfig {
  const { FEISHU_APP_ID, FEISHU_APP_SECRET, FEISHU_CHAT_ID } = process.env;
  if (!FEISHU_APP_ID || !FEISHU_APP_SECRET || !FEISHU_CHAT_ID) {
    throw new Error('FeishuPort 需要环境变量 FEISHU_APP_ID / FEISHU_APP_SECRET / FEISHU_CHAT_ID');
  }
  return { appId: FEISHU_APP_ID, appSecret: FEISHU_APP_SECRET, chatId: FEISHU_CHAT_ID };
}

/** 文件/图片消息 → 可下载的资源引用（纯函数，供话题里的附件进「攒着」队列）；其他类型或解析不了返回 null */
export function attachmentRef(messageType: string | undefined, content: string | undefined, messageId: string): QuotedResourceRef | null {
  if (!content || !messageId) return null;
  try {
    const c = JSON.parse(content) as { file_key?: string; file_name?: string; image_key?: string };
    if (messageType === 'file' && c.file_key) return { messageId, fileKey: c.file_key, marker: '', kind: 'file', name: c.file_name };
    if (messageType === 'image' && c.image_key) return { messageId, fileKey: c.image_key, marker: '', kind: 'image' };
  } catch {
    /* 不是 JSON */
  }
  return null;
}

/**
 * 这条消息是不是 @ 了机器人：按 mentions 里的 open_id 对，@ 的是同事不算。
 * 缺少可核实的机器人身份或 mentions 时返回 false；不能只凭正文有 @ 就接受指令。
 */
export function isBotMentioned(
  mentions: Array<{ id?: string | { open_id?: string } }> | undefined,
  botOpenId: string | undefined,
): boolean {
  if (!botOpenId || !mentions?.length) return false;
  // id 两种形态都见过：事件文档写的是 {open_id,...} 对象，消息接口回的是字符串（2026-09-14 真机：富文本里 @ 两个人含机器人，没被认出）
  return mentions.some((m) => (typeof m.id === 'string' ? m.id : m.id?.open_id) === botOpenId);
}

export interface ThreadListItem {
  message_id?: string;
  msg_type?: string;
  create_time?: string;
  thread_id?: string;
  deleted?: boolean;
  sender?: { id?: string; sender_type?: string };
  body?: { content?: string };
}

export const THREAD_LOOKBACK_WINDOW_MS = 2 * 3600_000;
export const MAIN_CHAT_LOOKBACK_WINDOW_MS = 45 * 60_000;

/** 第 2 层漏斗（子话题）：仅当无显式引用、短句存在「上面/楼上/刚才」指代且缺少独立业务编码主语时，才触发子话题按需回看 */
export function needsThreadContextLookback(ownText: string, hasExplicitQuote: boolean): boolean {
  if (hasExplicitQuote) return false;
  const raw = ownText.trim();
  if (!raw || raw.length > 60) return false;
  if (/^\/(?:list|pool|dashboard|dash|panel|status|help|pause|resume|rewind|use|bind|addproject)\b/i.test(raw)) return false;
  const body = raw.replace(/^\/(?:req|bug|run|re)[\s:：]*/i, '').trim();
  if (!body) return false;
  // 已经自带明确的 SPU/SKU/批次/长数字单号时，说明主语自包含，无需回看他人聊天
  if (/\b[A-Z]{2,4}[-_]?\d{4,}\b|\b\d{10,}\b/i.test(body)) return false;
  return /(?:上面|楼上|前面|刚才|刚刚|上一条|上条|他说的|她说的|同事说的).{0,16}(?:问题|报错|情况|需求|原因|这个|那个|话|内容|怎么回事|截图|图片)?|^(?:分析|看看|看下|查下|排查)(?:一下|下)?(?:这个|那个)(?:问题|报错)?[。！!？?\s]*$/i.test(body);
}

/** 第 2 层漏斗（群主线严格版）：日常主线提问不回看；仅当用户明确点出「群里上面 / 楼上那条…」且无引用、无编码时按 45 分钟窄窗回看 */
export function needsMainChatExplicitLookback(ownText: string, hasExplicitQuote: boolean): boolean {
  if (hasExplicitQuote) return false;
  const raw = ownText.trim();
  if (!raw || raw.length > 80) return false;
  if (/^\/(?:list|pool|dashboard|dash|panel|status|help|pause|resume|rewind|use|bind|addproject)\b/i.test(raw)) return false;
  const body = raw.replace(/^\/(?:req|bug|run|re)[\s:：]*/i, '').trim();
  if (!body) return false;
  if (/\b[A-Z]{2,4}[-_]?\d{4,}\b|\b\d{10,}\b/i.test(body)) return false;
  return /(?:群里|本群)(?:上面|楼上|前面|刚才|上一条|上条)|(?:上面|楼上|上一条|上条)(?:那条|那个|说的|发的|提到的|没有?完结|未完成|没说完|未跑完|的问题|的报错|的商品|的截图|的回复)/i.test(body);
}

/** 第 3 层漏斗：机械剔除纯附和、社交礼貌词、纯表情、斜杠管理命令以及无实质主语的裸「继续」催促句 */
export function isThreadChitchatNoise(text: string): boolean {
  const t = text.replace(/@_user_\d+/g, '').trim();
  if (!t) return true;
  if (/^\/[A-Za-z]/.test(t)) return true;
  if (/^(?:\[[^\[\]\s]{1,10}\]\s*)+$/.test(t)) return true;
  if (/^(?:继续|接着(?:查|说|看|跑|办|分析)?|继续刚(?:才)?(?:未|为|没)?(?:完成|完结)的?(?:回复|查询|分析)?[\s\S]{0,16}|(?:群里|本群)?(?:上面|楼上|刚才)(?:那条|那个|的)?(?:未|为|没)(?:有)?(?:完成|完结|说完)的?(?:回复|查询|分析)?[，,\s]*(?:请)?(?:继续|接着))[!！?？。，,\s]*$/i.test(t)) {
    return true;
  }
  return /^(?:(?:收到|好的|好滴|好|ok|okay|嗯+|哦+|噢+|行|可以|没问题|谢谢|多谢|感谢|辛苦(?:了|啦)?|明白|了解|知道了|\+1|1|2|666|哈哈+|赞|顶|👍+|👌+|🙏+)[!！?？。，,、\s]*)+$/i.test(t);
}

function formatUtc8Hm(ms: number): string {
  const d = new Date(ms + 8 * 3600_000);
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const mm = String(d.getUTCMinutes()).padStart(2, '0');
  return `${hh}:${mm}`;
}

/** 从话题消息列表中筛出近 2 小时内、非机器人、非噪音的最近 limit 条同事有效补充（按时间正序返回） */
export function filterThreadLookbackItems(
  items: ThreadListItem[],
  opts: {
    currentMessageId: string;
    rootId?: string;
    botOpenId?: string;
    nowMs?: number;
    windowMs?: number;
    limit?: number;
    mainChatOnly?: boolean;
  },
): Array<{ messageId: string; timeLabel: string; text: string; imageKeys: string[] }> {
  const nowMs = opts.nowMs ?? Date.now();
  const windowMs = opts.windowMs ?? THREAD_LOOKBACK_WINDOW_MS;
  const limit = opts.limit ?? 3;
  const matched: Array<{ createMs: number; messageId: string; timeLabel: string; text: string; imageKeys: string[] }> = [];

  for (const it of items) {
    const mid = it.message_id ?? '';
    if (!mid || it.deleted) continue;
    if (mid === opts.currentMessageId || (opts.rootId && mid === opts.rootId)) continue;
    if (opts.mainChatOnly && it.thread_id) continue;
    if (it.sender?.sender_type === 'app') continue;
    if (opts.botOpenId && it.sender?.id === opts.botOpenId) continue;

    const createMs = Number(it.create_time);
    if (!Number.isFinite(createMs)) continue;
    if (nowMs - createMs > windowMs || createMs - nowMs > 60_000) continue;

    if (it.msg_type === 'image') {
      const ref = attachmentRef('image', it.body?.content, mid);
      if (ref) {
        matched.push({ createMs, messageId: mid, timeLabel: formatUtc8Hm(createMs), text: '', imageKeys: [ref.fileKey] });
      }
      continue;
    }

    const parsed = parseMessageText(it.body?.content, it.msg_type);
    if (!parsed) continue;
    const hasImages = Boolean(parsed.images?.length);
    if (!hasImages && isThreadChitchatNoise(parsed.text)) continue;

    matched.push({
      createMs,
      messageId: mid,
      timeLabel: formatUtc8Hm(createMs),
      text: parsed.text.slice(0, 600),
      imageKeys: parsed.images ?? [],
    });
    if (matched.length >= limit) break;
  }

  return matched.sort((a, b) => a.createMs - b.createMs).map(({ createMs: _c, ...rest }) => rest);
}
