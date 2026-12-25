import { BadRequestException } from '@nestjs/common';
import { extractDisplayText } from '../../common/feishu/bitable-direct-read';
import { resolveInventoryUnitForWrite } from './inventory-inbound-catalog.rules';
import type { InventoryWorkflowFieldSchema } from './inventory-workflow.gateway';
import { INVENTORY_LEGACY_SPECIFICATION_FIELD, INVENTORY_LEGACY_SPECIALTY_FIELD, INVENTORY_SPECIFICATION_FIELD_NAMES, INVENTORY_SPECIALTY_FIELD_NAMES } from '../../../shared/inventory-movement-metadata';

export const ledgerTextOrSelectFields = new Set(['名称', ...INVENTORY_SPECIFICATION_FIELD_NAMES, ...INVENTORY_SPECIALTY_FIELD_NAMES, '品牌', '计数单位']);

export function inventorySpecificationFieldName(schema: readonly InventoryWorkflowFieldSchema[]): string {
  return INVENTORY_SPECIFICATION_FIELD_NAMES.find(name => schema.some(field => field.fieldName === name && field.writable &&
    (field.type === 1 || field.type === 3))) || INVENTORY_LEGACY_SPECIFICATION_FIELD;
}

export function inventorySpecialtyFieldName(schema: readonly InventoryWorkflowFieldSchema[]): string {
  return INVENTORY_SPECIALTY_FIELD_NAMES.find(name => schema.some(field => field.fieldName === name && field.writable &&
    (field.type === 1 || field.type === 3))) || INVENTORY_LEGACY_SPECIALTY_FIELD;
}

export function inventoryMaterialFieldName(name: string, schema: readonly InventoryWorkflowFieldSchema[]): string {
  if (name === INVENTORY_LEGACY_SPECIFICATION_FIELD) return inventorySpecificationFieldName(schema);
  if (name === INVENTORY_LEGACY_SPECIALTY_FIELD) return inventorySpecialtyFieldName(schema);
  return name;
}

export function inventoryUnitOptions(schema: readonly InventoryWorkflowFieldSchema[]): string[] | undefined {
  return schema.find(field => field.fieldName === '计数单位' && field.type === 3)?.optionNames;
}

export function inventoryUnitWriteFields(value: unknown, optionNames?: readonly string[]): { 计数单位?: string } {
  if (!extractDisplayText(value).trim()) return {};
  const unit = resolveInventoryUnitForWrite(value, optionNames);
  if (!unit) throw new BadRequestException('计数单位存在多个值或匹配到多个同名选项，请核对台账和目标表');
  return { 计数单位: unit };
}
