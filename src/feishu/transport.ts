import type * as lark from '@larksuiteoapi/node-sdk';
import fs from 'node:fs';
import path from 'node:path';
import { imFileType, isImage } from '../outbox.js';
import type { ChatRef } from '../ports.js';

export type DeliveryTarget = { chatId?: string; rootId?: string };

/** 调用方给的目标可以是群 id / Origin / 已解析的 {chatId, rootId}：统一成后者 */
export function asTarget(to?: ChatRef | DeliveryTarget): DeliveryTarget {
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

/**
 * 纯飞书传输层：消息/卡片投递、话题回退、原位 patch、表情回应与出件箱文件上传。
 * 与待答卡片状态机及 WS 入站解耦，便于独立替换与测试。
 */
export class FeishuTransport {
  constructor(
    private client: lark.Client,
    private defaultChatId: string,
  ) {}

  async post(msgType: string, content: string, to: DeliveryTarget): Promise<string | undefined> {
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
      data: { receive_id: to.chatId ?? this.defaultChatId, msg_type: msgType, content },
    })) as { data?: { message_id?: string } } | undefined;
    return res?.data?.message_id;
  }

  /** 发一条普通消息（markdown 能渲染就渲染，见 textMessage） */
  async postMsg(text: string, to: DeliveryTarget): Promise<string | undefined> {
    const m = textMessage(text);
    if (m.msgType === 'text') return this.post(m.msgType, m.content, to);
    try {
      return await this.post(m.msgType, m.content, to);
    } catch (e) {
      console.warn(`[feishu] 富文本消息发送失败，改发纯文本：${(e as Error).message.slice(0, 120)}`);
      return this.post('text', JSON.stringify({ text }), to);
    }
  }

  /** 发送卡片，返回 message_id（用于后续原位更新） */
  postCard(card: Record<string, unknown>, to?: ChatRef | DeliveryTarget): Promise<string | undefined> {
    return this.post('interactive', JSON.stringify(card), asTarget(to));
  }

  /** 原位更新已发出的卡片 */
  async patchCard(messageId: string, card: Record<string, unknown>): Promise<boolean> {
    try {
      await this.client.im.message.patch({ path: { message_id: messageId }, data: { content: JSON.stringify(card) } });
      return true;
    } catch (e) {
      console.warn(`[feishu] 卡片更新失败（不影响回答已记录）：${(e as Error).message}`);
      return false;
    }
  }

  /** 先确保续卡可达，再返回首卡供回调替换，失败时保留原卡的风险信息 */
  async prepareOutputUpdate(cards: Record<string, unknown>[], to: { chatId: string; rootId?: string }): Promise<Record<string, unknown> | 'failed'> {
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

  /** 给某条消息加表情回应；失败无所谓（231003 = 消息已撤回，不告警） */
  async react(messageId: string, emoji: 'Get' | 'DONE' | 'THUMBSUP' | 'GLANCE' = 'Get'): Promise<void> {
    try {
      await this.client.im.messageReaction.create({ path: { message_id: messageId }, data: { reaction_type: { emoji_type: emoji } } });
    } catch (e) {
      const code = (e as { response?: { data?: { code?: number } } }).response?.data?.code;
      if (code !== 231003) console.warn(`[feishu] 表情回应失败 ${messageId}：${code ?? ''} ${(e as Error).message.slice(0, 100)}`);
    }
  }

  /** 代会话发文件/图片（出件箱）：先上传拿 key，再以 file/image 消息发到目标 */
  async sendFiles(files: string[], to: DeliveryTarget): Promise<{ sent: string[]; failed: string[] }> {
    const sent: string[] = [];
    const failed: string[] = [];
    for (const f of files) {
      const name = path.basename(f);
      try {
        if (isImage(name)) {
          const res = (await this.client.im.image.create({
            data: { image_type: 'message', image: fs.createReadStream(f) },
          })) as { image_key?: string; data?: { image_key?: string } } | undefined;
          const key = res?.image_key ?? res?.data?.image_key;
          if (!key) throw new Error('上传未返回 image_key');
          await this.post('image', JSON.stringify({ image_key: key }), to);
        } else {
          const res = (await this.client.im.file.create({
            data: { file_type: imFileType(name), file_name: name, file: fs.createReadStream(f) },
          })) as { file_key?: string; data?: { file_key?: string } } | undefined;
          const key = res?.file_key ?? res?.data?.file_key;
          if (!key) throw new Error('上传未返回 file_key');
          await this.post('file', JSON.stringify({ file_key: key }), to);
        }
        sent.push(name);
      } catch (e) {
        console.warn(`[feishu] 发送文件失败 ${name}：${(e as Error).message.slice(0, 160)}`);
        failed.push(name);
      }
    }
    return { sent, failed };
  }
}
