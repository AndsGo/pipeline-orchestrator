import { fetchGlossaryBrief, fetchKnowledgeBrief } from '../../bitable/sync.js';
import { isProjectSlashCommand } from '../../commands.js';
import { PLUGIN_DIR } from '../../config.js';
import { cleanDisplayTitle, sanitizeUserDisplayText } from '../../followup.js';
import { describeProjects, mentionedProject, resolveProject } from '../../projects.js';
import { describeSlashTarget, resolveSlashTarget } from '../../slashTarget.js';
import { readSticky, writeSticky } from '../../sticky.js';
import { type ChatRef, chatIdOf, rootIdOf } from '../../ports.js';
import { isProgressCardEnabled } from '../../progress.js';
import { executeShortcut, findProjectShortcut } from '../../shortcuts.js';
import type { CommandOf, DaemonContext } from '../context.js';
import { isBusinessAudience, isExplicitMutationRequest, isMetaChitchatQuery } from '../adhoc.js';
import { isCaseMemoryEnabled, recallRelevantCases, renderCaseMemoryBrief } from '../../memory/caseIndex.js';
import { atText, isFeishuUserOpenId } from '../../feishu/card.js';
import { checkRbacPreFlight } from '../../rbac/guard.js';

export async function handle(ctx: DaemonContext, c: CommandOf<'run'>, sender: string, chat?: ChatRef): Promise<void> {
  const { port, projects, cfg, log } = ctx;
  // 单次执行：低预算、不建工单、不进看板。工具里有 Bash——这不是只读通道，能跑测试也能跑部署脚本
  let project = resolveProject(projects, c.project);
  // 多项目路由（2026-08-26「navo」实测）：消息里指名项目优先于默认回落；疑似拼错先问、绝不猜
  if (!project && projects.length > 1) {
    const m = mentionedProject(projects, c.text);
    if (m?.exact) project = m.project;
    else if (m) {
      const others = projects.filter((p) => p.alias !== m.project.alias).map((p) => p.alias);
      const pick = await port.chooseOption(
        '执行',
        `你是想在项目 **${m.project.alias}** 上执行吗（消息里的写法没完全对上项目名）？\n> ${cleanDisplayTitle(c.text, 120)}`,
        [`${m.project.alias}（推荐）`, ...others, '取消'],
        chat,
      );
      if (pick === '取消') {
        await port.notify('执行', '已取消', chat);
        return;
      }
      project = projects.find((p) => pick.startsWith(p.alias)) ?? null;
    }
  }
  // 群绑定：这个群就是这个项目（/bind）；再往后是项目粘性（本群最近明确指过的项目，见 sticky.ts）
  if (!project && chat) project = projects.find((p) => p.chatId === chatIdOf(chat)) ?? null;
  if (!project && chat) project = readSticky(chatIdOf(chat)!, projects);
  project ??= resolveProject(projects, cfg.defaultProject);
  if (!project) {
    await port.notify('执行', `无法确定项目（可用：${describeProjects(projects)}）`, chat);
    return;
  }
  // 记粘性：绑定群不记（群即项目），未绑定群沿用这次的归属
  if (chat && !projects.some((p) => p.chatId === chatIdOf(chat))) writeSticky(chatIdOf(chat)!, project.alias);
  const sourceMessageIds = [c.messageId, c.quotedMessageId].filter((id): id is string => Boolean(id?.trim()));
  const isSlashCmd = isProjectSlashCommand(c.text);
  const shortcut = !isSlashCmd ? findProjectShortcut(project, c.text) : null;
  const rbacGate = checkRbacPreFlight({
    sender,
    cmdKind: 'run',
    project,
    text: c.text,
    isSlashRun: isSlashCmd,
    isShortcut: Boolean(shortcut),
  });
  if (rbacGate.auditWarning) {
    log(`  [RBAC 影子审计] sender=${sender} role=${rbacGate.principal.role} stage=${rbacGate.stage} rule=${rbacGate.rule}`);
  }
  if (!rbacGate.allowed) {
    log(`  [RBAC 拦截] sender=${sender} role=${rbacGate.principal.role} stage=${rbacGate.stage} rule=${rbacGate.rule}`);
    const mention = isFeishuUserOpenId(sender) ? `${atText(sender)} ` : '';
    await port.notify('权限', `${mention}${rbacGate.userMessage}`, chat);
    return;
  }
  if (shortcut) {
    log(`/run 命中项目快捷任务 ${project.alias}/${shortcut.id}`);
    await executeShortcut(ctx, project, shortcut, { commandText: c.text, chat, requester: sender, sourceMessageIds });
    return;
  }
  let slashRisks: string[] = []; // 执行失败时要据此提醒"远端状态未知"
  log(`/run on ${project.alias}${isSlashCmd ? '（斜杠指令）' : ''}: ${c.text.slice(0, 100)}`);
  // 斜杠指令是个黑盒（可能是只读检查，也可能往镜像仓库推 latest）：先解析清楚，再让人确认
  if (isSlashCmd) {
    const target = resolveSlashTarget(project.repo, c.text, PLUGIN_DIR);
    if (target.kind === 'unknown') {
      log(`/run 找不到 /${target.name}${target.suggestion ? `（最接近：/${target.suggestion}）` : ''}`);
      await port.notify(
        '执行',
        target.suggestion
          ? `${project.alias} 里没有 \`/${target.name}\`，你是不是想跑 \`/${target.suggestion}\`？`
          : `${project.alias} 里没有 \`/${target.name}\`。要问问题就直接写自然语言，不用加斜杠`,
        chat, // 回到来源群（拆分时发现的历史遗漏）
      );
      return; // 不花钱让模型去"讨论"一个不存在的命令
    }
    slashRisks = target.risks ?? [];
    log(`  解析为 ${target.origin} ${target.file}${slashRisks.length ? `｜风险：${slashRisks.join('、')}` : ''}`);
    if (!(await port.confirmCommand('执行', describeSlashTarget(target, project.alias), chat))) {
      log(`/run 已取消：/${target.name}`);
      await port.notify('执行', '已取消，没有任何改动', chat);
      return;
    }
    log(`  已确认，开始执行 /${target.name}`); // 确认到完成之间可能几分钟，中间没日志会被误判为"点击没落地"
  } else if (c.sideEffect) {
    if (isBusinessAudience(project.repo)) {
      if (isExplicitMutationRequest(c.text)) {
        log(`/run 业务只读模式拦截变更请求：${c.text.slice(0, 80)}`);
        await port.notify('执行', '当前为业务只读助手，不支持在聊天里直接执行部署、发布或线上变更操作；如需运维或上线处理请联系技术负责人。', chat);
        return;
      }
      log(`/run 业务只读模式：跳过技术副作用确认卡，按只读边界执行：${c.text.slice(0, 80)}`);
    } else {
      // 自然语言同样能触发部署（"帮我把镜像推一下"）：闸门认的是意图，不是斜杠语法。
      // 这里没法像斜杠指令那样列出具体命令——诚实地说明这一点，别假装知道会跑什么
      log(`/run 判定为有对外副作用，先确认：${c.text.slice(0, 80)}`);
      const what = [
        `即将在 **${project.alias}** 执行（自然语言指令）：`,
        '',
        `> ${sanitizeUserDisplayText(c.text).slice(0, 300)}`,
        '',
        '⚠️ 我判断这件事**会影响本机之外的东西**（部署／推送／发布之类）。',
        '这不是预先写好的命令，**具体会跑什么由会话临场决定，我无法提前列出**。',
        '想要可预期的执行，请直接用 `/run /<指令名>`（那样卡片会列出确切命令）。',
        '',
        '_单次执行：有 Bash 权限、不建工单、不进流水线评审。取消不会有任何改动。_',
      ].join('\n');
      if (!(await port.confirmCommand('执行', what, chat))) {
        log('/run 已取消（自然语言副作用指令）');
        await port.notify('执行', '已取消，没有任何改动', chat);
        return;
      }
      slashRisks = ['自然语言判定的对外副作用'];
      log('  已确认，开始执行');
    }
  }
  if (!rootIdOf(chat) && (!port.startProgress || !isProgressCardEnabled())) await port.notify('执行', `在 ${project.alias} 上执行：${cleanDisplayTitle(c.text, 80)}…`, chat);
  // 命中相关经验/术语/近期同类历史案例就带上（无关时为空串，简单问题不受噪音干扰）；斜杠指令不能前置任何文字，否则展不开
  const kbBrief = isSlashCmd ? '' : await fetchKnowledgeBrief(c.text, project.alias, 6, { businessAudience: isBusinessAudience(project.repo) });
  const glBrief = isSlashCmd ? '' : await fetchGlossaryBrief(c.text, project.alias);
  const caseHits = !isSlashCmd && isCaseMemoryEnabled() && !isMetaChitchatQuery(c.text)
    ? recallRelevantCases(c.text, project.alias, { limit: 2 })
    : [];
  const caseBrief = renderCaseMemoryBrief(caseHits);
  // 条目行以「- **」开头；此前用 行数-3 推算，恒少报一条（1 头 + N 条 + 1 空行）——日志不许撒谎，哪怕小事
  if (kbBrief) log(`  注入知识提示 ${kbBrief.split('\n').filter((l) => l.startsWith('- **')).length} 条`);
  if (glBrief) log(`  注入术语 ${glBrief.split('\n').filter((l) => l.startsWith('- 「')).length} 条`);
  if (caseHits.length) log(`  注入同类历史案例 ${caseHits.length} 条（最高分 ${caseHits[0].score}）`);
  const brief = [glBrief, kbBrief, caseBrief].filter(Boolean).join('\n');
  await ctx.execAdhoc(project, c.text, `${brief ? `${brief}\n---\n` : ''}${c.text}`, slashRisks, 0, { chat, requester: sender, sourceMessageIds });
}
