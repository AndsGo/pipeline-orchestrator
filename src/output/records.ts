import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { dataDir } from '../paths.js';
import { OUTPUT_LEVELS, OUTPUT_STAGES, resolveOutput, withOutputLock, writeOutputJson, type OutputLevel, type OutputResolution, type OutputStage } from './configuration.js';

export interface ReqOption {
  /** 点选按钮上的简短方案名（如「方案A：仅显示低风险图（推荐）」） */
  label: string;
  /** 选定后带入需求池的一句话完整需求描述 */
  summary: string;
}

export interface OutputDraft {
  repo?: string;
  project?: string;
  stage: OutputStage;
  title: string;
  summary: string;
  detail: string;
  risks: string[];
  actions: string[];
  evidence: string[];
  materialRevision?: number;
  sourceRef?: string;
  override?: OutputLevel;
  sheetUrl?: string;
  sheetNote?: string;
  escalatable?: boolean;
  escalatedTo?: string;
  reqOptions?: ReqOption[];
  escalatedOptions?: string[];
  requesterId?: string;
}
export interface OutputRecord extends OutputDraft {
  id: string;
  createdAt: string;
  level: OutputLevel;
  levelSource: string;
  configRevision: number;
  chatId?: string;
  rootId?: string;
  messageId?: string;
}
export class OutputRecordError extends Error { readonly code = 'OUTPUT_RECORD'; }
const directory = (): string => path.join(dataDir(), 'outputs');
const validId = (id: string): boolean => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id);
const strings = (value: unknown): value is string[] => Array.isArray(value) && value.every(item => typeof item === 'string' && !!item.trim());
const validReqOptions = (value: unknown): value is ReqOption[] =>
  Array.isArray(value) && value.length <= 5 && value.every(item =>
    !!item && typeof item === 'object' && typeof (item as ReqOption).label === 'string' && !!(item as ReqOption).label.trim()
    && typeof (item as ReqOption).summary === 'string' && !!(item as ReqOption).summary.trim());

function validateDraft(draft: OutputDraft): void {
  if (!draft || !OUTPUT_STAGES.includes(draft.stage) || typeof draft.title !== 'string' || !draft.title.trim()
    || typeof draft.summary !== 'string' || typeof draft.detail !== 'string' || (!draft.summary.trim() && !draft.detail.trim())
    || !strings(draft.risks) || !strings(draft.actions) || !strings(draft.evidence)
    || (draft.repo !== undefined && (typeof draft.repo !== 'string' || !path.isAbsolute(draft.repo)))
    || (draft.override !== undefined && !OUTPUT_LEVELS.includes(draft.override))
    || (draft.materialRevision !== undefined && (!Number.isSafeInteger(draft.materialRevision) || draft.materialRevision < 0))
    || (draft.sheetUrl !== undefined && (typeof draft.sheetUrl !== 'string' || !/^https?:\/\/\S+$/.test(draft.sheetUrl.trim())))
    || (draft.sheetNote !== undefined && (typeof draft.sheetNote !== 'string' || !draft.sheetNote.trim()))
    || (draft.escalatable !== undefined && typeof draft.escalatable !== 'boolean')
    || (draft.escalatedTo !== undefined && (typeof draft.escalatedTo !== 'string' || !draft.escalatedTo.trim()))
    || (draft.reqOptions !== undefined && !validReqOptions(draft.reqOptions))
    || (draft.escalatedOptions !== undefined && !strings(draft.escalatedOptions))
    || (draft.requesterId !== undefined && (typeof draft.requesterId !== 'string' || !draft.requesterId.trim()))
    || ['project', 'sourceRef'].some(key => draft[key as 'project' | 'sourceRef'] !== undefined && typeof draft[key as 'project' | 'sourceRef'] !== 'string')) throw new OutputRecordError('回复记录内容不合法');
}

export function createOutputRecord(draft: OutputDraft, audience?: { chatId?: string; rootId?: string }, resolution?: OutputResolution): OutputRecord {
  validateDraft(draft);
  const selected = resolution ?? resolveOutput(draft.repo, draft.stage, draft.override);
  if (!OUTPUT_LEVELS.includes(selected.level) || typeof selected.source !== 'string' || !selected.source || !Number.isSafeInteger(selected.revision) || selected.revision < 0
    || ['chatId', 'rootId'].some(key => audience?.[key as 'chatId' | 'rootId'] !== undefined && (typeof audience[key as 'chatId' | 'rootId'] !== 'string' || !audience[key as 'chatId' | 'rootId']!.trim()))) throw new OutputRecordError('回复记录呈现配置不合法');
  const record: OutputRecord = { ...structuredClone(draft), id: randomUUID(), createdAt: new Date().toISOString(), level: selected.level, levelSource: selected.source, configRevision: selected.revision,
    ...(audience?.chatId ? { chatId: audience.chatId } : {}), ...(audience?.rootId ? { rootId: audience.rootId } : {}) };
  fs.mkdirSync(directory(), { recursive: true });
  writeOutputJson(path.join(directory(), `${record.id}.json`), record);
  return record;
}

export function readOutputRecord(id: string): OutputRecord | null {
  if (!validId(id)) return null;
  let value: OutputRecord;
  try {
    value = JSON.parse(fs.readFileSync(path.join(directory(), `${id}.json`), 'utf8'));
    if (value && typeof value === 'object' && value.summary === undefined) value = { ...value, summary: '' };
  }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw new OutputRecordError(`回复记录读取失败：${(error as Error).message}`); }
  validateDraft(value);
  if (value.id !== id || typeof value.createdAt !== 'string' || !Number.isFinite(Date.parse(value.createdAt)) || !OUTPUT_LEVELS.includes(value.level)
    || typeof value.levelSource !== 'string' || !value.levelSource || !Number.isSafeInteger(value.configRevision) || value.configRevision < 0
    || ['chatId', 'rootId', 'messageId'].some(key => value[key as 'chatId' | 'rootId' | 'messageId'] !== undefined && (typeof value[key as 'chatId' | 'rootId' | 'messageId'] !== 'string' || !value[key as 'chatId' | 'rootId' | 'messageId']!.trim()))) throw new OutputRecordError('回复记录元数据不合法');
  return value;
}

export function listOutputRecords(): OutputRecord[] {
  let names: string[];
  try { names = fs.readdirSync(directory()); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error; }
  return names.filter(name => name.endsWith('.json') && validId(name.slice(0, -5))).map(name => readOutputRecord(name.slice(0, -5))!)
    .filter((record): record is OutputRecord => record !== null).sort((a, b) => b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id));
}

export function bindOutputMessage(id: string, messageId: string): OutputRecord {
  if (!validId(id) || typeof messageId !== 'string' || !messageId.trim()) throw new OutputRecordError('回复消息标识不合法');
  const file = path.join(directory(), `${id}.json`);
  if (!fs.existsSync(file)) throw new OutputRecordError('回复记录不存在');
  return withOutputLock(`${file}.lock`, () => {
    const record = readOutputRecord(id);
    if (!record) throw new OutputRecordError('回复记录不存在');
    if (record.messageId && record.messageId !== messageId) throw new OutputRecordError('回复记录已绑定其他消息');
    const next = { ...record, messageId };
    writeOutputJson(file, next);
    return next;
  });
}

export function attachOutputSheet(id: string, sheetUrl: string, sheetNote?: string): OutputRecord {
  if (!validId(id) || typeof sheetUrl !== 'string' || !/^https?:\/\/\S+$/.test(sheetUrl.trim())) throw new OutputRecordError('在线表链接不合法');
  if (sheetNote !== undefined && (typeof sheetNote !== 'string' || !sheetNote.trim())) throw new OutputRecordError('在线表说明不合法');
  const file = path.join(directory(), `${id}.json`);
  if (!fs.existsSync(file)) throw new OutputRecordError('回复记录不存在');
  return withOutputLock(`${file}.lock`, () => {
    const record = readOutputRecord(id);
    if (!record) throw new OutputRecordError('回复记录不存在');
    const next: OutputRecord = { ...record, sheetUrl: sheetUrl.trim(), ...(sheetNote ? { sheetNote: sheetNote.trim() } : {}) };
    writeOutputJson(file, next);
    return next;
  });
}

export function markOutputEscalated(id: string, targetLabel: string): OutputRecord {
  if (!validId(id) || typeof targetLabel !== 'string' || !targetLabel.trim()) throw new OutputRecordError('转单标识不合法');
  const file = path.join(directory(), `${id}.json`);
  if (!fs.existsSync(file)) throw new OutputRecordError('回复记录不存在');
  return withOutputLock(`${file}.lock`, () => {
    const record = readOutputRecord(id);
    if (!record) throw new OutputRecordError('回复记录不存在');
    if (record.escalatedTo) return record;
    const next: OutputRecord = { ...record, escalatedTo: targetLabel.trim() };
    writeOutputJson(file, next);
    return next;
  });
}

export function markOutputReqOptionEscalated(id: string, optionLabel: string): OutputRecord {
  if (!validId(id) || typeof optionLabel !== 'string' || !optionLabel.trim()) throw new OutputRecordError('方案标识不合法');
  const file = path.join(directory(), `${id}.json`);
  if (!fs.existsSync(file)) throw new OutputRecordError('回复记录不存在');
  return withOutputLock(`${file}.lock`, () => {
    const record = readOutputRecord(id);
    if (!record) throw new OutputRecordError('回复记录不存在');
    const clean = optionLabel.trim();
    const prev = record.escalatedOptions ?? [];
    const escalatedOptions = prev.includes(clean) ? prev : [...prev, clean];
    const allDone = (record.reqOptions ?? []).length > 0 && (record.reqOptions ?? []).every(o => escalatedOptions.includes(o.label));
    const next: OutputRecord = {
      ...record,
      escalatedOptions,
      ...(allDone ? { escalatedTo: `产品需求（已转：${escalatedOptions.join('、')}）` } : {}),
    };
    writeOutputJson(file, next);
    return next;
  });
}

export const CONCISE_ANSWER_MAX_ITEMS = 2;

export function hasExpandableOutput(record: OutputRecord): boolean {
  const hasSummary = !!record.summary?.trim();
  if (!hasSummary) return false;
  if (record.detail && record.detail !== record.summary) return true;
  if (record.evidence.length > 0) return true;
  if (record.stage === 'answer' && (record.risks.length > CONCISE_ANSWER_MAX_ITEMS || record.actions.length > CONCISE_ANSWER_MAX_ITEMS)) return true;
  return false;
}

export interface RenderOutputOptions {
  /** 飞书卡片已在 header 显示标题时可传 false，避免正文首行重复标题。 */
  includeTitle?: boolean;
}

function renderListSection(heading: string, items: string[], limit: number | null, hiddenLabel: string): string {
  const visible = limit !== null && items.length > limit ? items.slice(0, limit) : items;
  const hidden = items.length - visible.length;
  const lines = visible.map(item => `- ${item}`);
  if (hidden > 0) lines.push(`_其余 ${hidden} ${hiddenLabel}已折叠，点「展开依据」查看_`);
  return `**${heading}**\n${lines.join('\n')}`;
}

export function renderOutput(record: OutputRecord, level: OutputLevel = record.level, opts?: RenderOutputOptions): string {
  const hasSummary = !!record.summary?.trim();
  const sections: string[] = [];
  if (opts?.includeTitle ?? true) sections.push(`**${record.title}**`);
  sections.push(hasSummary ? record.summary : '未提供结构化摘要，以下为原始输出');
  if ((!hasSummary || level === 'professional') && record.detail && record.detail !== record.summary) sections.push(record.detail);
  // 仅在普通问答（/run）的简洁视图折叠超出上限的风险与待办；审批确认/需求/交付保留全量。
  const limit = hasSummary && level === 'concise' && record.stage === 'answer' ? CONCISE_ANSWER_MAX_ITEMS : null;
  if (record.risks.length) sections.push(renderListSection('风险与限制', record.risks, limit, '条风险与提醒'));
  if (record.actions.length) sections.push(renderListSection('下一步', record.actions, limit, '项待办'));
  if (level === 'professional' && record.evidence.length) sections.push(`**依据**\n${record.evidence.map(item => `- ${item}`).join('\n')}`);
  return sections.join('\n\n');
}
