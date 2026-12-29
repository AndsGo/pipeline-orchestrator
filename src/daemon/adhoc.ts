import fs from 'node:fs';
import path from 'node:path';
import { writeAdhocRecord } from '../adhocLog.js';
import { PLUGIN_DIR } from '../config.js';
import {
  cleanDisplayTitle,
  clearInterruptedRunFor,
  composeFollowupPrompt,
  composeRequirementDraftPrompt,
  describeLastRun,
  type LastRun,
  readInterruptedRunFor,
  readLastRunFor,
  rememberRunCard,
  runByCard,
  saveInterruptedRunFor,
  saveLastRunFor,
  stripQuote,
  withRound,
} from '../followup.js';
import { collectOutbox, outboxDir, outboxPromptLine, scratchDir, scratchPromptLine } from '../outbox.js';
import { removeFile } from '../paths.js';
import { applyCleanup, runSheetWorker } from '../sheetWriteback.js';
import { type ChatRef, chatIdOf, outputMatchesOrigin, rootIdOf } from '../ports.js';
import { describeProjects, resolveProject, type Project } from '../projects.js';
import { engineFor } from '../engine/index.js';
import { formatCost } from '../cost.js';
import { CliExecutionError } from '../engine/errors.js';
import { ExecutionConfigError } from '../engine/configuration.js';
import { expiredSessionBrief, getThread, rememberThreadRun, sessionFresh, THREAD_SESSION_MAX_TOOL_TURNS, type ThreadRec } from '../threads.js';
import { DROPPED } from '../feishu/port.js';
import { MAX_EXPORT_SHEETS } from '../feishu/sheet.js';
import { atText, isFeishuUserOpenId } from '../feishu/card.js';
import { readProfile } from '../profile.js';
import { audienceOf } from '../voice.js';
import type { DaemonContext } from './context.js';
import { afterReqTurn, beginReqTurn, confirmLoop, failReqTurn, requirementForThread, reqNudgeFor } from './reqFlow.js';
import { composeInterviewPrompt, listReqs, parseRequirementCard, renderRequirementCard } from '../requirements.js';
import { resolveOutput } from '../output/configuration.js';
import { createOutputRecord, listOutputRecords, renderOutput, type OutputDraft } from '../output/records.js';
import {
  composeOutputInstructions,
  deriveBusinessCardTitle,
  extractOutputOverride,
  fallbackOutputResponse,
  formatScannableBusinessSummary,
  normalizeBusinessActionsAndReqOptions,
  parseOutputResponse,
  recoverOutputResponse,
  stripLeadingListNumber,
} from '../output/presentation.js';
import { executeShortcut, findProjectShortcut } from '../shortcuts.js';
import { isContinuePreviousRequest } from './businessRoute.js';
import { isProgressCardEnabled, ProgressController } from '../progress.js';
import { formatRepoFreshnessHint, inspectRepoFreshness } from '../repoFreshness.js';

export function isBusinessAudience(repo: string): boolean {
  return audienceOf(readProfile(repo)) === 'business';
}

export function isExplicitMutationRequest(text: string): boolean {
  return /(?:部署|发布上线|推镜像|推送镜像|重启服务|合并分支|合入\s*(?:master|main|develop)|删库|修改线上|改线上库)/i.test(text);
}

const SCOPE_OR_EXPORT_RE = /(?:影响面|波及范围|同批|同类.*(?:多少|数量|统计|清单|有哪些)|多少(?:条|个|家|单|笔)|全量|全部店铺|全店|汇总|统计|普查|拉一份|导一份|导出|导表|出个?表|表格|表里|清单|列表|\.csv\b|\.xlsx\b)/i;
const SHEET_EDIT_RE = /(?:表|sheet|页|列|行|单元格|写回|重算|更新|加上|补上|删掉|过滤|筛选|排序)/i;
const PURE_DIAGNOSIS_RE = /(?:分析|排查|诊断|什么原因|为什么|怎么回事|看看问题|口径|原理|逻辑|哪道闸|怎么判)/i;

const META_CHITCHAT_RE = /^(?:你是谁|你叫什么|你是什么(?:模型|助手|机器人)?|你(?:现在)?(?:使用|用)的?(?:是什么|什么)?\s*(?:llm|大模型|模型).*|(?:当前|现在)(?:是什么|用的什么)\s*(?:llm|大模型|模型).*|测试(?:一下)?|test|ping)[?？。!！\s]*$/i;

/** 纯身份/模型询问等元对话：即使话题绑了历史在线表，也无需调飞书 API 导出 CSV 或切入 45s 扩查档 */
export function isMetaChitchatQuery(commandText: string): boolean {
  if (commandText.includes('【用户引用的消息】') || /\[(?:图片|文件)已保存：/.test(commandText)) return false;
  return META_CHITCHAT_RE.test(stripQuote(commandText).trim());
}

/** 判断本轮是否明确要求「扩大面统计 / 批量导出 / 操作在线表」；默认单点报错排查或纯机制追问返回 false */
export function isExplicitScopeOrExportRequest(commandText: string, hasBoundSheet = false): boolean {
  const own = stripQuote(commandText).trim();
  if (isMetaChitchatQuery(commandText)) return false;
  if (SCOPE_OR_EXPORT_RE.test(own)) return true;
  if (hasBoundSheet) {
    if (SHEET_EDIT_RE.test(own)) return true;
    // 纯分析/问口径且未提及表格或扩查词时，不因历史绑过表就升入 45s 扩查档
    if (PURE_DIAGNOSIS_RE.test(own)) return false;
    return true;
  }
  if (own.length <= 10 && !PURE_DIAGNOSIS_RE.test(own)) {
    return SCOPE_OR_EXPORT_RE.test(commandText);
  }
  return false;
}

export function composeBusinessDiagnosticGuard(commandText: string, hasBoundSheet = false): string {
  if (isExplicitScopeOrExportRequest(commandText, hasBoundSheet)) {
    return [
      '【业务按需扩查与导出纪律】',
      '1. 允许按用户本轮要求执行批量影响面统计，或在出件箱生成 CSV/XLSX 清单（编排器会自动转为飞书在线表格并挂到卡片按钮，无需另写多余的 .md/.txt 说明文件；任何 .py/.sh/.sql 临时探针脚本必须写到专用临时工作目录，严禁放入出件箱，且导出文件中严禁包含任何数据库密码或连接凭据）；优先复用上轮会话或 internalHandoff 中已锁定的库表、错误特征与时间窗口，避免重头翻查代码。',
      '2. 大表时间边界与 45s 超时护栏：严禁对队列/日志等大表做无时间上下界的裸全表扫描，WHERE 必须带明确的日期/时间区间或索引列；只读连库须显式带 45 秒语句超时（如 psycopg2 传 options="-c statement_timeout=45000 -c default_transaction_read_only=on"）。若遇超时，最多将时间窗口收窄（如缩至 1 小时～1 天内或加 LIMIT 抽样）重试 1 次并在结果中说明采样范围，严禁反复盲目重跑。',
      '3. 同库合并脚本查询（严禁一表一脚本）：多维度统计或导出清单时，须将同一只读数据库的多表查询合并为 1～2 个结构化只读脚本（脚本落盘专用临时工作目录，结果 CSV/XLSX 写入出件箱），禁止按表或按字段拆成零散小脚本逐轮试探。',
      '4. 边界与轮次红线：除本轮专属出件箱目录与专用临时工作目录外，严禁读取或搜索 pipeline-orchestrator/data、pipeline-orchestrator/logs 等编排器自身运行目录；若累计达到 20 轮工具调用仍未收口，必须停止发散支线，立即汇总已查明事实输出 JSON。',
    ].join('\n');
  }
  return [
    '【业务单点快查纪律】',
    '1. 单点止血优先：本轮只针对用户指出的具体商品/任务/单据及直接关联代码定位「直接原因 + 界面处理动作」，查清后立即返回结构化 JSON（目标控制在 8～12 轮工具调用内收尾；累计满 15 轮必须停止发散支线立即总结输出）。',
    '2. 缺主语 0～1 轮内直接反问（严禁全模块盲猜或翻 git log 猜旧题）：若用户提问含「这个商品/这个问题/怎么让它可以刊登/继续未完结回复」等指代词，但当前提示词与会话历史中确实没有任何具体商品编码（如 ALX/ALJ/SKU）、单据号或明确报错特征，严禁通读业务模块代码或翻查 git log / 历史临时脚本猜测旧话题，必须在 0～1 轮内直接返回结构化 JSON 请用户附上商品/任务编码或引用对应消息。',
    '3. 严禁跨界翻阅编排器目录：除本轮专属出件箱目录与专用临时工作目录外，严禁读取或搜索 pipeline-orchestrator/data、pipeline-orchestrator/logs 等编排器自身目录去猜测上下文。',
    '4. 严禁自发扩大范围普查：首轮禁止自发对日志/队列/业务大表跑跨天或全表 COUNT/GROUP BY 统计「同窗口还有多少条失败」；若发现疑似批量或时间窗口特征，把已定位的库表名、错误特征与时间窗口写入 JSON 的 internalHandoff，并在 actions 最后提示：「如需统计同批受影响数量或导出清单，请在本话题 @我 回复『查影响面』或『导出同批清单』」。',
    '5. 禁止写冗余报告与脚本进出件箱：详细推理与依据直接放入 JSON 的 detail 字段，未要求导出表格/文件时严禁往出件箱额外写入 .md/.txt 分析报告文件；排查用的 .py/.sh/.sql 等临时探针脚本必须写入专用临时工作目录，严禁写入出件箱。',
    '6. 大表窄窗口与 20s 超时护栏：查队列/日志等历史大表前，必须先从目标业务单据取出 create_date/write_date，在 WHERE 中强制带上窄时间上下界（如单据时间前后 30 分钟）或主键范围，严禁裸跑无时间边界的 LIKE \'%...%\'；只读连库须显式带 20 秒语句超时（如 psycopg2 传 options="-c statement_timeout=20000 -c default_transaction_read_only=on"）。若遇超时，最多收窄时间窗口至 1 小时内重试 1 次，严禁原样或无索引盲目重跑。',
    '7. 同库合并单脚本探测（严禁一表一脚本）：针对同一个只读数据库（主业务库或只读从库），必须将目标单据主表、关联子表、日志/队列窄窗记录、配置/模块版本核对（如主库 ir_module_module / 关键配置项；注意独立业务分库通常不含 ir_module_module，切勿盲查）合并写入 1 个只读 Python/SQL 探针脚本（落盘专用临时工作目录；若 Bash heredoc 写脚本受限，直接改用 python -c 内联执行）一次性查询并结构化打印；严禁拆成 p1.py、p2.py、p3.py 等每表一个脚本逐轮往返。若首脚本揭示新的关联主键或异常线索，最多再补 1 个汇总复核脚本收口。',
  ].join('\n');
}

export function isContextOverflowError(text: string | undefined): boolean {
  if (!text) return false;
  return /prompt is too long|context(?:_length|_window|\s+length)\s*(?:exceeded|overflow)|too many tokens|maximum context length/i.test(text);
}

export function buildRolloverPrompt(reply: string, th: ThreadRec | null, prev: LastRun): string {
  const brief = th?.run ? expiredSessionBrief(th) : null;
  return brief ? `${brief}\n\n## 本轮用户新消息\n${reply}` : composeFollowupPrompt(prev, reply);
}

export function compactSheetNote(note: string): string {
  return note.replace(/[：:]\s*https?:\/\/\S+\s*$/, '').trim();
}

const IMAGE_DIRECTIVE_RE = /\[图片已保存：[^\]]+\]/g;

export function hasSavedImages(text: string): boolean {
  return /\[图片已保存：[^\]]+\]/.test(text);
}

export function stripImageDirectivesForTextFallback(text: string): string {
  return text.replace(
    IMAGE_DIRECTIVE_RE,
    '[用户附带了截图；当前模型环境暂不支持直接读取图片二进制文件，严禁对任何图片路径调用 Read 或 Bash，请直接基于消息中的商品/任务编码与文字线索查库和查代码定位]',
  );
}

/** 提取除截图占位、引用抬头和通用礼貌词外的有效业务线索（如 SKU / 任务号 / 报错现象） */
export function extractMeaningfulTextClues(text: string): string {
  return text
    .replace(IMAGE_DIRECTIVE_RE, ' ')
    .replace(/\[文件已保存：[^\]]+\]/g, ' ')
    .replace(/\[群里置顶的文件 [^\]]+\]/g, ' ')
    .replace(/【用户引用的消息】/g, ' ')
    .replace(/@_user_\d+/g, ' ')
    .replace(/\b(?:hello|hi|hey|continue|ok|try\s+it)\b/gi, ' ')
    .replace(/(?:你好|您好|哈喽|在吗|帮我看看|帮忙看看|帮我看下|看看|看下|查一下|查下|分析下这个问题|分析一下这个问题|分析下原因|分析下|定位下问题|定位一下|这个问题|什么原因|怎么回事)/g, ' ')
    .replace(/[\s,，。!！?？:：;；@'"“”‘’()（）\[\]【】—\-_]+/g, '')
    .trim();
}

export function isContextMissingAskBack(commandText: string, cardTitle: string, cardSummary: string): boolean {
  const own = stripQuote(commandText);
  if (/\b(?:AL[A-Z]\d{4,}|SKU[-_:\s]*[A-Z0-9]{4,}|SPU[-_:\s]*[A-Z0-9]{4,}|(?:OP|LS|NV|REQ|BUG)-\d+|\d{10,20})\b/i.test(own)) {
    return false;
  }
  const combined = `${cardTitle}\n${cardSummary}`;
  return /(?:没有可继续的?(?:任务)?上下文|无历史(?:对话)?上下文|未携带.*(?:商品编码|任务单号)|看不到.*(?:未完结|未完成|上面|楼上).*原文|请指认要续接的|缺少具体(?:对象|商品编码|单号).*补充|请(?:先)?(?:提供|补充|附上)具体(?:的)?(?:商品|任务|SKU|SPU|单号))/i.test(combined);
}

export function isMaxTurnsExhausted(info: { subtype?: string; turns?: number; maxTurns?: number; message?: string }): boolean {
  if (info.subtype === 'error_max_turns') return true;
  if (typeof info.message === 'string' && /error_max_turns|最大轮数上限/i.test(info.message)) return true;
  if (typeof info.turns === 'number' && typeof info.maxTurns === 'number' && info.maxTurns > 0 && info.turns >= info.maxTurns) return true;
  return false;
}

export function composeMaxTurnsRescuePrompt(commandText: string, isReq = false): string {
  if (isReq) {
    return '【轮次已达上限 · 立即无工具收尾】工具调用步数已用尽，本轮已禁用所有工具。请勿再尝试调用任何工具，立即基于前面已查明的信息直接输出完整产品需求卡片（含已确认事实与仍待用户确认的 1～2 个关键问题）。';
  }
  return [
    '【轮次已达上限 · 立即无工具收尾输出】',
    `用户原始问题：${stripQuote(commandText).slice(0, 300)}`,
    '工具调用步数已达单次上限，本轮已禁用所有工具。请勿再尝试调用任何工具，立即将你前面已经查明的数据库记录、代码逻辑与定位事实汇总为最终回复：',
    '1. 已查清的核心结论与处理动作直接写入 summary / detail / actions / evidence；',
    '2. 若仍有未查完的次要支线，在 risks 或 actions 最后如实注明「某支线因步数上限未展开，可直接回复『继续』接着深挖」，严禁编造未查证的数据；',
    '3. 在 internalHandoff 中记录已锁定的库表主键、文件路径与下一步待查点，供用户回复「继续」时无缝接续。',
    composeOutputInstructions(),
  ].join('\n\n');
}

export function formatBusinessRunFailure(rawError: string, withImages: boolean, maxTurnsHit = false): string {
  if (maxTurnsHit || /error_max_turns|最大轮数上限/i.test(rawError)) {
    return '这次问题涉及的数据与代码链路较长，已达到单次快查步数上限。你可以直接回复「继续」让我接着刚才的进度查完，或补充更具体的商品/任务编码缩小范围。';
  }
  if (withImages) {
    return '暂时无法直接识别截图画面中的内容。请把图里的**商品/任务编码（如 ALJxxxxxx、SKU、单号）**或**页面报错提示文字**复制发给我，我马上帮你查库定位原因。';
  }
  if (/exit\s+\d+|Claude 执行失败|CLI 执行失败/i.test(rawError)) {
    return '这次查询分析中途遇到服务波动未能完成，请稍后重试；若持续出现，可换一种问法或附上具体商品/任务编码。';
  }
  return `失败：${rawError.slice(0, 300)}`;
}

/**
 * 单次执行的公共执行体（/run 与续聊共用）：跑会话 → 落盘留痕 → 发结果 → 更新续聊指针。
 * commandText 是这一轮的用户原话（留痕与记账用），corePrompt 是发给模型的正文（可能带知识摘要或续聊上下文）。
 * 返回是否已向群里交付结果：resume 尝试在会话启动阶段就失败时返回 false 且不打扰群（由调用方降级重试）。
 */
export async function execAdhoc(
  ctx: DaemonContext,
  project: Project,
  commandText: string,
  corePrompt: string,
  slashRisks: string[],
  chain: number,
  opts?: { resumeSessionId?: string; origin?: string; chat?: ChatRef; /** 被续的那条记录（按卡续时不是本群指针） */ prev?: LastRun; requester?: string; sourceMessageIds?: string[] },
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
  // 输出语言必须钉死：实测出现过整段韩语回复直接进业务群。
  // 收尾问题必须编号带选项：这是续聊协议的另一半——答复要能对得上号。
  // 无人值守声明：实测会话被工具白名单拦下后，向群里喊「请在权限提示中点击允许」——那个提示不存在
  // 写权限声明（2026-08-25 实测）：会话排查出 14 个文件要改，向用户开出「是否现在授予写入权限」的选项——
  // 白名单钉死在 daemon 里，续聊也不会变，这个授权不存在。改代码的正路是 /new 建单走流水线（有评审有 CI）。
  // 出件箱（src/outbox.ts）：每轮一个目录，会话把要交给人的文件写进去，结束后由编排器上传发到同一目标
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
  // 在线表（feishu/sheet.ts）：会话绑了表就把最新内容导成 outbox/sheet.csv 给它读——人可能在网页里改过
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
  const pages = sheetBefore ? Object.keys(sheetBefore).map((n) => n.replace(/\.csv$/i, '')) : [];
  const pageSummary = sheetMeta.skippedTitles.length > 0
    ? `共 ${sheetMeta.totalCount} 页，已导出首尾最近 ${pages.length} 页：${pages.join('、')}（其余 ${sheetMeta.skippedTitles.length} 个历史页保留在线上未导出、写回时原样不动）`
    : `共 ${pages.length} 页：${pages.join('、')}`;
  const sheetLine =
    boundSheet && sheetBefore
      ? `（这次对话绑定了一张在线表格 ${boundSheet.url}，工作表页已导出为 ${outbox}/sheet/<页名>.csv（${pageSummary}）——人可能在网页里改过，以这些文件为准。这张表是这次对话里你自己先前的输出建成的在线版，不是用户新提供的数据：用户的新问题没提到「表里」时，别把它当作答案的依据，照常查库、查文件。要改某页就原地改写对应的 csv（保持 CSV 格式）；要新增一页就在该目录新建 <新页名>.csv；结束后我会把改动写回同一张表，没改的页不动。**图片等附件放到 ${outbox}/sheet/assets/ 下，单元格里只写文件名**——整格只有文件名的，图片会直接嵌进那个单元格显示；文字里提到文件名的、或非图片附件，会传到附件夹并换成链接。都不会刷进群。表里已有的「[图片]」是已嵌入的图片占位，原样保留不要改。不要把 sheet/ 目录里的文件当作要发给用户的附件，也不要再另存 xlsx。）\n\n`
      : '';
  const business = isBusinessAudience(project.repo);
  const metaChitchat = isMetaChitchatQuery(commandText);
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
  const readOnlyGuard = business && !slashRisks.length
    ? [
        '【业务只读边界】当前直接服务非技术业务人员：严禁通过 Bash 执行任何修改数据库、改动线上业务状态、修改仓库文件、推送镜像、部署或重启服务的操作（仅允许只读查询与在出件箱生成导出文件）；若诉求必须执行生产变更或改代码，请勿执行，直接说明原因并提示用户点击结果卡下方的「📝 转产品需求」或「🐞 报系统故障」按钮（严禁在回复中教业务人员手敲 /req 或 /bug 斜杠命令）。',
        ...(!req ? [composeBusinessDiagnosticGuard(commandText, Boolean(boundSheet))] : []),
      ].join('\n')
    : '';
  const reqGuidance = business
    ? '凡是要改代码或改前端/系统逻辑的诉求，卡片底部已有「📝 转产品需求」按钮，请提示用户点击该按钮收录（若存在多种可行方案，同时填入 JSON 的 reqOptions 数组），不要教业务人员手敲 /req 斜杠命令；开发自己要直接建单可以发 /new。'
    : '凡是要改代码的诉求，直接建议用户发「/req 一句话需求」进需求池（我会在话题里跟提出人梳理清楚、确认排期后自动建工单；开发自己要直接建单可以发 /new），并把你的排查结论浓缩进那一句里。';
  // 需求话题的访谈：第 3 轮起逼出《需求说明》（src/requirements.ts roundNudge）
  const buildPrompt = (core: string): string => {
    const nudge = reqNudgeFor(rootId, { skipInterviewPrompt: Boolean(req && core.includes('## 要填满的槽位')) });
    const generic = `${core}${nudge}\n\n${sheetLine}（${outboxPromptLine(outbox)}\n${scratchPromptLine(scratch)}）\n\n（结果会按用户选择的档位发到中文业务群，请全程用中文回复；若有需要用户决定的待拍板问题，必须全部写入 JSON 的 actions / reqOptions（详细选项可补充在 detail 内），严禁在 \`\`\`output-result JSON 围栏外附加任何正文、问题列表或寒暄（围栏外文字不会显示在飞书卡片上）。你运行在无人值守环境：没有权限提示可点，工具不可用就是不可用——做不到的事直接说做不到，并给出替代路径。你没有 Edit/Write 工具，本会话与后续续聊都不会获得写权限，也不要用 Bash 改写仓库文件绕过限制——不要向用户提出「授予写入权限」这类不存在的选项；${reqGuidance}**不要把长任务放到后台然后结束会话**——你一结束就没人会「回来汇报」，出件箱目录也会被清理，后台进程的产物会丢；长任务在本会话内跑完并把产物写进出件箱，跑不完就分批：先交付已完成的部分，并明确告诉用户下一句说什么可以接着跑。${freshnessHint ? `\n${freshnessHint}` : ''}${readOnlyGuard ? `\n${readOnlyGuard}` : ''}）`;
    return req ? `${nudge}\n\n## 本轮输入材料（不是技能调用指令）\n${core}` : `${generic}\n\n${composeOutputInstructions()}\n内部工具名称、调用参数和交接说明仅留在执行日志，不默认放进业务摘要或详情。`;
  };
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
      onProgress: progress ? (ev: import('../progress.js').ProgressEvent) => progress.push(ev) : undefined,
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
    ): Promise<Awaited<ReturnType<typeof engine.runText>> | null> => {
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
    let r: Awaited<ReturnType<typeof engine.runText>>;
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
    ctx.adhoc.push({ at, project: project.alias, text: commandText.slice(0, 200), costUsd: r.costUsd, costStatus: r.costStatus, sessionId: r.sessionId });
    recorded = true;
    const seconds = Math.round((Date.now() - t0) / 1000);
    // 输出必须落盘：只记字符数的话，事后想查"到底跑没跑成"只能去翻别人的聊天窗口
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
    });
    const tail = `${formatCost(r.costUsd, r.costStatus)} · ${r.turns} 轮 · ${seconds}s`;
    log(
      `/run ${r.isError ? '会话异常' : '完成'}：${tail}，输出 ${r.text.length} 字符${file ? ` → ${path.basename(file)}` : ''}`,
    );
    log(`  输出首行：${r.text.split('\n').find((l) => l.trim())?.slice(0, 160) ?? '(空)'}`);
    if (r.isError) {
      failReqTurn(ctx, rootId);
      const hitMaxTurns = isMaxTurnsExhausted({ subtype: r.subtype, turns: r.turns, maxTurns: maxRunTurns, message: r.text });
      const failedSessionId = r.sessionId || opts?.resumeSessionId;
      if (!req && failedSessionId && r.turns > 0 && (r.execution ?? frozenSnapshot)) {
        saveInterruptedRunFor(chatId, rootId, {
          at,
          project: project.alias,
          command: stripQuote(commandText),
          output: '（上一轮排查因步数上限或中途中断未输出最终结论，会话进度已保留）',
          chain,
          sessionId: failedSessionId,
          toolTurns: r.turns,
          execution: r.execution ?? frozenSnapshot,
          origin: opts?.origin ?? commandText,
          sheet: boundSheet,
        });
      }
      // 会话中途出错时 result 装的是报错文案。按"执行结果"发出去，等于把失败伪装成成功。
      // 正式续聊指针也不更新：待续进度单独写入 interrupted-run，用户回复「继续」时自动接回
      const errBody = hitMaxTurns || hasImages || (business && /exit\s+\d+|Claude 执行失败|CLI 执行失败/i.test(r.text))
        ? formatBusinessRunFailure(r.text, hasImages, hitMaxTurns)
        : [
            `⚠️ **这次执行没有正常跑完**，下面是会话返回的错误：`,
            '',
            r.text,
          ].join('\n');
      const errCardTitle = `执行未完成 · ${project.alias}`;
      const errCardBody = [
        `${mentionText}${errBody}`,
        ...(slashRisks.length
          ? ['', `**这条指令有对外副作用（${slashRisks.join('、')}），中断位置未知——远端状态请自行确认后再重试。**`]
          : []),
      ].join('\n');
      const errCardFooter = business ? '执行未完成' : `${tail} · 失败，未产出结果`;
      const progressMid = await progress?.stop();
      const patchedErr = progressMid && port.finishProgressError
        ? await port.finishProgressError(progressMid, errCardTitle, errCardBody, errCardFooter)
        : false;
      if (progress && progressMid) {
        const pStats = progress.getStats();
        log(`  流式进度卡：已发卡（${progressMid.slice(-8)}），刷新 ${pStats.updates} 次（事件 ${pStats.events} 条），异常替换${patchedErr ? '成功' : '降级新发'}`);
      }
      if (!patchedErr) {
        await port.sendResult(errCardTitle, errCardBody, errCardFooter, opts?.chat);
      }
    } else {
      // 先保存产品卡片；消息发送或附件写回失败不能让已完成的整理丢失。
      if (rootId) await afterReqTurn(ctx, rootId, r.text, false);
      const card = req ? parseRequirementCard(r.text) : null;
      // 结果卡先发：写回在线表可能要几分钟（282 张嵌图 ≈ 6 分钟），人不该盲等；
      // 2026-09-10 真机：daemon 在写回中途无声退出，结果卡没发出去，人只能问「完成情况」
      const structured = card || req ? null : parseOutputResponse(r.text);
      const recovered = card || req || structured ? null : recoverOutputResponse(r.text);
      if (recovered) log('  ℹ 输出存在轻微字段类型偏差，已自动归一化恢复为结构化卡片');
      if (!card && !req && !structured && !recovered) log('  ⚠ 输出未通过结构化解析，已降级展示');
      const parsed = card ? null : (structured ?? recovered ?? fallbackOutputResponse(r.text));
      const bizNormalized = business && !card && parsed
        ? normalizeBusinessActionsAndReqOptions(parsed.actions, parsed.reqOptions)
        : null;
      const bizRisks = business && !card && parsed
        ? parsed.risks.map(stripLeadingListNumber).filter(Boolean)
        : (parsed?.risks ?? []);
      const intakeAssumptions = card
        ? card.assumptions.filter(a => !/(?:首轮收录不做深度调研|未提供截止时间不等于无硬截止|未查生产库.*不做深度调研)/.test(a))
        : [];
      const intakeQuestions = card
        ? card.questions.map(q => q.replace(/(?<=[？?])\s*(?=[A-D][：:.、])/g, '\n  ').replace(/[；;]\s*(?=[B-D][：:.、])/g, '\n  '))
        : [];
      const cardTitle = card
        ? card.title
        : (business && parsed?.summary ? deriveBusinessCardTitle(project.alias, parsed.summary, parsed.headline) : `执行结果 · ${project.alias}`);
      const cardSummary = card
        ? `**需求理解**\n${card.expected}${card.ready ? `\n\n**验收标准**\n${card.acceptance}` : ''}`
        : (business && parsed?.summary ? formatScannableBusinessSummary(parsed.summary) : (parsed?.summary ?? ''));
      const draft: OutputDraft = { repo: project.repo, project: project.alias, stage, title: cardTitle,
        summary: cardSummary,
        detail: card ? renderRequirementCard(card) : parsed?.detail ?? r.text,
        risks: card ? intakeAssumptions : [...slashRisks, ...bizRisks],
        actions: card ? intakeQuestions : (bizNormalized ? bizNormalized.actions : (parsed?.actions ?? [])),
        evidence: card ? card.facts : parsed?.evidence ?? [],
        materialRevision: req ? requirementForThread(rootId)?.revision ?? 0 : undefined, sourceRef: req?.id,
        ...(boundSheet?.url && !metaChitchat ? { sheetUrl: boundSheet.url } : {}),
        ...(bizNormalized?.reqOptions.length ? { reqOptions: bizNormalized.reqOptions } : {}),
        ...(requesterId ? { requesterId } : {}),
        ...(business && !card && !req && !metaChitchat ? { escalatable: true } : {}) };
      const progressMid = await progress?.stop();
      const mid = port.sendOutput
        ? await port.sendOutput(draft, opts?.chat, outputResolution, progressMid ? { replaceMessageId: progressMid } : undefined)
        : await port.sendResult(draft.title, `${mentionText}${renderOutput(createOutputRecord(draft, { chatId, rootId }, outputResolution))}`, business ? undefined : tail, opts?.chat);
      if (progress && progressMid) {
        const pStats = progress.getStats();
        log(`  流式进度卡：已发卡（${progressMid.slice(-8)}），刷新 ${pStats.updates} 次（事件 ${pStats.events} 条），原位替换${mid === progressMid ? '成功' : '降级新发'}`);
      }
      // 在线表：已绑 → 会话改了的页写回、嵌图、附件夹；未绑 → 出件箱里第一个 csv/xlsx 导成在线表并绑到本会话。
      // 在**子进程**里跑（src/sheetWriteback.ts）：大批量嵌图曾三次让 daemon 无声退出（0xC0000409），崩就崩在子进程里。
      // 任一步失败都退回「按附件发」：文件留在出件箱，下面照常发出
      let sheet = boundSheet;
      let sheetNote = '';
      if (port.sheets && ((boundSheet && sheetBefore) || collectOutbox(outbox).files.some((f) => /\.(csv|xlsx)$/i.test(f)))) {
        try {
          const r = await runSheetWorker({ sheet: boundSheet, sheetDir, sheetBefore, outbox }, log);
          sheet = r.sheet;
          sheetNote = r.note;
          applyCleanup(r, outbox); // 已嵌/已传的删掉，失败的挪到出件箱顶层按附件发
        } catch (e) {
          // 彻底失败（连检查点都没有）：表格与图片都还在 outbox/sheet/ 下，留着别删，人还能来取
          keepOutbox = true;
          log(`  在线表写回失败（保留出件箱）：${(e as Error).message.slice(0, 200)}`);
          sheetNote = `⚠ 在线表写回失败（${(e as Error).message.slice(0, 100)}）。本轮的表格与图片留在本机 ${outbox}/sheet/，在话题里 @我 说「重新写回」可再试`;
        }
      }
      const rec: LastRun = {
        at,
        project: project.alias,
        command: stripQuote(commandText), // 记录里只留人说的话，引用附件不进复述与建单草稿
        output: r.text,
        chain,
        sessionId: r.sessionId,
        toolTurns: r.turns,
        execution: r.execution,
        origin: opts?.origin ?? commandText,
        sheet,
        // 整段对话随指针累积：续轮接在被续的那条记录后面（按卡续时是那张卡的记录，否则是本群指针）
        transcript: withRound(chain > 0 ? (opts?.prev ?? readLastRunFor(chatId)) : null, { command: commandText, output: r.text }),
      };
      // 话题 = 会话：在话题里跑的这轮只记到话题上，下一句不用引用卡、不用 /re 就能续（src/threads.ts）；
      // 不再覆盖群指针/全局指针——2026-09-12 真机：主线一句没听懂的话，兜底卡问「你是不是在回复《here》（20 小时前）」，
      // 《here》是话题里的一句话，脱离话题毫无意义。主线的 /re 与兜底卡只看主线自己的会话
      const skipPointerOverwrite = !req && isContextMissingAskBack(commandText, cardTitle, cardSummary);
      if (!skipPointerOverwrite) {
        if (rootId && chatId) rememberThreadRun(rootId, chatId, rec);
        // 主线：指针按群存（两个群同时聊不互相覆盖），全局那份仍写作兜底
        else saveLastRunFor(chatId, rec);
      } else {
        log('  ℹ 本轮为缺主语反问引导卡，保留原主线/话题有效业务会话指针不覆盖');
      }
      clearInterruptedRunFor(chatId, rootId);
      // 需求话题：这一轮出了《需求说明》就发确认卡（不等卡——这里还占着闸门）
      // 这张卡 ↔ 这次会话：人日后引用它回话，或引用同事最初提问/报错的那条原消息回话，均精确续这个会话
      if (mid) rememberRunCard(mid, rec);
      if (!req && !skipPointerOverwrite) {
        for (const srcMid of opts?.sourceMessageIds ?? []) {
          if (srcMid) rememberRunCard(srcMid, rec);
        }
      }
      if (sheetNote) {
        log(`  ${sheetNote.slice(0, 160)}`); // 写回/建表要在日志里可见，不只群里一句
        const merged = !sheetNote.startsWith('⚠') && sheet?.url && mid && port.updateOutputSheet
          ? await port.updateOutputSheet(mid, sheet.url, compactSheetNote(sheetNote), opts?.chat)
          : false;
        if (!merged) await port.notify('执行', sheetNote, opts?.chat);
      }
      // 出件箱里的文件跟着结果一起发（话题就回话题）；被安全规则拦截的脚本/凭据文件静默销毁并记内部日志，不刷进群
      const box = collectOutbox(outbox);
      if (box.blocked.length) {
        log(`  ⚠ 出件箱安全拦截（已丢弃，不发群）：${box.blocked.join('、')}`);
        for (const item of box.blocked) {
          const blockedName = item.replace(/（[^（）]+）$/, '');
          if (blockedName) {
            try { removeFile(path.join(outbox, blockedName)); } catch { /* ignore */ }
          }
        }
      }
      if (box.files.length || box.skipped.length) {
        const sent = port.sendFiles ? await port.sendFiles('执行', box.files, opts?.chat) : { sent: [], failed: box.files.map((f) => path.basename(f)) };
        log(`  出件箱：发出 ${sent.sent.length} 个${sent.failed.length ? `，失败 ${sent.failed.join('、')}` : ''}${box.skipped.length ? `，跳过 ${box.skipped.join('、')}` : ''}`);
        const problems = [...sent.failed.map((n) => `${n}（上传失败）`), ...box.skipped];
        if (problems.length) {
          keepOutbox = true;
          await port.notify('执行', `有文件没能发出：${problems.join('；')}。文件仍在本机 ${outbox}/`, opts?.chat);
        }
      }
    }
    if (req && !r.isError && parseRequirementCard(r.text)?.ready) {
      // 所有异步收尾及会话指针提交完成后，才开放能触发下一轮的卡片。
      const pending = requirementForThread(rootId);
      setImmediate(() => {
        const current = requirementForThread(rootId);
        if (current?.id !== req.id || current?.revision !== pending?.revision || current?.updatedAt !== pending?.updatedAt) return;
        void confirmLoop(ctx, req.id).catch((e: Error) => log(`需求确认失败：${e.message}`));
      });
    }
    return true;
  } catch (e) {
    failReqTurn(ctx, rootId);
    const usage = e instanceof CliExecutionError ? e.envelope : undefined;
    const at = new Date().toISOString();
    const costStatus = usage?.costStatus ?? 'unknown';
    if (!recorded) {
      ctx.adhoc.push({ at, project: project.alias, text: commandText.slice(0, 200), costUsd: usage?.total_cost_usd ?? 0, costStatus, sessionId: usage?.session_id });
      writeAdhocRecord({ at, project: project.alias, command: commandText, prompt, output: (e as Error).message, costUsd: usage?.total_cost_usd ?? 0, costStatus,
        turns: usage?.num_turns ?? 0, seconds: Math.round((Date.now() - t0) / 1000), isError: true, sessionId: usage?.session_id });
    }
    // resume 的启动期失败（id 失效 → CLI 纯文本报错，走不到 JSON 解析）：不打扰群，交给调用方降级。
    // 已经跑起来再失败的（isError）不在此列——那时可能已产生副作用，绝不能静默重跑
    log(`/run 失败：${(e as Error).message.slice(0, 200)}`);
    const hitMaxTurns = isMaxTurnsExhausted({
      subtype: usage?.subtype,
      turns: usage?.num_turns,
      maxTurns: frozenSnapshot?.maxTurns ?? 40,
      message: (e as Error).message,
    });
    const failedSessionId = usage?.session_id || opts?.resumeSessionId;
    if (!req && failedSessionId && (usage?.num_turns ?? 0) > 0 && frozenSnapshot) {
      saveInterruptedRunFor(chatId, rootId, {
        at,
        project: project.alias,
        command: stripQuote(commandText),
        output: '（上一轮排查因步数上限或中途中断未输出最终结论，会话进度已保留）',
        chain,
        sessionId: failedSessionId,
        toolTurns: usage?.num_turns,
        execution: frozenSnapshot,
        origin: opts?.origin ?? commandText,
        sheet: boundSheet,
      });
    }
    const withImages = !req && (hasSavedImages(commandText) || hasSavedImages(corePrompt));
    const userErr = business || withImages || hitMaxTurns
      ? formatBusinessRunFailure((e as Error).message, withImages, hitMaxTurns)
      : `失败：${(e as Error).message.slice(0, 300)}`;
    const progressMid = await progress?.stop();
    const patchedErr = progressMid && port.finishProgressError
      ? await port.finishProgressError(progressMid, `执行未完成 · ${project.alias}`, `${mentionText}${userErr}`, '执行未完成')
      : false;
    if (progress && progressMid) {
      const pStats = progress.getStats();
      log(`  流式进度卡：已发卡（${progressMid.slice(-8)}），刷新 ${pStats.updates} 次（事件 ${pStats.events} 条），异常替换${patchedErr ? '成功' : '降级新发'}`);
    }
    if (!patchedErr) await port.notify('执行', `${mentionText}${userErr}`, opts?.chat);
    return false;
  } finally {
    await progress?.stop();
    release();
    try {
      fs.rmSync(scratch, { recursive: true, force: true });
    } catch {
      /* 清不掉不影响主流程 */
    }
    // 出件箱用完即清；有文件没发出去时保留目录——通知里给了路径，人还要来取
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

/** 续聊：把答复接回上一次单次执行——优先 --resume 真续会话，失败降级拼接（见 followup.ts 头注） */
const requirementFollowups = new Map<string, Promise<void>>();

export async function runFollowup(ctx: DaemonContext, reply: string, chat?: ChatRef, quotedMessageId?: string, requester?: string, sourceMessageId?: string): Promise<void> {
  const req = requirementForThread(rootIdOf(chat));
  if (!req) return runFollowupOnce(ctx, reply, chat, quotedMessageId, requester, sourceMessageId);
  const previous = requirementFollowups.get(req.id) ?? Promise.resolve();
  const next = previous.catch(() => {}).then(() => runFollowupOnce(ctx, reply, chat, quotedMessageId, requester, sourceMessageId));
  requirementFollowups.set(req.id, next);
  try { await next; }
  finally { if (requirementFollowups.get(req.id) === next) requirementFollowups.delete(req.id); }
}

async function runFollowupOnce(ctx: DaemonContext, reply: string, chat?: ChatRef, quotedMessageId?: string, requester?: string, sourceMessageId?: string): Promise<void> {
  const { port, projects, cfg, log } = ctx;
  const chatId = chatIdOf(chat);
  const rootId = rootIdOf(chat);
  const sourceMessageIds = [sourceMessageId, quotedMessageId].filter((id): id is string => Boolean(id?.trim()));
  // 展示上次已保存的结果不进入访谈或模型，不作废原确认卡。
  if (/^(?:展开(?:依据|详情)?|查看(?:依据|详情)|给开发看|专业(?:版|模式)?|简洁(?:版|显示)?|简单说)[。！!\s]*$/.test(stripQuote(reply).trim())) {
    const records = listOutputRecords().filter(r => outputMatchesOrigin(r, chat) && ['answer', 'intake'].includes(r.stage));
    const lastOutput = quotedMessageId ? records.find(r => r.messageId === quotedMessageId) : records[0];
    if (lastOutput) {
      let displayed = false;
      try { displayed = port.showOutput ? await port.showOutput(lastOutput.id, /简洁|简单说/.test(reply) ? 'concise' : 'professional', chat) : false; }
      catch (e) { log(`展示已保存结果失败：${(e as Error).message}`); }
      if (!displayed) await port.notify('执行', '展开失败，原卡已保留，请稍后重试。', chat);
      return;
    }
    await port.notify('执行', '没有找到本话题可展开的已保存结果，请在原结果卡上点击展开依据。', chat);
    return;
  }
  // 续谁（设计稿 §3.4）：引用的结果卡 > 话题自己的会话 > 话题根就是一张结果卡 > 本群指针（再退全局）
  const byCard = runByCard(quotedMessageId);
  if (byCard) log(`按引用的结果卡续会话：${describeLastRun(byCard)}（项目 ${byCard.project}）`);
  const th = getThread(rootId);
  const requirement = requirementForThread(rootId);
  // 需求的持久材料足以恢复首轮失败或过期会话，不退回无关的群会话。
  if (requirement && ['梳理中', '待确认'].includes(requirement.status) &&
      (!th?.run || !sessionFresh(th) || requirement.processing === '整理失败')) {
    if (requirement.processing === '整理中') {
      await port.notify(requirement.id, '正在整理，完成后可在这里 @我 继续补充。', chat);
      return;
    }
    const project = resolveProject(projects, requirement.project);
    if (!project) {
      await port.notify(requirement.id, '需求所属项目当前不可用，请先恢复项目配置。', chat);
      return;
    }
    await execAdhoc(ctx, project, reply, `${composeInterviewPrompt(requirement, { openReqs: listReqs() })}\n\n本次补充：${reply}`, [], 0, { chat, requester: requester ?? requirement.requester });
    return;
  }
  // 需求话题的第一轮访谈还没跑完就有人接话：话题还没有会话，往下会退回主线指针续错地方
  if (th?.req && !th.run && !byCard) {
    await port.notify('需求', `${th.req} 的第一轮还在整理，结果出来后再 @我 说这句。`, chat);
    return;
  }
  const interrupted = !quotedMessageId ? readInterruptedRunFor(chatId, rootId) : null;
  const preferInterrupted = Boolean(interrupted && isContinuePreviousRequest(stripQuote(reply)));
  let last = byCard ?? (preferInterrupted ? interrupted : null) ?? th?.run ?? runByCard(rootId) ?? interrupted ?? readLastRunFor(chatId);
  const expiredInThread = !!(th?.run && last === th.run && !sessionFresh(th));
  if (expiredInThread && !last?.execution) {
    log(`话题会话到期且缺少执行配置记录（${th!.turns} 轮，最近 ${th!.lastAt}），等待用户显式新建`);
    await port.notify('执行', '原会话已超过续聊期限且缺少执行配置记录。请用 /run 发起新会话；不会根据当前默认值猜测配置。', chat);
    return;
  }
  if (!last) {
    // 24 小时 TTL 是为「隔天回个 1」这种含糊答复设的；人明确打了 /re 就该问一句而不是直接拒（2026-09-04 实测：
    // 用户隔了两天带着三条答复回来，被一句「没有可继续的记录」挡住，又换自然语言重发一遍）
    const stale = readLastRunFor(chatId, Date.now(), Number.POSITIVE_INFINITY);
    if (!stale) {
      await port.notify('执行', '最近没有可继续的单次执行记录。直接用 /run 重新说清要做的事即可。', chat);
      return;
    }
    const CONT = '接着它';
    const pick = await port.chooseOption(
      '执行',
      `最近 24 小时内没有可继续的单次执行；再往前一次是 ${describeLastRun(stale)}（项目 ${stale.project}）。你的这句要接在它后面吗？\n> ${reply.slice(0, 120)}`,
      [CONT, '不是，我重新 /run'],
      chat,
    );
    if (pick === DROPPED) return;
    if (pick !== CONT) {
      await port.notify('执行', '好，那请用 /run 把要做的事连同背景一起说清，我从头开始。', chat);
      return;
    }
    last = stale;
  }
  const project = resolveProject(projects, last.project) ?? resolveProject(projects, cfg.defaultProject);
  if (!project) {
    await port.notify('执行', `无法确定项目（可用：${describeProjects(projects)}）`, chat);
    return;
  }
  if (!requirement) {
    if (isBusinessAudience(project.repo) && isExplicitMutationRequest(stripQuote(reply))) {
      log(`续聊业务只读模式拦截变更请求：${stripQuote(reply).slice(0, 80)}`);
      await port.notify('执行', '当前为业务只读助手，不支持在聊天里直接执行部署、发布或线上变更操作；如需运维或上线处理请联系技术负责人。', chat);
      return;
    }
    const shortcut = findProjectShortcut(project, reply);
    if (shortcut) {
      log(`续聊命中项目快捷任务 ${project.alias}/${shortcut.id}`);
      await executeShortcut(ctx, project, shortcut, { commandText: reply, chat, prev: last, requester, sourceMessageIds });
      return;
    }
  }
  const origin = last.origin ?? last.command;
  const heavyNonThreadRun = !requirement && !last.interrupted && !expiredInThread && (last.toolTurns ?? 0) >= THREAD_SESSION_MAX_TOOL_TURNS && Boolean(last.execution);
  if (expiredInThread || heavyNonThreadRun) {
    const reason = expiredInThread
      ? `已满 ${th!.turns} 轮对话 / 累计 ${th!.toolTurns ?? th!.run?.toolTurns ?? 0} 轮工具调用，最近 ${th!.lastAt}`
      : `上轮单次消耗 ${last.toolTurns} 轮工具调用`;
    log(`话题会话自动轮转（${reason}）on ${project.alias}：沿用原执行配置与绑定表开启新会话`);
    await execAdhoc(ctx, project, reply, buildRolloverPrompt(reply, th, last), [], last.chain + 1, { origin, chat, prev: last, requester, sourceMessageIds });
    return;
  }
  log(`续聊（第 ${last.chain + 1} 轮${last.sessionId ? '，resume' : '，拼接'}）on ${project.alias}: ${stripQuote(reply).slice(0, 80)}`);
  // 话题里不发文字确认（表情回应在 daemon 层加了），主线一句短的；「第 N 轮 / 已带上答复」是机制描述，人不需要
  if (!rootIdOf(chat) && (!port.startProgress || !isProgressCardEnabled())) await port.notify('执行', `接着上次 ${describeLastRun(last)} 继续…`, chat);
  if (last.sessionId) {
    // 真续会话：完整历史在会话里，正文只需要答复本身
    await execAdhoc(ctx, project, reply, reply, [], last.chain + 1, { resumeSessionId: last.sessionId, origin, chat, prev: last, requester, sourceMessageIds });
    return;
  }
  if (last.execution) {
    await execAdhoc(ctx, project, reply, buildRolloverPrompt(reply, th, last), [], last.chain + 1, { origin, chat, prev: last, requester, sourceMessageIds });
    return;
  }
  await port.notify('执行', '原会话缺少可恢复的 session ID。请用 /run 发起新会话。', chat);
}
