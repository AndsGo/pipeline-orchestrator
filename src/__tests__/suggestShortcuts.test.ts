import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { writeAdhocRecord } from '../adhocLog.js';
import {
  clusterAdhocRuns,
  formatShortcutReport,
  loadAdhocRuns,
  normalizeBusinessIntent,
  parseAdhocMarkdown,
} from '../suggestShortcuts.js';

describe('suggestShortcuts：高频慢查询离线聚类与快捷脚本草案推荐', () => {
  let tmpDir: string;
  let prevDataDir: string | undefined;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pipeline-suggest-shortcuts-'));
    prevDataDir = process.env.PIPELINE_DATA_DIR;
    process.env.PIPELINE_DATA_DIR = tmpDir;
  });

  afterEach(() => {
    if (prevDataDir === undefined) delete process.env.PIPELINE_DATA_DIR;
    else process.env.PIPELINE_DATA_DIR = prevDataDir;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('parses writeAdhocRecord markdown including output-result metadata and internalHandoff', () => {
    const file = writeAdhocRecord({
      at: '2026-12-27T08:00:00.000Z',
      project: 'odoo-product',
      command: '排查 ALJ010476 下架同步状态',
      prompt: 'prompt text',
      output: [
        '```output-result',
        JSON.stringify({
          headline: '下架同步正常',
          summary: '**该单据已完成下架同步。**',
          detail: '核查明细。',
          risks: [],
          actions: [],
          evidence: ['hbo_listing/models/listing_sync_queue.py:42'],
          internalHandoff: 'table=listing_sync_queue pool_id=600123',
        }),
        '```',
      ].join('\n'),
      costUsd: 0.42,
      costStatus: 'reported',
      turns: 9,
      seconds: 85,
      isError: false,
      sessionId: 'sess_1',
    });
    expect(file).toBeTruthy();

    const parsed = parseAdhocMarkdown(fs.readFileSync(file!, 'utf-8'), path.basename(file!));
    expect(parsed).toMatchObject({
      at: '2026-12-27T08:00:00.000Z',
      project: 'odoo-product',
      command: '排查 ALJ010476 下架同步状态',
      isError: false,
      costUsd: 0.42,
      turns: 9,
      seconds: 85,
      headline: '下架同步正常',
      evidence: ['hbo_listing/models/listing_sync_queue.py:42'],
      internalHandoff: 'table=listing_sync_queue pool_id=600123',
    });
  });

  it('normalizes entity codes and dates so recurring intents cluster together', () => {
    const a = normalizeBusinessIntent('排查 ALJ010476 在 2026-12-25 下架同步失败');
    const b = normalizeBusinessIntent('排查 ALX060816 在 2026-12-27 下架同步失败');
    expect(a.normalized).toBe(b.normalized);
    expect(a.normalized).toContain('<code>');
    expect(a.normalized).toContain('<date>');
    expect(a.tokens).toEqual(b.tokens);
  });

  it('clusters recurring slow queries, filters errors/one-offs, extracts hints, and renders report', () => {
    const nowMs = Date.parse('2026-12-28T10:00:00.000Z');
    const commonOut = (table: string) => [
      '```output-result',
      JSON.stringify({
        headline: '店铺发品额度统计',
        summary: '**已完成店铺发品额度统计。**',
        detail: '明细',
        risks: [],
        actions: [],
        evidence: [`hbo_listing/models/${table}.py:10`],
        internalHandoff: `queried ${table}`,
      }),
      '```',
    ].join('\n');

    writeAdhocRecord({
      at: '2026-12-26T08:00:00.000Z',
      project: 'odoo-product',
      command: '导出店铺发品额度统计清单 2026-12-26',
      prompt: 'p',
      output: commonOut('shop_publish_quota'),
      costUsd: 0.5,
      costStatus: 'reported',
      turns: 10,
      seconds: 90,
      isError: false,
    });
    writeAdhocRecord({
      at: '2026-12-27T08:00:00.000Z',
      project: 'odoo-product',
      command: '导出店铺发品额度统计清单 2026-12-27',
      prompt: 'p',
      output: commonOut('shop_publish_quota'),
      costUsd: 0.6,
      costStatus: 'reported',
      turns: 12,
      seconds: 110,
      isError: false,
    });
    writeAdhocRecord({
      at: '2026-12-28T08:00:00.000Z',
      project: 'odoo-product',
      command: '导出店铺发品额度统计清单 2026-12-28',
      prompt: 'p',
      output: commonOut('shop_publish_quota'),
      costUsd: 0.4,
      costStatus: 'reported',
      turns: 8,
      seconds: 100,
      isError: false,
    });
    // 异常运行应被忽略
    writeAdhocRecord({
      at: '2026-12-28T09:00:00.000Z',
      project: 'odoo-product',
      command: '导出店铺发品额度统计清单 2026-12-28',
      prompt: 'p',
      output: 'exit 1',
      costUsd: 0.1,
      costStatus: 'reported',
      turns: 1,
      seconds: 5,
      isError: true,
    });
    // 已固化定时播报与纯泛指短语应被过滤，不混入候选推荐
    writeAdhocRecord({
      at: '2026-12-28T09:10:00.000Z',
      project: 'odoo-product',
      command: '[定时播报 09:30] 店铺发品额度同步',
      prompt: 'p',
      output: commonOut('shop_publish_quota'),
      costUsd: 0,
      costStatus: 'reported',
      turns: 1,
      seconds: 4,
      isError: false,
    });
    writeAdhocRecord({
      at: '2026-12-28T09:20:00.000Z',
      project: 'odoo-product',
      command: '查下这个问题',
      prompt: 'p',
      output: commonOut('misc'),
      costUsd: 0.5,
      costStatus: 'reported',
      turns: 12,
      seconds: 120,
      isError: false,
    });
    writeAdhocRecord({
      at: '2026-12-28T09:25:00.000Z',
      project: 'odoo-product',
      command: '分析下这个问题',
      prompt: 'p',
      output: commonOut('misc'),
      costUsd: 0.5,
      costStatus: 'reported',
      turns: 12,
      seconds: 120,
      isError: false,
    });
    // 一次性问题不应上榜
    writeAdhocRecord({
      at: '2026-12-28T09:30:00.000Z',
      project: 'odoo-product',
      command: '海运头程费用摊销公式是什么',
      prompt: 'p',
      output: commonOut('freight_cost'),
      costUsd: 0.2,
      costStatus: 'reported',
      turns: 4,
      seconds: 30,
      isError: false,
    });

    const runs = loadAdhocRuns({ days: 30, nowMs });
    expect(runs).toHaveLength(4);

    const candidates = clusterAdhocRuns(runs, { minCount: 3 });
    expect(candidates).toHaveLength(1);
    expect(candidates[0]).toMatchObject({
      project: 'odoo-product',
      count: 3,
      totalSeconds: 300,
      avgSeconds: 100,
      avgTurns: 10,
      suggestedMode: 'direct',
    });
    expect(candidates[0].verifiedHints).toContain('hbo_listing/models/shop_publish_quota.py');
    expect(candidates[0].draftConfig.mode).toBe('direct');

    const report = formatShortcutReport(candidates, { scanned: runs.length, days: 30 });
    expect(report).toContain('高频慢查询快捷脚本推荐报告');
    expect(report).toContain('300s');
    expect(report).toContain('shop_publish_quota');

    const emptyReport = formatShortcutReport([], { scanned: 0, days: 30 });
    expect(emptyReport).toContain('暂无达到固化门槛的高频重复查询');
  });
});
