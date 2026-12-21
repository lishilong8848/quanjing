import { HttpService } from '@nestjs/axios';
import {
  Injectable,
  Logger,
  ServiceUnavailableException,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
import type {
  PurchaseInventoryResponse,
  PurchaseInventorySectionKey,
  PurchaseInventorySectionStatus,
} from '../../../shared/purchase-inventory.interface';
import {
  parseFeishuBitableLink,
  readEnv,
} from '../../common/config/external-services.config';
import {
  createBitableBackgroundRefresh,
  fetchBitableRecords,
  fetchBitableRecordsByIds,
  getBitableRecordCacheGeneration,
  getBitableRecordsFetchedAt,
  getBitableSyncTime,
  inheritBitableReadMetadata,
  getRecordId,
  resolveBitableAppToken,
  type BitableRecordItem,
} from '../../common/feishu/bitable-direct-read';
import {
  buildPurchaseInventoryStableView,
  buildPurchaseInventoryView,
  buildPurchaseExecutionDeleteRows,
  isCompletedPurchaseWorkflowStatus,
  purchaseDashboardWorkflowStatus,
} from './purchase-inventory.mapper';

const CACHE_TTL_MS = 4 * 60 * 60 * 1000;
const RETRY_CACHE_TTL_MS = 45 * 1000;
const ACTIVE_SOURCE_CACHE_TTL_MS = 10 * 1000;
const ACTIVE_DISPLAY_WAIT_MS = 800;
const BITABLE_READ_CONFLICT = '数据在读取期间已变更，请重新读取';
const COMPLETED_WORKFLOW_STATUS = '采购完成（已入库）';
const ACTIVE_EXECUTION_FILTER = {
  conjunction: 'and' as const,
  conditions: [
    {
      field_name: '采购流程',
      operator: 'isNot',
      value: [COMPLETED_WORKFLOW_STATUS],
    },
  ],
};

type PurchaseInventorySourceSectionKey = Exclude<
  PurchaseInventorySectionKey,
  'submissions'
>;

const TABLES: Record<
  PurchaseInventorySourceSectionKey,
  { name: string; env: string }
> = {
  executions: {
    name: '采购进行',
    env: 'FEISHU_PURCHASE_EXECUTION_TABLE_ID',
  },
  catalog: {
    name: '物品类别',
    env: 'FEISHU_ITEM_CATEGORY_TABLE_ID',
  },
  inventory: {
    name: '库存台账',
    env: 'FEISHU_INVENTORY_LEDGER_TABLE_ID',
  },
  inbound: {
    name: '物品入库表',
    env: 'FEISHU_INBOUND_TABLE_ID',
  },
  outbound: {
    name: '物品出库表',
    env: 'FEISHU_OUTBOUND_TABLE_ID',
  },
};

interface SectionReadResult {
  records: BitableRecordItem[];
  status: PurchaseInventorySectionStatus;
  executionRead?: { appToken: string; tableId: string; generation: number };
}

interface PurchaseInventorySourceSnapshot {
  appToken: string;
  sourceSections: Record<PurchaseInventorySourceSectionKey, SectionReadResult>;
  employees: BitableRecordItem[];
  stableView: ReturnType<typeof buildPurchaseInventoryStableView>;
  employeeError?: string;
  globalRefreshError?: string;
}

interface EmployeeReadResult {
  records: BitableRecordItem[];
  message?: string;
}

interface PurchaseInventoryBuildResult {
  dashboard: PurchaseInventoryResponse;
  sourceSnapshot: PurchaseInventorySourceSnapshot;
}

class PurchaseDashboardReader {
  private readonly logger = new Logger('PurchaseInventoryService');
  private dashboardCache?: {
    expiresAt: number;
    value: PurchaseInventoryResponse;
  };
  private dashboardRequest?: Promise<PurchaseInventoryBuildResult>;
  private dashboardRequestForceRefresh = false;
  private activeDashboardRequest?: Promise<PurchaseInventoryResponse>;
  private activeDashboardRead?: NonNullable<SectionReadResult['executionRead']> & {
    expiresAt: number;
  };
  private sourceSnapshot?: PurchaseInventorySourceSnapshot;
  private dashboardGeneration = 0;
  constructor(private readonly httpService: HttpService, private readonly ordersOnly = false) {}

  invalidateCache(): void {
    this.dashboardGeneration += 1;
    this.dashboardCache = undefined;
    this.dashboardRequest = undefined;
    this.dashboardRequestForceRefresh = false;
    this.activeDashboardRequest = undefined;
    this.activeDashboardRead = undefined;
    this.sourceSnapshot = undefined;
  }

  getDisplayDashboard(refresh: boolean | 'active'): Promise<PurchaseInventoryResponse> {
    const cached = this.dashboardCache;
    if (refresh === true || !cached) {
      return this.getDashboard(refresh);
    }
    const now = Date.now();
    const source = this.sourceSnapshot;
    const tableId = readEnv(TABLES.executions.env);
    const generation = source && tableId
      ? getBitableRecordCacheGeneration(source.appToken, tableId)
      : undefined;
    const activeRead = this.activeDashboardRead;
    const executionRead = source?.sourceSections.executions.executionRead;
    const executionChanged = !!executionRead && (
      executionRead.tableId !== tableId || executionRead.appToken !== source?.appToken ||
      executionRead.generation !== generation
    );
    if (cached.expiresAt > now) {
      if (refresh === false && !executionChanged) return Promise.resolve(cached.value);
      if (activeRead && !this.dashboardRequest && activeRead.expiresAt > now &&
          activeRead.tableId === tableId && activeRead.appToken === source?.appToken &&
          activeRead.generation === generation) {
        return Promise.resolve(cached.value);
      }
      return this.readActiveForDisplay(cached.value);
    }
    if (!source || (tableId && (
      executionRead?.tableId !== tableId || executionRead.appToken !== source.appToken ||
      executionRead.generation !== generation
    ))) {
      return this.getDashboard(refresh);
    }
    // Only the read endpoint can display an expired result. Permission checks
    // for edits and deletions still wait for the explicit strict refresh.
    void this.getDashboard(false).catch(() => undefined);
    return Promise.resolve(markDashboardSyncing(cached.value));
  }

  private async readActiveForDisplay(fallback: PurchaseInventoryResponse): Promise<PurchaseInventoryResponse> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        this.refreshActiveDashboard(),
        new Promise<PurchaseInventoryResponse>((resolve) => {
          timer = setTimeout(() => resolve(markDashboardSyncing(fallback)), ACTIVE_DISPLAY_WAIT_MS);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  async todoRows() {
    const dashboard = await this.getDisplayDashboard(false);
    const section = this.sourceSnapshot?.sourceSections.executions;
    const source = section?.executionRead;
    if (!source || !section?.status.configured || section.status.message ||
        dashboard.refreshState === 'stale' || dashboard.refreshPending ||
        source.generation !== getBitableRecordCacheGeneration(source.appToken, source.tableId)) {
      throw new ServiceUnavailableException('采购执行记录待核实');
    }
    return section.records;
  }

  async getDashboard(
    refresh: boolean | 'active' = false,
  ): Promise<PurchaseInventoryResponse> {
    if (refresh === 'active') return this.refreshActiveDashboard();

    const now = Date.now();
    const explicitForceRefresh = refresh === true;
    const retryingIncompleteSnapshot = Boolean(
      !explicitForceRefresh &&
      this.dashboardCache &&
      this.dashboardCache.expiresAt <= now &&
      this.dashboardCache.value.refreshState !== 'fresh',
    );
    const forceRefresh = explicitForceRefresh || retryingIncompleteSnapshot;
    if (
      !forceRefresh &&
      this.dashboardCache &&
      this.dashboardCache.expiresAt > now
    ) {
      return this.dashboardCache.value;
    }
    if (this.dashboardRequest) {
      const activeRequest = this.dashboardRequest;
      if (!forceRefresh || this.dashboardRequestForceRefresh) {
        return (await activeRequest).dashboard;
      }
      try {
        await activeRequest;
      } catch {
        // A forced refresh must still get a fresh attempt after an older read fails.
      }
      return this.getDashboard(true);
    }

    if (this.activeDashboardRequest) {
      try {
        await this.activeDashboardRequest;
      } catch {
        // A full refresh starts only after the older active refresh settles.
      }
      return this.getDashboard(refresh);
    }

    const requestGeneration = this.dashboardGeneration;
    const request = this.buildDashboard(forceRefresh, this.sourceSnapshot);
    this.dashboardRequest = request;
    this.dashboardRequestForceRefresh = forceRefresh;
    try {
      const { dashboard, sourceSnapshot } = await request;
      const incomplete = dashboard.refreshState !== 'fresh';
      if (incomplete) {
        this.logger.warn(
          '采购数据刷新不完整，保留失败分区的最近数据并等待下次刷新',
        );
      }
      if (requestGeneration === this.dashboardGeneration) {
        this.activeDashboardRead = undefined;
        this.sourceSnapshot = sourceSnapshot;
        this.dashboardCache = {
          expiresAt:
            Date.now() + (incomplete ? RETRY_CACHE_TTL_MS : CACHE_TTL_MS),
          value: dashboard,
        };
      }
      return dashboard;
    } catch (error) {
      if (requestGeneration !== this.dashboardGeneration) {
        if (this.dashboardCache) return this.dashboardCache.value;
        throw error;
      }
      if (this.dashboardCache) {
        const message = `采购数据刷新失败：${safeErrorMessage(error)}`;
        this.logger.warn(`${message}，继续使用最近一次成功看板`);
        if (this.sourceSnapshot) {
          this.sourceSnapshot = {
            ...this.sourceSnapshot,
            globalRefreshError: message,
          };
        }
        const staleDashboard = markDashboardStale(
          this.dashboardCache.value,
          message,
        );
        this.activeDashboardRead = undefined;
        this.dashboardCache = {
          expiresAt: Date.now() + RETRY_CACHE_TTL_MS,
          value: staleDashboard,
        };
        return staleDashboard;
      }
      throw error;
    } finally {
      if (this.dashboardRequest === request) {
        this.dashboardRequest = undefined;
        this.dashboardRequestForceRefresh = false;
      }
    }
  }

  private async refreshActiveDashboard(): Promise<PurchaseInventoryResponse> {
    if (this.dashboardRequest) {
      try {
        await this.dashboardRequest;
      } catch {
        // The active refresh will use the last successful snapshot if available.
      }
      return this.refreshActiveDashboard();
    }
    if (this.activeDashboardRequest) return this.activeDashboardRequest;
    if (
      !this.dashboardCache ||
      !this.sourceSnapshot ||
      this.dashboardCache.expiresAt <= Date.now()
    ) {
      return this.getDashboard(false);
    }

    const fallbackCache = this.dashboardCache;
    const requestGeneration = this.dashboardGeneration;
    const previousSnapshot = this.sourceSnapshot;
    const tableId = readEnv(TABLES.executions.env);
    const executionGeneration = tableId
      ? getBitableRecordCacheGeneration(previousSnapshot.appToken, tableId)
      : undefined;
    const activeRequest = (async () => {
      try {
        const { dashboard, sourceSnapshot } =
          await this.buildActiveDashboard(previousSnapshot);
        if (requestGeneration !== this.dashboardGeneration) {
          return this.dashboardCache?.value ??
            markDashboardSyncing(fallbackCache.value);
        }
        this.sourceSnapshot = sourceSnapshot;
        // A read retried after a write can be returned, but cannot be reused
        // across requests unless its generation stayed stable for the attempt.
        this.activeDashboardRead = undefined;
        if (executionGeneration !== undefined &&
            executionGeneration === getBitableRecordCacheGeneration(previousSnapshot.appToken, tableId)) {
          this.activeDashboardRead = {
            appToken: previousSnapshot.appToken,
            tableId,
            generation: executionGeneration,
            expiresAt: Date.now() + ACTIVE_SOURCE_CACHE_TTL_MS,
          };
        }
        this.dashboardCache = {
          expiresAt: fallbackCache.expiresAt,
          value: dashboard,
        };
        return dashboard;
      } catch (error) {
        if (requestGeneration !== this.dashboardGeneration) {
          if (this.dashboardCache) return this.dashboardCache.value;
          throw error;
        }
        this.activeDashboardRead = undefined;
        if (isBitableReadConflict(error)) return markDashboardSyncing(fallbackCache.value);
        const message = `采购进行中数据刷新失败：${safeErrorMessage(error)}`;
        this.logger.warn(`${message}，继续使用最近一次成功看板`);
        const staleDashboard = markDashboardStale(
          fallbackCache.value,
          message,
        );
        this.dashboardCache = {
          expiresAt: fallbackCache.expiresAt,
          value: staleDashboard,
        };
        return staleDashboard;
      }
    })();
    this.activeDashboardRequest = activeRequest;
    try {
      return await activeRequest;
    } finally {
      if (this.activeDashboardRequest === activeRequest) {
        this.activeDashboardRequest = undefined;
      }
    }
  }

  private async readDashboardRecords(
    options: Parameters<typeof fetchBitableRecords>[1],
  ): Promise<BitableRecordItem[]> {
    try {
      return await fetchBitableRecords(this.httpService, options);
    } catch (error) {
      if (!isBitableReadConflict(error)) throw error;
      return fetchBitableRecords(this.httpService, options);
    }
  }

  private async buildDashboard(
    forceRefresh: boolean,
    fallbackSnapshot?: PurchaseInventorySourceSnapshot,
  ): Promise<PurchaseInventoryBuildResult> {
    const sourceUrl = readEnv('FEISHU_PURCHASE_INVENTORY_SOURCE_URL');
    const parsedSource = parseFeishuBitableLink(sourceUrl);
    const appToken = await resolveBitableAppToken(this.httpService, {
      appToken:
        readEnv('FEISHU_PURCHASE_INVENTORY_APP_TOKEN') || parsedSource.appToken,
      wikiToken:
        readEnv('FEISHU_PURCHASE_INVENTORY_WIKI_TOKEN') ||
        parsedSource.wikiToken,
      tableName: '采购与库存管理',
    });

    const [entries, employeeRead] = await Promise.all([
      Promise.all(
        (
          Object.entries(TABLES) as Array<
            [PurchaseInventorySourceSectionKey, { name: string; env: string }]
          >
        ).map(async ([key, table]) => {
          const tableId = readEnv(table.env);
          if (this.ordersOnly && (key === 'inventory' || key === 'inbound' || key === 'outbound')) {
            return [key, { records: [], status: { configured: Boolean(tableId), count: 0, omitted: true } }] as const;
          }
          if (!tableId) {
            return [
              key,
              {
                records: [],
                status: {
                  configured: false,
                  count: 0,
                  message: `${table.name}待配置`,
                },
              },
            ] as const;
          }

          const executionRead = key === 'executions'
            ? { appToken, tableId, generation: getBitableRecordCacheGeneration(appToken, tableId) }
            : undefined;
          try {
            const records = await this.readDashboardRecords({
              appToken,
              tableId,
              tableName: table.name,
              cacheTtlMs: CACHE_TTL_MS,
              forceRefresh,
              allowStale: false,
              strict: true,
            });
            return [
              key,
              {
                records,
                status: { configured: true, count: records.length },
                executionRead,
              },
            ] as const;
          } catch (error) {
            this.logger.warn(
              `${table.name}读取失败：${safeErrorMessage(error)}`,
            );
            return [
              key,
              {
                records: fallbackSnapshot?.sourceSections[key]?.records ?? [],
                executionRead: fallbackSnapshot?.sourceSections[key]?.executionRead,
                status: {
                  configured: true,
                  count:
                    fallbackSnapshot?.sourceSections[key]?.records.length ?? 0,
                  message: `${table.name}读取失败`,
                },
              },
            ] as const;
          }
        }),
      ),
      this.readActiveEmployees(forceRefresh, fallbackSnapshot?.employees),
    ]);

    const sourceSections = Object.fromEntries(entries) as Record<
      PurchaseInventorySourceSectionKey,
      SectionReadResult
    >;
    const sourceSnapshot: PurchaseInventorySourceSnapshot = {
      appToken,
      sourceSections,
      employees: employeeRead.records,
      stableView: buildPurchaseInventoryStableView({
        catalog: sourceSections.catalog.records,
        employees: employeeRead.records,
        inventory: sourceSections.inventory.records,
        inbound: sourceSections.inbound.records,
        outbound: sourceSections.outbound.records,
      }),
      ...(employeeRead.message ? { employeeError: employeeRead.message } : {}),
    };

    return {
      dashboard: this.buildDashboardFromSnapshot(sourceSnapshot),
      sourceSnapshot,
    };
  }

  private async buildActiveDashboard(
    sourceSnapshot: PurchaseInventorySourceSnapshot,
  ): Promise<PurchaseInventoryBuildResult> {
    const tableId = readEnv(TABLES.executions.env);
    if (!tableId) {
      return {
        dashboard: this.buildDashboardFromSnapshot(sourceSnapshot),
        sourceSnapshot,
      };
    }

    const options = {
      appToken: sourceSnapshot.appToken,
      tableId,
      tableName: TABLES.executions.name,
      allowStale: false,
      strict: true,
    };
    const previous = sourceSnapshot.sourceSections.executions;
    const generation = getBitableRecordCacheGeneration(options.appToken, tableId);
    const readCompleteExecution = () => this.readDashboardRecords({
      ...options,
      cacheTtlMs: CACHE_TTL_MS,
      forceRefresh: true,
    });
    let executionRecords: BitableRecordItem[];
    let executionRead = previous.executionRead;
    if (!executionRead || executionRead.tableId !== tableId ||
        executionRead.appToken !== options.appToken || executionRead.generation !== generation || previous.status.message) {
      executionRecords = await readCompleteExecution();
      executionRead = { appToken: options.appToken, tableId, generation };
    } else {
      const activeRecords = await this.readDashboardRecords({
        ...options,
        cacheTtlMs: ACTIVE_SOURCE_CACHE_TTL_MS,
        filter: ACTIVE_EXECUTION_FILTER,
      });
      const activeIds = new Set(activeRecords.map(getRecordId));
      // A row that just completed is excluded by the active query. Verify
      // whether it completed or was removed before publishing new totals.
      const missing = previous.records
        .filter(record => !isCompletedExecutionRecord(record) && !activeIds.has(getRecordId(record)))
        .map(getRecordId);
      const changedRows = missing.length
        ? await fetchBitableRecordsByIds(this.httpService, options, missing)
        : [];
      executionRecords = inheritBitableReadMetadata(
        mergeBitableRecords([...activeRecords, ...changedRows], previous.records.filter(isCompletedExecutionRecord)),
        [previous.records, activeRecords],
      );
    }
    if (generation !== getBitableRecordCacheGeneration(options.appToken, tableId)) {
      throw new Error(BITABLE_READ_CONFLICT);
    }
    const nextSnapshot: PurchaseInventorySourceSnapshot = {
      ...sourceSnapshot,
      sourceSections: {
        ...sourceSnapshot.sourceSections,
        executions: {
          executionRead,
          records: executionRecords,
          status: { configured: true, count: executionRecords.length },
        },
      },
    };

    return {
      dashboard: this.buildDashboardFromSnapshot(nextSnapshot),
      sourceSnapshot: nextSnapshot,
    };
  }

  private buildDashboardFromSnapshot(
    sourceSnapshot: PurchaseInventorySourceSnapshot,
  ): PurchaseInventoryResponse {
    const { sourceSections, employees, stableView } = sourceSnapshot;
    const sections: Record<PurchaseInventorySectionKey, SectionReadResult> = {
      submissions: sourceSections.executions,
      ...sourceSections,
    };
    const sectionStatus = Object.fromEntries(
      (
        Object.entries(sections) as Array<
          [PurchaseInventorySectionKey, SectionReadResult]
        >
      ).map(([key, section]) => [key, section.status]),
    ) as PurchaseInventoryResponse['sectionStatus'];

    const syncedSources = Object.values(sourceSections)
      .filter(({ status, records }) => status.configured && !status.omitted &&
        (!status.message || getBitableRecordsFetchedAt(records) !== undefined))
      .map(({ records }) => records);
    if (readEnv('FEISHU_ACTIVE_EMPLOYEE_TABLE_ID') &&
        (!sourceSnapshot.employeeError || getBitableRecordsFetchedAt(employees) !== undefined)) {
      syncedSources.push(employees);
    }
    const dashboard = buildPurchaseInventoryView({
      generatedAt: new Date().toISOString(),
      submissions: [],
      executions: sections.executions.records,
      employees,
      catalog: sections.catalog.records,
      inventory: sections.inventory.records,
      inbound: sections.inbound.records,
      outbound: sections.outbound.records,
      sectionStatus,
    }, stableView);
    dashboard.syncedAt = getBitableSyncTime(syncedSources.map(getBitableRecordsFetchedAt));
    const refreshErrors = [
      ...new Set(
        [
          ...Object.values(sectionStatus).map((status) => status.message),
          sourceSnapshot.employeeError,
        ]
          .map((message) => message?.trim())
          .filter((message): message is string => Boolean(message)),
      ),
    ];
    if (sourceSnapshot.globalRefreshError) {
      return {
        ...dashboard,
        refreshState: 'stale',
        refreshError: sourceSnapshot.globalRefreshError,
      };
    }
    return {
      ...dashboard,
      refreshState: refreshErrors.length ? 'partial' : 'fresh',
      ...(refreshErrors.length
        ? { refreshError: `部分采购数据刷新失败：${refreshErrors.join('；')}` }
        : {}),
    };
  }

  private async readActiveEmployees(
    forceRefresh: boolean,
    fallback: BitableRecordItem[] = [],
  ): Promise<EmployeeReadResult> {
    const tableId = readEnv('FEISHU_ACTIVE_EMPLOYEE_TABLE_ID');
    if (!tableId) return { records: [] };

    try {
      const source = parseFeishuBitableLink(
        readEnv('FEISHU_ACTIVE_EMPLOYEE_SOURCE_URL'),
      );
      const appToken = await resolveBitableAppToken(this.httpService, {
        appToken:
          readEnv('FEISHU_ACTIVE_EMPLOYEE_APP_TOKEN') || source.appToken,
        wikiToken:
          readEnv('FEISHU_ACTIVE_EMPLOYEE_WIKI_TOKEN') || source.wikiToken,
        tableName: '在职人员',
      });
      const records = await this.readDashboardRecords({
        appToken,
        tableId,
        viewId: readEnv('FEISHU_ACTIVE_EMPLOYEE_VIEW_ID'),
        tableName: '在职人员',
        cacheTtlMs: CACHE_TTL_MS,
        forceRefresh,
        allowStale: false,
        strict: true,
      });
      return { records };
    } catch (error) {
      const message = `在职人员读取失败：${safeErrorMessage(error)}`;
      this.logger.warn(message);
      return { records: fallback, message };
    }
  }
}

@Injectable()
export class PurchaseInventoryService extends PurchaseDashboardReader implements OnModuleInit, OnModuleDestroy {
  private readonly orders: PurchaseDashboardReader;
  private readonly backgroundRefresh = createBitableBackgroundRefresh({
    name: PurchaseInventoryService.name,
    warm: async () => { await this.orders.getDashboard(false); },
    refresh: async () => { await this.orders.getDashboard(true); },
  });

  constructor(private readonly purchaseHttpService: HttpService) {
    super(purchaseHttpService);
    this.orders = new PurchaseDashboardReader(purchaseHttpService, true);
  }

  onModuleInit(): void { this.backgroundRefresh.start(); }
  onModuleDestroy(): void { this.backgroundRefresh.stop(); }

  override invalidateCache(): void {
    super.invalidateCache();
    this.orders.invalidateCache();
  }

  getOrdersDisplayDashboard(refresh: boolean | 'active'): Promise<PurchaseInventoryResponse> {
    return this.orders.getDisplayDashboard(refresh);
  }

  async personalTaskRows() {
    return this.orders.todoRows();
  }

  async getFreshExecutionDeleteRows(executionIds: readonly string[]) {
    const source = parseFeishuBitableLink(readEnv('FEISHU_PURCHASE_INVENTORY_SOURCE_URL'));
    const tableId = readEnv('FEISHU_PURCHASE_EXECUTION_TABLE_ID');
    const appToken = await resolveBitableAppToken(this.purchaseHttpService, {
      appToken: readEnv('FEISHU_PURCHASE_INVENTORY_APP_TOKEN') || source.appToken,
      wikiToken: readEnv('FEISHU_PURCHASE_INVENTORY_WIKI_TOKEN') || source.wikiToken,
      tableName: TABLES.executions.name,
    });
    const records = await fetchBitableRecordsByIds(this.purchaseHttpService, {
      appToken, tableId, tableName: TABLES.executions.name,
    }, executionIds);
    return buildPurchaseExecutionDeleteRows(records);
  }

  async getFreshOrderDashboard(): Promise<PurchaseInventoryResponse> {
    const result = await this.orders.getDashboard(true);
    if (result.refreshState !== 'fresh') throw new ServiceUnavailableException('采购权限依据刷新未完成，请稍后重试');
    return result;
  }
}

function isBitableReadConflict(error: unknown): boolean {
  return error instanceof Error && error.message === BITABLE_READ_CONFLICT;
}

function markDashboardStale(
  dashboard: PurchaseInventoryResponse,
  refreshError: string,
): PurchaseInventoryResponse {
  return {
    ...dashboard,
    refreshState: 'stale',
    refreshError,
  };
}

function markDashboardSyncing(dashboard: PurchaseInventoryResponse): PurchaseInventoryResponse {
  return {
    ...dashboard,
    refreshState: dashboard.refreshState === 'partial' ? 'partial' : 'stale',
    refreshPending: true,
  };
}

function isCompletedExecutionRecord(record: BitableRecordItem): boolean {
  return isCompletedPurchaseWorkflowStatus(purchaseDashboardWorkflowStatus(record.fields ?? {}));
}

function mergeBitableRecords(
  current: BitableRecordItem[],
  retained: BitableRecordItem[],
): BitableRecordItem[] {
  const seen = new Set<string>();
  return [...current, ...retained].filter((record) => {
    const recordId = getRecordId(record);
    if (!recordId || seen.has(recordId)) return false;
    seen.add(recordId);
    return true;
  });
}

function safeErrorMessage(error: unknown): string {
  if (!(error instanceof Error)) return '未知错误';
  return error.message.replace(
    /(app_secret|tenant_access_token|token)=[^\s&]+/gi,
    '$1=***',
  );
}
