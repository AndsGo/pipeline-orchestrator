import fs from 'node:fs';
import path from 'node:path';
import { writeAdhocRecord } from '../adhocLog.js';
import { PLUGIN_DIR } from '../config.js';
import { formatCost } from '../cost.js';
import { ExecutionConfigError } from '../engine/configuration.js';
import { CliExecutionError } from '../engine/errors.js';
import { engineFor, type TextResult } from '../engine/index.js';
import { atText, isFeishuUserOpenId } from '../feishu/card.js';
import { MAX_EXPORT_SHEETS } from '../feishu/sheet.js';
import { cleanDisplayTitle, composeRequirementDraftPrompt, type LastRun } from '../followup.js';
import { outboxDir, scratchDir } from '../outbox.js';
import { resolveOutput } from '../output/configuration.js';
import { extractOutputOverride } from '../output/presentation.js';
import { chatIdOf, rootIdOf, type ChatRef } from '../ports.js';
import { isProgressCardEnabled, ProgressController, type ProgressEvent } from '../progress.js';
import type { Project } from '../projects.js';
import { buildRbacChildEnv, composeRbacPromptRestriction, getRestrictedScopes } from '../rbac/guard.js';
import { readRbacConfiguration, resolvePrincipal } from '../rbac/policy.js';
import { formatRepoFreshnessHint, inspectRepoFreshness } from '../repoFreshness.js';
import { getThread } from '../threads.js';
import type { DaemonContext } from './context.js';
import {
  buildRolloverPrompt,
  composeAdhocPrompt,
  composeMaxTurnsRescuePrompt,
  extractMeaningfulTextClues,
  hasSavedImages,
  isBusinessAudience,
  isContextOverflowError,
  isMaxTurnsExhausted,
  isMetaChitchatQuery,
  stripImageDirectivesForTextFallback,
} from './promptAssembly.js';
import { beginReqTurn, requirementForThread } from './reqFlow.js';
import { deliverAdhocError, deliverAdhocSuccess } from './resultDelivery.js';

export interface ExecAdhocOptions {
  resumeSessionId?: string;
  origin?: string;
  chat?: ChatRef;
  /** 被续的那条记录（按卡续时不是本群指针） */
  prev?: LastRun;
  requester?: string;
  sourceMessageIds?: string[];
}

/**
 * 单次执行的公共执行体（/run 与续聊共用）：
 * 并发闸门 → 准备目录与进度卡 → 仓库新鲜度与在线表预导出 → 引擎调用与弹性重试（超轮次抢救/轮转/带图降级）
 * → 落盘留痕 → 委派 deliverAdhocSuccess / deliverAdhocError。
 */
export async function execAdhoc(
  ctx: DaemonContext,
  project: Project,
  commandText: string,
  corePrompt: string,
  slashRisks: string[],
  chain: number,
  opts?: ExecAdhocOptions,
): Promise<boolean> {
  const chatId = chatIdOf(opts?.chat);
  const rootId = rootIdOf(opts?.chat);
  const { port, log } = ctx;
  const req = requirementForThread(rootId);
  const requesterId = isFeishuUserOpenId(opts?.requester)
    ? opts.requester.trim()
    : (isFeishuUserOpenId(req?.requester) ? req.requester.trim() : undefined);
  const mentionText = requesterId ? `${atText(requesterId)} ` : '';
  const stage = req ? 'intake' : 'answer';
  const outputResolution = resolveOutput(project.repo, stage, extractOutputOverride(commandText));
  beginReqTurn(ctx, rootId, commandText);
  const release = await ctx.sem.acquire();
  const t0 = Date.now();
  const runId = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const outbox = outboxDir(runId);
  const scratch = scratchDir(runId);
  fs.mkdirSync(outbox, { recursive: true });
  fs.mkdirSync(scratch, { recursive: true });
  let keepOutbox = false;
  let recorded = false;
  const progress = port.startProgress && port.updateProgress && isProgressCardEnabled()
    ? new ProgressController(
        {
          project: project.alias,
          question: cleanDisplayTitle(commandText, 70),
          heading: req ? `⏳ 正在整理需求 · ${project.alias}` : `⏳ 正在分析 · ${project.alias}`,
        },
        {
          start: (snapshot) => port.startProgress!(snapshot, opts?.chat),
          update: (messageId, snapshot) => port.updateProgress!(messageId, snapshot),
        },
      )
    : undefined;
  progress?.begin();

  const boundSheet = opts?.prev?.sheet;
  const skipBoundSheetIo = Boolean(boundSheet && !req && isMetaChitchatQuery(commandText));
  const sheetDir = path.join(outbox, 'sheet');
  let sheetBefore: Record<string, string> | null = null;
  let sheetMeta = { totalCount: 0, skippedTitles: [] as string[] };
  if (boundSheet && port.sheets && !skipBoundSheetIo) {
    progress?.push({ phase: 'reading', label: '📊 正在同步读取已绑定的在线表格' });
    try {
      sheetBefore = await port.sheets().exportDir(boundSheet, sheetDir, {
        maxSheets: MAX_EXPORT_SHEETS,
        onMeta: (m) => { sheetMeta = m; },
      });
    } catch (e) {
      log(`  在线表导出失败（本轮不带表）：${(e as Error).message.slice(0, 160)}`);
    }
  }

  const business = isBusinessAudience(project.repo);
  const metaChitchat = isMetaChitchatQuery(commandText);
  const rbacCfg = readRbacConfiguration();
  const rbacPrincipal = resolvePrincipal(requesterId ?? 'unknown', project, rbacCfg);
  const rbacRestriction = !req ? composeRbacPromptRestriction(rbacPrincipal, rbacCfg) : '';
  const rbacChildEnv = buildRbacChildEnv(rbacPrincipal, project.alias);
  const restrictedScopes = getRestrictedScopes(rbacPrincipal, rbacCfg);
  let freshnessHint = '';
  if (!req && !metaChitchat) {
    try {
      const freshness = await inspectRepoFreshness(project.repo);
      if (freshness && freshness.behind > 0) {
        log(`  ℹ 本地仓库 ${project.alias}（${freshness.branch}）落后 ${freshness.upstream} ${freshness.behind} 个提交，已向会话注入远端最新代码核对提示`);
      }
      freshnessHint = formatRepoFreshnessHint(freshness);
    } catch {
      /* 新鲜度检查为增强项，绝不阻断正常问答 */
    }
  }

  const buildPrompt = (core: string): string => composeAdhocPrompt({
    core,
    req: Boolean(req),
    rootId,
    outbox,
    scratch,
    boundSheet,
    sheetBefore,
    sheetMeta,
    business,
    slashRisks,
    commandText,
    freshnessHint,
    rbacRestriction,
  });
  let prompt = buildPrompt(corePrompt);
  let frozenSnapshot = opts?.prev?.execution;

  try {
    if (chain > 0 && !opts?.prev?.execution) throw new ExecutionConfigError('旧会话缺少实际执行配置记录，不能根据当前默认值猜测。请发起新的 /run 会话。');
    const engine = engineFor(project.repo, 'run', opts?.prev?.execution);
    frozenSnapshot = engine.execution ?? opts?.prev?.execution;
    const baseRunOpts = {
      cwd: project.repo,
      tools: 'Read,Grep,Glob,Bash,Skill,WebFetch',
      model: process.env.PIPELINE_RUN_MODEL ?? 'sonnet',
      maxTurns: 40,
      budgetUsd: Number(process.env.PIPELINE_RUN_BUDGET ?? 3),
      pluginDir: PLUGIN_DIR,
      extraEnv: rbacChildEnv,
      onProgress: progress ? (ev: ProgressEvent) => progress.push(ev) : undefined,
    };
    const maxRunTurns = frozenSnapshot?.maxTurns ?? baseRunOpts.maxTurns;
    const hasImages = !req && (hasSavedImages(commandText) || hasSavedImages(corePrompt));
    const textClues = hasImages ? extractMeaningfulTextClues(commandText) : '';
    const buildImageTextFallbackPrompt = (): string => {
      const baseCore = opts?.resumeSessionId && opts.prev
        ? buildRolloverPrompt(commandText, getThread(rootId), opts.prev)
        : corePrompt;
      return buildPrompt(stripImageDirectivesForTextFallback(baseCore));
    };

    const tryMaxTurnsSummaryRescue = async (
      sessionId: string | undefined,
      priorCostUsd: number,
      priorTurns: number,
    ): Promise<TextResult | null> => {
      if (!sessionId) return null;
      log(`  ⚠ 单次执行触达工具轮数上限（已跑 ${priorTurns} 轮），自动发起 1 轮无工具收尾总结抢救（session=${sessionId.slice(0, 8)}）`);
      progress?.push({ phase: 'rescuing', label: '📝 已完成主要排查，正在汇总最终结论' });
      try {
        const rescued = await engine.runText({
          ...baseRunOpts,
          prompt: composeMaxTurnsRescuePrompt(commandText, Boolean(req)),
          resumeSessionId: sessionId,
          tools: '',
          noTools: true,
          maxTurns: 2,
        });
        if (!rescued.isError && rescued.text.trim()) {
          log(`  ✓ 超轮次无工具收尾抢救成功（+${rescued.turns} 轮，输出 ${rescued.text.length} 字符）`);
          return {
            ...rescued,
            costUsd: priorCostUsd + rescued.costUsd,
            turns: priorTurns + rescued.turns,
          };
        }
      } catch (rescueErr) {
        log(`  ⚠ 超轮次无工具收尾抢救仍未完成：${(rescueErr as Error).message.slice(0, 160)}`);
      }
      return null;
    };

    let r: TextResult;
    try {
      r = await engine.runText({ ...baseRunOpts, prompt, resumeSessionId: opts?.resumeSessionId });
      const rHitMaxTurns = r.isError && isMaxTurnsExhausted({ subtype: r.subtype, turns: r.turns, maxTurns: maxRunTurns, message: r.text });
      if (rHitMaxTurns) {
        const rescued = await tryMaxTurnsSummaryRescue(r.sessionId || opts?.resumeSessionId, r.costUsd, r.turns);
        if (rescued) r = rescued;
      } else if (r.isError && opts?.resumeSessionId && opts.prev && !req && isContextOverflowError(r.text)) {
        log('  ⚠ 原会话上下文超长（Prompt is too long），沿用原执行配置切换新会话自动重试');
        progress?.push({ phase: 'preparing', label: '🔄 正在优化上下文继续排查' });
        prompt = buildPrompt(buildRolloverPrompt(commandText, getThread(rootId), opts.prev));
        r = await engine.runText({ ...baseRunOpts, prompt });
      } else if (r.isError && hasImages && textClues.length >= 4 && !isContextOverflowError(r.text)) {
        log('  ⚠ 带图会话执行异常，检测到有效文字线索，剥离图片路径自动降级纯文本重试一次');
        progress?.push({ phase: 'preparing', label: '🔄 正在优化上下文继续排查' });
        prompt = buildImageTextFallbackPrompt();
        r = await engine.runText({ ...baseRunOpts, prompt });
      }
    } catch (err) {
      const errEnv = err instanceof CliExecutionError ? err.envelope : undefined;
      const errHitMaxTurns = isMaxTurnsExhausted({
        subtype: errEnv?.subtype,
        turns: errEnv?.num_turns,
        maxTurns: maxRunTurns,
        message: (err as Error).message,
      });
      if (errHitMaxTurns) {
        const rescued = await tryMaxTurnsSummaryRescue(
          errEnv?.session_id || opts?.resumeSessionId,
          errEnv?.total_cost_usd ?? 0,
          errEnv?.num_turns ?? maxRunTurns,
        );
        if (rescued) r = rescued;
        else throw err;
      } else if (opts?.resumeSessionId && opts.prev && !req && isContextOverflowError((err as Error).message)) {
        log('  ⚠ 原会话上下文超长（Prompt is too long），沿用原执行配置切换新会话自动重试');
        progress?.push({ phase: 'preparing', label: '🔄 正在优化上下文继续排查' });
        prompt = buildPrompt(buildRolloverPrompt(commandText, getThread(rootId), opts.prev));
        r = await engine.runText({ ...baseRunOpts, prompt });
      } else if (hasImages && textClues.length >= 4 && !isContextOverflowError((err as Error).message)) {
        log('  ⚠ 带图会话执行崩溃（exit 1），检测到有效文字线索，剥离图片路径自动降级纯文本重试一次');
        progress?.push({ phase: 'preparing', label: '🔄 正在优化上下文继续排查' });
        prompt = buildImageTextFallbackPrompt();
        r = await engine.runText({ ...baseRunOpts, prompt });
      } else {
        throw err;
      }
    }

    const at = new Date().toISOString();
    ctx.adhoc.push({ at, project: project.alias, text: commandText.slice(0, 200), costUsd: r.costUsd, costStatus: r.costStatus, sessionId: r.sessionId, ...(requesterId ? { requester: requesterId } : {}) });
    recorded = true;
    const seconds = Math.round((Date.now() - t0) / 1000);
    const file = writeAdhocRecord({
      cli: r.execution?.profile.cli,
      modelSource: r.execution?.profile.modelSource,
      model: r.observedModel ?? (r.execution?.profile.modelSource === 'cli' ? undefined : r.execution?.model),
      at,
      project: project.alias,
      command: commandText,
      prompt,
      output: r.text,
      costUsd: r.costUsd,
      costStatus: r.costStatus,
      turns: r.turns,
      seconds,
      isError: r.isError,
      sessionId: r.sessionId,
      ...(requesterId ? { requester: requesterId } : {}),
    });
    const tail = `${formatCost(r.costUsd, r.costStatus)} · ${r.turns} 轮 · ${seconds}s`;
    log(`/run ${r.isError ? '会话异常' : '完成'}：${tail}，输出 ${r.text.length} 字符${file ? ` → ${path.basename(file)}` : ''}`);
    log(`  输出首行：${r.text.split('\n').find((l) => l.trim())?.slice(0, 160) ?? '(空)'}`);

    if (r.isError) {
      await deliverAdhocError({
        ctx,
        project,
        commandText,
        at,
        tail,
        rawText: r.text,
        subtype: r.subtype,
        turns: r.turns,
        maxRunTurns,
        sessionId: r.sessionId || opts?.resumeSessionId,
        execution: r.execution ?? frozenSnapshot,
        chain,
        origin: opts?.origin,
        chat: opts?.chat,
        chatId,
        rootId,
        req: Boolean(req),
        business,
        hasImages,
        slashRisks,
        mentionText,
        boundSheet,
        progress,
        mode: 'run-error',
      });
    } else {
      const outcome = await deliverAdhocSuccess({
        ctx,
        project,
        commandText,
        at,
        result: r,
        tail,
        chain,
        origin: opts?.origin,
        prev: opts?.prev,
        chat: opts?.chat,
        chatId,
        rootId,
        reqId: req?.id,
        stage,
        outputResolution,
        business,
        metaChitchat,
        slashRisks,
        requesterId,
        mentionText,
        sourceMessageIds: opts?.sourceMessageIds,
        outbox,
        sheetDir,
        sheetBefore,
        boundSheet,
        progress,
        restrictedScopes,
        rbacRole: rbacPrincipal.role,
      });
      keepOutbox = outcome.keepOutbox;
    }
    return true;
  } catch (e) {
    const usage = e instanceof CliExecutionError ? e.envelope : undefined;
    const at = new Date().toISOString();
    const costStatus = usage?.costStatus ?? 'unknown';
    if (!recorded) {
      ctx.adhoc.push({ at, project: project.alias, text: commandText.slice(0, 200), costUsd: usage?.total_cost_usd ?? 0, costStatus, sessionId: usage?.session_id, ...(requesterId ? { requester: requesterId } : {}) });
      writeAdhocRecord({
        at,
        project: project.alias,
        command: commandText,
        prompt,
        output: (e as Error).message,
        costUsd: usage?.total_cost_usd ?? 0,
        costStatus,
        turns: usage?.num_turns ?? 0,
        seconds: Math.round((Date.now() - t0) / 1000),
        isError: true,
        sessionId: usage?.session_id,
        ...(requesterId ? { requester: requesterId } : {}),
      });
    }
    log(`/run 失败：${(e as Error).message.slice(0, 200)}`);
    await deliverAdhocError({
      ctx,
      project,
      commandText,
      at,
      rawText: (e as Error).message,
      subtype: usage?.subtype,
      turns: usage?.num_turns ?? 0,
      maxRunTurns: frozenSnapshot?.maxTurns ?? 40,
      sessionId: usage?.session_id || opts?.resumeSessionId,
      execution: frozenSnapshot,
      chain,
      origin: opts?.origin,
      chat: opts?.chat,
      chatId,
      rootId,
      req: Boolean(req),
      business,
      hasImages: !req && (hasSavedImages(commandText) || hasSavedImages(corePrompt)),
      slashRisks,
      mentionText,
      boundSheet,
      progress,
      mode: 'exception',
    });
    return false;
  } finally {
    await progress?.stop();
    release();
    try {
      fs.rmSync(scratch, { recursive: true, force: true });
    } catch {
      /* 清不掉不影响主流程 */
    }
    if (!keepOutbox) {
      try {
        fs.rmSync(outbox, { recursive: true, force: true });
      } catch {
        /* 清不掉不影响主流程 */
      }
    }
  }
}

/** 零输入建单的草拟：整段 /run 对话 → 一段需求原文。sonnet 纯文本一次调用，失败返回 null 由调用方兜底 */
export async function draftRequirementFromChat(ctx: DaemonContext, project: Project, last: LastRun): Promise<string | null> {
  try {
    const r = await engineFor(project.repo, 'draft').runText({
      cwd: project.repo,
      prompt: composeRequirementDraftPrompt(last),
      tools: 'Read',
      model: 'sonnet',
      maxTurns: 3,
      budgetUsd: 0.5,
      pluginDir: PLUGIN_DIR,
    });
    ctx.log(`建单草拟：${formatCost(r.costUsd, r.costStatus, 3)} · ${r.turns} 轮 · ${r.text.length} 字符${r.isError ? '（会话异常）' : ''}`);
    return r.isError || !r.text.trim() ? null : r.text.trim();
  } catch (e) {
    ctx.log(`建单草拟失败：${(e as Error).message.slice(0, 160)}`);
    return null;
  }
}
