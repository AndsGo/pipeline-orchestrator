import fs from 'node:fs';
import path from 'node:path';
import { stripQuote } from './followup.js';
import { keywords } from './knowledge.js';
import { parseOutputResponse, recoverOutputResponse } from './output/presentation.js';
import { dataDir } from './paths.js';

export interface AdhocRunEntry {
  file: string;
  at: string;
  project: string;
  command: string;
  isError: boolean;
  costUsd: number;
  turns: number;
  seconds: number;
  requester?: string;
  headline?: string;
  summary?: string;
  evidence: string[];
  internalHandoff?: string;
}

export interface ShortcutDraftConfig {
  id: string;
  label: string;
  mode: 'direct' | 'interpret';
  triggers: string[];
  script: string;
  argsTemplate?: string[];
  description: string;
}

export interface ShortcutCandidate {
  id: string;
  project: string;
  signature: string;
  label: string;
  count: number;
  totalSeconds: number;
  avgSeconds: number;
  avgTurns: number;
  totalCostUsd: number;
  avgCostUsd: number;
  suggestedMode: 'direct' | 'interpret';
  sampleCommands: string[];
  suggestedTriggers: string[];
  verifiedHints: string[];
  draftConfig: ShortcutDraftConfig;
}

const NOISE_DIRECTIVE_RE = /\[(?:图片|文件)已保存：[^\]]+\]|\[群里置顶的文件 [^\]]+\]|@_user_\d+/g;
const CODE_ENTITY_RE = /\b(?:AL[A-Z]\d{4,}|(?:SPU|SKU|OP|LS|NV|REQ|BUG)[-_:\s]*[A-Z0-9]{4,})\b/gi;
const DATE_ENTITY_RE = /\b20\d{2}[-/.]\d{1,2}[-/.]\d{1,2}\b/g;
const ID_ENTITY_RE = /\b\d{6,}\b/g;

const META_ONLY_RE = /^(?:你是谁|你叫什么|测试(?:一下)?|test|ping|继续|ok|好的|谢谢)[?？。!！\s]*$/i;
const SCHEDULED_BROADCAST_RE = /^\[定时播报/;

const INTENT_STOP_WORDS = new Set([
  '帮我', '帮忙', '麻烦', '请问', '一下', '看看', '看下', '看一下', '查下', '查一下',
  '分析', '分析下', '排查', '排查下', '定位', '这个', '那个', '怎么', '为什么', '为何',
  '什么', '原因', '回事', '怎么回事', '能不能', '可以', '需要', '有没有', '目前', '现在',
  '已经', '还是', '一下这', '问题', '这里', '那里', 'code', 'date', 'id',
]);

function extractInternalHandoff(outputSection: string): string | undefined {
  const m = /"internalHandoff"\s*:\s*"((?:\\.|[^"\\])*)"/.exec(outputSection);
  if (!m) return undefined;
  try {
    const parsed = JSON.parse(`"${m[1]}"`);
    return typeof parsed === 'string' && parsed.trim() ? parsed.trim() : undefined;
  } catch {
    return m[1].trim() || undefined;
  }
}

/** 解析单份 `data/adhoc/*.md` 执行留痕文件 */
export function parseAdhocMarkdown(content: string, file = ''): AdhocRunEntry | null {
  const cmdMatch = /^#\s+\/run\s+([\s\S]*?)(?:\r?\n\r?\n|\r?\n-\s+结果：)/m.exec(content);
  const command = cmdMatch ? cmdMatch[1].trim() : '';
  if (!command) return null;

  const isError = /^-\s+结果：\*\*会话异常/m.test(content);
  const atMatch = /^-\s+时间：(\S+)/m.exec(content);
  const projectMatch = /^-\s+项目：(.+?)\s*$/m.exec(content);
  const requesterMatch = /^-\s+提问人：(\S+)/m.exec(content);
  const metricsMatch = /^-\s+成本：([^\n｜|]+)[｜|]轮次：(\d+)[｜|]耗时：(\d+)s/m.exec(content);

  const at = atMatch?.[1]?.trim() ?? '';
  const project = projectMatch?.[1]?.trim() ?? '';
  if (!at || !project || !Number.isFinite(Date.parse(at))) return null;

  let costUsd = 0;
  if (metricsMatch?.[1]) {
    const usdMatch = /\$([\d.]+)/.exec(metricsMatch[1]);
    if (usdMatch) costUsd = Number(usdMatch[1]) || 0;
  }
  const turns = metricsMatch ? Number(metricsMatch[2]) || 0 : 0;
  const seconds = metricsMatch ? Number(metricsMatch[3]) || 0 : 0;

  const outIdx = content.search(/^##\s+输出\s*$/m);
  const outputSection = outIdx >= 0 ? content.slice(outIdx).replace(/^##\s+输出\s*\r?\n/, '').trim() : '';
  const parsed = outputSection ? (parseOutputResponse(outputSection) ?? recoverOutputResponse(outputSection)) : null;
  const internalHandoff = outputSection ? extractInternalHandoff(outputSection) : undefined;

  return {
    file,
    at,
    project,
    command,
    isError,
    costUsd,
    turns,
    seconds,
    ...(requesterMatch?.[1]?.trim() ? { requester: requesterMatch[1].trim() } : {}),
    ...(parsed?.headline ? { headline: parsed.headline } : {}),
    ...(parsed?.summary ? { summary: parsed.summary } : {}),
    evidence: parsed?.evidence ?? [],
    ...(internalHandoff ? { internalHandoff } : {}),
  };
}

/** 读取并筛选近期成功的 adhoc 业务查询记录 */
export function loadAdhocRuns(opts: {
  dir?: string;
  days?: number;
  project?: string;
  nowMs?: number;
} = {}): AdhocRunEntry[] {
  const dir = opts.dir ?? path.join(dataDir(), 'adhoc');
  const days = opts.days ?? 30;
  const nowMs = opts.nowMs ?? Date.now();
  const minMs = nowMs - days * 86_400_000;

  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw err;
  }

  const out: AdhocRunEntry[] = [];
  for (const name of names) {
    if (!name.endsWith('.md')) continue;
    const full = path.join(dir, name);
    let raw: string;
    try {
      raw = fs.readFileSync(full, 'utf-8');
    } catch {
      continue;
    }
    const entry = parseAdhocMarkdown(raw, name);
    if (!entry || entry.isError) continue;
    if (opts.project && entry.project !== opts.project) continue;
    const ts = Date.parse(entry.at);
    if (!Number.isFinite(ts) || ts < minMs) continue;
    const own = stripQuote(entry.command).replace(NOISE_DIRECTIVE_RE, '').trim();
    if (own.length < 4 || META_ONLY_RE.test(own) || SCHEDULED_BROADCAST_RE.test(own)) continue;
    if (!normalizeBusinessIntent(entry.command).tokens.length) continue;
    out.push(entry);
  }

  return out.sort((a, b) => b.at.localeCompare(a.at));
}

const FILLER_INTENT_RE = /(?:请?帮(?:我|忙)(?:看(?:一下|下)?|查(?:一下|下)?|分析(?:一下|下)?|排查(?:一下|下)?|定位(?:一下|下)?)?|怎么回事|什么原因|为什么|为何|能不能|有没有|可以吗|怎么办|请问|麻烦|谢谢|分析下|排查下|看一下|查一下|看看|看下|查下|一下|这个问题|那个问题|这个报错|那个报错|这个问题吗|问题)/g;

/** 将具体实体编号/日期归一化为占位符，提取稳定意图关键词 */
export function normalizeBusinessIntent(command: string): { normalized: string; tokens: string[] } {
  const stripped = stripQuote(command)
    .replace(NOISE_DIRECTIVE_RE, ' ')
    .replace(CODE_ENTITY_RE, '<CODE>')
    .replace(DATE_ENTITY_RE, '<DATE>')
    .replace(ID_ENTITY_RE, '<ID>')
    .replace(/[\s,，。!！?？:：;；"'“”‘’()（）\[\]【】]+/g, ' ')
    .trim();

  const withoutPlaceholders = stripped
    .replace(/<(?:CODE|DATE|ID)>/g, ' ')
    .replace(FILLER_INTENT_RE, ' ')
    .trim();
  const tokens = [...new Set(
    keywords(withoutPlaceholders)
      .map((t) => t.toLowerCase().trim())
      .filter((t) => t.length >= 2 && !INTENT_STOP_WORDS.has(t) && !/^\d+$/.test(t)),
  )];

  return { normalized: stripped.toLowerCase(), tokens };
}

function jaccard(a: string[], b: string[]): number {
  if (!a.length || !b.length) return 0;
  const setA = new Set(a);
  const setB = new Set(b);
  let inter = 0;
  for (const x of setA) if (setB.has(x)) inter++;
  const union = setA.size + setB.size - inter;
  return union === 0 ? 0 : inter / union;
}

function extractHints(runs: AdhocRunEntry[]): string[] {
  const freq = new Map<string, number>();
  const hintRe = /(?:[a-zA-Z0-9_.-]+\/){1,}[a-zA-Z0-9_.-]+\.(?:py|ts|js|sql|xml|json)|[a-z][a-z0-9]*_[a-z0-9_]{2,}/g;
  for (const r of runs) {
    const hay = `${r.evidence.join('\n')}\n${r.internalHandoff ?? ''}`;
    const seenInRun = new Set<string>();
    for (const m of hay.matchAll(hintRe)) {
      const token = m[0];
      if (token.length < 4 || token.length > 80) continue;
      if (/^(?:default_transaction|statement_timeout|internal_handoff)/i.test(token)) continue;
      if (seenInRun.has(token)) continue;
      seenInRun.add(token);
      freq.set(token, (freq.get(token) ?? 0) + 1);
    }
  }
  return [...freq.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 6)
    .map(([k]) => k);
}

function slugifyId(project: string, label: string, idx: number): string {
  const ascii = label
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 24);
  const proj = project.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  return ascii ? `${proj}-${ascii}` : `${proj}-shortcut-${idx + 1}`;
}

function deriveLabel(runs: AdhocRunEntry[], normalizedSample: string): string {
  const cleaned = normalizedSample
    .replace(/<(?:code|date|id)>/gi, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (cleaned.length >= 4) {
    const clipped = cleaned.slice(0, 22).trim();
    return clipped.length < cleaned.length ? `${clipped}…` : clipped;
  }
  const hl = runs.find((r) => r.headline)?.headline;
  if (hl) return hl.slice(0, 22);
  return '高频业务查询';
}

function deriveTriggers(runs: AdhocRunEntry[]): string[] {
  const counts = new Map<string, number>();
  for (const r of runs) {
    const phrase = stripQuote(r.command)
      .replace(NOISE_DIRECTIVE_RE, '')
      .replace(CODE_ENTITY_RE, '')
      .replace(DATE_ENTITY_RE, '')
      .replace(ID_ENTITY_RE, '')
      .replace(/^[\s,，。:：]+|[\s,，。？?！!]+$/g, '')
      .replace(/\s+/g, ' ')
      .trim();
    if (phrase.length >= 3 && phrase.length <= 28) {
      counts.set(phrase, (counts.get(phrase) ?? 0) + 1);
    }
  }
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].length - b[0].length)
    .slice(0, 4)
    .map(([k]) => k);
}

/** 聚类高频/高耗时重复业务问法，生成快捷脚本候选建议与配置草案 */
export function clusterAdhocRuns(
  runs: AdhocRunEntry[],
  opts: { minCount?: number; minTotalSeconds?: number } = {},
): ShortcutCandidate[] {
  const minCount = opts.minCount ?? 3;
  const minTotalSeconds = opts.minTotalSeconds ?? 120;

  interface Cluster {
    project: string;
    seedNormalized: string;
    seedTokens: string[];
    runs: AdhocRunEntry[];
    normalizedList: string[];
  }

  const clusters: Cluster[] = [];

  for (const run of runs) {
    if (SCHEDULED_BROADCAST_RE.test(stripQuote(run.command).trim())) continue;
    const { normalized, tokens } = normalizeBusinessIntent(run.command);
    if (!tokens.length) continue;

    let best: Cluster | null = null;
    let bestScore = 0;

    for (const c of clusters) {
      if (c.project !== run.project) continue;
      if (c.seedNormalized === normalized) {
        best = c;
        bestScore = 1;
        break;
      }
      const sim = jaccard(c.seedTokens, tokens);
      if (sim >= 0.45 && sim > bestScore) {
        best = c;
        bestScore = sim;
      }
    }

    if (best) {
      best.runs.push(run);
      best.normalizedList.push(normalized);
    } else {
      clusters.push({
        project: run.project,
        seedNormalized: normalized,
        seedTokens: tokens,
        runs: [run],
        normalizedList: [normalized],
      });
    }
  }

  const candidates: ShortcutCandidate[] = [];
  clusters.forEach((c, idx) => {
    const count = c.runs.length;
    const totalSeconds = c.runs.reduce((s, r) => s + r.seconds, 0);
    const eligible = count >= minCount || (count >= 2 && totalSeconds >= minTotalSeconds);
    if (!eligible) return;

    const totalCostUsd = Number(c.runs.reduce((s, r) => s + r.costUsd, 0).toFixed(4));
    const avgSeconds = Math.round(totalSeconds / count);
    const avgTurns = Number((c.runs.reduce((s, r) => s + r.turns, 0) / count).toFixed(1));
    const avgCostUsd = Number((totalCostUsd / count).toFixed(4));

    const hasEntityPlaceholder = c.normalizedList.some((n) => /<(?:code|id)>/i.test(n));
    const sampleCommands = [...new Set(c.runs.map((r) => stripQuote(r.command).replace(NOISE_DIRECTIVE_RE, '').trim()).filter(Boolean))].slice(0, 3);
    const label = deriveLabel(c.runs, c.seedNormalized);
    const suggestedTriggers = deriveTriggers(c.runs);
    const verifiedHints = extractHints(c.runs);
    const isDirectLike = /(?:导出|导表|拉一份|统计|汇总|额度|清单|数量|状态表)/.test(c.seedNormalized) && !/(?:为什么|什么原因|怎么回事|报错|故障)/.test(c.seedNormalized);
    const suggestedMode: 'direct' | 'interpret' = isDirectLike ? 'direct' : 'interpret';
    const id = slugifyId(c.project, label, idx);

    const draftConfig: ShortcutDraftConfig = {
      id,
      label,
      mode: suggestedMode,
      triggers: suggestedTriggers.length ? suggestedTriggers : [label],
      script: `.pipeline/scripts/${id}.py`,
      ...(hasEntityPlaceholder ? { argsTemplate: ['{entity}'] } : {}),
      description: `由 ${count} 次历史查询聚类生成（均耗时 ${avgSeconds}s / 均轮次 ${avgTurns} / 均成本 $${avgCostUsd}）`,
    };

    candidates.push({
      id,
      project: c.project,
      signature: c.seedNormalized,
      label,
      count,
      totalSeconds,
      avgSeconds,
      avgTurns,
      totalCostUsd,
      avgCostUsd,
      suggestedMode,
      sampleCommands,
      suggestedTriggers: draftConfig.triggers,
      verifiedHints,
      draftConfig,
    });
  });

  return candidates.sort((a, b) => b.totalSeconds - a.totalSeconds || b.count - a.count);
}

/** 生成可读的 Markdown 汇总报告与可评审 shortcuts.json 草案 */
export function formatShortcutReport(
  candidates: ShortcutCandidate[],
  meta: { scanned: number; days: number; project?: string },
): string {
  const scope = meta.project ? `项目 \`${meta.project}\`` : '全部项目';
  const lines = [
    `# 高频慢查询快捷脚本推荐报告`,
    ``,
    `- 扫描范围：近 ${meta.days} 天 · ${scope} · 有效成功记录 **${meta.scanned}** 条`,
    `- 命中候选：**${candidates.length}** 组`,
    ``,
  ];

  if (!candidates.length) {
    lines.push('暂无达到固化门槛的高频重复查询。可尝试放宽 `--days` 或降低 `--min-count` 后复查。');
    return lines.join('\n');
  }

  lines.push('| 排序 | 项目 | 候选主题 | 次数 | 总耗时 | 均耗时 | 均轮次 | 总成本 | 建议模式 |');
  lines.push('| :--- | :--- | :--- | ---: | ---: | ---: | ---: | ---: | :--- |');
  candidates.forEach((c, i) => {
    lines.push(`| ${i + 1} | \`${c.project}\` | ${c.label} | ${c.count} | ${c.totalSeconds}s | ${c.avgSeconds}s | ${c.avgTurns} | $${c.totalCostUsd.toFixed(2)} | \`${c.suggestedMode}\` |`);
  });

  lines.push('', '## 候选明细与 `shortcuts.json` 草案');
  for (const c of candidates) {
    lines.push(
      '',
      `### ${c.project} / ${c.label}（${c.count} 次 · 省时潜力约 ${c.totalSeconds}s）`,
      `- 示例问法：${c.sampleCommands.map((s) => `「${s.slice(0, 60)}」`).join('、')}`,
      ...(c.verifiedHints.length ? [`- 已核实库表/脚本线索：${c.verifiedHints.map((h) => `\`${h}\``).join('、')}`] : []),
      '```json',
      JSON.stringify(c.draftConfig, null, 2),
      '```',
    );
  }

  return lines.join('\n');
}
