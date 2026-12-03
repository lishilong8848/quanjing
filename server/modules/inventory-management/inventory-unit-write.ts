import { BadRequestException } from '@nestjs/common';
import { extractDisplayText } from '../../common/feishu/bitable-direct-read';
import { resolveInventoryUnitForWrite } from './inventory-inbound-catalog.rules';
import type { InventoryWorkflowFieldSchema } from './inventory-workflow.gateway';

export const ledgerTextOrSelectFields = new Set(['规格型号、设备序列号', '品牌', '计数单位']);

export function inventoryUnitOptions(schema: readonly InventoryWorkflowFieldSchema[]): string[] | undefined {
  return schema.find(field => field.fieldName === '计数单位' && field.type === 3)?.optionNames;
}

export function inventoryUnitWriteFields(value: unknown, optionNames?: readonly string[]): { 计数单位?: string } {
  if (!extractDisplayText(value).trim()) return {};
  const unit = resolveInventoryUnitForWrite(value, optionNames);
  if (!unit) throw new BadRequestException('计数单位存在多个值或匹配到多个同名选项，请核对台账和目标表');
  return { 计数单位: unit };
}
