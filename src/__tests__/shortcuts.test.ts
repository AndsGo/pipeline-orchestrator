import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const agent = vi.hoisted(() => ({ runText: vi.fn() }));
vi.mock('../engine/index.js', () => ({ engineFor: vi.fn(() => agent) }));

import {
  dueScheduleSlot,
  executeShortcut,
  findMatchingShortcut,
  findProjectShortcut,
  isShortcutEnabled,
  loadProjectShortcuts,
  parseShortcutOutput,
  parseShortcutsManifest,
  readShortcutState,
  resolveEffectiveSchedule,
  shortcutManifestPath,
  type ShortcutSpec,
} from '../shortcuts.js';
import { FeishuPort } from '../feishu/port.js';
import { Semaphore } from '../semaphore.js';
import type { DaemonContext } from '../daemon/context.js';
import { getThread } from '../threads.js';

let dir: string;
let repo: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shortcuts-'));
  repo = path.join(dir, 'project-repo');
  fs.mkdirSync(path.join(repo, 'docs', 'pipeline'), { recursive: true });
  vi.stubEnv('PIPELINE_DATA_DIR', path.join(dir, 'data'));
  vi.stubEnv('PREVIEW_BASE_URL', '');
  vi.stubEnv('PIPELINE_SHORTCUTS', '');
  vi.stubEnv('PIPELINE_SHORTCUTS_SCHEDULE', '');
  agent.runText.mockReset();
});
afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(dir, { recursive: true, force: true });
});

const sampleSpec: ShortcutSpec = {
  id: 'inventory-sync',
  title: '库存快照同步',
  match: ['(?:全部仓库|全仓)[\\s\\S]{0,30}剩余库存', '同步[\\s\\S]{0,20}库存汇总'],
  exclude: ['^(?![\\s\\S]*(?:全部仓库|全仓))[\\s\\S]*\\bWH\\d{3}\\b', '改代码|规则是什么'],
  command: ['node', 'docs/pipeline/shortcuts/inv.mjs'],
  sheetSeedPattern: '剩余库存',
  schedule: '09:30,14:30,17:00',
  timeoutSec: 30,
};

function writeManifest(specs: ShortcutSpec[]) {
  const file = shortcutManifestPath(repo);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ shortcuts: specs }, null, 2), 'utf-8');
  // 确保连续写入时 mtime 变化被感知
  const bump = Date.now() / 1000 + Math.random() * 10;
  fs.utimesSync(file, bump, bump);
}

function setupCtx() {
  const sent: Array<{ data: { content: string } }> = [];
  const client = {
    im: {
      message: {
        create: async (req: { data: { content: string } }) => {
          sent.push(req);
          return { data: { message_id: `om_sc_${sent.length}` } };
        },
        patch: async () => ({}),
      },
    },
  };
  const port = new FeishuPort(client as never, null, { appId: 'a', appSecret: 'b', chatId: 'oc_biz' });
  (port as unknown as { sheets?: undefined }).sheets = undefined;
  const project = { alias: 'demo-biz', repo, prefix: 'DB', chatId: 'oc_biz' };
  const ctx = {
    port,
    projects: [project],
    cfg: { defaultProject: 'demo-biz', maxConcurrency: 1 },
    sem: new Semaphore(1),
    log: () => {},
    adhoc: [],
    active: new Map(),
    MAIN_CHAT: 'oc_biz',
  } as unknown as DaemonContext;
  return { port, project, ctx, sent };
}

describe('shortcuts：通用项目快捷任务协议（底座归编排器、脚本归项目仓库）', () => {
  it('清单解析与热读取：校验 schema、支持 mtime 热更新及 PIPELINE_SHORTCUTS 全局/单项热停用', () => {
    expect(() => parseShortcutsManifest('{}')).toThrow('shortcuts 数组');
    expect(() => parseShortcutsManifest('{"shortcuts":[{"id":"bad id"}]}')).toThrow('id 不合法');

    writeManifest([sampleSpec]);
    const project = { alias: 'demo-biz', repo, prefix: 'DB' };
    expect(loadProjectShortcuts(repo)).toHaveLength(1);
    expect(findProjectShortcut(project, '帮我同步一下今天库存汇总')?.id).toBe('inventory-sync');
    expect(findProjectShortcut(project, '查一下 WH001 剩余库存是多少')).toBeNull();
    expect(findProjectShortcut(project, '同步全部仓库剩余库存（重点看 WH001）')?.id).toBe('inventory-sync');
    expect(findProjectShortcut(project, '/req 把库存汇总做成页面')).toBeNull();

    // 单项热停用与全局热停用
    expect(isShortcutEnabled('demo-biz', sampleSpec, { PIPELINE_SHORTCUTS: 'off:demo-biz/inventory-sync' })).toBe(false);
    expect(isShortcutEnabled('other-proj', sampleSpec, { PIPELINE_SHORTCUTS: 'off:demo-biz/inventory-sync' })).toBe(true);
    expect(isShortcutEnabled('demo-biz', sampleSpec, { PIPELINE_SHORTCUTS: 'off' })).toBe(false);

    // 修改清单后无需重启自动热加载
    writeManifest([{ ...sampleSpec, id: 'order-check', match: '订单巡检' }]);
    expect(findMatchingShortcut([project], '跑一下订单巡检', 'demo-biz')?.spec.id).toBe('order-check');
  });

  it('定时调度与热覆盖：支持 UTC+8 工作日窗口、同档位去重以及 PIPELINE_SHORTCUTS_SCHEDULE 覆盖', () => {
    expect(resolveEffectiveSchedule('demo-biz', sampleSpec, {})).toBe('09:30,14:30,17:00');
    expect(resolveEffectiveSchedule('demo-biz', sampleSpec, { PIPELINE_SHORTCUTS_SCHEDULE: 'off' })).toBe('off');
    expect(
      resolveEffectiveSchedule('demo-biz', sampleSpec, {
        PIPELINE_SHORTCUTS_SCHEDULE: 'demo-biz/inventory-sync=10:00,16:00;other/x=off',
      }),
    ).toBe('10:00,16:00');

    // 周六不触发；周一窗口内触发一次
    expect(dueScheduleSlot(Date.parse('2026-12-19T01:35:00Z'), '09:30')).toBeNull();
    const due = dueScheduleSlot(Date.parse('2026-12-21T01:35:00Z'), '09:30');
    expect(due).toEqual({ slotKey: '2026-12-21T09:30', label: '09:30' });
    expect(dueScheduleSlot(Date.parse('2026-12-21T01:40:00Z'), '09:30', '2026-12-21T09:30')).toBeNull();
  });

  it('模式 A（direct）：零模型调用直出单张带在线表按钮卡片，并回写话题上下文与定时状态', async () => {
    const { ctx, project, sent } = setupCtx();
    const prevSheet = { token: 'sht_a', url: 'https://feishu.example/sheets/sht_a', sheetId: '0', title: '库存表' };

    const ok = await executeShortcut(ctx, project, sampleSpec, {
      commandText: '同步今天库存汇总',
      chat: { chatId: 'oc_biz', rootId: 'om_th_a' },
      prev: { at: new Date().toISOString(), project: project.alias, command: '上次', output: 'ok', chain: 0, sheet: prevSheet },
      scheduledSlot: '2026-12-21T09:30',
      runner: async (_proj, _spec, envVars) => {
        fs.writeFileSync(path.join(envVars.PIPELINE_SHEET_DIR, '20261221_0930.csv'), '仓,库存\nA,100\n', 'utf-8');
        return parseShortcutOutput(
          JSON.stringify({
            mode: 'direct',
            summary: '全仓剩余库存合计 100，无缺货仓。',
            detail: 'A 仓剩余 100。',
            risks: ['B 仓接口限流滞后一轮'],
            actions: ['关注下午补货入库'],
            evidence: ['只读库采样 1 行'],
            handoff: 'tab=20261221_0930',
          }),
        );
      },
      sheetWriter: async () => ({
        sheet: prevSheet,
        note: `📊 在线表已更新（新增页：20261221_0930）：${prevSheet.url}`,
        cleanup: { remove: [], toOutbox: [] },
      }),
    });

    expect(ok).toBe(true);
    expect(agent.runText).not.toHaveBeenCalled();
    expect(ctx.adhoc[0].costUsd).toBe(0);
    expect(sent).toHaveLength(1);
    expect(sent[0].data.content).toContain('全仓剩余库存合计 100');
    expect(sent[0].data.content).not.toContain('<at');
    expect(sent[0].data.content).toContain('📊 打开在线表格');
    expect(sent[0].data.content).toContain('在线表已更新（新增页：20261221_0930）');
    expect(getThread('om_th_a')?.run?.output).toContain('tab=20261221_0930');
    expect(readShortcutState(project.alias, sampleSpec)).toMatchObject({
      chatId: 'oc_biz',
      rootId: 'om_th_a',
      lastScheduledSlot: '2026-12-21T09:30',
      sheet: prevSheet,
    });
  });

  it('模式 B（interpret）：脚本 1 秒取证后交由单轮无工具轻量模型直接生成业务诊断卡片', async () => {
    const { ctx, project, sent } = setupCtx();
    const diagSpec: ShortcutSpec = {
      id: 'sku-diagnose',
      title: '刊登异常诊断',
      match: '排查刊登\\s+ALJ\\d+',
      command: ['node', 'diag.mjs'],
      useSheet: false,
    };
    agent.runText.mockResolvedValueOnce({
      text: JSON.stringify({
        summary: '原因：欧标图未打速卖通平台标签，被取图规则过滤。',
        detail: '图片库存在 2 张欧标图，但 tags 字段为空。',
        risks: [],
        actions: ['在商品图片页勾选速卖通标签后重提刊登'],
        evidence: ['商品 ALJ010476 图片快照'],
      }),
      turns: 1,
      costUsd: 0.03,
      isError: false,
      sessionId: 'diag-1',
    });

    const ok = await executeShortcut(ctx, project, diagSpec, {
      commandText: '排查刊登 ALJ010476',
      chat: 'oc_biz',
      runner: async () =>
        parseShortcutOutput(
          JSON.stringify({
            mode: 'interpret',
            facts: 'SKU=ALJ010476, eu_images=2, platform_tags=[], last_error=missing_eu_compliance_image',
            instruction: '按原因与处理方式简洁说明',
          }),
        ),
    });

    expect(ok).toBe(true);
    expect(agent.runText).toHaveBeenCalledTimes(1);
    expect(agent.runText.mock.calls[0][0].tools).toBe('');
    expect(agent.runText.mock.calls[0][0].maxTurns).toBe(2);
    expect(agent.runText.mock.calls[0][0].prompt).toContain('missing_eu_compliance_image');
    expect(ctx.adhoc[0].costUsd).toBe(0.03);
    expect(sent).toHaveLength(1);
    expect(sent[0].data.content).toContain('欧标图未打速卖通平台标签');
  });

  it('手动触发快捷任务在卡片展示层 @提问人，定时触发永不 @，报错亦 @提问人', async () => {
    const { ctx, project, sent } = setupCtx();

    // 1) 手动触发：带 requester open_id → 卡片含 <at id=ou_xxx></at>
    const okManual = await executeShortcut(ctx, project, sampleSpec, {
      commandText: '同步今天库存汇总',
      chat: 'oc_biz',
      requester: 'ou_manual_user88',
      runner: async () =>
        parseShortcutOutput(
          JSON.stringify({
            mode: 'direct',
            summary: '全仓剩余库存正常。',
            detail: '明细正常。',
          }),
        ),
    });
    expect(okManual).toBe(true);
    expect(sent).toHaveLength(1);
    expect(sent[0].data.content).toContain('<at id=ou_manual_user88></at> 全仓剩余库存正常。');

    // 2) 定时触发：即便带 scheduledSlot 也绝不 @ 任何人
    sent.length = 0;
    const okCron = await executeShortcut(ctx, project, sampleSpec, {
      commandText: '[定时播报 09:30] 每日库存汇总',
      chat: 'oc_biz',
      scheduledSlot: '2026-12-24T09:30',
      requester: 'ou_manual_user88',
      runner: async () =>
        parseShortcutOutput(
          JSON.stringify({
            mode: 'direct',
            summary: '定时全仓剩余库存正常。',
            detail: '明细正常。',
          }),
        ),
    });
    expect(okCron).toBe(true);
    expect(sent).toHaveLength(1);
    expect(sent[0].data.content).not.toContain('<at');
    expect(sent[0].data.content).not.toContain('ou_manual_user88');

    // 3) 手动触发脚本异常 → 报错消息 @提问人
    sent.length = 0;
    const okFail = await executeShortcut(ctx, project, sampleSpec, {
      commandText: '同步今天库存汇总',
      chat: 'oc_biz',
      requester: 'ou_manual_user88',
      runner: async () => {
        throw new Error('只读库连接超时');
      },
    });
    expect(okFail).toBe(false);
    expect(sent).toHaveLength(1);
    expect(sent[0].data.content).toContain('<at user_id=\\"ou_manual_user88\\"></at> 库存快照同步执行失败：只读库连接超时');
  });
});
