import type { AccessPrincipal } from '../../shared/access-control.interface';
import type { BitableRecordItem } from '../../server/common/feishu/bitable-direct-read';
import { mapLedgerRecords } from '../../server/modules/equipment-lifecycle/equipment-ledger.model';
import { EquipmentRepairLinkService } from '../../server/modules/equipment-lifecycle/equipment-repair-link.service';

const asset = mapLedgerRecords([{
  record_id: 'recAsset',
  fields: { 机楼: 'A楼', 设备编号: 'A-311-UPS-01', 设备名称: 'UPS', 数量: 1 },
}])[0];
const actor = { role: 'building_admin', purchaseBuilding: 'A楼' } as AccessPrincipal;
const request = { assetId: asset.id, repairId: 'recRepair', inspectionId: 'recInspection' };
const start = Date.parse('2026-11-28T18:00:00+08:00');
const end = Date.parse('2026-11-29T09:00:00+08:00');

function make(overrides: NonNullable<BitableRecordItem['fields']> = {}) {
  let saved: BitableRecordItem = {
    record_id: request.repairId,
    fields: {
      台账关联状态: '已关联', 关联台账记录ID: asset.id,
      流程: '维修中', '流程-L': '维修完成', 设备检修关联: [{ id: 'recPrevious' }],
      '故障维修原因-L': '原原因', ...overrides,
    },
  };
  const inspection: BitableRecordItem = {
    record_id: request.inspectionId,
    fields: {
      '名称（标题）': 'UPS检修', 楼栋: ['A楼'], 检修状态: '结束', 维修设备: asset.sourceCode,
      实际开始时间: start, 实际结束时间: end, 故障原因: '接头松动',
      '进度（完成情况）': [{ text: '完成更换，' }, { text: '已复测。\n恢复正常。' }],
    },
  };
  const ledger = {
    getItems: jest.fn().mockResolvedValue({ items: [asset], stale: false }),
    getHistoryAssets: jest.fn().mockResolvedValue({ assets: [asset], stale: false }),
  };
  const gateway = {
    readRepair: jest.fn(async () => saved),
    readInspection: jest.fn(async () => inspection),
    listInspections: jest.fn(async () => [inspection]),
    updateRepair: jest.fn(async (_id: string, fields: NonNullable<BitableRecordItem['fields']>) => {
      saved = { ...saved, fields: { ...saved.fields, ...fields } };
    }),
  };
  const source = { applyConfirmedRepair: jest.fn() };
  const service = new EquipmentRepairLinkService(ledger as never, gateway as never, source as never);
  return { service, gateway, source, inspection, ledger };
}

describe('equipment maintenance association', () => {
  it('offers only complete in-scope inspections and searches by equipment code', async () => {
    const { service, inspection, gateway } = make();
    gateway.listInspections.mockResolvedValue([
      inspection,
      { record_id: 'recOutside', fields: { ...inspection.fields, 楼栋: ['A楼', 'B楼'] } },
      { record_id: 'recNoEnd', fields: { ...inspection.fields, 实际结束时间: null } },
      { record_id: 'recOngoing', fields: { ...inspection.fields, 检修状态: '执行' } },
    ]);
    const listing = await service.list(actor, { ...request, search: asset.sourceCode, page: '2' });
    expect(listing).toMatchObject({ total: 1, page: 1, totalPages: 1 });
    expect(listing.items).toMatchObject([{ id: request.inspectionId, suggested: true, equipment: asset.sourceCode }]);
    expect(gateway.updateRepair).not.toHaveBeenCalled();
  });

  it('denies out-of-building assets before reading repairs and unrelated repair IDs before updating', async () => {
    const { service, gateway } = make({ 关联台账记录ID: 'recOtherAsset' });
    await expect(service.link({ ...actor, purchaseBuilding: 'B楼' }, request)).rejects.toMatchObject({ status: 403 });
    expect(gateway.readRepair).not.toHaveBeenCalled();
    await expect(service.link(actor, request)).rejects.toMatchObject({ status: 404 });
    expect(gateway.readInspection).not.toHaveBeenCalled();
    expect(gateway.updateRepair).not.toHaveBeenCalled();
  });

  it('appends once and returns both completed inspection periods without rewriting parent fields', async () => {
    const { service, gateway, source, inspection } = make({ '维修结束时间（2026）': end - 2 * 86400000 });
    gateway.listInspections.mockResolvedValue([inspection, { record_id: 'recPrevious', fields: {
      ...inspection.fields, '名称（标题）': '第一次检修', 实际开始时间: start - 2 * 86400000, 实际结束时间: end - 2 * 86400000,
    } }]);
    const [result, duplicate] = await Promise.all([service.link(actor, request), service.link(actor, request)]);
    expect(gateway.updateRepair).toHaveBeenCalledTimes(1);
    expect(gateway.updateRepair).toHaveBeenCalledWith(request.repairId, {
      设备检修关联: ['recPrevious', request.inspectionId],
    });
    expect(result.repair).toMatchObject({ status: '维修完成', inspectionIds: ['recPrevious', request.inspectionId],
      endedAt: new Date(end - 2 * 86400000).toISOString(), inspections: [
        { id: request.inspectionId, startedAt: new Date(start).toISOString(), endedAt: new Date(end).toISOString() },
        { id: 'recPrevious', startedAt: new Date(start - 2 * 86400000).toISOString(), endedAt: new Date(end - 2 * 86400000).toISOString() },
      ] });
    expect(duplicate).toMatchObject({ alreadyLinked: true, fieldsWritten: [] });
    expect(source.applyConfirmedRepair).toHaveBeenCalled();
  });

  it('fills empty repair fields on the first link without changing Feishu Stage', async () => {
    const { service, gateway } = make({ 设备检修关联: [], '维修结束时间（2026）': end });
    await expect(service.link(actor, request)).resolves.toMatchObject({ repair: { status: '维修完成' } });
    expect(gateway.updateRepair).toHaveBeenCalledWith(request.repairId, {
      设备检修关联: [request.inspectionId], '维修开始时间-L': start, '维修进展描述-L': '完成更换，已复测。\n恢复正常。',
    });
    expect((await gateway.readRepair()).fields?.['流程']).toBe('维修中');
  });

  it('can link an inspection from the second device but leaves the shared membership untouched', async () => {
    const other = { ...asset, id: 'recAssetSecond' };
    const membership = `${asset.id},${other.id}`;
    const { service, gateway, ledger } = make({ 关联台账记录ID: membership });
    ledger.getItems.mockResolvedValue({ items: [other], stale: false });
    ledger.getHistoryAssets.mockResolvedValue({ assets: [asset, other], stale: false });
    await expect(service.link(actor, { ...request, assetId: other.id })).resolves.toMatchObject({
      repair: { inspectionIds: ['recPrevious', request.inspectionId] },
    });
    expect(gateway.updateRepair).toHaveBeenCalledWith(request.repairId, { 设备检修关联: ['recPrevious', request.inspectionId] });
    expect((await gateway.readRepair()).fields?.['关联台账记录ID']).toBe(membership);
  });

  it('never offers or saves an inspection when a shared repair has a hidden or non-writable device', async () => {
    const { service, gateway, ledger } = make({ 关联台账记录ID: `${asset.id},recAssetHidden` });
    await expect(service.list(actor, request)).rejects.toMatchObject({ status: 403 });
    await expect(service.link(actor, request)).rejects.toMatchObject({ status: 403 });
    const electrical = { ...asset, specialty: '电气' };
    ledger.getItems.mockResolvedValue({ items: [electrical], stale: false });
    ledger.getHistoryAssets.mockResolvedValue({ assets: [electrical, { ...asset, id: 'recAssetHidden', specialty: '暖通' }], stale: false });
    const engineer = { role: 'professional_engineer', purchaseBuilding: 'A楼', specialties: ['电气'] } as AccessPrincipal;
    await expect(service.link(engineer, request)).rejects.toMatchObject({ status: 403 });
    expect(gateway.readInspection).not.toHaveBeenCalled();
    expect(gateway.updateRepair).not.toHaveBeenCalled();
  });

  it('retains both different notices when two association requests arrive together', async () => {
    const { service, gateway, inspection } = make({ 设备检修关联: [] });
    const next = { ...inspection, record_id: 'recAnother', fields: {
      ...inspection.fields, '名称（标题）': '第二次检修', 实际开始时间: start + 86400000, 实际结束时间: end + 86400000,
    } };
    gateway.readInspection.mockResolvedValueOnce(inspection).mockResolvedValueOnce(next);
    gateway.listInspections.mockResolvedValue([inspection, next]);
    await Promise.all([service.link(actor, request), service.link(actor, { ...request, inspectionId: next.record_id })]);
    expect(gateway.updateRepair).toHaveBeenCalledTimes(2);
    expect((await gateway.readRepair()).fields?.['设备检修关联']).toEqual([request.inspectionId, next.record_id]);
  });

  it('uses readback when a completed write loses its response', async () => {
    const { service, gateway } = make();
    const save = gateway.updateRepair.getMockImplementation()!;
    gateway.updateRepair.mockImplementationOnce(async (...args) => {
      await save(...args);
      throw new Error('lost response');
    });
    await expect(service.link(actor, request)).resolves.toMatchObject({
      repair: { inspectionIds: ['recPrevious', request.inspectionId] },
    });
    expect(gateway.updateRepair).toHaveBeenCalledTimes(1);
  });

  it('reads once more if Feishu initially returns the pre-write record', async () => {
    const { service, gateway } = make();
    const previous = await gateway.readRepair();
    gateway.readRepair.mockResolvedValueOnce(previous).mockResolvedValueOnce(previous);
    await expect(service.link(actor, request)).resolves.toMatchObject({
      repair: { inspectionIds: ['recPrevious', request.inspectionId] },
    });
    expect(gateway.updateRepair).toHaveBeenCalledTimes(1);
    expect(gateway.readRepair).toHaveBeenCalledTimes(4);
  });

  it('requires confirmation after an uncertain write and safely permits the same selection', async () => {
    const { service, gateway, source } = make();
    gateway.updateRepair.mockRejectedValueOnce(new Error('lost response'));
    await expect(service.link(actor, request)).rejects.toMatchObject({ status: 503 });
    expect(source.applyConfirmedRepair).not.toHaveBeenCalled();
    await expect(service.link(actor, request)).resolves.toMatchObject({
      repair: { inspectionIds: ['recPrevious', request.inspectionId] },
    });
  });
});
