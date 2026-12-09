import { EquipmentHistoryService } from '../../server/modules/equipment-lifecycle/equipment-history.service';
import { mapLedgerRecords } from '../../server/modules/equipment-lifecycle/equipment-ledger.model';
import type { AccessPrincipal } from '../../shared/access-control.interface';
import type { BitableRecordItem } from '../../server/common/feishu/bitable-direct-read';
const asset = mapLedgerRecords([
  {
    record_id: 'recAssetA',
    fields: { 机楼: 'A楼', 设备编号: 'A-311-UPS-01', 设备名称: 'UPS', 数量: 1 },
  },
])[0];
const records = [
  {
    record_id: 'r',
    fields: {
      '所属数据中心/楼栋-使用': 'A楼',
      设备编号: 'A-311-UPS-01',
      设备名称: 'UPS',
      台账关联状态: '已关联',
      关联台账记录ID: 'recAssetA',
      流程: '未开始',
    },
  },
];
const make = () => {
  const ledger = {
    getItems: jest.fn().mockResolvedValue({ items: [asset] }),
    getDashboardState: jest
      .fn()
      .mockResolvedValue({ refreshing: false, dashboard: { stale: false } }),
    getHistoryAssets: jest
      .fn()
      .mockResolvedValue({ assets: [asset], snapshotId: 'l1', stale: false }),
  };
  const repairs = {
    getState: jest
      .fn()
      .mockResolvedValue({
        snapshot: { version: 'r1', fetchedAt: Date.now(), records },
        refreshing: false,
        stale: false,
        error: '',
      }),
  };
  const inspections = { listInspections: jest.fn().mockResolvedValue([]) };
  return {
    ledger,
    repairs,
    inspections,
    service: new EquipmentHistoryService(ledger as never, repairs as never, inspections as never),
  };
};
describe('device history scope and freshness', () => {
  const admin = { role: 'admin' } as AccessPrincipal;
  const head = { role: 'building_admin', purchaseBuilding: 'A楼' } as AccessPrincipal;
  const notice = (id: string, days: number, buildings = ['A楼']) => ({ record_id: id, fields: {
    '名称（标题）': id, 检修状态: '结束', 楼栋: buildings,
    实际开始时间: Date.UTC(2026, 10, days, 10), 实际结束时间: Date.UTC(2026, 10, days + 1, 1),
  } });
  function linkedRepairs(repairs: ReturnType<typeof make>['repairs']) {
    repairs.getState.mockResolvedValue({ snapshot: { version: 'r2', fetchedAt: Date.now(), records: [
      { ...records[0], fields: { ...records[0].fields, 流程: '维修中', 设备检修关联: [{ id: 'recFirst' }, { id: 'recSecond' }] } },
      { ...records[0], record_id: 'r2', fields: { ...records[0].fields, 流程: '未开始' } },
    ] }, refreshing: false, stale: false, error: '' });
  }
  it('shows both actual notice periods for a device and distinguishes a separate repair still pending', async () => {
    const { service, repairs, inspections } = make();
    linkedRepairs(repairs);
    inspections.listInspections.mockResolvedValue([notice('recFirst', 28), notice('recSecond', 29)]);
    const detail = await service.getState('recAssetA', 'A楼', true, admin);
    expect(inspections.listInspections).toHaveBeenCalledWith(true);
    expect(detail.items).toHaveLength(2);
    expect(detail.items.find(row => row.id === 'r')).toMatchObject({ status: '维修完成', inspections: [
      { id: 'recSecond', startedAt: '2026-11-29T10:00:00.000Z', endedAt: '2026-11-30T01:00:00.000Z' },
      { id: 'recFirst', startedAt: '2026-11-28T10:00:00.000Z', endedAt: '2026-11-29T01:00:00.000Z' },
    ] });
    expect((await service.getDevices('A楼', false, admin)).devices[0]).toMatchObject({ count: 2, completed: 1, pending: 1 });
  });

  it('does not borrow another building notice or infer completion from a partial or failed read', async () => {
    const { service, repairs, inspections } = make();
    linkedRepairs(repairs);
    inspections.listInspections.mockResolvedValue([notice('recFirst', 28), notice('recSecond', 29, ['A楼', 'B楼'])]);
    const visible = (await service.getState('recAssetA', 'A楼', false, head)).items.find(row => row.id === 'r');
    expect(visible).toMatchObject({ status: '维修中', inspections: [{ id: 'recFirst' }] });
    inspections.listInspections.mockRejectedValue(new Error('fixture unavailable'));
    const failed = await service.getState('recAssetA', 'A楼', false, admin);
    expect(failed).toMatchObject({ status: 'ready', stale: true, error: '检修通告暂未核对，已保留维修单原状态' });
    expect(failed.items.find(row => row.id === 'r')).toMatchObject({ status: '维修中' });
  });
  it('lists only confirmed devices in the trusted floor and separates completed repairs', async () => {
    const { ledger, service } = make();
    ledger.getHistoryAssets.mockResolvedValue({ assets: [asset, { ...asset, id: 'recAssetB', building: 'B楼' }], snapshotId: 'l1', stale: false });
    const response = await (service as unknown as { getDevices: (building: string) => Promise<any> }).getDevices('A楼');
    expect(response.status).toBe('ready');
    expect(response.devices).toHaveLength(1);
    expect(response.devices[0]).toMatchObject({ asset: { id: 'recAssetA', building: 'A楼' }, count: 1, completed: 0, pending: 1 });
  });

  it('updates both linked histories and their equipment counts but counts the shared order only once', async () => {
    const { ledger, repairs, inspections, service } = make();
    const second = { ...asset, id: 'recAssetSecond' };
    ledger.getHistoryAssets.mockResolvedValue({ assets: [asset, second], snapshotId: 'l2', stale: false });
    const shared = { ...records[0], fields: { ...records[0].fields,
      关联台账记录ID: `${second.id},${asset.id}`, '故障发生现象描述-L': '两台设备同时检查',
    } };
    const seed = (version: string, record: BitableRecordItem) => repairs.getState.mockResolvedValue({
      snapshot: { version, fetchedAt: Date.now(), records: [record] }, refreshing: false, stale: false, error: '',
    });
    seed('r2', shared);
    const pending = await service.getDevices('A楼', false, admin);
    expect(pending.devices.map(row => [row.asset.id, row.count, row.pending])).toEqual([[asset.id,1,1],[second.id,1,1]]);
    expect(pending.repairCounts).toEqual({ all: { completed: 0, pending: 1 }, byBuilding: { A楼: { completed: 0, pending: 1 } } });
    seed('r3', { ...shared, fields: { ...shared.fields, 设备检修关联: ['recSharedNotice'] } });
    inspections.listInspections.mockResolvedValue([notice('recSharedNotice', 29)]);
    const [firstHistory, secondHistory] = await Promise.all([asset, second].map(item => service.getState(item.id, 'A楼', false, admin)));
    expect(firstHistory.items).toEqual(secondHistory.items);
    expect(firstHistory.items).toMatchObject([{ status: '维修完成', fault: '两台设备同时检查', inspections: [{ id: 'recSharedNotice' }] }]);
    expect(firstHistory.items[0]).not.toHaveProperty('assetIds');
    expect((await service.getDevices(null, false, admin)).repairCounts).toMatchObject({ all: { completed: 1, pending: 0 } });
  });

  it('does not enumerate repairs while the ledger identity is untrusted', async () => {
    const { ledger, repairs, service } = make();
    ledger.getDashboardState.mockResolvedValue({ refreshing: true, dashboard: { stale: true } });
    const response = await (service as unknown as { getDevices: (building: string) => Promise<any> }).getDevices('A楼');
    expect(response.status).toBe('loading');
    expect(response.devices).toEqual([]);
    expect(repairs.getState).not.toHaveBeenCalled();
  });

  it('refreshes both sources from the summary and recomputes the device count', async () => {
    const { ledger, repairs, service } = make();
    const next = { ...asset, id: 'recNewAsset' };
    const added = {
      record_id: 'new-repair',
      fields: { 台账关联状态: '已关联', 关联台账记录ID: next.id, 流程: '维修完成' },
    };
    expect((await service.getDevices('A楼')).devices).toHaveLength(1);
    ledger.getDashboardState.mockResolvedValueOnce({ refreshing: true, dashboard: { stale: false } });
    repairs.getState.mockResolvedValue({
      snapshot: { version: 'r2', fetchedAt: Date.now(), records: [...records, added] },
      refreshing: false, stale: false, error: '',
    });
    expect((await service.getDevices('A楼', true)).refreshing).toBe(true);
    expect(ledger.getDashboardState).toHaveBeenLastCalledWith(true, undefined);
    expect(repairs.getState).toHaveBeenLastCalledWith(true);
    ledger.getHistoryAssets.mockResolvedValue({ assets: [asset, next], snapshotId: 'l2', stale: false });
    expect((await service.getDevices('A楼')).devices).toEqual(expect.arrayContaining([
      expect.objectContaining({ asset: next, completed: 1, pending: 0 }),
    ]));
  });
  it('rejects a building move between authorization and reading the identity snapshot', async () => {
    const { ledger, repairs, service } = make();
    ledger.getHistoryAssets.mockResolvedValue({
      assets: [{ ...asset, building: 'B楼' }],
      snapshotId: 'l2',
      stale: false,
    });
    await expect(service.getState('recAssetA', 'A楼')).rejects.toThrow('无查看权限');
    expect(repairs.getState).not.toHaveBeenCalled();
  });
  it('does not read repairs when the device is outside the first scoped lookup', async () => {
    const { ledger, repairs, service } = make();
    ledger.getItems.mockResolvedValue({ items: [] });
    await expect(service.getState('recAssetA', 'B楼')).rejects.toThrow('无查看权限');
    expect(repairs.getState).not.toHaveBeenCalled();
  });
  it('stops mounting history when a persisted device identity is stale', async () => {
    const { ledger, repairs, service } = make();
    ledger.getHistoryAssets.mockResolvedValue({
      assets: [asset],
      snapshotId: 'l1',
      stale: true,
    });
    expect((await service.getState('recAssetA', 'A楼')).status).toBe('error');
    expect(repairs.getState).not.toHaveBeenCalled();
  });
  it('revalidates source and ledger changes instead of reusing an obsolete association', async () => {
    const { ledger, service } = make();
    expect((await service.getState('recAssetA', null)).items).toHaveLength(1);
    ledger.getHistoryAssets.mockResolvedValue({
      assets: [{ ...asset, quantity: 2 }],
      snapshotId: 'l2',
      stale: false,
    });
    expect((await service.getState('recAssetA', null)).items).toHaveLength(0);
  });
  it('keeps records with unknown fault time separate from a fabricated event date', async () => {
    const { service } = make();
    const response = await service.getState('recAssetA', null);
    expect(response.items[0].status).toBe('未开始');
    expect(response.items[0].faultAt).toBeNull();
  });
});
