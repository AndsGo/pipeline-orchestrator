import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_TRANSIENT_CHOOSE_TTL_MS,
  DROPPED,
  PendingInteractionStore,
  splitTrailingRequest,
} from '../interaction/pendingStore.js';

describe('PendingInteractionStore（渠道无关交互状态机）', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('resolves action with allowed check and actor callback', async () => {
    const store = new PendingInteractionStore();
    const actors: Array<string | undefined> = [];
    const wait = store.waitFor('k1', '已处理', '正文', {
      kind: 'gate',
      label: '排期确认',
      ticket: 'REQ-001',
      allowed: ['u_owner'],
      onActor: (a) => actors.push(a),
    });

    expect(store.pendingLabels('REQ-001')).toEqual(['排期确认']);
    expect(store.resolveByAction('k1', () => 'approve', '同意', 'u_other').status).toBe('denied');
    expect(store.pendingLabels('REQ-001')).toEqual(['排期确认']);

    const ok = store.resolveByAction('k1', () => 'approve', '同意上线', 'u_owner');
    expect(ok.status).toBe('resolved');
    expect(await wait).toEqual({ value: 'approve', note: '同意上线' });
    expect(actors).toEqual(['u_owner']);
    expect(store.pendingLabels('REQ-001')).toEqual([]);
    expect(store.resolveByAction('k1', () => 'approve', undefined, 'u_owner').status).toBe('missing');
  });

  it('deduplicates by dedupeKey and releases expired transient cards with DROPPED', async () => {
    vi.useFakeTimers();
    const store = new PendingInteractionStore();
    const first = store.waitFor('c1', '选择', '题1', {
      kind: 'answer',
      label: '选择',
      options: ['A', 'B'],
      dedupeKey: 'card:1',
      ttlMs: DEFAULT_TRANSIENT_CHOOSE_TTL_MS,
    });
    const second = store.waitFor('c2', '选择', '题1', {
      kind: 'answer',
      label: '选择',
      options: ['A', 'B'],
      dedupeKey: 'card:1',
      ttlMs: 5_000,
    });
    expect(await first).toEqual({ value: DROPPED });
    vi.advanceTimersByTime(5_001);
    expect(await second).toEqual({ value: DROPPED });
    expect(store.pendingLabels()).toEqual([]);
  });

  it('supports batch voting with trailing request splitting, Q-targeting, strictOptions, and origin scope isolation', async () => {
    const store = new PendingInteractionStore<{ id: string }>();
    const groupUpdates: string[] = [];

    const p1 = store.waitFor('q1', 'Q1', '问题1', {
      kind: 'answer',
      label: 'Q1',
      options: ['通过', '不通过'],
      ticket: 'T-1',
      group: { id: 'g1' },
      chatId: 'oc_1',
      rootId: 'om_root_1',
    });
    const p2 = store.waitFor('q2', 'Q2', '问题2', {
      kind: 'answer',
      label: 'Q2',
      options: ['通过', '不通过'],
      ticket: 'T-1',
      group: { id: 'g1' },
      chatId: 'oc_1',
      rootId: 'om_root_1',
    });

    // 跨群不匹配
    expect(store.tryAnswerByText('全部通过', false, 'T-1', 'u1', { chatId: 'oc_other', rootId: 'om_root_1' })).toEqual({ status: 'none' });

    // Q1 单独指明并触发 onGroupUpdated
    const r1 = store.tryAnswerByText('Q1 不通过 按钮没反应', false, 'T-1', 'u1', { chatId: 'oc_1', rootId: 'om_root_1' }, (g, key) => {
      groupUpdates.push(`${g.id}:${key}`);
    });
    expect(r1).toEqual({ status: 'resolved', label: 'Q1', answer: '不通过', note: '按钮没反应' });
    expect(await p1).toEqual({ value: '不通过', note: '按钮没反应' });
    expect(groupUpdates).toEqual(['g1:q1']);

    // 全部通过 + 新诉求尾巴
    const r2 = store.tryAnswerByText('全部通过，另外我想再加一个导出 Excel 的按钮功能', false, 'T-1', 'u1', { chatId: 'oc_1', rootId: 'om_root_1' });
    expect(r2).toMatchObject({ status: 'resolved-batch', labels: ['Q2'], answer: '通过' });
    expect(r2.status === 'resolved-batch' && r2.tail).toContain('另外我想再加一个导出 Excel 的按钮功能');
    expect(await p2).toEqual({ value: '通过', note: undefined });

    // strictOptions 拒绝自由文本且主线发言不跨话题劫持子话题临时单选卡
    const transient = store.waitFor('sel', '选择', '选项目', {
      kind: 'answer',
      label: '选择',
      options: ['方案A', '方案B'],
      strictOptions: true,
      chatId: 'oc_1',
      rootId: 'om_thread_x',
    });
    expect(store.tryAnswerByText('方案A', false, undefined, 'u1', { chatId: 'oc_1' })).toEqual({ status: 'none' });
    expect(store.tryAnswerByText('我不会回答', true, undefined, 'u1', { chatId: 'oc_1', rootId: 'om_thread_x' })).toEqual({ status: 'none' });
    expect(store.dropPending('')).toBe(0);
    expect(store.resolveByAction('sel', () => '方案A', undefined, 'u1').status).toBe('resolved');
    expect(await transient).toEqual({ value: '方案A', note: undefined });

    expect(splitTrailingRequest('通过，因为本地已测')).toEqual({ verdict: '通过，因为本地已测' });
  });
});
