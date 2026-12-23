import {
  INVENTORY_ADJUSTMENT_FIELDS, inventoryStockFormulaVariant, skuWarehouseQuantityLookupMatches, skuWarehouseStockFormula,
} from '../../../shared/inventory-borrow-schema';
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

export function hasSkuWarehouseStockFormula(ledgerTableId: string, schemas: readonly InventoryWorkflowFieldSchema[]): boolean {
  const initial = field(schemas, '初始化库存数量', 2);
  const inbound = field(schemas, '当前累积入库数量', 19);
  const outbound = field(schemas, '当前累积出库数量', 19);
  const borrow = field(schemas, '当前累积借调数量', 19);
  const remaining = field(schemas, '剩余库存', 20);
  const adjustment = field(schemas, INVENTORY_ADJUSTMENT_FIELDS.delta, 2);
  if (!initial || !inbound || !outbound || !borrow || !remaining || !/^tbl[a-zA-Z0-9]+$/u.test(ledgerTableId)) return false;
  return Boolean(inventoryStockFormulaVariant(remaining.formulaExpression, skuWarehouseStockFormula({
    ledgerTable: ledgerTableId, initial: initial.fieldId!, inboundTotal: inbound.fieldId!,
    outboundTotal: outbound.fieldId!, borrowTotal: borrow.fieldId!,
  }), ledgerTableId, adjustment?.fieldId));
}
