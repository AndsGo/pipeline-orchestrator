import fs from 'node:fs';
import path from 'node:path';
import { withOutputLock, writeOutputJson } from '../output/configuration.js';
import { dataDir } from '../paths.js';
import type { Project } from '../projects.js';

export type RbacMode = 'off' | 'audit' | 'enforced';
export type RbacRole = 'admin' | 'developer' | 'operator' | 'viewer';

export const RBAC_MODES: readonly RbacMode[] = ['off', 'audit', 'enforced'];
export const RBAC_ROLES: readonly RbacRole[] = ['admin', 'developer', 'operator', 'viewer'];

export const RBAC_ROLE_LABELS: Record<RbacRole, string> = {
  admin: '管理员（全权限）',
  developer: '研发 / 项目负责人',
  operator: '业务运营',
  viewer: '受限访客',
};

export interface DataScopeRule {
  id: string;
  label: string;
  description?: string;
  enabled: boolean;
  /** 前置意图拦截正则字符串（不区分大小写） */
  intentPatterns: string[];
  /** 后置出件箱/导出文件受限字段列名（词边界不区分大小写） */
  blockedColumns: string[];
  /** 可选数据库账号/Profile 标识，透传至子进程环境变量 */
  dbProfile?: string;
}

export interface RbacUserRule {
  openId: string;
  name?: string;
  role: RbacRole;
  /** '*' 表示允许全部项目；数组表示仅限指定项目别名 */
  allowedProjects: '*' | string[];
  /** 特批放行的敏感数据域 ID 列表（admin 自动放行全部） */
  allowedScopes: string[];
  /** 单人每日大模型预算上限（USD）；null/undefined 表示跟随全局默认 */
  dailyBudgetUsd?: number | null;
  /** 明确不限额（覆盖全局默认日限额） */
  unlimitedBudget?: boolean;
  /** 可选角色专属 DB Profile 覆盖 */
  dbProfile?: string;
  enabled: boolean;
}

export interface RbacConfiguration {
  revision: number;
  updatedAt: string;
  mode: RbacMode;
  defaultRole: RbacRole;
  /** 全局默认单人日预算上限（USD）；null 表示不限额 */
  defaultDailyBudgetUsd: number | null;
  defaultDbProfile?: string;
  scopes: DataScopeRule[];
  users: RbacUserRule[];
}

export interface ResolvedPrincipal {
  openId: string;
  name?: string;
  role: RbacRole;
  source: 'user' | 'project-owner' | 'default';
  allowedProjects: '*' | string[];
  allowedScopes: string[];
  /** null 表示不限额 */
  dailyBudgetUsd: number | null;
  dbProfile?: string;
}

export class RbacConfigError extends Error {
  readonly code = 'RBAC_CONFIG';
}

export class RbacConflictError extends Error {
  readonly code = 'RBAC_CONFLICT';
}

const SCOPE_ID_RE = /^[a-z][a-z0-9_-]{1,47}$/i;
const DB_PROFILE_RE = /^[a-zA-Z0-9_.-]{1,64}$/;

export const DEFAULT_DATA_SCOPES: readonly DataScopeRule[] = [
  {
    id: 'finance_cost',
    label: '采购成本与毛利',
    description: '采购单价、供货底价、头程运费成本、毛利/净利与常见 ERP 成本字段',
    enabled: true,
    intentPatterns: ['采购价|供货价|进货价|拿货价|底价|成本价|头程成本|毛利率?|净利率?|利润明细'],
    blockedColumns: ['standard_price', 'cost_price', 'purchase_price', 'supplier_price', 'gross_profit', 'profit_margin', 'landed_cost'],
  },
  {
    id: 'fund_settlement',
    label: '店铺资金与回款账户',
    description: '店铺可提现余额、放款账单、收款银行卡与 Payoneer / 万里汇账号明细',
    enabled: true,
    intentPatterns: ['可提现余额|提现账户|回款账户|放款账单|收款卡号|银行账号|万里汇|payoneer|结汇明细'],
    blockedColumns: ['bank_account', 'payout_account', 'withdraw_balance', 'settlement_account', 'iban', 'payoneer_id'],
  },
  {
    id: 'supplier_directory',
    label: '核心供应商名录与寻源',
    description: '核心工厂清单、1688 供货链接、寻源底表与返点协议',
    enabled: true,
    intentPatterns: ['供应商名录|全部供应商|工厂名单|1688供货链接|寻源底表|返点协议|核心工厂'],
    blockedColumns: ['supplier_url', 'source_1688_url', 'rebate_rate', 'factory_contact', 'vendor_secret'],
  },
  {
    id: 'pii_contact',
    label: '买家与供应商隐私联系方式',
    description: '买家/收件人手机号、私人邮箱、详细收货门牌与老板私人电话',
    enabled: true,
    intentPatterns: ['买家手机号|客户手机号|收件人电话|私人邮箱|详细门牌地址|老板电话|实名身份证'],
    blockedColumns: ['buyer_phone', 'recipient_phone', 'customer_email', 'id_card_no', 'mobile_number'],
  },
  {
    id: 'hr_compensation',
    label: '薪资与人事绩效',
    description: '工资表、底薪、提成核算、年终奖与绩效系数底表',
    enabled: true,
    intentPatterns: ['工资表|薪资明细|底薪|提成核算|年终奖|绩效系数|社保公积金'],
    blockedColumns: ['base_salary', 'bonus_amount', 'commission_detail', 'payroll_total', 'kpi_score'],
  },
];

export function defaultRbacConfiguration(): RbacConfiguration {
  return {
    revision: 0,
    updatedAt: '',
    mode: 'off',
    defaultRole: 'operator',
    defaultDailyBudgetUsd: null,
    scopes: DEFAULT_DATA_SCOPES.map((s) => ({
      ...s,
      intentPatterns: [...s.intentPatterns],
      blockedColumns: [...s.blockedColumns],
    })),
    users: [],
  };
}

const configFile = (): string => path.join(dataDir(), 'rbac.json');
let cache: { file: string; mtimeMs: number; value: RbacConfiguration } | null = null;

function isPositiveFiniteOrNull(v: unknown): v is number | null {
  if (v === null) return true;
  return typeof v === 'number' && Number.isFinite(v) && v > 0;
}

function asNonEmptyStringArray(v: unknown, field: string): string[] {
  if (!Array.isArray(v)) throw new RbacConfigError(`${field} 必须为字符串数组`);
  return v.map((item) => {
    if (typeof item !== 'string' || !item.trim()) throw new RbacConfigError(`${field} 不能包含空项`);
    return item.trim();
  });
}

export function validateRbacConfiguration(input: unknown): Omit<RbacConfiguration, 'revision' | 'updatedAt'> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new RbacConfigError('权限配置必须为 JSON 对象');
  }
  const obj = input as Record<string, unknown>;
  if (typeof obj.mode !== 'string' || !RBAC_MODES.includes(obj.mode as RbacMode)) {
    throw new RbacConfigError('mode 必须是 off / audit / enforced');
  }
  if (typeof obj.defaultRole !== 'string' || !RBAC_ROLES.includes(obj.defaultRole as RbacRole)) {
    throw new RbacConfigError('defaultRole 必须是 admin / developer / operator / viewer');
  }
  const defaultDailyBudgetUsd = obj.defaultDailyBudgetUsd === undefined || obj.defaultDailyBudgetUsd === null || obj.defaultDailyBudgetUsd === ''
    ? null
    : Number(obj.defaultDailyBudgetUsd);
  if (!isPositiveFiniteOrNull(defaultDailyBudgetUsd)) {
    throw new RbacConfigError('默认单人日预算必须留空或填写大于 0 的数字');
  }
  const defaultDbProfile = typeof obj.defaultDbProfile === 'string' && obj.defaultDbProfile.trim()
    ? obj.defaultDbProfile.trim()
    : undefined;
  if (defaultDbProfile && !DB_PROFILE_RE.test(defaultDbProfile)) {
    throw new RbacConfigError('defaultDbProfile 格式不合法');
  }

  if (!Array.isArray(obj.scopes)) throw new RbacConfigError('scopes 必须为数组');
  const seenScopeIds = new Set<string>();
  const scopes: DataScopeRule[] = obj.scopes.map((raw, idx) => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new RbacConfigError(`scopes[${idx}] 必须为对象`);
    const s = raw as Record<string, unknown>;
    const id = typeof s.id === 'string' ? s.id.trim() : '';
    if (!SCOPE_ID_RE.test(id)) throw new RbacConfigError(`敏感数据域 ID 不合法：${id}`);
    if (seenScopeIds.has(id)) throw new RbacConfigError(`敏感数据域 ID 重复：${id}`);
    seenScopeIds.add(id);
    const label = typeof s.label === 'string' && s.label.trim() ? s.label.trim() : '';
    if (!label) throw new RbacConfigError(`敏感数据域 ${id} 缺少名称`);
    const intentPatterns = asNonEmptyStringArray(s.intentPatterns ?? [], `敏感数据域 ${id} intentPatterns`);
    for (const pat of intentPatterns) {
      try { new RegExp(pat, 'i'); }
      catch (e) { throw new RbacConfigError(`敏感数据域 ${id} 的意图正则不合法（${pat}）：${(e as Error).message}`); }
    }
    const blockedColumns = asNonEmptyStringArray(s.blockedColumns ?? [], `敏感数据域 ${id} blockedColumns`);
    const dbProfile = typeof s.dbProfile === 'string' && s.dbProfile.trim() ? s.dbProfile.trim() : undefined;
    if (dbProfile && !DB_PROFILE_RE.test(dbProfile)) {
      throw new RbacConfigError(`敏感数据域 ${id} 的 dbProfile 格式不合法`);
    }
    return {
      id,
      label,
      ...(typeof s.description === 'string' && s.description.trim() ? { description: s.description.trim() } : {}),
      enabled: s.enabled !== false,
      intentPatterns,
      blockedColumns,
      ...(dbProfile ? { dbProfile } : {}),
    };
  });

  if (!Array.isArray(obj.users)) throw new RbacConfigError('users 必须为数组');
  const seenOpenIds = new Set<string>();
  const users: RbacUserRule[] = obj.users.map((raw, idx) => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new RbacConfigError(`users[${idx}] 必须为对象`);
    const u = raw as Record<string, unknown>;
    const openId = typeof u.openId === 'string' ? u.openId.trim() : '';
    if (!openId) throw new RbacConfigError(`users[${idx}] 缺少 openId`);
    if (seenOpenIds.has(openId)) throw new RbacConfigError(`成员 openId 重复：${openId}`);
    seenOpenIds.add(openId);
    if (typeof u.role !== 'string' || !RBAC_ROLES.includes(u.role as RbacRole)) {
      throw new RbacConfigError(`成员 ${openId} 的角色不合法`);
    }
    let allowedProjects: '*' | string[] = '*';
    if (u.allowedProjects !== undefined && u.allowedProjects !== '*') {
      allowedProjects = asNonEmptyStringArray(u.allowedProjects, `成员 ${openId} allowedProjects`);
    }
    const allowedScopes = u.allowedScopes === undefined
      ? []
      : asNonEmptyStringArray(u.allowedScopes, `成员 ${openId} allowedScopes`);
    const rawBudget = u.dailyBudgetUsd;
    const dailyBudgetUsd = rawBudget === undefined || rawBudget === null || rawBudget === ''
      ? null
      : Number(rawBudget);
    if (!isPositiveFiniteOrNull(dailyBudgetUsd)) {
      throw new RbacConfigError(`成员 ${openId} 的日预算必须留空或填写大于 0 的数字`);
    }
    const dbProfile = typeof u.dbProfile === 'string' && u.dbProfile.trim() ? u.dbProfile.trim() : undefined;
    if (dbProfile && !DB_PROFILE_RE.test(dbProfile)) {
      throw new RbacConfigError(`成员 ${openId} 的 dbProfile 格式不合法`);
    }
    return {
      openId,
      ...(typeof u.name === 'string' && u.name.trim() ? { name: u.name.trim() } : {}),
      role: u.role as RbacRole,
      allowedProjects,
      allowedScopes: [...new Set(allowedScopes)],
      dailyBudgetUsd,
      unlimitedBudget: u.unlimitedBudget === true,
      ...(dbProfile ? { dbProfile } : {}),
      enabled: u.enabled !== false,
    };
  });

  return {
    mode: obj.mode as RbacMode,
    defaultRole: obj.defaultRole as RbacRole,
    defaultDailyBudgetUsd,
    ...(defaultDbProfile ? { defaultDbProfile } : {}),
    scopes,
    users,
  };
}

/** 按 mtime 热读取 data/rbac.json；文件不存在时返回安全默认（mode=off + 5 组内置模板） */
export function readRbacConfiguration(): RbacConfiguration {
  const file = configFile();
  let st: fs.Stats;
  try {
    st = fs.statSync(file);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      cache = null;
      return defaultRbacConfiguration();
    }
    throw err;
  }
  if (cache && cache.file === file && cache.mtimeMs === st.mtimeMs) {
    return structuredClone(cache.value);
  }
  const raw = JSON.parse(fs.readFileSync(file, 'utf-8')) as RbacConfiguration;
  const validated = validateRbacConfiguration(raw);
  const value: RbacConfiguration = {
    revision: Number.isSafeInteger(raw.revision) && raw.revision >= 0 ? raw.revision : 0,
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : '',
    ...validated,
  };
  cache = { file, mtimeMs: st.mtimeMs, value };
  return structuredClone(value);
}

/** 乐观锁原子写入 data/rbac.json（保存后 daemon 下一次请求秒级自动热生效） */
export function writeRbacConfiguration(expectedRevision: number, nextInput: unknown): RbacConfiguration {
  if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0) {
    throw new RbacConfigError('revision 不合法');
  }
  const validated = validateRbacConfiguration(nextInput);
  const file = configFile();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  return withOutputLock(`${file}.lock`, () => {
    const current = readRbacConfiguration();
    if (current.revision !== expectedRevision) {
      throw new RbacConflictError('权限配置已被其他窗口修改，请刷新后重试');
    }
    const next: RbacConfiguration = {
      revision: current.revision + 1,
      updatedAt: new Date().toISOString(),
      ...validated,
    };
    writeOutputJson(file, next);
    cache = null;
    return readRbacConfiguration();
  });
}

const ROLE_RANK: Record<RbacRole, number> = {
  viewer: 0,
  operator: 1,
  developer: 2,
  admin: 3,
};

/** 解析提问人在当前项目下的有效角色、项目边界、敏感数据域与日预算上限 */
export function resolvePrincipal(
  sender: string,
  project?: Pick<Project, 'alias' | 'owner'> | null,
  config: RbacConfiguration = readRbacConfiguration(),
): ResolvedPrincipal {
  const openId = sender?.trim() || 'unknown';
  const entry = config.users.find((u) => u.enabled !== false && u.openId === openId);
  const isProjectOwner = Boolean(project?.owner && project.owner === openId);

  if (entry) {
    let role: RbacRole = entry.role;
    let allowedProjects: '*' | string[] = entry.allowedProjects;
    let source: ResolvedPrincipal['source'] = 'user';
    if (isProjectOwner && ROLE_RANK[role] < ROLE_RANK.developer) {
      role = 'developer';
      source = 'project-owner';
      if (Array.isArray(allowedProjects) && project?.alias && !allowedProjects.includes(project.alias)) {
        allowedProjects = [...allowedProjects, project.alias];
      }
    }
    const dailyBudgetUsd = entry.unlimitedBudget || role === 'admin'
      ? null
      : (entry.dailyBudgetUsd ?? config.defaultDailyBudgetUsd ?? null);
    return {
      openId,
      name: entry.name,
      role,
      source,
      allowedProjects,
      allowedScopes: role === 'admin' ? config.scopes.map((s) => s.id) : entry.allowedScopes,
      dailyBudgetUsd,
      dbProfile: entry.dbProfile ?? config.defaultDbProfile,
    };
  }

  if (isProjectOwner) {
    return {
      openId,
      role: 'developer',
      source: 'project-owner',
      allowedProjects: '*',
      allowedScopes: [],
      dailyBudgetUsd: config.defaultDailyBudgetUsd,
      dbProfile: config.defaultDbProfile,
    };
  }

  return {
    openId,
    role: config.defaultRole,
    source: 'default',
    allowedProjects: '*',
    allowedScopes: config.defaultRole === 'admin' ? config.scopes.map((s) => s.id) : [],
    dailyBudgetUsd: config.defaultRole === 'admin' ? null : config.defaultDailyBudgetUsd,
    dbProfile: config.defaultDbProfile,
  };
}
