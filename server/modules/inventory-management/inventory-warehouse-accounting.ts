import {
  BORROW_FIELDS, INVENTORY_ADJUSTMENT_FIELDS, inventoryStockFormulaVariant, skuWarehouseBorrowStockFormula,
  skuWarehouseQuantityLookupMatches, skuWarehouseStockFormula, withInventoryAdjustmentFormula,
} from '../../../shared/inventory-borrow-schema';
import { BORROW_RETURN_FIELDS } from '../../../shared/inventory-borrow-return';
import { INVENTORY_MOVEMENT_NATIVE_SKU_FIELD } from '../../../shared/inventory-movement-metadata';
import type { InventoryWorkflowFieldSchema } from './inventory-workflow.gateway';

function field(schemas: readonly InventoryWorkflowFieldSchema[], name: string, type: number) {
  const matches = schemas.filter(item => item.fieldName === name && item.type === type);
  return matches.length === 1 && matches[0].fieldId?.match(/^fld[a-zA-Z0-9]+$/u) ? matches[0] : undefined;
}

export function hasSkuWarehouseQuantityLookup(input: {
  ledgerTableId: string;
  ledger: readonly InventoryWorkflowFieldSchema[];
  movementTableId: string;
  movement: readonly InventoryWorkflowFieldSchema[];
  lookupName: string;
  skuField: string;
  buildingField: string;
  quantityField: string;
}): boolean {
  const ledgerSku = field(input.ledger, '物品类别号', 1);
  const ledgerBuilding = field(input.ledger, '楼栋', 3);
  const lookup = field(input.ledger, input.lookupName, 19);
  const movementSku = field(input.movement, input.skuField, 1);
  const movementBuilding = field(input.movement, input.buildingField, 3);
  const quantity = field(input.movement, input.quantityField, 2);
  if (!ledgerSku || !ledgerBuilding || !lookup || !movementSku?.writable || !movementBuilding?.writable || !quantity?.writable ||
      !/^tbl[a-zA-Z0-9]+$/u.test(input.ledgerTableId) || !/^tbl[a-zA-Z0-9]+$/u.test(input.movementTableId)) return false;
  return skuWarehouseQuantityLookupMatches(lookup.formulaExpression, {
    ledgerTable: input.ledgerTableId, ledgerSku: ledgerSku.fieldId!, ledgerBuilding: ledgerBuilding.fieldId!,
    movementTable: input.movementTableId, movementSku: movementSku.fieldId!, movementBuilding: movementBuilding.fieldId!,
    quantity: quantity.fieldId!,
  });
}

function skuWarehouseStock(ledgerTableId: string, schemas: readonly InventoryWorkflowFieldSchema[]) {
  const initial = field(schemas, '初始化库存数量', 2);
  const inbound = field(schemas, '当前累积入库数量', 19);
  const outbound = field(schemas, '当前累积出库数量', 19);
  const borrow = field(schemas, '当前累积借调数量', 19);
  const remaining = field(schemas, '剩余库存', 20);
  const adjustment = field(schemas, INVENTORY_ADJUSTMENT_FIELDS.delta, 2);
  if (!initial || !inbound || !outbound || !borrow || !remaining || !/^tbl[a-zA-Z0-9]+$/u.test(ledgerTableId)) return;
  const ids = {
    ledgerTable: ledgerTableId, initial: initial.fieldId!, inboundTotal: inbound.fieldId!,
    outboundTotal: outbound.fieldId!, borrowTotal: borrow.fieldId!,
  };
  const variant = (formula: string) =>
    inventoryStockFormulaVariant(remaining.formulaExpression, formula, ledgerTableId, adjustment?.fieldId);
  return { ids, variant, adjustmentId: adjustment?.fieldId };
}

export function hasSkuWarehouseStockFormula(ledgerTableId: string, schemas: readonly InventoryWorkflowFieldSchema[]): boolean {
  const stock = skuWarehouseStock(ledgerTableId, schemas);
  return Boolean(stock?.variant(skuWarehouseStockFormula(stock.ids)));
}

/** Both the configuration tool and the write paths must recognise the same exact formula and lookup. */
export function skuWarehouseBorrowAccounting(
  ledgerTableId: string, ledger: readonly InventoryWorkflowFieldSchema[],
  borrowTableId: string, borrow: readonly InventoryWorkflowFieldSchema[],
) {
  const stock = skuWarehouseStock(ledgerTableId, ledger);
  if (!stock || !hasSkuWarehouseQuantityLookup({
    ledgerTableId, ledger, movementTableId: borrowTableId, movement: borrow,
    lookupName: '当前累积借调数量', skuField: INVENTORY_MOVEMENT_NATIVE_SKU_FIELD,
    buildingField: '借出楼栋', quantityField: '借调数量',
  })) return;
  const key = field(ledger, BORROW_FIELDS.ledgerKey, 1);
  const source = field(borrow, BORROW_FIELDS.sourceId, 1);
  const destination = field(borrow, BORROW_FIELDS.destinationId, 1);
  const target = field(borrow, BORROW_FIELDS.destination, 1);
  const mutation = field(borrow, BORROW_FIELDS.mutation, 1);
  const requiresReturn = field(borrow, BORROW_FIELDS.requiresReturn, 1);
  const stage = field(borrow, BORROW_RETURN_FIELDS.stageLabel, 1);
  const status = field(borrow, '物品状态', 3);
  const evidence = field(borrow, BORROW_RETURN_FIELDS.evidence, 1);
  if (![key, source, destination, target, mutation, requiresReturn, stage, status, evidence].every(f => f?.writable)) return;
  const original = skuWarehouseStockFormula(stock.ids);
  const candidate = skuWarehouseBorrowStockFormula({
    ...stock.ids, borrowTable: borrowTableId,
    ledgerSku: field(ledger, '物品类别号', 1)!.fieldId!, ledgerBuilding: field(ledger, '楼栋', 3)!.fieldId!,
    movementSku: field(borrow, INVENTORY_MOVEMENT_NATIVE_SKU_FIELD, 1)!.fieldId!,
    sourceBuilding: field(borrow, '借出楼栋', 3)!.fieldId!, quantity: field(borrow, '借调数量', 2)!.fieldId!,
    ledgerKey: key!.fieldId!, sourceId: source!.fieldId!, destinationId: destination!.fieldId!,
    destinationBuilding: target!.fieldId!, mutation: mutation!.fieldId!, requiresReturn: requiresReturn!.fieldId!,
    stage: stage!.fieldId!, status: status!.fieldId!, evidence: evidence!.fieldId!,
  });
  const enabled = stock.variant(candidate);
  const variant = enabled ?? stock.variant(original);
  if (!variant) return;
  const adjustmentEnabled = variant === 'adjusted';
  const withAdjustment = (formula: string) => adjustmentEnabled
    ? withInventoryAdjustmentFormula(formula, ledgerTableId, stock.adjustmentId!) : formula;
  return { enabled: Boolean(enabled), adjustmentEnabled, original: withAdjustment(original), candidate: withAdjustment(candidate) };
}
