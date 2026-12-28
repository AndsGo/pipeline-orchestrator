import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  classifyBashIntent,
  formatProgressBody,
  parseClaudeProgressLine,
  parseCodexProgressLine,
  parseOpenCodeProgressLine,
  ProgressController,
  sanitizeFileHint,
  type ProgressEvent,
  type ProgressSnapshot,
} from '../progress.js';
import { FeishuPort } from '../feishu/port.js';
import { progressCard, type CardAction } from '../feishu/card.js';
import { readOutputRecord } from '../output/records.js';
import { Semaphore } from '../semaphore.js';
import type { DaemonContext } from '../daemon/context.js';
import { PlaygroundRuntime } from '../console/playground.js';

const agent = vi.hoisted(() => ({ runText: vi.fn() }));
vi.mock('../engine/index.js', () => ({ engineFor: vi.fn(() => agent) }));
const { execAdhoc } = await import('../daemon/adhoc.js');

let tmpDir: string;
beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'progress-test-'));
  vi.stubEnv('PIPELINE_DATA_DIR', tmpDir);
  vi.stubEnv('PREVIEW_BASE_URL', '');
  agent.runText.mockReset();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('progress 解析与严格脱敏', () => {
  it('sanitizeFileHint：仅保留安全 basename，拦截敏感文件名与非法字符', () => {
    expect(sanitizeFileHint('/srv/app/src/listingValidator.ts')).toBe('listingValidator.ts');
    expect(sanitizeFileHint('D:\\work\\demo\\.env')).toBeUndefined();
    expect(sanitizeFileHint('config/db-secret.json')).toBeUndefined();
    expect(sanitizeFileHint('auth_token.txt')).toBeUndefined();
    expect(sanitizeFileHint('bad|name.ts')).toBeUndefined();
    expect(sanitizeFileHint('.')).toBeUndefined();
    expect(sanitizeFileHint('a'.repeat(40) + '.ts')?.length).toBe(28);
  });

  it('classifyBashIntent：仅输出意图中文文案，绝不泄露 SQL/密码/命令原文', () => {
    const dbEv = classifyBashIntent('psql "postgres://admin:super_secret@10.0.0.9/prod" -c "SELECT * FROM users WHERE id=1"');
    expect(dbEv.phase).toBe('querying');
    expect(dbEv.label).toContain('只读查询业务数据');
    expect(dbEv.label).not.toContain('super_secret');
    expect(dbEv.label).not.toContain('SELECT');
    expect(dbEv.label).not.toContain('10.0.0.9');

    expect(classifyBashIntent('python export_sheet.py out.xlsx').phase).toBe('exporting');
    expect(classifyBashIntent('git log -n 5 --oneline').phase).toBe('searching');
    expect(classifyBashIntent('npx vitest run src/foo.test.ts').label).toContain('核验规则');
    expect(classifyBashIntent('ls -la').label).toContain('只读分析检查');
  });

  it('parseClaudeProgressLine：解析 init、tool_use 与最终 output-result，忽略子代理噪音', () => {
    expect(parseClaudeProgressLine(JSON.stringify({ type: 'system', subtype: 'init' }))?.phase).toBe('preparing');

    const readEv = parseClaudeProgressLine(JSON.stringify({
      type: 'assistant',
      message: { content: [{ type: 'tool_use', name: 'Read', input: { file_path: '/repo/src/quotaService.ts' } }] },
    }));
    expect(readEv).toEqual({ phase: 'reading', label: '📄 正在核对代码与配置（quotaService.ts）' });

    const envRead = parseClaudeProgressLine(JSON.stringify({
      type: 'assistant',
      message: { content: [{ type: 'tool_use', name: 'Read', input: { file_path: '/repo/.env.production' } }] },
    }));
    expect(envRead?.label).toBe('📄 正在核对相关代码与配置');
    expect(envRead?.label).not.toContain('.env');

    const grepEv = parseClaudeProgressLine(JSON.stringify({
      type: 'assistant',
      message: { content: [{ type: 'tool_use', name: 'Grep', input: { pattern: 'SECRET_TOKEN_123', path: '/repo/src' } }] },
    }));
    expect(grepEv?.label).toBe('🔍 正在检索相关业务代码与规则');
    expect(grepEv?.label).not.toContain('SECRET_TOKEN_123');

    const csvEv = parseClaudeProgressLine(JSON.stringify({
      type: 'assistant',
      message: { content: [{ type: 'tool_use', name: 'Read', input: { file_path: '/tmp/report.csv' } }] },
    }));
    expect(csvEv?.label).toContain('report.csv');

    const imgEv = parseClaudeProgressLine(JSON.stringify({
      type: 'assistant',
      message: { content: [{ type: 'tool_use', name: 'Read', input: { file_path: '/data/quoted/abc.png' } }] },
    }));
    expect(imgEv?.label).toContain('截图');

    // 子代理消息与 TodoWrite 不刷噪音
    expect(parseClaudeProgressLine(JSON.stringify({
      type: 'assistant',
      parent_tool_use_id: 'tool_parent',
      message: { content: [{ type: 'tool_use', name: 'Bash', input: { command: 'psql -c select 1' } }] },
    }))).toBeNull();
    expect(parseClaudeProgressLine(JSON.stringify({
      type: 'assistant',
      message: { content: [{ type: 'tool_use', name: 'TodoWrite', input: {} }] },
    }))).toBeNull();

    const writeEv = parseClaudeProgressLine(JSON.stringify({
      type: 'assistant',
      message: { content: [{ type: 'text', text: '```output-result\n{"summary":"ok"}\n```' }] },
    }));
    expect(writeEv?.phase).toBe('writing');
  });

  it('parseCodexProgressLine 与 parseOpenCodeProgressLine：跨引擎事件解析', () => {
    expect(parseCodexProgressLine(JSON.stringify({ type: 'thread.started', thread_id: 't1' }))?.phase).toBe('preparing');
    expect(parseCodexProgressLine(JSON.stringify({ type: 'item.started', item: { type: 'command_execution', command: 'psql -c "select 1"' } }))?.phase).toBe('querying');
    expect(parseCodexProgressLine(JSON.stringify({ type: 'item.completed', item: { type: 'reasoning' } }))?.phase).toBe('reasoning');
    expect(parseCodexProgressLine(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message' } }))?.phase).toBe('writing');
    expect(parseCodexProgressLine('not json')).toBeNull();

    expect(parseOpenCodeProgressLine(JSON.stringify({ type: 'step_start' }))?.phase).toBe('reasoning');
    expect(parseOpenCodeProgressLine(JSON.stringify({ type: 'tool_use', part: { tool: 'read', state: { input: { path: '/x/app.ts' } } } }))?.label).toContain('app.ts');
    expect(parseOpenCodeProgressLine(JSON.stringify({ type: 'tool_use', part: { tool: 'shell', state: { input: { command: 'git diff HEAD~1' } } } }))?.phase).toBe('searching');
    expect(parseOpenCodeProgressLine(JSON.stringify({ type: 'text' }))?.phase).toBe('writing');
  });

  it('formatProgressBody 与 progressCard：蓝头无 @，展示最多最近 4 个里程碑', () => {
    const snap: ProgressSnapshot = {
      project: 'demo',
      question: '为什么商品 ALX060816 无法刊登？',
      heading: '⏳ 正在分析 · demo',
      elapsedSec: 12,
      currentStep: 6,
      steps: [
        { phase: 'preparing', label: '步骤一', count: 1, done: true },
        { phase: 'searching', label: '步骤二', count: 2, done: true },
        { phase: 'reading', label: '步骤三', count: 1, done: true },
        { phase: 'querying', label: '步骤四', count: 3, done: false },
      ],
    };
    const { bodyMd, footer } = formatProgressBody(snap);
    expect(bodyMd).toContain('> 为什么商品 ALX060816 无法刊登？');
    expect(bodyMd).toContain('✅ 步骤二（×2）');
    expect(bodyMd).toContain('⏳ 步骤四（第 3 次）');
    expect(footer).toContain('已耗时 12s');

    const card = progressCard(snap);
    expect((card.header as { template: string }).template).toBe('blue');
    expect(JSON.stringify(card)).not.toContain('<at ');
  });
});

describe('ProgressController 时序、节流与防竞态', () => {
  it('delayMs 内完成（快答）：完全不触发 start 与 update，返回 undefined', async () => {
    vi.useFakeTimers();
    const starts: ProgressSnapshot[] = [];
    const updates: ProgressSnapshot[] = [];
    const ctrl = new ProgressController(
      { project: 'demo', question: '快问' },
      {
        start: async (s) => { starts.push(s); return 'om_1'; },
        update: async (_m, s) => { updates.push(s); return true; },
      },
      { delayMs: 1200, throttleMs: 2500, heartbeatMs: 8000 },
    );
    ctrl.begin();
    ctrl.push({ phase: 'searching', label: '🔍 查代码' });
    await vi.advanceTimersByTimeAsync(500);
    const mid = await ctrl.stop();
    expect(mid).toBeUndefined();
    expect(starts).toHaveLength(0);
    expect(updates).toHaveLength(0);
  });

  it('慢任务：超过 delayMs 发卡，高频 push 按 throttleMs 尾缘合并，heartbeat 刷新耗时，stop 后忽略滞后事件', async () => {
    vi.useFakeTimers();
    const starts: ProgressSnapshot[] = [];
    const updates: ProgressSnapshot[] = [];
    const ctrl = new ProgressController(
      { project: 'demo', question: '慢查' },
      {
        start: async (s) => { starts.push(s); return 'om_prog'; },
        update: async (_m, s) => { updates.push(s); return true; },
      },
      { delayMs: 1000, throttleMs: 2000, heartbeatMs: 5000 },
    );
    ctrl.begin();
    await vi.advanceTimersByTimeAsync(1000);
    expect(starts).toHaveLength(1);

    // 连续高频推送应合并为 1 次尾缘刷新
    ctrl.push({ phase: 'searching', label: '🔍 检索代码' });
    ctrl.push({ phase: 'reading', label: '📄 读取配置' });
    ctrl.push({ phase: 'querying', label: '🗄️ 查只读库' });
    expect(updates).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(2000);
    expect(updates).toHaveLength(1);
    expect(updates[0].steps.at(-1)?.label).toBe('🗄️ 查只读库');

    // 心跳间隔 5000ms 从 t=1000 开卡时起算，t=6000 触发（已耗时 6s）
    await vi.advanceTimersByTimeAsync(5000);
    expect(updates).toHaveLength(2);
    expect(updates[1].elapsedSec).toBeGreaterThanOrEqual(6);

    const mid = await ctrl.stop();
    expect(mid).toBe('om_prog');
    expect(ctrl.getStats()).toMatchObject({ opened: true, messageId: 'om_prog', events: 3, updates: 2 });
    ctrl.push({ phase: 'writing', label: '✍️ 迟到的事件' });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(updates).toHaveLength(2);
  });
});

describe('execAdhoc + FeishuPort 单卡原位演进', () => {
  function setupFeishu(opts?: { patchFailsOnFinal?: boolean }) {
    const sent: Array<Record<string, unknown>> = [];
    const patched: Array<Record<string, unknown>> = [];
    const client = {
      im: {
        message: {
          create: async (req: Record<string, unknown>) => {
            sent.push(req);
            return { data: { message_id: `om_${sent.length}` } };
          },
          patch: async (req: Record<string, unknown>) => {
            patched.push(req);
            const raw = (req.data as { content: string }).content;
            if (opts?.patchFailsOnFinal && raw.includes('已确认根因结论')) {
              throw new Error('patch rejected');
            }
            return {};
          },
        },
      },
    };
    const port = new FeishuPort(client as never, null, { appId: 'a', appSecret: 'b', chatId: 'oc_1' });
    const project = { alias: 'demo', repo: tmpDir, prefix: 'DM' };
    const ctx = {
      port,
      projects: [project],
      cfg: { defaultProject: 'demo', maxConcurrency: 1 },
      sem: new Semaphore(1),
      log: () => {},
      adhoc: [],
      active: new Map(),
      MAIN_CHAT: 'oc_1',
    } as unknown as DaemonContext;
    return { port, ctx, project, sent, patched };
  }

  it('正常慢任务：只发 1 张蓝色进度卡，中途原位刷新，完成后原位 patch 为正式 OutputRecord 卡片并可展开依据', async () => {
    vi.stubEnv('PIPELINE_PROGRESS_DELAY_MS', '15');
    vi.stubEnv('PIPELINE_PROGRESS_THROTTLE_MS', '20');
    const { port, ctx, project, sent, patched } = setupFeishu();

    agent.runText.mockImplementationOnce(async (opts: { onProgress?: (ev: ProgressEvent) => void }) => {
      await sleep(30);
      opts.onProgress?.({ phase: 'querying', label: '🗄️ 正在只读查询业务数据核实状态' });
      await sleep(45);
      return {
        text: JSON.stringify({
          summary: '已确认根因结论',
          detail: '完整代码依据行号',
          risks: ['风险一项'],
          actions: ['动作一项'],
          evidence: ['listingValidator.ts:32'],
        }),
        turns: 3,
        costUsd: 0.02,
        isError: false,
        sessionId: 'sess_stream_1',
      };
    });

    await execAdhoc(ctx, project, '为什么商品报错', '为什么商品报错', [], 0, { chat: 'oc_1', requester: 'ou_asker123' });

    // 全程仅创建 1 条消息（蓝色进度卡）
    expect(sent).toHaveLength(1);
    const initialCard = JSON.parse((sent[0].data as { content: string }).content);
    expect(initialCard.header.template).toBe('blue');
    expect(JSON.stringify(initialCard)).not.toContain('<at ');

    // 至少 1 次进度刷新 + 最终 1 次原位替换为正式结果卡
    expect(patched.length).toBeGreaterThanOrEqual(2);
    const finalPatch = patched.at(-1)!;
    expect((finalPatch.path as { message_id: string }).message_id).toBe('om_1');
    const finalCardText = (finalPatch.data as { content: string }).content;
    expect(finalCardText).toContain('已确认根因结论');
    expect(finalCardText).toContain('<at id=ou_asker123></at>');
    expect(finalCardText).not.toContain('完整代码依据行号');

    // OutputRecord 正确绑定到原进度卡 message_id，点击「展开依据」照常生效
    const finalCard = JSON.parse(finalCardText);
    const expandAction = finalCard.elements
      .flatMap((e: { actions?: Array<{ value: CardAction }> }) => e.actions ?? [])
      .find((b: { value: CardAction }) => b.value.kind === 'output')!.value as CardAction;
    expect(readOutputRecord(expandAction.key)?.messageId).toBe('om_1');
    const expanded = port.handleCardAction(expandAction, undefined, 'ou_asker123', { chatId: 'oc_1', messageId: 'om_1' });
    expect(JSON.stringify(expanded)).toContain('完整代码依据行号');
  });

  it('异常失败场景：进度卡原位替换为橙色「执行未完成」卡并 @提问人，不留死进度卡', async () => {
    vi.stubEnv('PIPELINE_PROGRESS_DELAY_MS', '15');
    vi.stubEnv('PIPELINE_PROGRESS_THROTTLE_MS', '20');
    const { ctx, project, sent, patched } = setupFeishu();

    agent.runText.mockImplementationOnce(async () => {
      await sleep(40);
      throw new Error('CLI crashed');
    });

    const ok = await execAdhoc(ctx, project, '查报错', '查报错', [], 0, { chat: 'oc_1', requester: 'ou_asker123' });
    expect(ok).toBe(false);
    expect(sent).toHaveLength(1);
    expect(patched.length).toBeGreaterThanOrEqual(1);
    const finalCard = JSON.parse((patched.at(-1)!.data as { content: string }).content);
    expect(finalCard.header.template).toBe('orange');
    expect(finalCard.header.title.content).toContain('执行未完成');
    expect(JSON.stringify(finalCard)).toContain('<at id=ou_asker123></at>');
  });

  it('最终原位 patch 失败时，自动降级新发正式结果卡不丢结论', async () => {
    vi.stubEnv('PIPELINE_PROGRESS_DELAY_MS', '15');
    vi.stubEnv('PIPELINE_PROGRESS_THROTTLE_MS', '20');
    const { ctx, project, sent } = setupFeishu({ patchFailsOnFinal: true });

    agent.runText.mockImplementationOnce(async () => {
      await sleep(40);
      return {
        text: JSON.stringify({
          summary: '已确认根因结论',
          detail: '完整依据',
          risks: [],
          actions: [],
          evidence: [],
        }),
        turns: 2,
        costUsd: 0.01,
        isError: false,
        sessionId: 'sess_fallback',
      };
    });

    await execAdhoc(ctx, project, '查报错', '查报错', [], 0, { chat: 'oc_1' });
    expect(sent).toHaveLength(2);
    expect((sent[1].data as { content: string }).content).toContain('已确认根因结论');
  });
});

describe('PlaygroundRuntime 流式进度卡片原位演进', () => {
  it('startProgress → updateProgress → sendOutput(replaceMessageId) 原位切换为正式结果卡且保留同一 message id', async () => {
    const rt = new PlaygroundRuntime(path.join(tmpDir, '.env'));
    const mid = await rt.port.startProgress!({
      project: 'demo-shop',
      question: '排查刊登拦截',
      heading: '⏳ 正在分析 · demo-shop',
      elapsedSec: 1,
      currentStep: 1,
      steps: [{ phase: 'preparing', label: '⚡ 正在接入工作区', count: 1, done: false }],
    });
    expect(mid).toBeTruthy();

    let st = rt.getState();
    expect(st.messages.find((m) => m.id === mid)?.kind).toBe('progress');

    await rt.port.updateProgress!(mid!, {
      project: 'demo-shop',
      question: '排查刊登拦截',
      heading: '⏳ 正在分析 · demo-shop',
      elapsedSec: 4,
      currentStep: 2,
      steps: [
        { phase: 'preparing', label: '⚡ 正在接入工作区', count: 1, done: true },
        { phase: 'reading', label: '📄 正在核对代码与配置（listingValidator.ts）', count: 1, done: false },
      ],
    });
    st = rt.getState();
    expect(st.messages.find((m) => m.id === mid)?.text).toContain('listingValidator.ts');

    const replaced = await rt.port.sendOutput!(
      {
        project: 'demo-shop',
        stage: 'answer',
        title: '刊登拦截原因已定位',
        summary: '**缺少内部颜色属性**',
        detail: '详见 listingValidator.ts',
        risks: [],
        actions: ['补填颜色属性'],
        evidence: ['listingValidator.ts:32'],
      },
      undefined,
      undefined,
      { replaceMessageId: mid },
    );
    expect(replaced).toBe(mid);
    st = rt.getState();
    expect(st.messages).toHaveLength(1);
    expect(st.messages[0].id).toBe(mid);
    expect(st.messages[0].kind).toBe('output');
    expect(st.messages[0].outputView?.title).toBe('刊登拦截原因已定位');
  });
});
