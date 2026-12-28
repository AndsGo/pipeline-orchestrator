import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { asksToCreateReq, isReqPoolQuery, parseSlash } from '../commands.js';
import type { ChatRef, GateDecision } from '../ports.js';
import type { Project } from '../projects.js';
import {
  createReq,
  composeInterviewPrompt,
  intakeContextOf,
  MAX_INTERVIEW_ROUNDS,
  nextReqId,
  parseBrief,
  parseRequirementCard,
  renderRequirementCard,
  type RequirementCard,
  readReq,
  remainingSplits,
  renderPool,
  type Requirement,
  roundNudge,
  saveReq,
  wipOf,
  WIP_STALE_MS,
} from '../requirements.js';
import { Semaphore } from '../semaphore.js';
import { bindReqThread, getThread, routeInThread, type ThreadRec } from '../threads.js';
import type { DaemonContext, DaemonPort } from '../daemon/context.js';

// 流程测试要隔离掉会读真实工单/多维表格的依赖
vi.mock('../bitable/reqSync.js', () => ({ projectReq: vi.fn(async () => {}) }));
const agent = vi.hoisted(() => ({ runText: vi.fn() }));
vi.mock('../engine/index.js', () => ({ engineFor: vi.fn(() => agent) }));
vi.mock('../bitable/sync.js', async (orig) => ({ ...(await orig<typeof import('../bitable/sync.js')>()), fetchGlossaryBrief: vi.fn(async () => '') }));
const loads = vi.hoisted(() => ({ tickets: [] as string[], events: {} as Record<string, Array<{ ts: string; type: string; summary: string }>> }));
vi.mock('../events.js', async (orig) => ({
  ...(await orig<typeof import('../events.js')>()),
  listTickets: vi.fn(() => loads.tickets),
  readEvents: vi.fn((t: string) => loads.events[t] ?? []),
}));
vi.mock('../ticket.js', async (orig) => ({ ...(await orig<typeof import('../ticket.js')>()), readSnapshot: vi.fn(() => null) }));

const {
  afterReqTurn,
  beginReqTurn,
  failReqTurn,
  recoverReqs,
  confirmLoop,
  isClosure,
  onTicketClosed,
  pumpQueue,
  remindStale,
  scheduleLoop,
  SCHEDULE_TICKET,
  startReq,
  syncReqsFromBitable,
  handleReqFeedbackCard,
} = await import('../daemon/reqFlow.js');
const { DROPPED } = await import('../feishu/port.js');
const { execAdhoc, runFollowup } = await import('../daemon/adhoc.js');

const BRIEF = `好的，整理如下。

# 需求说明
标题：数据域快速查出未设权限的表
## 要解决的问题
逐张核对权限规则太慢，漏配会把核心数据开放出去
## 谁用、现在怎么做
数据管理员，按月检查
## 怎么算做好了（业务验收描述）
打开数据域就能看到哪些表没被权限规则覆盖
## 范围
含：详情页、编辑弹窗
不含：自动补权限
## 期望时间
无硬截止
## 口径已确认
- Q：草稿态规则算不算覆盖 → 答：不算（提出人选 B）
## 能力定位
扩展「数据域管理」
## 调研结论
事实：ds_permission 按 table_id 关联（backend/x.go:12）
## 假设（提出人未确认）
无
## 疑似重复
可能与 REQ-002 重叠
## 建议拆分
1. 详情页 / 弹窗提示未覆盖表
2. 数据域列表页标记有未覆盖表的域
`;

describe('parseBrief', () => {
  it('兼容真实历史输出的编号标题与粗体标题', () => {
    const p = parseBrief(BRIEF.replace('# 需求说明', '# 需求说明（REQ-001）').replace('标题：数据域快速查出未设权限的表', '**标题：数据域快速查出未设权限的表**'))!;
    expect(p.title).toBe('数据域快速查出未设权限的表');
    expect(p.splits).toHaveLength(2);
  });
  it('没有《需求说明》标题 → null（这一轮还在问问题）', () => {
    expect(parseBrief('Q1 你们多久检查一次？\n1. 每周 2. 每月（推荐）')).toBeNull();
  });

  it('解析标题、拆分、疑似重复、口径', () => {
    const p = parseBrief(BRIEF)!;
    expect(p.brief.startsWith('# 需求说明')).toBe(true);
    expect(p.title).toBe('数据域快速查出未设权限的表');
    expect(p.splits).toEqual(['详情页 / 弹窗提示未覆盖表', '数据域列表页标记有未覆盖表的域']);
    expect(p.dups).toEqual(['REQ-002']);
    expect(p.confirmed).toContain('草稿态规则');
  });

  it('「不拆」「无」不算拆分项；圆圈编号和短横线都认', () => {
    expect(parseBrief('# 需求说明\n标题：x\n## 建议拆分\n1. 不拆，一张单即可')!.splits).toEqual([]);
    expect(parseBrief('# 需求说明\n标题：x\n## 建议拆分\n① 甲\n- 乙')!.splits).toEqual(['甲', '乙']);
  });
});

const CARD: RequirementCard = { title: '策略停用时清理历史任务', problem: '历史任务仍在队列', expected: '取消未下发任务，已下发任务继续跟踪', acceptance: '未下发任务不再执行', questions: ['是否包含旧版本？'], facts: ['用户要求清理历史队列'], assumptions: ['建议只取消未下发任务'], splits: [], ready: false };
const cardOutput = (c: RequirementCard = CARD) => '```requirement-card\n' + JSON.stringify(c) + '\n```';

describe('产品卡片协议', () => {
  it('解析待补充卡片并渲染业务摘要，不泄漏协议 JSON', () => {
    expect(parseRequirementCard(cardOutput())).toEqual(CARD);
    expect(renderRequirementCard(CARD)).toContain('取消未下发任务');
    expect(renderRequirementCard(CARD)).not.toContain('"ready"');
  });
  it('缺字段、原始标题和未解决问题不能作为可确认卡片', () => {
    expect(parseRequirementCard(cardOutput({ ...CARD, ready: true }))).toBeNull();
    expect(parseRequirementCard(cardOutput({ ...CARD, title: '将这个需求写入列表' }))).toBeNull();
    expect(parseRequirementCard('```requirement-card\n{"ready":true}\n```')).toBeNull();
  });
});

describe('纯函数', () => {
  it('编号取最大值 +1', () => {
    expect(nextReqId([])).toBe('REQ-001');
    expect(nextReqId(['REQ-002', 'REQ-010'])).toBe('REQ-011');
  });

  it('intake 上下文把「口径已确认」改写成 ## 澄清问答（clarify 视为定论）；口径是「无」就不写', () => {
    const r = { id: 'REQ-003', brief: BRIEF, raw: 'x' } as Requirement;
    const ctx = intakeContextOf(r, '详情页 / 弹窗提示未覆盖表');
    expect(ctx).toContain('本工单负责其中一项：「详情页 / 弹窗提示未覆盖表」');
    expect(ctx).toContain('## 澄清问答（需求梳理阶段，提出人已确认）');
    expect(ctx).toContain('逐条核实');
    const none = intakeContextOf({ id: 'REQ-4', brief: '# 需求说明\n标题：x\n## 口径已确认\n无\n', raw: 'x' } as Requirement);
    expect(none).not.toContain('澄清问答');
  });

  it('在制：闭环、挂起、别的项目、7 天没动静的都不占名额', () => {
    const now = Date.now();
    const l = (ticket: string, o: Partial<{ project: string; closed: boolean; halted: boolean; age: number }> = {}) => ({
      ticket,
      project: o.project ?? 'lake',
      closed: !!o.closed,
      halted: !!o.halted,
      lastEventAt: now - (o.age ?? 0),
    });
    expect(wipOf('lake', [l('A'), l('B', { closed: true }), l('C', { halted: true }), l('D', { project: 'odoo' }), l('E', { age: WIP_STALE_MS + 1 })], now)).toEqual(['A']);
  });

  it('还没建的拆分项', () => {
    expect(remainingSplits({ splits: ['a', 'b'], tickets: ['LS-1'] } as Requirement)).toEqual(['b']);
    expect(remainingSplits({ splits: [], tickets: [] } as unknown as Requirement)).toEqual([undefined]);
    expect(remainingSplits({ tickets: ['LS-1'] } as Requirement)).toEqual([]);
  });

  it(`第 ${MAX_INTERVIEW_ROUNDS} 轮起追加「必须出说明」`, () => {
    expect(roundNudge({ id: 'REQ-1', rounds: MAX_INTERVIEW_ROUNDS - 2 } as Requirement)).toBe('');
    expect(roundNudge({ id: 'REQ-1', rounds: MAX_INTERVIEW_ROUNDS - 1 } as Requirement)).toContain('ready=false');
  });

  it('只有真正的闭环事件算闭环（compound 的「交付文档已生成」也是 type=done）', () => {
    expect(isClosure({ type: 'done', summary: '闭环：12 次会话，$3.10' })).toBe(true);
    expect(isClosure({ type: 'done', summary: '快车道闭环' })).toBe(true);
    expect(isClosure({ type: 'done', summary: '交付文档已生成（30 块）' })).toBe(false);
  });

  it('/pool 空池给用法', () => {
    expect(renderPool([])).toContain('/req');
  });
});

describe('指令', () => {
  it('/req 与 /pool', () => {
    expect(parseSlash('/req 想一眼看出哪些表没设权限')).toEqual({ kind: 'req', text: '想一眼看出哪些表没设权限' });
    expect(parseSlash('/req')).toEqual({ kind: 'unknown', text: '/req' });
    expect(parseSlash('/pool')).toEqual({ kind: 'pool' });
  });

  it('明确要进需求池的说法 vs 盘点查询需求池（含冒号黏连斜杠命令）', () => {
    expect(parseSlash('/req：速卖通刊登页图位处增加「上传到图库」入口')).toEqual({
      kind: 'req',
      text: '速卖通刊登页图位处增加「上传到图库」入口',
    });
    expect(parseSlash('/bug: 登录后报500')).toEqual({ kind: 'bug', text: '登录后报500' });
    for (const t of ['把这个整理成需求', '提个需求', '放进需求池', '记成一条需求', '转入需求池', '增加一个需求', '新增一条需求']) {
      expect(asksToCreateReq(t)).toBe(true);
      expect(isReqPoolQuery(t)).toBe(false);
    }
    for (const t of ['这个需求我觉得不对', '需求原文在哪', '分析下 多维表格看板 需求池中有那些需求', '获取下我们还未完成的需求', '获取下工单中的需求还有那些需求没有实现', '需求池里有哪些需求']) {
      expect(asksToCreateReq(t)).toBe(false);
    }
    for (const t of ['分析下 多维表格看板 需求池中有那些需求', '获取下我们还未完成的需求', '获取下工单中的需求还有那些需求没有实现', '查看需求池', '需求池里有哪些需求']) {
      expect(isReqPoolQuery(t)).toBe(true);
    }
  });

  it('会话话题里猜出的 req 按续聊；明确说整理成需求才开需求；需求话题里什么都是续聊', () => {
    const runTh = { chatId: 'c', createdAt: '', lastAt: '', turns: 1, run: { sessionId: 's' } } as unknown as ThreadRec;
    expect(routeInThread({ kind: 'req', text: '服装类目不用指定模特' }, runTh, '服装类目不用指定模特', false).kind).toBe('followup');
    expect(routeInThread({ kind: 'req', text: '把这个整理成需求' }, runTh, '把这个整理成需求', false).kind).toBe('req');
    const reqTh = { chatId: 'c', createdAt: '', lastAt: '', turns: 0, req: 'REQ-001' } as ThreadRec;
    expect(routeInThread({ kind: 'req', text: '/req 再加一个' }, reqTh, '/req 再加一个', false).kind).toBe('followup');
    expect(routeInThread({ kind: 'run', text: '每月查一次' }, reqTh, '每月查一次', false).kind).toBe('followup');
  });
});

// ── 流程 ─────────────────────────────────────────────

const PROJECTS: Project[] = [{ alias: 'lake', repo: path.resolve(os.tmpdir(), 'x-lake'), prefix: 'LS', chatId: 'oc_lake', owner: 'ou_owner' }];

interface Fake {
  ctx: DaemonContext;
  notify: Array<[string, string, ChatRef | undefined]>;
  gates: Array<{ ticket: string; gate: string; summary: string; allowed?: string[] }>;
  chooses: Array<{ ticket: string; options: string[]; allowed?: string[] }>;
  started: Array<[string, string, string, string | undefined]>;
  adhoc: Array<{ prompt: string; chat?: ChatRef; resume?: string }>;
  followups: string[];
  deliveryCards: Array<{ card: Record<string, unknown>; to?: ChatRef }>;
  dropped: string[];
}

function fakeCtx(script: { gate?: GateDecision; choose?: string; chooseActor?: string; start?: (t: string) => string } = {}): Fake {
  const f: Omit<Fake, 'ctx'> = { notify: [], gates: [], chooses: [], started: [], adhoc: [], followups: [], deliveryCards: [], dropped: [] };
  const port = {
    notify: async (t: string, m: string, chat?: ChatRef) => void f.notify.push([t, m, chat]),
    chooseOption: async (ticket: string, _q: string, options: string[], _to?: ChatRef, opts?: { allowed?: string[]; onActor?: (actor: string | undefined) => void }) => {
      f.chooses.push({ ticket, options, allowed: opts?.allowed });
      if (script.chooseActor) opts?.onActor?.(script.chooseActor);
      return script.choose ?? options[0];
    },
    confirmGate: async (ticket: string, gate: string, summary: string, _c: string[], _d?: string, opts?: { allowed?: string[] }) => {
      f.gates.push({ ticket, gate, summary, allowed: opts?.allowed });
      return script.gate ?? { approved: true };
    },
    confirmCommand: async () => true,
    sendDashboard: async () => {},
    sendStatus: async () => {},
    sendResult: async () => undefined,
    sendReqDeliveryCard: async (card: Record<string, unknown>, to?: ChatRef) => {
      f.deliveryCards.push({ card, to });
      return 'om_delivery_card';
    },
    pendingLabels: () => [],
    openThread: async () => 'om_root',
    dropPending: (id: string) => {
      f.dropped.push(id);
      return 1;
    },
  } as unknown as DaemonPort;
  const ctx: DaemonContext = {
    projects: PROJECTS.map((p) => ({ ...p })),
    cfg: { defaultProject: 'lake', maxConcurrency: 2 },
    MAIN_CHAT: 'oc_main',
    port,
    log: () => {},
    active: new Map(),
    sem: new Semaphore(2),
    adhoc: [],
    startedAt: Date.now(),
    boardOn: false,
    envFile: '',
    startTicket: async (...a) => {
      f.started.push(a as [string, string, string, string | undefined]);
      return script.start ? script.start(a[0]) : `${a[0]} 已启动`;
    },
    execAdhoc: async (_p, _cmd, prompt, _r, _c, opts) => {
      f.adhoc.push({ prompt, chat: opts?.chat, resume: opts?.resumeSessionId });
      return true;
    },
    runFollowup: async (reply) => void f.followups.push(reply),
    draftRequirementFromChat: async () => null,
  };
  return { ctx, ...f } as Fake;
}

/** 等 void 出去的卡片循环跑完 */
const settle = () => new Promise((r) => setTimeout(r, 20));

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reqpool-'));
  process.env.PIPELINE_DATA_DIR = dir;
  loads.tickets = [];
  loads.events = {};
  agent.runText.mockReset();
});
afterEach(() => {
  delete process.env.PIPELINE_DATA_DIR;
  fs.rmSync(dir, { recursive: true, force: true });
});

function seed(over: Partial<Requirement> = {}): Requirement {
  const r = createReq({ project: 'lake', requester: 'ou_req', chatId: 'oc_lake', rootId: 'om_root', raw: '想一眼看出哪些表没设权限' });
  bindReqThread('om_root', r.id, 'oc_lake', 'lake');
  return saveReq({ ...r, title: '想一眼看出哪些表没设权限', ...over });
}

describe('需求流程', () => {
  it('真实执行入口：首轮失败后仍可从原话题恢复，不回退到群会话', async () => {
    const f = fakeCtx();
    const r = seed();
    const chat = { chatId: r.chatId, rootId: r.rootId };
    agent.runText.mockRejectedValueOnce(new Error('CLI unavailable'));
    await execAdhoc(f.ctx, PROJECTS[0], r.raw, r.raw, [], 0, { chat });
    expect(readReq(r.id)?.processing).toBe('整理失败');
    agent.runText.mockResolvedValueOnce({ text: cardOutput(), turns: 1, costUsd: 0, isError: false, sessionId: 'retry' });
    await runFollowup(f.ctx, '重试整理，保留已经下发的任务', chat);
    expect(readReq(r.id)).toMatchObject({ title: CARD.title, processing: '等待补充', revision: 1 });
    expect(readReq(r.id)?.supplements?.at(-1)?.text).toContain('保留已经下发');
    const retryPrompt = agent.runText.mock.calls[1][0].prompt as string;
    expect(retryPrompt).toContain(r.raw);
    expect(retryPrompt.split('## 要填满的槽位').length - 1).toBe(1);
    expect(getThread(r.rootId)?.run?.sessionId).toBe('retry');
  });
  it('需求话题的斜杠输入不会被包装成不存在的 skill；发送失败不丢卡片', async () => {
    const f = fakeCtx();
    const r = seed();
    agent.runText.mockResolvedValueOnce({ text: cardOutput(), turns: 1, costUsd: 0, isError: false, sessionId: 's' });
    f.ctx.port.sendResult = async () => { throw new Error('network'); };
    await execAdhoc(f.ctx, PROJECTS[0], '/dashborad', '/dashborad', [], 0, { chat: { chatId: r.chatId, rootId: r.rootId } });
    expect(agent.runText.mock.calls[0][0].prompt.trim().startsWith('/')).toBe(false);
    expect(readReq(r.id)).toMatchObject({ title: CARD.title, processing: '等待补充' });
  });
  it('消息发送尚未完成时不开放确认；开放后会话指针已落盘', async () => {
    const f = fakeCtx({ gate: { approved: false, dropped: true } });
    const r = seed();
    let finish!: () => void;
    const pending = new Promise<void>(resolve => { finish = resolve; });
    f.ctx.port.sendResult = async () => { await pending; return undefined; };
    agent.runText.mockResolvedValueOnce({ text: cardOutput({ ...CARD, questions: [], ready: true }), turns: 1, costUsd: 0, isError: false, sessionId: 'latest' });
    const running = execAdhoc(f.ctx, PROJECTS[0], r.raw, r.raw, [], 0, { chat: { chatId: r.chatId, rootId: r.rootId } });
    await settle();
    expect(f.gates).toHaveLength(0);
    expect(readReq(r.id)?.status).toBe('待确认');
    finish();
    await running;
    await settle();
    expect(f.gates).toHaveLength(1);
    expect(getThread(r.rootId)?.run?.sessionId).toBe('latest');
  });
  it('备注保存后续聊中断，恢复提示仍包含备注且不会重复追加', async () => {
    const f = fakeCtx({ gate: { approved: true, note: '执行中的任务不取消' } });
    seed({ status: '待确认', brief: BRIEF, revision: 1 });
    f.ctx.runFollowup = async () => { throw new Error('interrupted'); };
    await expect(confirmLoop(f.ctx, 'REQ-001')).rejects.toThrow('interrupted');
    const r = readReq('REQ-001')!;
    expect(r.supplements).toHaveLength(1);
    expect(composeInterviewPrompt(r, { openReqs: [] })).toContain('执行中的任务不取消');
    beginReqTurn(f.ctx, 'om_root', r.supplements![0].text);
    expect(readReq(r.id)?.supplements).toHaveLength(1);
  });
  it('同一需求的卡片续聊与文字续聊串行，后一轮读取最新会话', async () => {
    const f = fakeCtx();
    const r = seed();
    const chat = { chatId: r.chatId, rootId: r.rootId };
    let finish!: (value: unknown) => void;
    agent.runText.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    agent.runText.mockResolvedValueOnce({ text: cardOutput(), turns: 1, costUsd: 0, isError: false, sessionId: 'new-session', execution: { entry: 'run', profile: { cli: 'codex' } } });
    const first = runFollowup(f.ctx, '补充一', chat);
    await settle();
    const second = runFollowup(f.ctx, '补充二', chat);
    await settle();
    expect(agent.runText).toHaveBeenCalledTimes(1);
    finish({ text: cardOutput(), turns: 1, costUsd: 0, isError: false, sessionId: 'new-session', execution: { entry: 'run', profile: { cli: 'codex' } } });
    await Promise.all([first, second]);
    expect(agent.runText.mock.calls[1][0].resumeSessionId).toBe('new-session');
    expect(readReq(r.id)?.supplements?.map(s => s.text)).toEqual(['补充一', '补充二']);
    expect(readReq(r.id)?.revision).toBe(2);
  });
  it('新轮次拒绝普通 Markdown 放行，旧说明保持可读', async () => {
    const f = fakeCtx();
    seed({ brief: BRIEF });
    await afterReqTurn(f.ctx, 'om_root', BRIEF);
    expect(readReq('REQ-001')).toMatchObject({ brief: BRIEF, processing: '整理失败', status: '梳理中' });
    expect(f.gates).toHaveLength(0);
  });
  it('首次卡片即使未齐全也保存摘要，保留原话，不提前确认', async () => {
    const f = fakeCtx();
    const original = seed();
    await afterReqTurn(f.ctx, 'om_root', cardOutput());
    expect(readReq(original.id)).toMatchObject({ raw: original.raw, card: CARD, title: CARD.title, revision: 1, status: '梳理中', processing: '等待补充' });
    expect(readReq(original.id)?.brief).toContain(CARD.expected);
    expect(f.gates).toHaveLength(0);
  });
  it('补充时作废旧确认，失败保留卡片与新增原话，重试成功清除失败', async () => {
    const f = fakeCtx({ gate: { approved: false, dropped: true } });
    seed({ card: CARD, brief: renderRequirementCard(CARD), revision: 2, status: '待确认' });
    beginReqTurn(f.ctx, 'om_root', '也包括旧版本');
    failReqTurn(f.ctx, 'om_root');
    expect(readReq('REQ-001')).toMatchObject({ processing: '整理失败', status: '梳理中', card: CARD, supplements: [{ text: '也包括旧版本' }] });
    await afterReqTurn(f.ctx, 'om_root', cardOutput({ ...CARD, questions: [], ready: true }));
    await settle();
    expect(readReq('REQ-001')).toMatchObject({ revision: 3, status: '待确认', processing: '已整理' });
    expect(readReq('REQ-001')?.processingError).toBeUndefined();
  });
  it('重启把中断整理标成失败，不自动重跑模型', () => {
    const f = fakeCtx();
    seed({ processing: '整理中' });
    recoverReqs(f.ctx);
    expect(readReq('REQ-001')?.processing).toBe('整理失败');
    expect(f.adhoc).toHaveLength(0);
  });
  it('确认附备注先更新说明，不带着未整理的修改进入排期', async () => {
    const f = fakeCtx({ gate: { approved: true, note: '只处理当前版本' } });
    seed({ status: '待确认', brief: renderRequirementCard(CARD), revision: 1 });
    await confirmLoop(f.ctx, 'REQ-001');
    expect(readReq('REQ-001')?.status).toBe('梳理中');
    expect(f.chooses).toHaveLength(0);
    expect(f.followups[0]).toContain('只处理当前版本');
    expect(intakeContextOf(readReq('REQ-001')!)).toContain('只处理当前版本');
  });
  it('等待确认期间版本变化，旧卡通过不得推进新稿', async () => {
    const f = fakeCtx();
    seed({ status: '待确认', brief: BRIEF, revision: 1 });
    f.ctx.port.confirmGate = async () => {
      saveReq({ ...readReq('REQ-001')!, revision: 2 });
      return { approved: true };
    };
    await confirmLoop(f.ctx, 'REQ-001');
    expect(readReq('REQ-001')?.status).toBe('待确认');
    expect(f.chooses).toHaveLength(0);
  });
  it('主线 /req：开话题、绑定、首轮访谈带清单进话题', async () => {
    const f = fakeCtx();
    await startReq(f.ctx, '想一眼看出哪些表没设权限', 'ou_req', 'oc_lake');
    const r = readReq('REQ-001')!;
    expect(r).toMatchObject({ status: '梳理中', project: 'lake', requester: 'ou_req', rootId: 'om_root' });
    expect(getThread('om_root')?.req).toBe('REQ-001');
    expect(f.adhoc).toHaveLength(1);
    expect(f.adhoc[0].chat).toEqual({ chatId: 'oc_lake', rootId: 'om_root' });
    expect(f.adhoc[0].prompt).toContain('要填满的槽位');
  });

  it('工单话题里 /req → 拒绝，不建需求', async () => {
    const f = fakeCtx();
    fs.writeFileSync(path.join(dir, 'threads.json'), JSON.stringify({ om_t: { chatId: 'oc_lake', ticket: 'LS-001', createdAt: '', lastAt: '', turns: 0 } }));
    await startReq(f.ctx, 'x', 'ou_req', { chatId: 'oc_lake', rootId: 'om_t' });
    expect(readReq('REQ-001')).toBeNull();
    expect(f.notify[0][1]).toContain('工单 LS-001');
  });

  it('访谈轮出了说明 → 待确认，确认卡只认提出人和负责人；通过 → 待排期，排期卡只认负责人', async () => {
    const f = fakeCtx({ choose: '搁置' });
    seed();
    await afterReqTurn(f.ctx, 'om_root', cardOutput({ ...CARD, title: '数据域快速查出未设权限的表', questions: [], ready: true, splits: parseBrief(BRIEF)!.splits }));
    await settle();
    expect(f.gates[0]).toMatchObject({ ticket: 'REQ-001', gate: '需求确认', allowed: ['ou_req', 'ou_owner'] });
    expect(f.chooses[0]).toMatchObject({ ticket: 'REQ-001', allowed: ['ou_owner'] });
    // REQ-002 不存在 → 不给「并入」选项；主按钮「排期」+ 次按钮「自动建单开发」
    expect(f.chooses[0].options).toEqual(['排期', '自动建单开发', '搁置', '不做']);
    expect(readReq('REQ-001')).toMatchObject({ status: '搁置', title: '数据域快速查出未设权限的表', rounds: 1 });
  });

  it('没出说明的一轮只记轮次', async () => {
    const f = fakeCtx();
    seed();
    await afterReqTurn(f.ctx, 'om_root', 'Q1 多久查一次？');
    expect(readReq('REQ-001')).toMatchObject({ status: '梳理中', rounds: 1 });
    expect(f.gates).toHaveLength(0);
  });

  it('模型不能通过旧无需开发标记擅自关闭需求', async () => {
    const f = fakeCtx();
    seed();
    await afterReqTurn(f.ctx, 'om_root', '【无需开发】导出如下……');
    expect(readReq('REQ-001')).toMatchObject({ status: '梳理中', processing: '整理失败' });
  });

  it('提出人驳回 → 回到梳理中，意见作为下一轮续聊', async () => {
    const f = fakeCtx({ gate: { approved: false, note: '拆分不对，列表页不做' } });
    seed({ status: '待确认', brief: BRIEF });
    await confirmLoop(f.ctx, 'REQ-001');
    expect(readReq('REQ-001')?.status).toBe('梳理中');
    expect(f.followups[0]).toContain('拆分不对，列表页不做');
  });

  it('卡被作废（新版说明）→ 什么都不动', async () => {
    const f = fakeCtx({ gate: { approved: false, dropped: true } });
    seed({ status: '待确认', brief: BRIEF });
    await confirmLoop(f.ctx, 'REQ-001');
    expect(readReq('REQ-001')?.status).toBe('待确认');
    expect(f.followups).toHaveLength(0);
  });

  it('默认「排期」走外部开发主路径：状态进「开发中」，不建内部 AI 工单，并在原话题通知', async () => {
    const f = fakeCtx({ choose: '排期', chooseActor: 'ou_owner' });
    seed({ status: '待排期', brief: BRIEF, splits: parseBrief(BRIEF)!.splits });
    await scheduleLoop(f.ctx, 'REQ-001');
    expect(f.started).toHaveLength(0);
    expect(readReq('REQ-001')).toMatchObject({ status: '开发中', tickets: [], assignee: 'ou_owner' });
    expect(f.notify.at(-1)?.[1]).toContain('开发中');
  });

  it('次选「自动建单开发」 → 按拆分建两张单，编号不撞，intake 带澄清问答；全部建完 → 已转工单', async () => {
    const f = fakeCtx({ choose: SCHEDULE_TICKET });
    loads.tickets = ['LS-018'];
    loads.events = { 'LS-018': [{ ts: new Date().toISOString(), type: 'done', summary: '闭环：…' }] };
    seed({ status: '待排期', brief: BRIEF, splits: parseBrief(BRIEF)!.splits });
    await scheduleLoop(f.ctx, 'REQ-001');
    expect(f.started.map((s) => s[0])).toEqual(['LS-019', 'LS-020']);
    expect(f.started[0][2]).toBe('来自需求 REQ-001：详情页 / 弹窗提示未覆盖表（需求：想一眼看出哪些表没设权限）');
    expect(f.started[0][3]).toContain('## 澄清问答');
    expect(readReq('REQ-001')).toMatchObject({ status: '已转工单', tickets: ['LS-019', 'LS-020'] });
  });

  it('在制满了 → 排队；腾出名额（闭环）后自动出队', async () => {
    const f = fakeCtx();
    const recent = new Date().toISOString();
    loads.tickets = ['LS-010', 'LS-011'];
    loads.events = { 'LS-010': [{ ts: recent, type: 'stage.start', summary: '' }], 'LS-011': [{ ts: recent, type: 'gate.asked', summary: '' }] };
    seed({ status: '已排期', scheduledAt: recent, brief: BRIEF, splits: ['只有一项'] });
    await pumpQueue(f.ctx, 'lake');
    expect(f.started).toHaveLength(0);
    expect(f.notify.at(-1)?.[1]).toContain('排队中');
    loads.events['LS-010'].push({ ts: recent, type: 'done', summary: '闭环：…' });
    await onTicketClosed(f.ctx, 'LS-010');
    expect(f.started.map((s) => s[0])).toEqual(['LS-012']);
    expect(readReq('REQ-001')?.status).toBe('已转工单');
  });

  it('关联工单闭环 → 回推提出人；全部闭环 → 已交付；闭环事件重放不重复回推', async () => {
    const f = fakeCtx();
    seed({ status: '已转工单', splits: ['a', 'b'], tickets: ['LS-019', 'LS-020'] });
    await onTicketClosed(f.ctx, 'LS-019');
    expect(readReq('REQ-001')).toMatchObject({ status: '已转工单', delivered: ['LS-019'] });
    await onTicketClosed(f.ctx, 'LS-019');
    await onTicketClosed(f.ctx, 'LS-020');
    expect(readReq('REQ-001')).toMatchObject({ status: '已交付', delivered: ['LS-019', 'LS-020'] });
    const pushes = f.notify.filter((n) => n[0] === 'REQ-001' && n[1].includes('已交付'));
    expect(pushes).toHaveLength(2);
    expect(pushes[1][1]).toContain('全部完成');
  });

  it('建单失败 → 停在已排期，说明原因', async () => {
    const f = fakeCtx({ start: (t) => `${t} 工作区分配失败：磁盘满` });
    seed({ status: '已排期', scheduledAt: new Date().toISOString(), splits: ['a'] });
    await pumpQueue(f.ctx, 'lake');
    expect(readReq('REQ-001')?.status).toBe('已排期');
    expect(f.notify.at(-1)?.[1]).toContain('建单没成功');
  });

  it('待排期超 14 天没动 → 提醒一次（重发排期卡），不重复提醒', async () => {
    const f = fakeCtx({ choose: DROPPED });
    const r = seed({ status: '待排期' });
    const later = Date.parse(r.updatedAt) + 15 * 86_400_000;
    expect(remindStale(f.ctx, later)).toEqual(['REQ-001']);
    await settle();
    expect(f.chooses).toHaveLength(1);
    expect(remindStale(f.ctx, later)).toEqual([]);
  });

  it('处理人流转：项目配了 owner 时新建默认继承；未配 owner 时排期拍板人自动认领；已有处理人不被覆盖', async () => {
    const fWithOwner = fakeCtx();
    await startReq(fWithOwner.ctx, '加一个批量删除入口', 'ou_requester_1', 'oc_lake');
    expect(readReq('REQ-001')?.assignee).toBe('ou_owner');

    // 未配 owner 的项目：新建时 assignee 未分配，点击排期卡的实际操作人自动认领为处理人
    const fNoOwner = fakeCtx({ choose: '排期', chooseActor: 'ou_pm_claimer' });
    fNoOwner.ctx.projects = [{ alias: 'odoo-product', repo: 'D:/x/odoo', prefix: 'OP', chatId: 'oc_odoo' }];
    fNoOwner.ctx.cfg.defaultProject = 'odoo-product';
    await startReq(fNoOwner.ctx, '修复扫描覆盖缺口', 'ou_requester_2', 'oc_odoo');
    expect(readReq('REQ-002')?.assignee).toBeUndefined();

    saveReq({ ...readReq('REQ-002')!, status: '待排期', brief: BRIEF, splits: ['单张工单'] });
    await scheduleLoop(fNoOwner.ctx, 'REQ-002');
    expect(readReq('REQ-002')?.assignee).toBe('ou_pm_claimer');

    // 已手动指定了处理人时，排期点击不会覆盖既有处理人
    saveReq({ ...readReq('REQ-001')!, assignee: 'ou_dev_assigned', status: '待排期', brief: BRIEF, splits: ['单张工单'] });
    const fKeep = fakeCtx({ choose: '搁置', chooseActor: 'ou_owner' });
    await scheduleLoop(fKeep.ctx, 'REQ-001');
    expect(readReq('REQ-001')).toMatchObject({ status: '搁置', assignee: 'ou_dev_assigned' });
  });

  it('多维表格反向同步：填了交付说明并改「已交付」立即回原话题发交付验收卡且幂等不重发；未填交付说明先给 60s 缓冲期', async () => {
    const f = fakeCtx();
    const r1 = seed({
      status: '待排期',
      requester: 'ou_acb9fa8eedbcd44b2855931d9d2210f2',
      card: { ...CARD, expected: '列表页直接展示未设权限标签', acceptance: '管理员打开列表一眼可见' },
      bitableSync: { status: '待排期', assignee: '', deliveryNote: '' },
    });

    const remoteRows = [
      {
        recordId: 'rec_1',
        id: r1.id,
        status: '开发中',
        assigneeId: 'ou_ece4c12b64aad4ee913dbbbe01698a5e',
        assigneeName: '李四',
        hasAssigneeColumn: true,
        deliveryNote: '',
        hasDeliveryNoteColumn: true,
      },
    ];
    const fakeBoard = {
      hasPendingReqWrite: () => false,
      listReqRows: async () => remoteRows,
    } as unknown as import('../bitable/client.js').BitableBoard;

    const t0 = Date.parse('2026-12-26T08:00:00.000Z');
    // 1) 在多维表格改为「开发中」并指派处理人 → 本地同步状态与处理人，并作废旧挂起卡
    const res1 = await syncReqsFromBitable(f.ctx, { board: fakeBoard, now: t0 });
    expect(res1).toEqual({ synced: ['REQ-001'], notified: [] });
    expect(f.dropped).toContain('REQ-001');
    expect(readReq('REQ-001')).toMatchObject({
      status: '开发中',
      assignee: 'ou_ece4c12b64aad4ee913dbbbe01698a5e',
      assigneeName: '李四',
    });

    // 2) 在多维表格先把状态改为「已交付」，但还没来得及敲「交付说明」 → 进入 60s 缓冲期，暂不发通知
    remoteRows[0].status = '已交付';
    const res2 = await syncReqsFromBitable(f.ctx, { board: fakeBoard, now: t0 + 10_000, deliveryGraceMs: 60_000 });
    expect(res2).toEqual({ synced: ['REQ-001'], notified: [] });
    expect(f.deliveryCards).toHaveLength(0);
    expect(readReq('REQ-001')?.deliveryPendingSince).toBeTruthy();

    // 3) 20s 后用户在多维表格补上了「交付说明」 → 无需等满 60s，当轮立即在原话题发出交付验收卡
    remoteRows[0].deliveryNote = '已在数据域列表页上线「未覆盖权限」红色角标';
    const res3 = await syncReqsFromBitable(f.ctx, { board: fakeBoard, now: t0 + 30_000, deliveryGraceMs: 60_000 });
    expect(res3).toEqual({ synced: ['REQ-001'], notified: ['REQ-001'] });
    expect(f.deliveryCards).toHaveLength(1);
    expect(f.deliveryCards[0].to).toEqual({ chatId: 'oc_lake', rootId: 'om_root' });
    const cardJson = JSON.stringify(f.deliveryCards[0].card);
    expect(cardJson).toContain('ou_acb9fa8eedbcd44b2855931d9d2210f2');
    expect(cardJson).toContain('已在数据域列表页上线「未覆盖权限」红色角标');
    expect(cardJson).toContain('李四');
    expect(readReq('REQ-001')?.deliveryNotifiedAt).toBeTruthy();

    // 4) 后续轮询幂等：不会重复发卡
    const res4 = await syncReqsFromBitable(f.ctx, { board: fakeBoard, now: t0 + 90_000, deliveryGraceMs: 60_000 });
    expect(res4).toEqual({ synced: [], notified: [] });
    expect(f.deliveryCards).toHaveLength(1);
  });

  it('交付验收卡回调：路人点击拒绝；提出人点通过记已验收；点效果不符自动退回「开发中」并 @处理人，再次交付可重发通知', async () => {
    const f = fakeCtx();
    seed({
      status: '已交付',
      requester: 'ou_acb9fa8eedbcd44b2855931d9d2210f2',
      assignee: 'ou_ece4c12b64aad4ee913dbbbe01698a5e',
      assigneeName: '李四',
      deliveryNote: '首版已上线',
      deliveryNotifiedAt: '2026-12-26T08:00:30.000Z',
    });

    // 1) 无关群友点击 → denied
    const denied = await handleReqFeedbackCard(
      f.ctx,
      { kind: 'req-feedback', key: 'REQ-001', answer: 'pass' },
      undefined,
      'ou_passerby_9999999999999999999999',
    );
    expect(denied).toBe('denied');

    // 2) 提出人反馈「效果不符」 → 状态退回「开发中」，清空 deliveryNotifiedAt，并在话题里 @处理人
    const issueCard = await handleReqFeedbackCard(
      f.ctx,
      { kind: 'req-feedback', key: 'REQ-001', answer: 'issue' },
      '子表还没有显示角标',
      'ou_acb9fa8eedbcd44b2855931d9d2210f2',
    );
    expect(typeof issueCard).toBe('object');
    const reopened = readReq('REQ-001')!;
    expect(reopened.status).toBe('开发中');
    expect(reopened.verificationStatus).toBe('待跟进');
    expect(reopened.deliveryNotifiedAt).toBeUndefined();
    expect(reopened.note).toContain('验收反馈待跟进：子表还没有显示角标');
    expect(f.notify.at(-1)?.[1]).toContain('ou_ece4c12b64aad4ee913dbbbe01698a5e');

    // 3) 修复后重新在多维表格改为「已交付」→ 能再次触发交付卡通知，提出人点「验证通过」闭环
    saveReq({ ...reopened, bitableSync: { status: '开发中', assignee: reopened.assignee, deliveryNote: '首版已上线' } });
    const fakeBoard = {
      hasPendingReqWrite: () => false,
      listReqRows: async () => [
        {
          recordId: 'rec_1',
          id: 'REQ-001',
          status: '已交付',
          assigneeId: reopened.assignee,
          assigneeName: '李四',
          hasAssigneeColumn: true,
          deliveryNote: '已补齐子表权限角标',
          hasDeliveryNoteColumn: true,
        },
      ],
    } as unknown as import('../bitable/client.js').BitableBoard;
    const res = await syncReqsFromBitable(f.ctx, { board: fakeBoard, now: Date.now() + 60_000 });
    expect(res.notified).toEqual(['REQ-001']);
    expect(f.deliveryCards).toHaveLength(1);

    const passCard = await handleReqFeedbackCard(
      f.ctx,
      { kind: 'req-feedback', key: 'REQ-001', answer: 'pass' },
      '子表已确认正常',
      'ou_acb9fa8eedbcd44b2855931d9d2210f2',
    );
    expect(typeof passCard).toBe('object');
    expect(readReq('REQ-001')).toMatchObject({
      status: '已交付',
      verificationStatus: '已验收',
    });
    expect(readReq('REQ-001')?.note).toContain('提出人已确认验收通过：子表已确认正常');
  });
});
