import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createReq, readReq } from '../requirements.js';
import { createWebServer, mountRoutes } from '../web/server.js';

/** web 服务的挂载规则：缺哪组配置就不挂哪组，但服务照样起来；预览永远在 */
const GITLAB = { GITLAB_URL: 'http://git', GITLAB_API_TOKEN: 't', GITLAB_WEBHOOK_SECRET: 'sek', GITLAB_REPO_MAP: '{"g/p":"/r"}' };
let close: (() => void) | undefined;
const tmpDirs: string[] = [];
afterEach(() => {
  close?.();
  close = undefined;
  vi.unstubAllEnvs();
  while (tmpDirs.length) fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
});

async function serve(env: NodeJS.ProcessEnv): Promise<string> {
  const server = createWebServer(mountRoutes(env, () => {}));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  close = () => server.close();
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

describe('web 服务挂载', () => {
  it('全配齐：三组都挂，各自的鉴权互不串', async () => {
    const m = mountRoutes({ ...GITLAB, CONSOLE_TOKEN: 'long-enough' }, () => {});
    expect(m.routes).toHaveLength(3);
    const base = await serve({ ...GITLAB, CONSOLE_TOKEN: 'long-enough' });
    expect((await fetch(`${base}/gitlab`, { method: 'POST' })).status).toBe(401);
    expect((await fetch(`${base}/gitlab`, { method: 'POST', headers: { 'x-gitlab-token': 'sek' }, body: '{}' })).status).toBe(200);
    expect((await fetch(`${base}/api/overview`)).status).toBe(401);
    // 控制台的口令换不来 GitLab 的放行
    expect((await fetch(`${base}/gitlab`, { method: 'POST', headers: { 'x-gitlab-token': 'long-enough' } })).status).toBe(401);
    // 编码过的穿越（fetch 不会替我们规范化）由预览路由自己挡
    expect((await fetch(`${base}/preview/OP-1/..%2F..%2F..%2F.env`)).status).toBe(404);
  });

  it('没配 GitLab：/gitlab 不挂，落到控制台兜底（登录页，不是 GitLab 的 ok），控制台照常', async () => {
    const m = mountRoutes({ CONSOLE_TOKEN: 'long-enough' }, () => {});
    expect(m.summary.join()).toMatch(/\/gitlab 未挂/);
    const base = await serve({ CONSOLE_TOKEN: 'long-enough' });
    const r = await fetch(`${base}/gitlab`, { method: 'POST', headers: { 'x-gitlab-token': 'sek' } });
    expect(await r.text()).toContain('流水线控制台');
    expect((await fetch(`${base}/api/overview`)).status).toBe(401);
  });

  it('口令缺失或太短：控制台不挂，其余路径 404 而不是登录页', async () => {
    expect(mountRoutes({ CONSOLE_TOKEN: 'short' }, () => {}).summary.join()).toMatch(/不足 8 位/);
    const base = await serve({ ...GITLAB });
    expect((await fetch(`${base}/`)).status).toBe(404);
    expect((await fetch(`${base}/api/overview`)).status).toBe(404);
  });

  it('控制台 PUT /api/reqs/:id 支持指派与清空需求处理人', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'web-req-'));
    tmpDirs.push(dir);
    vi.stubEnv('PIPELINE_DATA_DIR', dir);
    vi.stubEnv('BITABLE_APP_TOKEN', '');
    createReq({ project: 'odoo-product', requester: 'ou_req_user', chatId: 'oc_1', rootId: 'om_1', raw: '测试需求' });

    const base = await serve({ CONSOLE_TOKEN: 'long-enough' });
    const login = await fetch(`${base}/api/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: 'long-enough' }),
    });
    expect(login.status).toBe(200);
    const cookie = login.headers.get('set-cookie')?.split(';')[0] ?? '';

    const assignRes = await fetch(`${base}/api/reqs/REQ-001`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ assignee: '  ou_handler_001  ', status: '开发中', deliveryNote: '已在工作台上线' }),
    });
    expect(assignRes.status).toBe(200);
    expect(await assignRes.json()).toMatchObject({
      id: 'REQ-001',
      assignee: 'ou_handler_001',
      status: '开发中',
      deliveryNote: '已在工作台上线',
    });
    expect(readReq('REQ-001')).toMatchObject({
      assignee: 'ou_handler_001',
      status: '开发中',
      deliveryNote: '已在工作台上线',
    });

    const deliverRes = await fetch(`${base}/api/reqs/REQ-001`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ assignee: '', status: '已交付' }),
    });
    expect(deliverRes.status).toBe(200);
    expect(readReq('REQ-001')).toMatchObject({
      assignee: '',
      status: '已交付',
      deliveryPendingSince: '0',
    });
  });

  it('控制台 GET /api/analytics 要求登录态并返回完整效率与成本大盘结构', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'web-analytics-'));
    tmpDirs.push(dir);
    vi.stubEnv('PIPELINE_DATA_DIR', dir);

    const base = await serve({ CONSOLE_TOKEN: 'long-enough' });
    expect((await fetch(`${base}/api/analytics`)).status).toBe(401);

    const login = await fetch(`${base}/api/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: 'long-enough' }),
    });
    const cookie = login.headers.get('set-cookie')?.split(';')[0] ?? '';

    const res = await fetch(`${base}/api/analytics?days=30&project=odoo-product`, { headers: { cookie } });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({
      days: 30,
      project: 'odoo-product',
      availableProjects: [],
    });
    expect(body.daily).toHaveLength(30);
    expect(body.summary).toHaveProperty('telemetry');
    expect(body).toHaveProperty('byProject');
    expect(body).toHaveProperty('topExpensiveRuns');
    expect(body).toHaveProperty('shortcutCandidates');
  });

  it('控制台 GET / PUT /api/rbac 校验登录态、乐观锁与非法正则', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'web-rbac-'));
    tmpDirs.push(dir);
    vi.stubEnv('PIPELINE_DATA_DIR', dir);

    const base = await serve({ CONSOLE_TOKEN: 'long-enough' });
    expect((await fetch(`${base}/api/rbac`)).status).toBe(401);

    const login = await fetch(`${base}/api/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: 'long-enough' }),
    });
    const cookie = login.headers.get('set-cookie')?.split(';')[0] ?? '';

    const getRes = await fetch(`${base}/api/rbac`, { headers: { cookie } });
    expect(getRes.status).toBe(200);
    const data = await getRes.json();
    expect(data.configuration.mode).toBe('off');
    expect(data.configuration.scopes).toHaveLength(5);

    const putRes = await fetch(`${base}/api/rbac`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({
        revision: 0,
        configuration: { ...data.configuration, mode: 'audit', defaultDailyBudgetUsd: 12 },
      }),
    });
    expect(putRes.status).toBe(200);
    const saved = await putRes.json();
    expect(saved.revision).toBe(1);
    expect(saved.mode).toBe('audit');
    expect(saved.defaultDailyBudgetUsd).toBe(12);

    // 并发旧版本 409
    const conflict = await fetch(`${base}/api/rbac`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ revision: 0, configuration: data.configuration }),
    });
    expect(conflict.status).toBe(409);

    // 非法正则 400
    const bad = await fetch(`${base}/api/rbac`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({
        revision: 1,
        configuration: {
          ...saved,
          scopes: [{ id: 'bad', label: 'bad', enabled: true, intentPatterns: ['('], blockedColumns: [] }],
        },
      }),
    });
    expect(bad.status).toBe(400);
  });
});
