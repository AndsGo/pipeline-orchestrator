import type { Command } from '../../commands.js';
import { atText, isFeishuUserOpenId } from '../../feishu/card.js';
import type { ChatRef } from '../../ports.js';
import { projectOfTicket, resolveProject } from '../../projects.js';
import { checkRbacPreFlight } from '../../rbac/guard.js';
import { readSnapshot } from '../../ticket.js';
import type { CommandOf, DaemonContext } from '../context.js';
import * as addproject from './addproject.js';
import * as amend from './amend.js';
import * as answer from './answer.js';
import * as bind from './bind.js';
import * as dashboard from './dashboard.js';
import * as followup from './followup.js';
import * as help from './help.js';
import * as list from './list.js';
import * as newTicket from './new.js';
import * as note from './note.js';
import * as pool from './pool.js';
import * as pause from './pause.js';
import * as req from './req.js';
import * as bug from './bug.js';
import * as resume from './resume.js';
import * as rewind from './rewind.js';
import * as run from './run.js';
import * as status from './status.js';
import * as unknown from './unknown.js';
import * as use from './use.js';

export type Handler<K extends Command['kind']> = (ctx: DaemonContext, cmd: CommandOf<K>, sender: string, chat?: ChatRef) => Promise<void>;

/** kind → 处理器。映射类型按 Command['kind'] 穷举：新增一种指令没配处理器，tsc 直接报错 */
export const handlers: { [K in Command['kind']]: Handler<K> } = {
  help: help.handle,
  dashboard: dashboard.handle,
  list: list.handle,
  status: status.handle,
  pause: pause.handle,
  resume: resume.handle,
  note: note.handle,
  amend: amend.handle,
  rewind: rewind.handle,
  run: run.handle,
  followup: followup.handle,
  new: newTicket.handle,
  req: req.handle,
  bug: bug.handle,
  pool: pool.handle,
  use: use.handle,
  bind: bind.handle,
  addproject: addproject.handle,
  answer: answer.handle,
  unknown: unknown.handle,
};

function targetProjectForCommand(ctx: DaemonContext, c: Command) {
  if ('project' in c && typeof c.project === 'string' && c.project.trim()) {
    return resolveProject(ctx.projects, c.project);
  }
  if ('ticket' in c && typeof c.ticket === 'string' && c.ticket.trim()) {
    const alias = readSnapshot(c.ticket)?.project;
    return (alias ? resolveProject(ctx.projects, alias) : null) ?? projectOfTicket(ctx.projects, c.ticket);
  }
  return null;
}

/** 按 kind 分发。断言是安全的：映射类型已保证 handlers[k] 收的就是 kind 为 k 的指令 */
export async function dispatch(ctx: DaemonContext, c: Command, sender: string, chat?: ChatRef): Promise<void> {
  // run 与 followup 在解析出真实目标项目与快捷任务/展开标记后由各自处理器精确执行 RBAC 检查
  if (c.kind !== 'run' && c.kind !== 'followup') {
    const project = targetProjectForCommand(ctx, c);
    const text = 'text' in c && typeof c.text === 'string'
      ? c.text
      : ('requirement' in c && typeof c.requirement === 'string' ? c.requirement : '');
    const gate = checkRbacPreFlight({ sender, cmdKind: c.kind, project, text });
    if (gate.auditWarning) {
      ctx.log(`  [RBAC 影子审计] sender=${sender} role=${gate.principal.role} stage=${gate.stage} rule=${gate.rule}`);
    }
    if (!gate.allowed) {
      ctx.log(`  [RBAC 拦截] sender=${sender} role=${gate.principal.role} stage=${gate.stage} rule=${gate.rule}`);
      const mention = isFeishuUserOpenId(sender) ? `${atText(sender)} ` : '';
      await ctx.port.notify('权限', `${mention}${gate.userMessage}`, chat);
      return;
    }
  }
  return (handlers[c.kind] as Handler<Command['kind']>)(ctx, c, sender, chat);
}
