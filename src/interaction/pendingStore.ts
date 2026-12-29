/**
 * 渠道无关的交互待答状态机：
 * 统一承载 waitFor、权限 allowed 校验、同源去重 dedupeKey、超时释放 ttlMs、
 * 以及自由文本表决解析（tryAnswerByText），供飞书 / 钉钉 / Slack / Web Playground 复用。
 */

/** dropPending 或超时/去重作废时返回给等待方的值：旧卡不再算数 */
export const DROPPED = '__dropped__';

/** 临时单选控制卡默认存活时间（30 分钟未点自动释放；REQ-* 排期卡不限时） */
export const DEFAULT_TRANSIENT_CHOOSE_TTL_MS = 30 * 60 * 1000;

export interface ChooseOptionOpts {
  allowed?: string[];
  label?: string;
  dedupeKey?: string;
  /** 超时毫秒数；传 0 表示永不过期；未传时对非 REQ-* 临时选择卡默认 30 分钟过期 */
  ttlMs?: number;
  /** 卡片归位时回传实际操作人 ID（供排期卡等自动记录实际处理人） */
  onActor?: (actor: string | undefined) => void;
}

export type TextAnswerResult =
  | { status: 'resolved'; label: string; answer: string; note?: string }
  | { status: 'resolved-batch'; labels: string[]; answer: string; skipped: string[]; tail?: string }
  | { status: 'ambiguous'; detail: string }
  | { status: 'none' };

export interface PendingWaitMeta<TGroup = unknown> {
  kind: 'answer' | 'gate';
  /** Q1 / plan-approval，用于文字回答时定位 */
  label: string;
  options?: string[];
  group?: TGroup;
  /** 所属工单，供按工单过滤待答项 */
  ticket?: string;
  /**
   * 只接受选项匹配，自由文本不落位。控制流卡（chooseOption）必开：
   * 真机事故——「它的回答我不会了」被当自由文本答案落进低置信确认卡，意外确认建了工单。
   */
  strictOptions?: boolean;
  /** 只认这些人（open_id / user_id）的回答：需求排期卡只认负责人。空 = 谁都可以 */
  allowed?: string[];
  /** 卡片投递所在的群与话题作用域，防止 A 话题弹出的临时选择卡跨话题拦截 B 话题提问 */
  chatId?: string;
  rootId?: string;
  /** 同源去重键（如同一结果卡重复点击「转产品需求」）：新卡注册时自动作废旧卡 */
  dedupeKey?: string;
  /** 实际点击或文字回答该卡片的操作人回调 */
  onActor?: (actor: string | undefined) => void;
  /** 超时自动释放毫秒数 */
  ttlMs?: number;
}

export interface PendingEntry<TGroup = unknown> extends PendingWaitMeta<TGroup> {
  resolve: (value: { value: string; note?: string }) => void;
  resolvedTitle: string;
  /** 替换卡片保留的原始上下文（问题/摘要）——点完不能只剩结果 */
  contextBody: string;
  timer?: ReturnType<typeof setTimeout>;
}

const APPROVE = /^(通过|同意|批准|可以|没问题|ok|approve|yes|y)/i;
const REJECT = /^(驳回|不通过|拒绝|否决|reject|no|n)/i;

/**
 * 从「表决 + 转折 + 新诉求」里把表决摘出来（纯逻辑，可单测）。
 * 只在「表决词很短 + 转折词 + 后半段明显更长」时才拆，避免误伤「通过，因为查过了」这种给表决本身的补充。
 * 返回 tail 时，上层应把它当作可能的新工单来提示，而不是当补充说明灌进每一项。
 */
export function splitTrailingRequest(text: string): { verdict: string; tail?: string } {
  const m = /^(.{1,12}?)\s*[，,。;；]?\s*(但是|但|不过|另外|另|顺便|额外|还有|以及|同时|接下来|下一步|我还想|我想再|再帮我)\s*(.{12,})$/s.exec(text.trim());
  if (!m) return { verdict: text.trim() };
  const verdict = m[1].trim().replace(/[，,。;；]$/, '');
  return { verdict, tail: `${m[2]}${m[3]}`.trim() };
}

export type ResolveByActionResult<TGroup> =
  | { status: 'missing' }
  | { status: 'denied' }
  | { status: 'resolved'; entry: PendingEntry<TGroup>; result: string; note?: string };

export class PendingInteractionStore<TGroup = unknown> {
  private pending = new Map<string, PendingEntry<TGroup>>();
  private seq = 0;

  nextKey(prefix: string): string {
    return `${prefix}:${Date.now()}:${++this.seq}`;
  }

  waitFor(
    key: string,
    resolvedTitle: string,
    contextBody: string,
    meta: PendingWaitMeta<TGroup>,
  ): Promise<{ value: string; note?: string }> {
    if (meta.dedupeKey) {
      for (const [oldKey, old] of [...this.pending.entries()]) {
        if (old.dedupeKey !== meta.dedupeKey) continue;
        if (old.timer) clearTimeout(old.timer);
        this.pending.delete(oldKey);
        old.resolve({ value: DROPPED });
      }
    }
    return new Promise((resolve) => {
      const timer = meta.ttlMs && meta.ttlMs > 0
        ? setTimeout(() => {
            const cur = this.pending.get(key);
            if (!cur) return;
            this.pending.delete(key);
            cur.resolve({ value: DROPPED });
          }, meta.ttlMs)
        : undefined;
      timer?.unref?.();
      this.pending.set(key, { resolve, resolvedTitle, contextBody, ...meta, timer });
    });
  }

  resolveByAction(
    key: string,
    computeResult: (entry: PendingEntry<TGroup>) => string,
    note: string | undefined,
    operator?: string,
  ): ResolveByActionResult<TGroup> {
    const p = this.pending.get(key);
    if (!p) return { status: 'missing' };
    if (p.allowed?.length && operator && !p.allowed.includes(operator)) return { status: 'denied' };
    if (p.timer) clearTimeout(p.timer);
    this.pending.delete(key);
    const result = computeResult(p);
    p.onActor?.(operator);
    p.resolve({ value: result, note });
    return { status: 'resolved', entry: p, result, note };
  }

  pendingLabels(ticket?: string): string[] {
    return [...this.pending.values()].filter((p) => !ticket || p.ticket === ticket).map((p) => p.label);
  }

  dropPending(ticket: string): number {
    let n = 0;
    for (const [key, p] of [...this.pending.entries()]) {
      if (p.ticket !== ticket) continue;
      if (p.timer) clearTimeout(p.timer);
      this.pending.delete(key);
      p.resolve({ value: DROPPED });
      n++;
    }
    return n;
  }

  private matchesOriginScope(
    p: PendingEntry<TGroup>,
    onlyTicket: string | undefined,
    origin?: { chatId?: string; rootId?: string },
  ): boolean {
    if (!origin) return true;
    if (origin.chatId && p.chatId && p.chatId !== origin.chatId) return false;
    if (origin.rootId) {
      if (p.rootId && p.rootId !== origin.rootId) return false;
      if (!p.rootId && (!onlyTicket || p.ticket !== onlyTicket)) return false;
      return true;
    }
    // 主线发言：不跨话题触发子话题里弹出的临时单选控制卡（strictOptions）
    if (p.strictOptions && p.rootId) return false;
    return true;
  }

  private matchOne(
    p: PendingEntry<TGroup>,
    body: string,
    allowFreeText: boolean,
  ): { answer: string; note?: string } | null {
    if (p.kind === 'gate') {
      if (APPROVE.test(body)) {
        return { answer: 'approve', note: body.replace(APPROVE, '').trim() || undefined };
      }
      if (REJECT.test(body)) {
        return { answer: 'reject', note: body.replace(REJECT, '').trim() || undefined };
      }
      return null;
    }
    const opt = p.options?.find((o) => body === o) ?? p.options?.find((o) => body.startsWith(o));
    if (opt) {
      return { answer: opt, note: body.slice(opt.length).trim() || undefined };
    }
    if (allowFreeText && !p.strictOptions) {
      return { answer: body };
    }
    return null;
  }

  private commitOne(
    key: string,
    p: PendingEntry<TGroup>,
    matched: { answer: string; note?: string },
    actor: string | undefined,
    onGroupUpdated?: (group: TGroup, key: string, matched: { answer: string; note?: string }) => void,
  ): void {
    if (p.timer) clearTimeout(p.timer);
    this.pending.delete(key);
    p.onActor?.(actor);
    p.resolve({ value: matched.answer, note: matched.note });
    if (p.group && onGroupUpdated) onGroupUpdated(p.group, key, matched);
  }

  private resolveOne(
    key: string,
    p: PendingEntry<TGroup>,
    body: string,
    allowFreeText: boolean,
    actor: string | undefined,
    onGroupUpdated?: (group: TGroup, key: string, matched: { answer: string; note?: string }) => void,
  ): { answer: string; note?: string } | null {
    const matched = this.matchOne(p, body, allowFreeText);
    if (!matched) return null;
    this.commitOne(key, p, matched, actor, onGroupUpdated);
    return matched;
  }

  /**
   * 用群里的一句话回答待确认卡片。
   * allowFreeText=false 时只接受明确表决/选项匹配，避免把指令误当成答案；
   * 支持 "Q2 不通过 页面报500" 形式指定目标并附带说明。
   */
  tryAnswerByText(
    text: string,
    allowFreeText = false,
    onlyTicket?: string,
    sender?: string,
    origin?: { chatId?: string; rootId?: string },
    onGroupUpdated?: (group: TGroup, key: string, matched: { answer: string; note?: string }) => void,
  ): TextAnswerResult {
    const entries = [...this.pending.entries()].filter(
      ([, p]) =>
        (!onlyTicket || p.ticket === onlyTicket) &&
        (!sender || !p.allowed?.length || p.allowed.includes(sender)) &&
        this.matchesOriginScope(p, onlyTicket, origin),
    );
    if (!entries.length) return { status: 'none' };
    const labels = () => entries.map(([, p]) => p.label).join('、');
    const body0 = text.trim();

    const batch = /^(全部|都|所有|all)\s*[:：]?\s*(.+)$/i.exec(body0);
    if (batch) {
      const { verdict: want, tail } = splitTrailingRequest(batch[2].trim());
      const done: string[] = [];
      const skipped: string[] = [];
      for (const [key, p] of entries) {
        const r = this.resolveOne(key, p, want, false, sender, onGroupUpdated);
        if (r) done.push(p.label);
        else skipped.push(p.label);
      }
      if (!done.length) {
        return { status: 'ambiguous', detail: `没有哪一项的选项匹配「${want}」（待回答：${labels()}）` };
      }
      return { status: 'resolved-batch', labels: done, answer: want, skipped, tail };
    }

    const idm = /^((?:Q\d+[\s,，、]*)+)[：:\s]+(.+)$/i.exec(body0);
    if (idm) {
      const ids = (idm[1].match(/Q\d+/gi) ?? []).map((s) => s.toUpperCase());
      const body = idm[2].trim();
      const hit = entries.filter(([, p]) => ids.includes(p.label.toUpperCase()));
      const missing = ids.filter((id) => !entries.some(([, p]) => p.label.toUpperCase() === id));
      if (!hit.length) return { status: 'ambiguous', detail: `当前没有待回答的 ${ids.join('、')}（待回答：${labels()}）` };
      const done: string[] = [];
      const skipped = [...missing];
      let note: string | undefined;
      let resolvedAnswer = body;
      for (const [key, p] of hit) {
        const r = this.resolveOne(key, p, body, allowFreeText, sender, onGroupUpdated);
        if (r) {
          done.push(p.label);
          note = r.note;
          resolvedAnswer = r.answer;
        } else skipped.push(p.label);
      }
      if (!done.length) return { status: 'none' };
      return done.length === 1 && !skipped.length
        ? { status: 'resolved', label: done[0], answer: resolvedAnswer, note }
        : { status: 'resolved-batch', labels: done, answer: resolvedAnswer, skipped };
    }

    if (entries.length > 1) {
      const matched = entries
        .map(([key, p]) => ({ key, p, m: this.matchOne(p, body0, allowFreeText) }))
        .filter((x): x is { key: string; p: PendingEntry<TGroup>; m: { answer: string; note?: string } } => x.m !== null);
      if (!matched.length) return { status: 'none' };
      const hasQuestionIds = entries.some(([, p]) => /^Q\d+$/i.test(p.label) || Boolean(p.group));
      if (matched.length === 1 && !allowFreeText && !hasQuestionIds && matched[0].p.kind !== 'gate') {
        const { key, p, m } = matched[0];
        this.commitOne(key, p, m, sender, onGroupUpdated);
        return { status: 'resolved', label: p.label, answer: m.answer, note: m.note };
      }
      if (hasQuestionIds) {
        const qSample = entries.find(([, p]) => /^Q\d+$/i.test(p.label))?.[1] ?? entries[0][1];
        return {
          status: 'ambiguous',
          detail: `有 ${entries.length} 项待回答（${labels()}）：请点卡片按钮，或用「${qSample.label} 通过」指明，或用「全部通过」一次答完`,
        };
      }
      const cardNames = entries
        .map(([, p]) => (p.ticket && p.ticket !== p.label ? `${p.ticket}（${p.label}）` : p.label))
        .join('、');
      return {
        status: 'ambiguous',
        detail: `当前有 ${entries.length} 张待确认卡片（${cardNames}）：请直接点击对应卡片上的按钮完成选择`,
      };
    }

    const [key, p] = entries[0];
    const r = this.resolveOne(key, p, body0, allowFreeText, sender, onGroupUpdated);
    return r ? { status: 'resolved', label: p.label, answer: r.answer, note: r.note } : { status: 'none' };
  }
}
