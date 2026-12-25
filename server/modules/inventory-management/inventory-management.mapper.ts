import { createHash } from 'node:crypto';
import { isProfessionalBusinessPrincipal } from '../../../shared/business-permissions';
import { accessBuildings, canAccessBuilding } from '../../../shared/building-access';
import type { AccessPrincipal } from '../../../shared/access-control.interface';
import { recordProfessionalSpecialty } from '../../common/access/professional-record-scope';
import { canManageProfessionalRecord, PROFESSIONAL_SPECIALTIES } from '../../../shared/professional-access';
import type {
  InventoryBuildingSummary,
  InventoryCategorySummary,
  InventoryItemsQuery,
  InventoryItemsResponse,
  InventoryManagementDashboard,
  InventoryManagementItem,
  InventoryManagementSourceStatus,
  InventoryMovementCollection,
  InventoryMovementItem,
  InventoryMovementsQuery,
  InventoryMovementsResponse,
  InventoryMovementType,
  InventoryOutboundMovementItem,
  InventoryOutboundStatus,
  InventorySourceKey,
  WarehouseBuilding,
} from '../../../shared/inventory-management.interface';
import { INVENTORY_MOVEMENT_NOTE_FIELD, WAREHOUSE_BUILDINGS } from '../../../shared/inventory-management.interface';
import { BORROW_FIELDS } from '../../../shared/inventory-borrow-schema';
import {
  INVENTORY_INBOUND_RESPONSIBLE_FIELDS, INVENTORY_MOVEMENT_NATIVE_SKU_FIELD, INVENTORY_RESPONSIBLE_OVERRIDE_FIELD, INVENTORY_SPECIFICATION_FIELD_NAMES, INVENTORY_SPECIALTY_FIELD_NAMES,
} from '../../../shared/inventory-movement-metadata';
import { BORROW_RETURN_FIELDS, BORROW_RETURN_STAGE_LABELS, hasBorrowReturnEvidence, parseBorrowReturnEvidence } from '../../../shared/inventory-borrow-return';
import { isInventoryLedgerPreparationPending, readInventoryAffiliation, readInventoryLedgerSpecialty, readInventoryUnit } from './inventory-inbound-catalog.rules';
import { getWarehouseInventoryLocationFieldName, getWarehouseInventoryLocationReadFieldNames, INVENTORY_MOVEMENT_LOCATION_FIELD } from '../../common/config/warehouse-inventory-location.config';
import { describeInventoryLedgerImages, INVENTORY_PHOTO_FIELD } from './inventory-inbound-photo.service';
import { extractOpenIds } from './inventory-workflow.rules';
import {
  extractDisplayText,
  extractDisplayValues,
  extractNumberValue,
  getRecordId,
  pickField,
  type BitableRecordItem,
} from '../../common/feishu/bitable-direct-read';

type RecordFields = Record<string, unknown>;

export function readBorrowRecordTerms(fields: RecordFields) {
  const destinations = [BORROW_FIELDS.destination, '借入楼栋']
    .map(name => extractDisplayText(fields[name]).trim()).filter(Boolean);
  const knownDestination = WAREHOUSE_BUILDINGS.find(b => b === destinations[0]);
  const destinationBuilding: InventoryMovementItem['destinationBuilding'] = destinations.length === 0 ? '' :
    knownDestination && destinations.every(value => value === knownDestination) ? knownDestination : '未配置';

  const flag = extractDisplayText(fields[BORROW_FIELDS.requiresReturn]).trim().toLowerCase();
  const recordedStatus = extractDisplayText(fields['物品状态']).trim();
  // Historical rows have no return flag. Their recorded status and date remain authoritative.
  const exempt = recordedStatus === '无需归还' || ['否', '无需归还', 'false', '0'].includes(flag);
  const requiresReturn = exempt ? false : ['', '是', '需要归还', 'true', '1'].includes(flag) ? true : undefined;
  const returnedAt = parseDeterministicDateTime(fields[BORROW_RETURN_FIELDS.returnedAt]);
  const confirmedAt = parseDeterministicDateTime(fields[BORROW_RETURN_FIELDS.confirmedAt]);
  const raw = fields[BORROW_RETURN_FIELDS.evidence];
  const evidence = parseBorrowReturnEvidence(raw);
  const programLoan = Boolean(extractDisplayText(fields[BORROW_FIELDS.mutation]).trim());
  let status = exempt ? '无需归还' : recordedStatus || '状态未填写';
  if (hasBorrowReturnEvidence(raw)) {
    status = '归还待核对';
    if (evidence && programLoan && !exempt && extractDisplayText(fields[BORROW_RETURN_FIELDS.stageLabel]).trim() === BORROW_RETURN_STAGE_LABELS[evidence.stage]) {
      if (evidence.stage === 'completed' && returnedAt && confirmedAt && recordedStatus === '已归还') status = '已归还';
      if (evidence.stage === 'awaiting-receipt' && returnedAt && !confirmedAt && recordedStatus === '未归还') status = '待借出方确认';
      if (evidence.stage === 'awaiting-return' && !returnedAt && !confirmedAt && recordedStatus === '未归还') status = '未归还';
    }
  } else if (programLoan && (returnedAt || confirmedAt || recordedStatus === '已归还')) {
    status = '归还待核对';
  } else if (!exempt && returnedAt) {
    status = '已归还';
  }
  const expectedReturnAt = requiresReturn ? parseDeterministicDateTime(fields['预期归还时间']) : null;
  const outstanding = requiresReturn === true && ['借调中', '未归还', '待归还', '逾期未归还'].includes(status);
  return { destinationBuilding, requiresReturn, status, expectedReturnAt, outstanding, revision: evidence?.revision };
}

type CatalogIndex = Map<string, RecordFields>;
type InventoryLocationIndex = Map<string, string>;
interface NormalizedOutboundState {
  programRecord: boolean;
  status: InventoryOutboundStatus;
}

type InventoryOutboundWorkflowStatus =
  | '待路由'
  | '待审批'
  | '已通过'
  | '已驳回'
  | '同步异常';

const OUTBOUND_PROGRAM_FIELD_NAMES = [
  '出库创建标识',
  '程序出库状态',
  '程序出库申请数量',
  '程序出库申请时间',
  '出库请求指纹',
  '出库确认标识',
  '出库工作流状态',
  '出库当前审批人',
  '出库实际审批人',
  '出库审批时间',
  '出库审批策略版本',
  '出库驳回原因',
  '出库审批动作标识',
  '出库工作流错误',
  '出库审批投递台账',
  '出库审批收尾状态',
  '出库审批结果投递台账',
] as const;

export interface BuildInventorySnapshotInput {
  generatedAt: string;
  sourceUrl: string;
  inventory: BitableRecordItem[];
  catalog: BitableRecordItem[];
  inbound: BitableRecordItem[];
  outbound: BitableRecordItem[];
  borrow: BitableRecordItem[];
  prices: BitableRecordItem[];
  managers: BitableRecordItem[];
  sectionStatus: Record<InventorySourceKey, InventoryManagementSourceStatus>;
  now?: Date;
  principal?: AccessPrincipal;
}

export interface InventoryManagementSnapshot {
  dashboard: InventoryManagementDashboard;
  items: InventoryManagementItem[];
  movements: InventoryMovementCollection;
}

const catalogIndexes = new WeakMap<BitableRecordItem[], CatalogIndex>();
const ledgerMetadataIndexes = new WeakMap<BitableRecordItem[], CatalogIndex>();
const noCatalogRecords: BitableRecordItem[] = [];
// Bitable replaces record arrays when a new snapshot arrives. Keep projections
// attached to those arrays, and apply each caller's current scope afterwards.
const inventoryLocations = new WeakMap<BitableRecordItem[], { field: string; value: InventoryLocationIndex }>();
const mappedInventory = new WeakMap<BitableRecordItem[], WeakMap<CatalogIndex, { field: string; value: InventoryManagementItem[] }>>();
// Keep the linkage out of ordinary page data and exports. The key never grants access.
const purchaseOrigins = new WeakMap<InventoryMovementItem, string>();
export function purchaseOriginKey(executionId: string): string | undefined {
  if (!/^rec[A-Za-z0-9_-]{1,125}$/.test(executionId)) return;
  const digest = createHash('sha256').update('nantong:inventory:purchase:v1:' + executionId).digest('hex');
  return 'po:' + digest.match(/.{8}/g)!.join(':');
}

const mappedMovements = new WeakMap<BitableRecordItem[], {
  type: InventoryMovementType; metadata: CatalogIndex; locations: InventoryLocationIndex;
  from: number; until: number; rows: InventoryMovementItem[];
}>();

function scopeInventoryRows<T extends { building: string; specialty?: string; destinationBuilding?: string }>(
  rows: T[], principal: AccessPrincipal | undefined, borrow = false,
): T[] {
  if (!principal) return rows;
  const professional = isProfessionalBusinessPrincipal(principal);
  if (!professional && !accessBuildings(principal)) return rows;
  // Decide once per distinct authorization target within this request. In particular,
  // an export must still satisfy both read and export on the same building.
  const decisions = new Map<string, boolean>();
  const context = principal.permissionContext ?? { module: 'inventory' as const, action: 'read' as const };
  function allowed(building: string, specialty?: string) {
    const key = context.module === 'inventory' ? building : JSON.stringify([building, specialty]);
    let result = decisions.get(key);
    if (result === undefined) {
      result = professional ? canManageProfessionalRecord(principal!, specialty, building, context) : canAccessBuilding(principal!, building);
      decisions.set(key, result);
    }
    return result;
  }
  return rows.filter(item => {
    if (borrow) return [item.building, item.destinationBuilding].some(building =>
      building && building !== '未配置' && allowed(building, item.specialty));
    return allowed(item.building, item.specialty);
  });
}

function catalogIndex(records: BitableRecordItem[]): CatalogIndex {
  const cached = catalogIndexes.get(records);
  if (cached) return cached;
  const index = buildCatalogIndex(records);
  catalogIndexes.set(records, index);
  return index;
}

function locationIndex(records: BitableRecordItem[]): InventoryLocationIndex {
  const field = getWarehouseInventoryLocationFieldName();
  const cached = inventoryLocations.get(records);
  if (cached?.field === field) return cached.value;
  const index = buildInventoryLocationIndex(records);
  inventoryLocations.set(records, { field, value: index });
  return index;
}

export function scopedInventoryItem(
  record: BitableRecordItem,
  catalog = noCatalogRecords,
  principal: AccessPrincipal,
): InventoryManagementItem | undefined {
  if (isInventoryLedgerPreparationPending(record)) return;
  const item = mapInventoryItem(record, 0, catalogIndex(catalog));
  return scopeInventoryRows([item], principal)[0];
}

export function projectInventoryItems(
  records: BitableRecordItem[],
  catalogRecords = noCatalogRecords,
  principal?: AccessPrincipal,
): InventoryManagementItem[] {
  const catalog = catalogIndex(catalogRecords);
  let byCatalog = mappedInventory.get(records);
  if (!byCatalog) {
    byCatalog = new WeakMap();
    mappedInventory.set(records, byCatalog);
  }
  const field = getWarehouseInventoryLocationFieldName();
  let cached = byCatalog.get(catalog);
  if (cached?.field !== field) {
    const locationFields = getWarehouseInventoryLocationReadFieldNames();
    cached = { field, value: records.flatMap((record, index) =>
      isInventoryLedgerPreparationPending(record) ? [] : [mapInventoryItem(record, index, catalog, locationFields)]) };
    byCatalog.set(catalog, cached);
  }
  return scopeInventoryRows(cached.value, principal);
}

export function projectInventoryMovementRows(
  records: BitableRecordItem[],
  type: 'outbound',
  inventory: BitableRecordItem[],
  catalog: BitableRecordItem[],
  principal?: AccessPrincipal,
  now?: Date,
): InventoryOutboundMovementItem[];
export function projectInventoryMovementRows(
  records: BitableRecordItem[],
  type: InventoryMovementType,
  inventory: BitableRecordItem[],
  catalog: BitableRecordItem[],
  principal?: AccessPrincipal,
  now?: Date,
): InventoryMovementItem[];
export function projectInventoryMovementRows(
  records: BitableRecordItem[],
  type: InventoryMovementType,
  inventory: BitableRecordItem[],
  catalog: BitableRecordItem[],
  principal?: AccessPrincipal,
  now = new Date(),
): InventoryMovementItem[] {
  if (!records.length) return [];
  const nativeLedger = catalog.length === 0;
  const index = nativeLedger ? ledgerMetadataIndex(inventory) : catalogIndex(catalog);
  const locations = locationIndex(inventory);
  const time = now.getTime();
  let cached = mappedMovements.get(records);
  if (!cached || cached.type !== type || cached.metadata !== index || cached.locations !== locations ||
      time < cached.from || time >= cached.until) {
    const rows = buildMovements(records, type, now, index, locations, nativeLedger);
    let until = Infinity;
    if (type === 'borrow') {
      for (const item of rows) {
        const due = item.expectedReturnAt && Date.parse(item.expectedReturnAt);
        if (typeof due === 'number' && due >= time) until = Math.min(until, due + 1);
      }
    }
    cached = { type, metadata: index, locations, from: time, until, rows };
    mappedMovements.set(records, cached);
  }
  return scopeInventoryRows(cached.rows, principal, type === 'borrow');
}

export function buildInventoryManagementSnapshot(
  input: BuildInventorySnapshotInput,
): InventoryManagementSnapshot {
  const now = input.now ?? new Date();
  const items = projectInventoryItems(input.inventory, input.catalog.length ? input.catalog : undefined, input.principal);
  const scopedPrincipal = isProfessionalBusinessPrincipal(input.principal);
  const scope = input.principal && !scopedPrincipal ? accessBuildings(input.principal) : null;
  const managers = buildManagerIndex(input.managers);
  const context = input.principal?.permissionContext ?? { module: 'inventory' as const, action: 'read' as const };
  const visibleBuildings = scopedPrincipal ? WAREHOUSE_BUILDINGS.filter(building => context.module === 'inventory'
    ? canManageProfessionalRecord(input.principal!, undefined, building, context)
    : PROFESSIONAL_SPECIALTIES.some(specialty => canManageProfessionalRecord(input.principal!, specialty, building, context))) : scope;
  const buildings = buildBuildingSummaries(items, managers).filter(item => !visibleBuildings || visibleBuildings.includes(item.building));
  const categories = buildCategorySummaries(items);
  const movements = {
    inbound: projectInventoryMovementRows(input.inbound, 'inbound', input.inventory, input.catalog, input.principal, now),
    outbound: projectInventoryMovementRows(input.outbound, 'outbound', input.inventory, input.catalog, input.principal, now),
    borrow: projectInventoryMovementRows(input.borrow, 'borrow', input.inventory, input.catalog, input.principal, now),
  } satisfies InventoryMovementCollection;
  const alerts = items
    .filter((item) => item.lowStock || item.negativeStock)
    .sort(compareInventoryRisk)
    .slice(0, 100);
  const distinctSkus = new Set(items.map((item) => item.sku || item.recordId))
    .size;

  return {
    items,
    movements,
    dashboard: {
      generatedAt: input.generatedAt,
      sourceUrl: input.sourceUrl,
      summary: {
        inventoryLines: items.length,
        distinctSkus,
        totalQuantity: sum(items, (item) => item.quantity),
        inventoryValue: roundMoney(sum(items, (item) => item.value)),
        lowStockItems: count(items, (item) => item.lowStock),
        negativeStockItems: count(items, (item) => item.negativeStock),
        idleItems: count(items, (item) => item.idle),
        pendingConfirmationItems: count(
          items,
          (item) => item.pendingConfirmation,
        ),
        unassignedInventoryLines: count(
          items,
          (item) => item.building === '未配置',
        ),
      },
      buildings,
      categories,
      alerts,
      movements: {
        inbound: movements.inbound.slice(0, 50),
        outbound: movements.outbound.slice(0, 50),
        borrow: movements.borrow.slice(0, 50),
      } satisfies InventoryMovementCollection,
      sectionStatus: (isProfessionalBusinessPrincipal(input.principal) || scope) ? Object.fromEntries(Object.entries(input.sectionStatus).map(([key, status]) => [key, { ...status, count: key === 'inventory' ? items.length : key === 'inbound' || key === 'outbound' || key === 'borrow' ? movements[key].length : 0 }])) as typeof input.sectionStatus : input.sectionStatus,
    },
  };
}

export function queryInventoryItems(
  items: InventoryManagementItem[],
  query: InventoryItemsQuery,
  range: 'page' | 'all' = 'page',
): InventoryItemsResponse {
  if (query.allowedBuildings) items = items.filter(item => query.allowedBuildings!.includes(item.building as never));
  const building = query.building || 'all';
  const buildingScopedItems =
    building === 'all'
      ? items
      : items.filter((item) => item.building === building);
  const categories = Array.from(
    new Set(
      buildingScopedItems
        .map((item) => String(item.primaryCategory || '').trim())
        .filter(Boolean),
    ),
  ).sort((left, right) => left.localeCompare(right, 'zh-CN'));
  const search = String(query.search || '')
    .trim()
    .toLowerCase();
  const category = String(query.category || 'all').trim();
  const risk = query.risk || 'all';
  const sort = query.sort || 'risk';
  const filtered = buildingScopedItems.filter((item) => {
    if (category !== 'all' && item.primaryCategory !== category) return false;
    if (risk === 'low' && !item.lowStock) return false;
    if (risk === 'negative' && !item.negativeStock) return false;
    if (risk === 'idle' && !item.idle) return false;
    if (!search) return true;

    return [
      item.sku,
      item.name,
      item.specification,
      item.brand,
      item.equipment,
      item.primaryCategory,
      item.secondaryCategory,
      item.building,
      item.location,
      item.storageType,
      item.unit,
      ...item.owners,
    ]
      .join(' ')
      .toLowerCase()
      .includes(search);
  });

  filtered.sort(inventoryComparator(sort));
  const total = filtered.length;
  const pageSize = range === 'all' ? Math.max(1, total) : clampInteger(query.pageSize, 20, 1, 100);
  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  const page = clampInteger(query.page, 1, 1, totalPages);
  const start = (page - 1) * pageSize;

  return {
    items: range === 'all' ? filtered : filtered.slice(start, start + pageSize),
    categories,
    total,
    page,
    pageSize,
    totalPages,
  };
}

export function queryInventoryMovements(
  movements: Partial<InventoryMovementCollection>,
  query: InventoryMovementsQuery,
  range: 'page' | 'all' = 'page',
  sourceOrder: 'unsorted' | 'newest-first' = 'unsorted',
): InventoryMovementsResponse {
  const search = String(query.search || '')
    .trim()
    .toLowerCase();
  const building = query.building || 'all';
  const status = String(query.status || 'all').trim() || 'all';
  const trace = query.type === 'inbound' && /^po:[a-f0-9]{8}(?::[a-f0-9]{8}){7}$/.test(search);

  const filtered = (movements[query.type] || []).filter((item) => {
    const involves = (candidate: string) => item.building === candidate ||
      (item.type === 'borrow' && item.destinationBuilding === candidate);
    if (query.allowedBuildings && !query.allowedBuildings.some(involves)) return false;
    if (building !== 'all' && !involves(building)) return false;
    if (status !== 'all' && item.status !== status) return false;
    if (!search) return true;
    if (trace) return purchaseOrigins.get(item) === search;
    return [
      item.sku,
      item.name,
      item.specification,
      item.equipment,
      item.building,
      item.destinationBuilding,
      item.location,
      item.reason,
      item.operator,
      item.applicant,
      item.status,
    ]
      .join(' ')
      .toLowerCase()
      .includes(search);
  });

  const statusCounts = new Map<string, number>();
  for (const item of filtered) {
    const itemStatus = item.status || '状态未填写';
    statusCounts.set(itemStatus, (statusCounts.get(itemStatus) || 0) + 1);
  }

  const sorted = sourceOrder === 'newest-first' ? filtered : newestMovementsFirst(filtered);
  const total = sorted.length;
  const pageSize = range === 'all' ? Math.max(1, total) : clampInteger(query.pageSize, 20, 1, 100);
  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  const page = clampInteger(query.page, 1, 1, totalPages);
  const start = (page - 1) * pageSize;

  return {
    items: range === 'all' ? sorted : trace
      ? sorted.slice(start, start + pageSize).map(item => ({ ...item, purchaseTraceKey: search }))
      : sorted.slice(start, start + pageSize),
    total,
    page,
    pageSize,
    totalPages,
    summary: {
      totalRecords: total,
      totalQuantity: sum(filtered, (item) => item.quantity),
      overdueItems: count(filtered, (item) => item.overdue),
      statusCounts: Array.from(statusCounts, ([itemStatus, itemCount]) => ({
        status: itemStatus,
        count: itemCount,
      })),
    },
  };
}

function mapInventoryItem(
  record: BitableRecordItem,
  index: number,
  catalog: CatalogIndex,
  locationFields = getWarehouseInventoryLocationReadFieldNames(),
): InventoryManagementItem {
  const fields = fieldsOf(record);
  const recordId = getRecordId(record) || `inventory:${index}`;
  const sku = text(fields, ['物品类别号']);
  const inventoryBuilding = building(fields, ['楼栋']);
  const catalogFields = findCatalogFields(catalog, sku, inventoryBuilding);
  const equipment = readInventoryAffiliation(fields) || readInventoryAffiliation(catalogFields);
  const specialty = readInventoryLedgerSpecialty(record) || recordProfessionalSpecialty({ record_id: '', fields: catalogFields });
  const quantity = number(fields, ['剩余库存']) ?? 0;
  const minimumQuantity =
    number(fields, ['最小库存量']) ??
    number(catalogFields, ['最小库存量']) ??
    0;
  const reportedDifference = number(fields, ['剩余库存是否满足最小库存量']);
  const difference = reportedDifference ?? quantity - minimumQuantity;
  const riskLabel = text(fields, ['是否达到最小库存']);
  const annualUsage = number(fields, ['年度使用频次']) ?? 0;
  const reportedValue = number(fields, ['现存物品价格']);
  const unitPrice = number(fields, ['物品单价']) ?? number(catalogFields, ['物品单价']);
  const images = describeInventoryLedgerImages(getRecordId(record), fields[INVENTORY_PHOTO_FIELD]);
  const managementNote = readInventoryMovementEditText(fields[INVENTORY_MOVEMENT_NOTE_FIELD]);

  return {
    recordId,
    ...(images.length ? { images } : {}),
    ...(equipment ? { equipment } : {}),
    ...(specialty ? { specialty } : {}),
    ...(managementNote ? { managementNote } : {}),
    sku,
    name: resolvedText(fields, ['名称'], catalogFields) || '未命名物品',
    specification: resolvedText(
      fields,
      [...INVENTORY_SPECIFICATION_FIELD_NAMES],
      catalogFields,
    ),
    brand: resolvedText(fields, ['品牌'], catalogFields),
    primaryCategory:
      resolvedText(fields, ['一级分类'], catalogFields) || '未分类',
    secondaryCategory: resolvedText(fields, ['二级分类'], catalogFields),
    building: inventoryBuilding,
    location: text(fields, locationFields),
    storageType: text(fields, ['库内外']),
    quantity,
    minimumQuantity,
    difference,
    unit: resolvedUnit(fields, catalogFields),
    annualUsage,
    value: roundMoney(reportedValue ?? (unitPrice ?? 0) * quantity),
    owners: extractDisplayValues(pickField(fields, ['负责人'])),
    lowStock: difference < 0 || /(库存不足|低于|缺货|预警)/.test(riskLabel),
    negativeStock: quantity < 0,
    idle: annualUsage <= 0,
    pendingConfirmation: checked(pickField(fields, ['待确认'])),
  };
}

function buildBuildingSummaries(
  items: InventoryManagementItem[],
  managers: Map<WarehouseBuilding, string[]>,
): InventoryBuildingSummary[] {
  return WAREHOUSE_BUILDINGS.map((buildingName) => {
    const buildingItems = items.filter(
      (item) => item.building === buildingName,
    );
    return {
      building: buildingName,
      inventoryLines: buildingItems.length,
      distinctSkus: new Set(
        buildingItems.map((item) => item.sku || item.recordId),
      ).size,
      totalQuantity: sum(buildingItems, (item) => item.quantity),
      inventoryValue: roundMoney(sum(buildingItems, (item) => item.value)),
      lowStockItems: count(buildingItems, (item) => item.lowStock),
      negativeStockItems: count(buildingItems, (item) => item.negativeStock),
      idleItems: count(buildingItems, (item) => item.idle),
      owners: dedupe([
        ...(managers.get(buildingName) || []),
        ...buildingItems.flatMap((item) => item.owners),
      ]),
    };
  });
}

function buildCategorySummaries(
  items: InventoryManagementItem[],
): InventoryCategorySummary[] {
  const groups = new Map<string, InventoryManagementItem[]>();
  for (const item of items) {
    const group = groups.get(item.primaryCategory) || [];
    group.push(item);
    groups.set(item.primaryCategory, group);
  }

  return [...groups.entries()]
    .map(([category, categoryItems]) => ({
      category,
      inventoryLines: categoryItems.length,
      distinctSkus: new Set(
        categoryItems.map((item) => item.sku || item.recordId),
      ).size,
      totalQuantity: sum(categoryItems, (item) => item.quantity),
      inventoryValue: roundMoney(sum(categoryItems, (item) => item.value)),
      lowStockItems: count(categoryItems, (item) => item.lowStock),
    }))
    .sort((left, right) => right.inventoryLines - left.inventoryLines);
}

function buildManagerIndex(
  records: BitableRecordItem[],
): Map<WarehouseBuilding, string[]> {
  const result = new Map<WarehouseBuilding, string[]>();
  for (const record of records) {
    const fields = fieldsOf(record);
    const buildingName = building(fields, ['楼栋']);
    if (buildingName === '未配置') continue;
    result.set(
      buildingName,
      dedupe(extractDisplayValues(pickField(fields, ['库房责任人员']))),
    );
  }
  return result;
}

function buildCatalogIndex(records: BitableRecordItem[]): CatalogIndex {
  const result: CatalogIndex = new Map();
  for (const record of records) {
    const fields = fieldsOf(record);
    const sku = text(fields, ['物品类别号', '物品类别号（单选）']);
    if (!sku) continue;
    const recordId = getRecordId(record);
    if (recordId) {
      result.set(catalogRecordKey(recordId), fields);
    }
    const catalogBuilding = building(fields, ['楼栋']);
    if (catalogBuilding !== '未配置') {
      result.set(catalogKey(sku, catalogBuilding), fields);
    }
    if (!result.has(catalogKey(sku, '*'))) {
      result.set(catalogKey(sku, '*'), fields);
    }
  }
  return result;
}

function ledgerMetadataIndex(records: BitableRecordItem[]): CatalogIndex {
  const cached = ledgerMetadataIndexes.get(records);
  if (cached) return cached;
  const result: CatalogIndex = new Map();
  const conflicting = new Set<string>();
  for (const record of records) {
    if (isInventoryLedgerPreparationPending(record)) continue;
    const fields = fieldsOf(record);
    const sku = text(fields, ['物品类别号']);
    const stockBuilding = building(fields, ['楼栋']);
    if (!sku || stockBuilding === '未配置') continue;
    const id = getRecordId(record);
    if (id) result.set(catalogRecordKey(id), fields);
    const key = catalogKey(sku, stockBuilding);
    if (conflicting.has(key)) continue;
    const previous = result.get(key);
    if (previous && ([['名称'], [...INVENTORY_SPECIFICATION_FIELD_NAMES], ['计数单位'], ['一级分类'], ['二级分类'], [...INVENTORY_SPECIALTY_FIELD_NAMES]]
      .some(names => text(previous, names) !== text(fields, names)))) {
      result.delete(key);
      conflicting.add(key);
      continue;
    }
    result.set(key, fields);
  }
  ledgerMetadataIndexes.set(records, result);
  return result;
}

function findCatalogFields(
  catalog: CatalogIndex,
  sku: string,
  targetBuilding: WarehouseBuilding | '未配置',
  linkedRecordId = '',
): RecordFields {
  const linkedFields = linkedRecordId
    ? catalog.get(catalogRecordKey(linkedRecordId))
    : undefined;
  if (linkedFields) return linkedFields;
  if (!sku) return {};
  return (
    (targetBuilding !== '未配置'
      ? catalog.get(catalogKey(sku, targetBuilding))
      : undefined) ||
    catalog.get(catalogKey(sku, '*')) ||
    {}
  );
}

function catalogKey(sku: string, catalogBuilding: string): string {
  return `${catalogBuilding}|${sku.trim().toUpperCase()}`;
}

function catalogRecordKey(recordId: string): string {
  return `record:${recordId}`;
}

function buildInventoryLocationIndex(
  records: BitableRecordItem[],
): InventoryLocationIndex {
  const result: InventoryLocationIndex = new Map();
  const locationFields = getWarehouseInventoryLocationReadFieldNames();
  for (const record of records) {
    if (isInventoryLedgerPreparationPending(record)) continue;
    const fields = fieldsOf(record);
    const sku = text(fields, ['物品类别号']);
    const itemBuilding = building(fields, ['楼栋']);
    const location = text(
      fields,
      locationFields,
    );
    if (
      !sku ||
      itemBuilding === '未配置' ||
      !location ||
      isOptionReference(location)
    ) {
      continue;
    }
    const key = catalogKey(sku, itemBuilding);
    const existing = result.get(key);
    if (existing === undefined) result.set(key, location);
    else if (existing !== location) result.set(key, '');
  }
  return result;
}

function newestMovementsFirst<T extends InventoryMovementItem>(rows: T[]): T[] {
  return rows.map(row => ({ row, time: dateScore(row.occurredAt) }))
    .sort((left, right) => right.time - left.time)
    .map(({ row }) => row);
}

function buildMovements(
  records: BitableRecordItem[],
  type: 'outbound',
  now: Date,
  catalog: CatalogIndex,
  locations: InventoryLocationIndex,
  nativeLedger: boolean,
): InventoryOutboundMovementItem[];
function buildMovements(
  records: BitableRecordItem[],
  type: InventoryMovementType,
  now: Date,
  catalog: CatalogIndex,
  locations: InventoryLocationIndex,
  nativeLedger: boolean,
): InventoryMovementItem[];
function buildMovements(
  records: BitableRecordItem[],
  type: InventoryMovementType,
  now: Date,
  catalog: CatalogIndex,
  locations: InventoryLocationIndex,
  nativeLedger: boolean,
): InventoryMovementItem[] {
  const rows = records
    .map((record, index) => {
      const fields = fieldsOf(record);
      const inbound = type === 'inbound';
      const outbound = type === 'outbound';
      const usableSku = inventoryMovementSku(fields);
      const linkedCatalogRecordId = extractLinkedRecordId(
        pickField(fields, ['物品类别号']),
      );
      const movementBuilding = building(fields, [
        inbound ? '楼栋' : outbound ? '楼栋' : '借出楼栋',
      ]);
      const ledgerId = inventoryMovementSourceLedgerId(type, fields);
      const ledgerFields = ledgerId ? catalog.get(catalogRecordKey(ledgerId)) : undefined;
      const sameBuildingLedger = ledgerFields && building(ledgerFields, ['楼栋']) === movementBuilding
        ? ledgerFields : undefined;
      const catalogFields = nativeLedger
        ? sameBuildingLedger || catalog.get(catalogKey(usableSku, movementBuilding)) || {}
        : findCatalogFields(catalog, usableSku, movementBuilding, linkedCatalogRecordId);
      const sku =
        usableSku || text(catalogFields, ['物品类别号', '物品类别号（单选）']);
      const outboundState = outbound ? normalizeOutboundState(fields) : null;
      const borrow = type === 'borrow' ? readBorrowRecordTerms(fields) : undefined;
      const status = inbound
        ? text(fields, ['是否添加']) || '已入库'
        : outboundState
          ? outboundState.status
          : borrow?.status || '状态未填写';
      const occurredAt = outboundState
        ? outboundState.programRecord
          ? outboundState.status !== '已出库'
            ? dateTime(fields, ['程序出库申请时间'])
            : dateTime(fields, ['出库时间'])
          : dateTime(fields, ['出库时间'])
        : dateTime(fields, [inbound ? '入库日期' : '借调时间']);
      const expectedReturnAt = borrow?.expectedReturnAt ?? null;
      const quantity = outboundState
        ? outboundState.programRecord && outboundState.status !== '已出库'
          ? (number(fields, ['程序出库申请数量']) ?? 0)
          : (number(fields, ['出库数量']) ?? 0)
        : (number(fields, [inbound ? '入库数量' : '借调数量']) ?? 0);
      const clientMutationId = outbound ? text(fields, ['出库创建标识']) : '';
      const catalogRecord = { record_id: '', fields: catalogFields };
      // A legacy movement select may not have the device option. Only use the matching ledger in that case.
      const equipment = readInventoryAffiliation(fields) ||
        (nativeLedger && usableSku && text(catalogFields, ['物品类别号']) === usableSku &&
          (!ledgerId || sameBuildingLedger) ? readInventoryAffiliation(catalogFields) : '');
      const specialty = (nativeLedger ? readInventoryLedgerSpecialty(record) || readInventoryLedgerSpecialty(catalogRecord) : recordProfessionalSpecialty(catalogRecord)) ||
        recordProfessionalSpecialty(record);
      const managementNote = readInventoryMovementEditText(fields[INVENTORY_MOVEMENT_NOTE_FIELD]);
      const origin = inbound ? text(fields, ['入库来源']) : '';
      const item = {
        recordId: getRecordId(record) || `${type}:${index}`,
        ...(equipment ? { equipment } : {}),
        ...(specialty ? { specialty } : {}),
        ...(clientMutationId ? { clientMutationId } : {}),
        type,
        sku,
        name: resolvedText(fields, ['名称'], catalogFields) || '未命名物品',
        specification: resolvedText(
          fields,
          [...INVENTORY_SPECIFICATION_FIELD_NAMES],
          catalogFields,
        ),
        quantity,
        unit: resolvedUnit(fields, catalogFields),
        building: movementBuilding,
        destinationBuilding: borrow?.destinationBuilding ?? '',
        ...(borrow ? { requiresReturn: borrow.requiresReturn } : {}),
        location: text(fields, [INVENTORY_MOVEMENT_LOCATION_FIELD]) || (nativeLedger && sameBuildingLedger
          ? text(sameBuildingLedger, getWarehouseInventoryLocationReadFieldNames()) : '') || resolveMovementLocation(
          fields,
          movementBuilding,
          sku,
          locations,
        ),
        reason: inbound
          ? '入库登记'
          : readInventoryMovementEditText(fields[outbound ? '出库原因/出库后使用地点' : '借调原因']) || '',
        ...(managementNote ? { managementNote } : {}),
        ...(outbound
          ? {
              approvalRejectionReason: text(fields, ['出库驳回原因']),
            }
          : {}),
        operator: inventoryMovementResponsibleDisplay(type, fields, status === '待审批'),
        applicant: text(fields, ['物品申请人']),
        status,
        occurredAt,
        expectedReturnAt,
        overdue:
          Boolean(borrow?.outstanding) &&
          Boolean(expectedReturnAt) &&
          Date.parse(expectedReturnAt || '') < now.getTime(),
        ...(inbound
          ? {
              sourceKind: origin.startsWith('采购:')
                ? ('purchase' as const)
                : ('manual' as const),
            }
          : {}),
      } satisfies InventoryMovementItem;
      if (item.sourceKind === 'purchase') {
        const key = purchaseOriginKey(origin.slice('采购:'.length));
        if (key) purchaseOrigins.set(item, key);
      }
      return item;
    });
  return newestMovementsFirst(rows);
}

export function inventoryInboundResponsibleDisplay(fields: RecordFields): string {
  const manual = text(fields, [INVENTORY_RESPONSIBLE_OVERRIDE_FIELD]);
  if (manual) return manual;
  const assigned = INVENTORY_INBOUND_RESPONSIBLE_FIELDS.find(name => extractOpenIds(fields[name]).length > 0);
  return text(fields, assigned ? [assigned, ...INVENTORY_INBOUND_RESPONSIBLE_FIELDS] : [...INVENTORY_INBOUND_RESPONSIBLE_FIELDS]);
}

export function inventoryMovementResponsibleDisplay(type: InventoryMovementType, fields: RecordFields, approvalPending = false): string {
  return type === 'inbound' ? inventoryInboundResponsibleDisplay(fields)
    : text(fields, [INVENTORY_RESPONSIBLE_OVERRIDE_FIELD, '经办人', ...(type === 'outbound' && approvalPending ? ['出库当前审批人'] : [])]);
}

export function inventoryMovementSku(fields: RecordFields): string {
  return [INVENTORY_MOVEMENT_NATIVE_SKU_FIELD, '物品类别号', '物品类别号（单选）'].map(name => text(fields, [name]))
    .find(value => value && !isOptionReference(value) && !/^rec[A-Za-z0-9_-]+$/.test(value)) || '';
}

export function inventoryMovementSourceLedgerId(type: InventoryMovementType, fields: RecordFields): string {
  if (type === 'outbound') return text(fields, ['出库库存记录ID']);
  if (type !== 'borrow') return '';
  const returned = parseBorrowReturnEvidence(fields[BORROW_RETURN_FIELDS.evidence]);
  const historicalId = returned?.stage === 'completed' && typeof returned.sourceInventoryId === 'string'
    ? returned.sourceInventoryId : '';
  return text(fields, ['借出库存记录ID']) || historicalId;
}

export function readInventoryMovementEditText(value: unknown): string | null {
  function readSegments(segment: unknown): string {
    if (typeof segment === 'string') return segment;
    if (Array.isArray(segment)) return segment.map(readSegments).join('');
    if (segment && typeof segment === 'object') {
      const item = segment as Record<string, unknown>;
      return typeof item.text === 'string' ? item.text : readSegments(item.value);
    }
    return '';
  }
  return readSegments(value).trim() || null;
}

function normalizeOutboundState(fields: RecordFields): NormalizedOutboundState {
  const programRecord = isProgramInventoryOutboundRecord(fields);
  const programStatus = exactOutboundProgramStatus(
    pickField(fields, ['程序出库状态']),
  );
  const workflowStatus = exactOutboundWorkflowStatus(
    pickField(fields, ['出库工作流状态']),
  );
  if (programRecord) {
    return {
      programRecord,
      status:
        programStatus &&
        workflowStatus &&
        outboundStatePairIsConsistent(programStatus, workflowStatus)
          ? programStatus
          : '待路由',
    };
  }
  return {
    programRecord,
    status: checked(pickField(fields, ['是否借出本楼栋']))
      ? '待库房确认'
      : '已出库',
  };
}

export function isProgramInventoryOutboundRecord(fields: RecordFields): boolean {
  return OUTBOUND_PROGRAM_FIELD_NAMES.some((fieldName) =>
    Object.prototype.hasOwnProperty.call(fields, fieldName),
  );
}

function exactOutboundProgramStatus(
  value: unknown,
): InventoryOutboundStatus | null {
  if (
    value === '待路由' ||
    value === '待审批' ||
    value === '待库房确认' ||
    value === '已驳回' ||
    value === '已出库'
  ) {
    return value;
  }
  if (Array.isArray(value)) {
    return value.length === 1 ? exactOutboundProgramStatus(value[0]) : null;
  }
  if (!value || typeof value !== 'object') return null;

  const object = value as Record<string, unknown>;
  const nestedValues = ['select', 'name', 'text', 'value']
    .filter((key) => Object.prototype.hasOwnProperty.call(object, key))
    .map((key) => object[key]);
  return nestedValues.length === 1
    ? exactOutboundProgramStatus(nestedValues[0])
    : null;
}

function exactOutboundWorkflowStatus(
  value: unknown,
): InventoryOutboundWorkflowStatus | null {
  if (
    value === '待路由' ||
    value === '待审批' ||
    value === '已通过' ||
    value === '已驳回' ||
    value === '同步异常'
  ) {
    return value;
  }
  if (Array.isArray(value)) {
    return value.length === 1 ? exactOutboundWorkflowStatus(value[0]) : null;
  }
  if (!value || typeof value !== 'object') return null;

  const object = value as Record<string, unknown>;
  const nestedValues = ['select', 'name', 'text', 'value']
    .filter((key) => Object.prototype.hasOwnProperty.call(object, key))
    .map((key) => object[key]);
  return nestedValues.length === 1
    ? exactOutboundWorkflowStatus(nestedValues[0])
    : null;
}

function outboundStatePairIsConsistent(
  programStatus: InventoryOutboundStatus,
  workflowStatus: InventoryOutboundWorkflowStatus,
): boolean {
  return (
    (programStatus === '待路由' && workflowStatus === '待路由') ||
    (programStatus === '待审批' &&
      (workflowStatus === '待路由' || workflowStatus === '待审批')) ||
    (programStatus === '待库房确认' && workflowStatus === '已通过') ||
    (programStatus === '已驳回' && workflowStatus === '已驳回') ||
    (programStatus === '已出库' && workflowStatus === '已通过')
  );
}

function inventoryComparator(
  sort: InventoryItemsQuery['sort'],
): (left: InventoryManagementItem, right: InventoryManagementItem) => number {
  if (sort === 'quantityAsc') {
    return (left, right) => left.quantity - right.quantity;
  }
  if (sort === 'quantityDesc') {
    return (left, right) => right.quantity - left.quantity;
  }
  if (sort === 'usageAsc') {
    return (left, right) => left.annualUsage - right.annualUsage;
  }
  if (sort === 'valueDesc') {
    return (left, right) => right.value - left.value;
  }
  return compareInventoryRisk;
}

function compareInventoryRisk(
  left: InventoryManagementItem,
  right: InventoryManagementItem,
): number {
  return (
    riskScore(right) - riskScore(left) ||
    left.difference - right.difference ||
    left.sku.localeCompare(right.sku, 'zh-CN')
  );
}

function riskScore(item: InventoryManagementItem): number {
  if (item.negativeStock) return 3;
  if (item.lowStock) return 2;
  if (item.idle) return 1;
  return 0;
}

function fieldsOf(record: BitableRecordItem): RecordFields {
  return record.fields || {};
}

function text(fields: RecordFields, names: string[]): string {
  return extractDisplayText(pickField(fields, names));
}

function resolvedUnit(fields: RecordFields, catalog: RecordFields): string {
  const value = text(fields, ['计数单位']);
  return readInventoryUnit(value && !isOptionReference(value) ? fields.计数单位 : catalog.计数单位);
}

function resolvedText(
  fields: RecordFields,
  names: string[],
  catalogFields: RecordFields,
  catalogNames: string[] = names,
): string {
  const value = text(fields, names);
  if (value && !isOptionReference(value)) return value;
  return text(catalogFields, catalogNames);
}

function isOptionReference(value: string): boolean {
  const tokens = value
    .split('、')
    .map((item) => item.trim())
    .filter(Boolean);
  return (
    tokens.length > 0 &&
    tokens.every((item) => /^opt[A-Za-z0-9_-]+$/.test(item))
  );
}

function extractLinkedRecordId(value: unknown): string {
  if (Array.isArray(value)) {
    for (const item of value) {
      const id = extractLinkedRecordId(item);
      if (id) return id;
    }
    return '';
  }
  if (!value || typeof value !== 'object') return '';
  const record = value as Record<string, unknown>;
  for (const key of ['record_id', 'recordId', 'id']) {
    if (typeof record[key] === 'string' && record[key]) {
      return record[key] as string;
    }
  }
  return '';
}

function resolveMovementLocation(
  fields: RecordFields,
  itemBuilding: WarehouseBuilding | '未配置',
  sku: string,
  locations: InventoryLocationIndex,
): string {
  const rawLocation = text(
    fields,
    getWarehouseInventoryLocationReadFieldNames(),
  );
  if (rawLocation && !isOptionReference(rawLocation)) return rawLocation;
  if (!sku || itemBuilding === '未配置') return '';
  return locations.get(catalogKey(sku, itemBuilding)) || '';
}

function number(fields: RecordFields, names: string[]): number | null {
  return extractNumberValue(pickField(fields, names));
}

function dateTime(fields: RecordFields, names: string[]): string | null {
  return parseDeterministicDateTime(pickField(fields, names));
}

const EXPLICIT_ISO_DATE_TIME_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(\.\d{1,9})?(Z|[+-]\d{2}:\d{2})$/i;
const SHANGHAI_LOCAL_DATE_TIME_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2})(?::(\d{2})(\.\d{1,3})?)?$/;
const SHANGHAI_OFFSET_MS = 8 * 60 * 60 * 1000;

export function parseDeterministicDateTime(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (Array.isArray(value)) {
    for (const item of value) {
      const parsed = parseDeterministicDateTime(item);
      if (parsed) return parsed;
    }
    return null;
  }
  if (typeof value === 'number') return numericTimestampIso(value);
  if (typeof value === 'string') {
    const text = value.trim();
    if (!text) return null;
    if (/^-?(?:\d{10}|\d{13})$/.test(text)) {
      return numericTimestampIso(Number(text));
    }
    const localMatch = SHANGHAI_LOCAL_DATE_TIME_PATTERN.exec(text);
    if (localMatch) {
      const wallClockTimestamp = validatedWallClockTimestamp(localMatch);
      return wallClockTimestamp === null
        ? null
        : numericTimestampIso(wallClockTimestamp - SHANGHAI_OFFSET_MS, false);
    }
    const isoMatch = EXPLICIT_ISO_DATE_TIME_PATTERN.exec(text);
    if (!isoMatch) return null;
    const wallClockTimestamp = validatedWallClockTimestamp(isoMatch);
    const offsetMinutes = parseIsoOffsetMinutes(isoMatch[8]);
    return wallClockTimestamp === null || offsetMinutes === null
      ? null
      : numericTimestampIso(
          wallClockTimestamp - offsetMinutes * 60 * 1000,
          false,
        );
  }
  if (typeof value === 'object') {
    const object = value as Record<string, unknown>;
    for (const key of ['timestamp', 'date', 'text', 'value']) {
      const parsed = parseDeterministicDateTime(object[key]);
      if (parsed) return parsed;
    }
  }
  return null;
}

function numericTimestampIso(
  value: number,
  inferSeconds = true,
): string | null {
  if (!Number.isFinite(value)) return null;
  const timestamp =
    inferSeconds && Math.abs(value) < 100_000_000_000 ? value * 1000 : value;
  const date = new Date(timestamp);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function validatedWallClockTimestamp(match: RegExpExecArray): number | null {
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6] || 0);
  const fraction = String(match[7] || '')
    .slice(1, 4)
    .padEnd(3, '0');
  const millisecond = Number(fraction || 0);
  if (
    year < 1 ||
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > 31 ||
    hour < 0 ||
    hour > 23 ||
    minute < 0 ||
    minute > 59 ||
    second < 0 ||
    second > 59
  ) {
    return null;
  }
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  date.setUTCHours(hour, minute, second, millisecond);
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day ||
    date.getUTCHours() !== hour ||
    date.getUTCMinutes() !== minute ||
    date.getUTCSeconds() !== second ||
    date.getUTCMilliseconds() !== millisecond
  ) {
    return null;
  }
  return date.getTime();
}

function parseIsoOffsetMinutes(value: string): number | null {
  if (value.toUpperCase() === 'Z') return 0;
  const match = /^([+-])(\d{2}):(\d{2})$/.exec(value);
  if (!match) return null;
  const hours = Number(match[2]);
  const minutes = Number(match[3]);
  if (hours > 23 || minutes > 59) return null;
  const offset = hours * 60 + minutes;
  return match[1] === '-' ? -offset : offset;
}

function building(
  fields: RecordFields,
  names: string[],
): WarehouseBuilding | '未配置' {
  return normalizeBuilding(text(fields, names)) || '未配置';
}

export function normalizeBuilding(value: string): WarehouseBuilding | null {
  const text = value.trim().toUpperCase();
  if (!text) return null;
  if (text.includes('110')) return '110站';
  for (const code of ['A', 'B', 'C', 'D', 'E', 'H'] as const) {
    if (
      text === code ||
      text.includes(`${code}楼`) ||
      text.includes(`${code}栋`)
    ) {
      return `${code}楼` as WarehouseBuilding;
    }
  }
  return null;
}

function checked(value: unknown): boolean {
  if (value === true) return true;
  if (typeof value === 'number') return value > 0;
  return ['true', '1', '是', '已确认', '确认', '✅'].includes(
    extractDisplayText(value).trim().toLowerCase(),
  );
}

function sum<T>(items: T[], selector: (item: T) => number): number {
  return items.reduce((total, item) => total + selector(item), 0);
}

function count<T>(items: T[], predicate: (item: T) => boolean): number {
  return items.reduce((total, item) => total + (predicate(item) ? 1 : 0), 0);
}

function roundMoney(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

function dateScore(value: string | null): number {
  if (!value) return 0;
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? 0 : parsed;
}

function clampInteger(
  value: number | undefined,
  fallback: number,
  minimum: number,
  maximum: number,
): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(maximum, Math.max(minimum, Math.trunc(parsed)));
}

function dedupe(values: string[]): string[] {
  return [...new Set(values.filter(Boolean))];
}
