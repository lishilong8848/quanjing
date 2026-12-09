jest.mock(
  '@server/common/config/external-services.config',
  () =>
    jest.requireActual('../../server/common/config/external-services.config'),
  { virtual: true },
);

jest.mock('../../server/common/feishu/bitable-direct-read', () => ({
  ...jest.requireActual('../../server/common/feishu/bitable-direct-read'),
  resolveBitableAppToken: jest.fn().mockResolvedValue('app-token'),
  fetchBitableRecords: jest.fn().mockResolvedValue([]),
  fetchBitableRecordsByIds: jest.fn().mockResolvedValue([]),
}));

import {
  fetchBitableRecords,
  fetchBitableRecordsByIds,
  invalidateBitableRecordCache,
  resolveBitableAppToken,
} from '../../server/common/feishu/bitable-direct-read';
import { PurchaseInventoryService } from '../../server/modules/purchase-inventory/purchase-inventory.service';
import { PurchaseAccessPolicyService } from '../../server/modules/purchase-inventory/purchase-access-policy.service';
import { PurchaseRecordDeletionService } from '../../server/modules/purchase-inventory/purchase-record-deletion.service';
import { canDeletePurchaseItem } from '../../shared/purchase-record-delete-policy';
import { PROFESSIONAL_SPECIALTIES } from '../../shared/professional-access';
import type { AccessPrincipal } from '../../shared/access-control.interface';
import { ForbiddenException } from '@nestjs/common';

const ENV_KEYS = [
  'FEISHU_PURCHASE_INVENTORY_SOURCE_URL',
  'FEISHU_PURCHASE_SUBMISSION_TABLE_ID',
  'FEISHU_PURCHASE_EXECUTION_TABLE_ID',
  'FEISHU_ITEM_CATEGORY_TABLE_ID',
  'FEISHU_INVENTORY_LEDGER_TABLE_ID',
  'FEISHU_INBOUND_TABLE_ID',
  'FEISHU_OUTBOUND_TABLE_ID',
  'FEISHU_ACTIVE_EMPLOYEE_SOURCE_URL',
  'FEISHU_ACTIVE_EMPLOYEE_TABLE_ID',
  'FEISHU_ACTIVE_EMPLOYEE_VIEW_ID',
] as const;

describe('PurchaseInventoryService', () => {
  const originalEnv = Object.fromEntries(
    ENV_KEYS.map((key) => [key, process.env[key]]),
  );

  beforeEach(() => {
    jest.clearAllMocks();
    (resolveBitableAppToken as jest.Mock).mockResolvedValue('app-token');
    (fetchBitableRecords as jest.Mock).mockResolvedValue([]);
    jest.mocked(fetchBitableRecordsByIds).mockResolvedValue([]);
    process.env.FEISHU_PURCHASE_INVENTORY_SOURCE_URL =
      'https://vnet.feishu.cn/wiki/SiW9wuy9DiIsykkTkNUcM0HfnSb';
    process.env.FEISHU_PURCHASE_SUBMISSION_TABLE_ID = 'tblIfmOB4VTUMmMh';
    process.env.FEISHU_PURCHASE_EXECUTION_TABLE_ID = 'tblKmajonrdwW7Z0';
    process.env.FEISHU_ITEM_CATEGORY_TABLE_ID = 'tblhdbfhazvxIlmX';
    process.env.FEISHU_INVENTORY_LEDGER_TABLE_ID = 'tblXXobhAGwvQc4r';
    process.env.FEISHU_INBOUND_TABLE_ID = 'tblSAt65HQJUthlY';
    process.env.FEISHU_OUTBOUND_TABLE_ID = 'tble4MtOm1QD4sUG';
    process.env.FEISHU_ACTIVE_EMPLOYEE_SOURCE_URL =
      'https://vnet.feishu.cn/wiki/AdQmwOqwei6Xr4kag3pcp1Flnmg';
    process.env.FEISHU_ACTIVE_EMPLOYEE_TABLE_ID = 'tblOu75UtJTDNHIM';
    process.env.FEISHU_ACTIVE_EMPLOYEE_VIEW_ID = 'vewrQcypV4';
  });

  afterAll(() => {
    for (const key of ENV_KEYS) {
      const value = originalEnv[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  it('reads only order sources in the procurement view and keeps the full dashboard independent', async () => {
    const service = new PurchaseInventoryService({ axiosRef: {} } as never);
    const read = jest.mocked(fetchBitableRecords);
    const orders = await service.getOrdersDisplayDashboard(false);
    expect(read.mock.calls.map(([, o]) => o.tableId).sort()).toEqual([
      process.env.FEISHU_PURCHASE_EXECUTION_TABLE_ID, process.env.FEISHU_ITEM_CATEGORY_TABLE_ID,
      process.env.FEISHU_ACTIVE_EMPLOYEE_TABLE_ID,
    ].sort());
    expect(orders.refreshState).toBe('fresh');
    for (const key of ['inventory', 'inbound', 'outbound'] as const) {
      expect(orders.sectionStatus[key].omitted).toBe(true);
    }
    read.mockClear();
    const full = await service.getDashboard(false);
    expect(read).toHaveBeenCalledTimes(6);
    expect(full.sectionStatus.outbound.omitted).toBeUndefined();
    read.mockClear();
    expect(await service.getOrdersDisplayDashboard(false)).toBe(orders);
    expect(read).not.toHaveBeenCalled();
  });

  it('requires a fresh order view before authorizing writes when a data source fails', async () => {
    const service = new PurchaseInventoryService({ axiosRef: {} } as never);
    await service.getOrdersDisplayDashboard(false);
    jest.mocked(fetchBitableRecords).mockImplementation(async (_, options) => {
      if (options.tableId === process.env.FEISHU_ACTIVE_EMPLOYEE_TABLE_ID) throw new Error('unavailable');
      return [];
    });
    await expect(service.getFreshOrderDashboard()).rejects.toThrow('刷新未完成');
    jest.mocked(fetchBitableRecords).mockResolvedValue([]);
    await expect(service.getFreshOrderDashboard()).resolves.toMatchObject({ refreshState: 'fresh' });
  });

  it('uses only fresh execution rows for scoped deletes when ancillary sources are unavailable', async () => {
    const service = new PurchaseInventoryService({ axiosRef: {} } as never);
    const policy = new PurchaseAccessPolicyService(service);
    const batchDeleteRecordsAsApp = jest.fn().mockResolvedValue(undefined);
    const deletion = new PurchaseRecordDeletionService({ batchDeleteRecordsAsApp } as never);
    const local = executionRecord('recLocalOnly', '审批通过（待下单）');
    const localOther = executionRecord('recLocalOther', '未开始（待审批）');
    localOther.fields.专业 = '其他';
    const foreign = executionRecord('recForeign', '审批通过（待下单）');
    foreign.fields.申请楼栋 = ['B楼'];
    const missingBuilding = executionRecord('recNoOwner', '审批通过（待下单）');
    missingBuilding.fields.申请楼栋 = [];
    jest.mocked(fetchBitableRecords).mockImplementation(async (_, { tableId }) => {
      if (tableId === process.env.FEISHU_PURCHASE_EXECUTION_TABLE_ID) return [local, localOther, foreign, missingBuilding];
      throw new Error('unavailable auxiliary source');
    });
    const freshRows = [local, localOther, foreign, missingBuilding];
    jest.mocked(fetchBitableRecordsByIds).mockImplementation(async (_, _source, ids) => freshRows.filter(row => ids.includes(row.record_id)));
    const supervisor: AccessPrincipal = {
      role: 'building_admin', purchaseBuilding: 'A楼',
      effectiveAuthorization: {
        mode: 'independent',
        baseline: { nativeRole: null, pages: ['/purchase-inventory-management'], rules: [] },
        overrides: { allowPages: [], denyPages: [], rules: [
          { id: 'local-delete', module: 'purchase', actions: ['delete'], buildings: ['A楼'], specialties: null, effect: 'allow' },
        ] },
      },
    };
    const execute = async (...ids: string[]) => deletion.deleteRecords(await policy.authorizeDelete(supervisor, {
      records: ids.map(executionRecordId => ({ key: executionRecordId, submissionRecordId: null, executionRecordId })),
    }));

    await expect(service.getFreshOrderDashboard()).rejects.toThrow('刷新未完成');
    jest.mocked(fetchBitableRecords).mockClear();
    await expect(execute(local.record_id)).resolves.toMatchObject({ deletedItems: 1 });
    await expect(execute(local.record_id, localOther.record_id)).resolves.toMatchObject({ deletedItems: 2 });
    expect(fetchBitableRecords).not.toHaveBeenCalled();
    expect(fetchBitableRecordsByIds).toHaveBeenLastCalledWith(expect.anything(),
      expect.objectContaining({ tableId: process.env.FEISHU_PURCHASE_EXECUTION_TABLE_ID }), [local.record_id, localOther.record_id]);
    expect(batchDeleteRecordsAsApp).toHaveBeenLastCalledWith({
      submissionRecordIds: [], executionRecordIds: [local.record_id, localOther.record_id],
    });

    batchDeleteRecordsAsApp.mockClear();
    await expect(execute(local.record_id, foreign.record_id)).rejects.toBeInstanceOf(ForbiddenException);
    await expect(execute(missingBuilding.record_id)).rejects.toBeInstanceOf(ForbiddenException);
    await expect(execute('recNotPresent')).rejects.toBeInstanceOf(ForbiddenException);
    expect(batchDeleteRecordsAsApp).not.toHaveBeenCalled();

    const effective = supervisor.effectiveAuthorization!;
    const item = { building: 'A楼', specialty: '其他', stage: 'approval', purchaseCompleted: false } as const;
    expect(canDeletePurchaseItem(supervisor, item)).toBe(true);
    expect(canDeletePurchaseItem(supervisor, { ...item, deleteScope: { building: '', specialty: '其他' } })).toBe(false);
    effective.overrides.rules[0].specialties = [...PROFESSIONAL_SPECIALTIES];
    expect(canDeletePurchaseItem(supervisor, item)).toBe(false);
    await expect(execute(localOther.record_id)).rejects.toBeInstanceOf(ForbiddenException);
    expect(batchDeleteRecordsAsApp).not.toHaveBeenCalled();
  });

  it('refreshes changed historical orders after a known write even on ordinary re-entry inside the cache TTL', async () => {
    const service = new PurchaseInventoryService({ axiosRef: {} } as never);
    const read = jest.mocked(fetchBitableRecords);
    const tableId = process.env.FEISHU_PURCHASE_EXECUTION_TABLE_ID!;
    read.mockImplementation(async (_, options) => options.tableId === tableId
      ? [executionRecord('deleted-history', '采购完成（已入库）')] : []);
    await service.getOrdersDisplayDashboard(false);
    invalidateBitableRecordCache({ appToken: 'app-token', tableId });
    read.mockClear();
    read.mockResolvedValue([executionRecord('updated-history', '采购完成（已入库）')]);
    const result = await service.getOrdersDisplayDashboard(false);
    expect(result.requests.map(r => r.recordId)).toEqual(['updated-history']);
    expect(read).toHaveBeenCalledTimes(1);
    expect(read).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ tableId, forceRefresh: true }));
  });

  it('reads all configured purchase tables and the active employee table on refresh', async () => {
    const service = new PurchaseInventoryService({ axiosRef: {} } as never);
    const result = await service.getDashboard(true);

    expect(fetchBitableRecords).toHaveBeenCalledTimes(6);
    expect(fetchBitableRecords).not.toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ tableId: 'tblIfmOB4VTUMmMh' }),
    );
    expect(
      (fetchBitableRecords as jest.Mock).mock.calls.map(
        (call) => call[1].tableId,
      ),
    ).toEqual(
      expect.arrayContaining([
        'tblKmajonrdwW7Z0',
        'tblhdbfhazvxIlmX',
        'tblXXobhAGwvQc4r',
        'tblSAt65HQJUthlY',
        'tble4MtOm1QD4sUG',
        'tblOu75UtJTDNHIM',
      ]),
    );
    expect(fetchBitableRecords).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        tableId: 'tblOu75UtJTDNHIM',
        viewId: 'vewrQcypV4',
        tableName: '在职人员',
        forceRefresh: true,
      }),
    );
    expect(
      (fetchBitableRecords as jest.Mock).mock.calls.every(
        (call) => call[1].allowStale === false && call[1].strict === true,
      ),
    ).toBe(true);
    expect(result.refreshState).toBe('fresh');
    expect(result.sectionStatus.outbound).toEqual({
      configured: true,
      count: 0,
    });
    expect(result.sectionStatus.submissions).toBe(
      result.sectionStatus.executions,
    );
  });

  it('reuses the mapped dashboard until a force refresh replaces it', async () => {
    const service = new PurchaseInventoryService({ axiosRef: {} } as never);

    const first = await service.getDashboard(false);
    const second = await service.getDashboard(false);

    expect(second).toBe(first);
    expect(fetchBitableRecords).toHaveBeenCalledTimes(6);

    const refreshed = await service.getDashboard(true);
    expect(refreshed).not.toBe(first);
    expect(fetchBitableRecords).toHaveBeenCalledTimes(12);
  });

  it('serves an expired snapshot to ordinary display requests while one strict refresh runs', async () => {
    let now = 1_800_000_000_000;
    const nowSpy = jest.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      const service = new PurchaseInventoryService({ axiosRef: {} } as never);
      const first = await service.getDisplayDashboard(false);
      const gate = deferred<[]>();
      jest.mocked(fetchBitableRecords).mockReturnValue(gate.promise);
      now += 4 * 60 * 60 * 1000 + 1;

      const displays = await Promise.all([
        service.getDisplayDashboard(false),
        service.getDisplayDashboard('active'),
      ]);
      expect(displays).toEqual([
        expect.objectContaining({ generatedAt: first.generatedAt, refreshState: 'stale', refreshPending: true }),
        expect.objectContaining({ generatedAt: first.generatedAt, refreshState: 'stale', refreshPending: true }),
      ]);
      expect(displays.every((display) => !display.refreshError)).toBe(true);
      expect(fetchBitableRecords).toHaveBeenCalledTimes(12);

      const strict = service.getDashboard(true);
      gate.resolve([]);
      expect((await strict).refreshState).toBe('fresh');
      expect(fetchBitableRecords).toHaveBeenCalledTimes(18);
      expect((await service.getDisplayDashboard(false)).refreshState).toBe('fresh');
      expect(fetchBitableRecords).toHaveBeenCalledTimes(18);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('waits for current records instead of displaying an expired snapshot after a known purchase write', async () => {
    let now = 1_800_000_000_000;
    const nowSpy = jest.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      const service = new PurchaseInventoryService({ axiosRef: {} } as never);
      const old = executionRecord('execution-old', '未开始（待审批）');
      const updated = executionRecord('execution-updated', '未开始（待审批）');
      jest.mocked(fetchBitableRecords).mockImplementation(async (_http, options) =>
        options.tableId === 'tblKmajonrdwW7Z0' ? [old] : [],
      );
      const first = await service.getDisplayDashboard(false);
      expect(first.requests.map((item) => item.recordId)).toEqual(['execution-old']);

      invalidateBitableRecordCache({ appToken: 'app-token', tableId: 'tblKmajonrdwW7Z0' });
      now += 4 * 60 * 60 * 1000 + 1;
      const gate = deferred<void>();
      jest.mocked(fetchBitableRecords).mockImplementation(async (_http, options) => {
        await gate.promise;
        return options.tableId === 'tblKmajonrdwW7Z0' ? [updated] : [];
      });
      const displayed = service.getDisplayDashboard(false);
      gate.resolve();
      const current = await displayed;
      expect(current.refreshState).toBe('fresh');
      expect(current.requests.map((item) => item.recordId)).toEqual(['execution-updated']);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('reuses the mapped active display across viewers until a known write invalidates it', async () => {
    const read = jest.mocked(fetchBitableRecords);
    const service = new PurchaseInventoryService({ axiosRef: {} } as never);
    await service.getDisplayDashboard(false);
    read.mockClear();
    read.mockResolvedValueOnce([executionRecord('before-write', '未开始（待审批）')]);
    const first = await service.getDisplayDashboard('active');

    expect(await service.getDisplayDashboard('active')).toBe(first);
    expect(read).toHaveBeenCalledTimes(1);
    expect(first.requests.map((item) => item.recordId)).toEqual(['before-write']);

    invalidateBitableRecordCache({ appToken: 'app-token', tableId: 'tblKmajonrdwW7Z0' });
    read.mockResolvedValueOnce([executionRecord('before-write', '下单完成（待签收）')]);
    const current = await service.getDisplayDashboard('active');

    expect(read).toHaveBeenCalledTimes(2);
    expect(current.requests).toMatchObject([{ recordId: 'before-write', stage: 'receiving' }]);
  });

  it('bounds a slow active display read while the shared verified read keeps running', async () => {
    const service = new PurchaseInventoryService({ axiosRef: {} } as never);
    const previous = await service.getDisplayDashboard(false);
    const read = jest.mocked(fetchBitableRecords);
    read.mockClear();
    const gate = deferred<Awaited<ReturnType<typeof fetchBitableRecords>>>();
    read.mockReturnValueOnce(gate.promise);
    const background = service.getDashboard('active');

    await expect(service.getDisplayDashboard('active')).resolves.toMatchObject({
      generatedAt: previous.generatedAt,
      refreshState: 'stale',
      refreshPending: true,
    });
    expect(read).toHaveBeenCalledTimes(1);
    gate.resolve([executionRecord('current', '未开始（待审批）')]);
    const verified = await background;
    expect(await service.getDisplayDashboard('active')).toBe(verified);
    expect(verified.requests.map(item => item.recordId)).toEqual(['current']);
  });

  it('invalidates the dashboard and prevents an older in-flight read from restoring stale cache', async () => {
    const staleGate = deferred<void>();
    let calls = 0;
    (fetchBitableRecords as jest.Mock).mockImplementation(
      async (_httpService, options: { tableId: string }) => {
        calls += 1;
        const staleBatch = calls <= 6;
        if (staleBatch) await staleGate.promise;
        if (options.tableId !== 'tblKmajonrdwW7Z0') return [];
        return [
          executionRecord(
            staleBatch ? 'stale-execution' : 'fresh-execution',
            '未开始（待审批）',
          ),
        ];
      },
    );
    const service = new PurchaseInventoryService({ axiosRef: {} } as never);
    const staleRead = service.getDashboard(false);
    await waitFor(() => calls === 6);

    service.invalidateCache();
    const fresh = await service.getDashboard(false);
    staleGate.resolve();
    await staleRead;
    const cached = await service.getDashboard(false);

    expect(fresh.requests.map((item) => item.recordId)).toEqual([
      'fresh-execution',
    ]);
    expect(cached).toBe(fresh);
    expect(calls).toBe(12);
  });

  it('refreshes only active execution rows while retaining the completed snapshot', async () => {
    const activeBefore = executionRecord('active-before', '未开始（待审批）');
    const completed = executionRecord('completed-1', '采购完成（已入库）');
    const activeAfter = executionRecord('active-before', '审批通过（待下单）');
    (fetchBitableRecords as jest.Mock).mockImplementation(
      async (_httpService, options: { tableId: string; filter?: unknown }) => {
        if (options.tableId !== 'tblKmajonrdwW7Z0') return [];
        return options.filter ? [activeAfter] : [activeBefore, completed];
      },
    );
    const service = new PurchaseInventoryService({ axiosRef: {} } as never);
    const original = await service.getDashboard(false);

    const refreshed = await service.getDashboard('active' as never);

    expect(refreshed.inventory).toBe(original.inventory);
    expect(refreshed.movements).toBe(original.movements);

    expect(fetchBitableRecords).toHaveBeenCalledTimes(7);
    expect(fetchBitableRecords).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({
        tableId: 'tblKmajonrdwW7Z0',
        cacheTtlMs: 10_000,
        filter: {
          conjunction: 'and',
          conditions: [
            {
              field_name: '采购流程',
              operator: 'isNot',
              value: ['采购完成（已入库）'],
            },
          ],
        },
      }),
    );
    expect(refreshed.requests.map((item) => item.recordId).sort()).toEqual([
      'active-before',
      'completed-1',
    ]);
    expect(refreshed.summary.stageCounts).toMatchObject({
      executing: 1,
      stocked: 1,
    });
  });

  it('reconciles a completed row missing from the active query and does not retain a deleted row', async () => {
    const read = jest.mocked(fetchBitableRecords);
    const tableId = process.env.FEISHU_PURCHASE_EXECUTION_TABLE_ID;
    const history = executionRecord('history', '采购完成（已入库）');
    const previous = [
      history,
      executionRecord('just-stocked', '到货已签收（待入库）'),
      executionRecord('removed', '下单完成（待签收）'),
    ];
    jest.mocked(fetchBitableRecordsByIds).mockResolvedValue([executionRecord('just-stocked', '采购完成（已入库）')]);
    read.mockImplementation(async (_http, options) => options.tableId === tableId && !options.filter ? previous : []);
    const service = new PurchaseInventoryService({ axiosRef: {} } as never);
    await service.getDashboard(false);
    read.mockClear();
    const dashboard = await service.getDashboard('active');
    expect(dashboard.refreshState).toBe('fresh');
    expect(dashboard.summary.stageCounts).toMatchObject({ executing: 0, receiving: 0, inbound: 0, stocked: 2 });
    expect(dashboard.requests.map(item => item.recordId).sort()).toEqual(['history', 'just-stocked']);
    expect(read.mock.calls.map(([, options]) => [options.tableId, Boolean(options.forceRefresh)]))
      .toEqual([[tableId, false]]);
    expect(fetchBitableRecordsByIds).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ tableId }), ['just-stocked', 'removed']);
  });

  it('retains pending orders as stale when a disappeared row has no verified receipt', async () => {
    const service = new PurchaseInventoryService({ axiosRef: {} } as never);
    const read = jest.mocked(fetchBitableRecords);
    read.mockImplementation(async (_, o) => o.tableId === process.env.FEISHU_PURCHASE_EXECUTION_TABLE_ID
      ? [executionRecord('moving', '下单完成（待签收）')] : []);
    await service.getOrdersDisplayDashboard(false);
    read.mockResolvedValue([]);
    jest.mocked(fetchBitableRecordsByIds).mockRejectedValue(new Error('精确读取回执不完整'));
    const display = await service.getOrdersDisplayDashboard('active');
    expect(display).toMatchObject({ refreshState: 'stale', requests: [{ recordId: 'moving', stage: 'receiving' }] });
    expect(display.refreshError).toContain('回执不完整');
  });

  it('recovers execution history after an initial partial read before reporting it as fresh', async () => {
    const read = jest.mocked(fetchBitableRecords);
    const tableId = process.env.FEISHU_PURCHASE_EXECUTION_TABLE_ID;
    read.mockImplementation(async (_http, options) => {
      if (options.tableId !== tableId) return [];
      if (!options.forceRefresh) throw new Error('temporary execution read failure');
      return [executionRecord('history', '采购完成（已入库）')];
    });
    const service = new PurchaseInventoryService({ axiosRef: {} } as never);
    expect((await service.getDashboard(false)).refreshState).toBe('partial');
    const dashboard = await service.getDashboard('active');
    expect(dashboard).toMatchObject({ refreshState: 'fresh', summary: { stageCounts: { inbound: 0, stocked: 1 } } });
    expect(read).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({ tableId, forceRefresh: true }));
  });

  it('keeps the active source cache shorter than the 15-second browser polling interval', async () => {
    const baseNow = 1_800_000_000_000;
    let now = baseNow;
    const nowSpy = jest.spyOn(Date, 'now').mockImplementation(() => now);
    let activeCacheExpiresAt = 0;
    let activeCacheRecords: ReturnType<typeof executionRecord>[] = [];
    let externalActiveReads = 0;
    try {
      (fetchBitableRecords as jest.Mock).mockImplementation(
        async (
          _httpService,
          options: {
            tableId: string;
            filter?: unknown;
            cacheTtlMs?: number;
          },
        ) => {
          if (options.tableId !== 'tblKmajonrdwW7Z0' || !options.filter) {
            return [];
          }
          if (activeCacheExpiresAt > now) return activeCacheRecords;
          externalActiveReads += 1;
          now += 250;
          activeCacheRecords = [...activeCacheRecords,
            executionRecord(
              `active-poll-${externalActiveReads}`,
              '未开始（待审批）',
            ),
          ];
          activeCacheExpiresAt = now + (options.cacheTtlMs || 0);
          return activeCacheRecords;
        },
      );
      const service = new PurchaseInventoryService({ axiosRef: {} } as never);
      await service.getDashboard(false);

      now = baseNow + 15_000;
      await service.getDashboard('active');
      now = baseNow + 30_000;
      const secondPoll = await service.getDashboard('active');

      expect(externalActiveReads).toBe(2);
      expect(secondPoll.requests.map((item) => item.recordId)).toContain(
        'active-poll-2',
      );
      const activeCalls = (fetchBitableRecords as jest.Mock).mock.calls.filter(
        ([, options]) => Boolean(options.filter),
      );
      expect(activeCalls).toHaveLength(2);
      expect(
        activeCalls.every(([, options]) => options.cacheTtlMs < 15_000),
      ).toBe(true);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('keeps the successful sections and marks the dashboard partial when one section refresh fails', async () => {
    const existing = executionRecord('existing-active', '未开始（待审批）');
    (fetchBitableRecords as jest.Mock).mockImplementation(
      async (_httpService, options: { tableId: string }) =>
        options.tableId === 'tblKmajonrdwW7Z0' ? [existing] : [],
    );
    const service = new PurchaseInventoryService({ axiosRef: {} } as never);
    const first = await service.getDashboard(false);

    (fetchBitableRecords as jest.Mock).mockImplementation(
      async (_httpService, options: { tableId: string }) => {
        if (options.tableId === 'tblKmajonrdwW7Z0') {
          throw new Error('temporary Feishu read failure');
        }
        return [];
      },
    );

    const refreshed = await service.getDashboard(true);

    expect(refreshed).not.toBe(first);
    expect(refreshed.requests.map((item) => item.recordId)).toContain(
      'existing-active',
    );
    expect(refreshed.refreshState).toBe('partial');
    expect(refreshed.refreshError).toContain('采购进行读取失败');
    expect(refreshed.sectionStatus.executions.message).toContain('读取失败');
  });

  it('returns an explicit stale snapshot when a forced refresh fails before table reads', async () => {
    const service = new PurchaseInventoryService({ axiosRef: {} } as never);
    const first = await service.getDashboard(false);
    (resolveBitableAppToken as jest.Mock).mockRejectedValueOnce(
      new Error('temporary token failure'),
    );

    const refreshed = await service.getDashboard(true);

    expect(refreshed).not.toBe(first);
    expect(refreshed.requests).toEqual(first.requests);
    expect(refreshed.refreshState).toBe('stale');
    expect(refreshed.refreshError).toContain('采购数据刷新失败');
  });

  it('keeps a catastrophic full-refresh failure visible until a full refresh succeeds', async () => {
    const service = new PurchaseInventoryService({ axiosRef: {} } as never);
    await service.getDashboard(false);
    (resolveBitableAppToken as jest.Mock).mockRejectedValueOnce(
      new Error('temporary token failure'),
    );

    const stale = await service.getDashboard(true);
    const activeRefreshed = await service.getDashboard('active');
    const fullyRefreshed = await service.getDashboard(true);

    expect(stale.refreshState).toBe('stale');
    expect(activeRefreshed.refreshState).toBe('stale');
    expect(activeRefreshed.refreshError).toBe(stale.refreshError);
    expect(fullyRefreshed.refreshState).toBe('fresh');
    expect(fullyRefreshed.refreshError).toBeUndefined();
  });

  it('marks the dashboard partial when the employee directory refresh fails', async () => {
    const service = new PurchaseInventoryService({ axiosRef: {} } as never);
    await service.getDashboard(false);
    (fetchBitableRecords as jest.Mock).mockImplementation(
      async (_httpService, options: { tableId: string }) => {
        if (options.tableId === 'tblOu75UtJTDNHIM') {
          throw new Error('temporary employee read failure');
        }
        return [];
      },
    );

    const refreshed = await service.getDashboard(true);

    expect(refreshed.refreshState).toBe('partial');
    expect(refreshed.refreshError).toContain('在职人员读取失败');
  });

  it('retries a partial employee-directory refresh after the active cache TTL', async () => {
    const baseNow = 1_800_000_000_000;
    let now = baseNow;
    const nowSpy = jest.spyOn(Date, 'now').mockImplementation(() => now);
    let employeeCacheExpiresAt = 0;
    let employeeCachePresent = false;
    let employeeExternalReads = 0;
    try {
      (fetchBitableRecords as jest.Mock).mockImplementation(
        async (
          _httpService,
          options: {
            tableId: string;
            cacheTtlMs?: number;
            forceRefresh?: boolean;
          },
        ) => {
          if (options.tableId !== 'tblOu75UtJTDNHIM') return [];
          if (
            !options.forceRefresh &&
            employeeCachePresent &&
            employeeCacheExpiresAt > now
          ) {
            return [];
          }
          employeeExternalReads += 1;
          if (employeeExternalReads === 2) {
            now += 250;
            throw new Error('temporary employee read failure');
          }
          employeeCachePresent = true;
          employeeCacheExpiresAt = now + (options.cacheTtlMs || 0);
          return [];
        },
      );
      const service = new PurchaseInventoryService({ axiosRef: {} } as never);
      await service.getDashboard(false);
      const partial = await service.getDashboard(true);
      expect(partial.refreshState).toBe('partial');
      expect(employeeExternalReads).toBe(2);

      now = baseNow + 60_000;
      const retried = await service.getDashboard(false);

      expect(employeeExternalReads).toBe(3);
      expect(retried.refreshState).toBe('fresh');
      const employeeCalls = (
        fetchBitableRecords as jest.Mock
      ).mock.calls.filter(([, options]) =>
        String(options.tableId).includes('tblOu75UtJTDNHIM'),
      );
      expect(employeeCalls.at(-1)?.[1]).toEqual(
        expect.objectContaining({ forceRefresh: true }),
      );
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('returns an explicit stale snapshot when the active refresh fails', async () => {
    const service = new PurchaseInventoryService({ axiosRef: {} } as never);
    const first = await service.getDashboard(false);
    (fetchBitableRecords as jest.Mock).mockRejectedValueOnce(
      new Error('temporary active read failure'),
    );

    const refreshed = await service.getDashboard('active');

    expect(refreshed).not.toBe(first);
    expect(refreshed.refreshState).toBe('stale');
    expect(refreshed.refreshError).toContain('进行中数据刷新失败');
    expect(fetchBitableRecords).toHaveBeenCalledTimes(7);
  });

  it('retries a changed execution read once for all concurrent active refreshes', async () => {
    const read = jest.mocked(fetchBitableRecords);
    const service = new PurchaseInventoryService({ axiosRef: {} } as never);
    await service.getDashboard(false);
    read.mockClear();
    read.mockRejectedValueOnce(new Error('数据在读取期间已变更，请重新读取'));
    read.mockResolvedValueOnce([
      executionRecord('active-new', '未开始（待审批）'),
    ]);

    const dashboards = await Promise.all([
      service.getDashboard('active'),
      service.getDashboard('active'),
    ]);

    expect(dashboards[0]).toBe(dashboards[1]);
    expect(dashboards[0]).toMatchObject({
      refreshState: 'fresh',
      requests: [{ recordId: 'active-new' }],
    });
    expect(read.mock.calls.map(([, options]) => options.tableId)).toEqual([
      process.env.FEISHU_PURCHASE_EXECUTION_TABLE_ID,
      process.env.FEISHU_PURCHASE_EXECUTION_TABLE_ID,
    ]);
  });

  it('shares a stale fallback after two conflicts and recovers on the next active refresh', async () => {
    const read = jest.mocked(fetchBitableRecords);
    const service = new PurchaseInventoryService({ axiosRef: {} } as never);
    read.mockResolvedValueOnce([
      executionRecord('active-old', '未开始（待审批）'),
    ]);
    const old = await service.getDashboard(false);
    read.mockClear();
    read.mockRejectedValueOnce(new Error('数据在读取期间已变更，请重新读取'));
    read.mockRejectedValueOnce(new Error('数据在读取期间已变更，请重新读取'));

    const results = await Promise.all([
      service.getDashboard('active'),
      service.getDashboard('active'),
    ]);

    expect(results[0]).toBe(results[1]);
    expect(results[0]).toMatchObject({
      refreshState: 'stale',
      refreshPending: true,
      requests: old.requests,
    });
    expect(results[0].refreshError).toBeUndefined();
    expect(read).toHaveBeenCalledTimes(2);
    expect(await service.getDashboard(false)).toBe(old);
    expect(await service.getDashboard('active')).toMatchObject({
      refreshState: 'fresh',
    });
  });

  it('does not return an invalidated active dashboard as fresh', async () => {
    const read = jest.mocked(fetchBitableRecords);
    const service = new PurchaseInventoryService({ axiosRef: {} } as never);
    const original = await service.getDashboard(false);
    let finish!: (records: Awaited<ReturnType<typeof fetchBitableRecords>>) => void;
    read.mockImplementationOnce(() => new Promise((resolve) => {
      finish = resolve;
    }));

    const active = service.getDashboard('active');
    service.invalidateCache();
    finish([executionRecord('obsolete-active', '未开始（待审批）')]);

    expect(await active).toMatchObject({
      refreshState: 'stale',
      refreshPending: true,
      requests: original.requests,
    });
  });

  it.each([false, true])(
    'waits for an older in-flight read (force=%s) before starting a new force refresh',
    async (olderReadIsForceRefresh) => {
      let releaseFirstWave!: (value: []) => void;
      const firstWave = new Promise<[]>((resolve) => {
        releaseFirstWave = resolve;
      });
      for (let index = 0; index < 6; index += 1) {
        (fetchBitableRecords as jest.Mock).mockImplementationOnce(
          () => firstWave,
        );
      }
      const service = new PurchaseInventoryService({ axiosRef: {} } as never);

      const olderRead = service.getDashboard(olderReadIsForceRefresh);
      await Promise.resolve();
      await Promise.resolve();
      const forcedRead = service.getDashboard(true);
      expect(fetchBitableRecords).toHaveBeenCalledTimes(6);

      releaseFirstWave([]);
      const olderDashboard = await olderRead;
      const forcedDashboard = await forcedRead;

      if (olderReadIsForceRefresh) {
        expect(forcedDashboard).toBe(olderDashboard);
        expect(fetchBitableRecords).toHaveBeenCalledTimes(6);
      } else {
        expect(forcedDashboard).not.toBe(olderDashboard);
        expect(fetchBitableRecords).toHaveBeenCalledTimes(12);
        expect(fetchBitableRecords).toHaveBeenLastCalledWith(
          expect.anything(),
          expect.objectContaining({ forceRefresh: true }),
        );
      }
    },
  );

  it('waits for an active refresh that crosses the full-cache expiry before rebuilding', async () => {
    let now = 1_800_000_000_000;
    const nowSpy = jest.spyOn(Date, 'now').mockImplementation(() => now);
    const service = new PurchaseInventoryService({ axiosRef: {} } as never);
    await service.getDashboard(false);

    let releaseActive!: (value: []) => void;
    const activeRead = new Promise<[]>((resolve) => {
      releaseActive = resolve;
    });
    (fetchBitableRecords as jest.Mock).mockImplementation(
      async (_httpService, options: { filter?: unknown }) =>
        options.filter ? activeRead : [],
    );
    now += 4 * 60 * 60 * 1000 - 1;
    const activeRefresh = service.getDashboard('active');
    await Promise.resolve();
    await Promise.resolve();
    now += 2;
    const expiredFullRefresh = service.getDashboard(false);

    expect(fetchBitableRecords).toHaveBeenCalledTimes(7);
    releaseActive([]);
    await activeRefresh;
    await expiredFullRefresh;
    expect(fetchBitableRecords).toHaveBeenCalledTimes(13);
    nowSpy.mockRestore();
  });
});

function executionRecord(recordId: string, workflowStatus: string) {
  return {
    record_id: recordId,
    created_time: 1_723_350_000_000,
    fields: {
      采购编码: `CG-${recordId}`,
      需求人: '张申请',
      申请楼栋: ['A楼'],
      专业: '电气',
      一级分类: '设备',
      二级分类: '备件',
      物品名称: recordId,
      采购申请数量: 1,
      计数单位: '件',
      采购流程: workflowStatus,
      采购完成: workflowStatus === '采购完成（已入库）',
    },
  };
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 2_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolveDelay) => setImmediate(resolveDelay));
  }
  throw new Error('timed out waiting for condition');
}
