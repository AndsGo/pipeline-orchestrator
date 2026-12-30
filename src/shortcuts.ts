import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { writeAdhocRecord } from './adhocLog.js';
import { asksToCreateReq, asksToCreateTicket } from './commands.js';
import type { DaemonContext } from './daemon/context.js';
import { freezeExecution, type ExecutionSnapshot } from './engine/configuration.js';
import { engineFor } from './engine/index.js';
import { MAX_EXPORT_SHEETS, type SheetRef } from './feishu/sheet.js';
import { atText, isFeishuUserOpenId } from './feishu/card.js';
import { readLastRunFor, rememberRunCard, saveLastRunFor, stripQuote, type LastRun, withRound } from './followup.js';
import { collectOutbox, outboxDir } from './outbox.js';
import { resolveOutput } from './output/configuration.js';
import { composeOutputInstructions, fallbackOutputResponse, parseOutputResponse } from './output/presentation.js';
import { createOutputRecord, renderOutput, type OutputDraft } from './output/records.js';
import { dataDir, removeFile } from './paths.js';
import { type ChatRef, chatIdOf, rootIdOf } from './ports.js';
import type { Project } from './projects.js';
import { appendRbacAudit, buildRbacChildEnv, getRestrictedScopes } from './rbac/guard.js';
import { readRbacConfiguration, resolvePrincipal } from './rbac/policy.js';
import { applyCleanup, runSheetWorker } from './sheetWriteback.js';
import { getThread, readThreads, rememberThreadRun } from './threads.js';

const execFileAsync = promisify(execFile);

/**
 * 通用项目快捷任务底座（高频 `/run` 毕业协议）：
 * - 业务脚本与触发清单定义在目标项目仓库 `docs/pipeline/shortcuts.json`；
 * - 编排器只负责：热发现、前置匹配、定时触发去重、导出在线表基线页、拉起脚本（或单轮无工具解读）、写回飞书在线表与发送单张业务卡片；
 * - 编排器本身不包含任何具体项目的数据库表名、SQL 或业务计算公式。
 */

export interface ShortcutSpec {
  id: string;
  title: string;
  match: string | string[];
  exclude?: string | string[];
  command: string[];
  /** 是否自动导出与写回会话绑定的飞书在线表（默认 true） */
  useSheet?: boolean;
  /** 首次从既有话题记录继承在线表时的匹配正则（可选） */
  sheetSeedPattern?: string;
  /** 工作日（周一至周五 UTC+8）自动执行时点，如 "09:30,14:30,17:00" */
  schedule?: string;
  /** 脚本超时秒数（默认 30，上限 300） */
  timeoutSec?: number;
  enabled?: boolean;
}

export interface DirectShortcutResult {
  mode?: 'direct';
  title?: string;
  summary: string;
  detail: string;
  risks?: string[];
  actions?: string[];
  evidence?: string[];
  handoff?: string;
}

export interface InterpretShortcutResult {
  mode: 'interpret';
  title?: string;
  facts: string;
  instruction?: string;
  handoff?: string;
}

export type ShortcutScriptOutput = DirectShortcutResult | InterpretShortcutResult;

export interface ShortcutRuntimeState {
  sheet?: SheetRef;
  chatId?: string;
  rootId?: string;
  lastScheduledSlot?: string;
  updatedAt: string;
}

export type ShortcutsStateMap = Record<string, ShortcutRuntimeState>;

const SHORTCUT_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/i;
const manifestCache = new Map<string, { mtimeMs: number; specs: ShortcutSpec[] }>();

const stateFile = (): string => path.join(dataDir(), 'shortcuts-state.json');
const shortcutKey = (projectAlias: string, id: string): string => `${projectAlias}/${id}`;

export function shortcutManifestPath(repo: string): string {
  return path.join(repo, 'docs', 'pipeline', 'shortcuts.json');
}

function toStringArray(v: unknown): string[] | null {
  if (typeof v === 'string' && v.trim()) return [v.trim()];
  if (Array.isArray(v) && v.length > 0 && v.every((x) => typeof x === 'string' && !!x.trim())) {
    return v.map((x) => (x as string).trim());
  }
  return null;
}

export function parseShortcutsManifest(raw: string): ShortcutSpec[] {
  const parsed = JSON.parse(raw) as { shortcuts?: unknown };
  if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.shortcuts)) {
    throw new Error('shortcuts.json 必须包含 shortcuts 数组');
  }
  const seen = new Set<string>();
  const specs: ShortcutSpec[] = [];
  for (const item of parsed.shortcuts) {
    if (!item || typeof item !== 'object') throw new Error('shortcut 条目必须为对象');
    const c = item as Record<string, unknown>;
    const id = typeof c.id === 'string' ? c.id.trim() : '';
    if (!SHORTCUT_ID_RE.test(id)) throw new Error(`shortcut id 不合法：${id}`);
    if (seen.has(id)) throw new Error(`shortcut id 重复：${id}`);
    seen.add(id);
    const title = typeof c.title === 'string' && c.title.trim() ? c.title.trim() : '';
    if (!title) throw new Error(`shortcut ${id} 缺少 title`);
    const match = toStringArray(c.match);
    if (!match) throw new Error(`shortcut ${id} 缺少有效 match 正则`);
    // 预编译验证正则合法性
    for (const pat of match) new RegExp(pat, 'i');
    const exclude = c.exclude !== undefined ? toStringArray(c.exclude) : undefined;
    if (c.exclude !== undefined && !exclude) throw new Error(`shortcut ${id} 的 exclude 格式不合法`);
    if (exclude) for (const pat of exclude) new RegExp(pat, 'i');
    const cmd = toStringArray(c.command);
    if (!cmd) throw new Error(`shortcut ${id} 缺少有效 command 数组`);
    if (c.sheetSeedPattern !== undefined && (typeof c.sheetSeedPattern !== 'string' || !c.sheetSeedPattern.trim())) {
      throw new Error(`shortcut ${id} 的 sheetSeedPattern 不合法`);
    }
    if (typeof c.sheetSeedPattern === 'string') new RegExp(c.sheetSeedPattern, 'i');
    const timeoutSec = c.timeoutSec !== undefined ? Number(c.timeoutSec) : undefined;
    if (timeoutSec !== undefined && (!Number.isFinite(timeoutSec) || timeoutSec <= 0 || timeoutSec > 300)) {
      throw new Error(`shortcut ${id} 的 timeoutSec 须在 1~300 之间`);
    }
    specs.push({
      id,
      title,
      match,
      ...(exclude ? { exclude } : {}),
      command: cmd,
      useSheet: c.useSheet === undefined ? true : Boolean(c.useSheet),
      ...(typeof c.sheetSeedPattern === 'string' ? { sheetSeedPattern: c.sheetSeedPattern.trim() } : {}),
      ...(typeof c.schedule === 'string' && c.schedule.trim() ? { schedule: c.schedule.trim() } : {}),
      ...(timeoutSec !== undefined ? { timeoutSec } : {}),
      enabled: c.enabled === undefined ? true : Boolean(c.enabled),
    });
  }
  return specs;
}

/** 按 mtime 热读取目标项目 docs/pipeline/shortcuts.json；无清单时返回空数组 */
export function loadProjectShortcuts(repo: string): ShortcutSpec[] {
  const file = shortcutManifestPath(repo);
  let stat: fs.Stats;
  try {
    stat = fs.statSync(file);
  } catch {
    manifestCache.delete(file);
    return [];
  }
  const hit = manifestCache.get(file);
  if (hit && hit.mtimeMs === stat.mtimeMs) return hit.specs;
  try {
    const specs = parseShortcutsManifest(fs.readFileSync(file, 'utf-8'));
    manifestCache.set(file, { mtimeMs: stat.mtimeMs, specs });
    return specs;
  } catch (e) {
    console.warn(`[shortcuts] 读取 ${file} 失败，已跳过：${(e as Error).message}`);
    return [];
  }
}

/** 检查全局/单项热开关（PIPELINE_SHORTCUTS 支持 "off" 或 "off:proj/id,id2"） */
export function isShortcutEnabled(projectAlias: string, spec: ShortcutSpec, env: NodeJS.ProcessEnv = process.env): boolean {
  if (spec.enabled === false) return false;
  const raw = env.PIPELINE_SHORTCUTS?.trim();
  if (!raw) return true;
  if (/^(?:off|none|false|0)$/i.test(raw)) return false;
  const m = /^off\s*:\s*(.+)$/i.exec(raw);
  if (m) {
    const disabled = new Set(m[1].split(/[，,;\s]+/).map((s) => s.trim().toLowerCase()).filter(Boolean));
    const full = shortcutKey(projectAlias, spec.id).toLowerCase();
    if (disabled.has(full) || disabled.has(spec.id.toLowerCase())) return false;
  }
  return true;
}

export function matchesShortcut(spec: ShortcutSpec, rawText: string): boolean {
  const cleaned = stripQuote(rawText).replace(/^\/(?:run|re)\s+/i, '').trim();
  if (!cleaned || cleaned.startsWith('/')) return false;
  if (asksToCreateReq(cleaned) || asksToCreateTicket(cleaned)) return false;
  const patterns = Array.isArray(spec.match) ? spec.match : [spec.match];
  if (!patterns.some((p) => new RegExp(p, 'i').test(cleaned))) return false;
  const excludes = spec.exclude ? (Array.isArray(spec.exclude) ? spec.exclude : [spec.exclude]) : [];
  if (excludes.some((p) => new RegExp(p, 'i').test(cleaned))) return false;
  return true;
}

/** 在指定项目内匹配快捷任务 */
export function findProjectShortcut(project: Project, rawText: string, env: NodeJS.ProcessEnv = process.env): ShortcutSpec | null {
  for (const spec of loadProjectShortcuts(project.repo)) {
    if (!isShortcutEnabled(project.alias, spec, env)) continue;
    if (matchesShortcut(spec, rawText)) return spec;
  }
  return null;
}

/** 在候选项目列表中查找唯一或首选命中的快捷任务（供 daemon 消息入口跳过模型意图分类） */
export function findMatchingShortcut(
  projects: Project[],
  rawText: string,
  preferredAlias?: string,
  env: NodeJS.ProcessEnv = process.env,
): { project: Project; spec: ShortcutSpec } | null {
  const ordered = preferredAlias
    ? [
        ...projects.filter((p) => p.alias === preferredAlias),
        ...projects.filter((p) => p.alias !== preferredAlias),
      ]
    : projects;
  for (const project of ordered) {
    const spec = findProjectShortcut(project, rawText, env);
    if (spec) return { project, spec };
  }
  return null;
}

export function parseShortcutOutput(stdout: string): ShortcutScriptOutput {
  const trimmed = stdout.trim();
  if (!trimmed) throw new Error('快捷脚本未输出内容');
  const lines = trimmed.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  let value: unknown;
  try {
    value = JSON.parse(trimmed);
  } catch {
    value = JSON.parse(lines[lines.length - 1]);
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('快捷脚本输出必须为 JSON 对象');
  }
  const obj = value as Record<string, unknown>;
  if (obj.mode === 'interpret') {
    if (typeof obj.facts !== 'string' || !obj.facts.trim()) throw new Error('interpret 模式必须提供非空 facts 字符串');
    return {
      mode: 'interpret',
      ...(typeof obj.title === 'string' && obj.title.trim() ? { title: obj.title.trim() } : {}),
      facts: obj.facts.trim(),
      ...(typeof obj.instruction === 'string' && obj.instruction.trim() ? { instruction: obj.instruction.trim() } : {}),
      ...(typeof obj.handoff === 'string' && obj.handoff.trim() ? { handoff: obj.handoff.trim() } : {}),
    };
  }
  if (obj.mode !== undefined && obj.mode !== 'direct') {
    throw new Error(`不支持的快捷脚本 mode：${String(obj.mode)}`);
  }
  if (typeof obj.summary !== 'string' || !obj.summary.trim() || typeof obj.detail !== 'string' || !obj.detail.trim()) {
    throw new Error('direct 模式必须提供非空 summary 与 detail 字符串');
  }
  const arr = (k: string): string[] => {
    if (obj[k] === undefined) return [];
    if (!Array.isArray(obj[k]) || !(obj[k] as unknown[]).every((x) => typeof x === 'string' && !!x.trim())) {
      throw new Error(`字段 ${k} 必须为非空字符串数组`);
    }
    return (obj[k] as string[]).map((x) => x.trim());
  };
  return {
    mode: 'direct',
    ...(typeof obj.title === 'string' && obj.title.trim() ? { title: obj.title.trim() } : {}),
    summary: obj.summary.trim(),
    detail: obj.detail.trim(),
    risks: arr('risks'),
    actions: arr('actions'),
    evidence: arr('evidence'),
    ...(typeof obj.handoff === 'string' && obj.handoff.trim() ? { handoff: obj.handoff.trim() } : {}),
  };
}

function readAllStates(): ShortcutsStateMap {
  try {
    const v = JSON.parse(fs.readFileSync(stateFile(), 'utf-8')) as ShortcutsStateMap;
    return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
  } catch {
    return {};
  }
}

function writeAllStates(map: ShortcutsStateMap): void {
  fs.mkdirSync(path.dirname(stateFile()), { recursive: true });
  const tmp = `${stateFile()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(map, null, 2), 'utf-8');
  fs.renameSync(tmp, stateFile());
}

export function readShortcutState(projectAlias: string, spec: ShortcutSpec): ShortcutRuntimeState | null {
  const key = shortcutKey(projectAlias, spec.id);
  const existing = readAllStates()[key];
  if (existing) return existing;
  if (!spec.sheetSeedPattern) return null;
  const re = new RegExp(spec.sheetSeedPattern, 'i');
  let best: { rootId: string; chatId: string; sheet?: SheetRef; lastAt: string } | null = null;
  for (const [rootId, rec] of Object.entries(readThreads())) {
    if (rec.project !== projectAlias || !rec.run?.sheet) continue;
    if (!re.test(rec.run.command) && !re.test(rec.run.sheet.title ?? '')) continue;
    if (!best || rec.lastAt > best.lastAt) {
      best = { rootId, chatId: rec.chatId, sheet: rec.run.sheet, lastAt: rec.lastAt };
    }
  }
  return best ? { sheet: best.sheet, chatId: best.chatId, rootId: best.rootId, updatedAt: best.lastAt } : null;
}

export function updateShortcutState(projectAlias: string, id: string, next: ShortcutRuntimeState): void {
  const all = readAllStates();
  all[shortcutKey(projectAlias, id)] = next;
  writeAllStates(all);
}

function resolveCommandArgs(repo: string, cmd: string[]): { bin: string; args: string[] } {
  const [first, ...rest] = cmd;
  const resolveRel = (token: string): string => {
    if (token.startsWith('-') || path.isAbsolute(token)) return token;
    const candidate = path.join(repo, token);
    return fs.existsSync(candidate) ? candidate : token;
  };
  const bin = !path.isAbsolute(first) && fs.existsSync(path.join(repo, first)) ? path.join(repo, first) : first;
  return { bin, args: rest.map(resolveRel) };
}

export async function runShortcutCommand(
  project: Project,
  spec: ShortcutSpec,
  envVars: Record<string, string>,
  env: NodeJS.ProcessEnv = process.env,
): Promise<ShortcutScriptOutput> {
  const { bin, args } = resolveCommandArgs(project.repo, spec.command);
  const timeout = Math.min(300, Math.max(1, spec.timeoutSec ?? 30)) * 1000;
  const { stdout } = await execFileAsync(bin, args, {
    cwd: project.repo,
    timeout,
    maxBuffer: 10 * 1024 * 1024,
    env: { ...env, ...envVars, PYTHONIOENCODING: 'utf-8' },
  });
  return parseShortcutOutput(stdout);
}

export async function executeShortcut(
  ctx: DaemonContext,
  project: Project,
  spec: ShortcutSpec,
  opts: {
    commandText: string;
    chat?: ChatRef;
    prev?: LastRun;
    titleOverride?: string;
    scheduledSlot?: string;
    scheduleLabel?: string;
    requester?: string;
    sourceMessageIds?: string[];
    runner?: (project: Project, spec: ShortcutSpec, envVars: Record<string, string>) => Promise<ShortcutScriptOutput>;
    sheetWriter?: typeof runSheetWorker;
  },
): Promise<boolean> {
  const { port, log } = ctx;
  const t0 = Date.now();
  const chatId = chatIdOf(opts.chat);
  const rootId = rootIdOf(opts.chat);
  const requesterId = !opts.scheduledSlot && isFeishuUserOpenId(opts.requester) ? opts.requester.trim() : undefined;
  const mentionText = requesterId ? `${atText(requesterId)} ` : '';
  const savedState = readShortcutState(project.alias, spec);
  const useSheet = spec.useSheet !== false;
  const boundSheet = useSheet
    ? (opts.prev?.sheet ?? (rootId ? getThread(rootId)?.run?.sheet : undefined) ?? savedState?.sheet)
    : undefined;

  const outbox = outboxDir(`sc-${spec.id}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
  const sheetDir = path.join(outbox, 'sheet');
  fs.mkdirSync(sheetDir, { recursive: true });
  let keepOutbox = false;

  try {
    let sheetBefore: Record<string, string> | null = null;
    if (useSheet && boundSheet && port.sheets) {
      try {
        sheetBefore = await port.sheets().exportDir(boundSheet, sheetDir, { maxSheets: MAX_EXPORT_SHEETS });
      } catch (e) {
        log(`  [shortcut:${spec.id}] 在线表基线导出失败（不阻断执行）：${(e as Error).message.slice(0, 140)}`);
      }
    }

    const rbacCfg = readRbacConfiguration();
    const rbacPrincipal = resolvePrincipal(requesterId ?? 'unknown', project, rbacCfg);
    const restrictedScopes = opts.scheduledSlot ? [] : getRestrictedScopes(rbacPrincipal, rbacCfg);
    const rbacEnv = opts.scheduledSlot ? {} : buildRbacChildEnv(rbacPrincipal, project.alias);

    const scriptOut = await (opts.runner ?? runShortcutCommand)(project, spec, {
      PIPELINE_PROJECT_ALIAS: project.alias,
      PIPELINE_PROJECT_REPO: project.repo,
      PIPELINE_SHORTCUT_ID: spec.id,
      PIPELINE_USER_TEXT: stripQuote(opts.commandText),
      PIPELINE_TRIGGER: opts.scheduledSlot ? 'schedule' : 'chat',
      ...(opts.scheduleLabel ? { PIPELINE_SCHEDULE_LABEL: opts.scheduleLabel } : {}),
      PIPELINE_SHEET_DIR: sheetDir,
      PIPELINE_OUTBOX_DIR: outbox,
      PIPELINE_HAS_BOUND_SHEET: boundSheet && sheetBefore ? '1' : '0',
      ...rbacEnv,
    });

    let costUsd = 0;
    let turns = 1;
    let cliLabel = 'project-shortcut';
    let modelLabel = spec.id;
    let draftBase: Omit<OutputDraft, 'sheetUrl' | 'sheetNote'>;
    let handoffText = scriptOut.handoff ?? `shortcut=${project.alias}/${spec.id}`;

    if (scriptOut.mode === 'interpret') {
      const interpretPrompt = [
        `## 用户问题\n${stripQuote(opts.commandText)}`,
        `## 项目只读脚本已采集的准确事实（无需再查库或翻代码）\n${scriptOut.facts}`,
        ...(scriptOut.instruction ? [`## 场景回答要求\n${scriptOut.instruction}`] : []),
        composeOutputInstructions(),
      ].join('\n\n');
      const engine = engineFor(project.repo, 'run', opts.prev?.execution);
      const r = await engine.runText({
        cwd: project.repo,
        prompt: interpretPrompt,
        tools: '',
        noTools: true,
        model: process.env.PIPELINE_RUN_MODEL ?? 'sonnet',
        maxTurns: 2,
        budgetUsd: 0.5,
      });
      costUsd = r.costUsd;
      turns = r.turns;
      cliLabel = `${r.execution?.profile.cli ?? engine.name}+shortcut`;
      modelLabel = r.observedModel ?? r.execution?.model ?? spec.id;
      const parsed = parseOutputResponse(r.text) ?? fallbackOutputResponse(r.text);
      draftBase = {
        repo: project.repo,
        project: project.alias,
        stage: 'answer',
        title: opts.titleOverride ?? scriptOut.title ?? `${spec.title} · ${project.alias}`,
        summary: parsed.summary,
        detail: parsed.detail,
        risks: parsed.risks,
        actions: parsed.actions,
        evidence: parsed.evidence,
      };
    } else {
      draftBase = {
        repo: project.repo,
        project: project.alias,
        stage: 'answer',
        title: opts.titleOverride ?? scriptOut.title ?? `${spec.title} · ${project.alias}`,
        summary: scriptOut.summary,
        detail: scriptOut.detail,
        risks: (scriptOut.risks ?? []).slice(0, 2),
        actions: (scriptOut.actions ?? []).slice(0, 2),
        evidence: scriptOut.evidence ?? [],
      };
    }

    let sheet = boundSheet;
    let sheetNote = '';
    let sheetFailed = false;
    const hasSheetDirCsv = fs.existsSync(sheetDir) && fs.readdirSync(sheetDir).some((f) => /\.csv$/i.test(f));
    const hasTopTable = collectOutbox(outbox, { restrictedScopes }).files.some((f) => /\.(csv|xlsx)$/i.test(f));
    if (useSheet && (port.sheets || opts.sheetWriter) && ((boundSheet && hasSheetDirCsv) || hasTopTable)) {
      try {
        const res = await (opts.sheetWriter ?? runSheetWorker)({ sheet: boundSheet, sheetDir, sheetBefore, outbox }, log);
        sheet = res.sheet;
        sheetNote = res.note;
        applyCleanup(res, outbox);
      } catch (e) {
        sheetFailed = true;
        keepOutbox = true;
        // 若新生成在 sheetDir 里的 csv 因写表失败没发出去，拷一份到 outbox 顶层做附件兜底
        if (hasSheetDirCsv) {
          for (const f of fs.readdirSync(sheetDir).filter((n) => /\.csv$/i.test(n))) {
            if (!sheetBefore || sheetBefore[f] === undefined) {
              fs.copyFileSync(path.join(sheetDir, f), path.join(outbox, f));
            }
          }
        }
        log(`  [shortcut:${spec.id}] 在线表写回失败（退回附件发送）：${(e as Error).message.slice(0, 160)}`);
        sheetNote = `⚠ 在线表写回失败（${(e as Error).message.slice(0, 100)}），本次表格已按附件发出`;
      }
    }

    const cleanCardNote = !sheetFailed && sheetNote
      ? sheetNote.replace(/[：:]\s*https?:\/\/\S+\s*$/, '').trim()
      : undefined;
    const draft: OutputDraft = {
      ...draftBase,
      ...(requesterId ? { requesterId } : {}),
      ...(sheet?.url ? { sheetUrl: sheet.url } : {}),
      ...(cleanCardNote ? { sheetNote: cleanCardNote } : {}),
    };

    const resolution = resolveOutput(project.repo, 'answer');
    const mid = port.sendOutput
      ? await port.sendOutput(draft, opts.chat, resolution)
      : await port.sendResult(draft.title, `${mentionText}${renderOutput(createOutputRecord(draft, { chatId, rootId }, resolution))}`, undefined, opts.chat);

    if (sheetFailed && sheetNote) {
      await port.notify('执行', sheetNote, opts.chat);
    }

    const box = collectOutbox(outbox, { restrictedScopes });
    if (box.blocked.length) {
      log(`  [shortcut:${spec.id}] 出件箱安全拦截（已丢弃）：${box.blocked.join('、')}`);
      for (const item of box.blocked) {
        if (item.includes('命中受限数据域')) {
          appendRbacAudit({
            at: new Date().toISOString(),
            mode: 'enforced',
            outcome: 'outbox-blocked',
            sender: requesterId ?? 'unknown',
            role: rbacPrincipal.role,
            project: project.alias,
            stage: 'outbox',
            rule: item,
            excerpt: opts.commandText.slice(0, 120),
          });
        }
        const blockedName = item.replace(/（[^（）]+）$/, '');
        if (blockedName) {
          try { removeFile(path.join(outbox, blockedName)); } catch { /* ignore */ }
        }
      }
    }
    if (box.files.length && port.sendFiles) {
      const sent = await port.sendFiles('执行', box.files, opts.chat);
      if (sent.failed.length) {
        keepOutbox = true;
        await port.notify('执行', `有附件未能发出：${sent.failed.join('、')}（保留在本机 ${outbox}/）`, opts.chat);
      }
    }

    const rawStructuredText = `\`\`\`output-result\n${JSON.stringify({
      summary: draft.summary,
      detail: draft.detail,
      risks: draft.risks,
      actions: draft.actions,
      evidence: draft.evidence,
      internalHandoff: handoffText,
    })}\n\`\`\``;

    const at = new Date().toISOString();
    const seconds = Math.max(1, Math.round((Date.now() - t0) / 1000));
    ctx.adhoc.push({ at, project: project.alias, text: opts.commandText.slice(0, 200), costUsd, costStatus: 'reported', ...(requesterId ? { requester: requesterId } : {}) });
    writeAdhocRecord({
      cli: cliLabel,
      model: modelLabel,
      at,
      ...(requesterId ? { requester: requesterId } : {}),
      project: project.alias,
      command: opts.commandText,
      prompt: `（项目快捷任务 ${project.alias}/${spec.id}，模式=${scriptOut.mode ?? 'direct'}）`,
      output: rawStructuredText,
      costUsd,
      costStatus: 'reported',
      turns,
      seconds,
      isError: false,
    });

    let execution: ExecutionSnapshot | undefined = opts.prev?.execution;
    if (!execution) {
      try { execution = freezeExecution(project.repo, 'run'); } catch { /* ignore in isolated tests */ }
    }
    const rec: LastRun = {
      at,
      project: project.alias,
      command: stripQuote(opts.commandText),
      output: rawStructuredText,
      chain: (opts.prev?.chain ?? -1) + 1,
      execution,
      origin: opts.prev?.origin ?? opts.commandText,
      sheet,
      transcript: withRound(opts.prev ?? readLastRunFor(chatId), { command: opts.commandText, output: rawStructuredText }),
    };
    if (rootId && chatId) rememberThreadRun(rootId, chatId, rec);
    else if (chatId) saveLastRunFor(chatId, rec);
    if (mid) rememberRunCard(mid, rec);
    for (const srcMid of opts.sourceMessageIds ?? []) {
      if (srcMid) rememberRunCard(srcMid, rec);
    }

    updateShortcutState(project.alias, spec.id, {
      sheet: sheet ?? savedState?.sheet,
      chatId: chatId ?? savedState?.chatId,
      rootId: rootId ?? savedState?.rootId,
      lastScheduledSlot: opts.scheduledSlot ?? savedState?.lastScheduledSlot,
      updatedAt: at,
    });

    log(`[shortcut:${project.alias}/${spec.id}] 完成：$${costUsd.toFixed(2)} · ${seconds}s`);
    return true;
  } catch (e) {
    log(`[shortcut:${project.alias}/${spec.id}] 失败：${(e as Error).message.slice(0, 200)}`);
    await port.notify('执行', `${mentionText}${spec.title}执行失败：${(e as Error).message.slice(0, 240)}`, opts.chat);
    return false;
  } finally {
    if (!keepOutbox) {
      try { fs.rmSync(outbox, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  }
}

export interface ScheduleSlot {
  hour: number;
  minute: number;
  label: string;
}

export function parseScheduleSlots(spec: string | undefined): ScheduleSlot[] {
  const raw = (spec ?? '').trim();
  if (!raw || /^(?:off|none|false|0)$/i.test(raw)) return [];
  const slots: ScheduleSlot[] = [];
  for (const part of raw.split(/[，,;；\s]+/).filter(Boolean)) {
    const m = /^(\d{1,2}):(\d{2})$/.exec(part);
    if (!m) continue;
    const hour = Number(m[1]);
    const minute = Number(m[2]);
    if (hour >= 0 && hour <= 23 && minute >= 0 && minute <= 59) {
      slots.push({ hour, minute, label: `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}` });
    }
  }
  return slots.sort((a, b) => a.hour * 60 + a.minute - (b.hour * 60 + b.minute));
}

/**
 * 解析定时档位覆盖（PIPELINE_SHORTCUTS_SCHEDULE 支持全局 "off"，或 "proj/id=09:30,17:00;proj2/id2=off"）
 */
export function resolveEffectiveSchedule(projectAlias: string, spec: ShortcutSpec, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const raw = env.PIPELINE_SHORTCUTS_SCHEDULE?.trim();
  if (!raw) return spec.schedule;
  if (/^(?:off|none|false|0)$/i.test(raw)) return 'off';
  const full = shortcutKey(projectAlias, spec.id).toLowerCase();
  for (const entry of raw.split(/[;；]+/).map((s) => s.trim()).filter(Boolean)) {
    const eq = entry.indexOf('=');
    if (eq <= 0) continue;
    const k = entry.slice(0, eq).trim().toLowerCase();
    const v = entry.slice(eq + 1).trim();
    if (k === full || k === spec.id.toLowerCase()) return v;
  }
  return spec.schedule;
}

export function resolveShortcutChatOverride(projectAlias: string, id: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const raw = env.PIPELINE_SHORTCUTS_CHAT_MAP?.trim();
  if (!raw) return undefined;
  try {
    const map = JSON.parse(raw) as Record<string, unknown>;
    const v = map[shortcutKey(projectAlias, id)] ?? map[id];
    return typeof v === 'string' && v.trim() ? v.trim() : undefined;
  } catch {
    return undefined;
  }
}

/** 按 UTC+8 工作日（周一至周五）判定是否命中 20 分钟补发窗口且未发过该档位 */
export function dueScheduleSlot(nowMs: number, spec: string | undefined, lastScheduledSlot?: string): { slotKey: string; label: string } | null {
  const slots = parseScheduleSlots(spec);
  if (!slots.length) return null;
  const utc8 = new Date(nowMs + 8 * 3600_000);
  const dow = utc8.getUTCDay();
  if (dow === 0 || dow === 6) return null;
  const pad = (n: number) => String(n).padStart(2, '0');
  const datePart = `${utc8.getUTCFullYear()}-${pad(utc8.getUTCMonth() + 1)}-${pad(utc8.getUTCDate())}`;
  const nowMin = utc8.getUTCHours() * 60 + utc8.getUTCMinutes();
  for (const s of slots) {
    const slotMin = s.hour * 60 + s.minute;
    if (nowMin >= slotMin && nowMin < slotMin + 20) {
      const slotKey = `${datePart}T${s.label}`;
      if (lastScheduledSlot === slotKey) return null;
      return { slotKey, label: s.label };
    }
  }
  return null;
}

/** 常驻快捷任务定时巡检：每 60 秒热扫描各项目 docs/pipeline/shortcuts.json 的定时档位 */
export function startShortcutsScheduler(ctx: DaemonContext): void {
  const running = new Set<string>();
  const check = async (): Promise<void> => {
    for (const project of ctx.projects) {
      for (const spec of loadProjectShortcuts(project.repo)) {
        if (!isShortcutEnabled(project.alias, spec)) continue;
        const scheduleSpec = resolveEffectiveSchedule(project.alias, spec);
        const state = readShortcutState(project.alias, spec);
        const due = dueScheduleSlot(Date.now(), scheduleSpec, state?.lastScheduledSlot);
        if (!due) continue;
        const key = shortcutKey(project.alias, spec.id);
        if (running.has(key)) continue;

        const overrideChat = resolveShortcutChatOverride(project.alias, spec.id);
        const chatId = overrideChat || state?.chatId || project.chatId;
        if (!chatId) continue;
        const chat: ChatRef = !overrideChat && state?.rootId && state.chatId === chatId
          ? { chatId, rootId: state.rootId }
          : chatId;

        running.add(key);
        void executeShortcut(ctx, project, spec, {
          commandText: `[定时播报 ${due.label}] ${spec.title}`,
          chat,
          titleOverride: `${spec.title}（${due.label} 定时播报） · ${project.alias}`,
          scheduledSlot: due.slotKey,
          scheduleLabel: due.label,
        }).finally(() => running.delete(key));
      }
    }
  };
  setInterval(() => void check(), 60_000);
}
