import { ConflictException, ForbiddenException } from '@nestjs/common';
import type { AccessPrincipal } from '../../shared/access-control.interface';
import { classifyBusinessRequest } from '../../shared/business-request-permission';
import { canEditInventoryRecord } from '../../shared/inventory-record-edit-access';
import { INVENTORY_ADJUSTMENT_FIELDS, originalStockFormula, withInventoryAdjustmentFormula } from '../../shared/inventory-borrow-schema';
import type { BitableRecordItem } from '../../server/common/feishu/bitable-direct-read';
import { InventoryMovementOperationCoordinator } from '../../server/modules/inventory-management/inventory-movement-operation-coordinator';
import { InventoryRecordEditService } from '../../server/modules/inventory-management/inventory-record-edit.service';
import { InventoryWorkflowRecordDefinitelyNotWrittenError } from '../../server/modules/inventory-management/inventory-workflow.gateway';
import { INVENTORY_MOVEMENT_CORRECTION_FIELD, inventoryMovementEditKeys, readMovementCorrection } from '../../server/modules/inventory-management/inventory-movement-correction';
import { validBorrowReturnRow } from '../../server/modules/inventory-management/inventory-borrow-return.service';
import type { BorrowPlan, InventoryBorrowStore } from '../../server/modules/inventory-management/inventory-borrow.store';
import type { InventoryMovementType } from '../../shared/inventory-management.interface';

const adminA: AccessPrincipal = { role: 'inventory_admin', purchaseBuilding: 'A楼' };
const adminB: AccessPrincipal = { role: 'inventory_admin', purchaseBuilding: 'B楼' };
const viewer: AccessPrincipal = { role: 'guest', purchaseBuilding: null };
const id = 'recFixture1';
const stockTable = 'tblFixtureLedger';
const mutationId = 'adjust-test-fixture';
const balanceFormula = withInventoryAdjustmentFormula(originalStockFormula({
  ledgerTable: stockTable, inboundTotal: 'fldInbound', outboundTotal: 'fldOutbound', initial: 'fldInitial',
}), stockTable, 'fldAdjustment');

function fixture(fields: Record<string, unknown>, schemas: { fieldName: string; type: number; optionNames?: string[]; fieldId?: string; formulaExpression?: string }[] = []) {
  const record = { record_id: id, fields };
  const management = {
    resolveRecordEditSource: jest.fn(async (kind: string) => ({ appToken: 'fixture', tableId: kind, tableName: kind })),
    invalidateCache: jest.fn(),
  };
  const gateway = {
    tryGetRecord: jest.fn(async () => structuredClone(record)),
    getFieldSchemas: jest.fn(async () => schemas.map(schema => ({ ...schema, writable: true }))),
    ensureTextField: jest.fn(async () => undefined),
    updateRecord: jest.fn(async (_app, _table, _id, patch: Record<string, unknown>) => Object.assign(fields, patch)),
    searchRecords: jest.fn(async (): Promise<BitableRecordItem[]> => []),
  };
  const location = { recordId: 'recLocation', name: 'A-新库位', building: 'A楼', category: '库内' };
  const locations = {
    list: jest.fn(async () => [location]),
    resolveSelectedLocation: jest.fn(async () => location),
  };
  const photos = { stageLedgerEdit: jest.fn(), prepareLedgerEdit: jest.fn() };
  const coordinator = new InventoryMovementOperationCoordinator();
  const service = new InventoryRecordEditService(
    management as never, gateway as never, coordinator, locations as never, photos as never,
  );
  return { service, gateway, management, locations, photos, coordinator };
}

function adjustableStock() {
  const { delta, audit } = INVENTORY_ADJUSTMENT_FIELDS;
  const saved: Record<string, unknown> = {
    楼栋: 'A楼', 物品类别号: 'A2301', 入库创建标识: '原入库凭证', 剩余库存: 6, 初始化库存数量: 2,
    当前累积入库数量: 6, 当前累积出库数量: 2, 计数单位: '台', 物品图片: [{ file_token: 'tokenOldPhoto', name: '旧图.png' }],
  };
  const test = fixture(saved, [
    { fieldName: '物品图片', type: 17 }, { fieldName: '剩余库存', type: 20, formulaExpression: balanceFormula },
    { fieldName: delta, type: 2, fieldId: 'fldAdjustment' }, { fieldName: audit, type: 1 },
  ]);
  test.management.resolveRecordEditSource.mockResolvedValue({ appToken: 'fixture', tableId: stockTable, tableName: '库存台账' });
  function write(patch: Record<string, unknown>) {
    Object.assign(saved, patch);
    saved.剩余库存 = Number(saved.初始化库存数量) + Number(saved.当前累积入库数量) - Number(saved.当前累积出库数量) + Number(saved[delta] ?? 0);
    return saved;
  }
  test.gateway.updateRecord.mockImplementation(async (_app, _table, _id, patch) => write(patch));
  return { ...test, saved, write, delta, audit };
}

const startTime = '2026-12-01T00:30:00.000Z';
const changedTime = '2026-12-01T01:45:00.000Z';
const allBuildings = { role: 'admin', purchaseBuilding: null } satisfies AccessPrincipal;

function movementCorrectionFixture(kind: InventoryMovementType) {
  const { quantity, date, fingerprint } = inventoryMovementEditKeys[kind];
  const ledger = { record_id: 'recLedgerA', fields: { 楼栋: 'A楼', 名称: '风机', 物品类别号: 'A2301', 剩余库存: 8 } };
  const destination = { record_id: 'recLedgerB', fields: { 楼栋: 'B楼', 名称: '风机', 物品类别号: 'A2301', 剩余库存: 4 } };
  const record: BitableRecordItem = { record_id: id, fields: {
    楼栋: 'A楼', 物品类别号: 'A2301', [quantity]: 2, [date]: Date.parse(startTime), [fingerprint]: 'original-fingerprint',
  } };
  const plan = {
    key: 'fixture-borrow', fingerprint: 'original-fingerprint', owner: 'fixture', source: 'fixture', authorization: {},
    request: { type: 'borrow', sku: 'A2301', building: 'A楼', destinationBuilding: 'B楼', quantity: 2,
      occurredAt: startTime, requiresReturn: true, expectedReturnAt: '2026-12-05T03:00:00.000Z', catalogRecordId: 'recCatalog',
      operator: '库管', reason: '设备维护', clientMutationId: 'fixture-borrow' },
    sourceInventoryId: ledger.record_id, records: { inventory: destination.record_id, borrow: id },
    completed: { recordId: id }, ledgerFields: {}, createdDestinationInventory: false,
    itemName: '风机', unit: '个', specialty: '',
  } as BorrowPlan;
  if (kind === 'inbound') Object.assign(record.fields!, { 入库来源: '采购:recOrder' });
  if (kind === 'outbound') Object.assign(record.fields!, {
    出库库存记录ID: ledger.record_id, 出库创建标识: 'fixture-outbound', 程序出库状态: '已出库',
    出库工作流状态: '已通过', 程序出库申请数量: 2, 程序出库申请时间: Date.parse(startTime),
  });
  if (kind === 'borrow') Object.assign(record.fields!, {
    物品类别号: undefined, '物品类别号（程序）': 'A2301', 借出楼栋: 'A楼', 去向楼栋: 'B楼', 是否需要归还: '是', 物品状态: '未归还',
    借出库存记录ID: ledger.record_id, 借入库存记录ID: destination.record_id, 借调创建标识: '借调:fixture-borrow',
    预期归还时间: Date.parse(plan.request.expectedReturnAt!),
  });
  const management = {
    resolveRecordEditSource: jest.fn(async (name: string) => ({ appToken: 'fixture', tableId: name, tableName: name })),
    invalidateCache: jest.fn(),
  };
  const gateway = {
    tryGetRecord: jest.fn(async (_app, table, recordId) => {
      const selected = table === 'ledger' ? [ledger, destination].find(row => row.record_id === recordId) : record;
      return selected && structuredClone(selected);
    }),
    searchRecords: jest.fn(async () => [structuredClone(ledger)]),
    getFieldSchemas: jest.fn(async () => [
      {fieldName: quantity, type: 2, writable: true},
      {fieldName: date, type: 5, writable: true},
    ]),
    ensureTextField: jest.fn(async () => undefined),
    ensurePersonField: jest.fn(async () => undefined),
    updateRecord: jest.fn(async (_app, _table, _id, patch: Record<string, unknown>) => {
      if (typeof patch[quantity] === 'number') {
        const difference = (patch[quantity] as number) - Number(record.fields?.[quantity]);
        ledger.fields.剩余库存 += kind === 'inbound' ? difference : -difference;
        if (kind === 'borrow') destination.fields.剩余库存 += difference;
      }
      Object.assign(record.fields!, patch);
    }),
  };
  const store = {
    getByBorrowRecord: async () => plan,
    getCancellation: async () => undefined,
    hasUnverifiedDebit: async () => false,
  } as unknown as InventoryBorrowStore;
  const people = { resolveActiveApplicantByOpenId: jest.fn(async (openId: string) =>
    openId === 'ou_newmanager' ? { openId, name: '新责任人' } : null) };
  const service = new InventoryRecordEditService(management as never, gateway as never,
    new InventoryMovementOperationCoordinator(), {} as never, undefined, store, people as never);
  return { service, gateway, record, ledger, destination, plan, quantity, date, people };
}

describe('stockroom record edits', () => {
  it.each(['inbound', 'outbound', 'borrow'] as const)('prefills and saves the %s responsible person as a Feishu user on the same record', async kind => {
    const { service, gateway, record, quantity, date, people } = movementCorrectionFixture(kind);
    const key = kind === 'inbound' ? '入库责任人' : '经办人';
    const schemas = await gateway.getFieldSchemas();
    gateway.getFieldSchemas.mockResolvedValue([...schemas, { fieldName: '责任人', type: 20, writable: false },
      { fieldName: key, type: 11, writable: true }]);
    record.fields![key] = [{ id: 'ou_oldmanager', name: '原责任人' }];
    const form = await service.getForm(allBuildings, kind, id);
    expect(form.fields).toContainEqual({
      key, label: '责任人', input: 'person', value: 'ou_oldmanager', displayName: '原责任人', required: true,
    });
    const originalQuantity = record.fields![quantity], originalTime = record.fields![date];
    await expect(service.updateRecord(allBuildings, kind, id, { revision: form.revision, values: { [key]: 'ou_inactive' } }))
      .rejects.toThrow('请选择在职人员');
    expect(gateway.updateRecord).not.toHaveBeenCalled();

    const request = { revision: form.revision, values: { [key]: 'ou_newmanager' } };
    await expect(service.updateRecord(allBuildings, kind, id, request)).resolves.toEqual({ updated: true });
    expect(people.resolveActiveApplicantByOpenId).toHaveBeenLastCalledWith('ou_newmanager');
    expect(gateway.updateRecord).toHaveBeenCalledWith('fixture', kind, id, { [key]: [{ id: 'ou_newmanager' }] }, kind);
    expect(record.fields).toMatchObject({ [quantity]: originalQuantity, [date]: originalTime });
    await expect(service.updateRecord(allBuildings, kind, id, request)).resolves.toEqual({ updated: false });
    expect(gateway.updateRecord).toHaveBeenCalledTimes(1);
  });

  it.each(['inbound', 'outbound'] as const)('uses a writable responsibility override for the live %s lookup schema', async kind => {
    const { service, gateway, record } = movementCorrectionFixture(kind);
    const lookup = kind === 'inbound' ? '入库责任人' : '经办人';
    const lookupValue = [{ id: 'ou_original', name: '引用责任人' }];
    record.fields![lookup] = lookupValue;
    const schemas = await gateway.getFieldSchemas();
    gateway.getFieldSchemas.mockResolvedValue([...schemas, {fieldName: lookup, type: 19, writable: false}]);
    const form = await service.getForm(allBuildings, kind, id);
    expect(form.fields).toContainEqual({
      key: '程序责任人', label: '责任人', input: 'person', value: null, displayName: '引用责任人', required: true,
    });
    await expect(service.updateRecord(allBuildings, kind, id, {revision: form.revision, values: {程序责任人: 'ou_newmanager'}}))
      .resolves.toEqual({updated: true});
    expect(gateway.ensurePersonField).toHaveBeenCalledWith('fixture', kind, '程序责任人', kind);
    expect(gateway.updateRecord).toHaveBeenCalledWith('fixture', kind, id, {程序责任人: [{ id: 'ou_newmanager' }]}, kind);
    expect(record.fields![lookup]).toEqual(lookupValue);
  });

  it.each(['inbound', 'outbound', 'borrow'] as const)('corrects the %s quantity and time on the same row and retains its original workflow facts', async (kind) => {
    const { service, gateway, record, ledger, destination, plan, quantity, date } = movementCorrectionFixture(kind);
    const form = await service.getForm(allBuildings, kind, id);
    expect(form.fields.map(field => field.key)).toEqual(['管理备注', quantity, date]);
    expect(form.linkedLedger).toEqual({ recordId: ledger.record_id, name: '风机', building: 'A楼' });
    const values = { [quantity]: 4, [date]: changedTime };
    await expect(service.updateRecord(allBuildings, kind, id, { revision: form.revision, values })).resolves.toEqual({ updated: true });
    expect(gateway.updateRecord).toHaveBeenCalledTimes(1);
    expect(gateway.updateRecord).toHaveBeenCalledWith('fixture', kind, id, {
      [quantity]: 4, [date]: Date.parse(changedTime), [INVENTORY_MOVEMENT_CORRECTION_FIELD]: expect.any(String),
    }, kind);
    expect(ledger.fields.剩余库存).toBe(kind === 'inbound' ? 10 : 6);
    expect(destination.fields.剩余库存).toBe(kind === 'borrow' ? 6 : 4);
    expect(readMovementCorrection(record, kind)).toMatchObject({
      original: { quantity: 2, occurredAt: startTime }, corrected: { quantity: 4, occurredAt: changedTime },
    });
    if (kind === 'borrow') expect(validBorrowReturnRow(record, plan)).toBe(true);

    await expect(service.updateRecord(allBuildings, kind, id, { revision: form.revision, values })).resolves.toEqual({ updated: false });
    expect(gateway.updateRecord).toHaveBeenCalledTimes(1);
    const current = await service.getForm(allBuildings, kind, id);
    await expect(service.updateRecord(allBuildings, kind, id, { revision: current.revision, values: { [quantity]: 3 } })).resolves.toEqual({ updated: true });
    expect(readMovementCorrection(record, kind)).toMatchObject({
      original: { quantity: 2, occurredAt: startTime }, corrected: { quantity: 3, occurredAt: changedTime },
    });
  });

  it('rejects an increased outbound quantity when it would overdraw the linked ledger', async () => {
    const { service, gateway, quantity } = movementCorrectionFixture('outbound');
    const { revision } = await service.getForm(allBuildings, 'outbound', id);
    await expect(service.updateRecord(allBuildings, 'outbound', id, { revision, values: { [quantity]: 11 } }))
      .rejects.toThrow('库存不足');
    expect(gateway.updateRecord).not.toHaveBeenCalled();
  });

  it('keeps a pending outbound application and a borrowed destination outside the editor scope from being changed', async () => {
    const outbound = movementCorrectionFixture('outbound');
    outbound.record.fields!.程序出库状态 = '待审批';
    const pending = await outbound.service.getForm(allBuildings, 'outbound', id);
    expect(pending.fields.map(field => field.key)).toEqual(['管理备注']);
    expect(pending.movementNotice).toBeTruthy();
    const borrow = movementCorrectionFixture('borrow');
    const sourceOnly = await borrow.service.getForm(adminA, 'borrow', id);
    expect(sourceOnly.fields.map(field => field.key)).toEqual(['管理备注', borrow.date]);
    await expect(borrow.service.updateRecord(adminA, 'borrow', id, { revision: sourceOnly.revision, values: { [borrow.quantity]: 3 } }))
      .rejects.toThrow('不允许编辑');
    expect(borrow.gateway.updateRecord).not.toHaveBeenCalled();
  });
  it('adjusts linked-ledger stock and swaps photos with one audited write, safely retrying a lost reply', async () => {
    const { service, gateway, photos, saved, write, delta, audit } = adjustableStock();
    const operator = { ...adminA, displayName: '测试库管', accountId: 'mgr-a' };
    const form = await service.getForm(operator, 'ledger', id);
    expect(form.ledger?.adjustment).toMatchObject({ quantity: 6, unit: '台' });
    expect(form.ledger?.images).toHaveLength(1);
    photos.prepareLedgerEdit.mockResolvedValue([{ file_token: 'tokenNewPhoto' }]);
    gateway.updateRecord.mockImplementationOnce(async (_app, _table, _id, patch) => {
      write(patch);
      throw new Error('网络回执丢失');
    });
    const request = {
      revision: form.revision, values: {},
      photos: { mutationId: 'photo-edit-01', keepImageIds: [], newPhotoIds: ['a'.repeat(64)] },
      adjustment: { mutationId, quantity: 4.5, reason: '盘点复核\n实际在库 4.5 台' },
    };
    await expect(service.updateRecord(operator, 'ledger', id, request)).resolves.toEqual({ updated: true });
    await expect(service.updateRecord(operator, 'ledger', id, request)).resolves.toEqual({ updated: false });
    await expect(service.updateRecord(operator, 'ledger', id, {
      ...request, adjustment: { ...request.adjustment, quantity: 0 },
    })).rejects.toThrow('此库存调整编号已用于其他内容');
    expect(gateway.updateRecord).toHaveBeenCalledTimes(1);
    expect(photos.prepareLedgerEdit).toHaveBeenCalledTimes(1);
    expect(saved).toMatchObject({ 初始化库存数量: 2, 当前累积入库数量: 6, 当前累积出库数量: 2, 入库创建标识: '原入库凭证',
      [delta]: -1.5, 剩余库存: 4.5, 物品图片: [{ file_token: 'tokenNewPhoto' }],
    });
    expect(JSON.parse(String(saved[audit]))).toEqual([expect.objectContaining({ before: 6, after: 4.5,
      reason: '盘点复核\n实际在库 4.5 台', operator: '测试库管', actorId: 'mgr-a', id: mutationId })]);
    expect((await service.getForm(operator, 'ledger', id)).ledger?.adjustment?.latest).toMatchObject({ before: 6, after: 4.5 });
    write({ 当前累积入库数量: 10 });
    await expect(service.updateRecord(operator, 'ledger', id, request)).resolves.toEqual({ updated: false, balancePending: true });
    expect(saved.剩余库存).toBe(8.5);
    expect(JSON.parse(String(saved[audit]))).toHaveLength(1);
    expect(photos.prepareLedgerEdit).toHaveBeenCalledTimes(1);
    expect(gateway.updateRecord).toHaveBeenCalledTimes(1);
  });

  it('appends ledger photos and preserves the record and count on an identical retry', async () => {
    const { service, gateway, photos, saved } = adjustableStock();
    const form = await service.getForm(adminA, 'ledger', id);
    const request = { revision: form.revision, values: {}, photos: {
      mutationId: 'photos-append', keepImageIds: [form.ledger!.images![0].id], newPhotoIds: ['a'.repeat(64)],
    } };
    photos.prepareLedgerEdit.mockResolvedValue([{ file_token: 'tokenNewPhoto' }]);
    await expect(service.updateRecord(adminA, 'ledger', id, request)).resolves.toEqual({ updated: true });
    await expect(service.updateRecord(adminA, 'ledger', id, request)).resolves.toEqual({ updated: false });
    expect(gateway.updateRecord).toHaveBeenCalledTimes(1);
    expect(saved.物品图片).toEqual([{ file_token: 'tokenOldPhoto' }, { file_token: 'tokenNewPhoto' }]);
    expect(saved.剩余库存).toBe(6);
  });

  it('blocks cross-floor uploads and direct stock field writes and requires a reason', async () => {
    const { service, gateway, photos } = adjustableStock();
    const { revision } = await service.getForm(adminA, 'ledger', id);
    await expect(service.stageLedgerPhotos(adminB, id, 'photo-other-floor', [])).rejects.toBeInstanceOf(ForbiddenException);
    await expect(service.updateRecord(adminA, 'ledger', id, { revision, values: { 剩余库存: 2 } })).rejects.toThrow('不允许编辑的字段');
    await expect(service.updateRecord(adminA, 'ledger', id, {
      revision, values: {}, adjustment: { mutationId, quantity: 0, reason: '   ' },
    })).rejects.toThrow('库存调整原因');
    expect(photos.stageLedgerEdit).not.toHaveBeenCalled();
    expect(gateway.updateRecord).not.toHaveBeenCalled();
  });

  it('finishes staged media transfer before an authorized ledger save acquires the stock lock', async () => {
    const { service, gateway, photos } = adjustableStock();
    const files = [{ buffer: Buffer.from('test'), mimetype: 'image/png', originalname: '测试.png' }];
    const staged = { photos: [{ id: 'a'.repeat(64), name: '测试.png', url: '' }] };
    photos.stageLedgerEdit.mockResolvedValue(staged);
    photos.prepareLedgerEdit.mockResolvedValue([{ file_token: 'tokenNewPhoto' }]);
    await expect(service.stageLedgerPhotos(adminA, id, 'ledger-stage-photo', files)).resolves.toEqual(staged);
    expect(photos.stageLedgerEdit).toHaveBeenCalledWith(adminA, 'A楼', id, 'ledger-stage-photo', files);
    expect(photos.prepareLedgerEdit).toHaveBeenCalledWith(adminA, 'A楼', id, 'ledger-stage-photo', ['a'.repeat(64)], 'fixture');
    expect(gateway.updateRecord).not.toHaveBeenCalled();
  });

  it('waits for the remaining-stock formula to catch up before confirming the adjustment', async () => {
    const { service, gateway, saved, write } = adjustableStock();
    const { revision } = await service.getForm(adminA, 'ledger', id);
    let waiting = false;
    let checkCount = 0;
    gateway.updateRecord.mockImplementationOnce(async (_app, _table, _id, payload) => {
      Object.assign(saved, payload);
      waiting = true;
      return saved;
    });
    gateway.tryGetRecord.mockImplementation(async () => {
      if (waiting && ++checkCount === 2) write({});
      return { record_id: id, fields: structuredClone(saved) };
    });
    await expect(service.updateRecord(adminA, 'ledger', id, {
      revision, values: {}, adjustment: { mutationId, quantity: 10, reason: '盘点核对' },
    })).resolves.toEqual({ updated: true });
    expect(checkCount).toBe(2);
    expect(gateway.updateRecord).toHaveBeenCalledTimes(1);
  });

  it('returns an audited receipt without reporting a false stock balance after another movement', async () => {
    const { service, gateway, saved, write, audit } = adjustableStock();
    const { revision } = await service.getForm(adminA, 'ledger', id);
    gateway.updateRecord.mockImplementationOnce(async (_app, _table, _id, payload) =>
      write({ ...payload, 当前累积入库数量: 7 }),
    );
    const request = { revision, values: {}, adjustment: { mutationId, quantity: 5, reason: '核对盘点差额' } };
    await expect(service.updateRecord(adminA, 'ledger', id, request)).resolves.toEqual({ updated: true, balancePending: true });
    await expect(service.updateRecord(adminA, 'ledger', id, request)).resolves.toEqual({ updated: false, balancePending: true });
    expect(gateway.updateRecord).toHaveBeenCalledTimes(1);
    expect(saved.剩余库存).toBe(6);
    expect(JSON.parse(String(saved[audit]))[0]).toMatchObject({ before: 6, after: 5 });
  });

  it('refuses an obsolete target after a movement and uses the newest balance for a confirmed zero adjustment', async () => {
    const { service, gateway, saved, write, delta, audit } = adjustableStock();
    const initial = await service.getForm(adminA, 'ledger', id);
    write({ 当前累积入库数量: 9 });
    const adjustment = { mutationId, quantity: 0, reason: '重新盘点后清零' };
    await expect(service.updateRecord(adminA, 'ledger', id, { revision: initial.revision, values: {}, adjustment })).rejects.toBeInstanceOf(ConflictException);
    expect(gateway.updateRecord).not.toHaveBeenCalled();
    const latest = await service.getForm(adminA, 'ledger', id);
    await expect(service.updateRecord(adminA, 'ledger', id, { revision: latest.revision, values: {}, adjustment })).resolves.toEqual({ updated: true });
    expect(saved).toMatchObject({ [delta]: -9, 剩余库存: 0, 当前累积入库数量: 9 });
    expect(JSON.parse(String(saved[audit]))[0]).toMatchObject({ before: 9, after: 0 });
    write({ 当前累积入库数量: 12 });
    expect(saved.剩余库存).toBe(3);
  });

  it('keeps the original formula path available and refuses adjustments until the new formula is configured', async () => {
    const { service, gateway } = fixture({ 楼栋: 'A楼', 物品类别号: 'A2301', 剩余库存: 6, 最小库存量: 1 }, [
      { fieldName: '最小库存量', type: 2 },
    ]);
    const { revision, ledger } = await service.getForm(adminA, 'ledger', id);
    expect(ledger?.adjustmentUnavailable).toBeTruthy();
    await expect(service.updateRecord(adminA, 'ledger', id, { revision, values: {}, adjustment: { mutationId, quantity: 0, reason: '测试' } }))
      .rejects.toThrow('库存调整尚未启用');
    await expect(service.updateRecord(adminA, 'ledger', id, { revision, values: { 最小库存量: 2 } })).resolves.toEqual({ updated: true });
    expect(gateway.updateRecord).toHaveBeenCalledTimes(1);
  });

  it('uses inventory update permission for both edit routes and lets both borrow buildings manage their shared note', () => {
    const path = '/api/inventory-management/records/borrow/recFixture1/edit';
    for (const method of ['GET', 'PATCH']) {
      expect(classifyBusinessRequest(path, method).permission).toEqual({ module: 'inventory', action: 'update' });
    }
    expect(canEditInventoryRecord(adminA, { building: 'A楼' })).toBe(true);
    expect(canEditInventoryRecord(adminA, { building: 'B楼' })).toBe(false);
    expect(canEditInventoryRecord(adminB, { building: 'A楼', destinationBuilding: 'B楼' })).toBe(true);
    expect(canEditInventoryRecord(viewer, { building: 'A楼' })).toBe(false);
    const denied = { ...adminB, personalRules: [
      { id: 'deny-a-update', module: 'inventory', actions: ['update'], effect: 'deny', buildings: ['A楼'], specialties: null },
    ] } satisfies AccessPrincipal;
    expect(canEditInventoryRecord(denied, { building: 'A楼', destinationBuilding: 'B楼' })).toBe(false);
  });

  it('checks the authoritative record building before reading the edit schema or writing', async () => {
    const { service, gateway, management } = fixture({ 楼栋: 'B楼', 入库来源: '采购:fixture' });
    await expect(service.getForm(viewer, 'inbound', id)).rejects.toBeInstanceOf(ForbiddenException);
    expect(management.resolveRecordEditSource).not.toHaveBeenCalled();
    await expect(service.updateRecord(adminA, 'inbound', id, {
      revision: '0'.repeat(64), values: { 管理备注: '不应写入' },
    })).rejects.toBeInstanceOf(ForbiddenException);
    expect(gateway.getFieldSchemas).not.toHaveBeenCalled();
    expect(gateway.ensureTextField).not.toHaveBeenCalled();
    expect(gateway.updateRecord).not.toHaveBeenCalled();
  });

  it('enforces the same ledger update permission and building scope for form, write, and photo staging', async () => {
    const { service, gateway, photos } = fixture({
      楼栋: 'A楼', 物品类别号: 'A2301', 最小库存量: 2,
    }, [{ fieldName: '最小库存量', type: 2 }]);
    const supervisor = { role: 'building_admin', purchaseBuilding: 'A楼' } satisfies AccessPrincipal;
    const outside = { ...supervisor, purchaseBuilding: 'B楼' } satisfies AccessPrincipal;
    const { revision } = await service.getForm(supervisor, 'ledger', id);
    for (const rejected of [viewer, outside, { ...supervisor, requiresPasswordChange: true }]) {
      await expect(service.getForm(rejected, 'ledger', id)).rejects.toBeInstanceOf(ForbiddenException);
      await expect(service.updateRecord(rejected, 'ledger', id, { revision, values: { 最小库存量: 3 } }))
        .rejects.toBeInstanceOf(ForbiddenException);
      await expect(service.stageLedgerPhotos(rejected, id, 'photos-blocked', []))
        .rejects.toBeInstanceOf(ForbiddenException);
    }
    expect(gateway.updateRecord).not.toHaveBeenCalled();
    expect(photos.stageLedgerEdit).not.toHaveBeenCalled();
  });

  it('allows a management note without changing a purchase-linked inbound or its quantities', async () => {
    const record = { 楼栋: 'A楼', 入库来源: '采购:fixture', 入库日期: 1796000400000, 入库数量: 8 };
    const { service, gateway, management } = fixture(record, [
      { fieldName: '入库日期', type: 5 }, { fieldName: '入库数量', type: 2 },
    ]);
    const { revision, fields } = await service.getForm(adminA, 'inbound', id);
    expect(fields.map(field => field.key)).toEqual(['管理备注']);
    await expect(service.updateRecord(adminA, 'inbound', id, { revision, values: { 入库数量: 2 } }))
      .rejects.toThrow('不允许编辑的字段');
    expect(gateway.ensureTextField).not.toHaveBeenCalled();
    // Feishu persisted the patch, but the first response was lost.
    gateway.updateRecord.mockImplementationOnce(async (_app, _table, _id, patch) => {
      Object.assign(record, patch);
      throw new Error('fixture lost response');
    });
    const values = { 管理备注: '核对：A、B\n已登记。' };
    await expect(service.updateRecord(adminA, 'inbound', id, { revision, values })).resolves.toEqual({ updated: true });
    await expect(service.updateRecord(adminA, 'inbound', id, { revision, values })).resolves.toEqual({ updated: false });
    expect(gateway.ensureTextField).toHaveBeenCalledTimes(1);
    expect(gateway.updateRecord).toHaveBeenCalledTimes(1);
    expect(gateway.updateRecord).toHaveBeenCalledWith('fixture', 'inbound', id, values, 'inbound');
    expect(record.入库数量).toBe(8);
    expect(management.invalidateCache).toHaveBeenCalled();
  });

  it('prevents a stale editor from overwriting a saved minimum quantity', async () => {
    const { service, gateway } = fixture({ 楼栋: 'A楼', 物品类别号: 'A2301', 最小库存量: 1 },
      [{ fieldName: '最小库存量', type: 2 }]);
    const { revision } = await service.getForm(adminA, 'ledger', id);
    await expect(service.updateRecord(adminA, 'ledger', id, { revision, values: { 最小库存量: 3 } }))
      .resolves.toEqual({ updated: true });
    await expect(service.updateRecord(adminA, 'ledger', id, { revision, values: { 最小库存量: 4 } }))
      .rejects.toBeInstanceOf(ConflictException);
    expect(gateway.updateRecord).toHaveBeenCalledTimes(1);
  });

  it('lets the administrator edit a ledger row and saves to that same Feishu record', async () => {
    const saved = { 楼栋: 'D楼', 物品类别号: 'A2301', 品牌: '原品牌', 剩余库存: 6 };
    const { service, gateway, management } = fixture(saved, [{ fieldName: '品牌', type: 1 }]);
    const administrator = { role: 'admin', purchaseBuilding: null } satisfies AccessPrincipal;
    const { revision, fields } = await service.getForm(administrator, 'ledger', id);
    expect(fields.map(field => field.key)).toEqual(['品牌', '管理备注']);

    const values = { 品牌: '更新品牌', 管理备注: '仓储现场复核\n标签已更换' };
    await expect(service.updateRecord(administrator, 'ledger', id, { revision, values })).resolves.toEqual({ updated: true });

    expect(gateway.ensureTextField).toHaveBeenCalledWith('fixture', 'ledger', '管理备注', 'ledger');
    expect(gateway.updateRecord).toHaveBeenCalledWith('fixture', 'ledger', id, values, 'ledger');
    expect(saved).toMatchObject({ ...values, 剩余库存: 6 });
    expect(management.invalidateCache).toHaveBeenCalled();
  });

  it('validates the ledger location against its own building and synchronizes the zone', async () => {
    const key = '存放位置（程序）';
    const saved = { 楼栋: 'A楼', 物品类别号: 'A2301', [key]: 'A-旧库位', 库内外: ['库外'] };
    const { service, gateway, locations } = fixture(saved, [
      { fieldName: key, type: 3, optionNames: ['A-旧库位', 'A-新库位', 'B-库位'] },
      { fieldName: '库内外', type: 4 },
    ]);
    const { revision } = await service.getForm(adminA, 'ledger', id);
    await expect(service.updateRecord(adminA, 'ledger', id, { revision, values: { [key]: 'B-库位' } }))
      .rejects.toThrow('不属于当前楼栋');
    expect(gateway.updateRecord).not.toHaveBeenCalled();
    await expect(service.updateRecord(adminA, 'ledger', id, { revision, values: { [key]: 'A-新库位' } }))
      .resolves.toEqual({ updated: true });
    expect(locations.resolveSelectedLocation).toHaveBeenCalledWith('A楼', 'recLocation', 'A-新库位');
    expect(saved).toMatchObject({ [key]: 'A-新库位', 库内外: ['库内'] });
  });

  it('blocks a change that would make the same SKU disagree across buildings', async () => {
    const saved = { 楼栋: 'A楼', 物品类别号: 'A2301', 名称: '原工具' };
    const { service, gateway } = fixture(saved, [{ fieldName: '名称', type: 1 }]);
    gateway.searchRecords.mockResolvedValueOnce([{ record_id: 'recFixtureB', fields: {
      楼栋: 'B楼', 物品类别号: 'A2301', 名称: '原工具',
    } }]);
    const { revision } = await service.getForm(adminA, 'ledger', id);
    await expect(service.updateRecord(adminA, 'ledger', id, { revision, values: { 名称: '改后工具' } }))
      .rejects.toThrow('名称和规格需要保持一致');
    expect(gateway.updateRecord).not.toHaveBeenCalled();
  });

  it('keeps the secondary category consistent with the SKU and its existing primary category', async () => {
    const { service, gateway } = fixture({ 楼栋: 'A楼', 物品类别号: 'A2301', 一级分类: '备件', 二级分类: '常备件A2' }, [
      { fieldName: '一级分类', type: 3, optionNames: ['备件', '工具'] },
      { fieldName: '二级分类', type: 3, optionNames: ['常备件A2', '工具B1'] },
    ]);
    const { revision } = await service.getForm(adminA, 'ledger', id);
    await expect(service.updateRecord(adminA, 'ledger', id, { revision, values: { 二级分类: '工具B1' } }))
      .rejects.toThrow('二级分类必须与物品类别号对应');
    gateway.searchRecords.mockResolvedValueOnce([{ record_id: 'recFixtureB', fields: { 一级分类: '备件' } }]);
    await expect(service.updateRecord(adminA, 'ledger', id, { revision, values: { 一级分类: '工具' } }))
      .rejects.toThrow('所选二级分类已归属其他一级分类');
    expect(gateway.updateRecord).not.toHaveBeenCalled();
  });

  it('keeps linked ledger facts intact for inbound recovery but lets the row keep a note', async () => {
    const saved = { 楼栋: 'A楼', 物品类别号: 'A2301', 入库创建标识: '采购:recExecution', 最小库存量: 2 };
    const { service, gateway } = fixture(saved, [{ fieldName: '最小库存量', type: 2 }]);
    const { revision, fields } = await service.getForm(adminA, 'ledger', id);
    expect(fields.map(field => field.key)).toEqual(['管理备注']);
    await expect(service.updateRecord(adminA, 'ledger', id, { revision, values: { 最小库存量: 4 } }))
      .rejects.toThrow('不允许编辑的字段');
    await expect(service.updateRecord(adminA, 'ledger', id, { revision, values: { 管理备注: '已核对' } }))
      .resolves.toEqual({ updated: true });
    expect(gateway.updateRecord).toHaveBeenCalledTimes(1);
    expect(saved).toMatchObject({ 最小库存量: 2, 管理备注: '已核对' });
  });

  it('relocates a purchase-created ledger by exact directory ID and leaves its receipt untouched', async () => {
    const key = '存放位置（程序）';
    const saved = { 楼栋: 'A楼', 物品类别号: 'A2301', 入库创建标识: '采购:recExecution',
      入库请求指纹: 'a'.repeat(64), [key]: 'A-旧库位', 库内外: ['库外'] };
    const receipt = { record_id: 'recInbound', fields: { 入库来源: saved.入库创建标识,
      入库请求指纹: saved.入库请求指纹, 楼栋: 'A楼', 物品类别号: 'A2301', 入库数量: 2,
      '存放位置（提交时）': 'A-旧库位', 是否添加: '是',
    } };
    const { service, gateway, locations } = fixture(saved, [
      { fieldName: key, type: 3, optionNames: ['A-旧库位'] },
      { fieldName: '库内外', type: 4 },
    ]);
    const { revision, fields } = await service.getForm(adminA, 'ledger', id);
    expect(fields).toContainEqual(expect.objectContaining({ key, directory: 'storage-location' }));
    const edit = { revision, values: { [key]: 'A-新库位' }, locationRecordId: 'recLocation' };
    await expect(service.updateRecord(adminA, 'ledger', id, edit)).rejects.toThrow('原入库尚未完成');
    expect(gateway.updateRecord).not.toHaveBeenCalled();
    gateway.searchRecords.mockResolvedValue([receipt]);
    await expect(service.updateRecord(adminA, 'ledger', id, edit)).resolves.toEqual({ updated: true });
    await expect(service.updateRecord(adminA, 'ledger', id, edit)).resolves.toEqual({ updated: false });
    expect(gateway.updateRecord).toHaveBeenCalledTimes(1);
    expect(gateway.updateRecord).toHaveBeenCalledWith('fixture', 'ledger', id, { [key]: 'A-新库位', 库内外: ['库内'] }, 'ledger');
    expect(locations.list).not.toHaveBeenCalled();
    expect(locations.resolveSelectedLocation).toHaveBeenCalledWith('A楼', 'recLocation', 'A-新库位');
    expect(receipt.fields['存放位置（提交时）']).toBe('A-旧库位');
    expect(saved.入库请求指纹).toBe('a'.repeat(64));
  });

  it('uses the linked native SKU ledger for the movement specialty scope', async () => {
    const { service, gateway } = fixture({
      楼栋: 'A楼', '物品类别号（程序）': 'A2301', 出库库存记录ID: 'recNativeLedger',
    });
    gateway.tryGetRecord.mockImplementationOnce(async () => ({
      record_id: id, fields: { 楼栋: 'A楼', '物品类别号（程序）': 'A2301', 出库库存记录ID: 'recNativeLedger' },
    }));
    gateway.tryGetRecord.mockResolvedValueOnce({
      record_id: 'recNativeLedger', fields: { 楼栋: 'A楼', 物品类别号: 'A2301', '所属专业/设备/所持人': '电气' },
    });
    const employee = { role: 'professional_engineer', purchaseBuilding: 'A楼', specialties: ['电气'] } satisfies AccessPrincipal;
    await expect(service.getForm(employee, 'outbound', id)).resolves.toMatchObject({
      fields: [expect.objectContaining({ key: '管理备注' })],
    });
    expect(gateway.tryGetRecord).toHaveBeenCalledWith('fixture', 'ledger', 'recNativeLedger', 'ledger');
  });

  it('rejects changes made after form validation but before the PUT', async () => {
    const saved = { 楼栋: 'A楼', 入库来源: '采购:recExecution', 管理备注: '原内容' };
    const { service, gateway } = fixture(saved);
    const { revision } = await service.getForm(adminA, 'inbound', id);
    gateway.ensureTextField.mockImplementationOnce(async () => { saved.管理备注 = '飞书直接修改'; });
    await expect(service.updateRecord(adminA, 'inbound', id, { revision, values: { 管理备注: '页面修改' } }))
      .rejects.toBeInstanceOf(ConflictException);
    expect(gateway.updateRecord).not.toHaveBeenCalled();
    expect(saved.管理备注).toBe('飞书直接修改');
  });

  it('re-reads a stale Feishu response without issuing another write', async () => {
    const saved = { 楼栋: 'A楼', 入库来源: '采购:recExecution', 管理备注: '旧值' };
    const { service, gateway } = fixture(saved, [{ fieldName: '管理备注', type: 1 }]);
    const { revision } = await service.getForm(adminA, 'inbound', id);
    gateway.updateRecord.mockImplementationOnce(async (_app, _table, _id, patch) => {
      gateway.tryGetRecord.mockResolvedValueOnce({ record_id: id, fields: { ...saved } });
      return Object.assign(saved, patch);
    });
    await expect(service.updateRecord(adminA, 'inbound', id, { revision, values: { 管理备注: '新值' } }))
      .resolves.toEqual({ updated: true });
    expect(gateway.updateRecord).toHaveBeenCalledTimes(1);
  });

  it('reports an explicitly rejected Feishu write as rejected after reading the original record', async () => {
    const { service, gateway } = fixture({ 楼栋: 'A楼', 管理备注: '旧值' }, [{ fieldName: '管理备注', type: 1 }]);
    const { revision } = await service.getForm(adminA, 'inbound', id);
    gateway.updateRecord.mockRejectedValueOnce(new InventoryWorkflowRecordDefinitelyNotWrittenError('入库填写', new Error('fixture')));
    await expect(service.updateRecord(adminA, 'inbound', id, { revision, values: { 管理备注: '新值' } }))
      .rejects.toThrow('多维表拒绝保存');
    expect(gateway.updateRecord).toHaveBeenCalledTimes(1);
  });
});
