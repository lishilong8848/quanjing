import type { AccessPrincipal } from '../../shared/access-control.interface';
import { PERMISSION_ROUTE_CLASSIFICATIONS } from '../../shared/permission-route-classification';
import type { BitableRecordItem } from '../../server/common/feishu/bitable-direct-read';
import { EquipmentRepairAssetBindingService } from '../../server/modules/equipment-lifecycle/equipment-repair-asset-binding.service';
import { matchEquipmentRepair, type HistoryLedgerAsset } from '../../server/modules/equipment-lifecycle/equipment-history.model';
import { mapLedgerRecords } from '../../server/modules/equipment-lifecycle/equipment-ledger.model';

const [asset] = mapLedgerRecords([{
  record_id: 'recFixtureUPS', fields: { 机楼: 'A楼', 设备编号: 'A-311-UPS-01', 设备名称: 'UPS', 数量: 1 },
}]);
const secondAsset = {
  ...asset, id: 'recFixtureOtherDevice', sourceCode: 'A-311-UPS-02', serial: 'UPS-SN-002', location: '二层配电房',
};
const buildingAdmin = { role: 'building_admin', purchaseBuilding: 'A楼' } as AccessPrincipal;
const engineer = { role: 'professional_engineer', purchaseBuilding: 'A楼', specialties: ['电气'] } as AccessPrincipal;
const admin = { role: 'admin' } as AccessPrincipal;
const fields = (overrides: Record<string, unknown> = {}) => ({
  维修单号: '维修-012', '流程-L': '维修中', '所属数据中心/楼栋-使用-L': '南通A机楼', '设备名称-L': 'UPS', '设备编号-L': asset.sourceCode,
  '故障发生现象描述-L': '风扇异响', '故障发生时间-L': Date.parse('2026-11-28T18:00+08:00'), 台账关联状态: '待确认', ...overrides,
});
const repair = (overrides: Record<string, unknown> = {}, id = 'recFixtureRepair'): BitableRecordItem => ({ record_id: id, fields: fields(overrides) });
const query = { assetId: asset.id };
const input = { ...query, repairId: 'recFixtureRepair' };
const bulkIds = [secondAsset.id, asset.id].sort();
const bulk = { repairId: input.repairId, assetIds: bulkIds };

function make(records = [repair()]) {
  const seeded = new Map(records.map(row => [row.record_id, row]));
  const ledger = { getHistoryAssets: jest.fn(async (): Promise<{ assets: HistoryLedgerAsset[]; stale: boolean }> =>
    ({ assets: [{ ...asset, specialty: '电气' }, secondAsset], stale: false })) };
  const source = {
    getState: jest.fn(async () => ({ snapshot: { records: [...seeded.values()] }, stale: false })),
    applyConfirmedRepair: jest.fn(),
  };
  const gateway = {
    readRepair: jest.fn(async (id: string) => seeded.get(id)!),
    updateRepair: jest.fn(async (id: string, changed: Record<string, unknown>) => {
      const current = seeded.get(id)!;
      seeded.set(id, { ...current, fields: { ...current.fields, ...changed } });
    }),
  };
  const service = new EquipmentRepairAssetBindingService(ledger as never, gateway as never, source as never);
  return { service, ledger, source, gateway, seeded };
}

describe('manual association of previously unbound repairs', () => {
  it('lists same-building unbound repairs only, across normalized aliases and search', async () => {
    const { service, gateway } = make([
      repair(),
      repair({ '设备编号-L': '', 台账关联状态: null, '所属数据中心/楼栋-使用': 'B楼', '所属数据中心/楼栋-使用-L': [{ text: 'Ａ楼' }] }, 'recMissingCode'),
      repair({ 台账关联状态: '已关联', 关联台账记录ID: asset.id }, 'recAlreadyBound'),
      repair({ 关联台账记录ID: { id: 'recUnknownShape' } }, 'recConflictingMetadata'),
      repair({ '所属数据中心/楼栋-使用-L': 'B楼' }, 'recOtherBuilding'),
      repair({ '所属数据中心/楼栋-使用-L': 'B楼' }, 'recConflictingBuilding'),
      repair({ '所属数据中心/楼栋-使用-L': '' }, 'recNoBuilding'),
    ]);
    const result = await service.list(buildingAdmin, { ...query, page: '5', search: 'UPS' });
    expect(result).toMatchObject({ page: 1, total: 2, totalPages: 1, items: [
      { id: input.repairId, building: 'A楼', faultAt: '2026-11-28T10:00:00.000Z', fault: '风扇异响' },
      { id: 'recMissingCode', building: 'A楼' },
    ] });
    expect(gateway.readRepair).not.toHaveBeenCalled();
    expect(gateway.updateRepair).not.toHaveBeenCalled();
  });

  it('uses bounded pagination, and never returns stale or ill-formed searches', async () => {
    const { service, source } = make(Array.from({ length: 21 }, (_, index) => repair({}, `recBatch${index}`)));
    await expect(service.list(buildingAdmin, { ...query, page: 2 })).resolves.toMatchObject({ page: 2, total: 21, totalPages: 2, items: [expect.any(Object)] });
    await expect(service.list(buildingAdmin, { ...query, page: '1e2' })).rejects.toMatchObject({ status: 400 });
    await expect(service.list(buildingAdmin, { ...query, search: 'x'.repeat(161) })).rejects.toMatchObject({ status: 400 });
    source.getState.mockResolvedValueOnce({ snapshot: { records: [repair()] }, stale: true });
    await expect(service.list(buildingAdmin, query)).rejects.toMatchObject({ status: 503 });
  });

  it('uses only an actually blank binding ID, irrespective of the association status', async () => {
    const { service, gateway } = make([
      repair({ 台账关联状态: '已关联', 关联台账记录ID: ' \t ' }, 'recBlankText'),
      repair({ 台账关联状态: '已关联', 关联台账记录ID: [{ type: 'text', text: '  ' }, { text: '' }] }, 'recBlankRichText'),
      repair({ 台账关联状态: '已关联', 关联台账记录ID: [] }, 'recBlankArray'),
      repair({ 台账关联状态: '待确认', 关联台账记录ID: 'recAlreadyEntered' }, 'recExistingID'),
      repair({ 关联台账记录ID: [{ type: 'text', text: 'recAlreadyEntered' }] }, 'recExistingRichID'),
      repair({ 关联台账记录ID: [{ type: 'url', text: '', link: 'https://invalid.example' }] }, 'recMalformedID'),
      repair({ 关联台账记录ID: { text: '', id: 'recAlreadyEntered' } }, 'recMalformedRichID'),
      repair({ 关联台账记录ID: [null] }, 'recMalformedArray'),
    ]);
    const result = await service.list(buildingAdmin, {});
    expect(result.items.map(row => row.id).sort()).toEqual(['recBlankArray', 'recBlankRichText', 'recBlankText']);
    await expect(service.bind(buildingAdmin, { ...input, repairId: 'recBlankRichText' })).resolves.toMatchObject({ alreadyLinked: false });
    expect(gateway.updateRepair).toHaveBeenCalledWith('recBlankRichText', {
      台账关联状态: '已关联', 关联台账记录ID: asset.id, 台账关联说明: '设备台账前端人工确认',
    });
    await expect(service.bind(buildingAdmin, { ...input, repairId: 'recExistingID' })).rejects.toMatchObject({ status: 409 });
    await expect(service.bind(buildingAdmin, { ...input, repairId: 'recMalformedID' })).rejects.toMatchObject({ status: 409 });
    expect(gateway.updateRepair).toHaveBeenCalledTimes(1);
  });

  it('lists by building and searches permitted single-device candidates with exact codes suggested first', async () => {
    const { service, gateway, ledger } = make([
      repair(), repair({ '所属数据中心/楼栋-使用-L': 'B楼' }, 'recBuildingB'),
      repair({ 关联台账记录ID: asset.id }, 'recAlreadyBound'),
    ]);
    const fixture = await ledger.getHistoryAssets();
    ledger.getHistoryAssets.mockResolvedValue({ stale: false, assets: [
      ...fixture.assets,
      { ...asset, id: 'recOtherFloor', building: 'B楼' },
      { ...asset, id: 'recGroup', kind: 'collection', quantity: 2 },
      { ...asset, id: 'recAliasConflict', buildingAlias: 'B楼' },
      { ...asset, id: 'recDuplicateID' }, { ...asset, id: 'recDuplicateID' },
    ] });
    await expect(service.list(buildingAdmin, {})).resolves.toMatchObject({ total: 1, items: [{ id: input.repairId }] });
    // A duplicate device code is not suggested even when every candidate is in scope.
    await expect(service.candidates(buildingAdmin, { repairId: input.repairId })).resolves.toMatchObject({
      total: 2, items: [{ suggested: false }, { suggested: false }],
    });
    const { service: withoutDuplicates } = make();
    await expect(withoutDuplicates.candidates(buildingAdmin, { repairId: input.repairId })).resolves.toMatchObject({
      total: 2, items: [{ id: asset.id, code: asset.sourceCode, suggested: true }, { id: secondAsset.id, suggested: false }],
    });
    for (const search of ['02', secondAsset.serial, secondAsset.location]) {
      await expect(service.candidates(buildingAdmin, { repairId: input.repairId, search })).resolves.toMatchObject({
        total: 1, items: [{ id: secondAsset.id, serial: secondAsset.serial, location: secondAsset.location }],
      });
    }
    await expect(service.candidates(undefined, { repairId: input.repairId })).rejects.toMatchObject({ status: 403 });
    await expect(service.candidates(buildingAdmin, { repairId: 'recBuildingB' })).rejects.toMatchObject({ status: 404 });
    await expect(service.candidates(buildingAdmin, { repairId: 'recAlreadyBound' })).rejects.toMatchObject({ status: 404 });
    expect(gateway.readRepair).not.toHaveBeenCalled();
    expect(gateway.updateRepair).not.toHaveBeenCalled();
  });

  it('shows missing or conflicting floors only to a full administrator and restricts binding accordingly', async () => {
    const { service, gateway, ledger } = make([
      repair({ '所属数据中心/楼栋-使用-L': '' }, 'recMissingFloor'),
      repair({ '所属数据中心/楼栋-使用-L': 'A楼 / B楼' }, 'recFloorConflict'),
      repair({ '所属数据中心/楼栋-使用-L': '110站' }, 'recOutOfCampus'),
      repair({ '所属数据中心/楼栋-使用-L': { unknown: 'B楼' } }, 'recMalformedFloor'),
      repair({ '所属数据中心/楼栋-使用-L': ['A楼', { unknown: 'B楼' }] }, 'recMixedFloor'),
    ]);
    const fixture = await ledger.getHistoryAssets();
    ledger.getHistoryAssets.mockResolvedValue({ stale: false, assets: [
      ...fixture.assets, { ...asset, id: 'recFloorB', building: 'B楼' }, { ...asset, id: 'recFloorC', building: 'C楼' },
    ] });
    await expect(service.list(buildingAdmin, {})).resolves.toMatchObject({ total: 0 });
    await expect(service.list(admin, {})).resolves.toMatchObject({
      total: 5, items: expect.arrayContaining([
        expect.objectContaining({ id: 'recMissingFloor', building: '楼栋未填写' }),
        expect.objectContaining({ id: 'recFloorConflict', building: '楼栋冲突 · A楼 / B楼' }),
      ]),
    });
    await expect(service.candidates(admin, { repairId: 'recMissingFloor' })).resolves.toMatchObject({ total: 4 });
    await expect(service.candidates(admin, { repairId: 'recFloorConflict' })).resolves.toMatchObject({ total: 3 });
    for (const repairId of ['recOutOfCampus', 'recMalformedFloor', 'recMixedFloor']) {
      await expect(service.candidates(admin, { repairId })).resolves.toMatchObject({ total: 0 });
      await expect(service.bind(admin, { ...input, repairId })).rejects.toMatchObject({ status: 404 });
    }
    await expect(service.candidates(engineer, { repairId: 'recMissingFloor' })).rejects.toMatchObject({ status: 404 });
    await expect(service.bind(buildingAdmin, { ...input, repairId: 'recMissingFloor' })).rejects.toMatchObject({ status: 404 });
    await expect(service.bind(admin, { assetId: 'recFloorC', repairId: 'recFloorConflict' })).rejects.toMatchObject({ status: 404 });
    expect(gateway.updateRepair).not.toHaveBeenCalled();
    await expect(service.bind(admin, { assetId: 'recFloorB', repairId: 'recFloorConflict' })).resolves.toMatchObject({ alreadyLinked: false });
    await expect(service.bind(admin, { ...input, repairId: 'recMissingFloor' })).resolves.toMatchObject({ alreadyLinked: false });
    expect(gateway.updateRepair).toHaveBeenCalledTimes(2);
  });

  it('protects both authorization surfaces and keeps records from other buildings unreadable and uneditable', async () => {
    const { service, source, gateway } = make([repair({ '所属数据中心/楼栋-使用-L': 'B楼' })]);
    await expect(service.list({ ...buildingAdmin, purchaseBuilding: 'B楼' }, query)).rejects.toMatchObject({ status: 403 });
    expect(source.getState).not.toHaveBeenCalled();
    await expect(service.bind(undefined, input)).rejects.toMatchObject({ status: 403 });
    expect(gateway.readRepair).not.toHaveBeenCalled();
    await expect(service.bind(buildingAdmin, input)).rejects.toMatchObject({ status: 404 });
    expect(gateway.updateRepair).not.toHaveBeenCalled();
  });

  it('requires a matching single-device identity before showing a source with unknown specialty to an engineer', async () => {
    const { service, ledger, gateway } = make([
      repair(), repair({ '设备名称-L': '水冷冷水机组' }, 'recDifferentSpecialty'), repair({ '设备编号-L': '' }, 'recNoCode'),
    ]);
    await expect(service.list(engineer, query)).resolves.toMatchObject({ total: 1, items: [{ id: input.repairId }] });
    await expect(service.list(engineer, {})).resolves.toMatchObject({ total: 1, items: [{ id: input.repairId }] });
    await expect(service.candidates(engineer, { repairId: input.repairId })).resolves.toMatchObject({ total: 1, items: [{ id: asset.id }] });
    await expect(service.candidates(engineer, { repairId: 'recDifferentSpecialty' })).rejects.toMatchObject({ status: 404 });
    await expect(service.bind(engineer, { ...input, repairId: 'recNoCode' })).rejects.toMatchObject({ status: 404 });
    expect(gateway.updateRepair).not.toHaveBeenCalled();
    const original = await ledger.getHistoryAssets();
    ledger.getHistoryAssets.mockResolvedValueOnce({ ...original, assets: [...original.assets, { ...asset, id: 'recDuplicateCode' }] });
    await expect(service.list(engineer, query)).resolves.toMatchObject({ total: 0, items: [] });
  });

  it('adds multiple repair records to one device without changing the repair business fields', async () => {
    const otherId = 'recSecondRepair';
    const { service, gateway, source, seeded } = make([repair({ '设备检修关联-L': 'recNotice' }), repair({}, otherId)]);
    const first = await service.bind(buildingAdmin, input);
    const second = await service.bind(buildingAdmin, { ...input, repairId: otherId });
    expect(first).toMatchObject({ alreadyLinked: false, repair: { id: input.repairId, inspectionIds: ['recNotice'] } });
    expect(second).toMatchObject({ alreadyLinked: false, repair: { id: otherId } });
    expect(gateway.updateRepair).toHaveBeenNthCalledWith(1, input.repairId, {
      台账关联状态: '已关联', 关联台账记录ID: asset.id, 台账关联说明: '设备台账前端人工确认',
    });
    expect(seeded.get(input.repairId)?.fields).toMatchObject({ '设备检修关联-L': 'recNotice', '流程-L': '维修中' });
    expect(seeded.get(otherId)?.fields?.['关联台账记录ID']).toBe(asset.id);
    expect([...matchEquipmentRepair([asset], [...seeded.values()]).values()].map(row => row.assetId)).toEqual([asset.id, asset.id]);
    expect(source.applyConfirmedRepair).toHaveBeenCalledTimes(2);
    await expect(service.list(buildingAdmin, query)).resolves.toMatchObject({ total: 0 });
  });

  it('binds both devices on the original repair row and treats reordered retries as the same binding', async () => {
    const { service, gateway, source, seeded } = make([repair({ '设备检修关联-L': 'recNotice' })]);
    const results = await Promise.all([
      service.bind(buildingAdmin, { ...bulk, assetIds: [...bulkIds].reverse() }),
      service.bind(buildingAdmin, bulk),
    ]);
    expect(results).toEqual([
      expect.objectContaining({ alreadyLinked: false, assetIds: bulkIds, repair: expect.objectContaining({ id: bulk.repairId }) }),
      expect.objectContaining({ alreadyLinked: true, assetIds: bulkIds }),
    ]);
    expect(gateway.updateRepair).toHaveBeenCalledTimes(1);
    expect(gateway.updateRepair).toHaveBeenCalledWith(bulk.repairId, {
      台账关联状态: '已关联', 关联台账记录ID: bulkIds.join(','), 台账关联说明: '设备台账前端人工确认',
    });
    expect(seeded.get(bulk.repairId)?.fields).toMatchObject({ '设备检修关联-L': 'recNotice', '流程-L': '维修中' });
    expect(source.applyConfirmedRepair).toHaveBeenCalledTimes(2);
    await expect(service.list(buildingAdmin, {})).resolves.toMatchObject({ total: 0 });
    await expect(service.bind(buildingAdmin, input)).rejects.toMatchObject({ status: 409 });
    expect(gateway.updateRepair).toHaveBeenCalledTimes(1);
  });

  it('keeps the single ID encoding when a multi-select client picks only one device', async () => {
    const { service, gateway } = make();
    await expect(service.bind(buildingAdmin, { ...bulk, assetIds: [asset.id] }))
      .resolves.toMatchObject({ alreadyLinked: false, assetIds: [asset.id] });
    expect(gateway.updateRepair).toHaveBeenCalledWith(bulk.repairId, expect.objectContaining({ 关联台账记录ID: asset.id }));
    const compatibility = await service.bind(buildingAdmin, input);
    expect(compatibility.alreadyLinked).toBe(true);
    expect(compatibility).not.toHaveProperty('assetIds');
    expect(gateway.updateRepair).toHaveBeenCalledTimes(1);
  });

  it('rejects invalid lists and does not save any part of an unauthorized or cross-building list', async () => {
    const { service, gateway, ledger } = make([repair(), repair({ '所属数据中心/楼栋-使用-L': '' }, 'recUnspecifiedFloor')]);
    for (const invalid of [
      { ...bulk, assetIds: [] },
      { ...bulk, assetIds: [asset.id, asset.id] },
      { ...bulk, assetIds: [asset.id, 'not-a-record-id'] },
      { ...bulk, assetIds: asset.id },
      { ...bulk, assetIds: Array.from({ length: 51 }, (_, i) => `recOverLimit${i}`) },
      { ...bulk, assetId: asset.id },
    ]) {
      await expect(service.bind(buildingAdmin, invalid)).rejects.toMatchObject({ status: 400 });
    }
    await expect(service.bind(engineer, bulk)).rejects.toMatchObject({ status: 403 });
    const prior = await ledger.getHistoryAssets();
    const otherFloorId = 'recFixtureFloorB';
    ledger.getHistoryAssets.mockResolvedValueOnce({ ...prior, assets: [...prior.assets, { ...asset, id: otherFloorId, building: 'B楼' }] });
    await expect(service.bind(admin, { repairId: 'recUnspecifiedFloor', assetIds: [asset.id, otherFloorId] })).rejects.toBeDefined();
    expect(gateway.updateRepair).not.toHaveBeenCalled();
  });

  it('does not publish partial readback or permit a different set while the first write is uncertain', async () => {
    const { service, gateway, source, seeded } = make();
    const pending = seeded.get(bulk.repairId)!;
    const wrongReadback = repair({ 台账关联状态: '已关联', 关联台账记录ID: asset.id, 台账关联说明: '设备台账前端人工确认' });
    gateway.readRepair.mockResolvedValueOnce(pending).mockResolvedValueOnce(wrongReadback).mockResolvedValueOnce(wrongReadback);
    await expect(service.bind(buildingAdmin, bulk)).rejects.toMatchObject({ status: 503 });
    expect(source.applyConfirmedRepair).not.toHaveBeenCalled();
    gateway.readRepair.mockResolvedValueOnce(pending);
    await expect(service.bind(buildingAdmin, { ...bulk, assetIds: [secondAsset.id] })).rejects.toMatchObject({ status: 409 });
    await expect(service.bind(buildingAdmin, { ...bulk, assetIds: [...bulkIds].reverse() }))
      .resolves.toMatchObject({ alreadyLinked: true, assetIds: bulkIds });
    expect(gateway.updateRepair).toHaveBeenCalledTimes(1);
    expect(source.applyConfirmedRepair).toHaveBeenCalledTimes(1);
  });

  it('serializes competing device choices, verifies lost replies and avoids rewriting a confirmed bind', async () => {
    const { service, gateway, source } = make();
    const save = gateway.updateRepair.getMockImplementation()!;
    gateway.updateRepair.mockImplementationOnce(async (...args) => {
      await save(...args);
      throw new Error('reply dropped');
    });
    const [first, competing] = await Promise.allSettled([
      service.bind(buildingAdmin, input), service.bind(buildingAdmin, { ...input, assetId: secondAsset.id }),
    ]);
    expect(first).toMatchObject({ status: 'fulfilled', value: { alreadyLinked: false } });
    expect(competing).toMatchObject({ status: 'rejected', reason: { status: 409 } });
    await expect(service.bind(buildingAdmin, input)).resolves.toMatchObject({ alreadyLinked: true });
    expect(gateway.updateRepair).toHaveBeenCalledTimes(1);
    expect(source.applyConfirmedRepair).toHaveBeenCalledTimes(2);
  });

  it('does not publish uncertain writes to history and permits retry of the same pending repair', async () => {
    const { service, gateway, source } = make();
    gateway.updateRepair.mockRejectedValueOnce(new Error('write lost'));
    await expect(service.bind(buildingAdmin, input)).rejects.toMatchObject({ status: 503 });
    expect(source.applyConfirmedRepair).not.toHaveBeenCalled();
    await expect(service.bind(buildingAdmin, input)).resolves.toMatchObject({ alreadyLinked: false });
  });

  it('accepts two simultaneous identical requests with a single write', async () => {
    const { service, gateway } = make();
    const results = await Promise.all([service.bind(buildingAdmin, input), service.bind(buildingAdmin, input)]);
    expect(results.map(result => result.alreadyLinked)).toEqual([false, true]);
    expect(gateway.updateRepair).toHaveBeenCalledTimes(1);
  });

  it('rejects a competing target while an earlier write is hidden by stale readback', async () => {
    const { service, gateway, source, seeded } = make();
    const stale = seeded.get(input.repairId)!;
    gateway.readRepair.mockResolvedValueOnce(stale).mockResolvedValueOnce(stale).mockResolvedValueOnce(stale);
    await expect(service.bind(buildingAdmin, input)).rejects.toMatchObject({ status: 503 });
    expect(seeded.get(input.repairId)?.fields?.['关联台账记录ID']).toBe(asset.id);
    expect(source.applyConfirmedRepair).not.toHaveBeenCalled();
    gateway.readRepair.mockResolvedValueOnce(stale);
    await expect(service.bind(buildingAdmin, { ...input, assetId: secondAsset.id })).rejects.toMatchObject({ status: 409 });
    await expect(service.bind(buildingAdmin, input)).resolves.toMatchObject({ alreadyLinked: true });
    expect(gateway.updateRepair).toHaveBeenCalledTimes(1);
  });

  it('classifies the list and save as existing equipment-ledger update permissions', () => {
    for (const [method, endpoint] of [['GET', 'unbound-repairs'], ['GET', 'repair-asset-candidates'], ['POST', 'repair-asset']]) {
      const route = PERMISSION_ROUTE_CLASSIFICATIONS.find(row => row.method === method && row.path === '/api/equipment-ledger/' + endpoint);
      expect(route?.permission).toEqual({ module: 'equipment_ledger', action: 'update' });
    }
  });
});
