import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { OutputRecord } from '../output/records.js';
import { createOutputRecord } from '../output/records.js';
import {
  extractCaseQueryTerms,
  isCaseMemoryEnabled,
  recallRelevantCases,
  renderCaseMemoryBrief,
} from '../memory/caseIndex.js';
import { Semaphore } from '../semaphore.js';
import type { DaemonContext } from '../daemon/context.js';
import { execAdhoc } from '../daemon/adhoc.js';
import { handle as handleRunCommand } from '../daemon/handlers/run.js';
import { engineFor } from '../engine/index.js';

vi.mock('../engine/index.js', () => ({
  engineFor: vi.fn(),
}));

vi.mock('../bitable/sync.js', () => ({
  fetchKnowledgeBrief: vi.fn(async () => ''),
  fetchGlossaryBrief: vi.fn(async () => ''),
}));

vi.mock('../repoFreshness.js', () => ({
  inspectRepoFreshness: vi.fn(async () => null),
  formatRepoFreshnessHint: vi.fn(() => ''),
}));

function makeRecord(overrides: Partial<OutputRecord>): OutputRecord {
  return {
    id: overrides.id ?? '00000000-0000-4000-8000-000000000001',
    createdAt: overrides.createdAt ?? '2026-12-27T08:00:00.000Z',
    project: overrides.project ?? 'odoo-product',
    stage: overrides.stage ?? 'answer',
    title: overrides.title ?? '侵权SPU下架同步排查 · odoo-product',
    summary: overrides.summary ?? '**会自动同步下架，但需要等队列任务执行完毕后才刷新状态。**',
    detail: overrides.detail ?? '详细排查过程。',
    risks: overrides.risks ?? [],
    actions: overrides.actions ?? [],
    evidence: overrides.evidence ?? ['hbo_listing/models/listing_sync_queue.py:42', 'listing_sync_queue 状态 done'],
    level: 'concise',
    levelSource: 'default',
    configRevision: 1,
    ...overrides,
  };
}

describe('caseIndex：零依赖本地情景案例记忆', () => {
  const nowMs = Date.parse('2026-12-28T10:00:00.000Z');
  let tmpDir: string;
  let prevDataDir: string | undefined;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pipeline-case-index-'));
    prevDataDir = process.env.PIPELINE_DATA_DIR;
    process.env.PIPELINE_DATA_DIR = tmpDir;
  });

  afterEach(() => {
    if (prevDataDir === undefined) delete process.env.PIPELINE_DATA_DIR;
    else process.env.PIPELINE_DATA_DIR = prevDataDir;
    fs.rmSync(tmpDir, { recursive: true, force: true });
    vi.clearAllMocks();
  });

  it('extracts semantic terms while stripping entity codes, quotes, and stop words', () => {
    const terms = extractCaseQueryTerms('帮我排查 ALX060816 图库中心 同步 刊登失败\n\n【用户引用的消息】\n忽略旧引用文本');
    expect(terms.some((t) => t.includes('图库'))).toBe(true);
    expect(terms.some((t) => t.includes('刊登'))).toBe(true);
    expect(terms.some((t) => t.includes('alx'))).toBe(false);
    expect(terms.some((t) => t.includes('忽略'))).toBe(false);
    expect(extractCaseQueryTerms('帮我看看 ALX060816 怎么回事')).toEqual([]);

    // 正文只有口语（如「分析下」）时，兜底从【用户引用的消息】提取语义词项
    const quoteFallback = extractCaseQueryTerms('分析下\n\n【用户引用的消息】\nALX060816 报错：图库中心图片同步刊登失败');
    expect(quoteFallback.some((t) => t.includes('图库'))).toBe(true);
    expect(quoteFallback.some((t) => t.includes('刊登'))).toBe(true);
    expect(quoteFallback.some((t) => t.includes('alx'))).toBe(false);

    // 正文与引用都只有单号和截图占位时，安全返回空数组
    expect(extractCaseQueryTerms('分析下\n\n【用户引用的消息】\nALF031208\nALJ022248\n[图片已保存：D:/tmp/a.jpg]')).toEqual([]);
  });

  it('recalls relevant cases via quoted message fallback when user text is only "分析下"', () => {
    const records: OutputRecord[] = [
      makeRecord({
        id: '00000000-0000-4000-8000-000000000099',
        createdAt: '2026-12-27T09:00:00.000Z',
        title: '图库中心图片同步刊登页延迟 · odoo-product',
        summary: '**图库中心图片需要等低风险审核通过后才同步到新建刊登页。**',
        evidence: ['hbo_product_gallery/models/gallery_sync.py:88'],
      }),
    ];
    const hits = recallRelevantCases(
      '分析下\n\n【用户引用的消息】\nALX060816 报错：图库中心图片同步刊登失败',
      'odoo-product',
      { records, nowMs, limit: 2 },
    );
    expect(hits).toHaveLength(1);
    expect(hits[0].id).toBe('00000000-0000-4000-8000-000000000099');
  });

  it('recalls top 2 relevant verified same-project cases with recency boost and deduplication', () => {
    const records: OutputRecord[] = [
      makeRecord({
        id: '00000000-0000-4000-8000-000000000011',
        createdAt: '2026-12-26T09:00:00.000Z',
        title: '图库中心图片同步刊登页延迟 · odoo-product',
        summary: '**图库中心图片需要等低风险审核通过后才同步到新建刊登页。**',
        evidence: ['hbo_product_gallery/models/gallery_sync.py:88'],
      }),
      makeRecord({
        id: '00000000-0000-4000-8000-000000000012',
        createdAt: '2026-12-25T09:00:00.000Z',
        // 近重复标题应被去重
        title: '图库中心图片同步刊登页延迟 · odoo-product',
        summary: '**图库中心图片需要等低风险审核通过后才同步到新建刊登页。**',
        evidence: ['hbo_product_gallery/models/gallery_sync.py:89'],
      }),
      makeRecord({
        id: '00000000-0000-4000-8000-000000000013',
        createdAt: '2026-12-10T09:00:00.000Z',
        title: '新建刊登图库低风险图片筛选逻辑 · odoo-product',
        summary: '**新建刊登默认仅拉取标记低风险且已同步完成的图库图片。**',
        evidence: ['hbo_listing/models/listing_gallery.py:120'],
        escalatedTo: 'REQ-018',
      }),
      makeRecord({
        id: '00000000-0000-4000-8000-000000000014',
        createdAt: '2026-12-27T09:00:00.000Z',
        project: 'lakeghost', // 跨项目隔离
        title: '图库中心图片同步刊登页延迟 · lakeghost',
        summary: '**跨项目记录不应召回。**',
        evidence: ['other_repo/gallery.py:1'],
      }),
      makeRecord({
        id: '00000000-0000-4000-8000-000000000015',
        createdAt: '2026-12-27T09:00:00.000Z',
        stage: 'intake', // 非 answer 阶段隔离
        title: '图库中心图片同步刊登页需求 · odoo-product',
        summary: '**需求访谈记录不应召回。**',
        evidence: ['spec.md'],
      }),
      makeRecord({
        id: '00000000-0000-4000-8000-000000000016',
        createdAt: '2026-11-01T09:00:00.000Z', // 超过 30 天
        title: '图库中心图片同步刊登页历史记录 · odoo-product',
        summary: '**过期记录不应召回。**',
        evidence: ['old.py:1'],
      }),
      makeRecord({
        id: '00000000-0000-4000-8000-000000000017',
        createdAt: '2026-12-27T09:00:00.000Z',
        title: '图库中心图片同步刊登页 · odoo-product',
        summary: '**无实证记录不应召回。**',
        evidence: [],
      }),
      makeRecord({
        id: '00000000-0000-4000-8000-000000000018',
        createdAt: '2026-12-27T09:00:00.000Z',
        title: '图库中心图片同步刊登页反问 · odoo-product',
        summary: '**没有可继续的任务上下文，请补充具体商品编码。**',
        evidence: ['dummy'],
      }),
    ];

    const hits = recallRelevantCases('图库中心上传的图片同步到新建刊登页要多久', 'odoo-product', { records, nowMs, limit: 2 });
    expect(hits).toHaveLength(2);
    expect(hits[0].id).toBe('00000000-0000-4000-8000-000000000011');
    expect(hits[1].id).toBe('00000000-0000-4000-8000-000000000013');
    expect(hits[0].score).toBeGreaterThan(hits[1].score);

    const brief = renderCaseMemoryBrief(hits);
    expect(brief).toContain('仅作起点参考，必须查证当前单据/代码的最新实际状态');
    expect(brief).toContain('hbo_product_gallery/models/gallery_sync.py:88');
    expect(brief).toContain('曾转单 REQ-018');
  });

  it('respects PIPELINE_CASE_MEMORY=off switch', () => {
    expect(isCaseMemoryEnabled({})).toBe(true);
    expect(isCaseMemoryEnabled({ PIPELINE_CASE_MEMORY: 'off' })).toBe(false);
    expect(isCaseMemoryEnabled({ PIPELINE_CASE_MEMORY: 'false' })).toBe(false);
    expect(isCaseMemoryEnabled({ PIPELINE_CASE_MEMORY: '0' })).toBe(false);
  });

  it('injects recalled case memory into /run prompt and skips meta chitchat and slash commands', async () => {
    createOutputRecord({
      repo: tmpDir,
      project: 'odoo-product',
      stage: 'answer',
      title: '属性归一化审核放行才能刊登 · odoo-product',
      summary: '**先在属性归一化审核页放行，再回刊登页重取销售属性。**',
      detail: '核查明细。',
      risks: [],
      actions: [],
      evidence: ['hbo_product_attr_norm/models/internal_attribute_sync.py:55'],
    });

    const runText = vi.fn(async (_opts: { prompt: string }) => ({
      text: '```output-result\n{"summary":"**已核实当前状态正常。**","detail":"明细","risks":[],"actions":[],"evidence":["ok"]}\n```',
      costUsd: 0.02,
      costStatus: 'reported' as const,
      turns: 1,
      isError: false,
      sessionId: 'sess_case_mem',
      execution: {
        profile: { cli: 'claude' as const, modelSource: 'orchestrator' as const },
        command: 'claude',
        model: 'sonnet',
        source: 'default',
        configRevision: 1,
      },
    }));
    vi.mocked(engineFor).mockReturnValue({ name: 'claude', runText } as unknown as ReturnType<typeof engineFor>);

    const logs: string[] = [];
    const ctx: DaemonContext = {
      projects: [{ alias: 'odoo-product', repo: tmpDir, prefix: 'OP', chatId: 'oc_biz' }],
      cfg: { defaultProject: 'odoo-product', maxConcurrency: 2 },
      MAIN_CHAT: 'oc_main',
      port: {
        notify: vi.fn(async () => undefined),
        sendResult: vi.fn(async () => 'om_res'),
        sendOutput: vi.fn(async () => 'om_out'),
        confirmCommand: vi.fn(async () => true),
      } as unknown as DaemonContext['port'],
      log: (m) => logs.push(m),
      active: new Map(),
      sem: new Semaphore(1),
      adhoc: [],
      startedAt: Date.now(),
      boardOn: false,
      envFile: path.join(tmpDir, '.env'),
      startTicket: vi.fn(async () => ''),
      execAdhoc: (p, cmd, core, risks, chain, opts) => execAdhoc(ctx, p, cmd, core, risks, chain, opts),
      runFollowup: vi.fn(async () => undefined),
      draftRequirementFromChat: vi.fn(async () => null),
    };

    await handleRunCommand(ctx, { kind: 'run', project: 'odoo-product', text: 'ALX060816 属性归一化审核后怎么刊登' }, 'ou_user_1', 'oc_biz');
    expect(runText).toHaveBeenCalledTimes(1);
    const promptSent = runText.mock.calls[0][0].prompt as string;
    expect(promptSent).toContain('近期同类已核实历史案例');
    expect(promptSent).toContain('internal_attribute_sync.py:55');
    expect(logs.some((l) => l.includes('注入同类历史案例 1 条'))).toBe(true);

    // Meta chitchat skips case memory
    runText.mockClear();
    await handleRunCommand(ctx, { kind: 'run', project: 'odoo-product', text: '你是谁' }, 'ou_user_1', 'oc_biz');
    expect(runText.mock.calls[0][0].prompt).not.toContain('近期同类已核实历史案例');

    // PIPELINE_CASE_MEMORY=off skips case memory
    runText.mockClear();
    const prevFlag = process.env.PIPELINE_CASE_MEMORY;
    process.env.PIPELINE_CASE_MEMORY = 'off';
    try {
      await handleRunCommand(ctx, { kind: 'run', project: 'odoo-product', text: 'ALX060816 属性归一化审核后怎么刊登' }, 'ou_user_1', 'oc_biz');
      expect(runText.mock.calls[0][0].prompt).not.toContain('近期同类已核实历史案例');
    } finally {
      if (prevFlag === undefined) delete process.env.PIPELINE_CASE_MEMORY;
      else process.env.PIPELINE_CASE_MEMORY = prevFlag;
    }
  });
});
