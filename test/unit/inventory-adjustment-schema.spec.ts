import { configureInventoryAdjustment } from '../../scripts/configure-inventory-adjustment';
import {
  BORROW_FIELDS,
  INVENTORY_ADJUSTMENT_FIELDS,
  NATIVE_OUTBOUND_STOCK_FIELDS,
  borrowStockFormula,
  inventoryAdjustmentFormulaEnabled,
  nativeOutboundStockFormula,
  originalStockFormula,
  withInventoryAdjustmentFormula,
} from '../../shared/inventory-borrow-schema';

const ids = {
  ledgerTable: 'tblLedger', borrowTable: 'tblBorrow', outboundTable: 'tblOutbound',
  inboundTotal: 'fldIn', outboundTotal: 'fldOut', initial: 'fldInit', ledgerKey: 'fldLedgerKey',
  sourceId: 'fldBorrowSource', destinationId: 'fldBorrowTarget', quantity: 'fldBorrowQty',
  outboundLedgerId: 'fldOutboundLedger', outboundLegacyLink: 'fldLegacyLink',
  outboundQuantity: 'fldOutboundQty', outboundProgramStatus: 'fldOutboundStatus',
};
type FieldApi = Parameters<typeof configureInventoryAdjustment>[0];
type Field = Awaited<ReturnType<FieldApi['list']>>[number];
const field = (field_name: string, field_id: string, type: number): Field => ({ field_name, field_id, type });

function fixture(formula: string) {
  const balance = {
    ...field('剩余库存', 'fldBalance', 20),
    property: { formula_expression: formula, formatter: '0.###' },
    description: { text: '保留原显示说明' }, ui_type: 'Formula', is_primary: false,
  };
  const rows: Record<string, Field[]> = {
    [ids.ledgerTable]: [balance, field('当前累积入库数量', ids.inboundTotal, 19),
      field('当前累积出库数量', ids.outboundTotal, 19), field('初始化库存数量', ids.initial, 2),
      field(BORROW_FIELDS.ledgerKey, ids.ledgerKey, 1)],
    [ids.borrowTable]: [field(BORROW_FIELDS.sourceId, ids.sourceId, 1),
      field(BORROW_FIELDS.destinationId, ids.destinationId, 1), field('借调数量', ids.quantity, 2)],
    [ids.outboundTable]: [field(NATIVE_OUTBOUND_STOCK_FIELDS.ledgerRecordId, ids.outboundLedgerId, 1),
      field(NATIVE_OUTBOUND_STOCK_FIELDS.legacyLink, ids.outboundLegacyLink, 18),
      field(NATIVE_OUTBOUND_STOCK_FIELDS.quantity, ids.outboundQuantity, 2),
      field(NATIVE_OUTBOUND_STOCK_FIELDS.status, ids.outboundProgramStatus, 1)],
  };
  const api = {
    list: async (id: string) => structuredClone(rows[id]),
    create: jest.fn<FieldApi['create']>(async (id, name, type) => {
      rows[id].push(field(name, name === INVENTORY_ADJUSTMENT_FIELDS.delta ? 'fldAdjustment' : 'fldAudit', type));
    }),
    formula: jest.fn<FieldApi['formula']>(async (id, fieldId, update) => {
      expect(id).toBe(ids.ledgerTable);
      expect(fieldId).toBe(balance.field_id);
      Object.assign(balance, update);
    }),
    hasAdjustmentValues: jest.fn<FieldApi['hasAdjustmentValues']>(async () => false),
  };
  const run = (backup?: Parameters<typeof configureInventoryAdjustment>[2]) => configureInventoryAdjustment(api, {
    ledger: ids.ledgerTable, borrow: ids.borrowTable, outbound: ids.outboundTable,
  }, backup);
  return { api, run, balance, ledger: rows[ids.ledgerTable] };
}

describe('库存调整字段配置', () => {
  it.each([originalStockFormula(ids), borrowStockFormula(ids), nativeOutboundStockFormula(ids)])(
    '保留原公式及字段设置，只增加独立调整量', async (original) => {
      const { api, run, balance } = fixture(original);
      const snapshot = jest.fn();
      await expect(run()).resolves.toEqual({ ready: false, addedFields: [], fieldsNeeded: Object.values(INVENTORY_ADJUSTMENT_FIELDS) });
      expect(api.create).not.toHaveBeenCalled();
      expect(api.formula).not.toHaveBeenCalled();
      await expect(run(snapshot)).resolves.toMatchObject({ ready: true, fieldsNeeded: [] });
      expect(api.create.mock.calls).toEqual([
        [ids.ledgerTable, INVENTORY_ADJUSTMENT_FIELDS.delta, 2],
        [ids.ledgerTable, INVENTORY_ADJUSTMENT_FIELDS.audit, 1],
      ]);
      expect(balance.property.formula_expression).toBe(withInventoryAdjustmentFormula(original, ids.ledgerTable, 'fldAdjustment'));
      expect(balance).toMatchObject({ property: { formatter: '0.###' }, description: { text: '保留原显示说明' }, is_primary: false });
      expect(snapshot).toHaveBeenCalledWith(expect.objectContaining({
        tableId: ids.ledgerTable, fieldId: balance.field_id, previous: expect.objectContaining({ property: expect.objectContaining({ formula_expression: original }) }),
      }));
      await expect(run(snapshot)).resolves.toEqual({ ready: true, addedFields: [], fieldsNeeded: [] });
      expect(api.create).toHaveBeenCalledTimes(2);
      expect(api.formula).toHaveBeenCalledTimes(1);
      expect(snapshot).toHaveBeenCalledTimes(1);
    },
  );

  it('拒绝在不识别的原公式、字段类型不符或已有调整值时继续', async () => {
    const changed = fixture(`${nativeOutboundStockFormula(ids)}-1`);
    await expect(changed.run(jest.fn())).rejects.toThrow('原公式');
    expect(changed.api.create).not.toHaveBeenCalled();

    const wrongType = fixture(originalStockFormula(ids));
    wrongType.ledger.push(field(INVENTORY_ADJUSTMENT_FIELDS.delta, 'fldAdjustment', 1));
    await expect(wrongType.run(jest.fn())).rejects.toThrow(INVENTORY_ADJUSTMENT_FIELDS.delta);
    expect(wrongType.api.create).not.toHaveBeenCalled();

    const populated = fixture(originalStockFormula(ids));
    populated.ledger.push(field(INVENTORY_ADJUSTMENT_FIELDS.delta, 'fldAdjustment', 2));
    populated.api.hasAdjustmentValues.mockResolvedValue(true);
    await expect(populated.run(jest.fn())).rejects.toThrow('已有调整字段值');
    expect(populated.api.hasAdjustmentValues).toHaveBeenCalledWith(ids.ledgerTable, [INVENTORY_ADJUSTMENT_FIELDS.delta]);
    expect(populated.api.create).not.toHaveBeenCalled();
    expect(populated.api.formula).not.toHaveBeenCalled();
  });

  it('不会接受其他字段、错误方向或重复引用的调整公式', () => {
    const base = originalStockFormula(ids);
    const adjusted = withInventoryAdjustmentFormula(base, ids.ledgerTable, 'fldAdjustment');
    expect(inventoryAdjustmentFormulaEnabled(adjusted, ids.ledgerTable, 'fldAdjustment')).toBe(true);
    expect(inventoryAdjustmentFormulaEnabled(adjusted, ids.ledgerTable, 'fldOther')).toBe(false);
    expect(inventoryAdjustmentFormulaEnabled(adjusted.replace(')+IF', ')-IF'), ids.ledgerTable, 'fldAdjustment')).toBe(false);
    expect(inventoryAdjustmentFormulaEnabled(withInventoryAdjustmentFormula(adjusted, ids.ledgerTable, 'fldAdjustment'), ids.ledgerTable, 'fldAdjustment')).toBe(false);
  });
});
