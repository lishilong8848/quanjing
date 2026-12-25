import { mkdtempSync, rmSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ForbiddenException } from '@nestjs/common';
import {
  BORROW_FIELDS as F,
  borrowStockFormula,
  INVENTORY_ADJUSTMENT_FIELDS,
  inventoryAdjustmentFormulaEnabled,
  NATIVE_OUTBOUND_STOCK_FIELDS as O,
  nativeOutboundStockFormula,
  skuWarehouseBorrowStockFormula,
  skuWarehouseStockFormula,
  withInventoryAdjustmentFormula,
} from '../../shared/inventory-borrow-schema';
import type { InventoryBorrowMovementCreateRequest } from '../../shared/inventory-management.interface';
import { INVENTORY_MOVEMENT_ITEM_FIELDS, INVENTORY_MOVEMENT_NATIVE_SKU_FIELD } from '../../shared/inventory-movement-metadata';
import { InventoryBorrowService } from '../../server/modules/inventory-management/inventory-borrow.service';
import { InventoryBorrowNoticeService } from '../../server/modules/inventory-management/inventory-borrow-notice.service';
import { InventoryBorrowReturnService } from '../../server/modules/inventory-management/inventory-borrow-return.service';
import { InventoryBorrowCancellationService } from '../../server/modules/inventory-management/inventory-borrow-cancellation.service';
import { BORROW_RETURN_FIELDS, parseBorrowReturnEvidence } from '../../shared/inventory-borrow-return';
import { feishuIdentityFingerprint } from '../../server/common/access/feishu-access-approved-grants';
import {
  InventoryBorrowStore,
  inventoryBorrowLedgerPath,
} from '../../server/modules/inventory-management/inventory-borrow.store';
import { InventoryMovementOperationCoordinator } from '../../server/modules/inventory-management/inventory-movement-operation-coordinator';
import { InventoryWorkflowRecordDefinitelyNotWrittenError } from '../../server/modules/inventory-management/inventory-workflow.gateway';

type Row = { record_id: string; fields: Record<string, any> };
const tables = {
  inventory: 'tblStock',
  catalog: 'tblCatalog',
  borrow: 'tblBorrow',
  outbound: 'tblOutbound',
};
const ids = {
  ledgerTable: tables.inventory,
  borrowTable: tables.borrow,
  inboundTotal: 'fldIn',
  outboundTotal: 'fldOut',
  initial: 'fldInit',
  ledgerKey: 'fldKey',
  sourceId: 'fldOrigin',
  destinationId: 'fldDest',
  quantity: 'fldQty',
};
const nativeOutboundIds = { ...ids, outboundTable: tables.outbound, outboundLedgerId: 'fldOutboundLedger',
  outboundLegacyLink: 'fldOutboundLegacy', outboundQuantity: 'fldOutboundQuantity', outboundProgramStatus: 'fldOutboundStatus' };
const groupedIds = {
  ...ids, ledgerSku: 'fldSku', ledgerBuilding: 'fldText0', borrowTotal: 'fldBorrowTotal',
  movementSku: 'fldNativeSku', sourceBuilding: 'fldFromBuilding', destinationBuilding: 'fldNew0',
  requiresReturn: 'fldNew1', mutation: 'fldNew2', stage: 'fldStageLabel', status: 'fldStatus', evidence: 'fldReturnEvidence',
};
const principal = {
  role: 'admin' as const,
  purchaseBuilding: null,
  accountId: 'test-user',
};
const request: InventoryBorrowMovementCreateRequest = {
  type: 'borrow',
  building: 'E楼',
  destinationBuilding: 'D楼',
  sku: 'A2078',
  catalogRecordId: 'recSourceCatalog',
  inventoryRecordId: 'recSource',
  clientMutationId: 'intent-borrow-1',
  applicantOpenId: 'ou_test1',
  operatorOpenId: 'ou_test2',
  reason: '测试调拨',
  quantity: 8,
  occurredAt: '2026-11-25T09:59:00Z',
  requiresReturn: false,
};
const itemFields = {
  物品类别号: 'A2078',
  名称: '应急疏散指示灯',
  '规格型号、设备序列号': '  照明/AC,DC  ',
  一级分类: 'A备品备件类',
  二级分类: '应急备件A2',
  品牌: '安防测试牌',
  '所属专业/设备/所持人': '电气',
  库内外: { value: ['库内'] },
  最小库存量: 0,
  物品单价: 23,
  专业: '电气',
  计数单位: '个',
};
const field = (
  fieldName: string,
  type: number,
  fieldId: string,
  formulaExpression?: string,
) => ({ fieldName, type, fieldId, formulaExpression, writable: type !== 20 });

describe('跨楼栋借调收支', () => {
  const previous = process.env;
  let path: string,
    rows: Record<string, Row[]>,
    failAfter = '',
    formula: string,
    zoneType: 3 | 4;
  function project(table: string, row: Row) {
    const copy = structuredClone(row),
      key = copy.fields[F.ledgerKey];
    if (table === tables.inventory) {
      const transfers = rows[tables.borrow];
      const total = (name: string) =>
        !key
          ? 0
          : transfers
              .filter((r) => r.fields[name] === key)
              .reduce((s, r) => s + r.fields['借调数量'], 0);
      const nativeDebits = key && formula.includes(nativeOutboundStockFormula(nativeOutboundIds))
        ? rows[tables.outbound].filter(({fields}) => fields[O.ledgerRecordId] === key &&
          fields[O.status] === O.confirmedStatus && !(fields[O.legacyLink]?.link_record_ids?.length))
          .reduce((sum, {fields}) => sum + fields[O.quantity], 0)
        : 0;
      const grouped = formula === skuWarehouseBorrowStockFormula(groupedIds);
      let debit = total(F.sourceId);
      if (grouped) {
        const matching = transfers.filter(({ fields }) => fields[INVENTORY_MOVEMENT_NATIVE_SKU_FIELD] === copy.fields.物品类别号 &&
          fields.借出楼栋 === copy.fields.楼栋);
        copy.fields.当前累积借调数量 = matching.reduce((n, row) => n + row.fields.借调数量, 0);
        debit = matching.filter(({ fields }) => fields.归还办理状态 !== '双方已确认归还')
          .reduce((n, row) => n + row.fields.借调数量, 0);
      }
      copy.fields['剩余库存'] =
        (copy.fields['初始化库存数量'] || 0) +
        total(F.destinationId) -
        debit - (copy.fields['当前累积出库数量'] || 0) - nativeDebits +
        (inventoryAdjustmentFormulaEnabled(formula, tables.inventory, 'fldDelta')
          ? copy.fields[INVENTORY_ADJUSTMENT_FIELDS.delta] || 0 : 0);
    }
    return copy;
  }
  const gateway = {
    invalidateRecordsCache: jest.fn(),
    ensureTextField: jest.fn().mockResolvedValue(undefined),
    getRecords: jest.fn(async (_: string, table: string, ids: string[]) =>
      ids.map((rid) =>
        project(table, rows[table].find((r) => r.record_id === rid)!),
      ),
    ),
    getFieldSchemas: jest.fn(async (_: string, table: string) =>
      table === tables.inventory
        ? [
            field('剩余库存', 20, 'fldRest', formula),
            field(F.ledgerKey, 1, ids.ledgerKey),
            field('初始化库存数量', 2, ids.initial),
            field('当前累积入库数量', 19, ids.inboundTotal),
            field('当前累积出库数量', 19, ids.outboundTotal),
            field(INVENTORY_ADJUSTMENT_FIELDS.delta, 2, 'fldDelta'),
            field('物品类别号', 1, 'fldSku'),
            ...['楼栋', '名称', '规格型号、设备序列号', '一级分类', '二级分类', '品牌', '所属专业/设备/所持人', '计数单位']
              .map((name, index) => field(name, 3, `fldText${index}`)),
            field('最小库存量', 2, 'fldMin'),
            field('物品单价', 2, 'fldPrice'),
          ]
        : table === tables.outbound ? [
            field(O.ledgerRecordId, 1, nativeOutboundIds.outboundLedgerId),
            field(O.legacyLink, 18, nativeOutboundIds.outboundLegacyLink),
            field(O.quantity, 2, nativeOutboundIds.outboundQuantity),
            field(O.status, 1, nativeOutboundIds.outboundProgramStatus),
          ] : [
            field(BORROW_RETURN_FIELDS.evidence, 1, 'fldReturnEvidence'),
            field(BORROW_RETURN_FIELDS.returnedAt, 5, 'fldReturnedAt'),
            field(BORROW_RETURN_FIELDS.confirmedAt, 5, 'fldConfirmedAt'),
            field(BORROW_RETURN_FIELDS.stageLabel, 1, 'fldStageLabel'),
            {...field('物品状态',3,'fldStatus'),optionNames:['借调中','未归还','已归还']},
            field(F.sourceId, 1, ids.sourceId),
            field(F.destinationId, 1, ids.destinationId),
            field('借调数量', 2, ids.quantity),
            field(INVENTORY_MOVEMENT_NATIVE_SKU_FIELD, 1, 'fldNativeSku'),
            ...INVENTORY_MOVEMENT_ITEM_FIELDS.map((name, index) => field(name, name === '库内外' ? zoneType : 3, `fldItem${index}`)),
            ...[F.destination, F.requiresReturn, F.mutation, F.fingerprint].map(
              (name, i) => field(name, 1, 'fldNew' + i),
            ),
          ],
    ),
    getRecord: jest.fn(async (_: string, table: string, rid: string) =>
      project(table, rows[table].find((r) => r.record_id === rid)!),
    ),
    tryGetRecord: jest.fn(async (_: string, table: string, rid: string) => {
      const row = rows[table].find(r => r.record_id === rid);
      return row ? project(table, row) : undefined;
    }),
    deleteRecordAndConfirmAbsent: jest.fn(async (_: string, table: string, rid: string) => {
      expect(table).toBe(tables.borrow);
      const index = rows[table].findIndex(row => row.record_id === rid);
      expect(index).toBeGreaterThanOrEqual(0);
      rows[table].splice(index, 1);
    }),
    searchRecords: jest.fn(
      async (q: {
        tableId: string;
        filter: {
          conjunction: 'and' | 'or';
          conditions: Array<{ field_name: string; value: string[] }>;
        };
      }) => {
        return rows[q.tableId]
          .filter((r) =>
            q.filter.conditions[
              q.filter.conjunction === 'or' ? 'some' : 'every'
            ]((cond) => r.fields[cond.field_name] === cond.value[0]),
          )
          .map((r) => project(q.tableId, r));
      },
    ),
    updateRecord: jest.fn(
      async (_: string, table: string, rid: string, fields: Row['fields']) => {
        Object.assign(
          rows[table].find((r) => r.record_id === rid)!.fields,
          fields,
        );
      },
    ),
    createRecord: jest.fn(
      async (
        _: string,
        table: string,
        fields: Row['fields'],
        _name: string,
        token: string,
      ) => {
        expect(token).toMatch(/^[a-f\d-]{36}$/);
        const record_id = 'rec' + table + rows[table].length;
        rows[table].push({ record_id, fields: structuredClone(fields) });
        if (failAfter === table) {
          failAfter = '';
          throw Error('lost response after server commit');
        }
        return record_id;
      },
    ),
  };
  const createService = (access?: unknown) =>
    new InventoryBorrowService(
      {} as never,
      gateway as never,
      new InventoryBorrowStore(join(path, 'ledger.json')),
      new InventoryMovementOperationCoordinator(),
      { invalidateCache: jest.fn() } as never,
      access as never,
    );
  function useGroupedSchema() {
    const inboundTable = 'tblInbound';
    process.env.FEISHU_WAREHOUSE_INBOUND_TABLE_ID = inboundTable;
    process.env.FEISHU_WAREHOUSE_OUTBOUND_TABLE_ID = tables.outbound;
    const lookup = (table: string, building: string, qty: string) =>
      `bitable::$table[${table}].FILTER(CurrentValue.$column[fldNativeSku]=bitable::$table[tblStock].$field[fldSku]&&CurrentValue.$column[${building}]=bitable::$table[tblStock].$field[fldText0]).$column[${qty}].LISTCOMBINE().SUM()`;
    const original = gateway.getFieldSchemas.getMockImplementation()!;
    gateway.getFieldSchemas.mockImplementation(async (app, table) => {
      if (table === inboundTable || table === tables.outbound) return [
        field('楼栋', 3, 'fldBuilding'), field(INVENTORY_MOVEMENT_NATIVE_SKU_FIELD, 1, 'fldNativeSku'),
        field(table === inboundTable ? '入库数量' : '出库数量', 2, 'fldQty'),
      ];
      const schema = (await original(app, table)).map(f => {
        if (f.fieldName === '规格型号、设备序列号') return { ...f, fieldName: '规格型号', type: 1 };
        if (f.fieldName === '所属专业/设备/所持人') return table === tables.inventory
          ? { ...f, fieldName: '所属设备', type: 1 } : { ...f, optionNames: ['配电柜'] };
        if (['名称', '品牌', '计数单位'].includes(f.fieldName)) return { ...f, type: 1 };
        if (f.fieldName === '当前累积入库数量') return { ...f, formulaExpression: lookup(inboundTable, 'fldBuilding', 'fldQty') };
        if (f.fieldName === '当前累积出库数量') return { ...f, formulaExpression: lookup(tables.outbound, 'fldBuilding', 'fldQty') };
        return f;
      });
      return table === tables.inventory
        ? [...schema, field('当前累积借调数量', 19, 'fldBorrowTotal', lookup(tables.borrow, 'fldFromBuilding', 'fldQty'))]
        : [...schema, field('借出楼栋', 3, 'fldFromBuilding')];
    });
    const stock = rows[tables.inventory][0].fields;
    delete stock['规格型号、设备序列号'];
    delete stock['所属专业/设备/所持人'];
    delete stock.专业;
    stock.规格型号 = '照明器件 A2';
    stock.所属设备 = '配电柜';
    formula = skuWarehouseBorrowStockFormula(groupedIds);
    return () => gateway.getFieldSchemas.mockImplementation(original);
  }
  beforeEach(() => {
    process.env = {
      ...previous,
      FEISHU_WAREHOUSE_APP_TOKEN: 'testApp',
      FEISHU_WAREHOUSE_INVENTORY_TABLE_ID: tables.inventory,
      FEISHU_WAREHOUSE_CATALOG_TABLE_ID: tables.catalog,
      FEISHU_WAREHOUSE_BORROW_TABLE_ID: tables.borrow,
    };
    delete process.env.FEISHU_WAREHOUSE_OUTBOUND_TABLE_ID;
    path = mkdtempSync(join(tmpdir(), 'nt-borrow-test-'));
    failAfter = '';
    formula = borrowStockFormula(ids);
    zoneType = 3;
    jest.clearAllMocks();
    rows = {
      [tables.catalog]: [
        {
          record_id: 'recSourceCatalog',
          fields: { ...itemFields, 楼栋: 'E楼' },
        },
      ],
      [tables.inventory]: [
        {
          record_id: 'recSource',
          fields: {
            ...itemFields,
            楼栋: 'E楼',
            初始化库存数量: 15,
            存放位置: 'E-1',
          },
        },
      ],
      [tables.borrow]: [],
      [tables.outbound]: [],
    };
  });
  afterEach(() => {
    rmSync(path, { recursive: true, force: true });
    process.env = previous;
  });
  it.each(['legacy', 'adjusted', 'grouped'])('同一张借调表走完延期、拒收和双方确认，两次点击只回转一笔库存（%s）', async mode => {
    const adjusted = mode === 'adjusted';
    const restore = mode === 'grouped' ? useGroupedSchema() : undefined;
    if (adjusted) formula = withInventoryAdjustmentFormula(formula, tables.inventory, 'fldDelta');
    rows[tables.inventory][0].fields[INVENTORY_ADJUSTMENT_FIELDS.delta] = 3;
    const appId = 'cli_fixture';
    const staff = (building:'E楼'|'D楼', openId:string) => ({
      role:'inventory_admin' as const, purchaseBuilding:building, displayName: building+'库管',
      accountId:'feishu-'+feishuIdentityFingerprint(appId,openId), authorizationVersion:1, openId,
    });
    const source = staff('E楼','ou_source'), destination = staff('D楼','ou_receiver');
    const people = [source,destination];
    const access = {
      currentPrincipal: (id:string) => people.find(p=>p.accountId===id),
      snapshot: () => ({appId,accounts:people.map(p=>({id:p.accountId,kind:'feishu',appId,openId:p.openId,enabled:true}))}),
    };
    const roles = {resolveApprovers: async (building:string) => people.filter(p=>p.purchaseBuilding===building).map(p=>({openId:p.openId,name:p.displayName}))};
    const store = new InventoryBorrowStore(join(path,'ledger.json')), coordinator = new InventoryMovementOperationCoordinator();
    const dashboard = {invalidateCache: jest.fn()};
    const borrows = new InventoryBorrowService({} as never,gateway as never,store,coordinator,dashboard as never);
    const returns = new InventoryBorrowReturnService(store,borrows,gateway as never,coordinator,roles as never,access as never,dashboard as never,{} as never);
    const timestamp = Date.now(), hour = 3600000;
    const at = (hours:number) => new Date(timestamp + hours*hour).toISOString();
    const {recordId} = await borrows.create({...request, requiresReturn:true, occurredAt:at(-24), expectedReturnAt:at(1)}, principal);
    const quantities = () => rows[tables.inventory].map(row=>project(tables.inventory,row).fields['剩余库存']);
    const row = rows[tables.borrow][0];
    if (mode === 'grouped') {
      expect(row.fields).toMatchObject({ 规格型号: '照明器件 A2', '所属专业/设备/所持人': '配电柜' });
      expect(rows[tables.inventory][1].fields).toMatchObject({ 规格型号: '照明器件 A2', 所属设备: '配电柜' });
    }
    const initial = await returns.getDetail(recordId,destination);
    const extended = await returns.apply(recordId,{revision:initial.revision,clientMutationId:'dest-extend-1',action:'extend',expectedReturnAt:at(5)},destination);
    expect(row.fields['预期归还时间']).toBe(Date.parse(at(5)));
    const reported = await returns.apply(recordId,{revision:extended.revision,clientMutationId:'dest-return-1',action:'report-return',returnedAt:at(-2)},destination);
    expect(reported.stage).toBe('awaiting-receipt');
    expect(quantities()).toEqual([adjusted ? 10 : 7, 8]);
    const postponed = await returns.apply(recordId,{revision:reported.revision,clientMutationId:'source-extend-1',action:'extend',expectedReturnAt:at(10)},source);
    expect(row.fields[BORROW_RETURN_FIELDS.returnedAt]).toBeNull();
    await expect(returns.apply(recordId,{revision:reported.revision,clientMutationId:'source-late-1',action:'confirm-receipt'},source)).rejects.toThrow();
    const again = await returns.apply(recordId,{revision:postponed.revision,clientMutationId:'dest-return-2',action:'report-return',returnedAt:at(-1)},destination);
    const confirm = {revision:again.revision,clientMutationId:'source-confirm-1',action:'confirm-receipt' as const};
    rows[tables.inventory][1].fields['初始化库存数量']=-1;
    await expect(returns.apply(recordId,confirm,source)).rejects.toThrow('库存不足');
    rows[tables.inventory][1].fields['初始化库存数量']=0;
    const duplicate = await Promise.all([returns.apply(recordId,confirm,source),returns.apply(recordId,confirm,source)]);
    expect(duplicate.map(detail=>detail.stage)).toEqual(['completed','completed']);
    expect(row.fields['物品状态']).toBe('已归还');
    expect(parseBorrowReturnEvidence(row.fields[BORROW_RETURN_FIELDS.evidence])).toMatchObject({stage:'completed',sourceInventoryId:'recSource',destinationInventoryId:rows[tables.inventory][1].record_id});
    expect(quantities()).toEqual([adjusted ? 18 : 15, 0]);
    expect(rows[tables.inventory][0].fields['初始化库存数量']).toBe(15);
    expect(rows[tables.borrow]).toHaveLength(1);
    const cancel = cancellationService();
    const preview = await cancel.preview(recordId, principal);
    expect(preview.stockWillReverse).toBe(false);
    await expect(cancel.cancel(recordId, { revision: preview.revision, clientMutationId: 'cancel-returned' }, principal))
      .resolves.toMatchObject({ stockReversed: false });
    expect(quantities()).toEqual([adjusted ? 18 : 15, 0]);
    expect(rows[tables.borrow]).toHaveLength(0);
    restore?.();
  });
  it('只扣借出的旧公式不能受理新借调，启用收支后保留手工借出且退回一次', async () => {
    const restore = useGroupedSchema();
    try {
      formula = skuWarehouseStockFormula(groupedIds);
      await expect(createService().create(request, principal)).rejects.toThrow('只扣减借出数量');
      expect(gateway.createRecord).not.toHaveBeenCalled();
      expect(gateway.updateRecord).not.toHaveBeenCalled();
      formula = skuWarehouseBorrowStockFormula(groupedIds);
      rows[tables.inventory].push({ record_id: 'recDuplicate', fields: { ...rows[tables.inventory][0].fields } });
      await expect(createService().create(request, principal)).rejects.toThrow('重复库存台账');
      expect(gateway.createRecord).not.toHaveBeenCalled();
      expect(gateway.updateRecord).not.toHaveBeenCalled();
      rows[tables.inventory].pop();
      rows[tables.borrow].push({ record_id: 'recManual', fields: {
        [INVENTORY_MOVEMENT_NATIVE_SKU_FIELD]: request.sku, 借出楼栋: request.building, 借调数量: 2,
      } });
      const receipt = await createService().create(request, principal);
      expect(stocks()).toEqual([5, 8]);
      const cancel = cancellationService();
      const preview = await cancel.preview(receipt.recordId, principal);
      await cancel.cancel(receipt.recordId, { clientMutationId: 'cancel-new-grouped', revision: preview.revision }, principal);
      expect(stocks()).toEqual([13, 0]);
      expect(rows[tables.borrow]).toHaveLength(1);
    } finally {
      restore();
    }
  });
  function cancellationService() {
    const store = new InventoryBorrowStore(join(path, 'ledger.json'));
    const coordinator = new InventoryMovementOperationCoordinator();
    const dashboard = { invalidateCache: jest.fn() };
    const borrow = new InventoryBorrowService({} as never, gateway as never, store, coordinator, dashboard as never);
    return new InventoryBorrowCancellationService(store, borrow, gateway as never, coordinator,
      { currentPrincipal: () => principal } as never, dashboard as never);
  }
  const stocks = () => rows[tables.inventory].map(row => project(tables.inventory, row).fields['剩余库存']);
  it('无需归还仍在账，双击撤销只删一笔借调，重启后保留回执及双方库存台账', async () => {
    const { recordId } = await createService().create(request, principal);
    const cancel = cancellationService();
    const preview = await cancel.preview(recordId, principal);
    expect(preview).toMatchObject({ status: 'ready', stockWillReverse: true, building: 'E楼', destinationBuilding: 'D楼' });
    expect(stocks()).toEqual([7, 8]);
    const input = { clientMutationId: 'cancel-active-01', revision: preview.revision };
    const result = { recordId, status: 'cancelled', stockReversed: true };
    const updatesBefore = gateway.updateRecord.mock.calls.length;
    expect(await Promise.all([cancel.cancel(recordId, input, principal), cancel.cancel(recordId, input, principal)]))
      .toEqual([result, result]);
    await expect(cancellationService().cancel(recordId, input, principal)).resolves.toEqual(result);
    await expect(createService().create(request, principal)).rejects.toThrow('已受理撤销');
    expect(gateway.deleteRecordAndConfirmAbsent).toHaveBeenCalledTimes(1);
    expect(gateway.updateRecord).toHaveBeenCalledTimes(updatesBefore);
    expect(stocks()).toEqual([15, 0]);
    expect(rows[tables.borrow]).toHaveLength(0);
    expect(await new InventoryBorrowStore(join(path, 'ledger.json')).listCompleted()).toEqual([]);
  });
  it('确认后借入楼已出库、借调凭证只剩单边绑定或本地有归还待核对时拦截删除', async () => {
    const { recordId } = await createService().create(request, principal);
    const cancel = cancellationService();
    const { revision } = await cancel.preview(recordId, principal);
    const input = { clientMutationId: 'cancel-low-stock', revision };
    rows[tables.inventory][1].fields['当前累积出库数量'] = 3;
    await expect(cancel.cancel(recordId, input, principal)).rejects.toThrow('库存不足');
    expect(stocks()).toEqual([7, 5]);
    rows[tables.inventory][1].fields['当前累积出库数量'] = 0;
    const row = rows[tables.borrow][0];
    row.fields[F.destinationId] = '';
    await expect(cancel.cancel(recordId, input, principal)).rejects.toThrow('不一致');
    row.fields[F.destinationId] = rows[tables.inventory][1].record_id;
    const store = new InventoryBorrowStore(join(path, 'ledger.json'));
    const plan = (await store.getByBorrowRecord(recordId))!;
    await store.save(plan.key, p => { p.pendingReturn = { id: 'in-flight' } as never; });
    await expect(cancel.cancel(recordId, input, principal)).rejects.toThrow('不一致');
    expect(gateway.deleteRecordAndConfirmAbsent).not.toHaveBeenCalled();
  });
  it('删除成功且读回中断保护待扣库存，重启只读核对后解除保护', async () => {
    const { recordId } = await createService().create(request, principal);
    const cancel = cancellationService(), store = new InventoryBorrowStore(join(path, 'ledger.json'));
    const command = { clientMutationId: 'cancel-timeout-1', revision: (await cancel.preview(recordId, principal)).revision };
    const remove = gateway.deleteRecordAndConfirmAbsent.getMockImplementation()!;
    gateway.deleteRecordAndConfirmAbsent.mockImplementationOnce(async (...args) => {
      await remove(...args);
      gateway.tryGetRecord.mockRejectedValueOnce(new Error('read timeout'));
      throw new Error('lost DELETE acknowledgement');
    });
    await expect(cancel.cancel(recordId, command, principal)).rejects.toThrow('待核对');
    expect(await store.hasUnverifiedDebit('D楼', 'A2078')).toBe(true);
    expect(await store.listCompleted()).toEqual([]);
    await expect(cancellationService().cancel(recordId, command, principal)).resolves.toMatchObject({ stockReversed: true });
    expect(await store.hasUnverifiedDebit('D楼', 'A2078')).toBe(false);
    expect(gateway.deleteRecordAndConfirmAbsent).toHaveBeenCalledTimes(1);
    expect(stocks()).toEqual([15, 0]);
  });
  it('原 DELETE 未取得回执且原行稳定存在时，由原办理人显式恢复并重新核对借入余量', async () => {
    const { recordId } = await createService().create(request, principal);
    const cancel = cancellationService();
    const command = { clientMutationId: 'cancel-manual-resume', revision: (await cancel.preview(recordId, principal)).revision };
    const now = Date.now();
    const clock = jest.spyOn(Date, 'now').mockReturnValue(now);
    try {
      gateway.deleteRecordAndConfirmAbsent.mockRejectedValueOnce(new Error('request timeout'));
      await expect(cancel.cancel(recordId, command, principal)).rejects.toThrow('待核对');
      await expect(cancel.cancel(recordId, { ...command, resume: true }, principal)).rejects.toThrow('待核对');
      clock.mockReturnValue(now + 61_000);
      await cancel.recoverPending();
      await expect(cancellationService().preview(recordId, principal)).resolves.toMatchObject({
        status: 'ready', resumeRequired: true, clientMutationId: command.clientMutationId, revision: command.revision,
      });
      await expect(cancel.cancel(recordId, command, principal)).rejects.toThrow('待核对');
      rows[tables.inventory][1].fields['当前累积出库数量'] = 3;
      await expect(cancel.cancel(recordId, { ...command, resume: true }, principal)).rejects.toThrow('库存不足');
      expect(gateway.deleteRecordAndConfirmAbsent).toHaveBeenCalledTimes(1);
      rows[tables.inventory][1].fields['当前累积出库数量'] = 0;
      await expect(cancel.cancel(recordId, { ...command, resume: true }, principal)).resolves.toMatchObject({ stockReversed: true });
      expect(gateway.deleteRecordAndConfirmAbsent).toHaveBeenCalledTimes(2);
      expect(stocks()).toEqual([15, 0]);
    } finally {
      clock.mockRestore();
    }
  });
  it('借调回执沿用当前项目配置的持久化库存目录，也支持独立配置', () => {
    delete process.env.INVENTORY_BORROW_LEDGER_PATH;
    process.env.INVENTORY_MOVEMENT_DELETION_TASK_LEDGER_PATH = join(
      path,
      'existing.json',
    );
    expect(inventoryBorrowLedgerPath()).toBe(
      join(path, 'inventory-borrow-ledger.json'),
    );
    process.env.INVENTORY_BORROW_LEDGER_PATH = join(path, 'custom.json');
    expect(inventoryBorrowLedgerPath()).toBe(join(path, 'custom.json'));
  });
  it('同一请求并发与重启重试只借一次，缺少的目的库建账，同一笔同时扣减和增加', async () => {
    delete process.env.FEISHU_WAREHOUSE_CATALOG_TABLE_ID;
    const s = createService();
    const results = await Promise.all([
      s.create(request, principal),
      s.create(request, principal),
    ]);
    expect(results[0]).toEqual(results[1]);
    expect(await createService().create(request, principal)).toEqual(
      results[0],
    );
    const stock = rows[tables.inventory].map((r) =>
      project(tables.inventory, r),
    );
    expect(stock.map((r) => r.fields['剩余库存'])).toEqual([7, 8]);
    expect(stock[1].fields['存放位置']).toBeUndefined();
    expect(stock[1].fields['存放位置（程序）']).toBeUndefined();
    expect(stock[1].fields).toMatchObject({
      楼栋: 'D楼', 物品类别号: 'A2078', 初始化库存数量: 0, 名称: itemFields.名称,
      '规格型号、设备序列号': itemFields['规格型号、设备序列号'], 一级分类: itemFields.一级分类,
      二级分类: itemFields.二级分类, 品牌: itemFields.品牌, 计数单位: '个',
      '所属专业/设备/所持人': '电气', 最小库存量: 0, 物品单价: 23,
    });
    expect(gateway.getRecord.mock.calls.some((call) => call[1] === tables.catalog)).toBe(false);
    expect(gateway.searchRecords.mock.calls.some(([call]) => call.tableId === tables.catalog)).toBe(false);
    expect(gateway.searchRecords.mock.calls.some(([call]) => call.tableId === tables.outbound)).toBe(false);
    expect(gateway.getFieldSchemas.mock.calls.some((call) => call[1] === tables.outbound)).toBe(false);
    expect(gateway.createRecord.mock.calls.map((call) => call[1])).toEqual([tables.inventory, tables.borrow]);
    expect(rows[tables.borrow][0].fields['存放位置（提交时）']).toBe('E-1');
    expect(rows[tables.catalog]).toHaveLength(1);
    expect(rows[tables.borrow]).toHaveLength(1);
    expect(rows[tables.borrow][0].fields).toMatchObject({
      [INVENTORY_MOVEMENT_NATIVE_SKU_FIELD]: 'A2078',
      一级分类: itemFields.一级分类,
      二级分类: itemFields.二级分类,
      名称: itemFields.名称,
      '规格型号、设备序列号': itemFields['规格型号、设备序列号'],
      品牌: itemFields.品牌,
      计数单位: itemFields.计数单位,
      '所属专业/设备/所持人': itemFields['所属专业/设备/所持人'],
      库内外: '库内',
      [F.destination]: 'D楼',
      [F.requiresReturn]: '否',
      [F.sourceId]: 'recSource',
      [F.destinationId]: stock[1].record_id,
    });
    expect(rows[tables.borrow][0].fields).not.toHaveProperty('物品类别号');
    expect(rows[tables.borrow][0].fields).not.toHaveProperty('预期归还时间');
    expect(
      await new InventoryBorrowStore(join(path, 'ledger.json')).listCompleted(),
    ).toEqual([
      expect.objectContaining({
        createdDestinationInventory: true,
        requiresReturn: false,
      }),
    ]);
    await expect(
      s.create({ ...request, quantity: 2 }, principal),
    ).rejects.toThrow('不一致');
    await expect(
      s.create(
        { ...request, clientMutationId: 'other-borrow', quantity: 8 },
        principal,
      ),
    ).rejects.toThrow('库存');
  });
  it('直接写入借调物品资料，多选库内外保留单一核实选项', async () => {
    zoneType = 4;
    await createService().create(request, principal);
    expect(rows[tables.borrow][0].fields).toMatchObject({
      [INVENTORY_MOVEMENT_NATIVE_SKU_FIELD]: 'A2078',
      库内外: ['库内'],
      名称: itemFields.名称,
    });
  });

  it.each([1, 3])('跨楼建账兼容台账文本规格、品牌与单位，按借调表自身的单位类型 %i 写入并回转', async type => {
    const original = gateway.getFieldSchemas.getMockImplementation()!;
    gateway.getFieldSchemas.mockImplementation(async (...args) => (await original(...args)).map(f => {
      if (f.fieldName === '计数单位') {
        return args[1] === tables.inventory ? { ...f, type: 1 } : { ...f, type, optionNames: ['箱 '] };
      }
      return args[1] === tables.inventory && ['品牌', '规格型号、设备序列号'].includes(f.fieldName) ? { ...f, type: 1 } : f;
    }));
    try {
      rows[tables.inventory][0].fields.计数单位 = [{ text: '箱 ', type: 'text' }];
      const receipt = await createService().create(request, principal);
      expect(rows[tables.inventory][1].fields.计数单位).toBe('箱');
      expect(rows[tables.borrow][0].fields.计数单位).toBe(type === 1 ? '箱' : '箱 ');
      const cancel = cancellationService();
      const preview = await cancel.preview(receipt.recordId, principal);
      await cancel.cancel(receipt.recordId, { clientMutationId: 'test-unit-cancel', revision: preview.revision }, principal);
      expect(stocks()).toEqual([15, 0]);
    } finally {
      gateway.getFieldSchemas.mockImplementation(original);
    }
  });

  it.each(['名称', '品牌', '计数单位'])('目的台账的 %s 是只读查找引用时，原单、库存和流水都不变', async name => {
    const original = gateway.getFieldSchemas.getMockImplementation()!;
    gateway.getFieldSchemas.mockImplementation(async (...args) => (await original(...args)).map(f =>
      args[1] === tables.inventory && f.fieldName === name ? { ...f, type: 19, writable: false } : f));
    try {
      await expect(createService().create(request, principal)).rejects.toThrow(name);
      expect(gateway.createRecord).not.toHaveBeenCalled();
      expect(gateway.updateRecord).not.toHaveBeenCalled();
      expect(stocks()).toEqual([15]);
    } finally {
      gateway.getFieldSchemas.mockImplementation(original);
    }
  });
  it.each([tables.inventory, tables.borrow])(
    '在 %s 新增后丢回执，原请求从持久记录恢复且次数不增加',
    async (table) => {
      failAfter = table;
      await expect(createService().create(request, principal)).rejects.toThrow(
        '待核对',
      );
      await createService().create(request, principal);
      expect(rows[tables.inventory]).toHaveLength(2);
      expect(rows[tables.catalog]).toHaveLength(1);
      expect(rows[tables.borrow]).toHaveLength(1);
      expect(gateway.createRecord).toHaveBeenCalledTimes(2);
    },
  );
  it('按指定的来源库位扣减，即使同楼有另一个库存记录', async () => {
    rows[tables.inventory].push({
      record_id: 'recSecond',
      fields: { ...itemFields, 楼栋: 'E楼', 初始化库存数量: 11, 存放位置: 'E-2' },
    });
    await createService().create(
      { ...request, inventoryRecordId: 'recSecond' },
      principal,
    );
    expect(
      rows[tables.inventory].map(
        (r) => project(tables.inventory, r).fields['剩余库存'],
      ),
    ).toEqual([15, 3, 8]);
    expect(rows[tables.borrow][0].fields['存放位置（提交时）']).toBe('E-2');
  });
  it('派发前连接丢失时从原标识恢复，重试沿用同一飞书 client_token', async () => {
    gateway.createRecord.mockRejectedValueOnce(Error('before dispatch'));
    await expect(createService().create(request, principal)).rejects.toThrow(
      '待核对',
    );
    await createService().create(request, principal);
    const tokens = gateway.createRecord.mock.calls
      .filter((call) => call[1] === tables.inventory)
      .map((call) => call[4]);
    expect(tokens).toHaveLength(2);
    expect(tokens[1]).toBe(tokens[0]);
    expect(rows[tables.borrow]).toHaveLength(1);
  });
  it('首次明确拒绝借调后可修改再办，复用空台账，首次成功交接才通知一次建账', async () => {
    const create = gateway.createRecord.getMockImplementation()!;
    gateway.createRecord
      .mockImplementationOnce(create)
      .mockRejectedValueOnce(
        new InventoryWorkflowRecordDefinitelyNotWrittenError('借调填写'),
      );
    const store = new InventoryBorrowStore(join(path, 'ledger.json'));
    const submit = (key: string) =>
      createService().create(
        { ...request, quantity: 2, clientMutationId: key },
        principal,
      );
    await expect(submit('rejected-borrow')).rejects.toMatchObject({
      response: { code: 'BORROW_NOT_WRITTEN' },
    });
    await expect(submit('rejected-borrow')).rejects.toMatchObject({
      response: { code: 'BORROW_NOT_WRITTEN' },
    });
    expect(await store.pending()).toHaveLength(0);
    expect(rows[tables.borrow]).toHaveLength(0);
    await submit('corrected-borrow');
    await submit('later-transfer');
    expect(rows[tables.inventory]).toHaveLength(2);
    expect(rows[tables.borrow]).toHaveLength(2);
    expect(
      (await store.listCompleted()).map((r) => r.createdDestinationInventory),
    ).toEqual([true, false]);
    expect(
      rows[tables.inventory].map(
        (row) => project(tables.inventory, row).fields['剩余库存'],
      ),
    ).toEqual([11, 4]);
  });
  it('重试若明确被拒，也不能把上次未知结果标记为未写入', async () => {
    gateway.createRecord
      .mockRejectedValueOnce(Error('unknown result'))
      .mockRejectedValueOnce(
        new InventoryWorkflowRecordDefinitelyNotWrittenError('库存台账'),
      );
    const submit = () => createService().create(request, principal);
    await expect(submit()).rejects.toThrow('待核对');
    await expect(submit()).rejects.toThrow('待核对');
    const [pending] = await new InventoryBorrowStore(
      join(path, 'ledger.json'),
    ).pending();
    expect(pending.inDoubt).toBe('inventory');
    await submit();
    expect(rows[tables.borrow]).toHaveLength(1);
  });
  it('旧类别写入未确认时不访问停用表，已有借调入账才允许按原凭证核对', async () => {
    const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
    const intent = {
      type: request.type, building: request.building, destinationBuilding: 'D楼' as const,
      catalogRecordId: request.catalogRecordId, sku: request.sku, inventoryRecordId: request.inventoryRecordId,
      quantity: request.quantity, occurredAt: request.occurredAt, reason: request.reason,
      applicantOpenId: request.applicantOpenId, operatorOpenId: request.operatorOpenId,
      requiresReturn: false, clientMutationId: request.clientMutationId!,
    };
    const key = hash(intent.clientMutationId);
    const fingerprint = hash(intent);
    const store = new InventoryBorrowStore(join(path, 'ledger.json'));
    await store.accept({
      key, fingerprint, owner: hash([principal.accountId, '']), request: intent,
      authorization: principal, source: hash({ appToken: 'testApp', catalog: tables.catalog, inventory: tables.inventory, borrow: tables.borrow }),
      catalogFields: { ...itemFields, 楼栋: 'D楼' }, itemName: itemFields.名称, unit: '个', specialty: '电气',
      sourceInventoryId: 'recSource', createdDestinationInventory: true, records: {},
      inDoubt: 'catalog', inDoubtSince: Date.now(),
    });
    await expect(createService().create(request, principal)).rejects.toThrow('待核对');
    expect(gateway.createRecord).not.toHaveBeenCalled();
    expect(await store.get(key)).toMatchObject({ inDoubt: 'catalog' });

    rows[tables.inventory][0].fields[F.ledgerKey] = 'recSource';
    rows[tables.inventory].push({ record_id: 'recDest', fields: {
      ...itemFields, 楼栋: 'D楼', 初始化库存数量: 0, [F.ledgerKey]: 'recDest',
    } });
    rows[tables.borrow].push({ record_id: 'recAcknowledgedBorrow', fields: {
      物品类别号: [request.catalogRecordId], 借调数量: request.quantity, 借出楼栋: 'E楼',
      [F.destination]: 'D楼', [F.requiresReturn]: '否', [F.sourceId]: 'recSource',
      [F.destinationId]: 'recDest', [F.mutation]: '借调:' + key, [F.fingerprint]: fingerprint,
    } });
    await store.save(key, plan => {
      plan.records.inventory = 'recDest';
      plan.inDoubt = 'borrow';
    });
    await expect(createService().create(request, principal)).resolves.toHaveProperty('success', true);
    expect(gateway.createRecord).not.toHaveBeenCalled();
    expect(gateway.getRecord.mock.calls.some((call) => call[1] === tables.catalog)).toBe(false);
    expect(gateway.searchRecords.mock.calls.some(([call]) => call.tableId === tables.catalog)).toBe(false);
    expect(rows[tables.borrow][0].fields.物品类别号).toEqual([request.catalogRecordId]);
  });
  it('目的楼缺台账时必须核对双方库存后才发给去向库管一次，重试和重启不重复发', async () => {
    const read = gateway.getRecords.getMockImplementation()!;
    let readEntered!: () => void;
    let releaseRead!: () => void;
    const ready = new Promise<void>(resolve => { readEntered = resolve; });
    const release = new Promise<void>(resolve => { releaseRead = resolve; });
    gateway.getRecords.mockImplementationOnce(async (...args) => {
      readEntered();
      await release;
      return read(...args);
    });
    const roles = { resolveApprovers: jest.fn(async (building: string) => building === 'D楼'
      ? [{ openId: 'ou_receiving_manager' }, { openId: 'ou_receiving_manager' }]
      : [{ openId: 'ou_origin_manager' }]) };
    const send = jest.fn(async (_to: string, _card: object, _uuid: string, _event: string) => 'om_success');
    const notices = () => new InventoryBorrowNoticeService(
      new InventoryBorrowStore(join(path, 'ledger.json')), createService(), roles as never,
      { sendInteractiveCard: send } as never, gateway as never, {} as never,
      { enabled: () => true, now: () => Date.parse('2026-11-27T08:00:00+08:00'), directory: join(path, 'notices'), appId: () => 'cli_warehouse' },
    );
    const service = createService();
    const submission = service.create(request, principal);
    try {
      await ready;
      await notices().runPending();
      expect(send).not.toHaveBeenCalled();
    } finally {
      releaseRead();
    }
    const receipt = await submission;
    await notices().runPending();
    await expect(createService().create(request, principal)).resolves.toEqual(receipt);
    await notices().runPending();
    expect(roles.resolveApprovers.mock.calls).toEqual([['D楼', true]]);
    expect(send.mock.calls.map(([to, , , event]) => [to, event])).toEqual([['ou_receiving_manager', 'borrow:created:' + receipt.recordId]]);
    const destination = rows[tables.inventory][1];
    expect(destination.fields).toMatchObject({ 名称: itemFields.名称, 计数单位: itemFields.计数单位, 品牌: itemFields.品牌, 物品单价: 23 });
    expect(rows[tables.borrow][0].fields).toMatchObject({ [F.sourceId]: 'recSource', [F.destinationId]: destination.record_id });
  });
  it.each([false, true])('库存公式含新出库项时，借调只计已出库的原生扣减（适用调整 %s）', async (adjusted) => {
    process.env.FEISHU_WAREHOUSE_OUTBOUND_TABLE_ID = tables.outbound;
    formula = nativeOutboundStockFormula(nativeOutboundIds);
    if (adjusted) formula = withInventoryAdjustmentFormula(formula, tables.inventory, 'fldDelta');
    const source = rows[tables.inventory][0];
    source.fields[F.ledgerKey] = source.record_id;
    source.fields['当前累积出库数量'] = 2;
    source.fields[INVENTORY_ADJUSTMENT_FIELDS.delta] = 2;
    rows[tables.outbound].push(
      { record_id: 'recNativeOut', fields: { [O.ledgerRecordId]: 'recSource', [O.status]: '已出库', [O.quantity]: 2, [O.legacyLink]: { link_record_ids: [] } } },
      { record_id: 'recNativeOutEmptyLink', fields: { [O.ledgerRecordId]: 'recSource', [O.status]: '已出库', [O.quantity]: 2, [O.legacyLink]: {} } },
      { record_id: 'recPendingOut', fields: { [O.ledgerRecordId]: 'recSource', [O.status]: '待审批', [O.quantity]: 20 } },
      { record_id: 'recRejectOut', fields: { [O.ledgerRecordId]: 'recSource', [O.status]: '已驳回', [O.quantity]: 20 } },
      { record_id: 'recOldOut', fields: { [O.ledgerRecordId]: 'recSource', [O.status]: '已出库', [O.quantity]: 2, [O.legacyLink]: { link_record_ids: ['recFormerCatalog'] } } },
    );
    await expect(createService().create(request, principal)).resolves.toHaveProperty('success', true);
    expect(rows[tables.inventory].map((row) => project(tables.inventory, row).fields['剩余库存'])).toEqual([adjusted ? 3 : 1, 8]);
    expect(gateway.searchRecords.mock.calls.some(([call]) => call.tableId === tables.outbound)).toBe(true);
    await expect(createService().create({ ...request, clientMutationId: 'too-much', quantity: adjusted ? 4 : 2 }, principal)).rejects.toThrow('库存');
    expect(rows[tables.borrow]).toHaveLength(1);
  });
  it('兼容旧页面类别标识仍要先核对借出台账的楼栋和类别号', async () => {
    rows[tables.inventory].push({ record_id: 'recWrong', fields: {
      ...itemFields, 楼栋: 'D楼', 初始化库存数量: 15,
    } });
    await expect(createService().create({ ...request, inventoryRecordId: 'recWrong' }, principal)).rejects.toMatchObject({
      response: { code: 'BORROW_NOT_WRITTEN', message: expect.stringContaining('台账已变化') },
    });
    expect(gateway.createRecord).not.toHaveBeenCalled();
    expect(gateway.updateRecord).not.toHaveBeenCalled();
    expect(gateway.getRecord.mock.calls.some((call) => call[1] === tables.catalog)).toBe(false);
  });
  it('派发前源台账品牌发生变化时，不把旧元数据写入目的台账', async () => {
    const load = gateway.getRecord.getMockImplementation()!;
    gateway.getRecord.mockImplementationOnce(load).mockImplementationOnce(async (...args) => {
      rows[tables.inventory][0].fields['品牌'] = '另一个品牌';
      return load(...args);
    });
    await expect(createService().create(request, principal)).rejects.toMatchObject({
      response: { code: 'BORROW_NOT_WRITTEN', message: expect.stringContaining('资料已变化') },
    });
    expect(gateway.createRecord).not.toHaveBeenCalled();
  });
  it('派发前同一行库位调整仍只办理一次，并保留提交时库位', async () => {
    const load = gateway.getRecord.getMockImplementation()!;
    rows[tables.inventory][0].fields['存放位置（程序）'] = 'E-原库位';
    const before = rows[tables.inventory][0].fields['库内外'];
    gateway.getRecord.mockImplementationOnce(load).mockImplementationOnce(async (...args) => {
      rows[tables.inventory][0].fields['存放位置（程序）'] = 'E-新库位';
      rows[tables.inventory][0].fields['库内外'] = before === '库外' ? '库内' : '库外';
      return load(...args);
    });
    const service = createService();
    const first = await service.create(request, principal);
    const repeated = await service.create(request, principal);
    expect(repeated.recordId).toBe(first.recordId);
    expect(rows[tables.borrow]).toHaveLength(1);
    expect(rows[tables.borrow][0].fields['存放位置（提交时）']).toBe('E-原库位');
  });
  it('同一物品在另外两栋楼可同时办理，涉及待核对楼栋的申请仍会被拦住', async () => {
    rows[tables.inventory].push({
      record_id: 'recA',
      fields: { ...itemFields, 楼栋: 'A楼', 初始化库存数量: 20, 存放位置: 'A-1' },
    });
    rows[tables.catalog].push({
      record_id: 'catalogA',
      fields: { ...itemFields, 楼栋: 'A楼' },
    });
    failAfter = tables.borrow;
    await expect(createService().create(request, principal)).rejects.toThrow(
      '待核对',
    );
    const fromA = {
      ...request,
      building: 'A楼' as const,
      inventoryRecordId: 'recA',
      catalogRecordId: 'catalogA',
    };
    await expect(
      createService().create(
        { ...fromA, clientMutationId: 'overlap-transfer' },
        principal,
      ),
    ).rejects.toThrow('正在核对');
    await createService().create(
      {
        ...fromA,
        destinationBuilding: 'B楼',
        clientMutationId: 'independent-transfer',
      },
      principal,
    );
    await createService().create(request, principal);
    expect(rows[tables.borrow]).toHaveLength(2);
    expect(
      rows[tables.inventory].map(
        (row) => project(tables.inventory, row).fields['剩余库存'],
      ),
    ).toEqual([7, 12, 8, 8]);
  });
  it('受理前配置或读取失败可编辑；已受理后读取相同配置失败不会误解锁', async () => {
    const service = createService();
    formula += '_changed';
    await expect(service.create(request, principal)).rejects.toMatchObject({
      response: {
        code: 'BORROW_NOT_WRITTEN',
        message: expect.stringContaining('公式'),
      },
    });
    formula = borrowStockFormula(ids);
    gateway.searchRecords.mockRejectedValueOnce(
      Error('temporary private upstream detail'),
    );
    await expect(service.create(request, principal)).rejects.toMatchObject({
      response: {
        code: 'BORROW_NOT_WRITTEN',
        message: expect.stringContaining('读取'),
      },
    });
    expect(gateway.createRecord).not.toHaveBeenCalled();
    gateway.getFieldSchemas.mockRejectedValueOnce(
      new ForbiddenException('已拒绝访问'),
    );
    await expect(service.create(request, principal)).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    const get = jest.spyOn(InventoryBorrowStore.prototype, 'get');
    try {
      get
        .mockResolvedValueOnce(undefined)
        .mockRejectedValueOnce(Error('回执暂不可读'));
      gateway.getFieldSchemas.mockRejectedValueOnce(Error('upstream failure'));
      await expect(service.create(request, principal)).rejects.toThrow(
        '回执暂不可读',
      );
    } finally {
      get.mockRestore();
    }
    failAfter = tables.borrow;
    await expect(service.create(request, principal)).rejects.toThrow('待核对');
    formula += '_changed';
    await expect(service.create(request, principal)).rejects.toMatchObject({
      status: 503,
    });
    expect(
      await new InventoryBorrowStore(join(path, 'ledger.json')).pending(),
    ).toHaveLength(1);
    formula = borrowStockFormula(ids);
    await expect(service.create(request, principal)).resolves.toHaveProperty(
      'success',
      true,
    );
    expect(rows[tables.borrow]).toHaveLength(1);
  });
  it('超过飞书幂等窗口且仍无记录时保持待核对，不盲目重写', async () => {
    gateway.createRecord.mockRejectedValueOnce(Error('before receipt'));
    await expect(createService().create(request, principal)).rejects.toThrow(
      '待核对',
    );
    const store = new InventoryBorrowStore(join(path, 'ledger.json')),
      [pending] = await store.pending();
    await store.save(pending.key, (p) => {
      p.inDoubtSince = Date.now() - 24 * 3600000;
    });
    await expect(createService().create(request, principal)).rejects.toThrow(
      '待核对',
    );
    expect(rows[tables.borrow]).toHaveLength(0);
    expect(gateway.createRecord).toHaveBeenCalledTimes(1);
  });
  it('后台恢复已写入的借调只核对结果，原操作人撤权也不会重复写入', async () => {
    failAfter = tables.borrow;
    await expect(createService().create(request, principal)).rejects.toThrow(
      '待核对',
    );
    const store = new InventoryBorrowStore(join(path, 'ledger.json')),
      [pending] = await store.pending();
    await store.save(pending.key, (p) => {
      p.nextAttemptAt = 0;
    });
    const before = gateway.createRecord.mock.calls.length;
    await createService({
      impersonationTarget: () => undefined,
    }).recoverPending();
    expect(await store.listCompleted()).toHaveLength(1);
    expect(gateway.createRecord).toHaveBeenCalledTimes(before);
  });
  it('受理后目的台账已创建但原操作人撤权，禁止继续创建借调，不锁死后来的合法申请', async () => {
    failAfter = tables.inventory;
    await expect(createService().create(request, principal)).rejects.toThrow(
      '待核对',
    );
    const store = new InventoryBorrowStore(join(path, 'ledger.json')),
      [pending] = await store.pending();
    await store.save(pending.key, (p) => {
      p.nextAttemptAt = 0;
    });
    await createService({
      impersonationTarget: () => undefined,
    }).recoverPending();
    expect(rows[tables.borrow]).toHaveLength(0);
    expect(await store.pending()).toHaveLength(0);
    expect(await store.get(pending.key)).toHaveProperty('failed');
    await createService().create(
      { ...request, clientMutationId: 'new-authorized' },
      principal,
    );
    expect(rows[tables.borrow]).toHaveLength(1);
  });
  it('恢复时重新校验源库存，明确未出借时允许使用修改后的数量', async () => {
    failAfter = tables.inventory;
    await expect(createService().create(request, principal)).rejects.toThrow(
      '待核对',
    );
    rows[tables.inventory][0].fields['初始化库存数量'] = 3;
    await expect(
      createService().create(request, principal),
    ).rejects.toMatchObject({ response: { code: 'BORROW_NOT_WRITTEN' } });
    expect(rows[tables.borrow]).toHaveLength(0);
    await createService().create(
      { ...request, quantity: 2, clientMutationId: 'new-quantity' },
      principal,
    );
    expect(
      rows[tables.inventory].map(
        (r) => project(tables.inventory, r).fields['剩余库存'],
      ),
    ).toEqual([1, 2]);
  });
  it('复用已有去向台账，明确需要归还时写入预计时间', async () => {
    rows[tables.catalog].push({
      record_id: 'recDestCatalog',
      fields: { ...itemFields, 楼栋: 'D楼' },
    });
    rows[tables.inventory].push({
      record_id: 'recDest',
      fields: { ...itemFields, 楼栋: 'D楼', 初始化库存数量: 12 },
    });
    const returnable = {
      ...request,
      requiresReturn: true,
      expectedReturnAt: new Date(Date.now() + 86400000).toISOString(),
    };
    await createService().create(returnable, principal);
    const receipt = (
      await new InventoryBorrowStore(join(path, 'ledger.json')).listCompleted()
    )[0];
    expect(receipt).toMatchObject({
      expectedReturnAt: returnable.expectedReturnAt,
      requiresReturn: true,
      createdDestinationInventory: false,
    });
    expect(rows[tables.borrow][0].fields).toMatchObject({
      物品状态: '未归还',
      预期归还时间: Date.parse(returnable.expectedReturnAt),
      [F.requiresReturn]: '是',
    });
    expect(
      rows[tables.inventory].map(
        (r) => project(tables.inventory, r).fields['剩余库存'],
      ),
    ).toEqual([7, 20]);
    expect(gateway.createRecord).toHaveBeenCalledTimes(1);
  });
  it('旧页面缺少归还选择时不能受理新借调，原样重试已经入账的旧申请仍能查询结果', async () => {
    const {type,building,destinationBuilding,catalogRecordId,sku,inventoryRecordId,quantity,occurredAt,reason,applicantOpenId,operatorOpenId} = request;
    const recordedIntent = {type,building,destinationBuilding,catalogRecordId,sku,inventoryRecordId,quantity,occurredAt,reason,
      applicantOpenId,operatorOpenId,requiresReturn:true,expectedReturnAt:new Date(Date.now()+86_400_000).toISOString()};
    const legacy = {...recordedIntent,requiresReturn:undefined};
    const service = createService();
    await expect(service.create(legacy,principal)).rejects.toMatchObject({
      response:{code:'BORROW_NOT_WRITTEN',message:expect.stringContaining('页面版本较旧')},
    });
    expect(gateway.getFieldSchemas).not.toHaveBeenCalled();
    expect(gateway.createRecord).not.toHaveBeenCalled();

    const clientMutationId = 'legacy-' + createHash('sha256').update(JSON.stringify(recordedIntent)).digest('hex');
    const receipt = await service.create({...recordedIntent,clientMutationId},principal);
    await expect(createService().create(legacy,principal)).resolves.toEqual(receipt);
    await expect(createService().create({...legacy,quantity:1},principal)).rejects.toThrow('页面版本较旧');
    expect(rows[tables.borrow]).toHaveLength(1);
  });
  it('拒绝空归还日期、同楼、无权、公式未配置、重复目的台账，业务零写入', async () => {
    const s = createService();
    await expect(
      s.create({ ...request, requiresReturn: true }, principal),
    ).rejects.toThrow('归还');
    await expect(
      s.create({ ...request, destinationBuilding: 'E楼' }, principal),
    ).rejects.toThrow('不同');
    await expect(
      s.create(request, { role: 'guest', purchaseBuilding: null }),
    ).rejects.toThrow('权限');
    formula += '1';
    await expect(s.create(request, principal)).rejects.toThrow('公式');
    formula = borrowStockFormula(ids);
    for (const key of ['1', '2'])
      rows[tables.inventory].push({
        record_id: 'dest' + key,
        fields: { 楼栋: 'D楼', 物品类别号: 'A2078' },
      });
    await expect(s.create(request, principal)).rejects.toThrow('重复');
    expect(gateway.createRecord).not.toHaveBeenCalled();
    expect(gateway.updateRecord).not.toHaveBeenCalled();
  });
});
