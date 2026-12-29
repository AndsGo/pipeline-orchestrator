import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { writeAdhocRecord } from '../adhocLog.js';
import { buildAnalytics, parseDaemonTelemetry, percentile } from '../console/analytics.js';

describe('console/analytics：业务效率与成本大盘聚合引擎', () => {
  let tmpDir: string;
  let prevDataDir: string | undefined;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pipeline-analytics-'));
    prevDataDir = process.env.PIPELINE_DATA_DIR;
    process.env.PIPELINE_DATA_DIR = tmpDir;
  });

  afterEach(() => {
    if (prevDataDir === undefined) delete process.env.PIPELINE_DATA_DIR;
    else process.env.PIPELINE_DATA_DIR = prevDataDir;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('returns zeroed report safely when adhoc and log directories are empty', () => {
    const report = buildAnalytics({ days: 7, nowMs: Date.parse('2026-12-29T10:00:00.000Z') });
    expect(report.summary.totalRuns).toBe(0);
    expect(report.summary.successRate).toBe(0);
    expect(report.daily).toHaveLength(7);
    expect(report.byProject).toEqual([]);
    expect(report.topExpensiveRuns).toEqual([]);
    expect(report.shortcutCandidates).toEqual([]);
    expect(percentile([], 90)).toBe(0);
    expect(percentile([10, 20, 30, 40, 100], 50)).toBe(30);
    expect(percentile([10, 20, 30, 40, 100], 90)).toBe(100);
  });

  it('aggregates KPIs, P50/P90, daily timeline, project breakdown, telemetry, and filters noise candidates', () => {
    const nowMs = Date.parse('2026-12-29T10:00:00.000Z');
    const outOk = (headline: string, table: string) => [
      '```output-result',
      JSON.stringify({ headline, summary: '**结论。**', detail: '详情', risks: [], actions: [], evidence: [`models/${table}.py:1`] }),
      '```',
    ].join('\n');

    // 2 次同类高频慢查询（应入 shortcutCandidates）
    writeAdhocRecord({
      at: '2026-12-28T02:00:00.000Z',
      project: 'odoo-product',
      command: '导出欧盟下架待处理清单 2026-12-28',
      prompt: '近期同类已核实历史案例\n【代码仓库新鲜度提醒】',
      output: outOk('欧盟下架清单', 'eu_listing_off'),
      costUsd: 1.5,
      costStatus: 'reported',
      turns: 20,
      seconds: 180,
      isError: false,
    });
    writeAdhocRecord({
      at: '2026-12-29T02:00:00.000Z',
      project: 'odoo-product',
      command: '导出欧盟下架待处理清单 2026-12-29',
      prompt: 'normal',
      output: outOk('欧盟下架清单', 'eu_listing_off'),
      costUsd: 0.5,
      costStatus: 'reported',
      turns: 10,
      seconds: 60,
      isError: false,
    });
    // 1 次失败记录（计入总次数与异常率）
    writeAdhocRecord({
      at: '2026-12-29T03:00:00.000Z',
      project: 'lakeghost',
      command: '排查支付网关报错',
      prompt: 'normal',
      output: 'timeout',
      costUsd: 0.2,
      costStatus: 'reported',
      turns: 4,
      seconds: 30,
      isError: true,
    });
    // 1 次已固化定时播报（计入快捷占比，不入 shortcutCandidates）
    writeAdhocRecord({
      at: '2026-12-29T01:30:00.000Z',
      project: 'odoo-product',
      command: '[定时播报 09:30] 店铺发品额度同步',
      prompt: 'shortcut',
      output: outOk('额度同步', 'quota_sync'),
      costUsd: 0,
      costStatus: 'reported',
      turns: 1,
      seconds: 4,
      isError: false,
    });
    // 2 次无实义泛指句（不入 shortcutCandidates）
    for (const ts of ['2026-12-29T04:00:00.000Z', '2026-12-29T05:00:00.000Z']) {
      writeAdhocRecord({
        at: ts,
        project: 'odoo-product',
        command: '查下这个问题',
        prompt: 'normal',
        output: outOk('泛指', 'misc'),
        costUsd: 0.3,
        costStatus: 'reported',
        turns: 6,
        seconds: 70,
        isError: false,
      });
    }
    // 窗口外旧记录（不应计入近 7 天，但应出现在 availableProjects）
    writeAdhocRecord({
      at: '2026-11-01T01:00:00.000Z',
      project: 'nova',
      command: '历史记录',
      prompt: 'old',
      output: 'old',
      costUsd: 9,
      costStatus: 'reported',
      turns: 30,
      seconds: 300,
      isError: false,
    });

    const logFile = path.join(tmpDir, 'daemon.log');
    fs.writeFileSync(
      logFile,
      [
        '[daemon] 2026-12-29T01:30:04.000Z [shortcut:odoo-product/shop-quota-sync] 完成：$0.00 · 4s',
        '[daemon] 2026-12-29T02:01:00.000Z   注入同类历史案例 1 条（最高分 9）',
        '[daemon] 2026-12-29T02:02:00.000Z   话题会话自动轮转（上轮单次消耗 40 轮）',
        '[daemon] 2026-12-29T02:03:00.000Z   ✓ 超轮次无工具收尾抢救成功（+1 轮）',
        '[daemon] 2026-12-29T02:03:01.000Z   流式进度卡：已发卡（abcd1234），刷新 12 次（事件 9 条），原位替换成功',
        '[daemon] 2026-12-29T03:03:01.000Z   流式进度卡：已发卡（efgh5678），刷新 3 次（事件 2 条），异常替换降级新发',
        '[daemon] 2026-11-01T00:00:00.000Z   流式进度卡：已发卡（old00000），刷新 1 次（事件 1 条），原位替换成功',
      ].join('\n'),
      'utf-8',
    );

    const tel = parseDaemonTelemetry(logFile, nowMs - 7 * 86_400_000, nowMs);
    expect(tel).toEqual({
      progressCardsSent: 2,
      progressPatchSuccess: 1,
      progressPatchFallback: 1,
      progressPatchRate: 50,
      maxTurnsRescued: 1,
      rolloverTriggered: 1,
      caseMemoryInjected: 1,
      shortcutExecutions: 1,
    });

    const report = buildAnalytics({ days: 7, logFile, nowMs });
    expect(report.availableProjects).toEqual(['lakeghost', 'nova', 'odoo-product']);
    expect(report.summary.totalRuns).toBe(6);
    expect(report.summary.interactiveRuns).toBe(5);
    expect(report.summary.shortcutRuns).toBe(1);
    expect(report.summary.errorRuns).toBe(1);
    expect(report.summary.successRate).toBe(83.3);
    expect(report.summary.totalCostUsd).toBe(2.8);
    expect(report.summary.heavyTurnsRate).toBe(20);
    expect(report.summary.caseMemoryHitCount).toBe(1);
    expect(report.byProject[0].project).toBe('odoo-product');
    expect(report.topExpensiveRuns[0].costUsd).toBe(1.5);
    expect(report.topExpensiveRuns[0].usedCaseMemory).toBe(true);
    expect(report.shortcutCandidates).toHaveLength(1);
    expect(report.shortcutCandidates[0].label).toContain('欧盟下架待处理清单');

    const scoped = buildAnalytics({ days: 7, project: 'lakeghost', logFile, nowMs });
    expect(scoped.summary.totalRuns).toBe(1);
    expect(scoped.byProject).toHaveLength(1);
  });
});
