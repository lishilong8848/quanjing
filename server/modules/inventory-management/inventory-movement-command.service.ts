import { isProfessionalBusinessPrincipal } from '../../../shared/business-permissions';
import { canManageProfessionalRecord } from '../../../shared/professional-access';
import { assertProfessionalRecordScope } from '../../common/access/professional-record-scope';
import { HttpService } from '@nestjs/axios';
import {
  BadRequestException,
  ForbiddenException,
  ConflictException,
  Injectable,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import { createHash } from 'node:crypto';
import type { AccessPrincipal } from '../../../shared/access-control.interface';
import type {
  InventoryExistingInboundMovementCreateRequest,
  InventoryMovementCreateLegacyRequest,
  InventoryMovementCreateRequest,
  InventoryMovementCreateResponse,
  InventoryMovementItem,
  InventoryMovementType,
  InventoryNewInboundMovementCreateRequest,
  InventoryMovementOptionItem,
  InventoryMovementOptionsQuery,
  InventoryOutboundMovementCreateRequest,
  PurchaseInboundNewItemInput,
  WarehouseBuilding,
} from '../../../shared/inventory-management.interface';
import { INVENTORY_NEW_ITEM_CATEGORY_OPTIONS, WAREHOUSE_BUILDINGS } from '../../../shared/inventory-management.interface';
import { INVENTORY_LEGACY_SPECIFICATION_FIELD, INVENTORY_MOVEMENT_ITEM_FIELDS, INVENTORY_MOVEMENT_NATIVE_SKU_FIELD, INVENTORY_SPECIALTY_FIELD_NAMES } from '../../../shared/inventory-movement-metadata';
import {
  parseFeishuBitableLink,
  readEnv,
} from '../../common/config/external-services.config';
import {
  getWarehouseInventoryFormalLocationReadFieldNames,
  getWarehouseInventoryLocationFieldName,
  getWarehouseInventoryLocationReadFieldNames,
  INVENTORY_MOVEMENT_LOCATION_FIELD,
} from '../../common/config/warehouse-inventory-location.config';
import {
  fetchBitableRecords,
  resolveBitableAppToken,
  type BitableRecordItem,
  type BitableRecordSearchFilter,
} from '../../common/feishu/bitable-direct-read';
import {
  buildInventoryMovementMaterialFields,
  buildInventoryNewLedgerFields,
  generateInventorySku,
  INVENTORY_LEDGER_SPECIALTY_FIELD,
  INVENTORY_LEDGER_ZONE_FIELD,
  type InventoryMovementZoneFieldType,
  isInventoryLedgerPreparationPending,
  readCommittedInventoryOriginalLocation,
  readInventoryMovementMaterialValue,
  readInventorySpecification,
  readInventoryUnit,
  readInventoryLedgerPreparationText,
  readInventoryLedgerSpecialty,
} from './inventory-inbound-catalog.rules';
import { inventoryMaterialFieldName, inventorySpecialtyFieldName, inventorySpecificationFieldName, inventoryUnitOptions, inventoryUnitWriteFields, ledgerTextOrSelectFields } from './inventory-unit-write';
import { hasSkuWarehouseQuantityLookup, hasSkuWarehouseStockFormula, skuWarehouseBorrowAccounting } from './inventory-warehouse-accounting';
import {
  buildMovementCreateFields,
  buildMovementOptions,
  validateMovementCreateRequest,
} from './inventory-movement-command.rules';
import { InventoryManagementService } from './inventory-management.service';
import { inventoryInboundResponsibleDisplay } from './inventory-management.mapper';
import { InventoryBorrowService } from './inventory-borrow.service';
import { InventoryStorageLocationService } from './inventory-storage-location.service';
import { inventoryLedgerResource, inventoryStockResource, InventoryMovementOperationCoordinator } from './inventory-movement-operation-coordinator';
import { readMovementCorrection } from './inventory-movement-correction';
import type { CompletedPurchaseInboundRollback } from './inventory-movement-deletion-task-ledger.store';
import { InventoryOutboundWorkflowService } from './inventory-outbound-workflow.service';
import {
  assertInventoryPhotoReceipt,
  INVENTORY_PHOTO_FIELD,
  InventoryInboundPhotoService,
  inventoryPhotoFieldIsEmpty,
  normalizeInventoryInboundPhotoIds,
} from './inventory-inbound-photo.service';
import {
  InventoryWorkflowGateway,
  type InventoryWorkflowFieldSchema,
} from './inventory-workflow.gateway';

const TABLES = {
  inventory: { name: '库存台账', env: 'FEISHU_WAREHOUSE_INVENTORY_TABLE_ID' },
  inbound: { name: '入库填写', env: 'FEISHU_WAREHOUSE_INBOUND_TABLE_ID' },
  outbound: { name: '出库填写', env: 'FEISHU_WAREHOUSE_OUTBOUND_TABLE_ID' },
  borrow: { name: '借调填写', env: 'FEISHU_WAREHOUSE_BORROW_TABLE_ID' },
} as const;

const COMPLETED_STRICT_INBOUND_CACHE_TTL_MS = 2 * 60 * 1000;
const COMPLETED_STRICT_INBOUND_CACHE_MAX_ENTRIES = 500;
const STRICT_INBOUND_TRANSPORT_TIMEOUT_MS = 45_000;

interface StrictInboundConfig {
  appToken: string;
  inventoryTableId: string;
  inboundTableId: string;
}

interface RequiredInboundField {
  fieldName: string;
  type: 1 | 2 | 3;
  autoCreateIfMissing?: boolean;
  alternateType?: 1 | 4;
}

interface InboundMaterialTargets {
  zoneFieldType: InventoryMovementZoneFieldType;
  skuField: string;
  specificationField: string;
  ledgerSpecificationField: string;
  specialtyField: string;
  ledgerSpecialtyField: string;
  inboundSpecialtyOptions?: string[];
  inboundUnitOptions?: string[];
  ledgerUnitOptions?: string[];
}

const LEGACY_INBOUND_TARGETS: InboundMaterialTargets = {
  zoneFieldType: 3, skuField: '物品类别号', specificationField: INVENTORY_LEGACY_SPECIFICATION_FIELD,
  ledgerSpecificationField: INVENTORY_LEGACY_SPECIFICATION_FIELD,
  specialtyField: INVENTORY_LEDGER_SPECIALTY_FIELD, ledgerSpecialtyField: INVENTORY_LEDGER_SPECIALTY_FIELD,
};

export interface TrustedInventoryNewInboundRequest extends Omit<
  InventoryNewInboundMovementCreateRequest,
  'newItem'
> {
  newItem: PurchaseInboundNewItemInput;
}

export type TrustedInventoryInboundRequest =
  | TrustedInventoryNewInboundRequest
  | InventoryExistingInboundMovementCreateRequest;

export interface TrustedInventoryInboundResult {
  response: InventoryMovementCreateResponse & {
    movement: InventoryMovementItem;
  };
  catalogRecordId: string;
  inventoryRecordId: string;
  inboundRecordId: string;
  alreadyProcessed: boolean;
}

export interface TrustedPreparedNewInboundCatalogResult {
  catalogRecordId: string;
  sku: string;
  alreadyPrepared: boolean;
  preparedAt: string;
}

export interface TrustedInventoryInboundOptions {
  recoverOnly?: boolean;
  requirePreparedCatalog?: boolean;
  expectedCatalogRecordId?: string;
  expectedSku?: string;
  assertOwnership?: InventoryWriteOwnershipGuard;
  reopenedAfterDeletion?: CompletedPurchaseInboundRollback;
}

export type InventoryWriteOwnershipGuard = () => Promise<void>;

interface RunningStrictInbound {
  fingerprint: string;
  recoverOnly: boolean;
  requirePreparedCatalog: boolean;
  expectedCatalogRecordId: string;
  expectedSku: string;
  deletedInboundRecordId?: string;
  promise: Promise<TrustedInventoryInboundResult>;
}

interface CompletedStrictInbound {
  fingerprint: string;
  transportMutationId: string;
  completedAt: number;
  result: TrustedInventoryInboundResult;
}

interface StrictMarkerSnapshot {
  inventoryMarker?: BitableRecordItem;
  inboundMarker?: BitableRecordItem;
  fingerprint: string;
  retainedFingerprint?: string;
}

interface StrictInboundFingerprints {
  current: string;
  accepted: ReadonlySet<string>;
}

interface PersistedCatalogItem {
  specialty?: string;
  recordId: string;
  sku: string;
  building: WarehouseBuilding;
  name: string;
  specification: string;
  brand: string;
  primaryCategory: string;
  secondaryCategory: string;
  unit: string;
  minimumQuantity: number | null;
}

interface PersistedInventoryItem {
  recordId: string;
  sku: string;
  building: WarehouseBuilding;
  location: string;
  storageLocation: string;
  initialQuantity: number | null;
}

interface PersistedInboundItem {
  recordId: string;
  sourceKey: string;
  fingerprint: string;
  sku: string;
  building: WarehouseBuilding;
  quantity: number;
  occurredAt: string;
  original?: { quantity: number; occurredAt: string };
  operator: string;
  location: string;
}

@Injectable()
export class InventoryMovementCommandService {
  private readonly runningBySourceKey = new Map<string, RunningStrictInbound>();
  private readonly completedBySourceKey = new Map<
    string,
    CompletedStrictInbound
  >();
  private readonly serialBySecondaryCategory = new Map<string, Promise<void>>();
  private readonly serialBySourceKey = new Map<string, Promise<void>>();
  private readonly serialByLedgerPhoto = new Map<string, Promise<void>>();

  constructor(
    private readonly httpService: HttpService,
    private readonly gateway: InventoryWorkflowGateway,
    private readonly managementService?: InventoryManagementService,
    private readonly outboundService?: InventoryOutboundWorkflowService,
    @Optional() private readonly photoService?: InventoryInboundPhotoService,
    @Optional() private readonly borrowService?: InventoryBorrowService,
    @Optional() private readonly storageLocationService?: InventoryStorageLocationService,
    @Optional() private readonly stockOperations?: InventoryMovementOperationCoordinator,
  ) {}

  async getInboundNames(principal: AccessPrincipal, building: WarehouseBuilding, refresh = false): Promise<string[]> {
    const target = parseBuilding(building);
    if ((isProfessionalBusinessPrincipal(principal) || principal.effectiveAuthorization) &&
        !(['create', 'confirm'] as const).some(action =>
          canManageProfessionalRecord(principal, undefined, target, { module: 'inventory', action }))) {
      throw new ForbiddenException('无权查询该楼栋入库名称');
    }
    const { appToken } = await this.resolveSource();
    const records = await fetchBitableRecords(this.httpService, {
      appToken,
      tableId: this.resolveInventoryTableId(),
      tableName: TABLES.inventory.name,
      fieldNames: ['名称', '入库创建标识', '采购入库准备参数'],
      cacheTtlMs: 60_000,
      forceRefresh: refresh,
      allowStale: false,
      strict: true,
    });
    const names = new Set<string>();
    for (const record of records) {
      if (isInventoryLedgerPreparationPending(record)) continue;
      const name = fieldText(record.fields, ['名称']);
      if (name) names.add(name);
    }
    return [...names];
  }

  async getOptions(
    query: InventoryMovementOptionsQuery,
    principal?: AccessPrincipal,
  ): Promise<InventoryMovementOptionItem[]> {
    const type = parseType(query.type);
    const building = parseBuilding(query.building);
    const { appToken } = await this.resolveSource();
    const inventoryTableId = this.resolveInventoryTableId();
    const rows = await fetchBitableRecords(this.httpService, {
        appToken,
        tableId: inventoryTableId,
        tableName: TABLES.inventory.name,
        filter: { conjunction: 'and', conditions: [{ field_name: '楼栋', operator: 'is', value: [building] }] },
        cacheTtlMs: 2 * 60 * 1000,
        forceRefresh: query.refresh === true,
        strict: query.refresh === true,
    });
    const inventory = rows.filter(record => !isInventoryLedgerPreparationPending(record));
    const actions = type === 'borrow' ? ['borrow'] as const : ['read','create','update','confirm'] as const;
    const scoped = principal && (type === 'borrow' || isProfessionalBusinessPrincipal(principal) || principal.effectiveAuthorization);
    return buildMovementOptions({
      catalog: !scoped || actions.some(action => canManageProfessionalRecord(principal, undefined, building, { module:'inventory', action })) ? inventory : [],
      inventory,
      catalogIsInventory: true,
      type,
      building,
      query: query.query,
      limit: query.limit,
    });
  }

  async assertProfessionalRequest(principal: AccessPrincipal | undefined, request: InventoryMovementCreateRequest): Promise<void> {
    if (!isProfessionalBusinessPrincipal(principal)) return;
    const scope = { ...principal, permissionContext: { module: 'inventory' as const,
      action: principal.permissionContext?.module === 'inventory' ? principal.permissionContext.action : request.type === 'borrow' ? 'borrow' as const : 'create' as const } };
    if ('mode' in request && request.mode === 'new') { assertProfessionalRecordScope(scope, request.newItem.specialty, request.building); return; }
    const { appToken } = await this.resolveSource();
    const record = await this.findExistingLedger(appToken, this.resolveInventoryTableId(), request, {
      allowHistoricId: true, preferSelectedId: true,
    });
    assertProfessionalRecordScope(scope, readInventoryLedgerSpecialty(record), request.building);
    if ('destinationBuilding' in request && request.destinationBuilding) assertProfessionalRecordScope(scope, readInventoryLedgerSpecialty(record), request.destinationBuilding);
  }

  async createMovement(
    request: InventoryMovementCreateRequest,
    principal?: AccessPrincipal,
    assertOwnership?: InventoryWriteOwnershipGuard,
  ): Promise<InventoryMovementCreateResponse> {
    if (!isRecord(request)) {
      throw new BadRequestException('库存业务请求参数格式无效');
    }
    if (
      Object.prototype.hasOwnProperty.call(
        request as unknown as Record<string, unknown>,
        'sourceKey',
      )
    ) {
      throw new BadRequestException('HTTP 请求不能指定入库来源标识');
    }
    if (request.type === 'borrow') {
      if (!principal) throw new BadRequestException('缺少借调操作人身份');
      if (!this.borrowService) throw new ServiceUnavailableException('借调服务未配置');
      return this.borrowService.create(request, principal);
    }
    await this.assertProfessionalRequest(principal, request);
    const type = parseType(request.type);
    const building = parseBuilding(request.building);
    if ('photoIds' in request && type !== 'inbound') {
      throw new BadRequestException('物品照片仅适用于入库');
    }
    if (type === 'outbound') {
      const outboundRequest = request as InventoryOutboundMovementCreateRequest;
      if (!clean(outboundRequest.clientMutationId)) {
        throw new BadRequestException('请求标识不能为空');
      }
      if (!this.outboundService) {
        throw new Error('出库工作流服务未配置');
      }
      return this.outboundService.createPending(
        { ...outboundRequest, building },
        principal,
      );
    }
    if (hasStrictInboundSignal(request)) {
      if (isStrictNewInboundRequest(request)) {
        const normalized = normalizeNewInboundRequest(request, building);
        return this.createTrustedInbound(
          `手工:${normalized.clientMutationId}`,
          normalized,
          principal,
          { assertOwnership },
        ).then((result) => result.response);
      }
      if (isStrictExistingInboundRequest(request)) {
        const normalized = normalizeExistingInboundRequest(request, building);
        return this.createTrustedInbound(
          `手工:${normalized.clientMutationId}`,
          normalized,
          principal,
          { assertOwnership },
        ).then((result) => result.response);
      }
      throw new BadRequestException('严格入库请求参数不完整');
    }
    if (!isLegacyMovementRequest(request)) {
      throw new BadRequestException('请选择有效入库物品模式');
    }
    return this.createLegacyMovement(normalizeLegacyMovementRequest(request, 'inbound', building));
  }

  private async createLegacyMovement(
    normalizedRequest: InventoryMovementCreateLegacyRequest,
  ): Promise<InventoryMovementCreateResponse> {
    const type = normalizedRequest.type;
    const building = normalizedRequest.building;
    const { appToken } = await this.resolveSource();
    const inventoryTableId = this.resolveInventoryTableId();
    const rows = await fetchBitableRecords(this.httpService, {
        appToken,
        tableId: inventoryTableId,
        tableName: TABLES.inventory.name,
        filter: { conjunction: 'and', conditions: [{ field_name: '楼栋', operator: 'is', value: [building] }] },
        cacheTtlMs: 0,
        forceRefresh: true,
        strict: true,
    });
    const inventory = rows.filter(record => !isInventoryLedgerPreparationPending(record));
    const option = buildMovementOptions({
      catalog: inventory,
      inventory,
      catalogIsInventory: true,
      type,
      building,
      query: String(normalizedRequest.sku || '').trim(),
      limit: 100,
    }).find(
      (item) =>
        item.catalogRecordId === normalizedRequest.catalogRecordId &&
        item.sku.trim().toUpperCase() ===
          String(normalizedRequest.sku || '')
            .trim()
            .toUpperCase(),
    );
    validateMovementCreateRequest(normalizedRequest, option);
    if (!option) {
      throw new BadRequestException('请选择有效物品');
    }

    const table = TABLES[type];
    const tableId = readEnv(table.env);
    if (!tableId) throw new Error(`${table.name}未配置`);
    const ledger = inventory.find(record => getRecordId(record) === option.inventoryRecordId);
    if (!ledger) throw new BadRequestException('未找到对应库存台账，请刷新后重新选择物品');
    const { zoneFieldType, inboundUnitOptions, specificationField, skuField, specialtyField, inboundSpecialtyOptions } = await this.validateInboundMaterialSchema(appToken, tableId);
    const unit = inventoryUnitWriteFields(ledger.fields?.计数单位, inboundUnitOptions);
    await this.gateway.ensureTextField(appToken, tableId, INVENTORY_MOVEMENT_LOCATION_FIELD, table.name);
    const { 物品类别号: _legacySku, ...movementFields } = buildMovementCreateFields(normalizedRequest, option);
    const recordId = await this.gateway.createRecord(
      appToken,
      tableId,
      {
        ...movementFields,
        [skuField]: option.sku,
        ...buildInventoryMovementMaterialFields(ledger.fields, undefined, zoneFieldType, inboundUnitOptions, specificationField, specialtyField, inboundSpecialtyOptions),
        ...unit,
      },
      table.name,
    );
    this.managementService?.invalidateCache();
    return {
      success: true,
      recordId,
      type,
      message: type === 'inbound' ? '入库记录已提交' : '借调记录已提交',
    };
  }

  async prepareTrustedNewInboundCatalog(
    sourceKey: string,
    request: TrustedInventoryNewInboundRequest,
    principal?: AccessPrincipal,
    assertOwnership?: InventoryWriteOwnershipGuard,
  ): Promise<TrustedPreparedNewInboundCatalogResult> {
    await this.assertProfessionalRequest(principal, request);
    assertTrustedSourceKey(sourceKey, request);
    const building = parseBuilding(request.building);
    const normalizedRequest = normalizeNewInboundRequest(request, building);
    if (!normalizedRequest.clientMutationId) {
      throw new BadRequestException('请求标识不能为空');
    }
    validateMovementCreateRequest(normalizedRequest, undefined);
    const fingerprints = buildStrictInboundFingerprints(normalizedRequest);
    const fingerprint = fingerprints.current;

    return this.runSourceSerial(sourceKey, () =>
      this.runSerial(normalizedRequest.newItem.secondaryCategory.slice(-2), async () => {
        const config = await this.resolveStrictInboundConfig();
        await assertWriteOwnership(assertOwnership);
        const targets = await this.ensureStrictInboundFields(config, true, true);
        inventoryUnitWriteFields(normalizedRequest.newItem.unit, targets.inboundUnitOptions);
        const markerRecords = await this.gateway.searchRecords({
          appToken: config.appToken,
          tableId: config.inventoryTableId,
          tableName: TABLES.inventory.name,
          filter: buildExactTextSearchFilter('入库创建标识', sourceKey),
        });
        const existing = findUniqueMarker(
          markerRecords,
          '入库创建标识',
          sourceKey,
          TABLES.inventory.name,
        );
        if (existing) {
          assertPersistedMarkerFingerprint(
            existing,
            '入库创建标识',
            sourceKey,
            fingerprints,
            TABLES.inventory.name,
            normalizedRequest,
          );
          const catalogItem = parsePersistedCatalog(existing);
          assertNewCatalogMatchesRequest(catalogItem, normalizedRequest);
          assertNewInventoryMatchesRequest(
            parsePersistedInventory(existing), catalogItem, normalizedRequest,
            readCommittedInventoryOriginalLocation(existing),
          );
          return {
            catalogRecordId: catalogItem.recordId,
            sku: catalogItem.sku,
            alreadyPrepared: true,
            preparedAt: parsePreparedCatalogAt(existing),
          };
        }

        const preparedAt = new Date().toISOString();
        const created = await this.createNewInventoryLedger(config, normalizedRequest, sourceKey, fingerprint, targets, assertOwnership, undefined, preparedAt);
        assertPersistedMarker(
          created,
          '入库创建标识',
          sourceKey,
          fingerprint,
          TABLES.inventory.name,
        );
        const catalogItem = parsePersistedCatalog(created);
        assertNewCatalogMatchesRequest(catalogItem, normalizedRequest);
        assertNewInventoryMatchesRequest(parsePersistedInventory(created), catalogItem, normalizedRequest);
        this.managementService?.invalidateCache();
        return {
          catalogRecordId: catalogItem.recordId,
          sku: catalogItem.sku,
          alreadyPrepared: false,
          preparedAt: parsePreparedCatalogAt(created),
        };
      }),
    );
  }

  async createTrustedInbound(
    sourceKey: string,
    request: TrustedInventoryInboundRequest,
    principal: AccessPrincipal | undefined,
    options: TrustedInventoryInboundOptions = {},
  ): Promise<TrustedInventoryInboundResult> {
    await this.assertProfessionalRequest(principal, request);
    assertTrustedSourceKey(sourceKey, request);
    const recoverOnly = options.recoverOnly === true;
    const requirePreparedCatalog = options.requirePreparedCatalog === true;
    const expectedCatalogRecordId = clean(options.expectedCatalogRecordId);
    const expectedSku = normalizeSku(options.expectedSku);
    const assertOwnership = options.assertOwnership;
    const reopened = options.reopenedAfterDeletion;
    if (reopened && sourceKey !== `采购:${reopened.executionRecordId}`) {
      throw new BadRequestException('采购入库回退记录与当前申请不一致');
    }
    const building = parseBuilding(request.building);
    const normalizedRequest =
      request.mode === 'new'
        ? normalizeNewInboundRequest(request, building)
        : normalizeExistingInboundRequest(request, building);
    if (!request.clientMutationId) {
      return Promise.reject(new BadRequestException('请求标识不能为空'));
    }
    if (normalizedRequest.mode === 'new') {
      validateMovementCreateRequest(normalizedRequest, undefined);
    }

    const fingerprints = buildStrictInboundFingerprints(normalizedRequest);
    const fingerprint = inboundMarkerFingerprint(fingerprints.current, normalizedRequest.photoIds);
    // A purchase source can become writable again after a confirmed deletion.
    // Always reconcile its live movement marker; a cached completion can outlive it.
    const cacheCompletion = sourceKey.startsWith('手工:');
    const completed = cacheCompletion ? this.completedBySourceKey.get(sourceKey) : undefined;
    if (completed) {
      if (
        Date.now() - completed.completedAt >
        COMPLETED_STRICT_INBOUND_CACHE_TTL_MS
      ) {
        this.completedBySourceKey.delete(sourceKey);
      } else {
        if (completed.fingerprint !== fingerprint) {
          throw new ConflictException(
            'clientMutationId 已被不同的入库请求占用',
          );
        }
        if (
          completed.transportMutationId === normalizedRequest.clientMutationId
        ) {
          this.completedBySourceKey.delete(sourceKey);
          this.completedBySourceKey.set(sourceKey, completed);
          return withTransportMutation(
            { ...completed.result, alreadyProcessed: true },
            normalizedRequest.clientMutationId,
          );
        }
      }
    }
    const active = this.runningBySourceKey.get(sourceKey);
    if (active) {
      if (
        active.fingerprint !== fingerprint ||
        active.recoverOnly !== recoverOnly ||
        active.requirePreparedCatalog !== requirePreparedCatalog ||
        active.expectedCatalogRecordId !== expectedCatalogRecordId ||
        active.expectedSku !== expectedSku ||
        active.deletedInboundRecordId !== reopened?.recordId
      ) {
        throw new ConflictException('clientMutationId 已被不同的入库请求占用');
      }
      return active.promise.then((result) =>
        withTransportMutation(result, normalizedRequest.clientMutationId),
      );
    }

    let cacheInvalidated = false;
    const invalidateManagementCache = () => {
      if (cacheInvalidated) return;
      cacheInvalidated = true;
      this.managementService?.invalidateCache();
    };
    const operationStartedAt = Date.now();
    const operation = this.runSourceSerial(sourceKey, () =>
      normalizedRequest.mode === 'new'
        ? this.runSerial(normalizedRequest.newItem.secondaryCategory.slice(-2), () =>
            this.createStrictNewInboundOnce(
              normalizedRequest,
              sourceKey,
              fingerprints,
              recoverOnly,
              requirePreparedCatalog,
              expectedCatalogRecordId,
              expectedSku,
              invalidateManagementCache,
              assertOwnership,
              principal,
              reopened,
            ),
          )
        : this.createStrictExistingInboundOnce(
            normalizedRequest,
            sourceKey,
            fingerprints.current,
            recoverOnly,
            invalidateManagementCache,
            assertOwnership,
            principal,
            reopened,
          ),
    );
    const invalidatingOperation = operation.then((result) => {
      invalidateManagementCache();
      const completedAt = Date.now();
      if (
        cacheCompletion && completedAt - operationStartedAt >=
        STRICT_INBOUND_TRANSPORT_TIMEOUT_MS
      ) {
        this.rememberCompletedInbound(
          sourceKey,
          fingerprint,
          normalizedRequest.clientMutationId,
          completedAt,
          result,
        );
      }
      return result;
    });
    this.runningBySourceKey.set(sourceKey, {
      fingerprint,
      recoverOnly,
      requirePreparedCatalog,
      expectedCatalogRecordId,
      expectedSku,
      deletedInboundRecordId: reopened?.recordId,
      promise: invalidatingOperation,
    });
    const clearRunning = () => {
      if (
        this.runningBySourceKey.get(sourceKey)?.promise ===
        invalidatingOperation
      ) {
        this.runningBySourceKey.delete(sourceKey);
      }
    };
    void invalidatingOperation.then(clearRunning, clearRunning);
    return invalidatingOperation.then((result) =>
      withTransportMutation(result, normalizedRequest.clientMutationId),
    );
  }

  private rememberCompletedInbound(
    sourceKey: string,
    fingerprint: string,
    transportMutationId: string,
    completedAt: number,
    result: TrustedInventoryInboundResult,
  ): void {
    this.completedBySourceKey.delete(sourceKey);
    this.completedBySourceKey.set(sourceKey, {
      fingerprint,
      transportMutationId,
      completedAt,
      result,
    });
    while (
      this.completedBySourceKey.size >
      COMPLETED_STRICT_INBOUND_CACHE_MAX_ENTRIES
    ) {
      const oldestSourceKey = this.completedBySourceKey.keys().next().value;
      if (typeof oldestSourceKey !== 'string') break;
      this.completedBySourceKey.delete(oldestSourceKey);
    }
  }

  private async createStrictNewInboundOnce(
    request: TrustedInventoryNewInboundRequest,
    sourceKey: string,
    fingerprints: StrictInboundFingerprints,
    recoverOnly: boolean,
    requirePreparedCatalog: boolean,
    expectedCatalogRecordId: string,
    expectedSku: string,
    onPersistedStage: () => void,
    assertOwnership?: InventoryWriteOwnershipGuard,
    principal?: AccessPrincipal,
    reopened?: CompletedPurchaseInboundRollback,
  ): Promise<TrustedInventoryInboundResult> {
    const config = await this.resolveStrictInboundConfig();
    let targets = LEGACY_INBOUND_TARGETS;
    if (!recoverOnly) {
      await assertWriteOwnership(assertOwnership);
      targets = await withInventoryStage('校验多维表入库字段', () =>
        this.ensureStrictInboundFields(config, true),
      );
      inventoryUnitWriteFields(request.newItem.unit, targets.inboundUnitOptions);
    }
    const preflight = await withInventoryStage('核对多维表入库幂等记录', () =>
      this.loadStrictMarkerSnapshot(config, sourceKey, fingerprints, request.photoIds, request, reopened),
    );
    const fingerprint = preflight.fingerprint;
    if (requirePreparedCatalog && !preflight.inventoryMarker) {
      throw new BadRequestException('库存台账中没有可核验的预备记录，请核对原申请后重新办理');
    }
    if (
      recoverOnly &&
      (!preflight.inventoryMarker ||
        !preflight.inboundMarker)
    ) {
      throw new BadRequestException('未找到可恢复的采购入库记录');
    }
    if (!preflight.inventoryMarker && preflight.inboundMarker) {
      throw consistencyConflict('已有入库记录但未找到原库存台账，请核对原申请');
    }
    const photos = await this.prepareInboundPhotos(config, request, principal, assertOwnership);
    const inventoryRecord = preflight.inventoryMarker ?? await this.createNewInventoryLedger(
      config, request, sourceKey, fingerprint, targets, assertOwnership, onPersistedStage,
    );
    assertPersistedMarker(
      inventoryRecord,
      '入库创建标识',
      sourceKey,
      preflight.retainedFingerprint || fingerprint,
      TABLES.inventory.name,
    );
    const catalogItem = parsePersistedCatalog(inventoryRecord);
    if (requirePreparedCatalog) {
      if (!expectedCatalogRecordId || !expectedSku) {
        throw new BadRequestException('预备库存台账信息不完整');
      }
      if (readInventoryLedgerPreparationText(inventoryRecord)) {
        parsePreparedCatalogAt(inventoryRecord);
        assertPersistedEqual(catalogItem.recordId, expectedCatalogRecordId, '预备库存台账 record_id');
      }
      // Older requests carried a retired catalogue ID. The exact source marker,
      // fingerprint, SKU and metadata still have to agree in the native ledger.
      assertPersistedEqual(catalogItem.sku, expectedSku, '预备库房物品类别号');
    }
    assertNewCatalogMatchesRequest(catalogItem, request);
    const inventoryItem = parsePersistedInventory(inventoryRecord);
    const originalLocation = preflight.inboundMarker
      ? firstNonEmptyFieldText(preflight.inboundMarker.fields, [INVENTORY_MOVEMENT_LOCATION_FIELD]) ||
        readCommittedInventoryOriginalLocation(inventoryRecord)
      : '';
    assertNewInventoryMatchesRequest(inventoryItem, catalogItem, request, originalLocation);

    const inboundRecord = await this.createOrReuseInboundRecord(
      config,
      request,
      catalogItem.sku,
      inventoryRecord,
      inventoryItem.location,
      targets,
      sourceKey,
      inboundMarkerFingerprint(fingerprint, request.photoIds),
      recoverOnly,
      preflight.inboundMarker,
      onPersistedStage,
      assertOwnership,
      photos,
    );
    const inboundItem = parsePersistedInbound(inboundRecord);
    assertInboundMatchesRequest(
      inboundItem,
      catalogItem,
      inventoryItem,
      request,
      sourceKey,
      inboundMarkerFingerprint(fingerprint, request.photoIds),
    );
    await this.backfillInventoryPhotos(config, inventoryItem, photos, assertOwnership);
    if (isInventoryLedgerPreparationPending(inventoryRecord)) {
      if (recoverOnly) throw consistencyConflict('采购入库台账仍在等待核对，请使用原申请恢复');
      const payload = { ...parsePreparedCatalogPayload(inventoryRecord), status: 'committed' };
      await assertWriteOwnership(assertOwnership);
      await withInventoryStage('确认库存台账状态', () => this.gateway.updateRecord(
        config.appToken, config.inventoryTableId, inventoryItem.recordId,
        { 采购入库准备参数: JSON.stringify(payload) }, TABLES.inventory.name,
      ));
      onPersistedStage();
      const committed = await this.gateway.getRecord(config.appToken, config.inventoryTableId, inventoryItem.recordId, TABLES.inventory.name);
      assertPersistedEqual(readInventoryLedgerPreparationText(committed), JSON.stringify(payload), '采购入库台账状态');
      this.managementService?.invalidateCache();
    }
    return buildPersistedInboundResult(
      catalogItem,
      inventoryItem,
      { ...inboundItem, location: inboundItem.location || originalLocation },
      Boolean(preflight.inboundMarker),
    );
  }

  private async createStrictExistingInboundOnce(
    request: InventoryExistingInboundMovementCreateRequest,
    sourceKey: string,
    fingerprint: string,
    recoverOnly: boolean,
    onPersistedStage: () => void,
    assertOwnership?: InventoryWriteOwnershipGuard,
    principal?: AccessPrincipal,
    reopened?: CompletedPurchaseInboundRollback,
  ): Promise<TrustedInventoryInboundResult> {
    const config = await this.resolveStrictInboundConfig();
    let targets = LEGACY_INBOUND_TARGETS;
    if (!recoverOnly) {
      await assertWriteOwnership(assertOwnership);
      targets = await withInventoryStage('校验多维表入库字段', () =>
        this.ensureStrictInboundFields(config),
      );
    }
    const [preflight, ledgerCandidates] = await Promise.all([
      withInventoryStage('核对多维表入库幂等记录', () => this.loadStrictMarkerSnapshot(
        config,
        sourceKey,
        singleStrictInboundFingerprint(fingerprint),
        request.photoIds,
        undefined,
        reopened,
      )),
      // The row selection depends on the original receipt; the SKU lookup does not.
      recoverOnly ? undefined : this.readLedgerCandidates(config.appToken, config.inventoryTableId, normalizeSku(request.sku)),
    ]);
    if (recoverOnly && !preflight.inboundMarker) {
      throw new BadRequestException('未找到可恢复的采购入库记录');
    }
    const inventoryRecord = await this.findExistingLedger(
      config.appToken,
      config.inventoryTableId,
      request,
      {
        allowHistoricId: Boolean(preflight.inboundMarker || (reopened &&
          normalizeSku(reopened.sku) === normalizeSku(request.sku) && reopened.building === request.building)),
        preferSelectedId: Boolean(preflight.inboundMarker),
      },
      ledgerCandidates,
    );
    const catalogItem = parsePersistedCatalog(inventoryRecord);
    if (preflight.retainedFingerprint && getRecordId(preflight.inventoryMarker!) !== catalogItem.recordId) {
      throw new BadRequestException('请使用原采购已生成的库存台账重新入库');
    }
    const inventoryItem = parsePersistedInventory(inventoryRecord);
    assertCatalogInventoryAssociation(catalogItem, inventoryItem);
    const option = toMovementOption(catalogItem, inventoryItem);
    validateMovementCreateRequest({ ...request, catalogRecordId: catalogItem.recordId }, option);
    const photos = await this.prepareInboundPhotos(config, request, principal, assertOwnership);

    const inboundRecord = await this.createOrReuseInboundRecord(
      config,
      request,
      catalogItem.sku,
      inventoryRecord,
      inventoryItem.location,
      targets,
      sourceKey,
      inboundMarkerFingerprint(fingerprint, request.photoIds),
      recoverOnly,
      preflight.inboundMarker,
      onPersistedStage,
      assertOwnership,
      photos,
    );
    const inboundItem = parsePersistedInbound(inboundRecord);
    assertInboundMatchesRequest(
      inboundItem,
      catalogItem,
      inventoryItem,
      request,
      sourceKey,
      inboundMarkerFingerprint(fingerprint, request.photoIds),
    );
    await this.backfillInventoryPhotos(config, inventoryItem, photos, assertOwnership);
    return buildPersistedInboundResult(
      catalogItem,
      inventoryItem,
      inboundItem,
      Boolean(preflight.inboundMarker),
    );
  }

  private readLedgerCandidates(appToken: string, tableId: string, sku: string) {
    return this.gateway.searchRecords({
      appToken, tableId, tableName: TABLES.inventory.name, filter: buildExactTextSearchFilter('物品类别号', sku),
    });
  }

  private async findExistingLedger(
    appToken: string,
    inventoryTableId: string,
    request: Pick<InventoryExistingInboundMovementCreateRequest, 'building' | 'sku' | 'catalogRecordId'>,
    options: { allowHistoricId: boolean; preferSelectedId: boolean },
    existingCandidates?: BitableRecordItem[],
  ): Promise<BitableRecordItem> {
    const sku = normalizeSku(request.sku);
    const records = existingCandidates ?? await this.readLedgerCandidates(appToken, inventoryTableId, sku);
    const candidates = records.filter(candidate =>
      normalizeSku(fieldText(candidate.fields, ['物品类别号'])) === sku &&
      fieldBuilding(candidate.fields, ['楼栋']) === request.building,
    );
    const selectedId = clean(request.catalogRecordId);
    const selected = options.preferSelectedId
      ? records.filter(candidate => getRecordId(candidate) === selectedId)
      : [];
    if (selected.some(candidate => !candidates.includes(candidate))) {
      throw consistencyConflict('原库存台账与入库楼栋或物品类别号不一致');
    }
    // A completed receipt binds the selected record in its request fingerprint.
    const record = findUniqueRecord(selected.length ? selected : candidates, '目标楼栋库存台账记录');
    if (!options.allowHistoricId && getRecordId(record) !== selectedId) {
      throw new BadRequestException('库存选项已变化，请刷新后重新选择物品');
    }
    if (isInventoryLedgerPreparationPending(record) && !options.allowHistoricId) {
      throw new BadRequestException('该库存台账尚在原采购入库准备中，请按原申请办理');
    }
    return record;
  }

  private async createOrReuseInboundRecord(
    config: StrictInboundConfig,
    request:
      | TrustedInventoryNewInboundRequest
      | InventoryExistingInboundMovementCreateRequest,
    sku: string,
    ledger: BitableRecordItem,
    location: string,
    { zoneFieldType, inboundUnitOptions, skuField, specificationField, specialtyField, inboundSpecialtyOptions }: InboundMaterialTargets,
    sourceKey: string,
    fingerprint: string,
    recoverOnly: boolean,
    existing?: BitableRecordItem,
    onPersistedStage?: () => void,
    assertOwnership?: InventoryWriteOwnershipGuard,
    photos: readonly { file_token: string }[] = [],
  ): Promise<BitableRecordItem> {
    if (existing) {
      assertPersistedMarker(
        existing,
        '入库来源',
        sourceKey,
        fingerprint,
        TABLES.inbound.name,
      );
      if (photos.length) {
        // The attachment was written atomically with the inbound row. Read the
        // exact row on recovery in case the marker search returned a projection.
        const current = await this.gateway.getRecord(
          config.appToken, config.inboundTableId, getRecordId(existing), TABLES.inbound.name,
        );
        assertInventoryPhotoReceipt(current.fields?.[INVENTORY_PHOTO_FIELD], photos);
        return current;
      }
      return existing;
    }
    if (recoverOnly) {
      throw new BadRequestException('未找到可恢复的采购入库记录');
    }

    let material = buildInventoryMovementMaterialFields(ledger.fields, undefined, zoneFieldType, inboundUnitOptions, specificationField, specialtyField, inboundSpecialtyOptions);
    if (!material[INVENTORY_LEDGER_ZONE_FIELD] && request.mode === 'new' &&
        request.newItem.locationRecordId && this.storageLocationService) {
      const location = await this.storageLocationService.resolveSelectedLocation(
        request.building, request.newItem.locationRecordId, request.newItem.location,
      );
      material = buildInventoryMovementMaterialFields(ledger.fields, location.category, zoneFieldType, inboundUnitOptions, specificationField, specialtyField, inboundSpecialtyOptions);
    }
    const fields = {
      ...material,
      ...inventoryUnitWriteFields(ledger.fields?.计数单位, inboundUnitOptions),
      [INVENTORY_MOVEMENT_LOCATION_FIELD]: location,
      [skuField]: sku,
      入库数量: request.quantity,
      楼栋: request.building,
      入库日期: Date.parse(request.occurredAt),
      入库来源: sourceKey,
      入库请求指纹: fingerprint,
      ...(photos.length ? { [INVENTORY_PHOTO_FIELD]: photos } : {}),
    };
    const write = async () => {
      await assertWriteOwnership(assertOwnership);
      return withInventoryStage('写入入库记录', () =>
        this.gateway.createRecord(config.appToken, config.inboundTableId, fields, TABLES.inbound.name),
      );
    };
    const recordId = this.stockOperations
      ? await this.stockOperations.run([inventoryStockResource(request.building, sku)], write)
      : await write();
    onPersistedStage?.();
    const created = await withInventoryStage('回读入库记录', () =>
      this.gateway.getRecord(
        config.appToken,
        config.inboundTableId,
        recordId,
        TABLES.inbound.name,
      ),
    );
    assertPersistedMarker(
      created,
      '入库来源',
      sourceKey,
      fingerprint,
      TABLES.inbound.name,
    );
    assertInventoryPhotoReceipt(created.fields?.[INVENTORY_PHOTO_FIELD], photos);
    for (const [fieldName, expected] of Object.entries({
      ...material,
      [INVENTORY_MOVEMENT_LOCATION_FIELD]: location,
    })) {
      const readValue = fieldName === '计数单位' ? readInventoryUnit : readInventoryMovementMaterialValue;
      assertPersistedEqual(
        readValue(created.fields?.[fieldName]),
        readValue(expected),
        `入库填写${fieldName}`,
      );
    }
    return created;
  }

  private async prepareInboundPhotos(
    config: StrictInboundConfig,
    request: TrustedInventoryInboundRequest,
    principal?: AccessPrincipal,
    assertOwnership?: InventoryWriteOwnershipGuard,
  ) {
    if (!request.photoIds?.length) return [];
    if (!principal || !this.photoService) throw new ServiceUnavailableException('入库照片服务尚未就绪');
    return withInventoryStage('上传物品图片', () => this.photoService!.prepare(
      principal, request.building, request.clientMutationId, request.photoIds!,
      config.appToken, config.inboundTableId, config.inventoryTableId, assertOwnership,
    ));
  }

  private async backfillInventoryPhotos(
    config: StrictInboundConfig,
    inventory: PersistedInventoryItem,
    photos: readonly { file_token: string }[],
    assertOwnership?: InventoryWriteOwnershipGuard,
  ): Promise<void> {
    if (!photos.length) return;
    const key = inventoryLedgerResource(config.inventoryTableId, inventory.recordId);
    const backfill = async () => {
      const readLedger = () => this.gateway.getRecord(
        config.appToken, config.inventoryTableId, inventory.recordId, TABLES.inventory.name,
      );
      await assertWriteOwnership(assertOwnership);
      const current = await readLedger();
      if (getRecordId(current) !== inventory.recordId ||
          normalizeSku(fieldText(current.fields, ['物品类别号'])) !== inventory.sku ||
          fieldBuilding(current.fields, ['楼栋']) !== inventory.building) {
        throw new ServiceUnavailableException('入库已保存，库存台账物品关联待核对');
      }
      if (!inventoryPhotoFieldIsEmpty(current.fields?.[INVENTORY_PHOTO_FIELD])) return;
      await assertWriteOwnership(assertOwnership);
      await this.gateway.updateRecord(
        config.appToken, config.inventoryTableId, inventory.recordId,
        { [INVENTORY_PHOTO_FIELD]: photos }, TABLES.inventory.name,
      );
      this.managementService?.invalidateCache();
      const updated = await readLedger();
      assertInventoryPhotoReceipt(updated.fields?.[INVENTORY_PHOTO_FIELD], photos);
    };
    await withInventoryStage('回填库存台账物品图片', () => this.stockOperations
      ? this.stockOperations.run([key], backfill)
      : this.runSerialInMap(this.serialByLedgerPhoto, key, backfill));
  }

  private async loadStrictMarkerSnapshot(
    config: StrictInboundConfig,
    sourceKey: string,
    fingerprints: StrictInboundFingerprints,
    photoIds?: string[],
    request?: TrustedInventoryNewInboundRequest,
    reopened?: CompletedPurchaseInboundRollback,
  ): Promise<StrictMarkerSnapshot> {
    const [inventory, inbound] = await Promise.all([
      withInventoryStage('核对库存台账入库标记', () =>
        this.gateway.searchRecords({
          appToken: config.appToken,
          tableId: config.inventoryTableId,
          tableName: TABLES.inventory.name,
          filter: buildExactTextSearchFilter('入库创建标识', sourceKey),
        }),
      ),
      withInventoryStage('核对入库记录标记', () =>
        this.gateway.searchRecords({
          appToken: config.appToken,
          tableId: config.inboundTableId,
          tableName: TABLES.inbound.name,
          filter: buildExactTextSearchFilter('入库来源', sourceKey),
        }),
      ),
    ]);
    const inventoryMarker = findUniqueMarker(
      inventory,
      '入库创建标识',
      sourceKey,
      TABLES.inventory.name,
    );
    const inboundMarker = findUniqueMarker(
      inbound,
      '入库来源',
      sourceKey,
      TABLES.inbound.name,
    );
    const authoritativeMarker = inventoryMarker;
    if (reopened) {
      const deleted = await this.gateway.tryGetRecord(
        config.appToken, config.inboundTableId, reopened.recordId, TABLES.inbound.name,
      );
      if (deleted || (inboundMarker && getRecordId(inboundMarker) === reopened.recordId)) {
        throw new ServiceUnavailableException('原入库记录删除结果尚未核实，请稍后重试');
      }
    }
    const retainedFingerprint = reopened && authoritativeMarker &&
      fieldText(authoritativeMarker.fields, ['入库请求指纹']);
    if (reopened && authoritativeMarker) {
      if (!retainedFingerprint) {
        throw consistencyConflict('原采购库存台账标记不完整');
      }
      const inventoryItem = parsePersistedInventory(authoritativeMarker);
      if (inventoryItem.sku !== reopened.sku || inventoryItem.building !== reopened.building) {
        throw consistencyConflict('原采购库存台账与已删除入库记录不一致');
      }
      if (request && readInventoryLedgerPreparationText(authoritativeMarker)) {
        assertPreparedCatalogLocationIdCompatible(authoritativeMarker, request);
      }
    }
    const fingerprint = authoritativeMarker && !retainedFingerprint
      ? assertPersistedMarkerFingerprint(
          authoritativeMarker,
          '入库创建标识',
          sourceKey,
          fingerprints,
          TABLES.inventory.name,
          readInventoryLedgerPreparationText(authoritativeMarker) ? request : undefined,
        )
      : (inboundMarker && [...fingerprints.accepted].find((candidate) =>
          inboundMarkerFingerprint(candidate, photoIds) === fieldText(inboundMarker.fields, ['入库请求指纹']))) ||
        fingerprints.current;
    for (const [record, markerField, tableName] of [
      [inventoryMarker, '入库创建标识', TABLES.inventory.name],
      [inboundMarker, '入库来源', TABLES.inbound.name],
    ] as const) {
      if (record) {
        assertPersistedMarker(
          record,
          markerField,
          sourceKey,
          record === inboundMarker ? inboundMarkerFingerprint(fingerprint, photoIds) : retainedFingerprint || fingerprint,
          tableName,
        );
      }
    }
    return {
      inventoryMarker,
      inboundMarker,
      fingerprint,
      ...(retainedFingerprint ? { retainedFingerprint } : {}),
    };
  }

  private async resolveStrictInboundConfig(): Promise<StrictInboundConfig> {
    const { appToken } = await this.resolveSource();
    const inventoryTableId = this.resolveInventoryTableId();
    const inboundTableId = readEnv(TABLES.inbound.env);
    if (!inboundTableId) throw new Error(`${TABLES.inbound.name}未配置`);
    return { appToken, inventoryTableId, inboundTableId };
  }

  private async createNewInventoryLedger(
    config: StrictInboundConfig,
    request: TrustedInventoryNewInboundRequest,
    sourceKey: string,
    fingerprint: string,
    targets: InboundMaterialTargets,
    assertOwnership?: InventoryWriteOwnershipGuard,
    onPersistedStage?: () => void,
    preparedAt?: string,
  ): Promise<BitableRecordItem> {
    const prefix = request.newItem.secondaryCategory.match(/([A-Z]\d)$/u)?.[1];
    if (!prefix) throw new BadRequestException('二级分类末尾缺少类别代码');
    const search = (filter: BitableRecordSearchFilter) => this.gateway.searchRecords({
      appToken: config.appToken, tableId: config.inventoryTableId, tableName: TABLES.inventory.name, filter,
    });
    const [categoryRows, prefixRows] = await Promise.all([
      search(buildExactTextSearchFilter('二级分类', request.newItem.secondaryCategory)),
      search({ conjunction: 'and', conditions: [{ field_name: '物品类别号', operator: 'contains', value: [prefix] }] }),
    ]);
    assertSecondaryCategoryPrimaryCategory(categoryRows, request, targets.skuField === INVENTORY_MOVEMENT_NATIVE_SKU_FIELD);
    const sku = generateSkuForNewInbound(categoryRows, request, prefixRows);
    const fields = {
      ...buildInventoryNewLedgerFields({ building: request.building, sku, newItem: request.newItem }, targets.ledgerSpecificationField, targets.ledgerSpecialtyField),
      ...inventoryUnitWriteFields(request.newItem.unit, targets.ledgerUnitOptions),
      入库创建标识: sourceKey,
      入库请求指纹: fingerprint,
      ...(preparedAt ? { 采购入库准备参数: JSON.stringify({ version: 1, status: 'prepared', preparedAt, request }) } : {}),
    };
    await assertWriteOwnership(assertOwnership);
    const recordId = await withInventoryStage('写入库存台账', () => this.gateway.createRecord(
      config.appToken, config.inventoryTableId, fields, TABLES.inventory.name,
    ));
    if (onPersistedStage) onPersistedStage();
    else this.managementService?.invalidateCache();
    return withInventoryStage('回读库存台账', () => this.gateway.getRecord(
      config.appToken, config.inventoryTableId, recordId, TABLES.inventory.name,
    ));
  }

  private async ensureStrictInboundFields(
    config: StrictInboundConfig,
    createMaterial = false,
    preparePurchase = false,
  ): Promise<InboundMaterialTargets> {
    const [inventorySchemas, inboundSchemas] =
      await Promise.all([
        this.gateway.getFieldSchemas(
          config.appToken,
          config.inventoryTableId,
          TABLES.inventory.name,
        ),
        this.gateway.getFieldSchemas(
          config.appToken,
          config.inboundTableId,
          TABLES.inbound.name,
        ),
      ]);
    const targets = await this.validateInboundMaterialSchema(config.appToken, config.inboundTableId, inboundSchemas, inventorySchemas);
    const inventoryMissing = this.missingInboundFields(
      TABLES.inventory.name,
      [
        {
          fieldName: getWarehouseInventoryLocationFieldName(),
          type: 3,
          autoCreateIfMissing: false,
        },
        { fieldName: '入库创建标识', type: 1 },
        { fieldName: '入库存放位置', type: 1 },
        { fieldName: '初始化库存数量', type: 2 },
        { fieldName: '入库请求指纹', type: 1 },
        ...(createMaterial ? [
          ...['一级分类', '二级分类', '名称', targets.ledgerSpecificationField, '品牌', '计数单位', targets.ledgerSpecialtyField]
            .map(fieldName => ({ fieldName, type: 3 as const, alternateType: ledgerTextOrSelectFields.has(fieldName) ? 1 as const : undefined, autoCreateIfMissing: false })),
          { fieldName: '物品类别号', type: 1 as const, autoCreateIfMissing: false },
          { fieldName: '最小库存量', type: 2 as const, autoCreateIfMissing: false },
        ] : []),
        ...(preparePurchase ? [{ fieldName: '采购入库准备参数', type: 1 as const }] : []),
      ],
      inventorySchemas,
    );
    const inboundMissing = this.missingInboundFields(
      TABLES.inbound.name,
      [
        { fieldName: '入库来源', type: 1 },
        { fieldName: INVENTORY_MOVEMENT_LOCATION_FIELD, type: 1 },
        { fieldName: '入库请求指纹', type: 1 },
      ],
      inboundSchemas,
    );
    const provisions = await Promise.allSettled([
      this.ensureMissingInboundFields(config.appToken, config.inventoryTableId, TABLES.inventory.name, inventoryMissing),
      this.ensureMissingInboundFields(config.appToken, config.inboundTableId, TABLES.inbound.name, inboundMissing),
    ]);
    for (const result of provisions) if (result.status === 'rejected') throw result.reason;
    return { ...targets, ledgerUnitOptions: inventoryUnitOptions(inventorySchemas) };
  }

  private async validateInboundMaterialSchema(
    appToken: string,
    tableId: string,
    existingSchemas?: readonly InventoryWorkflowFieldSchema[],
    inventorySchemas?: readonly InventoryWorkflowFieldSchema[],
  ): Promise<InboundMaterialTargets> {
    const schemas = existingSchemas ?? await this.gateway.getFieldSchemas(appToken, tableId, TABLES.inbound.name);
    const specificationField = inventorySpecificationFieldName(schemas);
    const specialtyField = inventorySpecialtyFieldName(schemas);
    let skuField = LEGACY_INBOUND_TARGETS.skuField;
    const nativeSku = schemas.find(field => field.fieldName === INVENTORY_MOVEMENT_NATIVE_SKU_FIELD && field.type === 1 && field.writable);
    if (nativeSku) {
      const inventoryTableId = this.resolveInventoryTableId();
      inventorySchemas ??= await this.gateway.getFieldSchemas(appToken, inventoryTableId, TABLES.inventory.name);
      const lookup = {
        ledgerTableId: inventoryTableId, ledger: inventorySchemas, movementTableId: tableId, movement: schemas,
        lookupName: '当前累积入库数量', buildingField: '楼栋', quantityField: '入库数量',
      };
      const matched = hasSkuWarehouseQuantityLookup({ ...lookup, skuField: nativeSku.fieldName });
      let groupedStock = hasSkuWarehouseStockFormula(inventoryTableId, inventorySchemas);
      const borrowTableId = readEnv(TABLES.borrow.env);
      if (!groupedStock && borrowTableId && inventorySchemas.some(field =>
        field.fieldName === '剩余库存' && field.formulaExpression?.includes(`bitable::$table[${borrowTableId}].FILTER(`))) {
        const borrow = await this.gateway.getFieldSchemas(appToken, borrowTableId, TABLES.borrow.name);
        groupedStock = Boolean(skuWarehouseBorrowAccounting(inventoryTableId, inventorySchemas, borrowTableId, borrow)?.enabled);
      }
      if (matched) {
        if (!groupedStock) {
          throw new BadRequestException('库存台账剩余库存公式与当前物品类别号入库记账不一致，请先核对记账配置');
        }
        skuField = nativeSku.fieldName;
      } else if ((groupedStock && !hasSkuWarehouseQuantityLookup({ ...lookup, skuField })) ||
          !schemas.some(field => field.fieldName === skuField && field.type === 1 && field.writable)) {
        throw new BadRequestException('库存台账入库查找引用或剩余库存公式与当前物品类别号不一致，请先核对记账配置');
      }
    }
    const materialFields: RequiredInboundField[] = INVENTORY_MOVEMENT_ITEM_FIELDS.map(name => {
      const fieldName = inventoryMaterialFieldName(name, schemas);
      return { fieldName, type: 3, autoCreateIfMissing: false,
        alternateType: name === INVENTORY_LEDGER_ZONE_FIELD ? 4 : ledgerTextOrSelectFields.has(fieldName) ? 1 : undefined };
    });
    this.missingInboundFields(TABLES.inbound.name, [{ fieldName: skuField, type: 1, autoCreateIfMissing: false }, ...materialFields], schemas);
    return {
      skuField, specificationField,
      ledgerSpecificationField: inventorySpecificationFieldName(inventorySchemas ?? []),
      specialtyField,
      ledgerSpecialtyField: inventorySpecialtyFieldName(inventorySchemas ?? []),
      inboundSpecialtyOptions: schemas.find(field => field.fieldName === specialtyField && field.type === 3)?.optionNames,
      zoneFieldType: schemas.find(field => field.fieldName === INVENTORY_LEDGER_ZONE_FIELD)?.type === 4 ? 4 : 3,
      inboundUnitOptions: inventoryUnitOptions(schemas),
    };
  }

  private missingInboundFields(
    tableName: string,
    requirements: readonly RequiredInboundField[],
    schemas: readonly InventoryWorkflowFieldSchema[],
  ): RequiredInboundField[] {
    const missing: RequiredInboundField[] = [];
    const schemaByName = new Map(
      schemas.map((schema) => [schema.fieldName, schema] as const),
    );
    for (const requirement of requirements) {
      const schema = schemaByName.get(requirement.fieldName);
      const expectedType = requirement.alternateType === 1 ? '文本或单选'
        : requirement.alternateType === 4 ? '单选或多选'
        : requirement.type === 2 ? '数字' : requirement.type === 3 ? '单选' : '文本';
      if (schema) {
        const correctType = schema.type === requirement.type ||
          (requirement.alternateType !== undefined && schema.type === requirement.alternateType);
        if (!correctType || !schema.writable) {
          throw new BadRequestException(
            `${tableName}字段“${requirement.fieldName}”必须是可写${expectedType}类型，请先修正多维表字段后重试`,
          );
        }
        continue;
      }
      if (requirement.autoCreateIfMissing === false || requirement.type === 3) {
        throw new BadRequestException(
          `${tableName}缺少字段“${requirement.fieldName}”，请先在飞书多维表创建可写${expectedType}字段后重试`,
        );
      }
      missing.push(requirement);
    }
    return missing;
  }

  private async ensureMissingInboundFields(appToken: string, tableId: string, tableName: string, missing: RequiredInboundField[]) {
    // Feishu field mutations stay serial within a table. Both schemas are checked before either table changes.
    for (const requirement of missing) {
      if (requirement.type === 2) {
        await this.gateway.ensureNumberField(
          appToken,
          tableId,
          requirement.fieldName,
          tableName,
        );
      } else {
        await this.gateway.ensureTextField(
          appToken,
          tableId,
          requirement.fieldName,
          tableName,
        );
      }
    }
  }

  private runSerial<T>(key: string, operation: () => Promise<T>): Promise<T> {
    return this.runSerialInMap(this.serialBySecondaryCategory, key, operation);
  }

  private runSourceSerial<T>(
    sourceKey: string,
    operation: () => Promise<T>,
  ): Promise<T> {
    return this.runSerialInMap(this.serialBySourceKey, sourceKey, operation);
  }

  private runSerialInMap<T>(
    serialMap: Map<string, Promise<void>>,
    key: string,
    operation: () => Promise<T>,
  ): Promise<T> {
    const normalizedKey = key.trim().toUpperCase();
    const previous = serialMap.get(normalizedKey) || Promise.resolve();
    const current = previous.catch(() => undefined).then(operation);
    const tail = current.then(
      () => undefined,
      () => undefined,
    );
    serialMap.set(normalizedKey, tail);
    void tail.finally(() => {
      if (serialMap.get(normalizedKey) === tail) {
        serialMap.delete(normalizedKey);
      }
    });
    return current;
  }

  private resolveInventoryTableId(): string {
    const inventoryTableId = readEnv(TABLES.inventory.env);
    if (!inventoryTableId) throw new Error('库存台账未配置');
    return inventoryTableId;
  }

  private async resolveSource(): Promise<{ appToken: string }> {
    const sourceUrl = readEnv('FEISHU_WAREHOUSE_SOURCE_URL');
    const parsed = parseFeishuBitableLink(sourceUrl);
    const appToken = await resolveBitableAppToken(this.httpService, {
      appToken: readEnv('FEISHU_WAREHOUSE_APP_TOKEN') || parsed.appToken,
      wikiToken: parsed.wikiToken,
      tableName: '南通运维全景驾驶舱-库房管理',
    });
    return { appToken };
  }
}

async function assertWriteOwnership(
  guard?: InventoryWriteOwnershipGuard,
): Promise<void> {
  if (guard) await guard();
}

async function withInventoryStage<T>(
  stage: string,
  operation: () => Promise<T>,
): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    if (error && typeof error === 'object' && !('inventoryStage' in error)) {
      Object.defineProperty(error, 'inventoryStage', {
        configurable: true,
        enumerable: false,
        value: stage,
      });
    }
    throw error;
  }
}

function hasStrictInboundSignal(
  request: InventoryMovementCreateRequest,
): boolean {
  const value = request as unknown as Record<string, unknown>;
  return ['mode', 'clientMutationId', 'newItem', 'photoIds'].some((field) =>
    Object.prototype.hasOwnProperty.call(value, field),
  );
}

function isStrictNewInboundRequest(
  request: InventoryMovementCreateRequest,
): request is InventoryNewInboundMovementCreateRequest {
  const value = request as unknown as Record<string, unknown>;
  return (
    value.type === 'inbound' &&
    value.mode === 'new' &&
    typeof value.clientMutationId === 'string' &&
    isRecord(value.newItem)
  );
}

function isStrictExistingInboundRequest(
  request: InventoryMovementCreateRequest,
): request is InventoryExistingInboundMovementCreateRequest {
  const value = request as unknown as Record<string, unknown>;
  return (
    value.type === 'inbound' &&
    value.mode === 'existing' &&
    typeof value.clientMutationId === 'string' &&
    typeof value.catalogRecordId === 'string' &&
    typeof value.sku === 'string' &&
    !Object.prototype.hasOwnProperty.call(value, 'newItem')
  );
}

function isLegacyMovementRequest(
  request: InventoryMovementCreateRequest,
): request is InventoryMovementCreateLegacyRequest {
  const value = request as unknown as Record<string, unknown>;
  return !['mode', 'clientMutationId', 'newItem'].some((field) =>
    Object.prototype.hasOwnProperty.call(value, field),
  );
}

function normalizeNewInboundRequest(
  request: TrustedInventoryNewInboundRequest,
  building: WarehouseBuilding,
): TrustedInventoryNewInboundRequest {
  const item = request.newItem as
    | Partial<PurchaseInboundNewItemInput>
    | undefined;
  return {
    type: 'inbound',
    mode: 'new',
    clientMutationId: clean(request.clientMutationId),
    photoIds: normalizeInventoryInboundPhotoIds(request.photoIds),
    building,
    quantity: request.quantity,
    occurredAt: clean(request.occurredAt),
    applicantOpenId: clean(request.applicantOpenId) || undefined,
    operatorOpenId: clean(request.operatorOpenId) || undefined,
    reason: clean(request.reason) || undefined,
    destinationBuilding: request.destinationBuilding,
    expectedReturnAt: clean(request.expectedReturnAt) || undefined,
    newItem: {
      specialty: clean(item?.specialty) || undefined,
      primaryCategory: clean(item?.primaryCategory),
      secondaryCategory: clean(item?.secondaryCategory),
      name: clean(item?.name),
      specification: clean(item?.specification),
      location: clean(item?.location),
      ...(clean(item?.locationRecordId)
        ? { locationRecordId: clean(item?.locationRecordId) }
        : {}),
      brand: clean(item?.brand) || undefined,
      unit: clean(item?.unit) || undefined,
      minimumQuantity:
        item?.minimumQuantity === undefined ? undefined : item.minimumQuantity,
    },
  };
}

function normalizeExistingInboundRequest(
  request: InventoryExistingInboundMovementCreateRequest,
  building: WarehouseBuilding,
): InventoryExistingInboundMovementCreateRequest {
  return {
    type: 'inbound',
    mode: 'existing',
    clientMutationId: clean(request.clientMutationId),
    photoIds: normalizeInventoryInboundPhotoIds(request.photoIds),
    catalogRecordId: clean(request.catalogRecordId),
    sku: clean(request.sku).toUpperCase(),
    building,
    quantity: request.quantity,
    occurredAt: clean(request.occurredAt),
    applicantOpenId: clean(request.applicantOpenId) || undefined,
    operatorOpenId: clean(request.operatorOpenId) || undefined,
    reason: clean(request.reason) || undefined,
    destinationBuilding: request.destinationBuilding,
    expectedReturnAt: clean(request.expectedReturnAt) || undefined,
  };
}

function normalizeLegacyMovementRequest(
  request: InventoryMovementCreateLegacyRequest,
  type: InventoryMovementCreateLegacyRequest['type'],
  building: WarehouseBuilding,
): InventoryMovementCreateLegacyRequest {
  return {
    type,
    catalogRecordId: clean(request.catalogRecordId),
    sku: clean(request.sku).toUpperCase(),
    building,
    quantity: request.quantity,
    occurredAt: clean(request.occurredAt),
    applicantOpenId: clean(request.applicantOpenId) || undefined,
    operatorOpenId: clean(request.operatorOpenId) || undefined,
    reason: clean(request.reason) || undefined,
    destinationBuilding: request.destinationBuilding,
    expectedReturnAt: clean(request.expectedReturnAt) || undefined,
  };
}

function buildStrictInboundFingerprint(
  request:
    | TrustedInventoryNewInboundRequest
    | InventoryExistingInboundMovementCreateRequest,
): string {
  const common = {
    type: 'inbound',
    mode: request.mode,
    building: request.building,
    quantity: request.quantity,
    occurredAt: normalizeFingerprintDate(request.occurredAt, '入库日期', true),
    applicantOpenId: clean(request.applicantOpenId),
    operatorOpenId: clean(request.operatorOpenId),
    reason: clean(request.reason),
    destinationBuilding: clean(request.destinationBuilding),
    expectedReturnAt: normalizeFingerprintDate(
      request.expectedReturnAt,
      '预计归还日期',
      false,
    ),
  };
  const payload =
    request.mode === 'new'
      ? {
          ...common,
          newItem: {
            ...(request.newItem.specialty ? { specialty: clean(request.newItem.specialty) } : {}),
            primaryCategory: clean(request.newItem.primaryCategory),
            secondaryCategory: clean(request.newItem.secondaryCategory),
            name: clean(request.newItem.name),
            specification: clean(request.newItem.specification),
            location: clean(request.newItem.location),
            ...(clean(request.newItem.locationRecordId)
              ? {
                  locationRecordId: clean(request.newItem.locationRecordId),
                }
              : {}),
            brand: clean(request.newItem.brand),
            unit: clean(request.newItem.unit),
            minimumQuantity:
              request.newItem.minimumQuantity === undefined
                ? null
                : request.newItem.minimumQuantity,
          },
        }
      : {
          ...common,
          existingItem: {
            catalogRecordId: clean(request.catalogRecordId),
            sku: normalizeSku(request.sku),
          },
        };
  return createHash('sha256')
    .update(JSON.stringify(payload), 'utf8')
    .digest('hex');
}

function singleStrictInboundFingerprint(
  fingerprint: string,
): StrictInboundFingerprints {
  return { current: fingerprint, accepted: new Set([fingerprint]) };
}

function inboundMarkerFingerprint(base: string, photoIds?: readonly string[]): string {
  if (!photoIds?.length) return base;
  return createHash('sha256').update(JSON.stringify({ base, photoIds })).digest('hex');
}

function buildStrictInboundFingerprints(
  request:
    | TrustedInventoryNewInboundRequest
    | InventoryExistingInboundMovementCreateRequest,
): StrictInboundFingerprints {
  const current = buildStrictInboundFingerprint(request);
  const accepted = new Set([current]);
  if (request.mode !== 'new') return { current, accepted };

  const hasLocationRecordId = Boolean(clean(request.newItem.locationRecordId));
  const minimumQuantity = request.newItem.minimumQuantity;
  const acceptsDefaultMinimum =
    minimumQuantity === undefined ||
    minimumQuantity === null ||
    minimumQuantity === 0;
  const addVariant = (
    omitLocationRecordId: boolean,
    defaultMinimum?: 0 | undefined,
  ) => {
    const newItem: PurchaseInboundNewItemInput = { ...request.newItem };
    if (omitLocationRecordId) delete newItem.locationRecordId;
    if (acceptsDefaultMinimum) newItem.minimumQuantity = defaultMinimum;
    accepted.add(buildStrictInboundFingerprint({ ...request, newItem }));
  };
  if (hasLocationRecordId)
    addVariant(true, minimumQuantity === 0 ? 0 : undefined);
  if (acceptsDefaultMinimum) {
    addVariant(false, undefined);
    addVariant(false, 0);
    if (hasLocationRecordId) {
      addVariant(true, undefined);
      addVariant(true, 0);
    }
  }
  return { current, accepted };
}

function normalizeFingerprintDate(
  value: unknown,
  fieldName: string,
  required: boolean,
): string {
  const text = clean(value);
  if (!text && !required) return '';
  const timestamp = Date.parse(text);
  if (!Number.isFinite(timestamp)) {
    throw new BadRequestException(`请输入有效${fieldName}`);
  }
  return new Date(timestamp).toISOString();
}

function findUniqueMarker(
  records: BitableRecordItem[],
  fieldName: string,
  sourceKey: string,
  tableName: string,
): BitableRecordItem | undefined {
  const matches = records.filter(
    (record) => fieldText(record.fields, [fieldName]) === sourceKey,
  );
  if (matches.length > 1) {
    throw consistencyConflict(
      `${tableName}存在重复的${fieldName} ${sourceKey}`,
    );
  }
  return matches[0];
}

function findUniqueRecord(
  records: BitableRecordItem[],
  label: string,
): BitableRecordItem {
  if (records.length === 0) {
    throw consistencyConflict(`${label}不存在`);
  }
  if (records.length > 1) {
    throw consistencyConflict(`${label}不唯一`);
  }
  return records[0];
}

function assertPersistedMarker(
  record: BitableRecordItem | undefined,
  markerField: string,
  sourceKey: string,
  fingerprint: string,
  tableName: string,
): asserts record is BitableRecordItem {
  if (!record) {
    throw consistencyConflict(`${tableName}标记记录不存在`);
  }
  if (fieldText(record.fields, [markerField]) !== sourceKey) {
    throw consistencyConflict(`${tableName}${markerField}不一致`);
  }
  if (fieldText(record.fields, ['入库请求指纹']) !== fingerprint) {
    throw consistencyConflict(`${tableName}入库请求指纹不一致`);
  }
}

function assertPersistedMarkerFingerprint(
  record: BitableRecordItem | undefined,
  markerField: string,
  sourceKey: string,
  fingerprints: StrictInboundFingerprints,
  tableName: string,
  request?: TrustedInventoryNewInboundRequest,
): string {
  if (!record) {
    throw consistencyConflict(`${tableName}标记记录不存在`);
  }
  if (fieldText(record.fields, [markerField]) !== sourceKey) {
    throw consistencyConflict(`${tableName}${markerField}不一致`);
  }
  const persisted = fieldText(record.fields, ['入库请求指纹']);
  if (!fingerprints.accepted.has(persisted)) {
    throw consistencyConflict(`${tableName}入库请求指纹不一致`);
  }
  if (request && persisted !== fingerprints.current) {
    assertPreparedCatalogLocationIdCompatible(record, request);
  }
  return persisted;
}

function assertPreparedCatalogLocationIdCompatible(
  record: BitableRecordItem,
  request: TrustedInventoryNewInboundRequest,
): void {
  const payload = parsePreparedCatalogPayload(record);
  if (!isRecord(payload.request) || !isRecord(payload.request.newItem)) {
    throw consistencyConflict('物品类别采购入库准备参数缺少请求内容');
  }
  const preparedLocationRecordId = clean(
    payload.request.newItem.locationRecordId,
  );
  const currentLocationRecordId = clean(request.newItem.locationRecordId);
  if (
    preparedLocationRecordId &&
    currentLocationRecordId &&
    preparedLocationRecordId !== currentLocationRecordId
  ) {
    throw consistencyConflict('物品类别存放位置记录不一致');
  }
}

function parsePersistedCatalog(
  record: BitableRecordItem,
): PersistedCatalogItem {
  const item: PersistedCatalogItem = {
    recordId: getRecordId(record),
    sku: normalizeSku(
      fieldText(record.fields, ['物品类别号', '物品类别号（单选）']),
    ),
    building: requireBuilding(record.fields, '物品类别'),
    name: fieldText(record.fields, ['名称']),
    specialty: firstNonEmptyFieldText(record.fields, [...INVENTORY_SPECIALTY_FIELD_NAMES, '专业']),
    specification: readInventorySpecification(record.fields),
    brand: fieldText(record.fields, ['品牌']),
    primaryCategory: fieldText(record.fields, ['一级分类']),
    secondaryCategory: fieldText(record.fields, ['二级分类']),
    unit: readInventoryUnit(record.fields?.计数单位),
    minimumQuantity: fieldOptionalNumber(record.fields, ['最小库存量']),
  };
  requirePersistedText(item.recordId, '物品类别 record_id');
  requirePersistedText(item.sku, '物品类别号');
  requirePersistedText(item.name, '物品类别名称');
  requirePersistedText(item.specification, '物品类别规格');
  requirePersistedText(item.primaryCategory, '物品类别一级分类');
  requirePersistedText(item.secondaryCategory, '物品类别二级分类');
  return item;
}

function parsePreparedCatalogPayload(
  record: BitableRecordItem,
): Record<string, unknown> {
  const raw = readInventoryLedgerPreparationText(record);
  let payload: unknown;
  try {
    payload = JSON.parse(raw);
  } catch {
    throw consistencyConflict('物品类别采购入库准备参数无效');
  }
  if (!isRecord(payload) || payload.version !== 1) {
    throw consistencyConflict('物品类别采购入库准备参数版本无效');
  }
  return payload;
}

function parsePreparedCatalogAt(record: BitableRecordItem): string {
  const payload = parsePreparedCatalogPayload(record);
  const preparedAt = clean(payload.preparedAt);
  const timestamp = Date.parse(preparedAt);
  if (!Number.isFinite(timestamp)) {
    throw consistencyConflict('物品类别采购入库准备时间无效');
  }
  return new Date(timestamp).toISOString();
}

function parsePersistedInventory(
  record: BitableRecordItem,
): PersistedInventoryItem {
  const storageLocation = firstNonEmptyFieldText(
    record.fields,
    getWarehouseInventoryFormalLocationReadFieldNames(),
  );
  const item: PersistedInventoryItem = {
    recordId: getRecordId(record),
    sku: normalizeSku(
      fieldText(record.fields, ['物品类别号', '物品类别号（单选）']),
    ),
    building: requireBuilding(record.fields, '库存台账'),
    location: firstNonEmptyFieldText(
      record.fields,
      getWarehouseInventoryLocationReadFieldNames(),
    ),
    storageLocation,
    initialQuantity: fieldOptionalNumber(record.fields, ['初始化库存数量']),
  };
  requirePersistedText(item.recordId, '库存台账 record_id');
  requirePersistedText(item.sku, '库存台账物品类别号');
  requirePersistedText(item.location, '库存台账存放位置');
  return item;
}

function parsePersistedInbound(
  record: BitableRecordItem,
): PersistedInboundItem {
  const quantity = fieldNumber(record.fields, ['入库数量']);
  const occurredAt = fieldDate(record.fields, ['入库日期']);
  const correction = readMovementCorrection(record, 'inbound');
  const item: PersistedInboundItem = {
    recordId: getRecordId(record),
    sourceKey: fieldText(record.fields, ['入库来源']),
    fingerprint: fieldText(record.fields, ['入库请求指纹']),
    sku: normalizeSku(
      firstNonEmptyFieldText(record.fields, [INVENTORY_MOVEMENT_NATIVE_SKU_FIELD, '物品类别号', '物品类别号（单选）']),
    ),
    building: requireBuilding(record.fields, '入库填写'),
    quantity,
    occurredAt: occurredAt || '',
    ...(correction ? { original: correction.original } : {}),
    operator: inventoryInboundResponsibleDisplay(record.fields || {}),
    location: firstNonEmptyFieldText(record.fields, [INVENTORY_MOVEMENT_LOCATION_FIELD]),
  };
  requirePersistedText(item.recordId, '入库填写 record_id');
  requirePersistedText(item.sourceKey, '入库来源');
  requirePersistedText(item.fingerprint, '入库请求指纹');
  requirePersistedText(item.sku, '入库填写物品类别号');
  if (!Number.isInteger(quantity) || quantity <= 0) {
    throw consistencyConflict('入库填写数量缺失或无效');
  }
  requirePersistedText(item.occurredAt, '入库填写日期');
  return item;
}

function assertNewCatalogMatchesRequest(
  catalog: PersistedCatalogItem,
  request: TrustedInventoryNewInboundRequest,
): void {
  const expected = request.newItem;
  if (expected.specialty) assertPersistedEqual(catalog.specialty || '', expected.specialty, '物品所属设备');
  assertPersistedEqual(catalog.building, request.building, '物品类别楼栋');
  assertPersistedEqual(
    catalog.primaryCategory,
    clean(expected.primaryCategory),
    '物品类别一级分类',
  );
  assertPersistedEqual(
    catalog.secondaryCategory,
    clean(expected.secondaryCategory),
    '物品类别二级分类',
  );
  assertPersistedEqual(catalog.name, clean(expected.name), '物品类别名称');
  assertPersistedEqual(
    catalog.specification,
    clean(expected.specification),
    '物品类别规格',
  );
  if (expected.brand !== undefined) {
    assertPersistedEqual(catalog.brand, clean(expected.brand), '物品类别品牌');
  }
  if (expected.unit !== undefined) {
    assertPersistedEqual(
      catalog.unit,
      clean(expected.unit),
      '物品类别计数单位',
    );
  }
  assertPersistedEqual(
    catalog.minimumQuantity ?? 0,
    expected.minimumQuantity ?? 0,
    '物品类别最小库存量',
  );
}

function assertNewInventoryMatchesRequest(
  inventory: PersistedInventoryItem,
  catalog: PersistedCatalogItem,
  request: TrustedInventoryNewInboundRequest,
  originalLocation = '',
): void {
  assertCatalogInventoryAssociation(catalog, inventory);
  const expectedLocation = clean(request.newItem.location);
  if (!originalLocation || originalLocation !== expectedLocation) {
    assertPersistedEqual(inventory.location, expectedLocation, '库存台账存放位置');
    assertPersistedEqual(inventory.storageLocation, expectedLocation, '库存台账存放位置字段');
  }
  assertPersistedEqual(inventory.initialQuantity, 0, '库存台账初始化库存数量');
}

function assertCatalogInventoryAssociation(
  catalog: PersistedCatalogItem,
  inventory: PersistedInventoryItem,
): void {
  assertPersistedEqual(inventory.sku, catalog.sku, '库存台账物品类别号');
  assertPersistedEqual(inventory.building, catalog.building, '库存台账楼栋');
}

function assertInboundMatchesRequest(
  inbound: PersistedInboundItem,
  catalog: PersistedCatalogItem,
  inventory: PersistedInventoryItem,
  request:
    | InventoryNewInboundMovementCreateRequest
    | TrustedInventoryNewInboundRequest
    | InventoryExistingInboundMovementCreateRequest,
  sourceKey: string,
  fingerprint: string,
): void {
  assertCatalogInventoryAssociation(catalog, inventory);
  assertPersistedEqual(inbound.sourceKey, sourceKey, '入库来源');
  assertPersistedEqual(inbound.fingerprint, fingerprint, '入库请求指纹');
  assertPersistedEqual(inbound.sku, catalog.sku, '入库填写物品类别号');
  assertPersistedEqual(inbound.sku, inventory.sku, '入库填写库存关联');
  assertPersistedEqual(inbound.building, catalog.building, '入库填写楼栋');
  assertPersistedEqual(inbound.building, request.building, '入库目标楼栋');
  assertPersistedEqual(inbound.original?.quantity ?? inbound.quantity, request.quantity, '入库数量');
  assertPersistedEqual(
    inbound.original?.occurredAt ?? inbound.occurredAt,
    normalizeFingerprintDate(request.occurredAt, '入库日期', true),
    '入库日期',
  );
}

function toMovementOption(
  catalog: PersistedCatalogItem,
  inventory: PersistedInventoryItem,
): InventoryMovementOptionItem {
  return {
    catalogRecordId: catalog.recordId,
    inventoryRecordId: inventory.recordId,
    sku: catalog.sku,
    name: catalog.name,
    specification: catalog.specification,
    brand: catalog.brand,
    primaryCategory: catalog.primaryCategory,
    secondaryCategory: catalog.secondaryCategory,
    building: catalog.building,
    location: inventory.location,
    unit: catalog.unit,
    availableQuantity: 0,
  };
}

function buildPersistedInboundResult(
  catalog: PersistedCatalogItem,
  inventory: PersistedInventoryItem,
  inbound: PersistedInboundItem,
  alreadyProcessed: boolean,
): TrustedInventoryInboundResult {
  const movement: InventoryMovementItem & {
    brand: string;
    primaryCategory: string;
    secondaryCategory: string;
    categories: string[];
  } = {
    recordId: inbound.recordId,
    pendingSync: false,
    type: 'inbound',
    sku: inbound.sku,
    name: catalog.name,
    specification: catalog.specification,
    brand: catalog.brand,
    primaryCategory: catalog.primaryCategory,
    secondaryCategory: catalog.secondaryCategory,
    categories: [catalog.primaryCategory, catalog.secondaryCategory],
    quantity: inbound.quantity,
    unit: catalog.unit,
    building: inbound.building,
    destinationBuilding: '',
    location: inbound.location || inventory.location,
    reason: '',
    operator: inbound.operator,
    applicant: '',
    status: '已入库',
    occurredAt: inbound.occurredAt,
    expectedReturnAt: null,
    overdue: false,
  };
  return {
    response: {
      success: true,
      recordId: inbound.recordId,
      type: 'inbound',
      message: '入库记录已提交',
      movement,
    },
    catalogRecordId: catalog.recordId,
    inventoryRecordId: inventory.recordId,
    inboundRecordId: inbound.recordId,
    alreadyProcessed,
  };
}

function withTransportMutation(
  result: TrustedInventoryInboundResult,
  clientMutationId: string,
): TrustedInventoryInboundResult {
  return {
    ...result,
    response: {
      ...result.response,
      movement: {
        ...result.response.movement,
        clientMutationId,
      },
    },
  };
}

function assertSecondaryCategoryPrimaryCategory(
  categoryCatalogRecords: BitableRecordItem[],
  request: TrustedInventoryNewInboundRequest,
  useConfiguredCategories: boolean,
): void {
  // The new ledger includes historical reclassified rows. Use the approved
  // layout's category mapping for known categories when creating new stock.
  const configured = useConfiguredCategories && INVENTORY_NEW_ITEM_CATEGORY_OPTIONS.find(option =>
    option.secondaryCategories.some(category => category === request.newItem.secondaryCategory),
  );
  if (configured) {
    if (configured.primaryCategory !== request.newItem.primaryCategory) {
      throw new BadRequestException(`二级分类“${request.newItem.secondaryCategory}”已归属一级分类“${configured.primaryCategory}”`);
    }
    return;
  }
  const conflictingPrimaryCategory = categoryCatalogRecords
    .map((record) => fieldText(record.fields, ['一级分类']))
    .find(
      (primaryCategory) =>
        primaryCategory && primaryCategory !== request.newItem.primaryCategory,
    );
  if (conflictingPrimaryCategory) {
    throw new BadRequestException(
      `二级分类“${request.newItem.secondaryCategory}”已归属一级分类“${conflictingPrimaryCategory}”`,
    );
  }
}

function generateSkuForNewInbound(
  categoryCatalogRecords: BitableRecordItem[],
  request: TrustedInventoryNewInboundRequest,
  knownPrefixRecords: BitableRecordItem[],
): string {
  try {
    return generateInventorySku({
      secondaryCategory: request.newItem.secondaryCategory,
      catalogRecords: categoryCatalogRecords.map((record) => ({
        building: fieldText(record.fields, ['楼栋']),
        secondaryCategory: fieldText(record.fields, ['二级分类']),
        sku: fieldText(record.fields, ['物品类别号', '物品类别号（单选）']),
      })),
      reservedSkus: knownPrefixRecords.map(record => normalizeSku(fieldText(record.fields, ['物品类别号']))),
    });
  } catch (error) {
    throw asBadRequest(error);
  }
}

function normalizeSku(value: unknown): string {
  return clean(value).toUpperCase();
}

function assertTrustedSourceKey(
  sourceKey: string,
  request: TrustedInventoryInboundRequest,
): void {
  if (!/^(手工|采购):[^\r\n]{1,128}$/u.test(sourceKey)) {
    throw new BadRequestException('入库来源标识格式无效');
  }
  if (
    sourceKey.startsWith('手工:') &&
    sourceKey !== `手工:${clean(request.clientMutationId)}`
  ) {
    throw new BadRequestException('手工入库来源标识与请求标识不一致');
  }
}

function requireBuilding(
  fields: Record<string, unknown> | undefined,
  tableName: string,
): WarehouseBuilding {
  const building = fieldBuilding(fields, ['楼栋']);
  if (!building) {
    throw consistencyConflict(`${tableName}楼栋缺失或无效`);
  }
  return building;
}

function requirePersistedText(value: string, label: string): void {
  if (!value) throw consistencyConflict(`${label}缺失`);
}

function assertPersistedEqual(
  actual: unknown,
  expected: unknown,
  label: string,
): void {
  if (actual !== expected) {
    throw consistencyConflict(`${label}与请求或关联记录不一致`);
  }
}

function consistencyConflict(message: string): ConflictException {
  return new ConflictException(`入库数据一致性冲突：${message}`);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function getRecordId(record: BitableRecordItem | undefined): string {
  return clean(record?.record_id || record?.id);
}

function fieldValue(
  fields: Record<string, unknown> | undefined,
  names: string[],
): unknown {
  for (const name of names) {
    if (Object.prototype.hasOwnProperty.call(fields || {}, name)) {
      return fields?.[name];
    }
  }
  return undefined;
}

function fieldText(
  fields: Record<string, unknown> | undefined,
  names: string[],
): string {
  return displayValues(fieldValue(fields, names)).join('、').trim();
}

function firstNonEmptyFieldText(
  fields: Record<string, unknown> | undefined,
  names: string[],
): string {
  for (const name of names) {
    const value = fieldText(fields, [name]);
    if (value) return value;
  }
  return '';
}

function fieldNumber(
  fields: Record<string, unknown> | undefined,
  names: string[],
): number {
  const value = fieldValue(fields, names);
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  const parsed = Number(displayValues(value).join(''));
  return Number.isFinite(parsed) ? parsed : 0;
}

function fieldOptionalNumber(
  fields: Record<string, unknown> | undefined,
  names: string[],
): number | null {
  const value = fieldValue(fields, names);
  if (
    value === null ||
    value === undefined ||
    displayValues(value).length === 0
  ) {
    return null;
  }
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  const parsed = Number(displayValues(value).join(''));
  return Number.isFinite(parsed) ? parsed : null;
}

function fieldBuilding(
  fields: Record<string, unknown> | undefined,
  names: string[],
): WarehouseBuilding | null {
  const values = displayValues(fieldValue(fields, names));
  return (
    WAREHOUSE_BUILDINGS.find((building) => values.includes(building)) || null
  );
}

function fieldDate(
  fields: Record<string, unknown> | undefined,
  names: string[],
): string | null {
  const value = fieldValue(fields, names);
  const timestamp =
    typeof value === 'number' ? value : Date.parse(fieldText(fields, names));
  return Number.isFinite(timestamp) ? new Date(timestamp).toISOString() : null;
}

function displayValues(value: unknown): string[] {
  if (value === null || value === undefined) return [];
  if (Array.isArray(value)) return value.flatMap(displayValues);
  if (typeof value === 'string' || typeof value === 'number') {
    const text = String(value).trim();
    return text ? [text] : [];
  }
  if (typeof value === 'object') {
    const object = value as Record<string, unknown>;
    for (const key of ['text', 'name', 'value']) {
      const values = displayValues(object[key]);
      if (values.length) return values;
    }
  }
  return [];
}

function asBadRequest(error: unknown): BadRequestException {
  if (error instanceof BadRequestException) return error;
  return new BadRequestException(
    error instanceof Error ? error.message : String(error),
  );
}

function buildExactTextSearchFilter(
  fieldName: string,
  value: string,
): BitableRecordSearchFilter {
  return {
    conjunction: 'and',
    conditions: [{ field_name: fieldName, operator: 'is', value: [value] }],
  };
}

function clean(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function parseType(value: unknown): InventoryMovementType {
  if (value === 'inbound' || value === 'outbound' || value === 'borrow') {
    return value;
  }
  throw new BadRequestException('未知库存业务类型');
}

function parseBuilding(value: unknown): WarehouseBuilding {
  const building = String(value || '') as WarehouseBuilding;
  if (WAREHOUSE_BUILDINGS.includes(building)) return building;
  throw new BadRequestException('请选择有效楼栋');
}
