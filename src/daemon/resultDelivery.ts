import path from 'node:path';
import type { ExecutionSnapshot } from '../engine/configuration.js';
import type { TextResult } from '../engine/index.js';
import {
  clearInterruptedRunFor,
  readLastRunFor,
  rememberRunCard,
  saveInterruptedRunFor,
  saveLastRunFor,
  stripQuote,
  withRound,
  type LastRun,
} from '../followup.js';
import { collectOutbox } from '../outbox.js';
import type { OutputResolution } from '../output/configuration.js';
import {
  deriveBusinessCardTitle,
  fallbackOutputResponse,
  formatScannableBusinessSummary,
  normalizeBusinessActionsAndReqOptions,
  parseOutputResponse,
  recoverOutputResponse,
  stripLeadingListNumber,
} from '../output/presentation.js';
import { createOutputRecord, renderOutput, type OutputDraft } from '../output/records.js';
import { removeFile } from '../paths.js';
import type { ChatRef } from '../ports.js';
import type { ProgressController } from '../progress.js';
import type { Project } from '../projects.js';
import { appendRbacAudit } from '../rbac/guard.js';
import type { DataScopeRule, RbacRole } from '../rbac/policy.js';
import { parseRequirementCard, renderRequirementCard } from '../requirements.js';
import { applyCleanup, runSheetWorker } from '../sheetWriteback.js';
import { rememberThreadRun } from '../threads.js';
import type { DaemonContext } from './context.js';
import {
  compactSheetNote,
  formatBusinessRunFailure,
  isContextMissingAskBack,
  isMaxTurnsExhausted,
} from './promptAssembly.js';
import { afterReqTurn, confirmLoop, failReqTurn, requirementForThread } from './reqFlow.js';

export interface DeliverErrorParams {
  ctx: DaemonContext;
  project: Project;
  commandText: string;
  at: string;
  tail?: string;
  rawText: string;
  subtype?: string;
  turns: number;
  maxRunTurns: number;
  sessionId?: string;
  execution?: ExecutionSnapshot;
  chain: number;
  origin?: string;
  chat?: ChatRef;
  chatId?: string;
  rootId?: string;
  req: boolean;
  business: boolean;
  hasImages: boolean;
  slashRisks: string[];
  mentionText: string;
  boundSheet?: LastRun['sheet'];
  progress?: ProgressController;
  mode: 'run-error' | 'exception';
}

/** 异常与失败结果交付：保留断点会话快照、原位替换橙色失败卡并记录进度卡统计 */
export async function deliverAdhocError(p: DeliverErrorParams): Promise<void> {
  const { ctx, project, commandText, chat, chatId, rootId, progress, mentionText, slashRisks } = p;
  const { port, log } = ctx;
  failReqTurn(ctx, rootId);
  const hitMaxTurns = isMaxTurnsExhausted({
    subtype: p.subtype,
    turns: p.turns,
    maxTurns: p.maxRunTurns,
    message: p.rawText,
  });
  if (!p.req && p.sessionId && p.turns > 0 && p.execution) {
    saveInterruptedRunFor(chatId, rootId, {
      at: p.at,
      project: project.alias,
      command: stripQuote(commandText),
      output: '（上一轮排查因步数上限或中途中断未输出最终结论，会话进度已保留）',
      chain: p.chain,
      sessionId: p.sessionId,
      toolTurns: p.turns,
      execution: p.execution,
      origin: p.origin ?? commandText,
      sheet: p.boundSheet,
    });
  }

  const errBody = p.mode === 'exception'
    ? (p.business || p.hasImages || hitMaxTurns
        ? formatBusinessRunFailure(p.rawText, p.hasImages, hitMaxTurns)
        : `失败：${p.rawText.slice(0, 300)}`)
    : (hitMaxTurns || p.hasImages || (p.business && /exit\s+\d+|Claude 执行失败|CLI 执行失败/i.test(p.rawText))
        ? formatBusinessRunFailure(p.rawText, p.hasImages, hitMaxTurns)
        : ['⚠️ **这次执行没有正常跑完**，下面是会话返回的错误：', '', p.rawText].join('\n'));

  const errCardTitle = `执行未完成 · ${project.alias}`;
  const errCardBody = [
    `${mentionText}${errBody}`,
    ...(p.mode === 'run-error' && slashRisks.length
      ? ['', `**这条指令有对外副作用（${slashRisks.join('、')}），中断位置未知——远端状态请自行确认后再重试。**`]
      : []),
  ].join('\n');
  const errCardFooter = p.mode === 'exception' || p.business ? '执行未完成' : `${p.tail ?? ''} · 失败，未产出结果`;

  const progressMid = await progress?.stop();
  const patchedErr = progressMid && port.finishProgressError
    ? await port.finishProgressError(progressMid, errCardTitle, errCardBody, errCardFooter)
    : false;
  if (progress && progressMid) {
    const pStats = progress.getStats();
    log(`  流式进度卡：已发卡（${progressMid.slice(-8)}），刷新 ${pStats.updates} 次（事件 ${pStats.events} 条），异常替换${patchedErr ? '成功' : '降级新发'}`);
  }
  if (!patchedErr) {
    if (p.mode === 'exception') await port.notify('执行', `${mentionText}${errBody}`, chat);
    else await port.sendResult(errCardTitle, errCardBody, errCardFooter, chat);
  }
}

export interface DeliverSuccessParams {
  ctx: DaemonContext;
  project: Project;
  commandText: string;
  at: string;
  result: TextResult;
  tail: string;
  chain: number;
  origin?: string;
  prev?: LastRun;
  chat?: ChatRef;
  chatId?: string;
  rootId?: string;
  reqId?: string;
  stage: 'intake' | 'answer';
  outputResolution: OutputResolution;
  business: boolean;
  metaChitchat: boolean;
  slashRisks: string[];
  requesterId?: string;
  mentionText: string;
  sourceMessageIds?: string[];
  outbox: string;
  sheetDir: string;
  sheetBefore: Record<string, string> | null;
  boundSheet?: LastRun['sheet'];
  progress?: ProgressController;
  restrictedScopes?: DataScopeRule[];
  rbacRole?: RbacRole;
}

/** 成功结果交付：结构化归一化、原位卡片替换、在线表子进程写回、会话指针更新与出件箱安全投递 */
export async function deliverAdhocSuccess(p: DeliverSuccessParams): Promise<{ keepOutbox: boolean }> {
  const { ctx, project, commandText, result: r, chat, chatId, rootId, progress, outbox, sheetDir, sheetBefore, boundSheet } = p;
  const { port, log } = ctx;
  let keepOutbox = false;
  const isReq = Boolean(p.reqId);

  if (rootId) await afterReqTurn(ctx, rootId, r.text, false);
  const card = isReq ? parseRequirementCard(r.text) : null;
  const structured = card || isReq ? null : parseOutputResponse(r.text);
  const recovered = card || isReq || structured ? null : recoverOutputResponse(r.text);
  if (recovered) log('  ℹ 输出存在轻微字段类型偏差，已自动归一化恢复为结构化卡片');
  if (!card && !isReq && !structured && !recovered) log('  ⚠ 输出未通过结构化解析，已降级展示');
  const parsed = card ? null : (structured ?? recovered ?? fallbackOutputResponse(r.text));
  const bizNormalized = p.business && !card && parsed
    ? normalizeBusinessActionsAndReqOptions(parsed.actions, parsed.reqOptions)
    : null;
  const bizRisks = p.business && !card && parsed
    ? parsed.risks.map(stripLeadingListNumber).filter(Boolean)
    : (parsed?.risks ?? []);
  const intakeAssumptions = card
    ? card.assumptions.filter((a) => !/(?:首轮收录不做深度调研|未提供截止时间不等于无硬截止|未查生产库.*不做深度调研)/.test(a))
    : [];
  const intakeQuestions = card
    ? card.questions.map((q) => q.replace(/(?<=[？?])\s*(?=[A-D][：:.、])/g, '\n  ').replace(/[；;]\s*(?=[B-D][：:.、])/g, '\n  '))
    : [];
  const cardTitle = card
    ? card.title
    : (p.business && parsed?.summary ? deriveBusinessCardTitle(project.alias, parsed.summary, parsed.headline) : `执行结果 · ${project.alias}`);
  const cardSummary = card
    ? `**需求理解**\n${card.expected}${card.ready ? `\n\n**验收标准**\n${card.acceptance}` : ''}`
    : (p.business && parsed?.summary ? formatScannableBusinessSummary(parsed.summary) : (parsed?.summary ?? ''));
  const draft: OutputDraft = {
    repo: project.repo,
    project: project.alias,
    stage: p.stage,
    title: cardTitle,
    summary: cardSummary,
    detail: card ? renderRequirementCard(card) : parsed?.detail ?? r.text,
    risks: card ? intakeAssumptions : [...p.slashRisks, ...bizRisks],
    actions: card ? intakeQuestions : (bizNormalized ? bizNormalized.actions : (parsed?.actions ?? [])),
    evidence: card ? card.facts : parsed?.evidence ?? [],
    materialRevision: isReq ? requirementForThread(rootId)?.revision ?? 0 : undefined,
    sourceRef: p.reqId,
    ...(boundSheet?.url && !p.metaChitchat ? { sheetUrl: boundSheet.url } : {}),
    ...(bizNormalized?.reqOptions.length ? { reqOptions: bizNormalized.reqOptions } : {}),
    ...(p.requesterId ? { requesterId: p.requesterId } : {}),
    ...(p.business && !card && !isReq && !p.metaChitchat ? { escalatable: true } : {}),
  };

  const progressMid = await progress?.stop();
  const mid = port.sendOutput
    ? await port.sendOutput(draft, chat, p.outputResolution, progressMid ? { replaceMessageId: progressMid } : undefined)
    : await port.sendResult(draft.title, `${p.mentionText}${renderOutput(createOutputRecord(draft, { chatId, rootId }, p.outputResolution))}`, p.business ? undefined : p.tail, chat);
  if (progress && progressMid) {
    const pStats = progress.getStats();
    log(`  流式进度卡：已发卡（${progressMid.slice(-8)}），刷新 ${pStats.updates} 次（事件 ${pStats.events} 条），原位替换${mid === progressMid ? '成功' : '降级新发'}`);
  }

  let sheet = boundSheet;
  let sheetNote = '';
  const boxPreview = collectOutbox(outbox, { restrictedScopes: p.restrictedScopes });
  if (port.sheets && ((boundSheet && sheetBefore) || boxPreview.files.some((f) => /\.(csv|xlsx)$/i.test(f)))) {
    try {
      const sr = await runSheetWorker({ sheet: boundSheet, sheetDir, sheetBefore, outbox }, log);
      sheet = sr.sheet;
      sheetNote = sr.note;
      applyCleanup(sr, outbox);
    } catch (e) {
      keepOutbox = true;
      log(`  在线表写回失败（保留出件箱）：${(e as Error).message.slice(0, 200)}`);
      sheetNote = `⚠ 在线表写回失败（${(e as Error).message.slice(0, 100)}）。本轮的表格与图片留在本机 ${outbox}/sheet/，在话题里 @我 说「重新写回」可再试`;
    }
  }

  const rec: LastRun = {
    at: p.at,
    project: project.alias,
    command: stripQuote(commandText),
    output: r.text,
    chain: p.chain,
    sessionId: r.sessionId,
    toolTurns: r.turns,
    execution: r.execution,
    origin: p.origin ?? commandText,
    sheet,
    transcript: withRound(p.chain > 0 ? (p.prev ?? readLastRunFor(chatId)) : null, { command: commandText, output: r.text }),
  };

  const skipPointerOverwrite = !isReq && isContextMissingAskBack(commandText, cardTitle, cardSummary);
  if (!skipPointerOverwrite) {
    if (rootId && chatId) rememberThreadRun(rootId, chatId, rec);
    else saveLastRunFor(chatId, rec);
  } else {
    log('  ℹ 本轮为缺主语反问引导卡，保留原主线/话题有效业务会话指针不覆盖');
  }
  clearInterruptedRunFor(chatId, rootId);
  if (mid) rememberRunCard(mid, rec);
  if (!isReq && !skipPointerOverwrite) {
    for (const srcMid of p.sourceMessageIds ?? []) {
      if (srcMid) rememberRunCard(srcMid, rec);
    }
  }

  if (sheetNote) {
    log(`  ${sheetNote.slice(0, 160)}`);
    const merged = !sheetNote.startsWith('⚠') && sheet?.url && mid && port.updateOutputSheet
      ? await port.updateOutputSheet(mid, sheet.url, compactSheetNote(sheetNote), chat)
      : false;
    if (!merged) await port.notify('执行', sheetNote, chat);
  }

  const box = collectOutbox(outbox, { restrictedScopes: p.restrictedScopes });
  if (box.blocked.length) {
    log(`  ⚠ 出件箱安全拦截（已丢弃，不发群）：${box.blocked.join('、')}`);
    for (const item of box.blocked) {
      if (item.includes('命中受限数据域')) {
        appendRbacAudit({
          at: new Date().toISOString(),
          mode: 'enforced',
          outcome: 'outbox-blocked',
          sender: p.requesterId ?? 'unknown',
          role: p.rbacRole ?? 'operator',
          project: project.alias,
          stage: 'outbox',
          rule: item,
          excerpt: commandText.slice(0, 120),
        });
      }
      const blockedName = item.replace(/（[^（）]+）$/, '');
      if (blockedName) {
        try { removeFile(path.join(outbox, blockedName)); } catch { /* ignore */ }
      }
    }
  }
  if (box.files.length || box.skipped.length) {
    const sent = port.sendFiles ? await port.sendFiles('执行', box.files, chat) : { sent: [], failed: box.files.map((f) => path.basename(f)) };
    log(`  出件箱：发出 ${sent.sent.length} 个${sent.failed.length ? `，失败 ${sent.failed.join('、')}` : ''}${box.skipped.length ? `，跳过 ${box.skipped.join('、')}` : ''}`);
    const problems = [...sent.failed.map((n) => `${n}（上传失败）`), ...box.skipped];
    if (problems.length) {
      keepOutbox = true;
      await port.notify('执行', `有文件没能发出：${problems.join('；')}。文件仍在本机 ${outbox}/`, chat);
    }
  }

  const reqId = p.reqId;
  if (reqId && card?.ready) {
    const pending = requirementForThread(rootId);
    setImmediate(() => {
      const current = requirementForThread(rootId);
      if (current?.id !== reqId || current?.revision !== pending?.revision || current?.updatedAt !== pending?.updatedAt) return;
      void confirmLoop(ctx, reqId).catch((e: Error) => log(`需求确认失败：${e.message}`));
    });
  }

  return { keepOutbox };
}
