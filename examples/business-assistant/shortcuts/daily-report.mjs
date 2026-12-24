import fs from 'node:fs';
import path from 'node:path';

/**
 * 零模型秒回快捷任务示例脚本（放到目标项目 docs/pipeline/shortcuts/daily-report.mjs）：
 * 1. 如需同步生成/更新飞书在线表格，将 CSV 写入 process.env.PIPELINE_SHEET_DIR；
 * 2. 向 stdout 打印一行 JSON（mode: "direct" 直出卡片，或 mode: "interpret" 交由无工具单轮模型解读）。
 */
const sheetDir =
  process.env.PIPELINE_HAS_BOUND_SHEET === '1'
    ? process.env.PIPELINE_SHEET_DIR
    : (process.env.PIPELINE_OUTBOX_DIR || process.env.PIPELINE_SHEET_DIR);
if (sheetDir) {
  fs.mkdirSync(sheetDir, { recursive: true });
  const today = new Date().toISOString().slice(0, 10);
  const csv = [
    '队列名称,待处理数,近1小时失败数,状态',
    '商品刊登同步队列,12,0,正常',
    '库存额度刷新队列,3,0,正常',
  ].join('\n') + '\n';
  fs.writeFileSync(path.join(sheetDir, `${today}_队列快照.csv`), csv, 'utf-8');
}

console.log(
  JSON.stringify({
    mode: 'direct',
    summary: '**核心业务队列运行正常，当前待处理合计 15 条，近 1 小时零失败。**\n- 商品刊登同步队列：待处理 12 条\n- 库存额度刷新队列：待处理 3 条',
    detail: '已采集各核心队列积压与近期失败指标，并将最新明细写入绑定在线表格。',
    risks: [],
    actions: [],
    evidence: ['只读快照脚本 daily-report.mjs 实时统计'],
  }),
);
