import type * as lark from '@larksuiteoapi/node-sdk';
import fs from 'node:fs';
import path from 'node:path';
import { dataDir, removeFile } from '../paths.js';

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

export interface ThreadListItem {
  message_id?: string;
  msg_type?: string;
  create_time?: string;
  thread_id?: string;
  deleted?: boolean;
  sender?: { id?: string; sender_type?: string };
  body?: { content?: string };
}

/** 引用内容注入指令文本的上限：够业务对话用，防止超长转发把分类与执行提示词撑爆 */
const QUOTE_CAP = 3000;

/** 引用图片的落盘目录（data/ 已 gitignore；下载时顺手清 7 天前的旧图） */
const quotedDir = (): string => path.join(dataDir(), 'quoted');

/** 合并转发子消息里的资源：飞书资源接口明确不开放（错误码 234043），只能占位说明 */
const MF_RES_PLACEHOLDER = (what: string): string =>
  `[${what}，未解析——合并转发内的${what}飞书不开放下载，如需分析请单独发]`;

export const THREAD_LOOKBACK_WINDOW_MS = 2 * 3600_000;
export const MAIN_CHAT_LOOKBACK_WINDOW_MS = 45 * 60_000;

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

/**
 * 展开引用/合并转发的消息项为可读文本（纯逻辑，可单测）。
 * 合并转发的父项只有占位标题（"Merged and Forwarded Message"），跳过。
 * 可下载的资源（引用的图片/文件消息、群内富文本的图）登记进 resources，由调用方下载后替换 marker；
 * 拿不到的一律占位标注——诚实说明"这部分我没看到"，不能静默吞掉。
 */
export function renderQuotedItems(items: QuotedItem[]): { text: string; resources: QuotedResourceRef[] } {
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
      const t = renderCardText(c);
      lines.push(t ? `【引用的卡片内容】\n${t}` : '[卡片消息，无可读文字]');
    } else {
      lines.push(`[${it.msg_type ?? '未知类型'}消息，未解析]`);
    }
  }
  const joined = lines.filter(Boolean).join('\n');
  const text = joined.length > QUOTE_CAP ? `${joined.slice(0, QUOTE_CAP)}\n…（引用内容过长已截断）` : joined;
  return { text, resources };
}

/** 提取群消息文本与是否 @ 了机器人；去掉 @ 占位符 */
export function parseMessageText(
  content: string | undefined,
  messageType?: string,
): { text: string; mentioned: boolean; images?: string[] } | null {
  if (!content || (messageType && messageType !== 'text' && messageType !== 'post')) return null;
  try {
    if (messageType === 'post') {
      const p = JSON.parse(content) as {
        title?: string;
        content?: Array<Array<{ tag?: string; text?: string; image_key?: string }>>;
        text?: string;
      };
      if (Array.isArray(p.content)) {
        let mentioned = false;
        const lines: string[] = [];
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
    if (messageType === 'post') raw = raw.replace(/<\/?p\s*>/gi, ' ').replace(/<br\s*\/?>/gi, ' ');
    const mentioned = /@_user_\d+/.test(raw);
    const cleaned = raw.replace(/@_user_\d+/g, '').replace(/\s+/g, ' ').trim();
    return cleaned ? { text: cleaned, mentioned } : null;
  } catch {
    return null;
  }
}

/** 文件/图片消息 → 可下载的资源引用（纯函数）；其他类型或解析不了返回 null */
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

/** 这条消息是不是 @ 了机器人：按 mentions 里的 open_id 对，@ 的是同事不算 */
export function isBotMentioned(
  mentions: Array<{ id?: string | { open_id?: string } }> | undefined,
  botOpenId: string | undefined,
): boolean {
  if (!botOpenId || !mentions?.length) return false;
  return mentions.some((m) => (typeof m.id === 'string' ? m.id : m.id?.open_id) === botOpenId);
}

/** 第 2 层漏斗（子话题）：仅当无显式引用、短句存在「上面/楼上/刚才」指代且缺少独立业务编码主语时，才触发子话题按需回看 */
export function needsThreadContextLookback(ownText: string, hasExplicitQuote: boolean): boolean {
  if (hasExplicitQuote) return false;
  const raw = ownText.trim();
  if (!raw || raw.length > 60) return false;
  if (/^\/(?:list|pool|dashboard|dash|panel|status|help|pause|resume|rewind|use|bind|addproject)\b/i.test(raw)) return false;
  const body = raw.replace(/^\/(?:req|bug|run|re)[\s:：]*/i, '').trim();
  if (!body) return false;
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

/** 从话题/群消息列表中筛出窗口内、非机器人、非噪音的最近 limit 条同事有效补充（按时间正序返回） */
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

/** 下载引用的图片/文件到 data/quoted/，顺手清理 7 天前的旧资源。失败返回 null */
export async function downloadQuotedResource(client: lark.Client, ref: QuotedResourceRef): Promise<string | null> {
  try {
    const resp = await client.im.messageResource.get({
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

/** 拉取被引用消息的内容并展开成文本；父消息是合并转发时含全部子消息 */
export async function fetchQuotedMessage(
  client: lark.Client,
  messageId: string,
  attachments?: string[],
): Promise<string | null> {
  try {
    const res = (await client.im.message.get({ path: { message_id: messageId } })) as {
      data?: { items?: QuotedItem[] };
    };
    const { text, resources } = renderQuotedItems(res?.data?.items ?? []);
    let out = text;
    for (const ref of resources) {
      const saved = await downloadQuotedResource(client, ref);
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

async function formatLookbackItems(
  client: lark.Client,
  picked: Array<{ messageId: string; timeLabel: string; text: string; imageKeys: string[] }>,
  attachments?: string[],
): Promise<string | null> {
  if (!picked.length) return null;
  const lines: string[] = [];
  let downloadedImages = 0;
  for (const item of picked) {
    const imgNotes: string[] = [];
    for (const imgKey of item.imageKeys) {
      if (downloadedImages >= 2) break;
      const saved = await downloadQuotedResource(client, { messageId: item.messageId, fileKey: imgKey, marker: '', kind: 'image' });
      if (saved) {
        downloadedImages++;
        attachments?.push(saved);
        imgNotes.push(`[图片已保存：${saved}——文本/图片/PDF 可用 Read 工具查看]`);
      }
    }
    const body = [item.text, ...imgNotes].filter(Boolean).join(' ');
    if (body) lines.push(`- [${item.timeLabel} 同事发言] ${body}`);
  }
  return lines.length ? lines.join('\n') : null;
}

/** 按需回看当前飞书子话题内最近有效上下文 */
export async function fetchRecentThreadContext(
  client: lark.Client,
  threadId: string,
  opts: { currentMessageId: string; rootId?: string; botOpenId?: string; nowMs?: number; attachments?: string[] },
): Promise<string | null> {
  const listFn = (client.im.message as unknown as { list?: (req: unknown) => Promise<{ data?: { items?: ThreadListItem[] } }> }).list;
  if (typeof listFn !== 'function') return null;
  try {
    const res = await listFn.call(client.im.message, {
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
    return formatLookbackItems(client, picked, opts.attachments);
  } catch (e) {
    console.warn(`[feishu] 话题上下文按需回看失败（不影响主流程）：${(e as Error).message.slice(0, 100)}`);
    return null;
  }
}

/** 仅当用户在群主线显式点出「群里上面 / 楼上那条…」且未引用时，按 45 分钟窄窗口回看本群主线有效发言 */
export async function fetchRecentChatContext(
  client: lark.Client,
  chatId: string,
  opts: { currentMessageId: string; botOpenId?: string; nowMs?: number; attachments?: string[] },
): Promise<string | null> {
  const listFn = (client.im.message as unknown as { list?: (req: unknown) => Promise<{ data?: { items?: ThreadListItem[] } }> }).list;
  if (typeof listFn !== 'function') return null;
  try {
    const res = await listFn.call(client.im.message, {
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
    return formatLookbackItems(client, picked, opts.attachments);
  } catch (e) {
    console.warn(`[feishu] 群主线上下文按需回看失败（不影响主流程）：${(e as Error).message.slice(0, 100)}`);
    return null;
  }
}

/** 群里置顶（pin）的文件/图片：下载到本地，返回 {文件名, 路径} */
export async function fetchPinnedFiles(
  client: lark.Client,
  chatId: string,
  limit = 3,
): Promise<Array<{ name: string; path: string }>> {
  const out: Array<{ name: string; path: string }> = [];
  try {
    const res = (await client.im.pin.list({ params: { chat_id: chatId, page_size: 10 } })) as { data?: { items?: Array<{ message_id?: string }> } };
    for (const p of (res?.data?.items ?? []).slice(0, limit)) {
      if (!p.message_id) continue;
      const m = (await client.im.message.get({ path: { message_id: p.message_id } })) as { data?: { items?: Array<{ msg_type?: string; body?: { content?: string } }> } };
      const it = m.data?.items?.[0];
      const ref = attachmentRef(it?.msg_type, it?.body?.content, p.message_id);
      if (!ref) continue;
      const saved = await downloadQuotedResource(client, ref);
      if (saved) out.push({ name: ref.name ?? path.basename(saved), path: saved });
    }
  } catch (e) {
    console.warn(`[feishu] 读取置顶消息失败：${(e as Error).message.slice(0, 120)}`);
  }
  return out;
}
