import { describe, expect, it, vi } from 'vitest';
import type { Client } from '@larksuiteoapi/node-sdk';
import { BitableBoard } from '../bitable/client.js';
import { reqRow } from '../bitable/reqSync.js';
import { REQ_FIELDS, REQ_STATUS_OPTIONS } from '../bitable/schema.js';
import type { Requirement } from '../requirements.js';

let sequence = 0;
function fixture(withFieldApi = false) {
  const records = {
    list: vi.fn(async () => ({ code: 0, data: { items: [] as Array<{ record_id: string; fields: Record<string, unknown> }>, has_more: false } })),
    search: vi.fn(async () => ({ code: 0, data: { items: [] as Array<{ record_id: string }>, has_more: false } })),
    create: vi.fn(async () => ({ code: 0, data: { record: { record_id: 'record-1' } } })),
    update: vi.fn(async () => ({ code: 0 })),
  };
  const fields = {
    list: vi.fn(async () => ({
      code: 0,
      data: {
        items: [
          { field_id: 'fld_req_old', field_name: '提出人', type: 1 },
          {
            field_id: 'fld_status',
            field_name: '状态',
            type: 3,
            property: { options: [{ id: 'opt1', name: '梳理中', color: 0 }, { id: 'opt2', name: '待排期', color: 2 }, { id: 'opt3', name: '已交付', color: 5 }] },
          },
        ],
      },
    })),
    create: vi.fn(async (req: { data: { field_name: string; type: number } }) => ({
      code: 0,
      data: { field: { field_id: `fld_${req.data.field_name}`, type: req.data.type } },
    })),
    update: vi.fn(async (req: { path: { field_id: string }; data?: { type?: number } }) => ({
      code: 0,
      data: { field: { field_id: req.path.field_id, type: req.data?.type ?? 11 } },
    })),
    delete: vi.fn(async () => ({ code: 0 })),
  };
  const client = { bitable: { appTableRecord: records, ...(withFieldApi ? { appTableField: fields } : {}) } } as unknown as Client;
  const cfg = { appToken: `test-${++sequence}`, reqTableId: 'requirements', ticketTableId: 'tickets', nodeTableId: 'nodes' };
  return { records, fields, board: () => new BitableBoard(client, cfg) };
}

function sampleReq(over: Partial<Requirement> = {}): Requirement {
  return {
    id: 'REQ-001',
    project: 'odoo-product',
    title: '支持自动化覆盖对账',
    requester: 'ou_acb9fa8eedbcd44b2855931d9d2210f2',
    chatId: 'oc_main',
    rootId: 'om_root',
    status: '梳理中',
    raw: '原始诉求',
    tickets: [],
    rounds: 1,
    createdAt: '2026-12-26T00:00:00.000Z',
    updatedAt: '2026-12-26T01:00:00.000Z',
    ...over,
  };
}

describe('需求飞书投影', () => {
  it('需求池表 Schema 中「提出人」「处理人」均为飞书原生人员列（type=11）；reqRow 按人员结构编码且未分配时不覆盖远端', () => {
    expect(REQ_FIELDS.find((f) => f.field_name === '提出人')).toEqual({ field_name: '提出人', type: 11, property: { multiple: false } });
    expect(REQ_FIELDS.find((f) => f.field_name === '处理人')).toEqual({ field_name: '处理人', type: 11, property: { multiple: false } });

    // 未分配处理人（assignee === undefined）时，不输出「处理人」键，防止抹掉用户在多维表格手选的值
    const unassigned = reqRow(sampleReq());
    expect(unassigned['提出人']).toEqual([{ id: 'ou_acb9fa8eedbcd44b2855931d9d2210f2' }]);
    expect('处理人' in unassigned).toBe(false);

    // 已指派合法 open_id 时，输出 [{ id }]
    const assigned = reqRow(sampleReq({ assignee: 'ou_ece4c12b64aad4ee913dbbbe01698a5e' }));
    expect(assigned['处理人']).toEqual([{ id: 'ou_ece4c12b64aad4ee913dbbbe01698a5e' }]);

    // 显式清空（assignee === ''）时，输出 null 通知多维表格清空该人员单元格
    const cleared = reqRow(sampleReq({ assignee: '' }));
    expect(cleared['处理人']).toBeNull();

    // 状态单选含「开发中」且 Schema 含「交付说明」列；deliveryNote 未定义时不覆盖远端，有值时正常投影
    expect(REQ_STATUS_OPTIONS).toContain('开发中');
    expect(REQ_FIELDS.find((f) => f.field_name === '交付说明')).toEqual({ field_name: '交付说明', type: 1 });
    expect('交付说明' in unassigned).toBe(false);
    expect(reqRow(sampleReq({ status: '开发中', deliveryNote: '已在列表页上线' }))).toMatchObject({
      状态: '开发中',
      交付说明: '已在列表页上线',
    });
  });

  it('存量多维表格自动补齐「处理人」「交付说明」列、「状态」中的「开发中」选项，并将旧文本「提出人」升级为人员列；若受限则自动降级', async () => {
    const f = fixture(true);
    await f.board().upsertReq('REQ-001', reqRow(sampleReq({ assignee: 'ou_ece4c12b64aad4ee913dbbbe01698a5e', deliveryNote: '上线完成' })));
    expect(f.fields.list).toHaveBeenCalledTimes(1);
    expect(f.fields.update).toHaveBeenCalledWith(expect.objectContaining({
      path: expect.objectContaining({ field_id: 'fld_status' }),
      data: expect.objectContaining({
        field_name: '状态',
        type: 3,
        property: {
          options: expect.arrayContaining([
            expect.objectContaining({ id: 'opt2', name: '待排期' }),
            expect.objectContaining({ name: '开发中' }),
          ]),
        },
      }),
    }));
    expect(f.fields.update).toHaveBeenCalledWith(expect.objectContaining({
      path: expect.objectContaining({ field_id: 'fld_req_old' }),
      data: { field_name: '提出人', type: 11, property: { multiple: false } },
    }));
    expect(f.fields.create).toHaveBeenCalledWith(expect.objectContaining({
      data: { field_name: '交付说明', type: 1 },
    }));
    expect(f.fields.create).toHaveBeenCalledWith(expect.objectContaining({
      data: { field_name: '处理人', type: 11, property: { multiple: false } },
    }));
    expect(f.records.create).toHaveBeenCalledWith(expect.objectContaining({
      params: { user_id_type: 'open_id' },
      data: {
        fields: expect.objectContaining({
          提出人: [{ id: 'ou_acb9fa8eedbcd44b2855931d9d2210f2' }],
          处理人: [{ id: 'ou_ece4c12b64aad4ee913dbbbe01698a5e' }],
          交付说明: '上线完成',
        }),
      },
    }));

    // 降级场景：旧表拒绝将 type=1 改为 type=11 且无建列权限时，自动转为纯文本 open_id 并剥离不存在的列
    const fFallback = fixture(true);
    fFallback.fields.update.mockResolvedValue({ code: 1254000, data: { field: { field_id: 'fld_req_old', type: 1 } } });
    fFallback.fields.create.mockResolvedValue({ code: 1254003, data: undefined as never });
    await fFallback.board().upsertReq(
      'REQ-002',
      reqRow(sampleReq({ id: 'REQ-002', assignee: 'ou_ece4c12b64aad4ee913dbbbe01698a5e', deliveryNote: '上线说明' })),
    );
    const sentFields = (fFallback.records.create.mock.calls[0] as unknown as [{ data: { fields: Record<string, unknown> } }])[0].data.fields;
    expect(sentFields['提出人']).toBe('ou_acb9fa8eedbcd44b2855931d9d2210f2');
    expect('处理人' in sentFields).toBe(false);
    expect('交付说明' in sentFields).toBe(false);
  });

  it('listReqRows 能正确解析飞书多维表格远端的状态、原生人员列与交付说明', async () => {
    const f = fixture(true);
    f.records.list.mockResolvedValueOnce({
      code: 0,
      data: {
        items: [
          {
            record_id: 'rec_req_1',
            fields: {
              需求号: [{ text: 'REQ-008' }],
              状态: '已交付',
              处理人: [{ id: 'ou_dev_zhangsan', name: '张三' }],
              交付说明: [{ text: '已在工作台右上角增加批量导出按钮' }],
              备注: 'v1.4',
            },
          },
        ],
        has_more: false,
      },
    });
    const rows = await f.board().listReqRows();
    expect(rows).toEqual([
      {
        recordId: 'rec_req_1',
        id: 'REQ-008',
        status: '已交付',
        assigneeId: 'ou_dev_zhangsan',
        assigneeName: '张三',
        hasAssigneeColumn: true,
        deliveryNote: '已在工作台右上角增加批量导出按钮',
        hasDeliveryNoteColumn: true,
        note: 'v1.4',
      },
    ]);
  });

  it('不同 Board 实例并发保存同一需求只创建一次，后续更新同一 ID，按提交顺序写入', async () => {
    const f = fixture();
    await Promise.all([f.board().upsertReq('REQ-001', { 标题: '待整理' }), f.board().upsertReq('REQ-001', { 标题: '已提炼' })]);
    expect(f.records.create).toHaveBeenCalledTimes(1);
    expect(f.records.search).toHaveBeenCalledTimes(1);
    expect(f.records.update).toHaveBeenCalledWith(expect.objectContaining({ path: expect.objectContaining({ record_id: 'record-1' }), data: { fields: { 标题: '已提炼' } } }));
  });
  it('查询异常或业务错误时不创建，失败不会堵住后续同步', async () => {
    const f = fixture();
    f.records.search.mockRejectedValueOnce(new Error('network'));
    await expect(f.board().upsertReq('REQ-001', {})).rejects.toThrow('network');
    f.records.search.mockResolvedValueOnce({ code: 999, data: { items: [], has_more: false } });
    await expect(f.board().upsertReq('REQ-001', {})).rejects.toThrow('查询失败');
    expect(f.records.create).not.toHaveBeenCalled();
    await f.board().upsertReq('REQ-001', {});
    expect(f.records.create).toHaveBeenCalledTimes(1);
  });
  it('创建响应丢失后不盲目再建，搜索到原记录后恢复更新', async () => {
    const f = fixture();
    f.records.create.mockRejectedValueOnce(new Error('timeout'));
    await expect(f.board().upsertReq('REQ-001', {})).rejects.toThrow('timeout');
    await expect(f.board().upsertReq('REQ-001', {})).rejects.toThrow('结果不确定');
    f.records.search.mockResolvedValueOnce({ code: 0, data: { items: [{ record_id: 'original' }], has_more: false } });
    await f.board().upsertReq('REQ-001', {});
    expect(f.records.create).toHaveBeenCalledTimes(1);
    expect(f.records.update).toHaveBeenCalledTimes(1);
  });
  it('更新失败不创建替代行，发现已有重复也不任意覆盖', async () => {
    const f = fixture();
    f.records.search.mockResolvedValueOnce({ code: 0, data: { items: [{ record_id: 'existing' }], has_more: false } });
    f.records.update.mockResolvedValueOnce({ code: 999 });
    await expect(f.board().upsertReq('REQ-001', {})).rejects.toThrow('更新失败');
    f.records.search.mockResolvedValueOnce({ code: 0, data: { items: [{ record_id: 'a' }, { record_id: 'b' }], has_more: false } });
    await expect(f.board().upsertReq('REQ-002', {})).rejects.toThrow('重复记录');
    expect(f.records.create).not.toHaveBeenCalled();
  });
});
