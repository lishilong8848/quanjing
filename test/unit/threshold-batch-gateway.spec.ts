import { randomUUID } from 'node:crypto';
import {
  ThresholdAdjustmentGateway,
  THRESHOLD_APPROVAL_BASE,
  THRESHOLD_APPROVAL_FIELDS,
  THRESHOLD_APPROVAL_TABLE,
} from '../../server/modules/threshold-management/threshold-adjustment.gateway';
import type { ThresholdAdjustmentEntry } from '../../server/modules/threshold-management/threshold-adjustment.store';
import { fetchBitableRecords } from '../../server/common/feishu/bitable-direct-read';
import * as config from '../../server/common/config/external-services.config';

jest.mock('../../server/common/feishu/bitable-direct-read', () => ({
  ...jest.requireActual('../../server/common/feishu/bitable-direct-read'),
  fetchBitableRecords: jest.fn(),
  getTenantAccessToken: jest.fn(async () => 'isolated-test-token'),
  invalidateBitableRecordCache: jest.fn(),
}));

type Fields = Record<string, unknown>;
type Row = { record_id: string; fields: Fields };

function batch(size: number): ThresholdAdjustmentEntry[] {
  const groupId = 'tg-' + randomUUID(), id = 'tb-' + randomUUID();
  const person = { openId: 'ou_test_engineer', name: '测试工程师' };
  return Array.from({ length: size }, (_, index) => ({
    actorId: 'test-user', fingerprint: 'b'.repeat(64), cloudRevision: 0, messages: [], attempts: 0,
    adjustment: {
      batch: { id, groupId, index, size }, id: 'ta-' + randomUUID(), revision: 1,
      clientMutationId: 'threshold-' + randomUUID(), policyVersion: 'threshold-dual-approval-v1',
      applicant: person, engineer: person, managers: [{ openId: 'ou_test_manager', name: '测试经理' }],
      before: { id: 'parameter-' + index, profession: '暖通', building: 'A楼', device: '冷机',
        section: '控制', parameter: '参数' + index, location: 'A', value: '/', unit: '℃',
        kind: '设定', enabled: '', note: '', version: 1, updatedAt: '', source: null },
      value: String(index + 10), reason: '隔离批量调试', state: 'routing', syncState: 'pending',
      plannedAt: '2026-12-13T06:00:00Z', submittedAt: '2026-12-12T05:00:00Z',
      stages: [
        { role: 'building', approver: { openId: 'ou_test_director', name: '测试楼长' } },
        { role: 'professional', approver: { openId: 'ou_test_lead', name: '测试主管' } },
      ],
    },
  }));
}

function rich(row: Row): Row {
  return { record_id: row.record_id, fields: Object.fromEntries(Object.entries(row.fields).map(([key, value]) => [
    key, typeof value === 'string' ? [{ type: 'text', text: value }] : value,
  ])) };
}

function fixture() {
  const rows = new Map<string, Row>();
  const lookup = fetchBitableRecords as jest.Mock;
  lookup.mockReset().mockImplementation(async (_http, { filter }) => {
    const ids = filter.conditions.map((condition: { value: string[] }) => condition.value[0]);
    return [...rows.values()].filter(row => ids.includes(row.fields['程序申请编号'] as string)).reverse().map(rich);
  });
  const behavior = {
    partialCreateOnce: false,
    loseReplyOnce: false,
    read: (records: Row[]) => records,
  };
  const reply = (data: unknown) => ({ data: { code: 0, data } });
  const request = jest.fn(async ({ url, method, data }: {url: string; method: string; data: any; params: any}) => {
    const endpoint = url.split('/').at(-1);
    if (endpoint === 'fields' && method === 'get') {
      return reply({ items: Object.entries(THRESHOLD_APPROVAL_FIELDS).map(([field_name, type]) => ({ field_name, type })) });
    }
    if (method !== 'post') throw Error('Unexpected write method');
    if (endpoint === 'batch_create') {
      const submitted = data.records as { fields: Fields }[];
      const created = (behavior.partialCreateOnce ? submitted.slice(0, 1) : submitted).map(({ fields }) => {
        const record_id = 'rec_created_' + rows.size;
        const row = { record_id, fields: structuredClone(fields) };
        rows.set(record_id, row);
        return rich(row);
      });
      behavior.partialCreateOnce = false;
      if (behavior.loseReplyOnce) {
        behavior.loseReplyOnce = false;
        throw Error('simulated response lost after successful create');
      }
      return reply({ records: created.reverse() });
    }
    if (endpoint === 'batch_update') {
      for (const row of data.records as Row[]) {
        if (!rows.has(row.record_id)) throw Error('Unexpected target');
        rows.set(row.record_id, structuredClone(row));
      }
      return reply({ records: [...data.records].reverse() });
    }
    if (endpoint === 'batch_get') {
      const actual = (data.record_ids as string[]).map(id => rich(rows.get(id)!)).reverse();
      return reply({ records: behavior.read(actual) });
    }
    throw Error('Unexpected endpoint');
  });
  const calls = (endpoint: string) => request.mock.calls.map(([arg]) => arg).filter(arg => arg.url.endsWith('/' + endpoint));
  const gateway = new ThresholdAdjustmentGateway({ axiosRef: { request } } as never);
  return { gateway, rows, lookup, request, calls, behavior };
}

describe('阈值批次多维表幂等写入与逐条回读', () => {
  beforeEach(() => {
    jest.spyOn(config, 'getFeishuAuthPayload').mockReturnValue({ app_id: 'qa-app', app_secret: 'qa-synthetic-only' });
  });
  afterEach(() => jest.restoreAllMocks());

  test('空批不取数；100 项按 20 个编号查询，乱序新增和回读仍逐条绑定', async () => {
    const { gateway, rows, lookup, request, calls } = fixture();
    await expect(gateway.syncBatch([])).resolves.toEqual([]);
    expect(request).not.toHaveBeenCalled();
    const entries = batch(100);
    const ids = await gateway.syncBatch(entries);
    expect(ids).toHaveLength(100);
    expect(lookup).toHaveBeenCalledTimes(5);
    for (const [, query] of lookup.mock.calls) {
      expect(query).toMatchObject({ appToken: THRESHOLD_APPROVAL_BASE, tableId: THRESHOLD_APPROVAL_TABLE,
        strict: true, allowStale: false, forceRefresh: true, filter: { conjunction: 'or' } });
      expect(query.filter.conditions).toHaveLength(20);
    }
    expect(lookup.mock.calls.flatMap(([, query]) => query.filter.conditions))
      .toEqual(entries.map(e => ({ field_name: '程序申请编号', operator: 'is', value: [e.adjustment.id] })));
    expect(calls('batch_create')).toHaveLength(1);
    expect(calls('batch_create')[0].params.client_token).toMatch(/^[a-f\d]{8}-[a-f\d]{4}-4[a-f\d]{3}-[89ab][a-f\d]{3}-[a-f\d]{12}$/);
    expect(calls('batch_update')).toHaveLength(0);
    expect(calls('batch_get')).toHaveLength(1);
    expect(calls('batch_get')[0].data.record_ids).toEqual(ids);
    expect(ids.map(id => rows.get(id)!.fields['程序申请编号'])).toEqual(entries.map(e => e.adjustment.id));
    expect(ids.map(id => rows.get(id)!.fields['申请阈值'])).toEqual(entries.map(e => e.adjustment.value));
    expect(rows.size).toBe(100);
  });

  test('批次新增只有部分成功，重试只补缺失项，已有回执行走更新', async () => {
    const { gateway, rows, calls, behavior } = fixture();
    const entries = batch(3);
    behavior.partialCreateOnce = true;
    await expect(gateway.syncBatch(entries)).rejects.toThrow('新增回执不完整');
    expect(rows.size).toBe(1);
    const ids = await gateway.syncBatch(entries);
    expect(calls('batch_create').map(call => call.data.records.length)).toEqual([3, 2]);
    expect(calls('batch_update')).toHaveLength(1);
    expect(calls('batch_update')[0].data.records[0].record_id).toBe(ids[0]);
    expect(rows.size).toBe(3);
    expect(ids.map(id => rows.get(id)!.fields['程序申请编号'])).toEqual(entries.map(e => e.adjustment.id));
  });

  test('新增成功后丢回执可恢复；有云端 ID 时直接批量更新，不再查询或新增', async () => {
    const { gateway, rows, lookup, calls, behavior } = fixture();
    const entries = batch(3);
    behavior.loseReplyOnce = true;
    await expect(gateway.syncBatch(entries)).rejects.toThrow('连接失败');
    expect(rows.size).toBe(3);
    const ids = await gateway.syncBatch(entries);
    expect(calls('batch_create')).toHaveLength(1);
    expect(calls('batch_update')).toHaveLength(1);
    lookup.mockClear();
    entries.forEach((e, i) => {
      e.cloudRecordId = ids[i];
      e.adjustment.revision++;
      e.adjustment.state = 'pending';
    });
    await expect(gateway.syncBatch(entries)).resolves.toEqual(ids);
    expect(lookup).not.toHaveBeenCalled();
    expect(calls('batch_create')).toHaveLength(1);
    expect(calls('batch_update')).toHaveLength(2);
    expect(ids.map(id => rows.get(id)!.fields['阈值审批阶段'])).toEqual(entries.map(() => '楼长及专业主管审批'));
  });

  test.each(['缺行', '重复行', '字段错位'])('遇到%s，整批不能报告核验成功', async fault => {
    const { gateway, behavior, calls } = fixture();
    const entries = batch(3);
    behavior.read = records => {
      if (fault === '缺行') return records.slice(1);
      if (fault === '重复行') return [records[0], records[0], records[2]];
      return records.map((row, index) => ({ ...row, fields: records[(index + 1) % records.length].fields }));
    };
    await expect(gateway.syncBatch(entries)).rejects.toThrow(/回读/);
    behavior.read = records => records;
    await expect(gateway.syncBatch(entries)).resolves.toHaveLength(3);
    expect(calls('batch_create')).toHaveLength(1);
  });

  test.each(['重复编号', '幂等键冲突'])('发现%s时不允许向多维表写入', async fault => {
    const { gateway, lookup, calls } = fixture();
    const entries = batch(2);
    const first = entries[0].adjustment;
    const fields = { 程序申请编号: first.id, 阈值申请幂等键: fault === '重复编号' ? first.clientMutationId : 'mismatch' };
    lookup.mockResolvedValueOnce(fault === '重复编号'
      ? [{ record_id: 'rec_1', fields }, { record_id: 'rec_2', fields }]
      : [{ record_id: 'rec_1', fields }]);
    await expect(gateway.syncBatch(entries)).rejects.toThrow(/重复或不匹配/);
    expect(calls('batch_create')).toHaveLength(0);
    expect(calls('batch_update')).toHaveLength(0);
  });
});
