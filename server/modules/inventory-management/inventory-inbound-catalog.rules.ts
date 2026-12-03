import type {
  InventoryNewItemInput,
  PurchaseInboundNewItemInput,
  WarehouseBuilding,
  WarehouseStorageLocationCategory,
} from '../../../shared/inventory-management.interface';
import { INVENTORY_MOVEMENT_ITEM_FIELDS } from '../../../shared/inventory-movement-metadata';
import { getWarehouseInventoryLocationFieldName } from '../../common/config/warehouse-inventory-location.config';
import { normalizeProfessionalScope } from '../../../shared/professional-access';
import { recordProfessionalSpecialty } from '../../common/access/professional-record-scope';
import { extractDisplayText, type BitableRecordItem } from '../../common/feishu/bitable-direct-read';

export const INVENTORY_LEDGER_SPECIALTY_FIELD = '所属专业/设备/所持人';
export const INVENTORY_LEDGER_ZONE_FIELD = '库内外';
export type InventoryMovementZoneFieldType = 3 | 4;

export function buildInventoryMovementMaterialFields(
  fields: BitableRecordItem['fields'],
  locationCategory?: WarehouseStorageLocationCategory,
  zoneFieldType: InventoryMovementZoneFieldType = 3,
  unitOptionNames?: readonly string[],
): Record<string, string | string[]> {
  const snapshot: Record<string, string | string[]> = {};
  for (const name of INVENTORY_MOVEMENT_ITEM_FIELDS) {
    const value = name === INVENTORY_LEDGER_ZONE_FIELD && locationCategory
      ? locationCategory
      : name === '计数单位'
        ? resolveInventoryUnitForWrite(fields?.[name], unitOptionNames)
        : readInventoryMovementMaterialValue(fields?.[name]);
    if (value && (name !== INVENTORY_LEDGER_ZONE_FIELD || value === '库内' || value === '库外')) {
      snapshot[name] = name === INVENTORY_LEDGER_ZONE_FIELD && zoneFieldType === 4 ? [value] : value;
    }
  }
  return snapshot;
}

export function readInventoryMovementMaterialValue(value: unknown): string {
  return singleMaterialLabel(value, false);
}

export function readInventoryUnit(value: unknown): string {
  return singleMaterialLabel(value, true);
}

// Write the actual option label if a legacy select stores padding. Text fields use the clean unit.
export function resolveInventoryUnitForWrite(value: unknown, optionNames?: readonly string[]): string {
  const unit = readInventoryUnit(value);
  if (!unit || !optionNames || optionNames.includes(unit)) return unit;
  const exact = readInventoryMovementMaterialValue(value);
  if (exact && optionNames.includes(exact)) return exact;
  const matches = optionNames.filter(label => label.trim() === unit);
  return matches.length > 1 ? '' : matches[0] ?? unit;
}

function singleMaterialLabel(value: unknown, trimLabel: boolean): string {
  const labels = new Set<string>();
  function collect(field: unknown): void {
    if (typeof field === 'string') {
      if (field.trim()) labels.add(trimLabel ? field.trim() : field);
    } else if (Array.isArray(field)) {
      // A Bitable text cell contains consecutive runs; a select array contains distinct labels.
      if (field.length && field.every(run => run?.type === 'text' && typeof run.text === 'string')) {
        collect(field.map(run => run.text).join(''));
      } else {
        field.forEach(collect);
      }
    } else if (field && typeof field === 'object') {
      const option = field as Record<string, unknown>;
      collect(option.name ?? option.text ?? option.label ?? option.value ?? option.select);
    }
  }
  collect(value);
  return labels.size === 1 ? labels.values().next().value ?? '' : '';
}

export function readInventoryLedgerSpecialty(record: BitableRecordItem): string {
  const labels = extractDisplayText(record.fields?.[INVENTORY_LEDGER_SPECIALTY_FIELD])
    .split(/[、,，;；/]/u)
    .map(label => label.trim() === '配电' ? '电气' : label);
  return normalizeProfessionalScope(labels).join('、') ||
    recordProfessionalSpecialty(record);
}

export function isInventoryLedgerPreparationPending(record: BitableRecordItem): boolean {
  if (!extractDisplayText(record.fields?.['入库创建标识']).startsWith('采购:')) return false;
  try {
    const payload = JSON.parse(readInventoryLedgerPreparationText(record));
    return payload?.version === 1 && payload.status === 'prepared';
  } catch {
    return false;
  }
}

export function readInventoryLedgerPreparationText(record: BitableRecordItem): string {
  function rawText(value: unknown): string {
    if (typeof value === 'string') return value;
    if (Array.isArray(value)) return value.map(rawText).join('');
    if (value && typeof value === 'object') {
      const field = value as { text?: unknown; value?: unknown };
      return rawText(field.text ?? field.value);
    }
    return '';
  }
  return rawText(record.fields?.['采购入库准备参数']).trim();
}

export function readCommittedInventoryOriginalLocation(record: BitableRecordItem): string {
  try {
    const preparation = JSON.parse(readInventoryLedgerPreparationText(record));
    const location = preparation?.request?.newItem?.location;
    return preparation?.version === 1 && preparation.status === 'committed' && typeof location === 'string'
      ? location.trim() : '';
  } catch {
    return '';
  }
}

export interface InventoryCatalogSkuRecord {
  building?: string;
  secondaryCategory: string;
  sku: string;
}

export function generateInventorySku(input: {
  secondaryCategory: string;
  catalogRecords: readonly InventoryCatalogSkuRecord[];
  reservedSkus?: readonly string[];
}): string {
  const secondaryCategory = input.secondaryCategory.trim();
  const prefix = secondaryCategory.match(/([A-Z]\d)$/)?.[1];
  if (!prefix) {
    throw new Error(
      `二级分类“${secondaryCategory || '空值'}”末尾缺少类别代码（如 A2）`,
    );
  }

  const matcher = new RegExp(`^${escapeRegExp(prefix)}(\\d{3})$`);
  let maximumSerial = 0;
  const categorySkus = input.catalogRecords.filter(record => record.secondaryCategory.trim() === secondaryCategory).map(record => record.sku);
  for (const sku of [...categorySkus, ...(input.reservedSkus ?? [])]) {
    const match = matcher.exec(sku);
    if (!match) continue;
    maximumSerial = Math.max(maximumSerial, Number(match[1]));
  }

  const nextSerial = maximumSerial + 1;
  if (nextSerial > 999) {
    throw new Error(
      `物品类别号序号超过 999，二级分类“${secondaryCategory}”已无可用编号`,
    );
  }
  return `${prefix}${String(nextSerial).padStart(3, '0')}`;
}

export function buildInventoryCatalogFields(input: {
  building: WarehouseBuilding;
  sku: string;
  newItem: InventoryNewItemInput;
}): Record<string, string> {
  return {
    楼栋: input.building,
    物品类别号: input.sku,
    一级分类: input.newItem.primaryCategory,
    二级分类: input.newItem.secondaryCategory,
    名称: input.newItem.name,
    '规格型号、设备序列号': input.newItem.specification,
  };
}

export function buildInventoryLedgerFields(input: {
  building: WarehouseBuilding;
  sku: string;
  location: string;
}): Record<string, string | number> {
  const locationFieldName = getWarehouseInventoryLocationFieldName();
  return {
    楼栋: input.building,
    物品类别号: input.sku,
    初始化库存数量: 0,
    [locationFieldName]: input.location,
    入库存放位置: input.location,
  };
}

export function buildInventoryNewLedgerFields(input: {
  building: WarehouseBuilding;
  sku: string;
  newItem: PurchaseInboundNewItemInput;
}): Record<string, string | number> {
  const { newItem } = input;
  return {
    ...buildInventoryLedgerFields({ ...input, location: newItem.location }),
    ...buildInventoryCatalogFields(input),
    ...(newItem.brand?.trim() ? { 品牌: newItem.brand.trim() } : {}),
    ...(newItem.unit?.trim() ? { 计数单位: newItem.unit.trim() } : {}),
    ...(newItem.minimumQuantity !== undefined ? { 最小库存量: newItem.minimumQuantity } : {}),
    ...(newItem.specialty?.trim() ? { [INVENTORY_LEDGER_SPECIALTY_FIELD]: newItem.specialty.trim() } : {}),
  };
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
