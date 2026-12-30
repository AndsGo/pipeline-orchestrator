import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { writeAdhocRecord } from '../adhocLog.js';
import { collectOutbox } from '../outbox.js';
import {
  buildRbacChildEnv,
  canExecuteCommand,
  checkRbacPreFlight,
  composeRbacPromptRestriction,
  detectRestrictedOutboxContent,
  getRestrictedScopes,
  listRbacAudit,
  sumTodayRequesterCostUsd,
} from '../rbac/guard.js';
import {
  DEFAULT_DATA_SCOPES,
  defaultRbacConfiguration,
  RbacConfigError,
  RbacConflictError,
  readRbacConfiguration,
  resolvePrincipal,
  writeRbacConfiguration,
} from '../rbac/policy.js';
import { filterPipelineEnv } from '../runner.js';

describe('RBAC：提问人级数据权限与可选单人日预算', () => {
  let tmpDir: string;
  let prevDataDir: string | undefined;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pipeline-rbac-'));
    prevDataDir = process.env.PIPELINE_DATA_DIR;
    process.env.PIPELINE_DATA_DIR = tmpDir;
  });

  afterEach(() => {
    if (prevDataDir === undefined) delete process.env.PIPELINE_DATA_DIR;
    else process.env.PIPELINE_DATA_DIR = prevDataDir;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('defaults to mode=off with 5 built-in scopes and enforces optimistic locking & regex validation', () => {
    const def = readRbacConfiguration();
    expect(def.revision).toBe(0);
    expect(def.mode).toBe('off');
    expect(def.defaultRole).toBe('operator');
    expect(def.defaultDailyBudgetUsd).toBeNull();
    expect(def.scopes.map((s) => s.id)).toEqual([
      'finance_cost',
      'fund_settlement',
      'supplier_directory',
      'pii_contact',
      'hr_compensation',
    ]);
    expect(DEFAULT_DATA_SCOPES).toHaveLength(5);

    // Invalid regex rejected with RbacConfigError
    expect(() => writeRbacConfiguration(0, {
      ...def,
      scopes: [{ id: 'bad_scope', label: 'bad', enabled: true, intentPatterns: ['[unclosed'], blockedColumns: [] }],
    })).toThrow(RbacConfigError);

    const saved = writeRbacConfiguration(0, {
      ...def,
      mode: 'enforced',
      defaultDailyBudgetUsd: 10,
      users: [{
        openId: 'ou_buyer_lead',
        name: '采购主管',
        role: 'operator',
        allowedProjects: ['odoo-product'],
        allowedScopes: ['finance_cost'],
        dailyBudgetUsd: 25,
        unlimitedBudget: false,
        enabled: true,
      }],
    });
    expect(saved.revision).toBe(1);
    expect(readRbacConfiguration().mode).toBe('enforced');

    // Stale revision rejected with RbacConflictError
    expect(() => writeRbacConfiguration(0, { ...def, mode: 'audit' })).toThrow(RbacConflictError);
  });

  it('auto-promotes project.owner to developer for that project', () => {
    const cfg = { ...defaultRbacConfiguration(), mode: 'enforced' as const };
    const p = resolvePrincipal('ou_owner_1', { alias: 'odoo-product', owner: 'ou_owner_1' }, cfg);
    expect(p.role).toBe('developer');
    expect(p.source).toBe('project-owner');
    expect(canExecuteCommand(p.role, 'new')).toBe(true);
    expect(canExecuteCommand(p.role, 'bind')).toBe(false);
  });

  it('enforces command matrix, project scoping, 5 sensitive scopes, and shadow audit mode', () => {
    const cfg = writeRbacConfiguration(0, {
      ...defaultRbacConfiguration(),
      mode: 'audit',
      defaultRole: 'operator',
      users: [
        { openId: 'ou_admin', role: 'admin', allowedProjects: '*', allowedScopes: [], enabled: true },
        { openId: 'ou_viewer', role: 'viewer', allowedProjects: '*', allowedScopes: [], enabled: true },
        { openId: 'ou_scoped', role: 'operator', allowedProjects: ['odoo-product'], allowedScopes: ['finance_cost'], enabled: true },
      ],
    });

    // Audit mode logs shadow-allow without blocking
    const shadow = checkRbacPreFlight({ sender: 'ou_unknown', cmdKind: 'new', text: '建单', config: cfg });
    expect(shadow.allowed).toBe(true);
    expect(shadow.auditWarning).toContain('业务运营');
    expect(listRbacAudit(10)[0]).toMatchObject({ mode: 'audit', outcome: 'shadow-allow', stage: 'command' });

    // Switch to enforced
    const enforced = writeRbacConfiguration(cfg.revision, { ...cfg, mode: 'enforced' });

    // Admin passes everything
    expect(checkRbacPreFlight({ sender: 'ou_admin', cmdKind: 'bind', text: '/bind', config: enforced }).allowed).toBe(true);
    expect(checkRbacPreFlight({ sender: 'ou_admin', cmdKind: 'run', text: '查下全部采购价和毛利率', config: enforced }).allowed).toBe(true);

    // Operator blocked on /new and /run /slash, allowed on normal /run and /req
    expect(checkRbacPreFlight({ sender: 'ou_op', cmdKind: 'new', text: '建单', config: enforced }).allowed).toBe(false);
    expect(checkRbacPreFlight({ sender: 'ou_op', cmdKind: 'run', text: '/deploy prod', isSlashRun: true, config: enforced }).allowed).toBe(false);
    expect(checkRbacPreFlight({ sender: 'ou_op', cmdKind: 'run', text: '排查 ALX060816 刊登失败', config: enforced }).allowed).toBe(true);
    expect(checkRbacPreFlight({ sender: 'ou_op', cmdKind: 'req', text: '增加筛选按钮', config: enforced }).allowed).toBe(true);

    // Viewer blocked on free /run, allowed on shortcut and status
    expect(checkRbacPreFlight({ sender: 'ou_viewer', cmdKind: 'run', text: '查下商品', config: enforced }).allowed).toBe(false);
    expect(checkRbacPreFlight({ sender: 'ou_viewer', cmdKind: 'run', text: '店铺发品额度同步', isShortcut: true, config: enforced }).allowed).toBe(true);
    expect(checkRbacPreFlight({ sender: 'ou_viewer', cmdKind: 'status', text: 'OP-1', config: enforced }).allowed).toBe(true);

    // Project boundary
    expect(checkRbacPreFlight({ sender: 'ou_scoped', cmdKind: 'run', project: { alias: 'lakeghost' }, text: '查下订单', config: enforced }).allowed).toBe(false);
    expect(checkRbacPreFlight({ sender: 'ou_scoped', cmdKind: 'run', project: { alias: 'odoo-product' }, text: '查下这个品毛利率', config: enforced }).allowed).toBe(true);
    // Still blocked on non-granted scope (fund_settlement)
    const fundDeny = checkRbacPreFlight({ sender: 'ou_scoped', cmdKind: 'run', project: { alias: 'odoo-product' }, text: '查下店铺可提现余额和收款卡号', config: enforced });
    expect(fundDeny.allowed).toBe(false);
    expect(fundDeny.stage).toBe('scope');
    expect(fundDeny.userMessage).toContain('店铺资金与回款账户');
  });

  it('enforces optional dailyBudgetUsd only on billable LLM runs while keeping shortcuts and views free', () => {
    const nowMs = Date.parse('2026-12-29T10:00:00.000Z');
    writeAdhocRecord({
      at: '2026-12-29T02:00:00.000Z',
      project: 'odoo-product',
      requester: 'ou_heavy',
      command: '复杂分析 1',
      prompt: 'p',
      output: 'ok',
      costUsd: 6.5,
      costStatus: 'reported',
      turns: 12,
      seconds: 90,
      isError: false,
    });
    writeAdhocRecord({
      at: '2026-12-29T04:00:00.000Z',
      project: 'odoo-product',
      requester: 'ou_heavy',
      command: '复杂分析 2',
      prompt: 'p',
      output: 'ok',
      costUsd: 4.0,
      costStatus: 'reported',
      turns: 8,
      seconds: 60,
      isError: false,
    });
    // 昨日记录不计入今日
    writeAdhocRecord({
      at: '2026-12-28T04:00:00.000Z',
      project: 'odoo-product',
      requester: 'ou_heavy',
      command: '昨日查询',
      prompt: 'p',
      output: 'ok',
      costUsd: 50,
      costStatus: 'reported',
      turns: 10,
      seconds: 60,
      isError: false,
    });

    expect(sumTodayRequesterCostUsd('ou_heavy', { nowMs })).toBe(10.5);

    const cfg = writeRbacConfiguration(0, {
      ...defaultRbacConfiguration(),
      mode: 'enforced',
      defaultDailyBudgetUsd: 10,
      users: [
        { openId: 'ou_unlimited', role: 'operator', allowedProjects: '*', allowedScopes: [], unlimitedBudget: true, enabled: true },
      ],
    });

    // Hit daily limit -> blocked on billable /run & followup
    const blocked = checkRbacPreFlight({ sender: 'ou_heavy', cmdKind: 'run', text: '再查一次', nowMs, config: cfg });
    expect(blocked.allowed).toBe(false);
    expect(blocked.stage).toBe('budget');
    expect(blocked.userMessage).toContain('$10.50');
    expect(blocked.userMessage).toContain('$10.00');

    // Free operations remain unblocked!
    expect(checkRbacPreFlight({ sender: 'ou_heavy', cmdKind: 'run', text: '店铺发品额度同步', isShortcut: true, nowMs, config: cfg }).allowed).toBe(true);
    expect(checkRbacPreFlight({ sender: 'ou_heavy', cmdKind: 'followup', text: '展开依据', isDisplayToggle: true, nowMs, config: cfg }).allowed).toBe(true);
    expect(checkRbacPreFlight({ sender: 'ou_heavy', cmdKind: 'list', text: '/list', nowMs, config: cfg }).allowed).toBe(true);

    // Unlimited user bypasses global limit
    expect(checkRbacPreFlight({ sender: 'ou_unlimited', cmdKind: 'run', text: '查下商品', nowMs, config: cfg }).allowed).toBe(true);
  });

  it('injects strictly filtered PIPELINE_* env, prompt restrictions, and blocks restricted columns in outbox', () => {
    const cfg = writeRbacConfiguration(0, {
      ...defaultRbacConfiguration(),
      mode: 'enforced',
      defaultDbProfile: 'readonly_public',
    });
    const op = resolvePrincipal('ou_op', { alias: 'odoo-product' }, cfg);
    const childEnv = buildRbacChildEnv(op, 'odoo-product');
    expect(childEnv).toEqual({
      PIPELINE_REQUESTER_ID: 'ou_op',
      PIPELINE_RBAC_ROLE: 'operator',
      PIPELINE_ALLOWED_SCOPES: '',
      PIPELINE_RBAC_PROJECT: 'odoo-product',
      PIPELINE_DB_PROFILE: 'readonly_public',
    });
    expect(filterPipelineEnv({ ...childEnv, PATH: '/evil', ANTHROPIC_API_KEY: 'steal' })).toEqual(childEnv);

    const restriction = composeRbacPromptRestriction(op, cfg);
    expect(restriction).toContain('【当前提问人数据权限禁区');
    expect(restriction).toContain('standard_price');
    expect(restriction).toContain('bank_account');

    const restricted = getRestrictedScopes(op, cfg);
    expect(detectRestrictedOutboxContent('spu,standard_price,qty\nA,10,5', restricted)).toMatchObject({
      scopeId: 'finance_cost',
      column: 'standard_price',
    });

    const box = path.join(tmpDir, 'outbox');
    fs.mkdirSync(box, { recursive: true });
    fs.writeFileSync(path.join(box, 'ok.csv'), 'spu,title,qty\nALX1,太阳能板,10\n');
    fs.writeFileSync(path.join(box, 'leak_cost.csv'), 'spu,standard_price\nALX1,9.99\n');

    const col = collectOutbox(box, { restrictedScopes: restricted });
    expect(col.files.map((f) => path.basename(f))).toEqual(['ok.csv']);
    expect(col.blocked).toEqual(['leak_cost.csv（命中受限数据域「采购成本与毛利」字段 standard_price）']);
  });
});
