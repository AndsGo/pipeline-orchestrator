import { composeFollowupPrompt, stripQuote, type LastRun } from '../followup.js';
import { outboxPromptLine, scratchPromptLine } from '../outbox.js';
import { composeOutputInstructions } from '../output/presentation.js';
import { readProfile } from '../profile.js';
import { expiredSessionBrief, type ThreadRec } from '../threads.js';
import { audienceOf } from '../voice.js';
import { requirementForThread, reqNudgeFor } from './reqFlow.js';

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

export interface ComposeAdhocPromptParams {
  core: string;
  req: boolean;
  rootId?: string;
  outbox: string;
  scratch: string;
  boundSheet?: LastRun['sheet'];
  sheetBefore: Record<string, string> | null;
  sheetMeta: { totalCount: number; skippedTitles: string[] };
  business: boolean;
  slashRisks: string[];
  commandText: string;
  freshnessHint: string;
  rbacRestriction?: string;
}

/** 组装单次执行发送给引擎的完整提示词（在线表说明、出件箱、只读护栏、新鲜度与 JSON 输出约束） */
export function composeAdhocPrompt(p: ComposeAdhocPromptParams): string {
  const pages = p.sheetBefore ? Object.keys(p.sheetBefore).map((n) => n.replace(/\.csv$/i, '')) : [];
  const pageSummary = p.sheetMeta.skippedTitles.length > 0
    ? `共 ${p.sheetMeta.totalCount} 页，已导出首尾最近 ${pages.length} 页：${pages.join('、')}（其余 ${p.sheetMeta.skippedTitles.length} 个历史页保留在线上未导出、写回时原样不动）`
    : `共 ${pages.length} 页：${pages.join('、')}`;
  const sheetLine =
    p.boundSheet && p.sheetBefore
      ? `（这次对话绑定了一张在线表格 ${p.boundSheet.url}，工作表页已导出为 ${p.outbox}/sheet/<页名>.csv（${pageSummary}）——人可能在网页里改过，以这些文件为准。这张表是这次对话里你自己先前的输出建成的在线版，不是用户新提供的数据：用户的新问题没提到「表里」时，别把它当作答案的依据，照常查库、查文件。要改某页就原地改写对应的 csv（保持 CSV 格式）；要新增一页就在该目录新建 <新页名>.csv；结束后我会把改动写回同一张表，没改的页不动。**图片等附件放到 ${p.outbox}/sheet/assets/ 下，单元格里只写文件名**——整格只有文件名的，图片会直接嵌进那个单元格显示；文字里提到文件名的、或非图片附件，会传到附件夹并换成链接。都不会刷进群。表里已有的「[图片]」是已嵌入的图片占位，原样保留不要改。不要把 sheet/ 目录里的文件当作要发给用户的附件，也不要再另存 xlsx。）\n\n`
      : '';
  const readOnlyGuard = p.business && !p.slashRisks.length
    ? [
        '【业务只读边界】当前直接服务非技术业务人员：严禁通过 Bash 执行任何修改数据库、改动线上业务状态、修改仓库文件、推送镜像、部署或重启服务的操作（仅允许只读查询与在出件箱生成导出文件）；若诉求必须执行生产变更或改代码，请勿执行，直接说明原因并提示用户点击结果卡下方的「📝 转产品需求」或「🐞 报系统故障」按钮（严禁在回复中教业务人员手敲 /req 或 /bug 斜杠命令）。',
        ...(!p.req ? [composeBusinessDiagnosticGuard(p.commandText, Boolean(p.boundSheet))] : []),
      ].join('\n')
    : '';
  const reqGuidance = p.business
    ? '凡是要改代码或改前端/系统逻辑的诉求，卡片底部已有「📝 转产品需求」按钮，请提示用户点击该按钮收录（若存在多种可行方案，同时填入 JSON 的 reqOptions 数组），不要教业务人员手敲 /req 斜杠命令；开发自己要直接建单可以发 /new。'
    : '凡是要改代码的诉求，直接建议用户发「/req 一句话需求」进需求池（我会在话题里跟提出人梳理清楚、确认排期后自动建工单；开发自己要直接建单可以发 /new），并把你的排查结论浓缩进那一句里。';

  const hasReq = Boolean(p.req && requirementForThread(p.rootId));
  const nudge = reqNudgeFor(p.rootId, { skipInterviewPrompt: Boolean(p.req && p.core.includes('## 要填满的槽位')) });
  if (p.req || hasReq) return `${nudge}\n\n## 本轮输入材料（不是技能调用指令）\n${p.core}`;

  const generic = `${p.core}${nudge}\n\n${sheetLine}（${outboxPromptLine(p.outbox)}\n${scratchPromptLine(p.scratch)}）\n\n（结果会按用户选择的档位发到中文业务群，请全程用中文回复；若有需要用户决定的待拍板问题，必须全部写入 JSON 的 actions / reqOptions（详细选项可补充在 detail 内），严禁在 \`\`\`output-result JSON 围栏外附加任何正文、问题列表或寒暄（围栏外文字不会显示在飞书卡片上）。你运行在无人值守环境：没有权限提示可点，工具不可用就是不可用——做不到的事直接说做不到，并给出替代路径。你没有 Edit/Write 工具，本会话与后续续聊都不会获得写权限，也不要用 Bash 改写仓库文件绕过限制——不要向用户提出「授予写入权限」这类不存在的选项；${reqGuidance}**不要把长任务放到后台然后结束会话**——你一结束就没人会「回来汇报」，出件箱目录也会被清理，后台进程的产物会丢；长任务在本会话内跑完并把产物写进出件箱，跑不完就分批：先交付已完成的部分，并明确告诉用户下一句说什么可以接着跑。${p.freshnessHint ? `\n${p.freshnessHint}` : ''}${p.rbacRestriction ? `\n${p.rbacRestriction}` : ''}${readOnlyGuard ? `\n${readOnlyGuard}` : ''}）`;
  return `${generic}\n\n${composeOutputInstructions()}\n内部工具名称、调用参数和交接说明仅留在执行日志，不默认放进业务摘要或详情。`;
}
