import fs from 'node:fs';
import path from 'node:path';
import { dataDir } from '../paths.js';
import type { Project } from '../projects.js';
import { parseAdhocMarkdown } from '../suggestShortcuts.js';
import {
  RBAC_ROLE_LABELS,
  readRbacConfiguration,
  resolvePrincipal,
  type DataScopeRule,
  type RbacConfiguration,
  type RbacRole,
  type ResolvedPrincipal,
} from './policy.js';

export interface RbacAuditEvent {
  at: string;
  mode: 'audit' | 'enforced';
  outcome: 'denied' | 'shadow-allow' | 'outbox-blocked';
  sender: string;
  role: RbacRole;
  project?: string;
  stage: 'command' | 'project' | 'scope' | 'budget' | 'outbox';
  rule: string;
  excerpt: string;
}

export interface RbacCheckResult {
  allowed: boolean;
  principal: ResolvedPrincipal;
  stage?: RbacAuditEvent['stage'];
  rule?: string;
  userMessage?: string;
  auditWarning?: string;
}

const AUDIT_MAX_LINES = 500;
const AUDIT_KEEP_LINES = 400;
const UTC8_OFFSET_MS = 8 * 3600_000;

const auditFile = (): string => path.join(dataDir(), 'rbac-audit.jsonl');

export function appendRbacAudit(ev: RbacAuditEvent): void {
  try {
    const file = auditFile();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, `${JSON.stringify(ev)}\n`, 'utf-8');
    // 定期轻裁剪，避免审计日志无限膨胀
    const raw = fs.readFileSync(file, 'utf-8');
    const lines = raw.split(/\r?\n/).filter(Boolean);
    if (lines.length > AUDIT_MAX_LINES) {
      fs.writeFileSync(file, `${lines.slice(-AUDIT_KEEP_LINES).join('\n')}\n`, 'utf-8');
    }
  } catch {
    /* 审计写盘失败不阻断主流程 */
  }
}

export function listRbacAudit(limit = 50): RbacAuditEvent[] {
  const file = auditFile();
  if (!fs.existsSync(file)) return [];
  try {
    const lines = fs.readFileSync(file, 'utf-8').split(/\r?\n/).filter(Boolean);
    const out: RbacAuditEvent[] = [];
    for (let i = lines.length - 1; i >= 0 && out.length < limit; i--) {
      try {
        out.push(JSON.parse(lines[i]) as RbacAuditEvent);
      } catch {
        /* 跳过损坏行 */
      }
    }
    return out;
  } catch {
    return [];
  }
}

const OPERATOR_ALLOWED_COMMANDS = new Set([
  'run', 'followup', 'req', 'bug', 'list', 'pool', 'status', 'dashboard', 'help', 'answer', 'unknown',
]);
const VIEWER_ALLOWED_COMMANDS = new Set([
  'list', 'pool', 'status', 'help', 'answer', 'unknown',
]);

/** 第 1 道防线子规则：指令级权限矩阵 */
export function canExecuteCommand(
  role: RbacRole,
  cmdKind: string,
  opts?: { isSlashRun?: boolean; isShortcut?: boolean; isDisplayToggle?: boolean },
): boolean {
  if (role === 'admin') return true;
  if (role === 'developer') return cmdKind !== 'bind' && cmdKind !== 'addproject';
  if (role === 'operator') {
    if (cmdKind === 'run' && opts?.isSlashRun) return false;
    return OPERATOR_ALLOWED_COMMANDS.has(cmdKind);
  }
  // viewer：仅允许查看状态与触发已固化的 0ms 快捷任务 / 展开既有卡片
  if ((cmdKind === 'run' || cmdKind === 'followup') && (opts?.isShortcut || opts?.isDisplayToggle)) return true;
  return VIEWER_ALLOWED_COMMANDS.has(cmdKind);
}

/** 列出当前提问人在目标策略下**未获授权**且已启用的敏感数据域 */
export function getRestrictedScopes(
  principal: ResolvedPrincipal,
  config: RbacConfiguration = readRbacConfiguration(),
): DataScopeRule[] {
  if (config.mode === 'off' || principal.role === 'admin') return [];
  const allowed = new Set(principal.allowedScopes);
  return config.scopes.filter((s) => s.enabled && !allowed.has(s.id));
}

function utc8DayKey(ms: number): string {
  return new Date(ms + UTC8_OFFSET_MS).toISOString().slice(0, 10);
}

/** 统计指定提问人今日（UTC+8）已消耗的交互大模型总成本（USD） */
export function sumTodayRequesterCostUsd(
  sender: string,
  opts: { adhocDir?: string; nowMs?: number } = {},
): number {
  const target = sender?.trim();
  if (!target || target === 'unknown') return 0;
  const dir = opts.adhocDir ?? path.join(dataDir(), 'adhoc');
  const todayKey = utc8DayKey(opts.nowMs ?? Date.now());
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return 0;
  }
  let sum = 0;
  for (const name of names) {
    if (!name.endsWith('.md')) continue;
    // 文件名以 ISO UTC 时间戳开头，跳过明显早于昨日的旧文件提速
    let raw: string;
    try {
      raw = fs.readFileSync(path.join(dir, name), 'utf-8');
    } catch {
      continue;
    }
    const entry = parseAdhocMarkdown(raw, name);
    if (!entry || entry.requester !== target) continue;
    const ts = Date.parse(entry.at);
    if (!Number.isFinite(ts) || utc8DayKey(ts) !== todayKey) continue;
    sum += entry.costUsd;
  }
  return Math.round(sum * 10000) / 10000;
}

function finalizeDeny(
  config: RbacConfiguration,
  principal: ResolvedPrincipal,
  stage: RbacAuditEvent['stage'],
  rule: string,
  excerpt: string,
  userMessage: string,
  projectAlias?: string,
): RbacCheckResult {
  const mode = config.mode === 'enforced' ? 'enforced' : 'audit';
  appendRbacAudit({
    at: new Date().toISOString(),
    mode,
    outcome: mode === 'enforced' ? 'denied' : 'shadow-allow',
    sender: principal.openId,
    role: principal.role,
    ...(projectAlias ? { project: projectAlias } : {}),
    stage,
    rule,
    excerpt: excerpt.replace(/\s+/g, ' ').trim().slice(0, 120),
  });
  if (mode === 'audit') {
    return { allowed: true, principal, stage, rule, auditWarning: userMessage };
  }
  return { allowed: false, principal, stage, rule, userMessage };
}

/** 第 1 道前置确定性硬闸门（0ms / 0 Token）：指令 → 项目 → 敏感数据域 → 单人日预算 */
export function checkRbacPreFlight(params: {
  sender: string;
  cmdKind: string;
  project?: Pick<Project, 'alias' | 'owner'> | null;
  text?: string;
  isSlashRun?: boolean;
  isShortcut?: boolean;
  isDisplayToggle?: boolean;
  nowMs?: number;
  config?: RbacConfiguration;
  adhocDir?: string;
}): RbacCheckResult {
  const config = params.config ?? readRbacConfiguration();
  const principal = resolvePrincipal(params.sender, params.project, config);
  if (config.mode === 'off') return { allowed: true, principal };

  const text = params.text ?? '';
  const projectAlias = params.project?.alias;

  // 1. 指令级鉴权
  if (!canExecuteCommand(principal.role, params.cmdKind, params)) {
    const label = params.isSlashRun ? '/run /<脚本指令>' : `/${params.cmdKind}`;
    return finalizeDeny(
      config,
      principal,
      'command',
      `command:${params.cmdKind}${params.isSlashRun ? ':slash' : ''}`,
      text || label,
      `你的当前角色为「${RBAC_ROLE_LABELS[principal.role]}」，暂未授权执行 \`${label}\` 操作。如需变更权限请联系管理员。`,
      projectAlias,
    );
  }

  // 2. 项目级隔离
  if (projectAlias && Array.isArray(principal.allowedProjects) && !principal.allowedProjects.includes(projectAlias)) {
    return finalizeDeny(
      config,
      principal,
      'project',
      `project:${projectAlias}`,
      text || projectAlias,
      `你的当前账号未授权访问项目 **${projectAlias}**。如需跨项目查询请联系管理员开通。`,
      projectAlias,
    );
  }

  // 3. 敏感数据域前置意图拦截（展示既有卡片不重查数据，免检）
  if (!params.isDisplayToggle && text.trim()) {
    const restricted = getRestrictedScopes(principal, config);
    for (const scope of restricted) {
      const hit = scope.intentPatterns.some((pat) => {
        try { return new RegExp(pat, 'i').test(text); }
        catch { return false; }
      });
      if (hit) {
        return finalizeDeny(
          config,
          principal,
          'scope',
          `scope:${scope.id}`,
          text,
          `该查询涉及受限数据域「**${scope.label}**」，你的当前角色（${RBAC_ROLE_LABELS[principal.role]}）暂未获授权查看。如需临时查询请联系管理员在控制台授权。`,
          projectAlias,
        );
      }
    }
  }

  // 4. 单人日预算检查（仅拦截消耗大模型额度的交互提问，快捷任务与查看命令永远放行）
  const billableCommand = (params.cmdKind === 'run' || params.cmdKind === 'followup')
    && !params.isShortcut
    && !params.isDisplayToggle;
  if (billableCommand && principal.dailyBudgetUsd !== null && principal.dailyBudgetUsd > 0) {
    const spent = sumTodayRequesterCostUsd(principal.openId, { adhocDir: params.adhocDir, nowMs: params.nowMs });
    if (spent >= principal.dailyBudgetUsd) {
      return finalizeDeny(
        config,
        principal,
        'budget',
        `budget:${principal.dailyBudgetUsd.toFixed(2)}`,
        text || 'billable-run',
        `今日 AI 深度排查额度已达上限（今日已用 **$${spent.toFixed(2)}** / 每日限额 **$${principal.dailyBudgetUsd.toFixed(2)}**，明日 00:00 自动恢复）。快捷报表查询与转需求/报故障仍可正常使用；若急需继续排查请联系管理员调整额度。`,
        projectAlias,
      );
    }
  }

  return { allowed: true, principal };
}

/** 第 2 道防线：构造透传至 Agent CLI / 快捷脚本子进程的角色与数据域环境变量 */
export function buildRbacChildEnv(
  principal: ResolvedPrincipal,
  projectAlias?: string,
): Record<string, string> {
  return {
    PIPELINE_REQUESTER_ID: principal.openId,
    PIPELINE_RBAC_ROLE: principal.role,
    PIPELINE_ALLOWED_SCOPES: principal.allowedScopes.join(','),
    ...(projectAlias ? { PIPELINE_RBAC_PROJECT: projectAlias } : {}),
    ...(principal.dbProfile ? { PIPELINE_DB_PROFILE: principal.dbProfile } : {}),
  };
}

/** 第 2 道防线：向提示词注入未授权敏感数据域禁区声明（仅在 enforced 模式下生效） */
export function composeRbacPromptRestriction(
  principal: ResolvedPrincipal,
  config: RbacConfiguration = readRbacConfiguration(),
): string {
  if (config.mode !== 'enforced') return '';
  const restricted = getRestrictedScopes(principal, config);
  if (!restricted.length) return '';
  const items = restricted.map((s) => {
    const cols = s.blockedColumns.length ? `（禁查字段：${s.blockedColumns.join(', ')}）` : '';
    return `${s.label}${cols}`;
  });
  return `【当前提问人数据权限禁区（角色：${RBAC_ROLE_LABELS[principal.role]}）】严禁查询、推断、汇总或在任何输出/导出文件中包含以下未授权数据域内容：${items.join('；')}。若用户问题需要依赖上述字段，请如实说明「该部分数据需要更高权限，请联系管理员授权」。`;
}

/** 第 3 道防线：扫描导出文本是否命中未授权敏感数据域的受限物理列名 */
export function detectRestrictedOutboxContent(
  text: string,
  restrictedScopes: DataScopeRule[],
): { scopeId: string; label: string; column: string } | null {
  if (!text || !restrictedScopes.length) return null;
  for (const scope of restrictedScopes) {
    for (const col of scope.blockedColumns) {
      const escaped = col.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const re = new RegExp(`(?:^|[^a-zA-Z0-9_])${escaped}(?:$|[^a-zA-Z0-9_])`, 'i');
      if (re.test(text)) {
        return { scopeId: scope.id, label: scope.label, column: col };
      }
    }
  }
  return null;
}
