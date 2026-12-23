import { businessPermissionScopeKey, hasBusinessPermissionSomewhere, isProfessionalBusinessPrincipal } from '../../../shared/business-permissions';
import { accessBuildings } from '../../../shared/building-access';
import type { AccessPrincipal } from '../../../shared/access-control.interface';
import { HttpService } from '@nestjs/axios';
import { setTimeout as wait } from 'node:timers/promises';
import {
  BadGatewayException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
  ServiceUnavailableException,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
import type {
  InventoryItemsQuery,
  InventoryItemsResponse,
  InventoryManagementDashboard,
  InventoryManagementSourceStatus,
  InventoryRecordEditKind,
  InventoryMovementsQuery,
  InventoryMovementsResponse,
  InventoryMovementRefresh,
  InventorySourceKey,
} from '../../../shared/inventory-management.interface';
import {
  parseFeishuBitableLink,
  readEnv,
} from '../../common/config/external-services.config';
import {
  createBitableBackgroundRefresh,
  fetchBitableRecords,
  getBitableRecordsFetchedAt,
  getBitableSyncTime,
  isBitableRecordReadStale,
  getRecordId,
  getBitableRecordCacheGeneration,
  resolveBitableAppToken,
  type BitableRecordItem,
} from '../../common/feishu/bitable-direct-read';
import {
  buildInventoryManagementSnapshot,
  projectInventoryItems,
  projectInventoryMovementRows,
  queryInventoryItems,
  queryInventoryMovements,
  scopedInventoryItem,
} from './inventory-management.mapper';
import { describeInventoryLedgerImages, findInventoryLedgerImage, INVENTORY_PHOTO_FIELD, InventoryInboundPhotoService } from './inventory-inbound-photo.service';
import { InventoryWorkflowGateway } from './inventory-workflow.gateway';
import { canPerformInventoryAction } from '../../../shared/business-permissions';

const CACHE_TTL_MS = 4 * 60 * 60 * 1000;
const SCOPED_DASHBOARD_TTL_MS = 30_000;
const SCOPED_DASHBOARD_CACHE_LIMIT = 64;
const PHOTO_METADATA_TTL_MS = 60_000;
const PHOTO_METADATA_FIRST_READ_WAIT_MS = 800;
const BITABLE_READ_CONFLICT = '数据在读取期间已变更，请重新读取';
const DISPLAY_READ_RETRY_DELAYS_MS = [250, 800];

function inventoryExportPrincipal(principal: AccessPrincipal): AccessPrincipal {
  const read = { module: 'inventory', action: 'read' } as const;
  const download = { module: 'inventory', action: 'export' } as const;
  if (principal.requiresPasswordChange || !hasBusinessPermissionSomewhere(principal, read) ||
      !hasBusinessPermissionSomewhere(principal, download)) {
    throw new ForbiddenException('当前账号没有库存读取和导出权限');
  }
  return { ...principal, permissionContext: read, permissionRequirements: [download] };
}

type WarehouseTableKey = Exclude<InventorySourceKey, 'catalog'>;
const TABLES: Record<WarehouseTableKey, { name: string; env: string }> = {
  inventory: {
    name: '库存台账',
    env: 'FEISHU_WAREHOUSE_INVENTORY_TABLE_ID',
  },
  inbound: {
    name: '入库填写',
    env: 'FEISHU_WAREHOUSE_INBOUND_TABLE_ID',
  },
  outbound: {
    name: '出库填写',
    env: 'FEISHU_WAREHOUSE_OUTBOUND_TABLE_ID',
  },
  borrow: {
    name: '借调填写',
    env: 'FEISHU_WAREHOUSE_BORROW_TABLE_ID',
  },
  prices: {
    name: '库房物资价格',
    env: 'FEISHU_WAREHOUSE_PRICE_TABLE_ID',
  },
  managers: {
    name: '配置楼栋负责人',
    env: 'FEISHU_WAREHOUSE_MANAGER_TABLE_ID',
  },
};

interface SectionReadResult {
  records: BitableRecordItem[];
  status: InventoryManagementSourceStatus;
}

interface DashboardCacheEntry {
  expiresAt: number;
  value?: InventoryManagementDashboard;
  request?: Promise<InventoryManagementDashboard>;
}

@Injectable()
export class InventoryManagementService
  implements OnModuleInit, OnModuleDestroy
{
  private readonly logger = new Logger(InventoryManagementService.name);
  private readonly dashboards = new Map<string, DashboardCacheEntry>();
  private inventoryPhotoMetadata?: {
    key: string;
    expiresAt: number;
    photos: Map<string, NonNullable<InventoryItemsResponse['items'][number]['images']>>;
  };
  private inventoryPhotoRead?: { key: string; pending: Promise<void> };
  private inventoryPhotoRetryAfter?: { key: string; at: number };
  private attachmentField?: { key: string; expiresAt: number; pending: Promise<string> };
  private readonly backgroundRefresh = createBitableBackgroundRefresh({
    name: InventoryManagementService.name,
    warm: async () => {
      await this.getDashboard(false, undefined, true);
      if (readEnv(TABLES.outbound.env)) {
        // Reuse the same read-only cache as the page so the first outbound visit need not scan after startup.
        await this.getMovements({ type: 'outbound', page: 1, pageSize: 20 });
      }
    },
    refresh: async () => {
      await this.getDashboard(true);
    },
  });

  constructor(
    private readonly httpService: HttpService,
    @Optional() private readonly photoService?: InventoryInboundPhotoService,
    @Optional() private readonly inventoryGateway?: InventoryWorkflowGateway,
  ) {}

  onModuleInit(): void {
    this.backgroundRefresh.start();
  }

  onModuleDestroy(): void {
    this.backgroundRefresh.stop();
  }

  invalidateCache(): void {
    this.sourceReads.clear();
    this.dashboards.clear();
    this.inventoryPhotoMetadata = undefined;
    this.inventoryPhotoRead = undefined;
    this.inventoryPhotoRetryAfter = undefined;
  }

  async resolveRecordEditSource(kind: InventoryRecordEditKind) {
    const table = TABLES[kind === 'ledger' ? 'inventory' : kind];
    const tableId = readEnv(table.env);
    if (!tableId) throw new ServiceUnavailableException(`${table.name}数据源未配置`);
    const { appToken } = await this.resolveSource();
    return { appToken, tableId, tableName: table.name };
  }

  async getDashboard(
    forceRefresh = false,
    principal?: AccessPrincipal,
    overviewOnly = false,
  ): Promise<InventoryManagementDashboard> {
    const scoped = principal && (isProfessionalBusinessPrincipal(principal) || accessBuildings(principal) !== null)
      ? principal
      : undefined;
    const scopeKey = scoped ? businessPermissionScopeKey(scoped) : '';
    const key = (overviewOnly ? 'overview/' : '') + scopeKey;
    let entry = this.dashboards.get(key);
    if (!forceRefresh && entry?.value && entry.expiresAt > Date.now()) return entry.value;
    if (entry?.request) {
      if (!forceRefresh) return entry.request;
      try {
        await entry.request;
      } catch {
        // A forced refresh still needs a fresh attempt after an older read fails.
      }
      return this.getDashboard(true, principal, overviewOnly);
    }
    if (!entry) {
      entry = { expiresAt: 0 };
      if (scoped && this.dashboards.size >= SCOPED_DASHBOARD_CACHE_LIMIT) {
        const removable = [...this.dashboards].find(([scope, state]) => scope && scope !== 'overview/' && !state.request);
        if (removable) this.dashboards.delete(removable[0]);
      }
      if (!scoped || this.dashboards.size < SCOPED_DASHBOARD_CACHE_LIMIT) this.dashboards.set(key, entry);
    }
    const state = entry;
    const request = this.buildDashboard(forceRefresh, scoped, overviewOnly).then((dashboard) => {
      if (hasConfiguredSectionFailure(dashboard)) {
        if (state.value && !scoped) {
          this.logger.warn('库存数据刷新不完整，继续使用最近一次成功看板并等待下次刷新');
          state.value.syncState = 'stale';
          return state.value;
        }
        return dashboard;
      }
      state.value = dashboard;
      state.expiresAt = Date.now() + (scoped ? SCOPED_DASHBOARD_TTL_MS : CACHE_TTL_MS);
      if (forceRefresh) {
        const otherView = (overviewOnly ? '' : 'overview/') + scopeKey;
        if (!this.dashboards.get(otherView)?.request) this.dashboards.delete(otherView);
      }
      return dashboard;
    }).catch((error) => {
      if (!state.value || scoped) throw error;
      this.logger.warn(`库存数据刷新失败，继续使用最近一次成功看板：${safeErrorMessage(error)}`);
      state.value.syncState = 'stale';
      return state.value;
    });
    state.request = request;
    try {
      return await request;
    } finally {
      if (state.request === request) state.request = undefined;
    }
  }

  private async buildDashboard(
    forceRefresh: boolean,
    principal: AccessPrincipal | undefined,
    overviewOnly: boolean,
  ): Promise<InventoryManagementDashboard> {
    const { appToken, sourceUrl } = await this.resolveSource();
    const entries = await Promise.all(
      (
        Object.entries(TABLES) as Array<
          [WarehouseTableKey, (typeof TABLES)[WarehouseTableKey]]
        >
      ).filter(([key]) => !overviewOnly || key === 'inventory' || key === 'managers').map(
        async ([key, table]) =>
          [key, await this.readSection(appToken, table, forceRefresh)] as const,
      ),
    );
    const sections = Object.fromEntries(entries) as Partial<Record<WarehouseTableKey, SectionReadResult>> &
      Record<'inventory' | 'managers', SectionReadResult>;
    const sectionStatus = Object.fromEntries(
      (
        Object.entries({ ...sections, catalog: sections.inventory }) as Array<
          [InventorySourceKey, SectionReadResult]
        >
      ).map(([key, section]) => [key, section.status]),
    ) as InventoryManagementDashboard['sectionStatus'];

    const syncedSources = entries.filter(([, section]) => section.status.configured && !section.status.message)
      .map(([, section]) => section.records);
    const syncStale = entries.some(([, section]) => section.status.configured &&
      (section.status.message || isBitableRecordReadStale(section.records)));
    const dashboard = buildInventoryManagementSnapshot({
      principal,
      generatedAt: new Date().toISOString(),
      sourceUrl,
      inventory: sections.inventory.records,
      catalog: [],
      inbound: sections.inbound?.records ?? [],
      outbound: sections.outbound?.records ?? [],
      borrow: sections.borrow?.records ?? [],
      prices: sections.prices?.records ?? [],
      managers: sections.managers.records,
      sectionStatus,
    }).dashboard;
    return {
      ...dashboard,
      syncedAt: getBitableSyncTime(syncedSources.map(getBitableRecordsFetchedAt)),
      syncState: syncStale ? 'stale' : 'fresh',
    };
  }

  private readonly sourceReads = new Map<string, Promise<BitableRecordItem[]>>();

  private async readSharedRecords(
    options: Parameters<typeof fetchBitableRecords>[1],
  ): Promise<BitableRecordItem[]> {
    const generation = getBitableRecordCacheGeneration(options.appToken, options.tableId);
    // Raw records only: each caller still applies its own current permission and query filters.
    // Keep forced/normal/strict reads distinct and never join a read predating an invalidation.
    const key = JSON.stringify([options.appToken, options.tableId, options.forceRefresh === true,
      options.strict === true, options.cacheTtlMs, generation]);
    let request = this.sourceReads.get(key);
    if (!request) {
      request = fetchBitableRecords(this.httpService, options);
      this.sourceReads.set(key, request);
      const current = request;
      void request.finally(() => {
        if (this.sourceReads.get(key) === current) this.sourceReads.delete(key);
      }).catch(() => undefined);
    }
    const records = await request;
    if (generation !== getBitableRecordCacheGeneration(options.appToken, options.tableId)) {
      throw new Error(BITABLE_READ_CONFLICT);
    }
    return records;
  }

  getItems(query: InventoryItemsQuery, forceRefresh = false, principal?: AccessPrincipal) {
    return this.readItems(query, forceRefresh, principal, 'page');
  }

  async exportItems(query: InventoryItemsQuery, principal: AccessPrincipal) {
    const { items } = await this.readItems(query, false, inventoryExportPrincipal(principal), 'all');
    return { items, updatedAt: new Date().toISOString() };
  }

  private async readItems(
    query: InventoryItemsQuery,
    forceRefresh: boolean,
    principal: AccessPrincipal | undefined,
    range: 'page' | 'all',
  ): Promise<InventoryItemsResponse> {
    const { appToken } = await this.resolveSource().catch(mapLedgerSourceError);
    const inventoryTable = TABLES.inventory;
    const inventoryTableId = readEnv(inventoryTable.env);
    if (!inventoryTableId) {
      throw new Error('库存台账未配置');
    }
    const photoGeneration = getBitableRecordCacheGeneration(appToken, inventoryTableId);
    const photosRead = range === 'page' ? this.readInventoryPhotoMetadata(appToken, inventoryTableId, forceRefresh) : undefined;
    const [records] = await this.readDisplaySources([
      {
        appToken,
        tableId: inventoryTableId,
        tableName: inventoryTable.name,
        cacheTtlMs: CACHE_TTL_MS,
        forceRefresh,
      },
    ]).catch(mapLedgerSourceError);
    const page: InventoryItemsResponse = {
      ...queryInventoryItems(projectInventoryItems(records, undefined, principal), query, range),
      syncedAt: getBitableSyncTime([getBitableRecordsFetchedAt(records)]),
      syncState: isBitableRecordReadStale(records) ? 'stale' : 'fresh',
    };
    const photos = await photosRead;
    if (!photos || photoGeneration !== getBitableRecordCacheGeneration(appToken, inventoryTableId)) return page;
    return {
      ...page,
      items: page.items.map((item) => {
        const images = photos.get(item.recordId);
        return images ? { ...item, images } : item.images ? { ...item, images: undefined } : item;
      }),
    };
  }

  private async readInventoryPhotoMetadata(appToken: string, tableId: string, forceRefresh: boolean) {
    if (!this.inventoryGateway) return undefined;
    const generation = getBitableRecordCacheGeneration(appToken, tableId);
    const key = JSON.stringify([appToken, tableId, generation]);
    const cached = this.inventoryPhotoMetadata?.key === key ? this.inventoryPhotoMetadata : undefined;
    const now = Date.now();
    if (!forceRefresh && cached && cached.expiresAt > now) return cached.photos;
    if (!forceRefresh && this.inventoryPhotoRetryAfter?.key === key && this.inventoryPhotoRetryAfter.at > now) {
      return cached?.photos;
    }
    if (this.inventoryPhotoRead?.key !== key) {
      const gateway = this.inventoryGateway;
      const pending = gateway.searchRecords({
        appToken,
        tableId,
        tableName: '库存台账物品图片',
        fieldNames: [INVENTORY_PHOTO_FIELD],
        filter: { conjunction: 'and', conditions: [{ field_name: INVENTORY_PHOTO_FIELD, operator: 'isNotEmpty', value: [] }] },
      }).then((rows) => {
        if (this.inventoryPhotoRead?.pending !== pending ||
            getBitableRecordCacheGeneration(appToken, tableId) !== generation) return;
        const photos = new Map(rows.flatMap((row) => {
          const id = getRecordId(row);
          const images = describeInventoryLedgerImages(id, row.fields?.[INVENTORY_PHOTO_FIELD]);
          return images.length ? [[id, images] as const] : [];
        }));
        this.inventoryPhotoMetadata = { key, photos, expiresAt: Date.now() + PHOTO_METADATA_TTL_MS };
      }).catch((error) => {
        if (this.inventoryPhotoRead?.pending === pending) {
          this.inventoryPhotoRetryAfter = { key, at: Date.now() + 15_000 };
        }
        this.logger.warn(`库存台账图片更新失败：${safeErrorMessage(error)}`);
      }).finally(() => {
        if (this.inventoryPhotoRead?.pending === pending) this.inventoryPhotoRead = undefined;
      });
      this.inventoryPhotoRead = { key, pending };
    }
    const { pending } = this.inventoryPhotoRead;
    if (!cached) {
      // Give the first sparse query a short head start without making a slow
      // Feishu response block the list.
      let timeout: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([pending, new Promise<void>((resolve) => {
          timeout = setTimeout(resolve, PHOTO_METADATA_FIRST_READ_WAIT_MS);
        })]);
      } finally {
        clearTimeout(timeout);
      }
    }
    const latest = this.inventoryPhotoMetadata;
    return latest?.key === key ? latest.photos : undefined;
  }

  async readItemImage(principal: AccessPrincipal, recordId: string, imageIndex: string, thumbnail = false) {
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(recordId) || !/^\d{1,6}-[a-f0-9]{16}$/.test(imageIndex)) {
      throw new NotFoundException('物品图片不存在');
    }
    if (!this.photoService || !this.inventoryGateway) throw new ServiceUnavailableException('物品图片服务尚未就绪');
    const { appToken } = await this.resolveSource();
    const tableId = readEnv(TABLES.inventory.env);
    if (!tableId) throw new ServiceUnavailableException('库存台账未配置');
    const record = await this.inventoryGateway.tryGetRecord(appToken, tableId, recordId, TABLES.inventory.name);
    const item = record && scopedInventoryItem(record, undefined, principal);
    if (!record || !item || !canPerformInventoryAction(principal, {
      module: 'inventory', action: 'read', building: item.building, specialty: item.specialty,
    })) throw new NotFoundException('物品图片不存在');
    const fileToken = findInventoryLedgerImage(record.fields?.[INVENTORY_PHOTO_FIELD], imageIndex);
    const key = JSON.stringify([appToken, tableId]);
    if (this.attachmentField?.key !== key || this.attachmentField.expiresAt < Date.now()) {
      const pending = this.inventoryGateway.getAttachmentFieldId(appToken, tableId, INVENTORY_PHOTO_FIELD, TABLES.inventory.name);
      const field = { key, expiresAt: Date.now() + 10 * 60_000, pending };
      this.attachmentField = field;
      void pending.catch(() => {
        if (this.attachmentField === field) this.attachmentField = undefined;
      });
    }
    const fieldId = await this.attachmentField.pending;
    const context = { tableId, recordId, fieldId };
    return thumbnail
      ? this.photoService.downloadThumbnail(fileToken, context)
      : this.photoService.download(fileToken, context);
  }

  getMovements(query: InventoryMovementsQuery, forceRefresh: InventoryMovementRefresh = false, principal?: AccessPrincipal) {
    return this.readMovements(query, forceRefresh, principal, 'page');
  }

  async exportMovements(query: InventoryMovementsQuery, principal: AccessPrincipal) {
    const { items } = await this.readMovements(query, false, inventoryExportPrincipal(principal), 'all');
    return { items, updatedAt: new Date().toISOString() };
  }

  private async readMovements(
    query: InventoryMovementsQuery,
    forceRefresh: InventoryMovementRefresh,
    principal: AccessPrincipal | undefined,
    range: 'page' | 'all',
  ): Promise<InventoryMovementsResponse> {
    const { appToken } = await this.resolveSource();
    const selectedTable = TABLES[query.type];
    const inventoryTableId = readEnv(TABLES.inventory.env);
    const movementTableId = readEnv(selectedTable.env);
    if (!inventoryTableId) throw new Error('库存台账未配置');
    if (!movementTableId) throw new Error(`${selectedTable.name}未配置`);

    const [inventory, movementRecords] = await this.readDisplaySources([
      {
        appToken,
        tableId: inventoryTableId,
        tableName: TABLES.inventory.name,
        cacheTtlMs: CACHE_TTL_MS,
        forceRefresh: forceRefresh === true,
      },
      {
        appToken,
        tableId: movementTableId,
        tableName: selectedTable.name,
        cacheTtlMs: CACHE_TTL_MS,
        forceRefresh: forceRefresh !== false,
      },
    ], true);

    const rows = projectInventoryMovementRows(movementRecords, query.type, inventory, [], principal);
    // Projection already orders the full snapshot. Permission and search filters preserve it.
    return queryInventoryMovements({ [query.type]: rows }, query, range, 'newest-first');
  }

  private async readDisplaySources(
    options: Parameters<typeof fetchBitableRecords>[1][],
    retryOnConflict = !options.some(option => option.forceRefresh),
  ): Promise<BitableRecordItem[][]> {
    const verified: Array<{ generation: number; records: BitableRecordItem[] } | undefined> = [];
    for (let attempt = 0; ; attempt++) {
      const generations = options.map(({ appToken, tableId }) => getBitableRecordCacheGeneration(appToken, tableId));
      try {
        const records = await Promise.all(options.map(async (source, index) => {
          const generation = generations[index];
          const previous = verified[index];
          if (previous?.generation === generation) return previous.records;
          const rows = await this.readSharedRecords(source);
          if (getBitableRecordCacheGeneration(source.appToken, source.tableId) === generation) {
            verified[index] = { generation, records: rows };
          }
          return rows;
        }));
        if (options.some(({ appToken, tableId }, index) =>
          getBitableRecordCacheGeneration(appToken, tableId) !== generations[index])) {
          throw new Error(BITABLE_READ_CONFLICT);
        }
        return records;
      } catch (error) {
        if (!retryOnConflict || !(error instanceof Error) || error.message !== BITABLE_READ_CONFLICT) throw error;
        const delay = DISPLAY_READ_RETRY_DELAYS_MS[attempt];
        if (delay === undefined) {
          throw new ServiceUnavailableException('库存数据更新较频繁，请稍后重新加载。');
        }
        await wait(delay);
      }
    }
  }

  private async resolveSource(): Promise<{
    appToken: string;
    sourceUrl: string;
  }> {
    const sourceUrl = readEnv('FEISHU_WAREHOUSE_SOURCE_URL');
    const parsedSource = parseFeishuBitableLink(sourceUrl);
    const appToken = await resolveBitableAppToken(this.httpService, {
      appToken: readEnv('FEISHU_WAREHOUSE_APP_TOKEN') || parsedSource.appToken,
      wikiToken: parsedSource.wikiToken,
      tableName: '南通运维全景驾驶舱-库房管理',
    });
    return { appToken, sourceUrl };
  }

  private async readSection(
    appToken: string,
    table: (typeof TABLES)[WarehouseTableKey],
    forceRefresh: boolean,
  ): Promise<SectionReadResult> {
    const tableId = readEnv(table.env);
    if (!tableId) {
      return {
        records: [],
        status: {
          configured: false,
          count: 0,
          message: `${table.name}待配置`,
        },
      };
    }

    try {
      const records = await this.readSharedRecords({
        appToken,
        tableId,
        tableName: table.name,
        cacheTtlMs: CACHE_TTL_MS,
        forceRefresh,
        strict: forceRefresh,
      });
      return {
        records,
        status: { configured: true, count: records.length },
      };
    } catch (error) {
      this.logger.warn(`${table.name}读取失败：${safeErrorMessage(error)}`);
      return {
        records: [],
        status: {
          configured: true,
          count: 0,
          message: `${table.name}读取失败`,
        },
      };
    }
  }
}

function hasConfiguredSectionFailure(
  dashboard: InventoryManagementDashboard,
): boolean {
  return Object.values(dashboard.sectionStatus).some(
    (status) => status.configured && Boolean(status.message),
  );
}

function mapLedgerSourceError(error: unknown): never {
  if (error instanceof ForbiddenException) {
    throw new BadGatewayException({
      statusCode: 502,
      code: 'INVENTORY_LEDGER_SOURCE_DENIED',
      message: '库存台账数据源访问异常，请联系管理员核对。',
    });
  }
  throw error;
}

function safeErrorMessage(error: unknown): string {
  if (!(error instanceof Error)) return '未知错误';
  return error.message.replace(
    /(app_secret|tenant_access_token|token)=[^\s&]+/gi,
    '$1=***',
  );
}
