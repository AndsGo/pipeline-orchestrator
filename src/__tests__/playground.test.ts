import fs from 'node:fs';
import type http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { PlaygroundRuntime, PLAYGROUND_DEMO_ALIAS, PLAYGROUND_USER_ID } from '../console/playground.js';
import { createConsoleRoute } from '../console/routes.js';
import { readOutputRecord } from '../output/records.js';
import { createWebServer } from '../web/server.js';

let tmpRoot: string;
let envFile: string;
const prevDataDir = process.env.PIPELINE_DATA_DIR;
const prevFeishuAppId = process.env.FEISHU_APP_ID;
const prevFeishuSecret = process.env.FEISHU_APP_SECRET;
const prevFeishuChat = process.env.FEISHU_CHAT_ID;

beforeEach(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'playground-test-'));
  process.env.PIPELINE_DATA_DIR = path.join(tmpRoot, 'data');
  fs.mkdirSync(process.env.PIPELINE_DATA_DIR, { recursive: true });
  delete process.env.FEISHU_APP_ID;
  delete process.env.FEISHU_APP_SECRET;
  delete process.env.FEISHU_CHAT_ID;
  envFile = path.join(tmpRoot, '.env');
});

afterEach(() => {
  if (prevDataDir === undefined) delete process.env.PIPELINE_DATA_DIR;
  else process.env.PIPELINE_DATA_DIR = prevDataDir;
  if (prevFeishuAppId === undefined) delete process.env.FEISHU_APP_ID;
  else process.env.FEISHU_APP_ID = prevFeishuAppId;
  if (prevFeishuSecret === undefined) delete process.env.FEISHU_APP_SECRET;
  else process.env.FEISHU_APP_SECRET = prevFeishuSecret;
  if (prevFeishuChat === undefined) delete process.env.FEISHU_CHAT_ID;
  else process.env.FEISHU_CHAT_ID = prevFeishuChat;
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

describe('PlaygroundRuntime（免飞书本地试聊沙箱）', () => {
  it('零飞书配置且无 .env 时自动预置内置 demo-shop 样板仓并暴露预设快捷词', () => {
    const rt = new PlaygroundRuntime(envFile);
    const st = rt.getState();

    expect(st.feishuConfigured).toBe(false);
    expect(st.selectedProject).toBe(PLAYGROUND_DEMO_ALIAS);
    expect(st.projects.some((p) => p.alias === PLAYGROUND_DEMO_ALIAS && p.isDemo)).toBe(true);
    expect(fs.existsSync(path.join(process.env.PIPELINE_DATA_DIR!, 'demo-shop', 'docs', 'pipeline', 'shortcuts.json'))).toBe(true);
    expect(st.presets.some((p) => p.text === '同步店铺额度')).toBe(true);
  });

  it('0ms 快捷任务（同步店铺额度）：免模型直出橙色警示卡、@本地体验者标签与内联 CSV 表格预览，并支持原位展开依据', async () => {
    const rt = new PlaygroundRuntime(envFile);
    const st = await rt.send({ text: '同步店铺额度', wait: true });

    expect(st.busy).toBe(false);
    const outMsg = st.messages.find((m) => m.kind === 'output');
    expect(outMsg).toBeDefined();
    expect(outMsg!.outputView?.title).toContain('示例店铺发品额度快照');
    expect(outMsg!.outputView?.color).toBe('orange');
    expect(outMsg!.outputView?.requesterTag).toBe('@本地体验者');
    expect(outMsg!.outputView?.level).toBe('concise');
    expect(outMsg!.outputView?.markdown).not.toContain('**依据**');

    // 内联捕获导出的 CSV 表格
    expect(outMsg!.csvTables).toHaveLength(1);
    expect(outMsg!.csvTables![0].name).toBe('示例店铺额度快照.csv');
    expect(outMsg!.csvTables![0].rows[0]).toContain('店铺编码');
    expect(outMsg!.csvTables![0].rows.some((r) => r[0] === 'AE-103' && r.includes('已耗尽'))).toBe(true);

    // 点击「展开依据」原位切换至专业详版，不重跑脚本或模型
    const expanded = await rt.act({
      kind: 'output',
      key: outMsg!.outputId!,
      level: 'professional',
    });
    const updatedMsg = expanded.messages.find((m) => m.id === outMsg!.id)!;
    expect(updatedMsg.outputView?.level).toBe('professional');
    expect(updatedMsg.outputView?.markdown).toContain('**依据**');
    expect(updatedMsg.outputView?.buttons.some((b) => b.label === '简洁显示')).toBe(true);
  });

  it('多方案结果卡一键升级：弹出方案单选卡、支持取消与一键转系统故障专属话题', async () => {
    const rt = new PlaygroundRuntime(envFile);
    rt.getState(); // 确保 demo-shop 初始化
    const demoRepo = rt.ctx.projects[0].repo;

    const mid = await rt.port.sendOutput!({
      repo: demoRepo,
      project: PLAYGROUND_DEMO_ALIAS,
      stage: 'answer',
      title: '商品缺内部颜色属性被拦截 · demo-shop',
      summary: '**颜色取不到，是因为子 SKU 未填内部销售属性。**',
      detail: '详见 src/listingValidator.ts 第 32 行校验逻辑。',
      risks: ['直径属性同样为空'],
      actions: ['打开产品池补填颜色与直径'],
      evidence: ['src/listingValidator.ts:32'],
      requesterId: PLAYGROUND_USER_ID,
      escalatable: true,
      reqOptions: [
        { label: '方案A：入池自动拆分规格括号内颜色（推荐）', summary: '中台入池时自动解析规格文本拆分内部颜色属性' },
        { label: '方案B：刊登页缺色时高亮引导补填', summary: '刊登页检测到源规格含颜色时弹窗提示一键提取' },
      ],
    });
    expect(mid).toBeTruthy();

    const st1 = rt.getState();
    const card = st1.messages.find((m) => m.id === mid)!;
    expect(card.outputView?.buttons.map((b) => b.label)).toContain('📝 选择方案转需求（2）');
    expect(card.outputView?.buttons.map((b) => b.label)).toContain('🐞 报系统故障');

    // 点击多方案转需求 → 弹出单选拍板卡
    const st2 = await rt.act({ kind: 'escalate', key: card.outputId!, target: 'req' });
    const choiceCard = st2.messages.find((m) => m.kind === 'choice');
    expect(choiceCard).toBeDefined();
    expect(choiceCard!.options).toEqual([
      '方案A：入池自动拆分规格括号内颜色（推荐）',
      '方案B：刊登页缺色时高亮引导补填',
      '取消',
    ]);

    // 点选「取消」不锁定原诊断卡
    const st3 = await rt.act({ kind: 'choose', pendingKey: choiceCard!.pendingKey!, answer: '取消' });
    expect(st3.messages.find((m) => m.id === choiceCard!.id)?.resolvedAnswer).toBe('取消');
    expect(readOutputRecord(card.outputId!)?.escalatedTo).toBeUndefined();

    // 点击「🐞 报系统故障」→ 自动标记已转交并在沙箱开辟专属 BUG 话题
    const st4 = await rt.act({ kind: 'escalate', key: card.outputId!, target: 'bug' });
    const refreshedCard = st4.messages.find((m) => m.id === mid)!;
    expect(refreshedCard.outputView?.escalatedTo).toContain('系统故障');
    expect(st4.messages.some((m) => m.isThreadRoot && /BUG-\d{3,}/.test(m.text ?? ''))).toBe(true);
  });
});

describe('/api/playground/* 控制台 HTTP 路由契约', () => {
  let server: http.Server;
  let baseUrl: string;

  beforeEach(async () => {
    const route = createConsoleRoute('playground-secret-888', () => {}, { envFile, logsDir: path.join(tmpRoot, 'logs') });
    server = createWebServer({ routes: [route], summary: ['/ 控制台'] });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const port = (server.address() as AddressInfo).port;
    baseUrl = `http://127.0.0.1:${port}`;
  });

  afterEach(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('未登录拦截 401；登录后可完整调用 state -> send -> action -> reset', async () => {
    const unauth = await fetch(`${baseUrl}/api/playground/state`);
    expect(unauth.status).toBe(401);

    const login = await fetch(`${baseUrl}/api/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: 'playground-secret-888' }),
    });
    expect(login.status).toBe(200);
    const cookie = login.headers.get('set-cookie')?.split(';')[0] ?? '';
    expect(cookie).toContain('console_session=');

    const headers = { 'content-type': 'application/json', cookie };

    // 1. 发送纯寒暄「你好」秒回能力引导
    const rGuide = await fetch(`${baseUrl}/api/playground/send`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ text: '你好', wait: true }),
    });
    expect(rGuide.status).toBe(200);
    const stGuide = (await rGuide.json()) as { messages: Array<{ kind: string; text?: string }> };
    expect(stGuide.messages.some((m) => m.kind === 'notice' && m.text?.includes('业务诊断与数据小助手'))).toBe(true);

    // 2. 发送快捷任务「同步店铺额度」并调用 action 切换展示档位
    const rShortcut = await fetch(`${baseUrl}/api/playground/send`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ text: '同步店铺额度', wait: true }),
    });
    expect(rShortcut.status).toBe(200);
    const stShortcut = (await rShortcut.json()) as {
      messages: Array<{ kind: string; outputId?: string; outputView?: { level: string } }>;
    };
    const out = stShortcut.messages.find((m) => m.kind === 'output')!;
    expect(out.outputId).toBeTruthy();

    const rToggle = await fetch(`${baseUrl}/api/playground/action`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ kind: 'output', key: out.outputId, level: 'professional' }),
    });
    expect(rToggle.status).toBe(200);
    const stToggled = (await rToggle.json()) as {
      messages: Array<{ kind: string; outputId?: string; outputView?: { level: string } }>;
    };
    expect(stToggled.messages.find((m) => m.outputId === out.outputId)?.outputView?.level).toBe('professional');

    // 3. 清空会话
    const rReset = await fetch(`${baseUrl}/api/playground/reset`, {
      method: 'POST',
      headers,
      body: '{}',
    });
    expect(rReset.status).toBe(200);
    const stReset = (await rReset.json()) as { messages: unknown[] };
    expect(stReset.messages).toEqual([]);
  });
});
