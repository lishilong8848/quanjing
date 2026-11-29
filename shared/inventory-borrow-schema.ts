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
