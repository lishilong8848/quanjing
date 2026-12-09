import { axiosForBackend } from '@lark-apaas/client-toolkit/utils/getAxiosForBackend';
import type {
  EquipmentHistoryState,
  EquipmentHistoryDevicesState,
  EquipmentRepairAssetBindingRequest,
  EquipmentRepairAssetBindingResult,
  EquipmentRepairAssetCandidatePage,
  EquipmentRepairCounts,
  EquipmentRepairHistory,
  EquipmentRepairInspectionPage,
  EquipmentRepairInspectionResult,
  EquipmentUnboundRepairPage,
} from '@shared/equipment-history.interface';
import type { EquipmentLifecycleDashboardResponse } from '@shared/equipment-lifecycle.interface';
import type {
  LedgerDashboard,
  LedgerDashboardState,
  LedgerLifecycle,
  LedgerPage,
  LedgerQuery,
} from '@shared/equipment-ledger.interface';

async function get<T>(
  path: string,
  params: Record<string, unknown> | LedgerQuery,
  signal: AbortSignal,
): Promise<T> {
  const result = await axiosForBackend({
    url: `/api/equipment-ledger/${path}`,
    method: 'GET',
    params,
    timeout: 30000,
    signal,
  });
  if (!result.data || typeof result.data !== 'object')
    throw new Error('设备数据返回异常，请重试');
  return result.data as T;
}
export async function getLedgerDashboardState(
  refresh: boolean,
  signal: AbortSignal,
): Promise<LedgerDashboardState> {
  const value = await get<LedgerDashboardState>(
    'dashboard',
    { async: '1', ...(refresh ? { refresh: '1' } : {}) },
    signal,
  );
  if (
    !['loading', 'ready', 'error'].includes(value.status) ||
    typeof value.refreshing !== 'boolean' ||
    (value.status === 'ready' &&
      (!value.dashboard?.snapshotId ||
        !value.dashboard.overview?.metrics ||
        !Array.isArray(value.dashboard.buildings) ||
        ![value.dashboard.overview, ...value.dashboard.buildings].every(
          (summary) =>
            Array.isArray(summary.families) && Array.isArray(summary.systems),
        )))
  )
    throw new Error('设备读取状态返回异常');
  return value;
}
export async function getLedgerDashboard(
  refresh: boolean,
  signal: AbortSignal,
): Promise<LedgerDashboard> {
  const value = await get<LedgerDashboard>(
    'dashboard',
    refresh ? { refresh: '1' } : {},
    signal,
  );
  if (
    !value.snapshotId ||
    !value.overview?.metrics ||
    !Array.isArray(value.buildings) ||
    !Array.isArray(value.overview.categories) ||
    !Array.isArray(value.overview.models) ||
    ![value.overview, ...value.buildings].every(
      (summary) =>
        Array.isArray(summary.families) && Array.isArray(summary.systems),
    )
  )
    throw new Error('设备汇总数据返回异常');
  return value;
}
export async function getLedgerItems(
  query: LedgerQuery,
  signal: AbortSignal,
): Promise<LedgerPage> {
  const value = await get<LedgerPage>('items', query, signal);
  if (
    !value.snapshotId ||
    !Array.isArray(value.items) ||
    !Number.isSafeInteger(value.total) ||
    !Number.isSafeInteger(value.page) ||
    !Number.isSafeInteger(value.totalPages) ||
    value.page < 1 ||
    value.totalPages < 1
  )
    throw new Error('设备清单返回异常');
  return value;
}
export async function getLedgerLifecycle(
  signal: AbortSignal,
): Promise<LedgerLifecycle> {
  const value = await get<LedgerLifecycle>('lifecycle', {}, signal);
  if (
    !Array.isArray(value.assets) ||
    !Array.isArray(value.maintenanceContracts) ||
    !Array.isArray(value.longTermMaintenance) ||
    !Array.isArray(value.keyParts)
  )
    throw new Error('维护信息返回异常');
  return value;
}

export async function getLedgerLifecycleDashboard(
  options: { refresh?: boolean; building?: string } = {},
): Promise<EquipmentLifecycleDashboardResponse> {
  let value: EquipmentLifecycleDashboardResponse;
  try {
    value = await get<EquipmentLifecycleDashboardResponse>(
      'lifecycle-dashboard',
      {
        building: options.building,
        ...(options.refresh ? { refresh: '1' } : {}),
      },
      new AbortController().signal,
    );
  } catch (error: unknown) {
    const failure = error as { code?: string; response?: { status?: number } };
    const status = failure?.response?.status;
    throw new Error(
      status === 401
        ? '登录已失效，请重新登录'
        : status === 403
          ? '无生命周期查看权限'
          : ['ECONNABORTED', 'ETIMEDOUT'].includes(failure?.code || '')
            ? '生命周期读取超时，请重试'
            : '生命周期读取失败，请重试',
    );
  }
  if (!value.summary || !Array.isArray(value.assets) || !value.relatedRecords)
    throw new Error('生命周期数据返回异常，请重试');
  return value;
}

export async function getEquipmentHistoryState(
  assetId: string,
  refresh: boolean,
  signal: AbortSignal,
): Promise<EquipmentHistoryState> {
  const value = await get<EquipmentHistoryState>(
    'history',
    { assetId, ...(refresh ? { refresh: '1' } : {}) },
    signal,
  );
  if (
    value.assetId !== assetId ||
    !['loading', 'ready', 'error'].includes(value.status) ||
    typeof value.refreshing !== 'boolean' ||
    !Array.isArray(value.items) ||
    value.items.some((item) => !validHistoryRow(item))
  )
    throw new Error('机历信息返回异常，请重试');
  return value;
}

function validHistoryRow(item: EquipmentRepairHistory | null | undefined): item is EquipmentRepairHistory {
  return Boolean(item && typeof item.id === 'string' && item.id && typeof item.status === 'string' && typeof item.fault === 'string' &&
    (item.needsClosure === undefined || typeof item.needsClosure === 'boolean') &&
    (item.inspections === undefined || (Array.isArray(item.inspections) && item.inspections.every((notice) =>
      notice && typeof notice.id === 'string' && typeof notice.title === 'string' &&
      typeof notice.startedAt === 'string' && typeof notice.endedAt === 'string'))));
}

const validCount = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
const validCounts = (counts: EquipmentRepairCounts | null | undefined) => Boolean(counts &&
  validCount(counts.completed) && validCount(counts.pending) &&
  (counts.needsClosure === undefined || validCount(counts.needsClosure)));

export async function getEquipmentHistoryDevices(
  refresh: boolean,
  signal: AbortSignal,
): Promise<EquipmentHistoryDevicesState> {
  const value = await get<EquipmentHistoryDevicesState>(
    'history-devices',
    refresh ? { refresh: '1' } : {},
    signal,
  );
  const totals = value.repairCounts;
  const issues = value.associationIssues;
  if (
    !['loading', 'ready', 'error'].includes(value.status) ||
    !Array.isArray(value.devices) ||
    value.devices.some((item) => !item || (item.needsClosure !== undefined && !validCount(item.needsClosure))) ||
    typeof value.refreshing !== 'boolean' ||
    (totals !== undefined && (!validCounts(totals?.all) || !totals?.byBuilding ||
      typeof totals.byBuilding !== 'object' || Array.isArray(totals.byBuilding) ||
      Object.values(totals.byBuilding).some(counts => !validCounts(counts)))) ||
    (issues !== undefined && (!validCount(issues?.total) || !issues?.byReason ||
      typeof issues.byReason !== 'object' || Array.isArray(issues.byReason) ||
      Object.values(issues.byReason).some(count => !validCount(count))))
  )
    throw new Error('维修设备读取失败，请重试');
  return value;
}

export async function getRepairInspections(
  query: { assetId: string; repairId: string; search: string; page: number },
  signal: AbortSignal,
): Promise<EquipmentRepairInspectionPage> {
  const value = await get<EquipmentRepairInspectionPage>('repair-inspections', query, signal);
  if (
    !Array.isArray(value.items) ||
    !Number.isSafeInteger(value.page) || value.page < 1 ||
    !Number.isSafeInteger(value.totalPages) || value.totalPages < 1 || value.page > value.totalPages ||
    !Number.isSafeInteger(value.total) || value.total < value.items.length ||
    typeof value.repairUrl !== 'string' ||
    value.items.some((item) => (
      !item?.id ||
      [item.id, item.title, item.building, item.startedAt, item.endedAt, item.cause, item.result]
        .some((field) => typeof field !== 'string') ||
      (item.equipment !== undefined && typeof item.equipment !== 'string') ||
      typeof item.linked !== 'boolean' || typeof item.suggested !== 'boolean'
    ))
  ) {
    throw new Error('检修清单返回异常，请重试');
  }
  return value;
}

export async function linkRepairInspection(input: {
  assetId: string;
  repairId: string;
  inspectionId: string;
}): Promise<EquipmentRepairInspectionResult> {
  const response = await axiosForBackend({
    url: '/api/equipment-ledger/repair-inspection',
    method: 'POST',
    data: input,
    timeout: 30000,
  });
  const value = response.data as EquipmentRepairInspectionResult | null;
  if (
    !value ||
    !validHistoryRow(value.repair) ||
    value.repair.id !== input.repairId ||
    !Array.isArray(value.repair.inspectionIds) ||
    !value.repair.inspectionIds.includes(input.inspectionId) ||
    typeof value.repairUrl !== 'string' ||
    typeof value.alreadyLinked !== 'boolean' ||
    !Array.isArray(value.fieldsWritten) ||
    value.fieldsWritten.some((field) => typeof field !== 'string')
  ) {
    throw new Error('关联回执未核对，请使用原检修记录重试');
  }
  return value;
}

export async function getUnboundRepairs(
  query: { assetId?: string; search: string; page: number },
  signal: AbortSignal,
): Promise<EquipmentUnboundRepairPage> {
  const value = await get<EquipmentUnboundRepairPage>('unbound-repairs', query, signal);
  if (
    !validRepairPage(value) ||
    value.items.some((item) => !item?.id ||
      [item.id, item.repairNumber, item.status, item.deviceName, item.deviceCode, item.building, item.fault]
        .some((field) => typeof field !== 'string') ||
      (item.needsClosure !== undefined && typeof item.needsClosure !== 'boolean') ||
      (item.faultAt !== null && typeof item.faultAt !== 'string'))
  ) throw new Error('待关联维修单返回异常，请重试');
  return value;
}

function validRepairPage(value: EquipmentUnboundRepairPage | EquipmentRepairAssetCandidatePage): boolean {
  return Array.isArray(value.items) && Number.isSafeInteger(value.page) && value.page > 0 &&
    Number.isSafeInteger(value.totalPages) && value.totalPages >= value.page &&
    Number.isSafeInteger(value.total) && value.total >= value.items.length;
}

export async function getRepairAssetCandidates(
  query: { repairId: string; search: string; page: number },
  signal: AbortSignal,
): Promise<EquipmentRepairAssetCandidatePage> {
  const value = await get<EquipmentRepairAssetCandidatePage>('repair-asset-candidates', query, signal);
  if (!validRepairPage(value) || value.items.some((item) => !item?.id ||
    [item.id, item.name, item.building, item.code, item.model].some((field) => typeof field !== 'string') ||
    [item.location, item.serial].some((field) => field !== undefined && typeof field !== 'string') ||
    typeof item.suggested !== 'boolean')) {
    throw new Error('可关联设备返回异常，请重试');
  }
  return value;
}

export async function bindRepairAsset(input: EquipmentRepairAssetBindingRequest): Promise<EquipmentRepairAssetBindingResult> {
  const response = await axiosForBackend({
    url: '/api/equipment-ledger/repair-asset',
    method: 'POST',
    data: input,
    timeout: 30000,
  });
  const value = response.data as EquipmentRepairAssetBindingResult | null;
  const confirmedIds = value?.assetIds;
  if (!value || !validHistoryRow(value.repair) || value.repair.id !== input.repairId ||
    typeof value.alreadyLinked !== 'boolean' ||
    (input.assetIds && (!Array.isArray(confirmedIds) || confirmedIds.length !== input.assetIds.length ||
      new Set(confirmedIds).size !== input.assetIds.length || !input.assetIds.every(id => confirmedIds.includes(id))))) {
    throw new Error('维修单关联回执未核对，请使用原维修单重试');
  }
  return value;
}
