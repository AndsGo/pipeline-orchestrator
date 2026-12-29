import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { listBugs } from '../bugs.js';
import {
  composeBusinessDiagnosticGuard,
  execAdhoc,
  extractMeaningfulTextClues,
  isContextMissingAskBack,
  isExplicitScopeOrExportRequest,
  isMetaChitchatQuery,
  runFollowup,
} from '../daemon/adhoc.js';
import {
  composeBusinessGuide,
  handleOutputEscalation,
  isContinuePreviousRequest,
  isDefaultRunRouteEnabled,
  isMainChatReferentialFollowup,
  isPureGreetingOrHelp,
  routeBusinessMessage,
} from '../daemon/businessRoute.js';
import type { DaemonContext } from '../daemon/context.js';
import { CliExecutionError } from '../engine/errors.js';
import { engineFor } from '../engine/index.js';
import { outputCard, resultCard, type CardAction } from '../feishu/card.js';
import { handle as handleRunCommand } from '../daemon/handlers/run.js';
import {
  FeishuPort,
  filterThreadLookbackItems,
  isThreadChitchatNoise,
  MAIN_CHAT_LOOKBACK_WINDOW_MS,
  needsMainChatExplicitLookback,
  needsThreadContextLookback,
} from '../feishu/port.js';
import { cleanDisplayTitle, readChatLastRun, readInterruptedRunFor, rememberRunCard, runByCard, sanitizeUserDisplayText, saveLastRunFor, type LastRun } from '../followup.js';
import { deriveBusinessCardTitle, formatScannableBusinessSummary, normalizeBusinessActionsAndReqOptions } from '../output/presentation.js';
import { bindOutputMessage, createOutputRecord, listOutputRecords, readOutputRecord, renderOutput } from '../output/records.js';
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
      title: '已查生产库：ALJ010476 确实已有外包装图，… · odoo-product',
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

  it('formats scannable headlines/summaries, pops option chooser when escalating multi-option cards, and filters thread lookback noise', async () => {
    // 1. Scannable headline & summary break + inline /req cleanup
    const denseSummary = '能同步，而且不需要额外同步动作：新建刊登页直接读图库中心的数据。但能不能被选用有时间差：图片要先完成侵权检测且结果为低风险才能被选中。所以刚传的图要等检测出结果后刷新重选即可。';
    const formatted = formatScannableBusinessSummary(denseSummary);
    expect(formatted).toContain('**能同步，而且不需要额外同步动作：新建刊登页直接读图库中心的数据。**\n');
    expect(deriveBusinessCardTitle('odoo-product', denseSummary)).toBe('能同步，而且不需要额外同步动作 · odoo-product');

    const cleanedActions = normalizeBusinessActionsAndReqOptions([
      '1. 是否统一选图弹窗：可发「/req 新增刊登选图弹窗仅显示检测完成且低风险的图库图」',
      '2. 若需保留未检图：发 /req：新增刊登选图弹窗支持未检图置灰展示并提示检测中',
    ]);
    expect(cleanedActions.actions[0]).not.toMatch(/^1\./);
    expect(cleanedActions.actions[0]).not.toContain('/req');
    expect(cleanedActions.reqOptions).toHaveLength(2);

    // 2. Multi-option escalation pops chooser card for the operator before creating REQ
    const multiRecord = createOutputRecord({
      repo: repoDir,
      project: 'odoo-product',
      stage: 'answer',
      title: '新增刊登选图筛选口径 · odoo-product',
      summary: '**前后端选图口径不一致。**\n- 存在两种改动方案',
      detail: '详细代码定位',
      risks: ['未修复前选未检图会被提交拦截'],
      actions: cleanedActions.actions,
      evidence: ['aliexpress_listing_new.js:3359'],
      escalatable: true,
      reqOptions: [
        { label: '方案A：仅显示低风险图（推荐）', summary: '新增刊登选图弹窗与提交校验统一，仅显示检测完成且低风险的图库图' },
        { label: '方案B：未检图置灰展示', summary: '新增刊登选图弹窗保留未检图但置灰不可勾选并标注检测状态' },
      ],
    }, { chatId: 'oc_biz', rootId: 'om_multi_thread' });
    bindOutputMessage(multiRecord.id, 'om_multi_msg');

    const multiCard = outputCard(multiRecord);
    expect((multiCard.header as { template: string }).template).toBe('orange');
    expect(JSON.stringify(multiCard.elements)).toContain('📝 选择方案转需求（2）');

    const chooseOption = vi.fn(async (_t: string, _q: string, options: string[]) => options[1]); // pick 方案B
    const refreshOutputCard = vi.fn(async () => true);
    const ctx = {
      projects,
      cfg: { defaultProject: 'odoo-product', maxConcurrency: 2 },
      MAIN_CHAT: 'oc_main',
      port: {
        chooseOption,
        refreshOutputCard,
        openThread: vi.fn(async () => 'om_new_req_root'),
        notify: vi.fn(async () => {}),
      },
      sem: new Semaphore(1),
      active: new Map(),
      adhoc: [],
      log: vi.fn(),
      execAdhoc: vi.fn(async () => true),
    } as unknown as DaemonContext;

    await handleOutputEscalation(
      ctx,
      { kind: 'escalate', key: multiRecord.id, target: 'req' } as CardAction,
      'ou_operator_1',
      { chatId: 'oc_biz', messageId: 'om_multi_msg' },
    );
    await new Promise((r) => setTimeout(r, 30));

    expect(chooseOption).toHaveBeenCalledTimes(1);
    expect(refreshOutputCard).toHaveBeenCalledWith(multiRecord.id);
    const createdReqs = listReqs();
    expect(createdReqs).toHaveLength(1);
    expect(createdReqs[0].raw).toContain('方案B：未检图置灰展示');
    // Option A still remains selectable on the updated card!
    const refreshedRecord = readOutputRecord(multiRecord.id)!;
    expect(refreshedRecord.escalatedOptions).toEqual(['方案B：未检图置灰展示']);
    expect(JSON.stringify(outputCard(refreshedRecord).elements)).toContain('📝 选择其余方案转需求（1）');

    // 3. 4-stage Thread Lookback Funnel: triggers only on unquoted referential prompts and filters chatter/stale/bot noise
    expect(needsThreadContextLookback('分析下上面这个问题', false)).toBe(true);
    expect(needsThreadContextLookback('看下楼上说的报错', false)).toBe(true);
    expect(needsThreadContextLookback('分析下上面这个问题', true)).toBe(false); // already has explicit quote
    expect(needsThreadContextLookback('新增刊登页面获取图库中心图片的筛选逻辑', false)).toBe(false); // self-contained
    expect(needsThreadContextLookback('分析下 ALX060129 报错', false)).toBe(false); // already has SPU code

    expect(isThreadChitchatNoise('收到')).toBe(true);
    expect(isThreadChitchatNoise('OK！')).toBe(true);
    expect(isThreadChitchatNoise('+1')).toBe(true);
    expect(isThreadChitchatNoise('[微笑][强]')).toBe(true);
    expect(isThreadChitchatNoise('/list')).toBe(true);
    expect(isThreadChitchatNoise('传到图库中心的图片能同步到新建刊登的图库吗，什么时候能同步过去')).toBe(false);

    const nowMs = Date.parse('2026-12-24T06:00:15.000Z');
    const filtered = filterThreadLookbackItems(
      [
        { message_id: 'om_curr', msg_type: 'text', create_time: String(nowMs), sender: { id: 'ou_mgr', sender_type: 'user' }, body: { content: JSON.stringify({ text: '@_user_1 分析下上面这个问题' }) } },
        { message_id: 'om_noise_1', msg_type: 'text', create_time: String(nowMs - 15_000), sender: { id: 'ou_c2', sender_type: 'user' }, body: { content: JSON.stringify({ text: '收到，好的' }) } },
        { message_id: 'om_colleague_q', msg_type: 'text', create_time: String(nowMs - 45_000), sender: { id: 'ou_c1', sender_type: 'user' }, body: { content: JSON.stringify({ text: '传到图库中心的图片能同步到新建刊登的图库吗，什么时候能同步过去' }) } },
        { message_id: 'om_bot_card', msg_type: 'interactive', create_time: String(nowMs - 60_000), sender: { id: 'cli_bot', sender_type: 'app' }, body: { content: '{"title":"执行结果"}' } },
        { message_id: 'om_stale_2d_ago', msg_type: 'text', create_time: String(nowMs - 48 * 3600_000), sender: { id: 'ou_c1', sender_type: 'user' }, body: { content: JSON.stringify({ text: '新建刊登 ALX060129 怎么回事' }) } },
      ],
      { currentMessageId: 'om_curr', rootId: 'om_root', nowMs },
    );
    expect(filtered).toHaveLength(1);
    expect(filtered[0].messageId).toBe('om_colleague_q');
    expect(filtered[0].text).toBe('传到图库中心的图片能同步到新建刊登的图库吗，什么时候能同步过去');
  });

  it('mentions requester ONLY on final result/error delivery in Feishu layer without polluting persisted records', async () => {
    const sentMessages: Array<{ msg_type: string; content: string }> = [];
    const fakeClient = {
      im: {
        message: {
          create: vi.fn(async (req: { data: { msg_type: string; content: string } }) => {
            sentMessages.push(req.data);
            return { data: { message_id: `om_msg_${sentMessages.length}` } };
          }),
          reply: vi.fn(async (req: { data: { msg_type: string; content: string } }) => {
            sentMessages.push(req.data);
            return { data: { message_id: `om_reply_${sentMessages.length}` } };
          }),
          patch: vi.fn(async () => ({})),
        },
      },
    };
    const port = Object.assign(Object.create(FeishuPort.prototype), {
      client: fakeClient,
      cfg: { appId: 'a', appSecret: 's', chatId: 'oc_biz' },
      pending: new Map(),
      pendingGates: new Map(),
      pendingCommands: new Map(),
      outputByMessage: new Map(),
      routeChat: () => 'oc_biz',
      routeThread: () => undefined,
      quietMain: () => false,
    }) as FeishuPort;

    const runText = vi.fn().mockResolvedValueOnce({
      text: [
        '```output-result',
        JSON.stringify({
          headline: '侵权SPU下架同步排查',
          summary: '会自动同步下架，无需手工干预。',
          detail: '详细日志核查正常。',
          risks: [],
          actions: [],
          evidence: ['listing_sync_queue 状态 done'],
        }),
        '```',
      ].join('\n'),
      costUsd: 0.04,
      costStatus: 'reported',
      turns: 2,
      isError: false,
      sessionId: 'sess_at_1',
      execution: {
        profile: { cli: 'claude', modelSource: 'orchestrator' },
        command: 'claude',
        model: 'sonnet',
        source: 'default',
        configRevision: 1,
      },
    });
    vi.mocked(engineFor).mockReturnValue({ name: 'claude', runText } as unknown as ReturnType<typeof engineFor>);

    const ctx: DaemonContext = {
      projects,
      cfg: { defaultProject: 'odoo-product', maxConcurrency: 2 },
      MAIN_CHAT: 'oc_main',
      port,
      log: vi.fn(),
      active: new Map(),
      sem: new Semaphore(1),
      adhoc: [],
      startedAt: Date.now(),
      boardOn: false,
      envFile: path.join(tmpRoot, '.env'),
      startTicket: vi.fn(async () => ''),
      execAdhoc: (p, cmd, core, risks, chain, opts) => execAdhoc(ctx, p, cmd, core, risks, chain, opts),
      runFollowup: (reply, chat, quotedId, requester) => runFollowup(ctx, reply, chat, quotedId, requester),
      draftRequirementFromChat: vi.fn(async () => null),
    };

    // 1. Main-chat /run: with streaming progress card enabled, fast runs skip the old static receipt and deliver 1 card with @requester
    await handleRunCommand(ctx, { kind: 'run', project: 'odoo-product', text: '排查 ALJ010476 下架同步情况' }, 'ou_asker_001', 'oc_biz');
    expect(sentMessages).toHaveLength(1);
    expect(sentMessages[0].msg_type).toBe('interactive');
    expect(sentMessages[0].content).toContain('<at id=ou_asker_001></at> 会自动同步下架，无需手工干预。');

    // When progress card is explicitly disabled, transitional static receipt must NOT @requester
    sentMessages.length = 0;
    runText.mockResolvedValueOnce({
      text: [
        '```output-result',
        JSON.stringify({
          headline: 'ALJ010476下架核查',
          summary: '会自动同步下架，无需手工干预。',
          detail: '核查明细。',
          risks: [],
          actions: [],
          evidence: [],
        }),
        '```',
      ].join('\n'),
      costUsd: 0.02,
      costStatus: 'reported',
      turns: 1,
      isError: false,
      sessionId: 'sess_at_off',
      execution: {
        profile: { cli: 'claude', modelSource: 'orchestrator' },
        command: 'claude',
        model: 'sonnet',
        source: 'default',
        configRevision: 1,
      },
    });
    const prevProgressFlag = process.env.PIPELINE_PROGRESS_CARD;
    process.env.PIPELINE_PROGRESS_CARD = 'off';
    try {
      await handleRunCommand(ctx, { kind: 'run', project: 'odoo-product', text: '排查 ALJ010476 下架同步情况' }, 'ou_asker_001', 'oc_biz');
    } finally {
      if (prevProgressFlag === undefined) delete process.env.PIPELINE_PROGRESS_CARD;
      else process.env.PIPELINE_PROGRESS_CARD = prevProgressFlag;
    }
    expect(sentMessages).toHaveLength(2);
    expect(sentMessages[0].content).toContain('在 odoo-product 上执行');
    expect(sentMessages[0].content).not.toContain('ou_asker_001');
    expect(sentMessages[1].msg_type).toBe('interactive');
    expect(sentMessages[1].content).toContain('<at id=ou_asker_001></at> 会自动同步下架，无需手工干预。');

    // Disk record & plain renderOutput must have zero <at> HTML tags
    const saved = listOutputRecords()[0];
    expect(saved.requesterId).toBe('ou_asker_001');
    expect(saved.summary).not.toContain('<at');
    expect(saved.detail).not.toContain('<at');
    expect(renderOutput(saved)).not.toContain('<at');

    // Intake stage card places @requester on its own line above bold section header
    const intakeRec = createOutputRecord({
      repo: repoDir,
      project: 'odoo-product',
      stage: 'intake',
      title: '图库同步需求',
      summary: '**需求理解**\n新建刊登支持勾选低风险图。',
      detail: '完整需求卡片',
      risks: [],
      actions: ['确认是否包含历史商品？'],
      evidence: [],
      requesterId: 'ou_req_owner9',
    });
    const intakeCardJson = JSON.stringify(outputCard(intakeRec));
    expect(intakeCardJson).toContain('<at id=ou_req_owner9></at>\\n**需求理解**');

    // 2. Thread followup by another colleague mentions the colleague who asked the followup
    sentMessages.length = 0;
    runText.mockResolvedValueOnce({
      text: [
        '```output-result',
        JSON.stringify({
          headline: '同批SPU核查结果',
          summary: '同批其余 3 个 SPU 均已完成下架。',
          detail: '核查明细。',
          risks: [],
          actions: [],
          evidence: [],
        }),
        '```',
      ].join('\n'),
      costUsd: 0.03,
      costStatus: 'reported',
      turns: 2,
      isError: false,
      sessionId: 'sess_at_1',
      execution: {
        profile: { cli: 'claude', modelSource: 'orchestrator' },
        command: 'claude',
        model: 'sonnet',
        source: 'default',
        configRevision: 1,
      },
    });
    await runFollowup(ctx, '同批其他几个呢', { chatId: 'oc_biz', rootId: 'om_msg_2' }, 'om_msg_2', 'ou_colleague_002');
    expect(sentMessages).toHaveLength(1);
    expect(sentMessages[0].content).toContain('<at id=ou_colleague_002></at> 同批其余 3 个 SPU 均已完成下架。');

    // 3. Execution failure also mentions the requester (and resultCard normalizes user_id syntax if over 600 chars)
    sentMessages.length = 0;
    runText.mockRejectedValueOnce(new Error('Claude 执行失败 (exit 1)'));
    const okErr = await execAdhoc(ctx, projects[0], '查一下异常单', '查一下异常单', [], 0, {
      chat: 'oc_biz',
      requester: 'ou_asker_001',
    });
    expect(okErr).toBe(false);
    expect(sentMessages).toHaveLength(1);
    expect(sentMessages[0].content).toContain('ou_asker_001');
    expect(JSON.stringify(resultCard('执行未完成', '<at user_id="ou_asker_001"></at> 报错详情'))).toContain('<at id=ou_asker_001></at> 报错详情');
  });

  it('prevents 40-turn blind-search crashes: routes main-chat short-window referential/continue followups, rescues error_max_turns in 1 zero-tool turn, and classifies step-limit errors honestly', async () => {
    // 1. Prompt guardrails block cross-reading pipeline-orchestrator/data and enforce 0-1 turn ask-back when missing subject
    const guard = composeBusinessDiagnosticGuard('如果想要让这个商品可以刊登，需要在系统中怎么做？');
    expect(guard).toContain('缺主语 0～1 轮内直接反问');
    expect(guard).toContain('严禁读取或搜索 pipeline-orchestrator/data');

    // 2. Main-chat short-window referential followup & cross-chat isolation (exact 2026-12-24 ALX060816 scenario)
    const baseMs = Date.parse('2026-12-24T06:40:20.000Z');
    const frozenExec = {
      version: 1 as const,
      createdAt: new Date(baseMs).toISOString(),
      entry: 'run' as const,
      profile: { id: 'legacy-claude', name: 'claude', cli: 'claude' as const, parameters: {}, state: 'legacy' as const },
      model: 'sonnet',
      tools: 'Read,Grep,Glob,Bash,Skill,WebFetch',
      maxTurns: 40,
      budgetUsd: 3,
      timeoutMs: 10800000,
      browser: false,
      constraintMode: 'native' as const,
    };
    saveLastRunFor('oc_biz', {
      at: new Date(baseMs).toISOString(),
      project: 'odoo-product',
      command: '为什么这里没有获取到颜色 ALX060816 CR001',
      output: '```output-result\n{"summary":"池600255下5个SKU被判待审核","detail":"明细","risks":[],"actions":[],"evidence":[]}\n```',
      chain: 0,
      sessionId: 'sess_alx060816',
      toolTurns: 19,
      execution: frozenExec,
    });

    expect(isMainChatReferentialFollowup('如果想要让这个商品可以刊登，需要在系统中怎么做？')).toBe(true);
    expect(isMainChatReferentialFollowup('那需要在哪里审核放行？')).toBe(true);
    expect(isMainChatReferentialFollowup('为什么这里没有获取到颜色 ALX060999')).toBe(false);
    expect(isMainChatReferentialFollowup('新增刊登页面获取图库中心图片的筛选逻辑')).toBe(false);
    expect(isContinuePreviousRequest('继续刚为完成的回复，完成后告知')).toBe(true);
    expect(isContinuePreviousRequest('查影响面')).toBe(true);

    // 85s later in same chat oc_biz without quote/thread -> automatically routes to followup!
    const route85s = routeBusinessMessage({
      text: '如果想要让这个商品可以刊登，需要在系统中怎么做？',
      chatId: 'oc_biz',
      th: null,
      projects,
      defaultProject: 'lakeghost',
      mainChatId: 'oc_main',
      nowMs: baseMs + 85_000,
    });
    expect(route85s).toEqual({
      kind: 'command',
      command: { kind: 'followup', text: '如果想要让这个商品可以刊登，需要在系统中怎么做？' },
      reason: '主线短窗指代续聊（odoo-product）',
    });

    // 20 minutes later (> 15 min TTL) OR in another chat oc_other -> does NOT auto-followup across chats or stale windows
    const route20m = routeBusinessMessage({
      text: '如果想要让这个商品可以刊登，需要在系统中怎么做？',
      chatId: 'oc_biz',
      th: null,
      projects,
      defaultProject: 'lakeghost',
      mainChatId: 'oc_main',
      nowMs: baseMs + 20 * 60_000,
    });
    expect(route20m.kind === 'command' && route20m.command.kind).toBe('run');

    const routeOtherChat = routeBusinessMessage({
      text: '如果想要让这个商品可以刊登，需要在系统中怎么做？',
      chatId: 'oc_other',
      th: null,
      projects,
      defaultProject: 'lakeghost',
      mainChatId: 'oc_main',
      nowMs: baseMs + 30_000,
    });
    expect(routeOtherChat.kind === 'command' && routeOtherChat.command.kind).toBe('run');

    // 3. Max-turns (error_max_turns, 41 turns) triggers 1-turn zero-tool summary rescue and delivers real business card
    const sentOutputs: Array<{ title: string; summary: string }> = [];
    const notifications: string[] = [];
    const runText = vi.fn()
      .mockRejectedValueOnce(
        new CliExecutionError('Claude 执行达到最大轮数上限（max_turns=40，exit 1）', {
          is_error: true,
          subtype: 'error_max_turns',
          num_turns: 41,
          total_cost_usd: 1.13,
          costStatus: 'reported',
          session_id: 'sess_maxturns_rescued',
          permission_denials: [],
        }),
      )
      .mockResolvedValueOnce({
        text: [
          '```output-result',
          JSON.stringify({
            headline: '商品属性审核放行与刊登操作',
            summary: '**先在属性归一化审核页放行该池，再回刊登页重取销售属性即可发布。**\n- 路径：产品池打开 ALX060816 点击属性审核并同步内部属性',
            detail: '基于前40轮已查明的 evaluation_run.py 与 internal_attribute_sync.py 逻辑汇总。',
            risks: [],
            actions: ['在产品池 600255 执行属性审核放行并同步后重新打开刊登页'],
            evidence: ['hbo_product_attr_norm/models/internal_attribute_sync.py'],
            internalHandoff: 'pool_id=600255 reviewed flow verified',
          }),
          '```',
        ].join('\n'),
        costUsd: 0.04,
        costStatus: 'reported',
        turns: 1,
        isError: false,
        sessionId: 'sess_maxturns_rescued',
        execution: frozenExec,
      });
    vi.mocked(engineFor).mockReturnValue({ name: 'claude', execution: frozenExec, runText } as unknown as ReturnType<typeof engineFor>);

    const ctx: DaemonContext = {
      projects,
      cfg: { defaultProject: 'odoo-product', maxConcurrency: 2 },
      MAIN_CHAT: 'oc_main',
      port: {
        sendOutput: vi.fn(async (draft) => {
          sentOutputs.push({ title: draft.title, summary: draft.summary });
          return 'om_rescued_card';
        }),
        sendResult: vi.fn(async () => 'om_res'),
        notify: vi.fn(async (_t, msg) => { notifications.push(msg); }),
      } as unknown as DaemonContext['port'],
      log: vi.fn(),
      active: new Map(),
      sem: new Semaphore(1),
      adhoc: [],
      startedAt: Date.now(),
      boardOn: false,
      envFile: path.join(tmpRoot, '.env'),
      startTicket: vi.fn(async () => ''),
      execAdhoc: (p, cmd, core, risks, chain, opts) => execAdhoc(ctx, p, cmd, core, risks, chain, opts),
      runFollowup: (reply, chat, quotedId, requester) => runFollowup(ctx, reply, chat, quotedId, requester),
      draftRequirementFromChat: vi.fn(async () => null),
    };

    const okRescued = await execAdhoc(ctx, projects[0], '如果想要让这个商品可以刊登，需要在系统中怎么做？', '如果想要让这个商品可以刊登，需要在系统中怎么做？', [], 0, {
      chat: 'oc_biz',
      requester: 'ou_ece4c1',
    });
    expect(okRescued).toBe(true);
    expect(runText).toHaveBeenCalledTimes(2);
    expect(runText.mock.calls[1][0]).toMatchObject({
      resumeSessionId: 'sess_maxturns_rescued',
      noTools: true,
      tools: '',
      maxTurns: 2,
    });
    expect(sentOutputs).toHaveLength(1);
    expect(sentOutputs[0].summary).toContain('先在属性归一化审核页放行该池');
    expect(ctx.adhoc[0].costUsd).toBeCloseTo(1.17, 5);
    expect(readInterruptedRunFor('oc_biz')).toBeNull();

    // 4. If even rescue fails on error_max_turns -> honest step-limit guidance (never "服务波动"), preserves prior completed last-run, and "继续刚为完成的回复" resumes the exact interrupted session!
    notifications.length = 0;
    sentOutputs.length = 0;
    runText
      .mockRejectedValueOnce(
        new CliExecutionError('Claude 执行达到最大轮数上限（max_turns=40，exit 1）', {
          is_error: true,
          subtype: 'error_max_turns',
          num_turns: 41,
          total_cost_usd: 1.21,
          costStatus: 'reported',
          session_id: 'sess_interrupted_41',
          permission_denials: [],
        }),
      )
      .mockRejectedValueOnce(new Error('rescue timeout'));

    const okUnrescued = await execAdhoc(ctx, projects[0], '深挖全部5个模块属性链路', '深挖全部5个模块属性链路', [], 0, {
      chat: 'oc_biz',
      requester: 'ou_ece4c1',
    });
    expect(okUnrescued).toBe(false);
    expect(notifications).toHaveLength(1);
    expect(notifications[0]).toContain('已达到单次快查步数上限');
    expect(notifications[0]).toContain('直接回复「继续」');
    expect(notifications[0]).not.toContain('服务波动');
    // Completed last-run from step 3 is NOT overwritten by the failed run
    expect(readChatLastRun('oc_biz')?.sessionId).toBe('sess_maxturns_rescued');
    // Interrupted session is saved independently for breakpoint resume
    expect(readInterruptedRunFor('oc_biz')?.sessionId).toBe('sess_interrupted_41');

    // User says "继续刚为完成的回复，完成后告知" in main chat -> routes to followup (主线断点续跑) and --resumes sess_interrupted_41 directly!
    const continueRoute = routeBusinessMessage({
      text: '继续刚为完成的回复，完成后告知',
      chatId: 'oc_biz',
      th: null,
      projects,
      defaultProject: 'lakeghost',
      mainChatId: 'oc_main',
    });
    expect(continueRoute).toEqual({
      kind: 'command',
      command: { kind: 'followup', text: '继续刚为完成的回复，完成后告知' },
      reason: '主线断点续跑（odoo-product）',
    });

    runText.mockClear();
    runText.mockResolvedValueOnce({
      text: '```output-result\n{"headline":"续查完成结论","summary":"已完成剩余链路核查。","detail":"详情","risks":[],"actions":[],"evidence":[]}\n```',
      costUsd: 0.08,
      costStatus: 'reported',
      turns: 3,
      isError: false,
      sessionId: 'sess_interrupted_41',
      execution: frozenExec,
    });
    await runFollowup(ctx, '继续刚为完成的回复，完成后告知', 'oc_biz', undefined, 'ou_ece4c1');
    expect(runText).toHaveBeenCalledTimes(1);
    expect(runText.mock.calls[0][0].resumeSessionId).toBe('sess_interrupted_41');
    expect(sentOutputs).toHaveLength(1);
    expect(sentOutputs[0].summary).toContain('已完成剩余链路核查');
    expect(readInterruptedRunFor('oc_biz')).toBeNull();

    // 5. Four live-captured polish details:
    // (a) Tail-continue phrasing + strict main-chat explicit lookback (filters sub-threads & bare "继续" echoes)
    expect(isContinuePreviousRequest('群里上面没有完结的回复继续')).toBe(true);
    expect(isContinuePreviousRequest('上面那条未完成的分析请继续')).toBe(true);
    expect(needsMainChatExplicitLookback('群里上面没有完结的回复继续', false)).toBe(true);
    expect(needsMainChatExplicitLookback('看下楼上那个报错', false)).toBe(true);
    expect(needsMainChatExplicitLookback('新增刊登页面获取图库中心图片的筛选逻辑', false)).toBe(false);
    expect(needsMainChatExplicitLookback('群里上面没有完结的回复继续', true)).toBe(false);

    const lookbackNow = Date.parse('2026-12-24T07:17:42.000Z');
    const mainLookbackPicked = filterThreadLookbackItems(
      [
        { message_id: 'om_now', msg_type: 'text', create_time: String(lookbackNow), sender: { id: 'ou_u2', sender_type: 'user' }, body: { content: JSON.stringify({ text: '@_user_1 群里上面没有完结的回复继续' }) } },
        { message_id: 'om_bare_cont', msg_type: 'text', create_time: String(lookbackNow - 80_000), sender: { id: 'ou_u2', sender_type: 'user' }, body: { content: JSON.stringify({ text: '@_user_1 继续' }) } },
        { message_id: 'om_subthread_msg', msg_type: 'text', thread_id: 'omt_other', create_time: String(lookbackNow - 120_000), sender: { id: 'ou_u3', sender_type: 'user' }, body: { content: JSON.stringify({ text: '子话题里的另一条讨论' }) } },
        { message_id: 'om_real_q2', msg_type: 'text', create_time: String(lookbackNow - 35 * 60_000), sender: { id: 'ou_u2', sender_type: 'user' }, body: { content: JSON.stringify({ text: '@_user_1 如果想要让这个商品可以刊登，需要在系统中怎么做？' }) } },
        { message_id: 'om_real_q1', msg_type: 'text', create_time: String(lookbackNow - 39 * 60_000), sender: { id: 'ou_u1', sender_type: 'user' }, body: { content: JSON.stringify({ text: '@_user_1 为什么这里没有获取到颜色 ALX060816 CR001' }) } },
      ],
      { currentMessageId: 'om_now', nowMs: lookbackNow, windowMs: MAIN_CHAT_LOOKBACK_WINDOW_MS, mainChatOnly: true, limit: 3 },
    );
    expect(mainLookbackPicked.map((i) => i.messageId)).toEqual(['om_real_q1', 'om_real_q2']);

    // (b) Source question messageId & quoted original messageId are bound to session so quoting colleague's original message reuses session!
    runText.mockClear();
    runText.mockResolvedValueOnce({
      text: '```output-result\n{"headline":"颜色缺失原因","summary":"池600255未填内部属性。","detail":"详情","risks":[],"actions":[],"evidence":[]}\n```',
      costUsd: 0.05,
      costStatus: 'reported',
      turns: 6,
      isError: false,
      sessionId: 'sess_bound_orig_msg',
      execution: frozenExec,
    });
    await handleRunCommand(
      ctx,
      {
        kind: 'run',
        project: 'odoo-product',
        text: '为什么这里没有获取到颜色 ALX060816 CR001',
        messageId: 'om_colleague_orig_q',
        quotedMessageId: 'om_colleague_raw_img',
      },
      'ou_colleague_a',
      'oc_biz',
    );
    expect(runByCard('om_colleague_orig_q')?.sessionId).toBe('sess_bound_orig_msg');
    expect(runByCard('om_colleague_raw_img')?.sessionId).toBe('sess_bound_orig_msg');

    const quoteOrigQuestionRoute = routeBusinessMessage({
      text: '如果想要让这个商品可以刊登，需要在系统中怎么做？\n\n【用户引用的消息】\n为什么这里没有获取到颜色 ALX060816 CR001',
      chatId: 'oc_biz',
      quotedMessageId: 'om_colleague_orig_q',
      th: null,
      projects,
      defaultProject: 'lakeghost',
      mainChatId: 'oc_main',
    });
    expect(quoteOrigQuestionRoute).toEqual({
      kind: 'command',
      command: {
        kind: 'followup',
        text: '如果想要让这个商品可以刊登，需要在系统中怎么做？',
        quotedMessageId: 'om_colleague_orig_q',
      },
      reason: '引用结果卡续聊（odoo-product）',
    });

    // (c) Context-missing ask-back cards NEVER overwrite valid business last-run pointer
    expect(isContextMissingAskBack('继续', '本轮会话没有可继续的任务上下文', '**本轮会话没有可继续的任务上下文，需要您补充具体对象。**')).toBe(true);
    expect(isContextMissingAskBack('为什么没有颜色 ALX060816', '产品池未填销售属性', '请补充颜色属性后重提')).toBe(false);

    runText.mockClear();
    runText.mockResolvedValueOnce({
      text: '```output-result\n{"summary":"**本轮会话没有可继续的任务上下文，需要您补充具体对象。**\\n请附上具体商品编码。","detail":"无历史对话上下文","risks":[],"actions":[],"evidence":[]}\n```',
      costUsd: 0.02,
      costStatus: 'reported',
      turns: 1,
      isError: false,
      sessionId: 'sess_empty_askback',
      execution: frozenExec,
    });
    await execAdhoc(ctx, projects[0], '继续', '继续', [], 0, { chat: 'oc_biz', requester: 'ou_colleague_b' });
    // oc_biz last-run pointer MUST remain sess_bound_orig_msg, NOT overwritten by sess_empty_askback!
    expect(readChatLastRun('oc_biz')?.sessionId).toBe('sess_bound_orig_msg');
  });

  it('enforces batched single-script read-only query discipline in both quick and scope diagnostic guards', () => {
    const quick = composeBusinessDiagnosticGuard('排查 ALJ010476 为什么不能刊登', false);
    expect(quick).toContain('同库合并单脚本探测');
    expect(quick).toContain('严禁拆成 p1.py、p2.py、p3.py');
    expect(quick).toContain('ir_module_module');
    expect(quick).toContain('独立业务分库通常不含 ir_module_module');
    expect(quick).toContain('python -c');

    const scope = composeBusinessDiagnosticGuard('导出同批受影响清单', false);
    expect(scope).toContain('同库合并脚本查询');
    expect(scope).toContain('合并为 1～2 个结构化只读脚本');
  });
});
