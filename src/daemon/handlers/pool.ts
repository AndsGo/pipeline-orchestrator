import { listReqs, renderPool } from '../../requirements.js';
import type { ChatRef } from '../../ports.js';
import type { CommandOf, DaemonContext } from '../context.js';

export async function handle(ctx: DaemonContext, _c: CommandOf<'pool'>, _sender: string, chat?: ChatRef): Promise<void> {
  // 空池的正文已经带着 /req 用法，页脚只指看板，不重复
  const all = listReqs();
  const body = renderPool(all);
  const paused = all.filter((r) => r.status === '搁置');
  const pausedLine = paused.length
    ? `\n\n**搁置**（${paused.length}）\n${paused.map((r) => `- ${r.id}［${r.project}］${r.title}`).join('\n')}`
    : '';
  await ctx.port.sendResult('需求池', `${body}${pausedLine}`, '完整列表与需求说明在多维表格「需求池」表（查开发工单可用 /list 或 /dashboard）', chat);
}
