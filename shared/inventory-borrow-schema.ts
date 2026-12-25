import { BORROW_RETURN_STAGE_LABELS } from './inventory-borrow-return';

export const BORROW_FIELDS = {
  ledgerKey: '程序借调台账键',
  sourceId: '借出库存记录ID',
  destinationId: '借入库存记录ID',
  destination: '去向楼栋',
  requiresReturn: '是否需要归还',
  mutation: '借调创建标识',
  fingerprint: '借调请求指纹',
} as const;

export const NATIVE_OUTBOUND_STOCK_FIELDS = {
  ledgerRecordId: '出库库存记录ID',
  legacyLink: '物品类别号',
  quantity: '出库数量',
  status: '程序出库状态',
  confirmedStatus: '已出库',
} as const;

export const INVENTORY_ADJUSTMENT_FIELDS = {
  delta: '程序库存调整量',
  audit: '程序库存调整记录',
} as const;

interface StockFormulaIds {
  ledgerTable: string;
  inboundTotal: string;
  outboundTotal: string;
  initial: string;
}
export interface BorrowStockFormulaIds extends StockFormulaIds {
  borrowTable: string;
  ledgerKey: string;
  sourceId: string;
  destinationId: string;
  quantity: string;
}

export interface NativeOutboundStockFormulaIds extends BorrowStockFormulaIds {
  outboundTable: string;
  outboundLedgerId: string;
  outboundLegacyLink: string;
  outboundQuantity: string;
  outboundProgramStatus: string;
}

export interface SkuWarehouseLookupIds {
  ledgerTable: string;
  ledgerSku: string;
  ledgerBuilding: string;
  movementTable: string;
  movementSku: string;
  movementBuilding: string;
  quantity: string;
}

export interface SkuWarehouseStockFormulaIds extends StockFormulaIds {
  borrowTotal: string;
}

export interface SkuWarehouseBorrowFormulaIds extends SkuWarehouseStockFormulaIds, BorrowStockFormulaIds {
  ledgerSku: string;
  ledgerBuilding: string;
  movementSku: string;
  sourceBuilding: string;
  destinationBuilding: string;
  mutation: string;
  requiresReturn: string;
  stage: string;
  status: string;
  evidence: string;
}

function table(id: string) {
  if (!/^tbl[a-zA-Z0-9]+$/.test(id)) throw new Error('无效的多维表标识');
  return `bitable::$table[${id}]`;
}
function field(id: string) {
  if (!/^fld[a-zA-Z0-9]+$/.test(id)) throw new Error('无效的多维表字段标识');
  return `$field[${id}]`;
}
function column(id: string) {
  return field(id).replace('$field', '$column');
}
export function originalStockFormula(ids: StockFormulaIds) {
  const ledger = table(ids.ledgerTable);
  return `${ledger}.${field(ids.inboundTotal)}-${ledger}.${field(ids.outboundTotal)}+${ledger}.${field(ids.initial)}`;
}

/** A single confirmed transfer drives both balances. Unbound historical rows contribute zero. */
export function borrowStockFormula(ids: BorrowStockFormulaIds) {
  const key = `${table(ids.ledgerTable)}.${field(ids.ledgerKey)}`;
  const sum = (binding: string) =>
    `${table(ids.borrowTable)}.FILTER(CurrentValue.${column(binding)}=${key}).${column(ids.quantity)}.LISTCOMBINE().SUM()`;
  return `${originalStockFormula(ids)}+IF(ISBLANK(${key}),0,${sum(ids.destinationId)}-${sum(ids.sourceId)})`;
}

export function nativeOutboundStockFormula(ids: NativeOutboundStockFormulaIds) {
  const key = `${table(ids.ledgerTable)}.${field(ids.ledgerKey)}`;
  const nativeOutbounds = `${table(ids.outboundTable)}.FILTER(` +
    `CurrentValue.${column(ids.outboundLedgerId)}=${key}` +
    `&&CurrentValue.${column(ids.outboundProgramStatus)}="${NATIVE_OUTBOUND_STOCK_FIELDS.confirmedStatus}"` +
    `&&ISBLANK(CurrentValue.${column(ids.outboundLegacyLink)}))`;
  return `${borrowStockFormula(ids)}-IF(ISBLANK(${key}),0,${nativeOutbounds}.${column(ids.outboundQuantity)}.LISTCOMBINE().SUM())`;
}

function adjustmentTerm(ledgerTable: string, deltaFieldId: string): string {
  const delta = `${table(ledgerTable)}.${field(deltaFieldId)}`;
  return `+IF(ISBLANK(${delta}),0,${delta})`;
}

export function withInventoryAdjustmentFormula(formula: string, ledgerTable: string, deltaFieldId: string): string {
  return `(${formula})${adjustmentTerm(ledgerTable, deltaFieldId)}`;
}

const normalizeStockFormula = (value: string) => value.replace(/"(?:[^"\\]|\\.)*"|\s+/gu, token => token.startsWith('"') ? token : '');

// The revised ledger's lookup is the only source of posted movement quantities.
// Match both orders of the two exact equality conditions, including the quantity column.
export function skuWarehouseQuantityLookupMatches(actual: string | undefined, ids: SkuWarehouseLookupIds): boolean {
  if (!actual) return false;
  const ledger = table(ids.ledgerTable);
  const sku = `CurrentValue.${column(ids.movementSku)}=${ledger}.${field(ids.ledgerSku)}`;
  const building = `CurrentValue.${column(ids.movementBuilding)}=${ledger}.${field(ids.ledgerBuilding)}`;
  const normalized = normalizeStockFormula(actual);
  return [[sku, building], [building, sku]].some(conditions =>
    normalized === normalizeStockFormula(`${table(ids.movementTable)}.FILTER(${conditions.join('&&')}).${column(ids.quantity)}.LISTCOMBINE().SUM()`));
}

export function skuWarehouseStockFormula(ids: SkuWarehouseStockFormulaIds): string {
  const ledger = table(ids.ledgerTable);
  const sum = (lookupId: string) => `SUM(${ledger}.${field(lookupId)}.MAP(IFERROR(VALUE(CurrentValue),0)))`;
  return `${ledger}.${field(ids.initial)}+${sum(ids.inboundTotal)}-${sum(ids.borrowTotal)}-${sum(ids.outboundTotal)}`;
}

// 当前累积借调数量已按物品和借出楼栋扣减所有借调，包含历史手工单。
// 借入只给匹配原单的台账加账，确认归还后两端绑定清空，按原借出楼栋冲回扣减。
export function skuWarehouseBorrowStockFormula(ids: SkuWarehouseBorrowFormulaIds): string {
  const ledger = table(ids.ledgerTable);
  const key = `${ledger}.${field(ids.ledgerKey)}`;
  const stockSku = `${ledger}.${field(ids.ledgerSku)}`;
  const building = `${ledger}.${field(ids.ledgerBuilding)}`;
  const value = (id: string) => `CurrentValue.${column(id)}`;
  const sum = (conditions: string[]) =>
    `${table(ids.borrowTable)}.FILTER(${conditions.join('&&')}).${column(ids.quantity)}.LISTCOMBINE().SUM()`;
  const programLoan = [`${value(ids.movementSku)}=${stockSku}`, `NOT(ISBLANK(${value(ids.mutation)}))`];
  const incoming = sum([
    ...programLoan, `${value(ids.destinationBuilding)}=${building}`,
    `${value(ids.destinationId)}=${key}`, `NOT(ISBLANK(${value(ids.sourceId)}))`,
  ]);
  const returned = sum([
    ...programLoan, `${value(ids.sourceBuilding)}=${building}`,
    `ISBLANK(${value(ids.sourceId)})`, `ISBLANK(${value(ids.destinationId)})`,
    `${value(ids.requiresReturn)}="是"`, `${value(ids.stage)}="${BORROW_RETURN_STAGE_LABELS.completed}"`,
    `${value(ids.status)}="已归还"`, `NOT(ISBLANK(${value(ids.evidence)}))`,
  ]);
  return `${skuWarehouseStockFormula(ids)}+IF(ISBLANK(${key}),0,${incoming}+${returned})`;
}

export function inventoryAdjustmentFormulaEnabled(formula: string, ledgerTable: string, deltaFieldId: string): boolean {
  if (!/^tbl[A-Za-z0-9]+$/.test(ledgerTable) || !/^fld[A-Za-z0-9]+$/.test(deltaFieldId)) return false;
  const normalized = normalizeStockFormula(formula);
  const suffix = `)${adjustmentTerm(ledgerTable, deltaFieldId)}`;
  return normalized.startsWith('(bitable::$table[') && normalized.endsWith(suffix) &&
    !normalized.slice(0, -suffix.length).includes(`${table(ledgerTable)}.${field(deltaFieldId)}`);
}

export function inventoryStockFormulaVariant(
  actual: string | undefined,
  expected: string,
  ledgerTable: string,
  deltaFieldId?: string,
): 'original' | 'adjusted' | null {
  if (!actual) return null;
  const normalized = normalizeStockFormula(actual);
  if (normalized === normalizeStockFormula(expected)) return 'original';
  return deltaFieldId && inventoryAdjustmentFormulaEnabled(actual, ledgerTable, deltaFieldId) &&
    normalized === normalizeStockFormula(withInventoryAdjustmentFormula(expected, ledgerTable, deltaFieldId)) ? 'adjusted' : null;
}
