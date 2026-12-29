import { describe, expect, it } from 'vitest';
import { composeAdhocPrompt } from '../daemon/promptAssembly.js';

describe('promptAssembly：单次执行提示词组装', () => {
  it('composes business quick-check prompt with read-only guard, freshness hint, and JSON fence rule', () => {
    const prompt = composeAdhocPrompt({
      core: '排查 ALX060816 为什么刊登失败',
      req: false,
      outbox: '/tmp/outbox/1',
      scratch: '/tmp/scratch/1',
      sheetBefore: null,
      sheetMeta: { totalCount: 0, skippedTitles: [] },
      business: true,
      slashRisks: [],
      commandText: '排查 ALX060816 为什么刊登失败',
      freshnessHint: '【代码仓库新鲜度提醒】落后 12 个提交',
    });

    expect(prompt).toContain('排查 ALX060816 为什么刊登失败');
    expect(prompt).toContain('【代码仓库新鲜度提醒】落后 12 个提交');
    expect(prompt).toContain('【业务只读边界】');
    expect(prompt).toContain('【业务单点快查纪律】');
    expect(prompt).toContain('严禁在 ```output-result JSON 围栏外附加任何正文');
    expect(prompt).toContain('python -c');
    expect(prompt).toContain('```output-result');
  });

  it('includes bound sheet export summary with skipped historical sheets when sheet is attached', () => {
    const prompt = composeAdhocPrompt({
      core: '把表里异常行标出来',
      req: false,
      outbox: '/tmp/outbox/2',
      scratch: '/tmp/scratch/2',
      boundSheet: { token: 'tok', url: 'https://feishu.cn/sheets/abc', sheetId: 's1' },
      sheetBefore: { 'Sheet1.csv': 'a,b\n', '今日汇总.csv': 'c,d\n' },
      sheetMeta: { totalCount: 5, skippedTitles: ['历史1', '历史2', '历史3'] },
      business: true,
      slashRisks: [],
      commandText: '把表里异常行标出来',
      freshnessHint: '',
    });

    expect(prompt).toContain('https://feishu.cn/sheets/abc');
    expect(prompt).toContain('共 5 页，已导出首尾最近 2 页：Sheet1、今日汇总');
    expect(prompt).toContain('其余 3 个历史页保留在线上未导出');
    expect(prompt).toContain('【业务按需扩查与导出纪律】');
  });

  it('returns minimal intake wrapper for requirement threads without business output JSON rules', () => {
    const prompt = composeAdhocPrompt({
      core: '补充验收标准',
      req: true,
      outbox: '/tmp/outbox/3',
      scratch: '/tmp/scratch/3',
      sheetBefore: null,
      sheetMeta: { totalCount: 0, skippedTitles: [] },
      business: true,
      slashRisks: [],
      commandText: '补充验收标准',
      freshnessHint: 'IGNORED',
    });

    expect(prompt).toContain('## 本轮输入材料（不是技能调用指令）');
    expect(prompt).toContain('补充验收标准');
    expect(prompt).not.toContain('【业务单点快查纪律】');
    expect(prompt).not.toContain('IGNORED');
  });
});
