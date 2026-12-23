import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { listBugs } from '../bugs.js';
import {
  composeBusinessDiagnosticGuard,
  execAdhoc,
  extractMeaningfulTextClues,
  isExplicitScopeOrExportRequest,
  isMetaChitchatQuery,
  runFollowup,
} from '../daemon/adhoc.js';
import {
  composeBusinessGuide,
  handleOutputEscalation,
  isDefaultRunRouteEnabled,
  isPureGreetingOrHelp,
  routeBusinessMessage,
} from '../daemon/businessRoute.js';
import type { DaemonContext } from '../daemon/context.js';
import { engineFor } from '../engine/index.js';
import { outputCard, type CardAction } from '../feishu/card.js';
import { FeishuPort } from '../feishu/port.js';
import { cleanDisplayTitle, rememberRunCard, sanitizeUserDisplayText, type LastRun } from '../followup.js';
import { bindOutputMessage, createOutputRecord, readOutputRecord } from '../output/records.js';
import type { Project } from '../projects.js';
import { listReqs } from '../requirements.js';
import { Semaphore } from '../semaphore.js';
import { getThread, rememberThreadRun } from '../threads.js';

vi.mock('../engine/index.js', () => ({ engineFor: vi.fn() }));

const BUG006_RAW = [
  'hello',
  '',
  '【用户引用的消息】',
  '[图片已保存：D:\\work\\demo\\pipeline-orchestrator\\data\\quoted\\img_v3_0218g_c6bc03a0-175c-443b-94fc-1ff01a73168g.jpg——文本/图片/PDF 可用 Read 工具查看，其他格式可用 Bash 处理]',
  '[图片已保存：D:\\work\\demo\\pipeline-orchestrator\\data\\quoted\\img_v3_0218g_51437a12-3dff-4f78-ba4e-fa0f09dda1bg.jpg——文本/图片/PDF 可用 Read 工具查看，其他格式可用 Bash 处理]',
  'ALJ010476@，这个没有缺失外包装图片',
].join('\n');

describe('Business-first deterministic /run routing, escalation, and image fallback', () => {
  const prevDataDir = process.env.PIPELINE_DATA_DIR;
  let tmpRoot: string;
  let dataDir: string;
  let repoDir: string;
  let otherRepoDir: string;
  let projects: Project[];

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'biz-route-'));
    dataDir = path.join(tmpRoot, 'data');
    repoDir = path.join(tmpRoot, 'odoo-product');
    otherRepoDir = path.join(tmpRoot, 'lakeghost');
    fs.mkdirSync(path.join(repoDir, 'docs', 'pipeline'), { recursive: true });
    fs.mkdirSync(path.join(otherRepoDir, 'docs', 'pipeline'), { recursive: true });
    fs.writeFileSync(
      path.join(repoDir, 'docs', 'pipeline', 'PIPELINE.md'),
      '---\naudience: business\n---\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(repoDir, 'docs', 'pipeline', 'shortcuts.json'),
      JSON.stringify({
        version: 1,
        shortcuts: [
          {
            id: 'shop-quota-sync',
            title: '速卖通店铺额度快照同步',
            match: ['同步店铺额度', '店铺额度快照'],
            command: ['python', 'sync.py'],
          },
        ],
      }),
      'utf8',
    );
    process.env.PIPELINE_DATA_DIR = dataDir;
    projects = [
      { alias: 'odoo-product', repo: repoDir, prefix: 'OP', chatId: 'oc_biz' },
      { alias: 'lakeghost', repo: otherRepoDir, prefix: 'LS', chatId: 'oc_ls' },
    ];
    vi.clearAllMocks();
  });

  afterEach(() => {
    if (prevDataDir === undefined) delete process.env.PIPELINE_DATA_DIR;
    else process.env.PIPELINE_DATA_DIR = prevDataDir;
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('strips local file paths and internal tool hints from user-facing titles and raw text', () => {
    const cleaned = sanitizeUserDisplayText(BUG006_RAW);
    expect(cleaned).not.toContain('D:\\work');
    expect(cleaned).not.toContain('Read 工具');
    expect(cleaned).toContain('[附图×2]');
    expect(cleaned).toContain('【引用内容】');
    expect(cleaned).toContain('ALJ010476@，这个没有缺失外包装图片');

    const title = cleanDisplayTitle(BUG006_RAW, 100);
    expect(title).not.toContain('D:\\work');
    expect(title).toBe('hello｜[附图×2] ALJ010476@，这个没有缺失外包装图片');
  });

  it('defaults PIPELINE_DEFAULT_ROUTE to run and only disables when explicitly set to classify', () => {
    expect(isDefaultRunRouteEnabled({})).toBe(true);
    expect(isDefaultRunRouteEnabled({ PIPELINE_DEFAULT_ROUTE: 'run' })).toBe(true);
    expect(isDefaultRunRouteEnabled({ PIPELINE_DEFAULT_ROUTE: 'classify' })).toBe(false);
  });

  it('returns instant capability guide for pure greetings, but routes quoted screenshots + hello to /run (never BUG)', () => {
    expect(isPureGreetingOrHelp('hello')).toBe(true);
    expect(isPureGreetingOrHelp('你好！')).toBe(true);
    expect(isPureGreetingOrHelp('怎么用？')).toBe(true);
    expect(isPureGreetingOrHelp(BUG006_RAW)).toBe(false);
    expect(isPureGreetingOrHelp('hello', ['D:\\quoted\\a.jpg'])).toBe(false);

    const guide = routeBusinessMessage({
      text: 'hello',
      chatId: 'oc_biz',
      th: null,
      projects,
      defaultProject: 'lakeghost',
      mainChatId: 'oc_main',
    });
    expect(guide.kind).toBe('guide');
    if (guide.kind === 'guide') {
      expect(guide.project?.alias).toBe('odoo-product');
      expect(guide.message).toContain('速卖通店铺额度快照同步');
      expect(guide.message).toContain('📝 转产品需求');
      expect(guide.message).toContain('🐞 报系统故障');
    }

    // BUG-006 exact scenario: hello + quoted error screenshot + SKU clue -> /run, NEVER bug!
    const bug006Route = routeBusinessMessage({
      text: BUG006_RAW,
      chatId: 'oc_biz',
      attachments: ['a.jpg', 'b.jpg'],
      th: null,
      projects,
      defaultProject: 'lakeghost',
      mainChatId: 'oc_main',
    });
    expect(bug006Route).toEqual({
      kind: 'command',
      command: { kind: 'run', text: BUG006_RAW },
      reason: '默认路由 /run 诊断',
    });

    // Error report phrasing in natural language also goes to /run diagnosis first
    const errPhraseRoute = routeBusinessMessage({
      text: '打开商品刊登页面一直报错 500，帮我看看什么原因',
      chatId: 'oc_biz',
      th: null,
      projects,
      defaultProject: 'lakeghost',
      mainChatId: 'oc_main',
    });
    expect(errPhraseRoute.kind).toBe('command');
    if (errPhraseRoute.kind === 'command') {
      expect(errPhraseRoute.command.kind).toBe('run');
    }
  });

  it('preserves exclusive threads, shortcuts, card quotes, Q&A followups, and project switching', () => {
    // 1. Bound bug thread stays in bug lane
    const inBug = routeBusinessMessage({
      text: '补充一下复现账号',
      chatId: 'oc_biz',
      inThread: true,
      rootId: 'root_bug',
      th: { chatId: 'oc_biz', project: 'odoo-product', bug: 'BUG-099', createdAt: new Date().toISOString(), lastAt: new Date().toISOString(), turns: 1 },
      projects,
      defaultProject: 'odoo-product',
      mainChatId: 'oc_main',
    });
    expect(inBug).toMatchObject({ kind: 'command', command: { kind: 'bug', project: 'odoo-product' } });

    // 2. Shortcut match
    const shortcutHit = routeBusinessMessage({
      text: '帮我同步店铺额度',
      chatId: 'oc_biz',
      th: null,
      projects,
      defaultProject: 'lakeghost',
      mainChatId: 'oc_main',
    });
    expect(shortcutHit).toMatchObject({
      kind: 'command',
      command: { kind: 'run', project: 'odoo-product', text: '帮我同步店铺额度' },
    });

    // 3. Quoted result card -> followup with quotedMessageId
    const fakeRun: LastRun = {
      at: new Date().toISOString(),
      project: 'odoo-product',
      command: '查 ALJ010476',
      output: '初步结论',
      chain: 0,
      sessionId: 'sess-1',
    };
    rememberRunCard('om_card_1', fakeRun);
    const quotedFollowup = routeBusinessMessage({
      text: '那外包装图怎么补？\n\n【用户引用的消息】\n执行结果卡片',
      chatId: 'oc_biz',
      quotedMessageId: 'om_card_1',
      th: null,
      projects,
      defaultProject: 'lakeghost',
      mainChatId: 'oc_main',
    });
    expect(quotedFollowup).toMatchObject({
      kind: 'command',
      command: { kind: 'followup', text: '那外包装图怎么补？', quotedMessageId: 'om_card_1' },
    });

    // 4. Q&A thread followup & explicit project switch
    rememberThreadRun('om_qa_root', 'oc_main', fakeRun);
    const qaTh = getThread('om_qa_root');
    const qaFollowup = routeBusinessMessage({
      text: '继续查一下同批次的 SKU',
      chatId: 'oc_main',
      rootId: 'om_qa_root',
      inThread: true,
      th: qaTh,
      projects,
      defaultProject: 'odoo-product',
      mainChatId: 'oc_main',
    });
    expect(qaFollowup).toMatchObject({ kind: 'command', command: { kind: 'followup' } });

    const qaSwitch = routeBusinessMessage({
      text: '去 lakeghost 查一下配置',
      chatId: 'oc_main',
      rootId: 'om_qa_root',
      inThread: true,
      th: qaTh,
      projects,
      defaultProject: 'odoo-product',
      mainChatId: 'oc_main',
    });
    expect(qaSwitch).toMatchObject({
      kind: 'command',
      command: { kind: 'run', project: 'lakeghost' },
    });
  });

  it('renders escalation buttons on escalatable answer cards and escalates to a dedicated BUG/REQ thread without locking Q&A thread', async () => {
    const plainRecord = createOutputRecord({
      repo: repoDir,
      project: 'odoo-product',
      stage: 'answer',
      title: '普通同步结果',
      summary: '同步完成。',
      detail: '同步完成。',
      risks: [],
      actions: [],
      evidence: [],
    }, { chatId: 'oc_biz', rootId: 'om_qa_1' });
    const plainElements = outputCard(plainRecord).elements as Array<{ tag: string }>;
    expect(plainElements.some((e) => e.tag === 'action')).toBe(false);

    const diagRecord = createOutputRecord({
      repo: repoDir,
      project: 'odoo-product',
      stage: 'answer',
      title: '外包装图片缺失排查',
      summary: '确认接口解析漏了 package_images 字段，需研发修复。',
      detail: '确认接口解析漏了 package_images 字段，需研发修复。',
      risks: ['影响新品自动过审'],
      actions: ['点下方按钮报系统故障'],
      evidence: [],
      escalatable: true,
    }, { chatId: 'oc_biz', rootId: 'om_qa_1' });
    bindOutputMessage(diagRecord.id, 'om_ans_msg_1');
    rememberRunCard('om_ans_msg_1', {
      at: new Date().toISOString(),
      project: 'odoo-product',
      command: BUG006_RAW,
      output: diagRecord.summary,
      chain: 0,
    });
    rememberThreadRun('om_qa_1', 'oc_biz', {
      at: new Date().toISOString(),
      project: 'odoo-product',
      command: BUG006_RAW,
      output: diagRecord.summary,
      chain: 0,
    });

    const cardBefore = outputCard(readOutputRecord(diagRecord.id)!);
    const actionBlock = (cardBefore.elements as Array<{ tag: string; actions?: Array<{ text: { content: string }; value: CardAction }> }>)
      .find((e) => e.tag === 'action');
    expect(actionBlock?.actions?.map((a) => a.text.content)).toEqual(['📝 转产品需求', '🐞 报系统故障']);

    let threadSeq = 0;
    const mockPort = new FeishuPort({} as never, null, { appId: 'a', appSecret: 'b', chatId: 'oc_main' });
    mockPort.openThread = vi.fn(async () => `om_dedicated_${++threadSeq}`);
    mockPort.notify = vi.fn(async () => {});
    mockPort.sendBugCard = vi.fn(async () => 'om_bug_card_1');
    mockPort.sendOutput = vi.fn(async () => 'om_bug_mat_1');

    const ctx = {
      projects,
      cfg: { defaultProject: 'odoo-product', maxConcurrency: 2 },
      MAIN_CHAT: 'oc_main',
      port: mockPort,
      sem: new Semaphore(1),
      active: new Map(),
      adhoc: [],
      log: vi.fn(),
      execAdhoc: vi.fn(async () => true),
    } as unknown as DaemonContext;
    mockPort.onEscalateAction = (v, op, c) => handleOutputEscalation(ctx, v, op, c);

    const bugBtnValue = actionBlock!.actions![1].value;
    const updatedCard = await mockPort.handleCardAction(bugBtnValue, undefined, 'ou_biz_user', {
      chatId: 'oc_biz',
      messageId: 'om_ans_msg_1',
    });
    expect(updatedCard).toBeTruthy();
    expect(updatedCard).not.toBe('denied');
    expect(updatedCard).not.toBe('failed');

    // Wait a tick for async handleBug creation
    await new Promise((r) => setTimeout(r, 50));

    // 1. Original Q&A thread om_qa_1 is NOT hijacked into a bug thread!
    expect(getThread('om_qa_1')?.bug).toBeUndefined();
    // 2. Dedicated new Bug thread was opened with clean title (no D:\work path!)
    expect(mockPort.openThread).toHaveBeenCalledTimes(1);
    const bugs = listBugs();
    expect(bugs).toHaveLength(1);
    expect(bugs[0].rootId).toBe('om_dedicated_1');
    expect(bugs[0].raw).not.toContain('D:\\work');
    expect(bugs[0].raw).toContain('ALJ010476@，这个没有缺失外包装图片');
    expect(bugs[0].raw).toContain('确认接口解析漏了 package_images 字段');

    // 3. Clicking again is idempotent (does not create a second bug)
    await mockPort.handleCardAction(bugBtnValue, undefined, 'ou_biz_user', {
      chatId: 'oc_biz',
      messageId: 'om_ans_msg_1',
    });
    await new Promise((r) => setTimeout(r, 30));
    expect(listBugs()).toHaveLength(1);
    expect(listReqs()).toHaveLength(0);
  });

  it('auto-retries image exit-1 failures once using text clues when SKU/text exists, and replies with friendly guidance when image has no clues', async () => {
    expect(extractMeaningfulTextClues(BUG006_RAW)).toContain('ALJ010476');

    const structuredReply = [
      '```output-result',
      JSON.stringify({
        summary: '已查生产库：ALJ010476 确实已有外包装图，报错原因是刊登快照缓存未刷新，重推即可恢复。',
        detail: '详细核查记录。',
        risks: [],
        actions: ['在商品列表勾选 ALJ010476 点击「刷新资料并重推」'],
        evidence: ['商品表 package_image_count = 2'],
      }),
      '```',
    ].join('\n');

    const runText = vi
      .fn()
      .mockRejectedValueOnce(new Error('Claude 执行失败（exit 1）'))
      .mockResolvedValueOnce({
        text: structuredReply,
        costUsd: 0.05,
        costStatus: 'known',
        turns: 3,
        isError: false,
        sessionId: 'sess-fallback-ok',
      });
    vi.mocked(engineFor).mockReturnValue({ runText } as never);

    const sentDrafts: unknown[] = [];
    const notifications: string[] = [];
    const ctx = {
      projects,
      cfg: { defaultProject: 'odoo-product', maxConcurrency: 2 },
      MAIN_CHAT: 'oc_main',
      port: {
        sendOutput: vi.fn(async (draft: unknown) => {
          sentDrafts.push(draft);
          return 'om_out_1';
        }),
        sendResult: vi.fn(async () => 'om_res_1'),
        notify: vi.fn(async (_t: string, msg: string) => {
          notifications.push(msg);
        }),
      },
      sem: new Semaphore(1),
      active: new Map(),
      adhoc: [],
      log: vi.fn(),
    } as unknown as DaemonContext;

    const ok = await execAdhoc(ctx, projects[0], BUG006_RAW, BUG006_RAW, [], 0, { chat: 'oc_biz' });
    expect(ok).toBe(true);
    expect(runText).toHaveBeenCalledTimes(2);
    // Second call stripped [图片已保存：...] so the model won't crash calling Read on .jpg
    expect(runText.mock.calls[1][0].prompt).not.toContain('[图片已保存：');
    expect(runText.mock.calls[1][0].prompt).toContain('严禁对任何图片路径调用 Read');
    expect(sentDrafts).toHaveLength(1);
    expect(sentDrafts[0]).toMatchObject({
      title: '执行结果 · odoo-product',
      summary: '已查生产库：ALJ010476 确实已有外包装图，报错原因是刊登快照缓存未刷新，重推即可恢复。',
      escalatable: true,
    });

    // Pure screenshot with no text clues -> no wasteful retry, human-friendly prompt instead of raw exit 1
    const imageOnly = [
      'hello',
      '',
      '【用户引用的消息】',
      '[图片已保存：D:\\work\\demo\\pipeline-orchestrator\\data\\quoted\\only.jpg——文本/图片/PDF 可用 Read 工具查看]',
    ].join('\n');
    expect(extractMeaningfulTextClues(imageOnly)).toBe('');

    const runTextFail = vi.fn().mockRejectedValueOnce(new Error('Claude 执行失败（exit 1）'));
    vi.mocked(engineFor).mockReturnValue({ runText: runTextFail } as never);
    notifications.length = 0;

    const ok2 = await execAdhoc(ctx, projects[0], imageOnly, imageOnly, [], 0, { chat: 'oc_biz' });
    expect(ok2).toBe(false);
    expect(runTextFail).toHaveBeenCalledTimes(1);
    expect(notifications).toHaveLength(1);
    expect(notifications[0]).not.toContain('exit 1');
    expect(notifications[0]).toContain('商品/任务编码');
    expect(composeBusinessGuide(projects[0])).toContain('ALJxxxxxx');
  });

  it('switches dynamically between fast single-point diagnosis (20s timeout) and on-demand scope/export followup (45s timeout)', async () => {
    const singlePointMsg = [
      '分析下这个问题',
      '',
      '【用户引用的消息】',
      '[图片已保存：D:\\work\\demo\\pipeline-orchestrator\\data\\quoted\\err.jpg——文本/图片/PDF 可用 Read 工具查看]',
      '1005013763049184这个是什么原因报错，删除失败了（导出按钮灰了）',
    ].join('\n');

    // Quoted text mentioning "导出" must NOT falsely trigger export mode when user asked "分析下这个问题"
    expect(isExplicitScopeOrExportRequest(singlePointMsg)).toBe(false);
    expect(isExplicitScopeOrExportRequest(BUG006_RAW)).toBe(false);

    // Explicit followup or direct export requests switch to scope/export mode
    expect(isExplicitScopeOrExportRequest('查影响面')).toBe(true);
    expect(isExplicitScopeOrExportRequest('导出同批清单')).toBe(true);
    expect(isExplicitScopeOrExportRequest('分析下生产有多少条类似数据需要重试')).toBe(true);
    expect(isExplicitScopeOrExportRequest('ok', true)).toBe(true);
    expect(isExplicitScopeOrExportRequest('把表格新增一列备注', true)).toBe(true);
    // Pure logic/mechanism followup even with a bound sheet stays in fast 20s mode
    expect(isExplicitScopeOrExportRequest('继续分析一下，速卖通通取输口径的问题。', true)).toBe(false);
    // Meta/identity chitchat on a bound-sheet thread skips 45s export mode and skips sheet API export
    expect(isMetaChitchatQuery('你是谁')).toBe(true);
    expect(isMetaChitchatQuery('你现在使用的llm模型是什么')).toBe(true);
    expect(isMetaChitchatQuery('同步店铺额度')).toBe(false);
    expect(isExplicitScopeOrExportRequest('你是谁', true)).toBe(false);
    expect(isExplicitScopeOrExportRequest('你现在使用的llm模型是什么', true)).toBe(false);

    // Queries about requirement pool route deterministically to pool (0ms, never creating REQ)
    expect(
      routeBusinessMessage({
        text: '分析下 多维表格看板 需求池中有那些需求',
        chatId: 'oc_biz',
        th: null,
        projects,
        defaultProject: 'lakeghost',
        mainChatId: 'oc_main',
      }),
    ).toEqual({ kind: 'command', command: { kind: 'pool' }, reason: '需求池与待办需求查询' });
    expect(
      routeBusinessMessage({
        text: '获取下我们还未完成的需求',
        chatId: 'oc_biz',
        th: null,
        projects,
        defaultProject: 'lakeghost',
        mainChatId: 'oc_main',
      }),
    ).toEqual({ kind: 'command', command: { kind: 'pool' }, reason: '需求池与待办需求查询' });

    const fastGuard = composeBusinessDiagnosticGuard(singlePointMsg);
    expect(fastGuard).toContain('【业务单点快查纪律】');
    expect(fastGuard).toContain('statement_timeout=20000');
    expect(fastGuard).toContain('严禁自发扩大范围普查');
    expect(fastGuard).toContain('严禁往出件箱额外写入 .md/.txt');

    const expandGuard = composeBusinessDiagnosticGuard('查影响面并导出同批清单');
    expect(expandGuard).toContain('【业务按需扩查与导出纪律】');
    expect(expandGuard).toContain('statement_timeout=45000');
    expect(expandGuard).toContain('允许按用户本轮要求执行批量影响面统计');

    // Verify execAdhoc injects 20s fast guard on initial single-point run, then switches to 45s expand guard on followup
    const runText = vi.fn().mockResolvedValue({
      text: '```output-result\n{"summary":"单点结论","detail":"详情","risks":[],"actions":["如需统计同批受影响数量或导出清单，请在本话题 @我 回复『查影响面』"],"evidence":[],"internalHandoff":"table=aliexpress_listing_task window=2026-12-11 02:00~07:00"}\n```',
      costUsd: 0.02,
      costStatus: 'known',
      turns: 4,
      isError: false,
      sessionId: 'sess-fast-1',
      execution: {
        version: 1,
        createdAt: new Date().toISOString(),
        entry: 'run',
        profile: { id: 'legacy-claude', name: 'claude', cli: 'claude', parameters: {}, state: 'legacy' },
        model: 'sonnet',
        tools: 'Read,Grep,Glob,Bash,Skill,WebFetch',
        maxTurns: 40,
        budgetUsd: 3,
        timeoutMs: 10800000,
        browser: false,
        constraintMode: 'native',
      },
    });
    vi.mocked(engineFor).mockReturnValue({ runText } as never);

    const ctx = {
      projects,
      cfg: { defaultProject: 'odoo-product', maxConcurrency: 2 },
      MAIN_CHAT: 'oc_main',
      port: {
        sendOutput: vi.fn(async () => 'om_fast_card'),
        sendResult: vi.fn(async () => 'om_fast_res'),
        notify: vi.fn(async () => {}),
      },
      sem: new Semaphore(1),
      active: new Map(),
      adhoc: [],
      log: vi.fn(),
    } as unknown as DaemonContext;

    await execAdhoc(ctx, projects[0], '分析下 1005013763049184 删除失败原因', '分析下 1005013763049184 删除失败原因', [], 0, {
      chat: { chatId: 'oc_biz', rootId: 'om_thread_fast' },
    });
    expect(runText.mock.calls[0][0].prompt).toContain('【业务单点快查纪律】');
    expect(runText.mock.calls[0][0].prompt).toContain('statement_timeout=20000');

    const prev = getThread('om_thread_fast')?.run;
    expect(prev?.sessionId).toBe('sess-fast-1');

    await execAdhoc(ctx, projects[0], '查影响面并导出同批清单', '查影响面并导出同批清单', [], 1, {
      resumeSessionId: prev?.sessionId,
      prev,
      chat: { chatId: 'oc_biz', rootId: 'om_thread_fast' },
    });
    expect(runText.mock.calls[1][0].prompt).toContain('【业务按需扩查与导出纪律】');
    expect(runText.mock.calls[1][0].prompt).toContain('statement_timeout=45000');

    // Heavy tool-turn session (>= 16 turns) automatically rolls over on next followup instead of --resume
    runText.mockResolvedValueOnce({
      text: '```output-result\n{"summary":"38个SPU里14个未送检描述","detail":"详情","risks":[],"actions":[],"evidence":[],"internalHandoff":{"desc_blocked":["ALD030713"]}}\n```',
      costUsd: 1.2,
      costStatus: 'known',
      turns: 25,
      isError: false,
      sessionId: 'sess-heavy-71k',
      execution: runText.mock.results[0].value instanceof Promise ? (await runText.mock.results[0].value).execution : undefined,
    });
    await execAdhoc(ctx, projects[0], '这些SPU被侵权拦截，分析下', '这些SPU被侵权拦截，分析下', [], 0, {
      chat: { chatId: 'oc_biz', rootId: 'om_thread_heavy' },
    });
    expect(getThread('om_thread_heavy')?.toolTurns).toBe(25);
    await runFollowup(ctx, '继续分析一下，速卖通通取输口径的问题。', { chatId: 'oc_biz', rootId: 'om_thread_heavy' });
    const rolloverCall = runText.mock.calls[3][0];
    expect(rolloverCall.resumeSessionId).toBeUndefined();
    expect(rolloverCall.prompt).toContain('会话已到期重开');
    expect(rolloverCall.prompt).toContain('交接锚点：{"desc_blocked":["ALD030713"]}');
    expect(rolloverCall.prompt).toContain('【业务单点快查纪律】');
  });
});
