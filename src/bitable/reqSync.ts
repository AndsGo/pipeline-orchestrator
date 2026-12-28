import { isFeishuUserOpenId } from '../feishu/card.js';
import { readReq, saveReq, type Requirement } from '../requirements.js';
import { BitableBoard } from './client.js';

/** 飞书多维表格「人员」列（type=11）单元格值：仅合法 open_id 封装为 [{ id }]；显式空串返回 null 用于清空单元格 */
export function toBitablePersonCell(userId: string | undefined): Array<{ id: string }> | null | undefined {
  if (userId === undefined) return undefined;
  const trimmed = userId.trim();
  if (!trimmed) return null;
  if (isFeishuUserOpenId(trimmed)) return [{ id: trimmed }];
  return undefined;
}

/** 需求 → 需求池表的一行（纯函数，便于单测）。本地未分配处理人或未设交付说明（===undefined）时不传该键，避免抹掉多维表格内手填值 */
export function reqRow(r: Requirement): Record<string, unknown> {
  const requesterCell = toBitablePersonCell(r.requester);
  const assigneeCell = toBitablePersonCell(r.assignee);
  return {
    需求号: r.id,
    项目: r.project,
    标题: r.title,
    状态: r.status,
    ...(requesterCell !== undefined ? { 提出人: requesterCell } : {}),
    ...(assigneeCell !== undefined ? { 处理人: assigneeCell } : {}),
    ...(r.deliveryNote !== undefined ? { 交付说明: r.deliveryNote } : {}),
    建议拆分: (r.splits ?? []).map((s, i) => `${i + 1}. ${s}`).join('\n'),
    关联工单: r.tickets.join('、'),
    备注: r.note ?? '',
    // 文本单元格有长度上限，说明全文以文件为准
    需求说明: (r.brief ?? r.raw).slice(0, 5000),
    创建时间: Date.parse(r.createdAt),
    最后更新: Date.parse(r.updatedAt),
  };
}

/** 单向投影并记录双向对齐基线：未配表 / 未配凭据时什么也不做 */
export async function projectReq(r: Requirement): Promise<void> {
  const board = BitableBoard.fromEnv();
  if (!board) return;
  const ok = await board.upsertReq(r.id, reqRow(r));
  if (ok) {
    const latest = readReq(r.id);
    // 仅当投影期间本地没有发生并发新改动时，刷新 bitableSync 基线（保持原 updatedAt 不制造噪音）
    if (latest && latest.updatedAt === r.updatedAt) {
      const nextSync = {
        status: r.status,
        ...(r.assignee !== undefined ? { assignee: r.assignee } : (latest.bitableSync?.assignee !== undefined ? { assignee: latest.bitableSync.assignee } : {})),
        ...(r.deliveryNote !== undefined ? { deliveryNote: r.deliveryNote } : (latest.bitableSync?.deliveryNote !== undefined ? { deliveryNote: latest.bitableSync.deliveryNote } : {})),
      };
      saveReq({ ...latest, bitableSync: nextSync }, Date.parse(latest.updatedAt));
    }
  }
}
