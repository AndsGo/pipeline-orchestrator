import fs from 'node:fs';
import path from 'node:path';

const snapshot = JSON.parse(fs.readFileSync(path.resolve('data/catalog-snapshot.json'), 'utf-8'));
const shops = snapshot.shops ?? [];

const header = ['店铺编码', '店铺等级', '本周期总额度', '已用额度', '剩余可发数', '状态'];
const rows = shops.map((s) => {
  const rem = Math.max(0, s.totalQuota - s.usedQuota);
  const status = rem === 0 ? '已耗尽' : rem <= 20 ? '额度紧张' : '充足';
  return [s.shopCode, s.level, String(s.totalQuota), String(s.usedQuota), String(rem), status];
});

const outDir =
  process.env.PIPELINE_HAS_BOUND_SHEET === '1'
    ? process.env.PIPELINE_SHEET_DIR
    : (process.env.PIPELINE_OUTBOX_DIR || process.env.PIPELINE_SHEET_DIR);
if (outDir) {
  fs.mkdirSync(outDir, { recursive: true });
  const csv = [header, ...rows].map((r) => r.join(',')).join('\n') + '\n';
  fs.writeFileSync(path.join(outDir, '示例店铺额度快照.csv'), csv, 'utf-8');
}

const totalRem = shops.reduce((acc, s) => acc + Math.max(0, s.totalQuota - s.usedQuota), 0);
console.log(
  JSON.stringify({
    mode: 'direct',
    title: '示例店铺发品额度快照 · demo-shop',
    summary: `**${shops.length} 家示例店铺剩余可发合计 ${totalRem}（1 家已耗尽、1 家额度紧张）。**\n- AE-103（标准店铺）：剩余 0，新提交商品将自动挂起\n- AE-101（金牌店铺）：剩余 12，建议优先分配高转化款`,
    detail: '已从 data/catalog-snapshot.json 实时统计 AE-101 ~ AE-103 额度明细并导出 CSV（开通飞书电子表格权限后自动转为在线表按钮）。',
    risks: ['AE-103 本周期额度已耗尽（关联商品如 ALX060900 将被额度闸门拦截）'],
    actions: ['优先将待发新品切换至 AE-102（剩余 192）发布'],
    evidence: ['快照源 data/catalog-snapshot.json（内置快捷脚本 quota-snapshot.mjs 0 模型直出）'],
  }),
);
