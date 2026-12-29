import { QUOTE_MARK, stripQuote, THREAD_LOOKBACK_MARK } from '../followup.js';
import { keywords } from '../knowledge.js';
import { listOutputRecords, type OutputRecord } from '../output/records.js';

export interface CaseRecallHit {
  id: string;
  createdAt: string;
  project: string;
  title: string;
  summary: string;
  evidence: string[];
  escalatedTo?: string;
  score: number;
  matchedTerms: string[];
}

export interface CaseRecallOptions {
  limit?: number;
  maxAgeDays?: number;
  minScore?: number;
  nowMs?: number;
  records?: OutputRecord[];
}

export function isCaseMemoryEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env.PIPELINE_CASE_MEMORY?.trim().toLowerCase();
  return raw !== 'off' && raw !== 'false' && raw !== '0';
}

const NOISE_DIRECTIVE_RE = /\[(?:图片|文件)已保存：[^\]]+\]|\[群里置顶的文件 [^\]]+\]|@_user_\d+/g;
const ENTITY_CODE_RE = /\b(?:AL[A-Z]\d{4,}|SKU[-_:\s]*[A-Z0-9]{4,}|SPU[-_:\s]*[A-Z0-9]{4,}|(?:OP|LS|NV|REQ|BUG)-\d+|\d{6,})\b/gi;
const ASKBACK_OR_FALLBACK_RE = /(?:没有可继续的|请先提供|请补充|请附上具体|未通过结构化解析|输出格式异常，无法安全展示)/;

const STOP_WORDS = new Set([
  '问题', '排查', '分析', '看看', '看下', '一下', '什么', '原因', '怎么', '为什么', '为何',
  '回事', '这个', '那个', '帮我', '帮忙', '查下', '查一', '一下这', '怎么回', '怎么回事',
  '不能', '无法', '有没有', '请问', '处理', '这里', '那里', '现在', '目前', '已经', '还是',
  '可以', '需要', '进行', '情况', '状态', '一下这个', '帮看', '看一', '分析下', '排查下',
  'the', 'and', 'for', 'with', 'this', 'that', 'how', 'why', 'what', 'check', 'help',
]);

function isUsefulTerm(term: string): boolean {
  const t = term.trim().toLowerCase();
  if (t.length < 2) return false;
  if (STOP_WORDS.has(t)) return false;
  if (/^\d+$/.test(t)) return false;
  // 过滤 2 字无实义组合（如 "一下", "么回"）
  if (/^[么了呢啊呀吗吧嘛的得地这那我你他她它是在有和就都还也又把被给让向从到为对与及]+$/.test(t)) return false;
  if (/^[什么怎么为何哪]/.test(t) && t.length <= 2) return false;
  if (/[的了吗呢啊呀吧嘛]$/.test(t) && t.length === 2) return false;
  return true;
}

const FILLER_PHRASE_RE = /(?:请?帮(?:我|忙)(?:看(?:一下|下)?|查(?:一下|下)?|分析(?:一下|下)?|排查(?:一下|下)?|定位(?:一下|下)?)?|怎么回事|什么原因|为什么|为何|能不能|有没有|可以吗|怎么办|请问|麻烦|谢谢|分析下|排查下|看一下|查一下|看看|看下|查下|一下)/g;

function extractTermsFromSegment(text: string): string[] {
  const cleaned = text
    .replace(NOISE_DIRECTIVE_RE, ' ')
    .replace(ENTITY_CODE_RE, ' ')
    .replace(FILLER_PHRASE_RE, ' ')
    .trim();
  if (!cleaned) return [];
  return [...new Set(keywords(cleaned).filter(isUsefulTerm))];
}

function extractContextAfterMarks(query: string): string {
  const positions = [query.indexOf(QUOTE_MARK), query.indexOf(THREAD_LOOKBACK_MARK)].filter((idx) => idx >= 0);
  if (!positions.length) return '';
  const start = Math.min(...positions);
  return query
    .slice(start)
    .replaceAll(QUOTE_MARK, ' ')
    .replaceAll(THREAD_LOOKBACK_MARK, ' ')
    .trim();
}

/** 从提问原文提取去除单号、占位与高频口语停用词后的语义检索词项；正文不足 2 词时回退提取引用/楼上上下文 */
export function extractCaseQueryTerms(query: string): string[] {
  const ownTerms = extractTermsFromSegment(stripQuote(query));
  if (ownTerms.length >= 2) return ownTerms;
  const context = extractContextAfterMarks(query);
  if (!context) return ownTerms;
  const contextTerms = extractTermsFromSegment(context);
  return [...new Set([...ownTerms, ...contextTerms])];
}

function normalizeTitleKey(title: string): string {
  return title
    .toLowerCase()
    .replace(/\s+·\s+[^·]+$/, '')
    .replace(/[\s,，。!！?？:：;；·\-—_()（）\[\]【】"'“”‘’]+/g, '')
    .slice(0, 18);
}

/**
 * 零外部依赖的本地情景案例召回：
 * 仅在同一项目、近期（默认 30 天）、有实证（evidence 非空）且非反问/异常兜底的 answer 卡片中检索，
 * 返回 Top N 条高相关历史案例作为排查起点参考。
 */
export function recallRelevantCases(
  query: string,
  project: string,
  opts: CaseRecallOptions = {},
): CaseRecallHit[] {
  if (!project.trim()) return [];
  const terms = extractCaseQueryTerms(query);
  if (terms.length < 2) return [];

  const limit = opts.limit ?? 2;
  const maxAgeDays = opts.maxAgeDays ?? 30;
  const minScore = opts.minScore ?? 6;
  const nowMs = opts.nowMs ?? Date.now();
  const maxAgeMs = maxAgeDays * 86_400_000;
  const records = opts.records ?? listOutputRecords();

  const hits: CaseRecallHit[] = [];

  for (const rec of records) {
    if (rec.stage !== 'answer') continue;
    if (rec.project !== project) continue;
    if (rec.summary.trim().length < 20) continue;
    if (!rec.evidence.length) continue;

    const createdMs = Date.parse(rec.createdAt);
    if (!Number.isFinite(createdMs)) continue;
    const ageMs = nowMs - createdMs;
    if (ageMs < -86_400_000 || ageMs > maxAgeMs) continue;

    if (ASKBACK_OR_FALLBACK_RE.test(rec.title) || ASKBACK_OR_FALLBACK_RE.test(rec.summary)) continue;

    const titleHay = rec.title.toLowerCase();
    const summaryHay = rec.summary.toLowerCase();
    const evidenceHay = rec.evidence.join(' ').toLowerCase();
    const extraHay = `${rec.risks.join(' ')} ${rec.actions.join(' ')}`.toLowerCase();

    let contentScore = 0;
    const matchedTerms: string[] = [];

    for (const term of terms) {
      let termHit = false;
      if (titleHay.includes(term)) {
        contentScore += /^[a-z0-9_/-]{4,}$/.test(term) ? 4 : 3;
        termHit = true;
      }
      if (summaryHay.includes(term)) {
        contentScore += 2;
        termHit = true;
      }
      if (evidenceHay.includes(term)) {
        contentScore += 2;
        termHit = true;
      }
      if (extraHay.includes(term)) {
        contentScore += 1;
        termHit = true;
      }
      if (termHit) matchedTerms.push(term);
    }

    if (matchedTerms.length < 2 || contentScore < minScore) continue;

    const ageDays = Math.max(0, ageMs / 86_400_000);
    const recencyBoost = ageDays <= 7 ? 2 : ageDays <= 14 ? 1 : 0;

    hits.push({
      id: rec.id,
      createdAt: rec.createdAt,
      project: rec.project,
      title: rec.title,
      summary: rec.summary,
      evidence: rec.evidence,
      ...(rec.escalatedTo ? { escalatedTo: rec.escalatedTo } : {}),
      score: contentScore + recencyBoost,
      matchedTerms,
    });
  }

  hits.sort((a, b) => b.score - a.score || b.createdAt.localeCompare(a.createdAt));

  const deduped: CaseRecallHit[] = [];
  const seenTitles = new Set<string>();
  for (const hit of hits) {
    const key = normalizeTitleKey(hit.title);
    if (key && seenTitles.has(key)) continue;
    if (key) seenTitles.add(key);
    deduped.push(hit);
    if (deduped.length >= limit) break;
  }

  return deduped;
}

function clipText(text: string, maxLen: number): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > maxLen ? `${flat.slice(0, maxLen - 1)}…` : flat;
}

export function renderCaseMemoryBrief(hits: CaseRecallHit[]): string {
  if (!hits.length) return '';
  const lines = [
    '## 近期同类已核实历史案例（仅作起点参考，必须查证当前单据/代码的最新实际状态，严禁直接套用旧结论）',
  ];
  for (const hit of hits) {
    const date = hit.createdAt.slice(0, 10);
    const firstSummaryLine = hit.summary.split(/\r?\n/).map((l) => l.trim()).find(Boolean) ?? hit.summary;
    const evidenceSnippet = hit.evidence.slice(0, 3).map((e) => clipText(e, 120)).join('；');
    lines.push(`- [${date}] **${clipText(hit.title, 60)}**（相关度 ${hit.score}）`);
    lines.push(`  - 历史结论：${clipText(firstSummaryLine, 160)}`);
    if (evidenceSnippet) lines.push(`  - 曾核实路径/库表：${evidenceSnippet}`);
    if (hit.escalatedTo) lines.push(`  - 关联记录：曾转单 ${hit.escalatedTo}`);
  }
  return lines.join('\n');
}
