import type { OpenQuestion } from '../types.js';
import { GATE_CN } from '../voice.js';
import { hasExpandableOutput, renderOutput, type OutputRecord } from '../output/records.js';
import type { OutputLevel } from '../output/configuration.js';
import { formatProgressBody, type ProgressSnapshot } from '../progress.js';

/**
 * 飞书互动卡片构建器（纯函数，可单测）。
 * 交互契约：按钮 value = { kind, key, answer|decision }；表单输入 name='note' 经 form_value 回传。
 * 所有需要人回答的卡片都带自由输入框——人不能只有"点按钮"这一种表达方式。
 */

export interface CardAction {
  kind: 'answer' | 'gate' | 'output' | 'bug' | 'escalate' | 'req-feedback';
  key: string;
  answer?: string;
  decision?: 'approve' | 'reject';
  level?: OutputLevel;
  target?: 'req' | 'bug';
}

/** 仅真实飞书用户 open_id（ou_xxx）才渲染 @，自动排除定时任务（undefined）、未知发送者与单测占位符 */
export function isFeishuUserOpenId(id: string | undefined): id is string {
  return typeof id === 'string' && /^ou_[A-Za-z0-9_-]{3,}$/.test(id.trim());
}

/** 飞书互动卡片 lark_md 内的 @ 语法 */
export function atCard(openId: string): string {
  return `<at id=${openId.trim()}></at>`;
}

/** 飞书普通/富文本 post 消息内的 @ 语法 */
export function atText(openId: string): string {
  return `<at user_id="${openId.trim()}"></at>`;
}

export function bugActionCard(title: string, summary: string, key: string, actions: Array<{ label: string; action: string }>): Record<string, unknown> {
  return { config: { wide_screen_mode: true }, header: header(title, 'blue'), elements: [md(summary),
    ...(actions.length ? [{ tag: 'action', actions: actions.map(item => button(item.label, 'default', { kind: 'bug', key, answer: item.action })) }] : []),
    typeHint('/bug 补充实际表现、预期、复现步骤及证据；也可在Web填写完整材料') ] };
}

function header(title: string, template: string): Record<string, unknown> {
  return { title: { tag: 'plain_text', content: title }, template };
}

function md(content: string): Record<string, unknown> {
  return { tag: 'div', text: { tag: 'lark_md', content: cardMarkdown(content) } };
}

/** 旧版 lark_md 不渲染 ATX 标题和 Markdown 列表；只转换展示，保留代码块内容。 */
function cardMarkdown(content: string): string {
  let fence: { char: string; length: number } | undefined;
  return content.split('\n').map(line => {
    const marker = /^\s*(`{3,}|~{3,})/.exec(line)?.[1];
    if (marker) {
      if (!fence) fence = { char: marker[0], length: marker.length };
      else if (marker[0] === fence.char && marker.length >= fence.length && line.trim() === marker) fence = undefined;
      return line;
    }
    if (fence) return line;
    const normalized = line.replace(/<at\s+user_id="([^"]+)"\s*><\/at>/g, '<at id=$1></at>');
    const heading = /^ {0,3}#{1,6}\s+(.+?)(?:\s+#+)?\s*$/.exec(normalized);
    if (heading) return `**${heading[1].replace(/^\*\*(.*)\*\*$/, '$1')}**`;
    return normalized.replace(/^(\s*)[-*+]\s+/, '$1• ');
  }).join('\n');
}

function button(text: string, type: 'primary' | 'default' | 'danger', value: CardAction): Record<string, unknown> {
  return {
    tag: 'button',
    text: { tag: 'plain_text', content: text },
    type,
    value: value as unknown as Record<string, unknown>,
  };
}

function urlButton(text: string, url: string, type: 'primary' | 'default' = 'default'): Record<string, unknown> {
  return {
    tag: 'button',
    text: { tag: 'plain_text', content: text },
    type,
    url,
  };
}

/**
 * 自由输入的提示。
 * 注意：不要用 form/input 组件——实测该租户的卡片版本会把表单容器静默渲染为空
 * （API 接受、按钮和输入框全部消失），人反而无法回答。自由输入走群消息通道。
 */
function typeHint(example: string): Record<string, unknown> {
  return {
    tag: 'note',
    elements: [{ tag: 'plain_text', content: `也可直接在群里 @我 打字回答，例：${example}` }],
  };
}

/** 一个问题的选项按钮。无选项时兜底两个——回答者必须始终拥有否决权 */
function optionButtons(q: OpenQuestion, key: string): Record<string, unknown>[] {
  return q.options?.length
    ? q.options.map((o) =>
        button(o.length > 30 ? o.slice(0, 30) + '…' : o, o === q.recommended ? 'primary' : 'default', {
          kind: 'answer',
          key,
          answer: o,
        }),
      )
    : [
        button('采纳推荐', 'primary', { kind: 'answer', key, answer: q.recommended }),
        button('不采纳（我来说明）', 'default', { kind: 'answer', key, answer: `不采纳推荐（${q.recommended}）` }),
      ];
}

export interface QuestionItem {
  q: OpenQuestion;
  key: string;
  answer?: string;
  note?: string;
}

/**
 * 待确认卡片：多个问题合并成一张卡（每题一组按钮），已回答的项就地变成 ✅ 记录。
 * 8 个验收项刷 8 张卡是灾难；合并成一张、原位更新才是清单该有的样子。
 */
export function questionsCard(ticket: string, items: QuestionItem[]): Record<string, unknown> {
  const multi = items.length > 1;
  const left = items.filter((i) => !i.answer);
  const title = multi ? `${ticket} 待确认 ${items.length} 项（待回答 ${left.length}）` : `${ticket} 待确认 ${items[0].q.id}`;
  const elements: Record<string, unknown>[] = [];

  items.forEach((it, idx) => {
    if (idx > 0) elements.push({ tag: 'hr' });
    elements.push(md(`**${it.q.id}. ${it.q.question}**`));
    const why = multi && it.q.why.length > 200 ? it.q.why.slice(0, 200) + '…' : it.q.why;
    elements.push(md(`**推荐：**${it.q.recommended}\n**理由：**${why}`));
    if (it.answer) {
      elements.push(md(`✅ 已回答：**${it.answer}**${it.note ? `（补充：${it.note}）` : ''}`));
    } else {
      elements.push({ tag: 'action', actions: optionButtons(it.q, it.key) });
    }
  });

  const first = left[0] ?? items[0];
  const example = multi
    ? `「${first.q.id} 不通过 实际是…」；全部一致可说「全部通过」`
    : first.q.options?.length
      ? `「${first.q.id} ${first.q.options[first.q.options.length - 1]} 实际情况是…」`
      : `「${first.q.id} 我的答案是…」`;
  if (left.length) elements.push(typeHint(example));

  return {
    config: { wide_screen_mode: true },
    header: header(title, left.length ? 'blue' : 'green'),
    elements,
  };
}

/** 单问题卡片（questionsCard 的便捷形式） */
export function questionCard(ticket: string, q: OpenQuestion, key: string): Record<string, unknown> {
  return questionsCard(ticket, [{ q, key }]);
}

/** 人工卡点卡片：通过 / 驳回（驳回原因可打字补充） */
export function gateCard(
  ticket: string,
  gate: string,
  summary: string,
  concerns: string[],
  key: string,
  detail?: string,
): Record<string, unknown> {
  const elements: Record<string, unknown>[] = [md(summary)];
  // 决策材料（AC 清单 / 任务拆分）直接摊在卡上——审批人不该为了看清要批什么去开 IDE
  if (detail?.trim()) elements.push({ tag: 'hr' }, md(detail));
  if (concerns.length) elements.push(md(`**concerns：**\n${concerns.map((c) => `- ${c}`).join('\n')}`));
  elements.push({
    tag: 'action',
    actions: [
      button('通过', 'primary', { kind: 'gate', key, decision: 'approve' }),
      button('驳回', 'danger', { kind: 'gate', key, decision: 'reject' }),
    ],
  });
  elements.push(typeHint('「驳回 计划漏了限流」——理由会直接驱动重跑'));
  // 卡点名用业务叫法：`prd-confirm` 对审批人不是信息，「需求确认」才是（英文名留括号里，研发对得上事件流）
  const gateLabel = GATE_CN[gate] ? `${GATE_CN[gate]}（${gate}）` : gate;
  return { config: { wide_screen_mode: true }, header: header(`${ticket} 卡点：${gateLabel}`, 'orange'), elements };
}

/** 点击后的替换卡片：保留原始上下文 + 结果 + 人的补充说明 */
export function resolvedCard(title: string, context: string, result: string, note?: string): Record<string, unknown> {
  const body = [context, '---', `结果：**${result}**`];
  if (note?.trim()) body.push(`补充说明：${note.trim()}`);
  return {
    config: { wide_screen_mode: true },
    header: header(title, 'green'),
    elements: [md(body.join('\n\n'))],
  };
}

/** 运行面板：常用链接 + 运行情况 + 工单一览 */
export function dashboardCard(config: string, runtime: string, tickets: string): Record<string, unknown> {
  return {
    config: { wide_screen_mode: true },
    header: header('流水线运行面板', 'turquoise'),
    elements: [
      md(`**配置与入口**\n${config}`),
      { tag: 'hr' },
      md(`**运行情况**\n${runtime}`),
      { tag: 'hr' },
      md(`**工单**\n${tickets}`),
      { tag: 'note', elements: [{ tag: 'plain_text', content: '/status <工单号> 看单个工单的时间线　/help 看全部指令' }] },
    ],
  };
}

/** 工单状态卡片：时间线 + 当前节点 */
export function statusCard(ticket: string, cursor: string, extra: string, timelineMd: string): Record<string, unknown> {
  return {
    config: { wide_screen_mode: true },
    header: header(`${ticket} 状态`, 'turquoise'),
    elements: [md(`**当前节点：** ${cursor}\n${extra}`), { tag: 'hr' }, md(timelineMd)],
  };
}

/** 单次执行的结果卡片 */
export function resultCard(title: string, body: string, footer?: string, template: 'turquoise' | 'orange' | 'blue' | 'green' = 'turquoise'): Record<string, unknown> {
  const elements: Record<string, unknown>[] = [md(body)];
  if (footer) elements.push({ tag: 'note', elements: [{ tag: 'plain_text', content: footer }] });
  return { config: { wide_screen_mode: true }, header: header(title, template), elements };
}

/** 流式进度卡片：执行过程中单卡原位更新，完成后直接替换为正式结果卡片（不含 @提问人） */
export function progressCard(snapshot: ProgressSnapshot): Record<string, unknown> {
  const { bodyMd, footer } = formatProgressBody(snapshot);
  return resultCard(snapshot.heading, bodyMd, footer, 'blue');
}

function outputHeaderColor(record: OutputRecord): 'turquoise' | 'orange' {
  if (record.stage !== 'answer') return 'turquoise';
  if (!record.summary.trim()) return 'orange';
  if (!record.sheetUrl && record.risks.length > 0 && /(?:拦截|失败|报错|阻断|未下架|异常|未修复|积压|用尽|耗尽|拒单)/.test(`${record.summary} ${record.risks.join(' ')}`)) {
    return 'orange';
  }
  return 'turquoise';
}

/** 展示按钮只引用持久结果，不携带可被篡改的正文或审批状态。 */
export function outputCards(record: OutputRecord, level: OutputLevel = record.level): Record<string, unknown>[] {
  const visible = record.summary && record.detail.length > 6000 ? { ...record, detail: `${record.detail.slice(0, 6000)}\n（详细材料过长，卡片显示前 6000 字；完整材料已保存）` } : record;
  const rawBody = cardMarkdown(renderOutput(visible, level, { includeTitle: false }));
  const requesterPrefix = isFeishuUserOpenId(record.requesterId)
    ? `${atCard(record.requesterId)}${record.stage === 'intake' && /^\*\*[^*\n]+\*\*\r?\n/.test(rawBody) ? '\n' : ' '}`
    : '';
  const body = `${requesterPrefix}${rawBody}`;
  // 按最终 JSON 文本的 UTF-8 字节分卡，风险与行动不截断。
  const chunks: string[] = [];
  let chunk = '';
  let bytes = 0;
  for (const character of body) {
    const size = Buffer.byteLength(JSON.stringify(character).slice(1, -1));
    if (bytes + size > 16000 && chunk) { chunks.push(chunk); chunk = ''; bytes = 0; }
    chunk += character;
    bytes += size;
  }
  if (chunk) chunks.push(chunk);
  const color = outputHeaderColor(record);
  const cards = chunks.map((text, i) => resultCard(chunks.length > 1 ? `${record.title}（${i + 1}/${chunks.length}）` : record.title, text, undefined, color));
  const card = cards[0];
  const elements = card.elements as Record<string, unknown>[];
  if (record.sheetNote?.trim()) {
    elements.push({ tag: 'note', elements: [{ tag: 'plain_text', content: record.sheetNote.trim() }] });
  }
  if (record.escalatedTo?.trim()) {
    elements.push({ tag: 'note', elements: [{ tag: 'plain_text', content: `已转交：${record.escalatedTo.trim()}` }] });
  } else if (record.escalatedOptions?.length) {
    elements.push({ tag: 'note', elements: [{ tag: 'plain_text', content: `✅ 已转产品需求：${record.escalatedOptions.join('、')}` }] });
  }
  const actions: Record<string, unknown>[] = [];
  if (level === 'professional' || hasExpandableOutput(record)) {
    actions.push(button(level === 'concise' ? '展开依据' : '简洁显示', 'default', {
      kind: 'output', key: record.id, level: level === 'concise' ? 'professional' : 'concise',
    }));
  }
  if (record.sheetUrl?.trim()) {
    actions.push(urlButton('📊 打开在线表格', record.sheetUrl.trim()));
  }
  if (record.stage === 'answer' && record.escalatable && !record.escalatedTo) {
    const allReqOpts = record.reqOptions ?? [];
    const doneSet = new Set(record.escalatedOptions ?? []);
    const remainingReqOpts = allReqOpts.filter(o => !doneSet.has(o.label));
    if (allReqOpts.length >= 2) {
      if (remainingReqOpts.length > 0) {
        const btnLabel = doneSet.size > 0
          ? `📝 选择其余方案转需求（${remainingReqOpts.length}）`
          : `📝 选择方案转需求（${remainingReqOpts.length}）`;
        actions.push(button(btnLabel, 'default', { kind: 'escalate', key: record.id, target: 'req' }));
      }
    } else if (!doneSet.size) {
      actions.push(button('📝 转产品需求', 'default', { kind: 'escalate', key: record.id, target: 'req' }));
    }
    actions.push(button('🐞 报系统故障', 'default', { kind: 'escalate', key: record.id, target: 'bug' }));
  }
  if (actions.length) elements.push({ tag: 'action', actions });
  const base = process.env.PREVIEW_BASE_URL?.trim().replace(/\/+$/, '');
  if (base) elements.push(md(`[完整详情](${base}/#/outputs/${encodeURIComponent(record.id)})`));
  return cards;
}

export function outputCard(record: OutputRecord, level: OutputLevel = record.level): Record<string, unknown> {
  return outputCards(record, level)[0];
}

/** 候选选择卡片：识别不确定时不猜，把 2-3 个候选交给人点 */
export function chooseCard(ticket: string, question: string, options: string[], key: string): Record<string, unknown> {
  return {
    config: { wide_screen_mode: true },
    header: header(`${ticket} 请确认你的意思`, 'orange'),
    elements: [
      md(question),
      {
        tag: 'action',
        actions: options.map((o, i) =>
          button(o.length > 30 ? o.slice(0, 30) + '…' : o, i === 0 ? 'primary' : 'default', {
            kind: 'answer',
            key,
            answer: o,
          }),
        ),
      },
    ],
  };
}

export interface ReqDeliveryCardInput {
  id: string;
  title: string;
  requester: string;
  assignee?: string;
  assigneeName?: string;
  deliveryNote?: string;
  expected?: string;
  acceptance?: string;
}

export function formatReqDeliveryBody(input: ReqDeliveryCardInput): string {
  const mention = isFeishuUserOpenId(input.requester) ? `${atCard(input.requester)} ` : '';
  const lines: string[] = [`${mention}你提出的需求 **${input.id}「${input.title}」** 已完成开发并交付！`];
  if (input.deliveryNote?.trim()) {
    lines.push(`**本次交付说明**\n${input.deliveryNote.trim()}`);
  } else if (input.expected?.trim()) {
    lines.push(`**实现效果**\n${input.expected.trim()}`);
  }
  if (input.acceptance?.trim()) {
    lines.push(`**当初约定的验收口径**\n${input.acceptance.trim()}`);
  }
  const rawAssignee = input.assignee?.trim() ?? '';
  const assigneeLabel = input.assigneeName?.trim() || rawAssignee;
  if (assigneeLabel) {
    const who = isFeishuUserOpenId(rawAssignee)
      ? `${atCard(rawAssignee)}${input.assigneeName?.trim() ? `（${input.assigneeName.trim()}）` : ''}`
      : assigneeLabel;
    lines.push(`处理人：${who}`);
  }
  return lines.join('\n\n');
}

/** 需求外部执行完成后的交付回访卡片（投递回原需求话题 @提出人，支持一键确认验收或退回跟进） */
export function reqDeliveryCard(input: ReqDeliveryCardInput): Record<string, unknown> {
  return {
    config: { wide_screen_mode: true },
    header: header(`🎉 需求已交付 · ${input.id}`, 'green'),
    elements: [
      md(formatReqDeliveryBody(input)),
      {
        tag: 'action',
        actions: [
          button('✅ 验证通过', 'primary', { kind: 'req-feedback', key: input.id, answer: 'pass' }),
          button('❓ 效果不符 / 有疑问', 'default', { kind: 'req-feedback', key: input.id, answer: 'issue' }),
        ],
      },
      typeHint('如效果与预期不符，点击「效果不符」后直接在本话题 @我 补充现象，将自动退回「开发中」并通知处理人跟进'),
    ],
  };
}

export function reqDeliveryResolvedCard(id: string, bodyMd: string, passed: boolean, note?: string): Record<string, unknown> {
  const verdict = passed
    ? '验收回访：**✅ 提出人已确认验证通过**'
    : '验收回访：**❓ 提出人反馈效果不符，需求已退回「开发中」继续跟进**';
  const parts = [bodyMd, '---', verdict];
  if (note?.trim()) parts.push(`补充说明：${note.trim()}`);
  return {
    config: { wide_screen_mode: true },
    header: header(passed ? `✅ 需求已验收闭环 · ${id}` : `🔄 需求待继续跟进 · ${id}`, passed ? 'green' : 'orange'),
    elements: [md(parts.join('\n\n'))],
  };
}

/** 命令确认卡片（破坏性 NL 指令先确认再执行） */
export function confirmCard(ticket: string, what: string, key: string): Record<string, unknown> {
  return {
    config: { wide_screen_mode: true },
    header: header(`${ticket} 请确认操作`, 'orange'),
    elements: [
      md(what),
      {
        tag: 'action',
        actions: [
          button('确认执行', 'primary', { kind: 'gate', key, decision: 'approve' }),
          button('取消', 'default', { kind: 'gate', key, decision: 'reject' }),
        ],
      },
    ],
  };
}
