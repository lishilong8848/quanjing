import type { InventoryRecordEditField } from '../../../shared/inventory-management.interface';
import { getWarehouseInventoryLocationFieldName } from '../../common/config/warehouse-inventory-location.config';
import { extractNumberValue, type BitableRecordItem } from '../../common/feishu/bitable-direct-read';
import { INVENTORY_LEDGER_ZONE_FIELD, readInventoryMovementMaterialValue } from './inventory-inbound-catalog.rules';
import type { InventoryWorkflowFieldSchema } from './inventory-workflow.gateway';
import { inventorySpecificationFieldName } from './inventory-unit-write';

const ZONES = ['库内', '库外'];

export function inventoryLedgerEditFields(
  record: BitableRecordItem,
  schemas: readonly InventoryWorkflowFieldSchema[],
): InventoryRecordEditField[] {
  const location = getWarehouseInventoryLocationFieldName();
  const definitions = [
    { key: '名称', label: '物品名称', required: true },
    { key: inventorySpecificationFieldName(schemas), label: '规格型号 / 设备序列号', required: true },
    { key: '品牌', label: '品牌' },
    { key: '一级分类', label: '一级分类', required: true },
    { key: '二级分类', label: '二级分类', required: true },
    { key: location, label: '存放位置', required: true, directory: 'storage-location' as const },
    { key: INVENTORY_LEDGER_ZONE_FIELD, label: '库内外' },
    { key: '最小库存量', label: '最小库存量' },
  ];
  const schemaByName = new Map(schemas.map((field) => [field.fieldName, field]));
  const fields: InventoryRecordEditField[] = [];
  for (const definition of definitions) {
    const { key } = definition;
    const schema = schemaByName.get(key);
    if (!schema?.writable) continue;
    const stored = record.fields?.[key];
    if (key === '最小库存量') {
      if (schema.type === 2) {
        fields.push({ ...definition, input: 'number', value: extractNumberValue(stored) });
      }
    } else if (schema.type === 3 || key === INVENTORY_LEDGER_ZONE_FIELD && (schema.type === 1 || schema.type === 4)) {
      let options = schema.type === 3 ? schema.optionNames || [] : ZONES;
      if (key === INVENTORY_LEDGER_ZONE_FIELD) options = options.filter((option) => ZONES.includes(option));
      if (options.length || 'directory' in definition) {
        fields.push({
          ...definition,
          input: 'select',
          value: readInventoryMovementMaterialValue(stored) || null,
          options: [...new Set(options)],
        });
      }
    } else if (schema.type === 1) {
      fields.push({ ...definition, input: 'text', value: textValue(stored) || null });
    }
  }
  return fields;
}

export function encodeInventoryLedgerEditValue(
  key: string,
  value: string | number | null,
  schemas: readonly InventoryWorkflowFieldSchema[],
): unknown {
  if (key === INVENTORY_LEDGER_ZONE_FIELD && schemas.some((schema) => schema.fieldName === key && schema.type === 4)) {
    return value === null ? [] : [value];
  }
  return value;
}

function textValue(raw: unknown): string {
  if (typeof raw === 'string') return raw;
  if (Array.isArray(raw)) return raw.map(textValue).join('');
  if (raw && typeof raw === 'object' && 'text' in raw && typeof raw.text === 'string') return raw.text;
  return '';
}
