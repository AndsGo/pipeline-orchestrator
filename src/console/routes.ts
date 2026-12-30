// 控制台路由：管环境 / 项目配置、看任务 / 需求 / 文档、发起重启。与 daemon 只通过 data/ 下的文件说话。
// 由 src/web/server.ts 挂载（与 GitLab webhook、结果预览同一进程同一端口）；没有 CONSOLE_TOKEN 就不挂。
import { spawn } from 'node:child_process';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import * as lark from '@larksuiteoapi/node-sdk';
import type http from 'node:http';
import type { Route } from '../gitlab/routes.js';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { dataDir } from '../paths.js';
import { setPaused } from '../pause.js';
import { listReqs, readReq, REQ_RE, saveReq, type ReqStatus } from '../requirements.js';
import { REQ_STATUS_OPTIONS } from '../bitable/schema.js';
import { projectReq } from '../bitable/reqSync.js';
import {
  buildOverview,
  readDoc,
  recentSenders,
  type PersonHint,
  listDocTickets,
  listProjectDocs,
  listTicketDocs,
  readEnvView,
  readProjectsView,
  readRuntime,
  stagesView,
  tailLog,
  ticketDetail,
  ticketRows,
  writeEnvChanges,
  writeProjects,
} from './api.js';
import type { Project } from '../projects.js';
import { readSnapshot } from '../ticket.js';
import { capabilities, ENTRIES, freezePlan, profileFingerprint, readConfiguration, writeConfiguration, type Configuration, type AgentProfile, type Entry, ExecutionConfigError } from '../engine/configuration.js';
import { recordValidation, validateProfile, validationPlan } from '../engine/validation.js';
const runningProbes = new Set<string>();
import { queueExecutionSwitch, pendingSwitch } from '../engine/tickets.js';
import { readOutputConfiguration, writeOutputConfiguration, OutputConfigurationError, OutputConfigurationConflictError } from '../output/configuration.js';
import { listOutputRecords, readOutputRecord } from '../output/records.js';
import { applyBugAction, BugConflictError, BugStoreError, createBug, listBugs, readBug, type BugAction, type BugRecord } from '../bugs.js';
import { enqueueBugRequest, readBugRequest } from '../daemon/bugMailbox.js';
import { buildAnalytics } from './analytics.js';
import { getPlaygroundRuntime } from './playground.js';
import { listRbacAudit } from '../rbac/guard.js';
import { RbacConfigError, RbacConflictError, readRbacConfiguration, writeRbacConfiguration } from '../rbac/policy.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../..');
let envFile = path.join(root, '.env');
const webDir = path.join(root, 'web');
let logsDir = path.join(root, 'logs');
let log = (m: string) => console.log(`[console] ${new Date().toISOString()} ${m}`);

// 口令与会话在 createConsoleRoute 里定：会话 cookie = sha256(口令 + 本进程随机盐)，进程一重启旧 cookie 全部失效，口令本身不进浏览器
let token = '';
let session = '';
const COOKIE = 'console_session';

function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

function authed(req: http.IncomingMessage): boolean {
  const m = new RegExp(`(?:^|;\\s*)${COOKIE}=([0-9a-f]+)`).exec(req.headers.cookie ?? '');
  return !!m && safeEqual(m[1], session);
}

type Res = http.ServerResponse;
const json = (res: Res, status: number, body: unknown): void => {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }).end(JSON.stringify(body));
};
const text = (res: Res, status: number, body: string, type = 'text/plain; charset=utf-8'): void => {
  res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store' }).end(body);
};

function readBody(req: http.IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', (c: Buffer) => {
      body += c;
      if (body.length > 1_000_000) reject(new Error('body too large'));
    });
    req.on('end', () => {
      try {
        resolve(body ? JSON.parse(body) : {});
      } catch {
        reject(new Error('bad json'));
      }
    });
  });
}

const LOGIN_PAGE = `<!doctype html><html lang="zh"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>流水线控制台</title>
<link rel="stylesheet" href="/style.css"></head><body class="login"><form id="f"><h1>流水线控制台</h1><p class="muted">输入 .env 里的 CONSOLE_TOKEN</p>
<input id="t" type="password" autocomplete="current-password" autofocus placeholder="口令"><button>进入</button><p id="e" class="err"></p></form>
<script>document.getElementById('f').onsubmit=async e=>{e.preventDefault();const r=await fetch('/api/login',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({token:document.getElementById('t').value})});if(r.ok)location.href='/';else document.getElementById('e').textContent='口令不对'}</script></body></html>`;

const STATIC_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
};

function serveStatic(urlPath: string, res: Res): void {
  const rel = urlPath === '/' ? 'index.html' : urlPath.slice(1);
  const file = path.resolve(webDir, rel);
  if (!file.startsWith(webDir + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) return text(res, 404, 'not found');
  const type = STATIC_TYPES[path.extname(file).toLowerCase()];
  if (!type) return text(res, 404, 'not found');
  res.writeHead(200, { 'content-type': type, 'cache-control': 'no-cache' }).end(fs.readFileSync(file));
}

function projectsNow(): Project[] {
  return readProjectsView(envFile).projects;
}

const TICKET_RE = /^[A-Za-z]{1,6}-\d{1,6}$/;

function bugActions(bug: BugRecord): string[] {
  const common = ['update', 'supplement'];
  if (bug.waitingForInfo) return [...common, 'need-info'];
  if (['已关闭', '重复', '已转需求', '使用问题'].includes(bug.status)) return [...common, 'reopen'];
  const stage: Record<string, string[]> = { 待分诊: ['triage', 'investigate'], 待复现: ['triage', 'reproduce', 'investigate'], 待修复: ['reproduce', 'start-fix'], 修复中: bug.fixAttempt?.status === 'linked' ? ['fix-ready'] : [], 待上线: ['deploy'], 待验证: ['verify-pass', 'verify-fail'] };
  return [...common, 'need-info', ...(['待分诊', '待复现', '待修复'].includes(bug.status) ? ['duplicate', 'reclassify'] : []), ...(stage[bug.status] ?? [])];
}

function runDoctor(): Promise<{ lines: string[]; code: number | null }> {
  return new Promise((resolve) => {
    const p = spawn('npx', ['tsx', 'scripts/doctor.ts', '--no-infer'], { cwd: root, shell: true, env: process.env });
    let out = '';
    p.stdout.on('data', (c: Buffer) => (out += c));
    p.stderr.on('data', (c: Buffer) => (out += c));
    const timer = setTimeout(() => p.kill(), 90_000);
    p.on('close', (code) => {
      clearTimeout(timer);
      resolve({ lines: out.split(/\r?\n/).filter(Boolean), code });
    });
  });
}

/**
 * 负责人候选：优先读群成员（主群 + 各项目绑定群，需应用开通 im:chat.members:read），读不到就退回
 * 「最近 @ 过机器人的人」。这是控制台唯一一处调飞书，只读，结果缓存 10 分钟。
 */
interface PeopleResult {
  source: 'members' | 'logs';
  people: PersonHint[];
  /** 读不到群成员时给出的原因（不含凭据） */
  note?: string;
}
let peopleCache: { at: number; v: PeopleResult } | null = null;

async function peopleHints(): Promise<PeopleResult> {
  if (peopleCache && Date.now() - peopleCache.at < 10 * 60_000) return peopleCache.v;
  const senders = recentSenders(logsDir);
  const byId = new Map(senders.map((p) => [p.openId, { ...p }]));
  let note: string | undefined;
  let gotMembers = false;
  const { FEISHU_APP_ID: appId, FEISHU_APP_SECRET: appSecret, FEISHU_CHAT_ID: mainChat } = process.env;
  if (appId && appSecret) {
    // 权限错误我们自己捕获并降级，别让 SDK 整段打进日志
    const client = new lark.Client({ appId, appSecret, loggerLevel: lark.LoggerLevel.fatal });
    const chats = [...new Set([mainChat, ...projectsNow().map((p) => p.chatId)].filter((c): c is string => !!c))];
    for (const chat_id of chats) {
      try {
        const r = await client.im.chatMembers.get({ path: { chat_id }, params: { member_id_type: 'open_id', page_size: 100 } });
        for (const m of r.data?.items ?? []) {
          if (!m.member_id) continue;
          const p = byId.get(m.member_id) ?? { openId: m.member_id, messages: 0 };
          p.name = m.name ?? p.name;
          byId.set(m.member_id, p);
          gotMembers = true;
        }
      } catch (e) {
        const code = (e as { response?: { data?: { code?: number } } }).response?.data?.code;
        note = code === 99991672 ? '机器人未开通 im:chat.members:read，读不到群成员名单；下面是最近 @ 过机器人的人' : `读群成员失败（${code ?? (e as Error).message.slice(0, 60)}）`;
        break;
      }
    }
  }
  const v: PeopleResult = { source: gotMembers ? 'members' : 'logs', people: [...byId.values()].sort((a, b) => b.messages - a.messages), note };
  peopleCache = { at: Date.now(), v };
  return v;
}

async function api(req: http.IncomingMessage, res: Res, url: URL): Promise<void> {
  const p = url.pathname;
  const method = req.method ?? 'GET';
  const dir = dataDir();

  if (p === '/api/bugs' && method === 'GET') return json(res, 200, listBugs());
  if (p === '/api/bugs' && method === 'POST') {
    const b = await readBody(req) as Record<string, unknown>;
    if (!b || typeof b.project !== 'string' || typeof b.requestId !== 'string' || !/^[A-Za-z0-9_-]{8,100}$/.test(b.requestId)) return json(res, 400, { error: '项目或请求编号不合法' });
    const project = projectsNow().find(item => item.alias === b.project);
    if (!project) return json(res, 400, { error: '请选择已配置的项目' });
    const bug = createBug({ project: project.alias, repo: path.resolve(project.repo), requester: b.requester as string, raw: b.raw as string, title: b.title as string | undefined, evidenceRefs: b.evidenceRefs as string[] | undefined, requestId: b.requestId }, '控制台');
    return json(res, 201, bug);
  }
  const bugRequestMatch = /^\/api\/bug-requests\/([A-Za-z0-9_-]{8,100})$/.exec(p);
  if (bugRequestMatch && method === 'GET') {
    const request = readBugRequest(bugRequestMatch[1]);
    return request ? json(res, 200, request) : json(res, 404, { error: '无此请求' });
  }
  const bugMatch = /^\/api\/bugs\/([^/]+)(?:\/(actions))?$/.exec(p);
  if (bugMatch) {
    let id: string;
    try { id = decodeURIComponent(bugMatch[1]); } catch { return json(res, 400, { error: '问题编号不合法' }); }
    if (!/^BUG-\d{3,}$/.test(id)) return json(res, 400, { error: '问题编号不合法' });
    const bug = readBug(id);
    if (!bug) return json(res, 404, { error: '无此问题' });
    if (!bugMatch[2] && method === 'GET') return json(res, 200, { ...bug, allowedActions: bugActions(bug) });
    if (bugMatch[2] && method === 'POST') {
      const b = await readBody(req) as { expectedRevision?: number; requestId?: string; action?: BugAction | { type: 'start-fix' | 'investigate' } };
      if (!b || !Number.isSafeInteger(b.expectedRevision) || typeof b.requestId !== 'string' || !/^[A-Za-z0-9_-]{8,100}$/.test(b.requestId) || !b.action || typeof b.action !== 'object') return json(res, 400, { error: '操作、版本或请求编号不合法' });
      if (b.action.type === 'start-fix' || b.action.type === 'investigate') {
        if (Object.keys(b.action).some(key => key !== 'type')) return json(res, 400, { error: '操作包含非法字段' });
        const previous = readBugRequest(b.requestId);
        if (previous) {
          if (previous.id !== id || previous.expectedRevision !== b.expectedRevision || previous.operation !== b.action.type || previous.by !== '控制台' || previous.channel !== 'console') return json(res, 409, { error: '请求编号已用于另一项操作' });
          return json(res, 202, { queued: true, requestId: b.requestId, completedAt: previous.completedAt, error: previous.error });
        }
        if (!bugActions(bug).includes(b.action.type)) return json(res, 400, { error: '当前状态不允许此操作' });
        if (bug.revision !== b.expectedRevision) return json(res, 409, { error: '问题已变更，请刷新后重试' });
        try { enqueueBugRequest({ id, expectedRevision: b.expectedRevision!, requestId: b.requestId, by: '控制台', channel: 'console', operation: b.action.type }); }
        catch (error) { if ((error as Error).message === 'requestId 已用于另一项 Bug 操作') throw new BugConflictError('请求编号已用于另一项操作'); throw error; }
        return json(res, 202, { queued: true, requestId: b.requestId });
      }
      if (!['triage', 'update', 'need-info', 'supplement', 'reproduce', 'fix-ready', 'deploy', 'verify-pass', 'verify-fail', 'reopen', 'duplicate', 'reclassify'].includes(b.action.type)) return json(res, 400, { error: '操作不合法' });
      if (b.action.type === 'fix-ready' && bug.waitingForInfo) return json(res, 400, { error: '请先补充所需信息' });
      return json(res, 200, applyBugAction(id, b.expectedRevision!, { ...b.action, requestId: b.requestId } as BugAction, '控制台'));
    }
    return json(res, 405, { error: 'method' });
  }

  if (p === '/api/output-settings' && method === 'GET') return json(res, 200, readOutputConfiguration());
  if (p === '/api/output-settings' && method === 'PUT') {
    const b = await readBody(req) as { revision?: number; configuration?: unknown };
    if (!b || !Number.isInteger(b.revision) || !b.configuration) return json(res, 400, { error: '配置或版本不合法' });
    return json(res, 200, writeOutputConfiguration(b.revision!, b.configuration));
  }
  if (p === '/api/outputs' && method === 'GET') return json(res, 200, listOutputRecords());
  const outputMatch = /^\/api\/outputs\/([^/]+)$/.exec(p);
  if (outputMatch && method === 'GET') {
    let id: string;
    try { id = decodeURIComponent(outputMatch[1]); } catch { return json(res, 400, { error: '记录编号不合法' }); }
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) return json(res, 400, { error: '记录编号不合法' });
    const record = readOutputRecord(id);
    return record ? json(res, 200, record) : json(res, 404, { error: '无此回复记录' });
  }

  if (p === '/api/agents' && method === 'GET') {
    const configuration = readConfiguration();
    return json(res, 200, { configuration, entries: ENTRIES, capabilities: Object.fromEntries(['claude', 'codex', 'opencode'].map(cli => [cli, capabilities(cli as AgentProfile['cli'])])), projects: projectsNow().map(project => ({ alias: project.alias, repo: project.repo })) });
  }
  if (p === '/api/agents' && method === 'PUT') {
    const b = await readBody(req) as { revision: number; configuration: Configuration };
    const previous = readConfiguration();
    if (!b.configuration || !Array.isArray(b.configuration.profiles)) return json(res, 400, { error: '执行配置格式不合法' });
    const profiles = b.configuration.profiles.map(profile => {
      const old = previous.profiles.find(candidate => candidate.id === profile.id);
      // Clients cannot forge probe evidence or activate modified content.
      if (old && profileFingerprint(old) === profileFingerprint(profile)) return { ...profile, state: old.state, validation: old.validation };
      return { ...profile, state: 'draft' as const, validation: undefined };
    });
    return json(res, 200, writeConfiguration({ ...b.configuration, profiles }, b.revision));
  }
  const planMatch = /^\/api\/agents\/([a-z][a-z0-9-]{0,63})\/validation-plan$/.exec(p);
  if (planMatch && method === 'POST') {
    const b = await readBody(req) as { revision: number; entries: Entry[]; browser?: boolean };
    const configuration = readConfiguration();
    if (configuration.revision !== b.revision) return json(res, 409, { error: '配置已变更，请刷新' });
    const profile = configuration.profiles.find(candidate => candidate.id === planMatch[1]);
    if (!profile) return json(res, 404, { error: '无此执行配置' });
    if (!Array.isArray(b.entries) || b.entries.some(entry => !ENTRIES.includes(entry))) return json(res, 400, { error: '验证入口不合法' });
    if (b.browser !== undefined && typeof b.browser !== 'boolean') return json(res, 400, { error: 'browser 必须为布尔值' });
    return json(res, 200, validationPlan(profile, b.entries, { browser: b.browser }));
  }
  let agentMatch = /^\/api\/agents\/([a-z][a-z0-9-]{0,63})\/validate$/.exec(p);
  if (agentMatch && method === 'POST') {
    const b = await readBody(req) as { revision: number; entries: Entry[]; confirmCost: boolean; planToken?: string; browser?: boolean };
    if (!b.confirmCost) return json(res, 400, { error: '真实能力验证可能调用模型，请明确确认费用后触发' });
    const configuration = readConfiguration();
    if (configuration.revision !== b.revision) return json(res, 409, { error: '配置已变更，请刷新' });
    const profile = configuration.profiles.find(candidate => candidate.id === agentMatch![1]);
    if (!profile) return json(res, 404, { error: '无此执行配置' });
    if (!Array.isArray(b.entries) || b.entries.some(entry => !ENTRIES.includes(entry))) return json(res, 400, { error: '验证入口不合法' });
    if (b.browser !== undefined && typeof b.browser !== 'boolean') return json(res, 400, { error: 'browser 必须为布尔值' });
    const plan = validationPlan(profile, b.entries, { browser: b.browser });
    if (plan.calls && b.planToken !== plan.token) return json(res, 409, { error: '请先查看并确认本次验证计划' });
    if (runningProbes.has(profile.id)) return json(res, 409, { error: '此配置正在验证，请勿重复提交' });
    runningProbes.add(profile.id);
    try {
      const report = await validateProfile(profile, b.entries, { browser: b.browser });
      recordValidation(profile, b.revision, b.entries, report);
      return json(res, 200, report);
    } finally { runningProbes.delete(profile.id); }
  }
  agentMatch = /^\/api\/tickets\/([A-Za-z]{1,6}-\d{1,6})\/execution$/.exec(p);
  if (agentMatch) {
    const state = readSnapshot(agentMatch[1]);
    if (!state) return json(res, 404, { error: '无此工单' });
    if (method === 'GET') return json(res, 200, { plan: state.executionPlan, pending: pendingSwitch(state.ticket) });
    if (method === 'POST') {
      const b = await readBody(req) as { reason: string; revision: number };
      const configuration = readConfiguration();
      if (configuration.revision !== b.revision) return json(res, 409, { error: '配置已变更，请刷新' });
      const request = queueExecutionSwitch(state, freezePlan(state.mainRepo || state.repo, configuration, state.repo), '控制台', String(b.reason ?? ''));
      return json(res, 200, { ok: true, request, note: '当前阶段及重试保持原配置，下一阶段边界生效' });
    }
    return json(res, 405, { error: 'method' });
  }

  if (p === '/api/overview' && method === 'GET') return json(res, 200, buildOverview({ dir, watchdogLog: path.join(logsDir, 'watchdog.log') }));
  if (p === '/api/doctor' && method === 'POST') return json(res, 200, await runDoctor());
  if (p === '/api/stages' && method === 'GET') return json(res, 200, stagesView());

  if (p === '/api/env' && method === 'GET') return json(res, 200, readEnvView(envFile));
  if (p === '/api/env' && method === 'PUT') {
    const b = (await readBody(req)) as { mtime?: number; changes?: Record<string, string> };
    const changes = Object.fromEntries(Object.entries(b.changes ?? {}).filter(([, v]) => typeof v === 'string')) as Record<string, string>;
    const r = writeEnvChanges(envFile, Number(b.mtime), changes);
    if (r.ok) {
      fs.writeFileSync(path.join(dir, 'env.reload'), new Date().toISOString(), 'utf-8');
      log(`.env 已改：${Object.keys(changes).join('、')}（已写热重载信号）`);
    }
    return json(res, r.ok ? 200 : 409, r);
  }

  if (p === '/api/projects' && method === 'GET') {
    const view = readProjectsView(envFile);
    return json(res, 200, { ...view, projects: view.projects.map(project => ({ ...project, outputRepo: path.resolve(project.repo) })) });
  }
  if (p === '/api/projects' && method === 'PUT') {
    const b = (await readBody(req)) as { mtime?: number; projects?: Project[] };
    const list = (b.projects ?? []).map((x) => ({
      alias: String(x.alias ?? '').trim(),
      repo: String(x.repo ?? '').trim(),
      prefix: String(x.prefix ?? '').trim(),
      gitlab: x.gitlab,
      jenkins: x.jenkins,
      wikiArchive: x.wikiArchive,
      wikiKnowledge: x.wikiKnowledge,
      chatId: x.chatId,
      owner: x.owner,
    }));
    const r = writeProjects(envFile, Number(b.mtime), list);
    if (r.ok) {
      fs.writeFileSync(path.join(dir, 'env.reload'), new Date().toISOString(), 'utf-8');
      log(`项目表已改：${list.map((x) => x.alias).join('、')}（已写热重载信号）`);
    }
    return json(res, r.ok ? 200 : 409, r);
  }

  if (p === '/api/restart' && method === 'POST') {
    fs.writeFileSync(path.join(dir, 'daemon.stop'), new Date().toISOString(), 'utf-8');
    log('已写停止信号 data/daemon.stop（控制台发起重启）');
    return json(res, 200, { ok: true });
  }

  if (p === '/api/restart-web' && method === 'POST') {
    // 重启的就是本进程：写信号后 5 秒内退出（有 MR 评审在跑则等），看门狗 2 分钟内拉起——页面会断开一会儿
    fs.writeFileSync(path.join(dir, 'web.stop'), new Date().toISOString(), 'utf-8');
    log('已写 web 停止信号 data/web.stop（控制台发起重启 web 服务）');
    return json(res, 200, { ok: true });
  }

  if (p === '/api/tickets' && method === 'GET') return json(res, 200, ticketRows(readRuntime(dir)));
  let m = /^\/api\/tickets\/([^/]+)(?:\/(pause|resume))?$/.exec(p);
  if (m) {
    const ticket = decodeURIComponent(m[1]);
    if (!TICKET_RE.test(ticket)) return json(res, 400, { error: '工单号不合法' });
    if (!m[2] && method === 'GET') {
      const d = ticketDetail(ticket, readRuntime(dir));
      return d ? json(res, 200, d) : json(res, 404, { error: '无此工单' });
    }
    if (method !== 'POST') return json(res, 405, { error: 'method' });
    if (m[2] === 'pause') {
      setPaused(ticket, '控制台');
      log(`${ticket} 已登记暂停（控制台）`);
      return json(res, 200, { ok: true, note: '当前阶段跑完即停，不打断进行中的会话' });
    }
    fs.appendFileSync(path.join(dir, 'console.queue.jsonl'), JSON.stringify({ kind: 'resume', ticket, by: '控制台', at: new Date().toISOString() }) + '\n', 'utf-8');
    log(`${ticket} 恢复请求已入队（daemon 10 秒内接手）`);
    return json(res, 200, { ok: true, note: 'daemon 10 秒内接手，结果发到群里' });
  }

  if (p === '/api/reqs' && method === 'GET') return json(res, 200, listReqs());
  m = /^\/api\/reqs\/([^/]+)$/.exec(p);
  if (m) {
    let id: string;
    try { id = decodeURIComponent(m[1]); } catch { return json(res, 400, { error: '需求号不合法' }); }
    if (!REQ_RE.test(id)) return json(res, 400, { error: '需求号不合法' });
    const r = readReq(id);
    if (!r) return json(res, 404, { error: '无此需求' });
    if (method === 'GET') return json(res, 200, r);
    if (method === 'PUT' || method === 'PATCH') {
      const b = (await readBody(req)) as { assignee?: unknown; status?: unknown; deliveryNote?: unknown };
      if (!b || typeof b !== 'object') return json(res, 400, { error: '请求格式不合法' });
      const patch: Partial<typeof r> = {};
      if ('assignee' in b) {
        if (typeof b.assignee !== 'string' && b.assignee !== null) return json(res, 400, { error: '处理人格式不合法' });
        patch.assignee = b.assignee === null ? '' : b.assignee.trim();
      }
      if ('deliveryNote' in b) {
        if (typeof b.deliveryNote !== 'string' && b.deliveryNote !== null) return json(res, 400, { error: '交付说明格式不合法' });
        patch.deliveryNote = b.deliveryNote === null ? '' : b.deliveryNote.trim();
      }
      if ('status' in b && b.status !== undefined) {
        if (typeof b.status !== 'string' || !REQ_STATUS_OPTIONS.includes(b.status)) {
          return json(res, 400, { error: '状态取值不合法' });
        }
        const nextStatus = b.status as ReqStatus;
        patch.status = nextStatus;
        if (nextStatus === '已交付' && r.status !== '已交付') {
          patch.deliveredAt = new Date().toISOString();
          patch.deliveryPendingSince = '0';
        } else if (r.status === '已交付' && nextStatus !== '已交付') {
          patch.deliveryNotifiedAt = undefined;
          patch.deliveryPendingSince = undefined;
          patch.verificationStatus = undefined;
        }
      }
      const updated = saveReq({ ...r, ...patch });
      void projectReq(updated).catch((err: Error) => log(`需求池投影失败（${id}）：${err.message.slice(0, 160)}`));
      return json(res, 200, updated);
    }
    return json(res, 405, { error: 'method' });
  }

  if (p === '/api/docs' && method === 'GET') {
    return json(
      res,
      200,
      projectsNow().map((pr) => ({ alias: pr.alias, prefix: pr.prefix, repo: pr.repo, files: listProjectDocs(pr.repo), tickets: listDocTickets(pr.repo, pr.prefix) })),
    );
  }
  m = /^\/api\/docs\/([^/]+)\/(tickets\/([^/]+)|file)$/.exec(p);
  if (m && method === 'GET') {
    const pr = projectsNow().find((x) => x.alias === decodeURIComponent(m![1]));
    if (!pr) return json(res, 404, { error: '无此项目' });
    if (m[3]) {
      const ticket = decodeURIComponent(m[3]);
      if (!TICKET_RE.test(ticket)) return json(res, 400, { error: '工单号不合法' });
      return json(res, 200, listTicketDocs(pr.repo, ticket, readSnapshot(ticket)?.branch));
    }
    const body = readDoc(pr.repo, url.searchParams.get('path') ?? '');
    if (body === null) return json(res, 404, { error: '无此文件' });
    return text(res, 200, body); // 一律按纯文本给：仓库里的 html 不在控制台源下执行
  }

  if (p === '/api/people' && method === 'GET') return json(res, 200, await peopleHints());

  if (p === '/api/playground/state' && method === 'GET') {
    return json(res, 200, getPlaygroundRuntime(envFile, log).getState());
  }
  if (p === '/api/playground/send' && method === 'POST') {
    const b = (await readBody(req)) as {
      text?: unknown;
      project?: unknown;
      rootId?: unknown;
      quotedMessageId?: unknown;
      wait?: unknown;
    };
    if (!b || typeof b.text !== 'string' || !b.text.trim()) return json(res, 400, { error: '请输入要发送的消息内容' });
    const state = await getPlaygroundRuntime(envFile, log).send({
      text: b.text,
      project: typeof b.project === 'string' ? b.project : undefined,
      rootId: typeof b.rootId === 'string' ? b.rootId : undefined,
      quotedMessageId: typeof b.quotedMessageId === 'string' ? b.quotedMessageId : undefined,
      wait: b.wait === true,
    });
    return json(res, 200, state);
  }
  if (p === '/api/playground/action' && method === 'POST') {
    const b = (await readBody(req)) as Record<string, unknown>;
    if (!b || typeof b.kind !== 'string') return json(res, 400, { error: '缺少操作类型' });
    const rt = getPlaygroundRuntime(envFile, log);
    if (b.kind === 'select-project' && typeof b.project === 'string') {
      return json(res, 200, await rt.act({ kind: 'select-project', project: b.project }));
    }
    if (b.kind === 'output' && typeof b.key === 'string' && (b.level === 'concise' || b.level === 'professional')) {
      return json(res, 200, await rt.act({ kind: 'output', key: b.key, level: b.level }));
    }
    if (b.kind === 'escalate' && typeof b.key === 'string' && (b.target === 'req' || b.target === 'bug')) {
      return json(res, 200, await rt.act({ kind: 'escalate', key: b.key, target: b.target }));
    }
    if (b.kind === 'choose' && typeof b.pendingKey === 'string' && typeof b.answer === 'string') {
      return json(res, 200, await rt.act({ kind: 'choose', pendingKey: b.pendingKey, answer: b.answer }));
    }
    if (b.kind === 'confirm' && typeof b.pendingKey === 'string' && typeof b.approved === 'boolean') {
      return json(
        res,
        200,
        await rt.act({
          kind: 'confirm',
          pendingKey: b.pendingKey,
          approved: b.approved,
          note: typeof b.note === 'string' ? b.note : undefined,
        }),
      );
    }
    return json(res, 400, { error: '沙箱卡片操作参数不合法' });
  }
  if (p === '/api/playground/reset' && method === 'POST') {
    return json(res, 200, getPlaygroundRuntime(envFile, log).reset());
  }

  if (p === '/api/rbac' && method === 'GET') {
    const peopleRes = await peopleHints();
    return json(res, 200, {
      configuration: readRbacConfiguration(),
      projects: projectsNow().map((pr) => ({ alias: pr.alias, owner: pr.owner })),
      people: peopleRes.people,
      peopleNote: peopleRes.note,
      audit: listRbacAudit(40),
    });
  }
  if (p === '/api/rbac' && method === 'PUT') {
    const b = (await readBody(req)) as { revision?: number; configuration?: unknown };
    if (!b || !Number.isSafeInteger(b.revision) || !b.configuration) {
      return json(res, 400, { error: '配置或版本不合法' });
    }
    return json(res, 200, writeRbacConfiguration(b.revision!, b.configuration));
  }

  if (p === '/api/analytics' && method === 'GET') {
    const rawDays = Number.parseInt(url.searchParams.get('days') ?? '7', 10);
    const days = Number.isFinite(rawDays) && rawDays > 0 ? Math.min(365, rawDays) : 7;
    const project = url.searchParams.get('project')?.trim() || undefined;
    return json(res, 200, buildAnalytics({ days, project, logFile: path.join(logsDir, 'daemon.log') }));
  }

  if (p === '/api/logs' && method === 'GET') {
    const name = url.searchParams.get('file') ?? 'daemon';
    if (!/^(daemon|web|watchdog|webhook|console)$/.test(name)) return json(res, 400, { error: 'file' });
    return json(res, 200, tailLog(path.join(logsDir, `${name}.log`), Number(url.searchParams.get('lines') ?? 200), url.searchParams.get('q') ?? undefined));
  }

  json(res, 404, { error: 'not found' });
}

/**
 * 控制台路由：兜底路由（web 服务里排在预览、GitLab 之后），未登录一律给登录页。
 * 口令至少 8 位，不够就不挂——没有口令的控制台等于把 .env 交给内网任何人。
 */
export function createConsoleRoute(
  consoleToken: string,
  logger: (m: string) => void,
  opts?: { envFile?: string; logsDir?: string },
): Route {
  token = consoleToken;
  session = createHash('sha256').update(`${token}:${randomBytes(16).toString('hex')}`).digest('hex');
  log = logger;
  envFile = opts?.envFile ? path.resolve(opts.envFile) : path.join(root, '.env');
  logsDir = opts?.logsDir ? path.resolve(opts.logsDir) : path.join(root, 'logs');
  return async (req, res, url) => {
    try {
      if (url.pathname === '/api/login' && req.method === 'POST') {
        const b = (await readBody(req)) as { token?: string };
        if (typeof b.token === 'string' && safeEqual(b.token, token)) {
          res.writeHead(200, { 'set-cookie': `${COOKIE}=${session}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${7 * 86400}` }).end('ok');
          log(`登录成功（来自 ${req.socket.remoteAddress}）`);
          return true;
        }
        log(`登录失败（来自 ${req.socket.remoteAddress}）`);
        await new Promise((r) => setTimeout(r, 1000)); // 错一次等一秒：挡住暴力试口令
        text(res, 401, 'unauthorized');
        return true;
      }
      if (url.pathname === '/api/logout' && req.method === 'POST') {
        res.writeHead(200, { 'set-cookie': `${COOKIE}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0` }).end('ok');
        return true;
      }
      if (url.pathname === '/style.css') {
        serveStatic(url.pathname, res); // 登录页也要样式
        return true;
      }
      if (!authed(req)) {
        if (url.pathname.startsWith('/api/')) json(res, 401, { error: 'unauthorized' });
        else text(res, 200, LOGIN_PAGE, 'text/html; charset=utf-8');
        return true;
      }
      if (url.pathname.startsWith('/api/')) {
        await api(req, res, url);
        return true;
      }
      serveStatic(url.pathname, res);
    } catch (e) {
      log(`${req.method} ${url.pathname} 失败：${(e as Error).message}`);
      if (!res.headersSent) json(res, e instanceof OutputConfigurationConflictError || e instanceof BugConflictError || e instanceof RbacConflictError ? 409 : e instanceof ExecutionConfigError || e instanceof OutputConfigurationError || e instanceof BugStoreError || e instanceof RbacConfigError || (e as Error).message === 'bad json' ? 400 : 500, { error: (e as Error).message });
    }
    return true;
  };
}
