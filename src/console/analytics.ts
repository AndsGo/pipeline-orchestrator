import fs from 'node:fs';
import path from 'node:path';
import { dataDir } from '../paths.js';
import { clusterAdhocRuns, parseAdhocMarkdown, type AdhocRunEntry, type ShortcutCandidate } from '../suggestShortcuts.js';

export interface TelemetryCounts {
  progressCardsSent: number;
  progressPatchSuccess: number;
  progressPatchFallback: number;
  progressPatchRate: number;
  maxTurnsRescued: number;
  rolloverTriggered: number;
  caseMemoryInjected: number;
  shortcutExecutions: number;
}

export interface AnalyticsSummary {
  totalRuns: number;
  succeededRuns: number;
  errorRuns: number;
  successRate: number;
  interactiveRuns: number;
  shortcutRuns: number;
  shortcutShare: number;
  totalCostUsd: number;
  avgInteractiveCostUsd: number;
  avgInteractiveSeconds: number;
  p50InteractiveSeconds: number;
  p90InteractiveSeconds: number;
  avgInteractiveTurns: number;
  heavyTurnsRate: number;
  caseMemoryHitCount: number;
  telemetry: TelemetryCounts;
}

export interface DailyMetric {
  date: string;
  totalRuns: number;
  interactiveRuns: number;
  shortcutRuns: number;
  errorRuns: number;
  costUsd: number;
  avgSeconds: number;
  p90Seconds: number;
}

export interface ProjectMetric {
  project: string;
  totalRuns: number;
  interactiveRuns: number;
  shortcutRuns: number;
  errorRuns: number;
  successRate: number;
  totalCostUsd: number;
  avgCostUsd: number;
  avgSeconds: number;
  p90Seconds: number;
  avgTurns: number;
}

export interface ExpensiveRunItem {
  file: string;
  at: string;
  project: string;
  command: string;
  headline?: string;
  seconds: number;
  turns: number;
  costUsd: number;
  isError: boolean;
  usedCaseMemory: boolean;
  usedFreshnessHint: boolean;
}

export interface AnalyticsReport {
  days: number;
  project: string | null;
  generatedAt: string;
  availableProjects: string[];
  summary: AnalyticsSummary;
  daily: DailyMetric[];
  byProject: ProjectMetric[];
  topExpensiveRuns: ExpensiveRunItem[];
  shortcutCandidates: ShortcutCandidate[];
}

interface ParsedAdhocExtended extends AdhocRunEntry {
  usedCaseMemory: boolean;
  usedFreshnessHint: boolean;
  isShortcut: boolean;
}

const LOG_SCAN_MAX_BYTES = 2 * 1024 * 1024;
const ISO_TS_RE = /\b(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z)\b/;
const UTC8_OFFSET_MS = 8 * 3600_000;

/** 线性最近秩百分位计算；空数组返回 0 */
export function percentile(values: number[], p: number): number {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Math.round(sorted[rank]);
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function utc8DateKey(ms: number): string {
  return new Date(ms + UTC8_OFFSET_MS).toISOString().slice(0, 10);
}

function readTailText(file: string, maxBytes = LOG_SCAN_MAX_BYTES): string {
  const st = fs.statSync(file);
  if (st.size <= maxBytes) return fs.readFileSync(file, 'utf-8');
  const fd = fs.openSync(file, 'r');
  try {
    const start = Math.max(0, st.size - maxBytes);
    const len = st.size - start;
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, start);
    const text = buf.toString('utf-8');
    const nl = text.indexOf('\n');
    return nl >= 0 ? text.slice(nl + 1) : text;
  } finally {
    fs.closeSync(fd);
  }
}

/** 只读扫描 daemon.log 尾部（上限 2MB），汇总时间窗内的进度卡、抢救、轮转、案例记忆与快捷任务遥测 */
export function parseDaemonTelemetry(logFile: string, minMs: number, nowMs: number): TelemetryCounts {
  const counts: TelemetryCounts = {
    progressCardsSent: 0,
    progressPatchSuccess: 0,
    progressPatchFallback: 0,
    progressPatchRate: 0,
    maxTurnsRescued: 0,
    rolloverTriggered: 0,
    caseMemoryInjected: 0,
    shortcutExecutions: 0,
  };
  if (!logFile || !fs.existsSync(logFile)) return counts;

  let text: string;
  try {
    text = readTailText(logFile);
  } catch {
    return counts;
  }

  for (const line of text.split(/\r?\n/)) {
    if (!line) continue;
    const m = ISO_TS_RE.exec(line);
    if (!m) continue;
    const ts = Date.parse(m[1]);
    if (!Number.isFinite(ts) || ts < minMs || ts > nowMs + 60_000) continue;

    if (line.includes('流式进度卡：已发卡')) {
      counts.progressCardsSent++;
      if (line.includes('原位替换成功') || line.includes('异常替换成功')) counts.progressPatchSuccess++;
      else if (line.includes('降级新发')) counts.progressPatchFallback++;
    }
    if (line.includes('超轮次无工具收尾抢救成功')) counts.maxTurnsRescued++;
    if (line.includes('话题会话自动轮转')) counts.rolloverTriggered++;
    if (line.includes('注入同类历史案例')) counts.caseMemoryInjected++;
    if (line.includes('命中项目快捷任务') || line.includes('[shortcut:')) counts.shortcutExecutions++;
  }

  const totalProgress = counts.progressPatchSuccess + counts.progressPatchFallback;
  counts.progressPatchRate = totalProgress > 0 ? round1((counts.progressPatchSuccess / totalProgress) * 100) : 0;
  return counts;
}

function loadExtendedAdhoc(adhocDir: string): ParsedAdhocExtended[] {
  let names: string[];
  try {
    names = fs.readdirSync(adhocDir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw err;
  }
  const out: ParsedAdhocExtended[] = [];
  for (const name of names) {
    if (!name.endsWith('.md')) continue;
    let raw: string;
    try {
      raw = fs.readFileSync(path.join(adhocDir, name), 'utf-8');
    } catch {
      continue;
    }
    const base = parseAdhocMarkdown(raw, name);
    if (!base) continue;
    const isShortcut = /^\[定时播报/.test(base.command.trim())
      || (base.costUsd === 0 && base.turns <= 1 && base.seconds <= 15 && !base.isError);
    out.push({
      ...base,
      usedCaseMemory: raw.includes('近期同类已核实历史案例'),
      usedFreshnessHint: raw.includes('代码仓库新鲜度提醒'),
      isShortcut,
    });
  }
  return out;
}

/** 聚合 Web 控制台「业务效率与成本大盘」所需全部指标 */
export function buildAnalytics(opts: {
  days?: number;
  project?: string;
  adhocDir?: string;
  logFile?: string;
  nowMs?: number;
} = {}): AnalyticsReport {
  const days = Math.min(365, Math.max(1, Number.isFinite(opts.days) ? Math.floor(opts.days!) : 7));
  const nowMs = opts.nowMs ?? Date.now();
  const todayKey = utc8DateKey(nowMs);
  const startDayMs = Date.parse(`${todayKey}T00:00:00.000Z`) - UTC8_OFFSET_MS - (days - 1) * 86_400_000;
  const projectFilter = opts.project?.trim() || null;
  const adhocDir = opts.adhocDir ?? path.join(dataDir(), 'adhoc');
  const logFile = opts.logFile ?? '';

  const all = loadExtendedAdhoc(adhocDir);
  const availableProjects = [...new Set(all.map((r) => r.project).filter(Boolean))].sort();

  const filtered = all.filter((r) => {
    const ts = Date.parse(r.at);
    if (!Number.isFinite(ts) || ts < startDayMs || ts > nowMs + 60_000) return false;
    if (projectFilter && r.project !== projectFilter) return false;
    return true;
  });

  const interactive = filtered.filter((r) => !r.isShortcut);
  const shortcutRuns = filtered.length - interactive.length;
  const errorRuns = filtered.filter((r) => r.isError).length;
  const succeededRuns = filtered.length - errorRuns;
  const totalCostUsd = round2(filtered.reduce((s, r) => s + r.costUsd, 0));
  const interactiveCost = interactive.reduce((s, r) => s + r.costUsd, 0);
  const interactiveSeconds = interactive.map((r) => r.seconds);
  const interactiveTurns = interactive.map((r) => r.turns);
  const heavyTurnsCount = interactive.filter((r) => r.turns >= 16).length;
  const adhocCaseMemHits = interactive.filter((r) => r.usedCaseMemory).length;
  const telemetry = parseDaemonTelemetry(logFile, startDayMs, nowMs);

  const summary: AnalyticsSummary = {
    totalRuns: filtered.length,
    succeededRuns,
    errorRuns,
    successRate: filtered.length ? round1((succeededRuns / filtered.length) * 100) : 0,
    interactiveRuns: interactive.length,
    shortcutRuns,
    shortcutShare: filtered.length ? round1((shortcutRuns / filtered.length) * 100) : 0,
    totalCostUsd,
    avgInteractiveCostUsd: interactive.length ? round2(interactiveCost / interactive.length) : 0,
    avgInteractiveSeconds: interactive.length ? Math.round(interactiveSeconds.reduce((s, n) => s + n, 0) / interactive.length) : 0,
    p50InteractiveSeconds: percentile(interactiveSeconds, 50),
    p90InteractiveSeconds: percentile(interactiveSeconds, 90),
    avgInteractiveTurns: interactive.length ? round1(interactiveTurns.reduce((s, n) => s + n, 0) / interactive.length) : 0,
    heavyTurnsRate: interactive.length ? round1((heavyTurnsCount / interactive.length) * 100) : 0,
    caseMemoryHitCount: Math.max(adhocCaseMemHits, telemetry.caseMemoryInjected),
    telemetry,
  };

  // 生成连续 UTC+8 日期桶，确保柱状图时间轴无缺口
  const dailyMap = new Map<string, { runs: ParsedAdhocExtended[]; interSeconds: number[] }>();
  for (let i = 0; i < days; i++) {
    const key = utc8DateKey(startDayMs + i * 86_400_000 + 3600_000);
    dailyMap.set(key, { runs: [], interSeconds: [] });
  }
  for (const r of filtered) {
    const key = utc8DateKey(Date.parse(r.at));
    const bucket = dailyMap.get(key);
    if (!bucket) continue;
    bucket.runs.push(r);
    if (!r.isShortcut) bucket.interSeconds.push(r.seconds);
  }
  const daily: DailyMetric[] = [...dailyMap.entries()].map(([date, b]) => {
    const sc = b.runs.filter((r) => r.isShortcut).length;
    const inter = b.runs.length - sc;
    return {
      date,
      totalRuns: b.runs.length,
      interactiveRuns: inter,
      shortcutRuns: sc,
      errorRuns: b.runs.filter((r) => r.isError).length,
      costUsd: round2(b.runs.reduce((s, r) => s + r.costUsd, 0)),
      avgSeconds: b.interSeconds.length ? Math.round(b.interSeconds.reduce((s, n) => s + n, 0) / b.interSeconds.length) : 0,
      p90Seconds: percentile(b.interSeconds, 90),
    };
  });

  // 按项目拆解
  const projMap = new Map<string, ParsedAdhocExtended[]>();
  for (const r of filtered) {
    const list = projMap.get(r.project) ?? [];
    list.push(r);
    projMap.set(r.project, list);
  }
  const byProject: ProjectMetric[] = [...projMap.entries()].map(([project, list]) => {
    const inter = list.filter((r) => !r.isShortcut);
    const err = list.filter((r) => r.isError).length;
    const cost = round2(list.reduce((s, r) => s + r.costUsd, 0));
    const interSec = inter.map((r) => r.seconds);
    return {
      project,
      totalRuns: list.length,
      interactiveRuns: inter.length,
      shortcutRuns: list.length - inter.length,
      errorRuns: err,
      successRate: list.length ? round1(((list.length - err) / list.length) * 100) : 0,
      totalCostUsd: cost,
      avgCostUsd: inter.length ? round2(inter.reduce((s, r) => s + r.costUsd, 0) / inter.length) : 0,
      avgSeconds: inter.length ? Math.round(interSec.reduce((s, n) => s + n, 0) / inter.length) : 0,
      p90Seconds: percentile(interSec, 90),
      avgTurns: inter.length ? round1(inter.reduce((s, r) => s + r.turns, 0) / inter.length) : 0,
    };
  }).sort((a, b) => b.totalCostUsd - a.totalCostUsd || b.totalRuns - a.totalRuns);

  const topExpensiveRuns: ExpensiveRunItem[] = [...interactive]
    .sort((a, b) => b.costUsd - a.costUsd || b.seconds - a.seconds)
    .slice(0, 10)
    .map((r) => ({
      file: r.file,
      at: r.at,
      project: r.project,
      command: r.command.replace(/\s+/g, ' ').trim().slice(0, 100),
      ...(r.headline ? { headline: r.headline } : {}),
      seconds: r.seconds,
      turns: r.turns,
      costUsd: round2(r.costUsd),
      isError: r.isError,
      usedCaseMemory: r.usedCaseMemory,
      usedFreshnessHint: r.usedFreshnessHint,
    }));

  const shortcutCandidates = clusterAdhocRuns(
    interactive.filter((r) => !r.isError),
    { minCount: 2, minTotalSeconds: 120 },
  ).slice(0, 6);

  return {
    days,
    project: projectFilter,
    generatedAt: new Date(nowMs).toISOString(),
    availableProjects,
    summary,
    daily,
    byProject,
    topExpensiveRuns,
    shortcutCandidates,
  };
}
