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

function make(overrides: NonNullable<BitableRecordItem['fields']> = {}, backlink?: unknown) {
  let saved: BitableRecordItem = {
    record_id: request.repairId,
    fields: {
      台账关联状态: '已关联', 关联台账记录ID: asset.id,
      流程: '维修完成', '流程-L': '维修中', 设备检修关联: [{ id: 'recRetiredNotice' }],
      '故障维修原因-L': '原原因', ...overrides,
    },
  };
  let inspection: BitableRecordItem = {
    record_id: request.inspectionId,
    fields: {
      '名称（标题）': 'UPS检修', 楼栋: ['A楼'], 检修状态: '结束', 维修设备: asset.sourceCode,
      实际开始时间: start, 实际结束时间: end, 故障原因: '接头松动',
      '进度（完成情况）': [{ text: '完成更换，' }, { text: '已复测。\n恢复正常。' }],
      '维修汇总记录ID-L': backlink,
    },
  };
  const ledger = {
    getItems: jest.fn().mockResolvedValue({ items: [asset], stale: false }),
    getHistoryAssets: jest.fn().mockResolvedValue({ assets: [asset], stale: false }),
  };
  const gateway = {
    readRepair: jest.fn(async (_id?: string) => saved),
    readInspection: jest.fn(async (_id?: string) => inspection),
    listInspections: jest.fn(async () => [inspection]),
    updateRepair: jest.fn(async (_id: string, fields: NonNullable<BitableRecordItem['fields']>) => {
      saved = { ...saved, fields: { ...saved.fields, ...fields } };
    }),
    updateInspectionRepair: jest.fn(async (_id: string, repairId: string) => {
      inspection = { ...inspection, fields: { ...inspection.fields, '维修汇总记录ID-L': [{ text: repairId, type: 'text' }] } };
    }),
  };
  const source = { applyConfirmedRepair: jest.fn() };
  const service = new EquipmentRepairLinkService(ledger as never, gateway as never, source as never);
  return { service, gateway, source, inspection, ledger };
}

describe('equipment maintenance association', () => {
  it('offers only complete, unclaimed and in-scope current notices and searches by equipment code', async () => {
    const { service, inspection, gateway } = make();
    gateway.listInspections.mockResolvedValue([
      inspection,
      { record_id: 'recOutside', fields: { ...inspection.fields, 楼栋: ['A楼', 'B楼'] } },
      { record_id: 'recNoEnd', fields: { ...inspection.fields, 实际结束时间: null } },
      { record_id: 'recOngoing', fields: { ...inspection.fields, 检修状态: '更新' } },
      { record_id: 'recClaimed', fields: { ...inspection.fields, '维修汇总记录ID-L': 'recAnotherRepair' } },
      { record_id: 'recAmbiguous', fields: { ...inspection.fields, '维修汇总记录ID-L': 'recRepair,recOther' } },
    ]);
    const listing = await service.list(actor, { ...request, search: asset.sourceCode, page: '2' });
    expect(listing).toMatchObject({ total: 1, page: 1, totalPages: 1 });
    expect(listing.items).toMatchObject([{ id: request.inspectionId, suggested: true, equipment: asset.sourceCode, linked: false }]);
    expect(gateway.updateRepair).not.toHaveBeenCalled();
    expect(gateway.updateInspectionRepair).not.toHaveBeenCalled();
  });

  it('rejects missing canonical workflow and does not borrow the old stage', async () => {
    const { service, gateway } = make({ '流程-L': undefined, 流程: '维修中' });
    await expect(service.link(actor, request)).rejects.toMatchObject({ status: 409 });
    expect(gateway.readInspection).not.toHaveBeenCalled();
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

  it('writes both current IDs exactly once and keeps work ended apart from workflow closure', async () => {
    const { service, gateway, source } = make({ '维修结束时间（2026）-L': end });
    const [result, duplicate] = await Promise.all([service.link(actor, request), service.link(actor, request)]);
    expect(gateway.updateRepair).toHaveBeenCalledTimes(1);
    expect(gateway.updateRepair).toHaveBeenCalledWith(request.repairId, {
      '设备检修关联-L': request.inspectionId, '检修通告名称-L': 'UPS检修',
      '维修开始时间-L': start, '维修进展描述-L': '完成更换，已复测。\n恢复正常。',
    });
    expect(gateway.updateInspectionRepair).toHaveBeenCalledTimes(1);
    expect(gateway.updateInspectionRepair).toHaveBeenCalledWith(request.inspectionId, request.repairId);
    expect(result.repair).toMatchObject({ status: '维修中', needsClosure: true, inspectionIds: [request.inspectionId],
      endedAt: new Date(end).toISOString(), inspections: [
        { id: request.inspectionId, startedAt: new Date(start).toISOString(), endedAt: new Date(end).toISOString() },
      ] });
    expect(duplicate).toMatchObject({ alreadyLinked: true, fieldsWritten: [] });
    expect(source.applyConfirmedRepair).toHaveBeenCalled();
    expect((await gateway.readRepair()).fields?.['流程-L']).toBe('维修中');
    expect((await gateway.readRepair()).fields?.['设备检修关联']).toEqual([{ id: 'recRetiredNotice' }]);
  });

  it('leaves existing matching multi-notice IDs intact and only shows verified reverse ties', async () => {
    const { service, gateway, inspection } = make({
      '流程-L': '维修完成', '设备检修关联-L': 'recPrevious,recInspection',
    }, request.repairId);
    const previous = { ...inspection, record_id: 'recPrevious', fields: {
      ...inspection.fields, '维修汇总记录ID-L': 'recUnrelatedRepair',
    } };
    gateway.listInspections.mockResolvedValue([inspection, previous]);
    await expect(service.link(actor, request)).resolves.toMatchObject({
      repair: { status: '维修完成', inspections: [{ id: request.inspectionId }] }, alreadyLinked: true, fieldsWritten: [],
    });
    expect(gateway.updateRepair).not.toHaveBeenCalled();
    expect(gateway.updateInspectionRepair).not.toHaveBeenCalled();
  });

  it('can link an inspection from the second permitted device without rewriting shared membership', async () => {
    const other = { ...asset, id: 'recAssetSecond' };
    const membership = asset.id + ',' + other.id;
    const { service, gateway, ledger } = make({ 关联台账记录ID: membership });
    ledger.getItems.mockResolvedValue({ items: [other], stale: false });
    ledger.getHistoryAssets.mockResolvedValue({ assets: [asset, other], stale: false });
    await expect(service.link(actor, { ...request, assetId: other.id })).resolves.toMatchObject({
      repair: { inspectionIds: [request.inspectionId] },
    });
    expect((await gateway.readRepair()).fields?.['关联台账记录ID']).toBe(membership);
    expect(gateway.updateInspectionRepair).toHaveBeenCalledTimes(1);
  });

  it('never offers or saves for hidden, aggregated or non-writable linked devices', async () => {
    const { service, gateway, ledger } = make({ 关联台账记录ID: asset.id + ',recAssetHidden' });
    await expect(service.list(actor, request)).rejects.toMatchObject({ status: 403 });
    await expect(service.link(actor, request)).rejects.toMatchObject({ status: 403 });
    ledger.getHistoryAssets.mockResolvedValue({ assets: [asset, { ...asset, id: 'recAssetHidden', quantity: 2 }], stale: false });
    await expect(service.link(actor, request)).rejects.toMatchObject({ status: 403 });
    const electrical = { ...asset, specialty: '电气' };
    ledger.getItems.mockResolvedValue({ items: [electrical], stale: false });
    ledger.getHistoryAssets.mockResolvedValue({ assets: [electrical, { ...asset, id: 'recAssetHidden', specialty: '暖通' }], stale: false });
    const engineer = { role: 'professional_engineer', purchaseBuilding: 'A楼', specialties: ['电气'] } as AccessPrincipal;
    await expect(service.link(engineer, request)).rejects.toMatchObject({ status: 403 });
    expect(gateway.readInspection).not.toHaveBeenCalled();
    expect(gateway.updateRepair).not.toHaveBeenCalled();
  });

  it('does not overwrite another notice or claim a notice pointing to a different repair', async () => {
    const forward = make({ '设备检修关联-L': 'recPrevious' });
    await expect(forward.service.link(actor, request)).rejects.toMatchObject({ status: 409 });
    expect(forward.gateway.updateRepair).not.toHaveBeenCalled();
    expect(forward.gateway.updateInspectionRepair).not.toHaveBeenCalled();

    const reverse = make({}, 'recDifferentRepair');
    await expect(reverse.service.link(actor, request)).rejects.toMatchObject({ status: 409 });
    expect(reverse.gateway.updateRepair).not.toHaveBeenCalled();
    expect(reverse.gateway.updateInspectionRepair).not.toHaveBeenCalled();
  });

  it('serializes two repairs competing for the same notice, with only one claim', async () => {
    const { service, gateway } = make();
    const otherId = 'recOtherRepair';
    const initial = await gateway.readRepair();
    const repairs = new Map([[request.repairId, initial], [otherId, { ...initial, record_id: otherId }]]);
    gateway.readRepair.mockImplementation(async id => repairs.get(id!)!);
    gateway.updateRepair.mockImplementation(async (id, fields) => {
      const row = repairs.get(id)!;
      repairs.set(id, { ...row, fields: { ...row.fields, ...fields } });
    });
    const outcomes = await Promise.allSettled([service.link(actor, request), service.link(actor, { ...request, repairId: otherId })]);
    expect(outcomes.filter(r => r.status === 'fulfilled')).toHaveLength(1);
    expect(outcomes).toContainEqual(expect.objectContaining({ status: 'rejected', reason: expect.objectContaining({ status: 409 }) }));
    expect(gateway.updateRepair).toHaveBeenCalledTimes(1);
    expect(gateway.updateInspectionRepair).toHaveBeenCalledTimes(1);
  });

  it('rechecks the notice before writing its reverse ID and does not replace an intervening claim', async () => {
    const { service, gateway, inspection, source } = make();
    gateway.readInspection.mockResolvedValueOnce(inspection).mockResolvedValueOnce({ ...inspection, fields: {
      ...inspection.fields, '维修汇总记录ID-L': 'recClaimFromOtherPortal',
    } });
    await expect(service.link(actor, request)).rejects.toMatchObject({ status: 409 });
    expect(gateway.updateRepair).toHaveBeenCalledTimes(1);
    expect(gateway.updateInspectionRepair).not.toHaveBeenCalled();
    expect(source.applyConfirmedRepair).not.toHaveBeenCalled();
  });

  it('uses exact readback when each write reaches Feishu but loses its response', async () => {
    const { service, gateway } = make();
    const save = gateway.updateRepair.getMockImplementation()!;
    gateway.updateRepair.mockImplementationOnce(async (...args) => {
      await save(...args);
      throw new Error('lost response');
    });
    const reverse = gateway.updateInspectionRepair.getMockImplementation()!;
    gateway.updateInspectionRepair.mockImplementationOnce(async (...args) => {
      await reverse(...args);
      throw new Error('lost response');
    });
    await expect(service.link(actor, request)).resolves.toMatchObject({
      repair: { inspectionIds: [request.inspectionId] },
    });
    expect(gateway.updateRepair).toHaveBeenCalledTimes(1);
    expect(gateway.updateInspectionRepair).toHaveBeenCalledTimes(1);
  });

  it('reads once more if Feishu initially returns the pre-write record', async () => {
    const { service, gateway } = make();
    const previous = await gateway.readRepair();
    gateway.readRepair.mockResolvedValueOnce(previous).mockResolvedValueOnce(previous);
    await expect(service.link(actor, request)).resolves.toMatchObject({
      repair: { inspectionIds: [request.inspectionId] },
    });
    expect(gateway.updateRepair).toHaveBeenCalledTimes(1);
    expect(gateway.updateInspectionRepair).toHaveBeenCalledTimes(1);
  });

  it('does not write the converse link if the forward write is unconfirmed', async () => {
    const { service, gateway, source } = make();
    gateway.updateRepair.mockRejectedValueOnce(new Error('lost response'));
    await expect(service.link(actor, request)).rejects.toMatchObject({ status: 503 });
    expect(source.applyConfirmedRepair).not.toHaveBeenCalled();
    expect(gateway.updateInspectionRepair).not.toHaveBeenCalled();
    await expect(service.link(actor, { ...request, inspectionId: 'recAnother' })).rejects.toMatchObject({ status: 409 });
    await expect(service.link(actor, request)).resolves.toMatchObject({ repair: { inspectionIds: [request.inspectionId] } });
  });

  it('recovers a half-written pair without reporting success or rewriting the forward side early', async () => {
    const { service, gateway, source } = make();
    gateway.updateInspectionRepair.mockRejectedValueOnce(new Error('not committed'));
    await expect(service.link(actor, request)).rejects.toMatchObject({ status: 503 });
    expect(source.applyConfirmedRepair).not.toHaveBeenCalled();
    expect(gateway.updateRepair).toHaveBeenCalledTimes(1);
    const listed = await service.list(actor, request);
    expect(listed.items).toMatchObject([{ id: request.inspectionId, linked: false }]);
    await expect(service.link(actor, request)).resolves.toMatchObject({
      repair: { inspectionIds: [request.inspectionId] }, alreadyLinked: false, fieldsWritten: ['维修汇总记录ID-L'],
    });
    expect(gateway.updateRepair).toHaveBeenCalledTimes(1);
    expect(gateway.updateInspectionRepair).toHaveBeenCalledTimes(2);
  });
});
