import type { OutputLevel } from './configuration.js';
import { renderOutput, type ReqOption } from './records.js';
export { renderOutput };

export interface OutputResponse {
  summary: string;
  detail: string;
  risks: string[];
  actions: string[];
  evidence: string[];
  headline?: string;
  reqOptions?: ReqOption[];
}

export function composeOutputInstructions(): string {
  return `请在本次调用中同时生成简洁摘要与完整说明，**直接**返回一个 JSON 对象，可用 \`\`\`output-result 代码围栏包裹，不要在代码块前后输出过程说明、前言或「好的」。结构必须为：
{"summary":"首行一句话加粗定论（≤35字）+ 换行 1～2 条短要点（总长 100～150 字以内，不能为空）","detail":"完整说明、推理依据与必要技术细节","risks":["仅放会阻断操作或必须人工拍板的关键风险，没有填 []"],"actions":["仅放用户现在在页面上就能执行的动作或业务拍板项，没有填 []"],"evidence":["实际引用的库表或代码依据1","检查或测试结果依据2"]}
五个业务字段必须全部提供；其中 risks、actions、evidence 的值必须是 JSON 字符串数组（[...]），哪怕只有 1 条也必须写成 ["..."]，严禁写成裸字符串（没有填 []）。另可提供三个可选字段：① headline 字符串（12～20 字的一眼定性短标题，用于卡片顶栏）；② reqOptions 数组（当存在 2～3 种不同需求方案或独立待立项问题时填 [{"label":"方案A简称（≤16字）","summary":"该方案完整一句话需求描述"}]，供用户点按钮选择）；③ internalHandoff 字符串（请勿写成嵌套对象，仅供会话交接记录内部工具地址、脚本路径、调用参数，不得放入业务五字段）。除此之外不得增加字段。
摘要写作要求：
1. 第一句直接给结论并加粗（如「**会自动同步，但需等低风险检测完成后才可选用。**」），让人 1 秒看出「行/不行/卡在哪」，禁止「经过排查/我检查了」等铺垫，不以函数名、字段名或工具过程开头；若需补充原因或操作要点，换行用 1～2 条短句说明，禁止写成一整段不换行的密排长文。summary、risks、actions 面向非技术业务人员，用业务语言表达，不要夹杂代码函数名、数据库表名、脚本文件名或定时任务标识。
2. 数据同步/汇总类：只写总体结果与关键异常（最多 3 点），不复述表格明细；报错/异常排查类：只写原因与处理方式。
3. risks 与 actions 严格控量（简洁视图默认各最多展示 2 条，单条尽量 ≤ 35 字，条目开头不要自加 "1." 序号），不要为了填满而凑免责声明；所有关键风险和待拍板事项不能仅放在 detail。卡片底部已自带「📝 转产品需求」与「🐞 报系统故障」一键按钮，严禁在 summary 或 actions 里教用户手敲 "/req ..." 或 "/bug ..." 斜杠命令！
4. detail 保留完整专业细节；依据必须真实，不要把代码核对或本地测试夸大为线上已验证，也不要截取正文充当摘要。`;
}

const FENCED_BLOCK = /```(output-result|json)[ \t]*\r?\n([\s\S]*?)\r?\n```[ \t]*(?=\r?\n|$)/g;
const LOOSE_FENCED_BLOCK = /```[ \t]*(output-result|json)?[ \t]*\r?\n([\s\S]*?)(?:\r?\n?```[ \t]*(?=\r?\n|$)|$)/gi;
const OUTPUT_FIELDS = ['summary', 'detail', 'risks', 'actions', 'evidence'] as const;

interface ExtractedBlock {
  raw: string;
  outside: string;
}

function hasInternalHandoffToken(value: string): boolean {
  const unescaped = value.replace(/\\u([0-9a-f]{4})/gi, (_, code: string) => String.fromCharCode(parseInt(code, 16)));
  return /internal[\s_-]*handoff/i.test(unescaped);
}

/** 仅剥离 JSON 字符串字面量之外的尾随逗号（如 `["a",]` 或 `{"a":1,}`），绝不改动字符串内容 */
function stripJsonTrailingCommas(raw: string): string {
  let out = '';
  let inString = false;
  let escaped = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (inString) {
      out += ch;
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === ',') {
      let j = i + 1;
      while (j < raw.length && /\s/.test(raw[j])) j++;
      if (j < raw.length && (raw[j] === '}' || raw[j] === ']')) continue;
    }
    out += ch;
  }
  return out;
}

function extractLooseFencedBlock(text: string): ExtractedBlock | null {
  const strict = extractLastFencedBlock(text);
  if (strict) return strict;
  const matches = [...text.matchAll(LOOSE_FENCED_BLOCK)];
  if (!matches.length) return null;
  const preferred = matches.filter(m => (m[1] ?? '').toLowerCase() === 'output-result');
  const pool = preferred.length ? preferred : matches;
  const picked = pool[pool.length - 1];
  const start = picked.index ?? 0;
  const end = start + picked[0].length;
  return { raw: picked[2], outside: `${text.slice(0, start)}\n${text.slice(end)}` };
}

/** 提取最后一个结构化代码块（优先 output-result 围栏），容忍模型在前后附带思考/进度文本。 */
function extractLastFencedBlock(text: string): ExtractedBlock | null {
  const matches = [...text.matchAll(FENCED_BLOCK)];
  if (!matches.length) return null;
  const preferred = matches.filter(m => m[1] === 'output-result');
  const picked = (preferred.length ? preferred : matches)[(preferred.length ? preferred : matches).length - 1];
  const start = picked.index ?? 0;
  const end = start + picked[0].length;
  return { raw: picked[2], outside: `${text.slice(0, start)}\n${text.slice(end)}` };
}

function parseJsonObject(raw: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(raw);
    return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

function isValidHandoffValue(v: unknown): boolean {
  if (v === undefined) return true;
  if (typeof v === 'string') return true;
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

const OPTIONAL_OUTPUT_FIELDS = new Set(['internalHandoff', 'headline', 'reqOptions']);

function parseReqOptionsField(val: unknown): ReqOption[] | null {
  if (val === undefined) return [];
  if (!Array.isArray(val) || val.length > 5) return null;
  const out: ReqOption[] = [];
  for (const item of val) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
    const rawLabel = (item as Record<string, unknown>).label;
    const rawSummary = (item as Record<string, unknown>).summary ?? (item as Record<string, unknown>).brief ?? (item as Record<string, unknown>).description;
    if (typeof rawLabel !== 'string' || !rawLabel.trim() || typeof rawSummary !== 'string' || !rawSummary.trim()) return null;
    out.push({ label: rawLabel.trim().slice(0, 28), summary: rawSummary.trim() });
  }
  return out;
}

export function parseOutputResponse(text: string): OutputResponse | null {
  const trimmed = text.trim();
  const block = extractLastFencedBlock(trimmed);
  const candidate = parseJsonObject(block ? block.raw : trimmed);
  if (!candidate) return null;
  const parsedReqOpts = parseReqOptionsField(candidate.reqOptions);
  if (OUTPUT_FIELDS.some(key => !Object.hasOwn(candidate, key))
    || Object.keys(candidate).some(key => !(OUTPUT_FIELDS as readonly string[]).includes(key) && !OPTIONAL_OUTPUT_FIELDS.has(key))
    || !isValidHandoffValue(candidate.internalHandoff)
    || (candidate.headline !== undefined && (typeof candidate.headline !== 'string' || !candidate.headline.trim()))
    || parsedReqOpts === null
    || typeof candidate.summary !== 'string' || !candidate.summary.trim() || typeof candidate.detail !== 'string'
    || (['risks', 'actions', 'evidence'] as const).some(key => !Array.isArray(candidate[key]) || !(candidate[key] as unknown[]).every(item => typeof item === 'string' && !!item.trim()))) return null;
  const { summary, detail, risks, actions, evidence } = candidate as unknown as OutputResponse;
  const headline = typeof candidate.headline === 'string' ? candidate.headline.trim() : undefined;
  return {
    summary,
    detail,
    risks,
    actions,
    evidence,
    ...(headline ? { headline } : {}),
    ...(parsedReqOpts.length ? { reqOptions: parsedReqOpts } : {}),
  };
}

function normalizeListField(val: unknown): string[] {
  if (val === undefined || val === null) return [];
  if (typeof val === 'string') {
    const s = val.trim();
    if (!s || s === '[]' || /^(?:无|暂无|none|n\/a)$/i.test(s)) return [];
    const lines = s.split(/\r?\n/).map(l => l.trim().replace(/^[-*•]\s+/, '').trim()).filter(Boolean);
    return lines.length > 1 ? lines : [s];
  }
  if (typeof val === 'number' || typeof val === 'boolean') return [String(val)];
  if (Array.isArray(val)) {
    const out: string[] = [];
    for (const item of val) {
      if (typeof item === 'string') {
        const s = item.trim();
        if (s && s !== '[]') out.push(s);
      } else if (typeof item === 'number' || typeof item === 'boolean') {
        out.push(String(item));
      } else if (item && typeof item === 'object') {
        const formatted = Object.entries(item as Record<string, unknown>)
          .filter(([k]) => k !== 'internalHandoff')
          .map(([k, v]) => `${k}：${typeof v === 'string' ? v.trim() : JSON.stringify(v)}`)
          .filter(Boolean)
          .join('；');
        if (formatted) out.push(formatted);
      }
    }
    return out;
  }
  if (typeof val === 'object') {
    return Object.entries(val as Record<string, unknown>)
      .filter(([k]) => k !== 'internalHandoff')
      .map(([k, v]) => `${k}：${typeof v === 'string' ? v.trim() : JSON.stringify(v)}`)
      .filter(Boolean);
  }
  return [];
}

/**
 * 面向本地量化模型的宽容结构化恢复：
 * 当模型已提供合法非空 summary，但次要字段存在轻微类型偏差（如 evidence/risks 写成单字符串、数组含空串、
 * 漏填 evidence、单复数笔误或尾随逗号）时，在确保绝不泄露 internalHandoff 且不丢任何风险/待办的前提下恢复为整洁业务卡片，
 * 避免降级向业务群直接吐裸 JSON。
 */
export function recoverOutputResponse(text: string): OutputResponse | null {
  const trimmed = text.trim();
  const block = extractLooseFencedBlock(trimmed);
  if (block && hasInternalHandoffToken(block.outside)) return null;
  const rawCandidate = block ? block.raw.trim() : trimmed;
  const candidate = parseJsonObject(rawCandidate) ?? parseJsonObject(stripJsonTrailingCommas(rawCandidate));
  if (!candidate) return null;
  const hasKnownKey = Object.keys(candidate).some(key => (OUTPUT_FIELDS as readonly string[]).includes(key) || key === 'internalHandoff');
  if (!hasKnownKey) return null;
  const sanitizedJson = JSON.stringify(candidate, (key, item: unknown) => key === 'internalHandoff' ? undefined : item);
  if (hasInternalHandoffToken(sanitizedJson)) return null;
  const sanitized = JSON.parse(sanitizedJson) as Record<string, unknown>;
  if (typeof sanitized.summary !== 'string' || !sanitized.summary.trim()) return null;

  const summary = sanitized.summary.trim();
  const risks = normalizeListField(sanitized.risks);
  const actions = normalizeListField(sanitized.actions);
  const evidence = normalizeListField(sanitized.evidence);
  const baseDetail = typeof sanitized.detail === 'string'
    ? sanitized.detail
    : sanitized.detail !== undefined && sanitized.detail !== null
      ? JSON.stringify(sanitized.detail, null, 2)
      : '';

  const knownSet = new Set<string>([...OUTPUT_FIELDS, ...OPTIONAL_OUTPUT_FIELDS]);
  const headline = typeof sanitized.headline === 'string' && sanitized.headline.trim() ? sanitized.headline.trim() : undefined;
  const reqOptions = parseReqOptionsField(sanitized.reqOptions) ?? [];
  const extraDetailLines: string[] = [];
  for (const [k, v] of Object.entries(sanitized)) {
    if (knownSet.has(k) || v === undefined || v === null || v === '') continue;
    const listItems = normalizeListField(v);
    if (!listItems.length) continue;
    if (/^(?:risk|warning|warnings|blocker|blockers|danger|caution)$|风险|警告|隐患/i.test(k)) {
      risks.push(...listItems);
    } else if (/^(?:action|next|todo|todos|steps?)$|待办|建议动作|下一步/i.test(k)) {
      actions.push(...listItems);
    } else if (/^(?:evidences|sources?|refs?|references?)$|依据|证据|来源/i.test(k)) {
      evidence.push(...listItems);
    } else {
      extraDetailLines.push(`- **${k}**：${listItems.join('；')}`);
    }
  }

  const detail = [
    baseDetail || summary,
    ...(extraDetailLines.length ? [`\n\n补充信息：\n${extraDetailLines.join('\n')}`] : []),
  ].join('');

  return {
    summary,
    detail,
    risks,
    actions,
    evidence,
    ...(headline ? { headline } : {}),
    ...(reqOptions.length ? { reqOptions } : {}),
  };
}

/** 剥离列表项开头模型自加的重复序号（如 `1. `、`① `、`- `），避免卡片渲染出 `• 1. xxx` */
export function stripLeadingListNumber(item: string): string {
  return item.trim().replace(/^(?:[-*•]\s*)?(?:(?:\d{1,2}|[①-⑩])[.、)）]\s*)/, '').trim();
}

/**
 * 面向业务首屏扫读的摘要排版：若模型仍输出超过 80 字的单段密排文字，
 * 自动将首句结论加粗并把后续分句拆成清晰要点，做到「1 秒扫出结论」。
 */
export function formatScannableBusinessSummary(summary: string): string {
  const s = summary.trim();
  if (!s || s.includes('\n') || s.length < 80) return s;
  const m = /^([^。！？；\n]{6,65}[。！？；])\s*([\s\S]+)$/.exec(s);
  if (!m) return s;
  const head = m[1].trim().replace(/^\*\*(.*)\*\*$/, '$1');
  const restRaw = m[2].trim();
  if (!restRaw) return `**${head}**`;
  const sentences = restRaw
    .split(/(?<=[。！？；])\s*/)
    .map(p => p.trim())
    .filter(Boolean);
  if (sentences.length >= 2 && restRaw.length >= 55) {
    return `**${head}**\n${sentences.map(line => `- ${line}`).join('\n')}`;
  }
  return `**${head}**\n${restRaw}`;
}

/** 提取一眼能区分不同问题的卡片短标题（替代千篇一律的「执行结果 · 项目名」） */
export function deriveBusinessCardTitle(projectAlias: string, summary: string, explicitHeadline?: string): string {
  const raw = (explicitHeadline?.trim() || summary.trim())
    .replace(/\*\*/g, '')
    .replace(/^[-*•\s]+/, '')
    .replace(/^(?:结论|回答|总结|定论|排查结论)\s*[:：]\s*/, '')
    .split(/\r?\n/)[0]
    .trim();
  if (!raw) return `执行结果 · ${projectAlias}`;
  const firstSentence = raw.split(/[。！？；]/)[0].trim();
  const shortClause = firstSentence.includes('：') && firstSentence.indexOf('：') >= 6 && firstSentence.indexOf('：') <= 24
    ? firstSentence.slice(0, firstSentence.indexOf('：')).trim()
    : firstSentence;
  const clipped = shortClause.length > 26 ? `${shortClause.slice(0, 25)}…` : shortClause;
  return clipped ? `${clipped} · ${projectAlias}` : `执行结果 · ${projectAlias}`;
}

const INLINE_REQ_CMD_RE = /(?:可|建议|请)?(?:在群里|在本话题)?发(?:送)?\s*[「『"“]?\/req[\s:：]+([^」』"”\n]+)[」』"”]?/i;

/**
 * 净化业务卡片中的待办动作并提取候选需求方案：
 * 1. 剥离重复序号（杜绝 `• 1. ...`）；
 * 2. 若模型出于习惯仍在 actions 中写了 `发 /req：xxx`，自动抽成结构化 reqOptions 并改写为友好按钮提示文案。
 */
export function normalizeBusinessActionsAndReqOptions(
  rawActions: string[],
  existingReqOptions?: ReqOption[],
): { actions: string[]; reqOptions: ReqOption[] } {
  const extracted: ReqOption[] = [...(existingReqOptions ?? [])];
  const actions = rawActions.map((raw, idx) => {
    const clean = stripLeadingListNumber(raw);
    const m = INLINE_REQ_CMD_RE.exec(clean);
    if (!m) return clean;
    const proposal = m[1].trim().replace(/[。；;]+$/, '');
    if (proposal && !existingReqOptions?.length) {
      const shortLabel = proposal.split(/[，,（(：:]/)[0].trim().slice(0, 18) || `方案${idx + 1}`;
      const label = extracted.some(o => o.label === shortLabel) ? `方案${extracted.length + 1}：${shortLabel.slice(0, 14)}` : shortLabel;
      extracted.push({ label, summary: proposal });
    }
    const prefix = clean.slice(0, m.index).replace(/[，,：:\s]+$/, '').trim();
    return prefix
      ? `${prefix}：${proposal}（点下方「📝 转产品需求」按钮即可）`
      : `提产品需求：${proposal}（点下方「📝 转产品需求」按钮即可）`;
  }).filter(Boolean);
  return { actions, reqOptions: extracted.slice(0, 4) };
}

/** Failed structured responses must not turn internal handoff fields into public prose. */
export function fallbackOutputResponse(text: string): OutputResponse {
  const empty = { summary: '', risks: [], actions: [], evidence: [] };
  const withheld = { ...empty, detail: '输出格式异常，无法安全展示；原始内容已仅在内部留档，请重新生成回复。' };
  const hasHandoff = hasInternalHandoffToken;
  const trimmed = text.trim();
  const block = extractLastFencedBlock(trimmed);
  if (block && hasHandoff(block.outside)) return withheld;
  const raw = block ? block.raw : trimmed;
  let value: unknown;
  try { value = JSON.parse(raw); }
  catch { return hasHandoff(text) ? withheld : { ...empty, detail: text }; }
  const isObj = !!value && typeof value === 'object' && !Array.isArray(value);
  const hasOutputKey = isObj && Object.keys(value as Record<string, unknown>).some(key => (OUTPUT_FIELDS as readonly string[]).includes(key) || key === 'internalHandoff');
  if (block && block.outside.trim() && !hasOutputKey) {
    return hasHandoff(text) ? withheld : { ...empty, detail: text };
  }
  // The replacer removes this field at every depth while retaining all business fields and types.
  const detail = JSON.stringify(value, (key, item: unknown) => key === 'internalHandoff' ? undefined : item, 2);
  if (hasHandoff(detail)) return withheld;
  const candidate = isObj ? value as Record<string, unknown> : {};
  const items = (key: string): string[] => Array.isArray(candidate[key]) && candidate[key].every((item): item is string => typeof item === 'string' && !!item.trim()) ? candidate[key] : [];
  return { summary: '', detail, risks: items('risks'), actions: items('actions'), evidence: items('evidence') };
}

/** Only explicit instructions in the current request select a presentation override. */
export function extractOutputOverride(text: string): OutputLevel | undefined {
  const request = text.replace(/```[\s\S]*?(?:```|$)/g, '').replace(/`[^`\n]*`/g, '');
  const instruction = /(?:^|[，,。.!！？?；;\n])\s*(?:(?:这次|本次|请|麻烦|回复|回答|答复)[：:\s]*)*(简单说|给业务看|展开依据|给开发看)(?:一下|一点)?\s*(?=$|[，,。.!！？?；;：:\n])/g;
  const levels = new Set<OutputLevel>();
  for (const match of request.matchAll(instruction)) levels.add(['简单说', '给业务看'].includes(match[1]) ? 'concise' : 'professional');
  return levels.size === 1 ? [...levels][0] : undefined;
}
