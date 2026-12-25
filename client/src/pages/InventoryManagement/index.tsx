import { InventoryLedgerDeleteAction } from './InventoryLedgerDeleteAction';
import { InventoryRecordExportButton } from './InventoryRecordExportButton';
import { InventoryRecordEditButton, InventoryRecordEditDialog, InventoryRecordManagementNote } from './InventoryRecordEditDialog';
import { InventoryItemPhotoPreview, InventoryItemPhotoThumbnail, type InventoryItemPhotoGallery } from './InventoryItemPhotos';
import { hasBusinessPermissionSomewhere, isProfessionalBusinessPrincipal } from '@shared/business-permissions';
import { accessBuildings } from '@shared/building-access';
import { RepairPartsEntry } from '@/repair-parts/RepairPartsEntry';
import { onNativeRefresh } from '@/repair-parts/native-refresh';
import { canEditInventoryLedger, isInventoryEditableRecordId } from '@shared/inventory-record-edit-access';
import { canUsePageAction } from '../business-action-access';
import {
  useCallback,
  useDeferredValue,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import {
  AlertCircle,
  AlertTriangle,
  Boxes,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  CircleDollarSign,
  Loader2,
  MapPin,
  PackageCheck,
  PackagePlus,
  PackageSearch,
  RotateCcw,
  Search,
  Users,
  Warehouse,
  type LucideIcon,
} from 'lucide-react';
import { useSearchParams } from 'react-router-dom';

import { useAccess } from '@/access/AccessProvider';
import {
  getInventoryManagementDashboard,
  getInventoryManagementItems,
} from '@/api';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import {
  NativeSelect,
  NativeSelectOption,
} from '@/components/ui/native-select';
import { cn } from '@/lib/utils';
import { formatSuccessfulSyncTime } from '../../lib/sync-time';
import type {
  InventoryItemsResponse,
  InventoryManagementDashboard,
  InventoryManagementItem,
  InventoryRiskFilter,
  InventorySortOption,
  WarehouseBuilding,
} from '@shared/inventory-management.interface';
import { WAREHOUSE_BUILDINGS } from '@shared/inventory-management.interface';

import { ManagementHeader } from '../PurchaseInventoryManagement/ManagementHeader';
import { canUseInventoryAction } from './inventory-action-access';
import {
  invalidateInventoryMovementReads,
  inventoryDashboardReads,
  inventoryItemReads,
  inventoryReadScope,
  isInventoryReadDenied,
  removeDeletedInventoryItem,
} from './inventory-read-cache';
import {
  InventoryDetailDialog,
  type InventoryDetailMetric,
  type InventoryDetailSelection,
} from './InventoryDetailDialog';
import { InventoryMovementPage } from './InventoryMovementPage';
import { resolveInventoryMovementDeletionAccess } from './inventory-movement-deletion-access';
import {
  INVENTORY_SECTIONS,
  InventorySectionNav,
  inventoryAlertsSearch,
  type InventorySection,
} from './InventorySectionNav';

const AUTO_REFRESH_MS = 4 * 60 * 60 * 1000;
const LEDGER_REFRESH_MS = 60_000;
const PAGE_SIZE = 20;
const EMPTY_ITEMS: InventoryItemsResponse = {
  items: [],
  categories: [],
  total: 0,
  page: 1,
  pageSize: PAGE_SIZE,
  totalPages: 1,
};

const sourceLabels: Partial<Record<
  keyof InventoryManagementDashboard['sectionStatus'],
  string
>> = {
  inventory: '库存台账',
  inbound: '入库填写',
  outbound: '出库填写',
  borrow: '借调填写',
  catalog: '台账物品资料',
  prices: '库房物资价格',
  managers: '楼栋负责人',
};

const metricStyles = [
  'bg-blue-500 shadow-blue-200',
  'bg-cyan-500 shadow-cyan-200',
  'bg-emerald-500 shadow-emerald-200',
  'bg-rose-500 shadow-rose-200',
];

export default function InventoryManagementPage() {
  const principal = useAccess();
  const scope = accessBuildings(principal);
  const {
    role,
    purchaseBuilding, buildings,
    isLoading,
    isChangingIdentity,
    isConfirmingIdentity,
    capabilities,
  } = principal;
  const accessLoading = isLoading || isChangingIdentity || isConfirmingIdentity;
  const canEdit = canUseInventoryAction(principal, 'create');
  const canForceRefresh = canUsePageAction(principal, 'inventory', 'refresh', capabilities.canForceRefresh);
  const canReadInventory = canUsePageAction(principal, 'inventory', 'read', true);
  const allowedSections = canReadInventory ? INVENTORY_SECTIONS.map(section => section.key) : [];
  const movementDeletionAccess = resolveInventoryMovementDeletionAccess(
    role,
    purchaseBuilding, buildings,
  );
  const [searchParams, setSearchParams] = useSearchParams();
  const retiredView = searchParams.get('view') === 'stocktake';
  const requestedSection = retiredView ? 'alerts' : searchParams.get('view');
  const activeSection: InventorySection = allowedSections.includes(requestedSection as InventorySection)
    ? (requestedSection as InventorySection)
    : allowedSections[0] || 'overview';
  useEffect(() => {
    if (!retiredView) return;
    setSearchParams(inventoryAlertsSearch, { replace: true });
  }, [retiredView, setSearchParams]);
  const needsDashboard = canReadInventory && (activeSection === 'overview' || activeSection === 'alerts');
  const showHeaderRefresh = needsDashboard || activeSection === 'ledger';
  const readScope = inventoryReadScope(principal);
  const dashboardKey = canReadInventory && !accessLoading ? readScope : null;
  const [dashboardResult, setDashboardResult] = useState<{
    key: string | null;
    revision: number;
    value: InventoryManagementDashboard | null;
  } | null>(null);
  const dashboard = dashboardResult?.key === dashboardKey && dashboardResult.revision === inventoryDashboardReads.revision && !accessLoading && canReadInventory
    ? dashboardResult.value
    : inventoryDashboardReads.peek(dashboardKey) ?? null;
  const [itemsResult, setItemsResult] = useState<{
    key: string;
    revision: number;
    value: InventoryItemsResponse | null;
  } | null>(null);
  const [searchQuery, setSearchQuery] = useState('');
  const deferredSearch = useDeferredValue(searchQuery);
  const [building, setBuilding] = useState<WarehouseBuilding | 'all'>('all');
  const [category, setCategory] = useState('all');
  const [risk, setRisk] = useState<InventoryRiskFilter>('all');
  const [sort, setSort] = useState<InventorySortOption>('risk');
  const [page, setPage] = useState(1);
  const search = deferredSearch.trim();
  const itemsQuery = useMemo(() => ({ page, pageSize: PAGE_SIZE, search, building, category, risk, sort }),
    [page, search, building, category, risk, sort]);
  const itemsViewKey = JSON.stringify([readScope, itemsQuery]);
  const itemsCacheKey = dashboardKey ? itemsViewKey : null;
  const cachedItems = itemsResult?.key === itemsViewKey && itemsResult.revision === inventoryItemReads.revision
    ? itemsResult.value
    : inventoryItemReads.peek(itemsCacheKey);
  const items = !accessLoading && canReadInventory ? cachedItems ?? EMPTY_ITEMS : EMPTY_ITEMS;
  const [scopedDetailSelection, setScopedDetailSelection] = useState<{
    key: string | null;
    value: InventoryDetailSelection | null;
  } | null>(null);
  const detailSelection = scopedDetailSelection?.key === dashboardKey
    ? scopedDetailSelection.value
    : null;
  const setDetailSelection = (value: InventoryDetailSelection | null) =>
    setScopedDetailSelection({ key: dashboardKey, value });
  const [ledgerEdit, setLedgerEdit] = useState<{ key: string; item: InventoryManagementItem } | null>(null);
  const [detailRevision, setDetailRevision] = useState(0);
  const canEditLedgerRecord = (item: InventoryManagementItem) =>
    !accessLoading && Boolean(dashboardKey) && isInventoryEditableRecordId(item.recordId) && canEditInventoryLedger(principal, item);
  const editingLedgerItem = !ledgerEdit || ledgerEdit.key !== dashboardKey || !canEditLedgerRecord(ledgerEdit.item)
    ? null : ledgerEdit.item;
  const openLedgerEditor = (item: InventoryManagementItem) => {
    if (dashboardKey && canEditLedgerRecord(item)) setLedgerEdit({ key: dashboardKey, item });
  };
  const [loading, setLoading] = useState(true);
  const [itemsLoading, setItemsLoading] = useState(() => !cachedItems);
  const [itemsRefreshing, setItemsRefreshing] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [dashboardError, setDashboardError] = useState('');
  const [itemsError, setItemsError] = useState<{ key: string; message: string } | null>(null);
  const dashboardRequestRef = useRef(0);
  const itemsRequestRef = useRef(0);
  const currentRead = useRef({ dashboardKey, itemsViewKey, accessLoading, canReadInventory });
  currentRead.current = { dashboardKey, itemsViewKey, accessLoading, canReadInventory };

  const loadDashboard = useCallback(async (forceRefresh = false, bypassCache = forceRefresh) => {
    if (accessLoading || !canReadInventory) return;
    const requestId = ++dashboardRequestRef.current;
    const revision = inventoryDashboardReads.revision;
    const isCurrent = () => dashboardRequestRef.current === requestId &&
      !currentRead.current.accessLoading && currentRead.current.canReadInventory &&
      currentRead.current.dashboardKey === dashboardKey;
    setLoading(true);
    try {
      const response = await inventoryDashboardReads.read(dashboardKey, async () => {
        if (currentRead.current.accessLoading || currentRead.current.dashboardKey !== dashboardKey) {
          throw new Error('Inventory read scope changed');
        }
        const result = await getInventoryManagementDashboard(forceRefresh, 'overview');
        if (!result?.sectionStatus) throw new Error('Invalid inventory dashboard response');
        return result;
      }, bypassCache, forceRefresh);
      if (!isCurrent()) return;
      setDashboardResult({ key: dashboardKey, revision, value: response });
      setDashboardError('');
    } catch (error) {
      if (!isCurrent()) return;
      if (isInventoryReadDenied(error)) setDashboardResult({ key: dashboardKey, revision, value: null });
      setDashboardError('库存驾驶舱读取失败，请检查网络或飞书数据源后重试。');
    } finally {
      if (isCurrent()) setLoading(false);
    }
  }, [accessLoading, canReadInventory, dashboardKey]);

  const loadItems = useCallback(
    async (forceRefresh = false, bypassCache = forceRefresh) => {
      if (accessLoading || !canReadInventory) return;
      const requestId = ++itemsRequestRef.current;
      const revision = inventoryItemReads.revision;
      const isCurrent = () => itemsRequestRef.current === requestId &&
        !currentRead.current.accessLoading && currentRead.current.canReadInventory &&
        currentRead.current.itemsViewKey === itemsViewKey;
      setItemsLoading(true);
      setItemsRefreshing(Boolean(inventoryItemReads.peek(itemsCacheKey)));
      try {
        const response = await inventoryItemReads.read(itemsCacheKey, async () => {
          if (currentRead.current.accessLoading || currentRead.current.itemsViewKey !== itemsViewKey) {
            throw new Error('Inventory read scope changed');
          }
          const result = await getInventoryManagementItems(itemsQuery, forceRefresh);
          if (
            !result || !Array.isArray(result.items) || !Array.isArray(result.categories) ||
            !Number.isFinite(result.total) || !Number.isFinite(result.page) || !Number.isFinite(result.totalPages)
          ) throw new Error('Invalid inventory items response');
          return result;
        }, bypassCache, forceRefresh);
        if (!isCurrent() || revision !== inventoryItemReads.revision) return;
        setItemsResult(previous =>
          previous?.key === itemsViewKey && previous.revision === revision && previous.value === response
            ? previous
            : { key: itemsViewKey, revision, value: response },
        );
        setItemsError(null);
      } catch (error) {
        if (!isCurrent()) return;
        const denied = isInventoryReadDenied(error);
        const upstreamDenied = (error as { response?: { data?: { code?: string } } } | null)
          ?.response?.data?.code === 'INVENTORY_LEDGER_SOURCE_DENIED';
        if (denied) setItemsResult({ key: itemsViewKey, revision, value: null });
        setItemsError({
          key: itemsViewKey,
          message: denied ? '当前无法访问库存台账，请确认登录状态和查看权限。'
            : upstreamDenied ? '库存台账数据源访问异常，请联系管理员核对。'
              : '库存台账暂时无法更新，请稍后重试。',
        });
      } finally {
        if (isCurrent()) {
          setItemsLoading(false);
          setItemsRefreshing(false);
        }
      }
    },
    [accessLoading, canReadInventory, itemsCacheKey, itemsQuery, itemsViewKey],
  );

  useEffect(() => {
    if (needsDashboard) void loadDashboard();
  }, [loadDashboard, needsDashboard]);

  useEffect(() => {
    if (activeSection === 'ledger') void loadItems();
  }, [activeSection, loadItems]);

  useEffect(() => {
    if (!dashboardKey || (!needsDashboard && activeSection !== 'ledger')) return;
    return onNativeRefresh(views => {
      if (!views.has('ledger')) return;
      if (activeSection === 'ledger') void loadItems(false, true);
      else void loadDashboard(false, true);
    });
  }, [dashboardKey, needsDashboard, activeSection, loadItems, loadDashboard]);

  useEffect(() => {
    if (activeSection === 'ledger') {
      const timer = window.setInterval(() => {
        if (document.visibilityState !== 'hidden') void loadItems();
      }, LEDGER_REFRESH_MS);
      return () => window.clearInterval(timer);
    }
    const timer = window.setInterval(() => {
      if (needsDashboard) {
        void loadDashboard();
      }
    }, AUTO_REFRESH_MS);
    return () => window.clearInterval(timer);
  }, [activeSection, loadDashboard, loadItems, needsDashboard]);

  const refreshAll = useCallback(async () => {
    if (!canForceRefresh) return;
    setRefreshing(true);
    try {
      if (needsDashboard) {
        await loadDashboard(true);
      } else if (activeSection === 'ledger') {
        await loadItems(true);
      }
    } finally {
      setRefreshing(false);
    }
  }, [
    activeSection,
    canForceRefresh,
    loadDashboard,
    loadItems,
    needsDashboard,
  ]);

  const resetFilters = useCallback(() => {
    setSearchQuery('');
    setBuilding('all');
    setCategory('all');
    setRisk('all');
    setSort('risk');
    setPage(1);
  }, []);

  const handleOpenInboundCreate = useCallback(() => {
    if (!canEdit) return;
    const nextSearchParams = new URLSearchParams(searchParams);
    nextSearchParams.set('view', 'inbound');
    nextSearchParams.set('action', 'create');
    setSearchParams(nextSearchParams);
  }, [canEdit, searchParams, setSearchParams]);

  const handleCreateRequestHandled = useCallback(() => {
    const nextSearchParams = new URLSearchParams(searchParams);
    nextSearchParams.delete('action');
    setSearchParams(nextSearchParams, { replace: true });
  }, [searchParams, setSearchParams]);

  const sourceIssues = dashboard
    ? Object.entries(dashboard.sectionStatus).filter(
        ([key, status]) => Object.prototype.hasOwnProperty.call(sourceLabels, key) && (!status.configured || Boolean(status.message)),
      )
    : [];
  const hasFilters =
    Boolean(searchQuery) ||
    building !== 'all' ||
    category !== 'all' ||
    risk !== 'all' ||
    sort !== 'risk';
  const syncData = needsDashboard ? dashboard : activeSection === 'ledger' && items !== EMPTY_ITEMS ? items : null;
  const syncError = needsDashboard ? dashboardError : itemsError?.key === itemsViewKey ? itemsError.message : '';
  const syncLoading = needsDashboard ? loading : itemsLoading;
  const syncLabel = syncData
    ? `${formatSuccessfulSyncTime(syncData.syncedAt)}${syncData.syncState === 'stale' || syncError ? ' · 当前数据待刷新' : ''}`
    : syncLoading && !syncError ? '同步中' : '暂无记录';

  if (!accessLoading && !canReadInventory) return <div className="p-6" role="alert">当前账号无库存读取权限</div>;

  return (
    <div className="min-h-screen bg-gradient-to-b from-[#eef4ff] via-[#f8fbff] to-[#eef5ff] text-slate-900">
      <ManagementHeader
        activePage="inventory"
        showSearch={false}
        searchValue={searchQuery}
        searchPlaceholder="搜索物品、SKU、楼栋、库位或负责人"
        sourceLabel="南通运维全景驾驶舱 · 库房管理"
        updatedAtLabel={showHeaderRefresh ? '最近成功同步' : undefined}
        updatedAt={showHeaderRefresh ? syncLabel : '按需加载'}
        refreshing={refreshing}
        onSearchChange={(value) => {
          setSearchQuery(value);
          setPage(1);
        }}
        onRefresh={showHeaderRefresh && canForceRefresh ? () => void refreshAll() : undefined}
        actions={
          <>
          <RepairPartsEntry header />
          {canEdit ? (
            <Button
              type="button"
              onClick={handleOpenInboundCreate}
              className="h-11 rounded-lg bg-white px-4 font-semibold text-blue-700 shadow-sm hover:bg-blue-50 hover:text-blue-800"
            >
              <PackagePlus className="h-4 w-4" />
              新增入库
            </Button>
          ) : null}
          </>
        }
      />

      <main className="mx-auto max-w-[1920px] space-y-5 px-4 py-5 sm:px-6 xl:px-8">
        {needsDashboard && dashboardError && (
          <FeedbackBanner
            tone="error"
            message={dashboardError}
            action="重新加载"
            onAction={() => void loadDashboard(canForceRefresh, true)}
          />
        )}
        {needsDashboard && sourceIssues.length > 0 && (
          <FeedbackBanner
            tone="warning"
            message={sourceIssues
              .map(
                ([key, status]) =>
                  `${sourceLabels[key as keyof typeof sourceLabels]}：${status.message || '待配置'}`,
              )
              .join('；')}
          />
        )}

        <InventorySectionNav activeSection={activeSection} allowedSections={allowedSections} />
        {activeSection === 'overview' && loading && !dashboard ? (
          <InventorySkeleton />
        ) : activeSection === 'overview' && dashboard ? (
          <>
            <InventoryMetrics
              dashboard={dashboard}
              onMetricClick={(metric) =>
                setDetailSelection({ kind: 'metric', metric })
              }
            />
            <BuildingOverview
              dashboard={dashboard}
              selectedBuilding={building}
              onSelect={(value) => {
                setBuilding(value);
                setPage(1);
              }}
              onOpenDetail={(buildingValue) =>
                setDetailSelection({
                  kind: 'building',
                  building: buildingValue,
                })
              }
            />
          </>
        ) : activeSection === 'overview' ? (
          <EmptyState
            title="库存驾驶舱暂不可用"
            detail="台账仍可单独查询；可点击重新加载恢复汇总数据。"
          />
        ) : null}

        {activeSection === 'ledger' && (
          <InventoryLedger
            items={items}
            loading={itemsLoading}
            refreshing={itemsRefreshing}
            error={itemsError?.key === itemsViewKey ? itemsError.message : ''}
            hasResult={Boolean(cachedItems)}
            searchValue={searchQuery}
            building={building}
            category={category}
            risk={risk}
            sort={sort}
            categories={items.categories}
            hasFilters={hasFilters}
            onSearchChange={(value) => {
              setSearchQuery(value);
              setPage(1);
            }}
            onBuildingChange={(value) => {
              setBuilding(value);
              setPage(1);
            }}
            onCategoryChange={(value) => {
              setCategory(value);
              setPage(1);
            }}
            onRiskChange={(value) => {
              setRisk(value);
              setPage(1);
            }}
            onSortChange={(value) => {
              setSort(value);
              setPage(1);
            }}
            onReset={resetFilters}
            onPageChange={setPage}
            onRetry={() => void loadItems(false, true)}
            canEditRecord={canEditLedgerRecord}
            onEditRecord={openLedgerEditor}
            onDeleted={(id) => {
              itemsRequestRef.current++;
              invalidateInventoryMovementReads();
              setItemsResult(previous => {
                const displayed = previous?.key === itemsViewKey ? previous.value : cachedItems;
                return displayed ? { key: itemsViewKey, revision: inventoryItemReads.revision, value: removeDeletedInventoryItem(displayed, id) } : previous;
              });
              if (items.items.length === 1 && items.items[0].recordId === id && items.page > 1) {
                setPage(items.page - 1);
              } else {
                void loadItems(false, true);
              }
            }}
          />
        )}

        {!accessLoading && canReadInventory && (activeSection === 'inbound' ||
          activeSection === 'outbound' ||
          activeSection === 'borrow') && (
          <InventoryMovementPage
            key={JSON.stringify([activeSection, readScope])}
            type={activeSection}
            borrowRecordId={activeSection === 'borrow' ? searchParams.get('borrowRecordId') || undefined : undefined}
            onBorrowRecordChange={(recordId) => setSearchParams(current => {
              const next = new URLSearchParams(current);
              if (recordId) next.set('borrowRecordId', recordId);
              else next.delete('borrowRecordId');
              return next;
            }, { replace: true })}
            searchQuery=""
            canConfirmOutbound={
              canUsePageAction(principal, 'inventory', 'confirm', (isProfessionalBusinessPrincipal(principal) ? hasBusinessPermissionSomewhere(principal, { module: 'inventory', action: 'confirm' }) : role === 'admin') ||
                ((role === 'inventory_admin' || role === 'building_admin') && Boolean(purchaseBuilding)))
            }
            canDeleteMovements={canUsePageAction(principal, 'inventory', 'delete', movementDeletionAccess.canDelete && (!isProfessionalBusinessPrincipal(principal) || hasBusinessPermissionSomewhere(principal, { module: 'inventory', action: 'delete' })))}
            movementDeletionBuilding={principal.effectiveAuthorization ? null : movementDeletionAccess.building}
            outboundConfirmationAccessReady={!accessLoading}
            outboundConfirmationBuilding={
              !principal.effectiveAuthorization && scope?.length === 1 ? scope[0] : null
            }
            purchaseExecutionRecordId={
              searchParams.get('purchase') ?? undefined
            }
            createRequested={
              activeSection === 'inbound' &&
              searchParams.get('action') === 'create'
            }
            onCreateRequestHandled={handleCreateRequestHandled}
          />
        )}

        {activeSection === 'alerts' && dashboard && <InventoryAlerts dashboard={dashboard} />}
        {activeSection === 'alerts' && loading && !dashboard && <InventorySkeleton />}
        {activeSection === 'alerts' && !loading && !dashboard && (
          <EmptyState title="库存预警暂不可用" detail="请重新读取库存数据。" />
        )}
      </main>
      {dashboard && (
        <InventoryDetailDialog
          dashboard={dashboard}
          selection={detailSelection}
          revision={detailRevision}
          canEditRecord={canEditLedgerRecord}
          onEditRecord={openLedgerEditor}
          onOpenChange={(open) => {
            if (!open) setDetailSelection(null);
          }}
        />
      )}
      {editingLedgerItem && (
        <InventoryRecordEditDialog
          key={editingLedgerItem.recordId}
          kind="ledger"
          recordId={editingLedgerItem.recordId}
          name={editingLedgerItem.name}
          building={editingLedgerItem.building}
          onClose={() => setLedgerEdit(null)}
          onSaved={() => {
            if (activeSection === 'ledger') void loadItems(false, true);
            if (activeSection === 'overview') {
              setDetailRevision((current) => current + 1);
              void loadDashboard(false, true);
            }
          }}
        />
      )}
    </div>
  );
}

function InventoryMetrics({
  dashboard,
  onMetricClick,
}: {
  dashboard: InventoryManagementDashboard;
  onMetricClick: (metric: InventoryDetailMetric) => void;
}) {
  const { summary } = dashboard;
  const metrics: Array<{
    label: string;
    value: string;
    detail: string;
    icon: LucideIcon;
    detailMetric: InventoryDetailMetric;
  }> = [
    {
      label: '库存品类',
      value: formatNumber(summary.distinctSkus),
      detail: `${formatNumber(summary.inventoryLines)} 条库存记录`,
      icon: Boxes,
      detailMetric: 'categories',
    },
    {
      label: '库存总量',
      value: formatNumber(summary.totalQuantity),
      detail: `${formatNumber(summary.unassignedInventoryLines)} 条楼栋待配置`,
      icon: Warehouse,
      detailMetric: 'quantity',
    },
    {
      label: '库存价值',
      value: formatCurrency(summary.inventoryValue),
      detail:
        summary.inventoryValue > 0
          ? `${dashboard.categories.length} 个一级分类`
          : '价格数据待完善',
      icon: CircleDollarSign,
      detailMetric: 'value',
    },
    {
      label: '风险库存',
      value: formatNumber(summary.lowStockItems),
      detail: `${summary.negativeStockItems} 项负库存 · ${summary.idleItems} 项长期未用`,
      icon: AlertTriangle,
      detailMetric: 'risk',
    },
  ];

  return (
    <section
      aria-label="库存核心指标"
      className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4"
    >
      {metrics.map((metric, index) => {
        const Icon = metric.icon;
        return (
          <Card
            key={metric.label}
            role="button"
            tabIndex={0}
            aria-label={`查看${metric.label}详情`}
            onClick={() => onMetricClick(metric.detailMetric)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' || event.key === ' ') {
                event.preventDefault();
                onMetricClick(metric.detailMetric);
              }
            }}
            className="min-h-36 cursor-pointer border-[#d8e5f7] bg-white/90 shadow-[0_8px_24px_rgba(27,75,143,0.08)] transition duration-200 hover:-translate-y-0.5 hover:border-blue-300 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500/30"
          >
            <CardContent className="flex h-full items-start gap-4 p-5">
              <span
                className={cn(
                  'inline-flex h-14 w-14 shrink-0 items-center justify-center rounded-xl text-white shadow-lg',
                  metricStyles[index],
                )}
              >
                <Icon className="h-7 w-7" />
              </span>
              <span className="min-w-0">
                <span className="block text-sm font-semibold text-slate-600">
                  {metric.label}
                </span>
                <strong
                  className="mt-1 block truncate text-2xl font-bold tabular-nums text-slate-950 sm:text-3xl"
                  title={metric.value}
                >
                  {metric.value}
                </strong>
                <span className="mt-2 block text-xs leading-5 text-slate-500">
                  {metric.detail}
                </span>
                <span className="mt-2 block text-[11px] font-semibold text-blue-600">
                  查看详情
                </span>
              </span>
            </CardContent>
          </Card>
        );
      })}
    </section>
  );
}

function BuildingOverview({
  dashboard,
  selectedBuilding,
  onSelect,
  onOpenDetail,
}: {
  dashboard: InventoryManagementDashboard;
  selectedBuilding: WarehouseBuilding | 'all';
  onSelect: (value: WarehouseBuilding | 'all') => void;
  onOpenDetail: (value: WarehouseBuilding) => void;
}) {
  return (
    <section aria-labelledby="building-overview-title">
      <SectionHeading
        id="building-overview-title"
        icon={Warehouse}
        title="七楼栋库存态势"
        detail="点击楼栋查看详细库存"
        action={
          selectedBuilding !== 'all' ? (
            <Button variant="outline" size="sm" onClick={() => onSelect('all')}>
              查看全部楼栋
            </Button>
          ) : null
        }
      />
      <div className="mt-3 grid gap-3 sm:grid-cols-2 md:grid-cols-4 xl:grid-cols-7">
        {dashboard.buildings.map((item) => {
          const active = selectedBuilding === item.building;
          return (
            <button
              key={item.building}
              type="button"
              aria-label={`查看${item.building}库存详情`}
              onClick={() => onOpenDetail(item.building)}
              className={cn(
                'min-h-44 rounded-xl border bg-white/90 p-4 text-left shadow-[0_6px_18px_rgba(27,75,143,0.07)] transition duration-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500/30',
                active
                  ? 'border-blue-500 ring-2 ring-blue-100'
                  : 'border-[#d8e5f7] hover:-translate-y-0.5 hover:border-blue-300',
              )}
            >
              <span className="flex items-center justify-between gap-2">
                <strong className="text-xl font-bold text-blue-700">
                  {item.building}
                </strong>
                {item.lowStockItems > 0 ? (
                  <Badge className="border-rose-100 bg-rose-50 text-rose-700">
                    {item.lowStockItems} 预警
                  </Badge>
                ) : (
                  <CheckCircle2 className="h-4 w-4 text-emerald-500" />
                )}
              </span>
              <span className="mt-4 grid grid-cols-2 gap-3 text-xs text-slate-500">
                <span>
                  品类
                  <strong className="mt-1 block text-base tabular-nums text-slate-900">
                    {formatNumber(item.distinctSkus)}
                  </strong>
                </span>
                <span>
                  数量
                  <strong className="mt-1 block text-base tabular-nums text-slate-900">
                    {formatNumber(item.totalQuantity)}
                  </strong>
                </span>
              </span>
              <span className="mt-4 flex min-w-0 items-center gap-1 text-xs text-slate-500">
                <Users className="h-3.5 w-3.5 shrink-0" />
                <span className="truncate">
                  {item.owners.join('、') || '负责人待配置'}
                </span>
              </span>
            </button>
          );
        })}
      </div>
    </section>
  );
}

interface InventoryLedgerProps {
  items: InventoryItemsResponse;
  loading: boolean;
  refreshing: boolean;
  error: string;
  hasResult: boolean;
  searchValue: string;
  building: WarehouseBuilding | 'all';
  category: string;
  risk: InventoryRiskFilter;
  sort: InventorySortOption;
  categories: string[];
  hasFilters: boolean;
  onSearchChange: (value: string) => void;
  onBuildingChange: (value: WarehouseBuilding | 'all') => void;
  onCategoryChange: (value: string) => void;
  onRiskChange: (value: InventoryRiskFilter) => void;
  onSortChange: (value: InventorySortOption) => void;
  onReset: () => void;
  onPageChange: (page: number) => void;
  onRetry: () => void;
  canEditRecord: (item: InventoryManagementItem) => boolean;
  onEditRecord: (item: InventoryManagementItem) => void;
  onDeleted: (id: string) => void;
}

function InventoryLedger(props: InventoryLedgerProps) {
  return (
    <Card
      id="inventory-ledger"
      className="scroll-mt-4 overflow-hidden border-[#d8e5f7] bg-white/95 shadow-[0_8px_26px_rgba(27,75,143,0.08)]"
    >
      <CardHeader className="border-b border-blue-100 bg-blue-50/40 p-5">
        <div className="flex flex-col gap-4 xl:flex-row xl:items-center xl:justify-between">
          <div>
            <CardTitle className="flex items-center gap-2 text-base font-bold text-slate-900">
              <PackageSearch className="h-5 w-5 text-blue-600" />
              库存台账
              <Badge className="border-blue-100 bg-blue-50 text-blue-700">
                {formatNumber(props.items.total)} 条
              </Badge>
              {props.refreshing && (
                <span className="inline-flex items-center gap-1 text-xs font-medium text-blue-600">
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  更新中
                </span>
              )}
            </CardTitle>
            <p className="mt-1 text-xs text-slate-500">
              按库存风险优先排序，数据由服务端筛选和分页
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <InventoryRecordExportButton query={{ type: 'ledger', search: props.searchValue.trim(), building: props.building,
              category: props.category, risk: props.risk, sort: props.sort }} />
            <div className="relative w-full sm:w-72 xl:w-80">
              <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
              <Input
                aria-label="搜索库存台账"
                placeholder="搜索物品、SKU、楼栋、库位或负责人"
                value={props.searchValue}
                onChange={(event) => props.onSearchChange(event.target.value)}
                className="border-[#cfe0ff] bg-white pl-9 focus-visible:border-blue-500 focus-visible:ring-blue-500/20"
              />
            </div>
            <NativeSelect
              aria-label="楼栋筛选"
              value={props.building}
              onChange={(event) =>
                props.onBuildingChange(
                  event.target.value as WarehouseBuilding | 'all',
                )
              }
              className="w-32 border-[#cfe0ff] bg-white"
            >
              <NativeSelectOption value="all">全部楼栋</NativeSelectOption>
              {WAREHOUSE_BUILDINGS.map((value) => (
                <NativeSelectOption key={value} value={value}>
                  {value}
                </NativeSelectOption>
              ))}
            </NativeSelect>
            <NativeSelect
              aria-label="分类筛选"
              value={props.category}
              onChange={(event) => props.onCategoryChange(event.target.value)}
              className="w-36 border-[#cfe0ff] bg-white"
            >
              <NativeSelectOption value="all">全部分类</NativeSelectOption>
              {props.categories.map((value) => (
                <NativeSelectOption key={value} value={value}>
                  {value}
                </NativeSelectOption>
              ))}
            </NativeSelect>
            <NativeSelect
              aria-label="风险筛选"
              value={props.risk}
              onChange={(event) =>
                props.onRiskChange(event.target.value as InventoryRiskFilter)
              }
              className="w-32 border-[#cfe0ff] bg-white"
            >
              <NativeSelectOption value="all">全部状态</NativeSelectOption>
              <NativeSelectOption value="low">低库存</NativeSelectOption>
              <NativeSelectOption value="negative">负库存</NativeSelectOption>
              <NativeSelectOption value="idle">长期未用</NativeSelectOption>
            </NativeSelect>
            <NativeSelect
              aria-label="台账排序"
              value={props.sort}
              onChange={(event) =>
                props.onSortChange(event.target.value as InventorySortOption)
              }
              className="w-36 border-[#cfe0ff] bg-white"
            >
              <NativeSelectOption value="risk">风险优先</NativeSelectOption>
              <NativeSelectOption value="quantityAsc">
                库存从少到多
              </NativeSelectOption>
              <NativeSelectOption value="quantityDesc">
                库存从多到少
              </NativeSelectOption>
              <NativeSelectOption value="usageAsc">
                使用频次从低到高
              </NativeSelectOption>
              <NativeSelectOption value="valueDesc">
                库存价值从高到低
              </NativeSelectOption>
            </NativeSelect>
            {props.hasFilters && (
              <Button variant="outline" size="sm" onClick={props.onReset}>
                <RotateCcw className="h-4 w-4" />
                重置
              </Button>
            )}
          </div>
        </div>
      </CardHeader>
      <CardContent className="p-0">
        {props.error && (
          <div className="m-4">
            <FeedbackBanner
              tone={props.hasResult ? 'warning' : 'error'}
              message={props.hasResult ? `${props.error} 当前显示上次成功结果。` : props.error}
              action="重试"
              onAction={props.onRetry}
            />
          </div>
        )}
        {props.loading && !props.items.items.length ? (
          <div className="flex min-h-64 items-center justify-center text-sm text-slate-500">
            <Loader2 className="mr-2 h-5 w-5 animate-spin text-blue-600" />
            正在查询库存台账
          </div>
        ) : props.items.items.length ? (
          <InventoryTable items={props.items.items} canEditRecord={props.canEditRecord} onEditRecord={props.onEditRecord} onDeleted={props.onDeleted} />
        ) : props.error && !props.hasResult ? null : (
          <EmptyState
            title="暂无匹配的库存记录"
            detail={
              props.hasFilters ? '调整筛选条件后再试。' : '库存台账当前为空。'
            }
          />
        )}
        {(!props.error || props.hasResult) && (
          <div className="flex flex-wrap items-center justify-between gap-3 border-t border-slate-100 px-5 py-3 text-xs text-slate-500">
            <span>
              第 {props.items.page} / {props.items.totalPages} 页 · 共{' '}
              {formatNumber(props.items.total)} 条
            </span>
            <div className="flex items-center gap-2">
              <Button
                variant="outline"
                size="icon-sm"
                aria-label="上一页"
                disabled={props.loading || props.items.page <= 1}
                onClick={() => props.onPageChange(props.items.page - 1)}
              >
                <ChevronLeft className="h-4 w-4" />
              </Button>
              <Button
                variant="outline"
                size="icon-sm"
                aria-label="下一页"
                disabled={
                  props.loading || props.items.page >= props.items.totalPages
                }
                onClick={() => props.onPageChange(props.items.page + 1)}
              >
                <ChevronRight className="h-4 w-4" />
              </Button>
            </div>
          </div>
        )}
      </CardContent>
    </Card>
  );
}

function InventoryTable({
  items, canEditRecord, onEditRecord, onDeleted: notifyDeleted,
}: {
  items: InventoryManagementItem[];
  canEditRecord: (item: InventoryManagementItem) => boolean;
  onEditRecord: (item: InventoryManagementItem) => void;
  onDeleted: (id: string) => void;
}) {
  const [gallery, setGallery] = useState<InventoryItemPhotoGallery | null>(null);
  const [deleted, setDeleted] = useState<Set<string>>(new Set());
  const visibleItems = items.filter(item => !deleted.has(item.recordId));
  const onDeleted = useCallback((id: string) => {
    setDeleted(previous => new Set([...previous, id]));
    notifyDeleted(id);
  }, [notifyDeleted]);
  return (
    <>
      <div className="hidden overflow-x-auto md:block">
        <table className="w-full min-w-[1040px] border-collapse text-left text-sm">
          <thead className="bg-slate-50/80 text-xs font-semibold whitespace-nowrap text-slate-500">
            <tr>
              <th scope="col" className="px-5 py-3">物品 / SKU</th>
              <th className="px-4 py-3">分类</th>
              <th className="px-4 py-3">楼栋 / 库位</th>
              <th className="px-4 py-3 text-right">剩余库存</th>
              <th className="px-4 py-3 text-right">最小库存</th>
              <th className="px-4 py-3 text-right">年度频次</th>
              <th className="px-4 py-3 text-right">库存价值</th>
              <th className="px-5 py-3">状态</th>
              <th scope="col" className="sticky right-0 z-10 border-l border-slate-200 bg-slate-50 px-4 py-3">操作</th>
            </tr>
          </thead>
          <tbody>
            {visibleItems.map((item) => (
              <tr
                key={item.recordId}
                className="group border-t border-slate-100 transition hover:bg-blue-50/40"
              >
                <td className="max-w-72 px-5 py-3.5">
                  <div className="flex min-w-0 items-center gap-2.5">
                    <InventoryItemPhotoThumbnail name={item.name} images={item.images} onOpen={setGallery} />
                    <div className="min-w-0">
                      <strong className="block truncate text-slate-900" title={item.name}>
                        {item.name}
                      </strong>
                      <span
                        className="mt-1 block truncate text-xs text-slate-400"
                        title={`${item.sku || '类别号待配置'} · ${item.specification || '规格待补充'}${item.equipment ? ` · ${item.equipment}` : ''}`}
                      >
                        {item.sku || '类别号待配置'} · {item.specification || '规格待补充'}
                        {item.equipment && ` · ${item.equipment}`}
                      </span>
                      <InventoryRecordManagementNote note={item.managementNote} />
                    </div>
                  </div>
                </td>
                <td className="max-w-40 px-4 py-3.5 text-slate-600">
                  <span className="block truncate">{item.primaryCategory}</span>
                  <span className="mt-1 block truncate text-xs text-slate-400">
                    {item.secondaryCategory || '未细分'}
                  </span>
                </td>
                <td className="max-w-44 px-4 py-3.5 text-slate-600">
                  <span className="block truncate">{item.building}</span>
                  <span className="mt-1 block truncate text-xs text-slate-400">
                    {item.location || '库位待配置'}
                  </span>
                </td>
                <td
                  className={cn(
                    'px-4 py-3.5 text-right font-bold whitespace-nowrap tabular-nums',
                    item.negativeStock ? 'text-rose-700' : 'text-slate-900',
                  )}
                >
                  {formatNumber(item.quantity)} {item.unit}
                </td>
                <td className="px-4 py-3.5 text-right whitespace-nowrap tabular-nums text-slate-600">
                  {formatNumber(item.minimumQuantity)} {item.unit}
                </td>
                <td className="px-4 py-3.5 text-right whitespace-nowrap tabular-nums text-slate-600">
                  {formatNumber(item.annualUsage)}
                </td>
                <td className="px-4 py-3.5 text-right whitespace-nowrap tabular-nums text-slate-700">
                  {formatCurrency(item.value)}
                </td>
                <td className="px-5 py-3.5">
                  <InventoryRiskBadges item={item} />
                </td>
                <td className="sticky right-0 z-10 whitespace-nowrap border-l border-slate-100 bg-white px-4 py-3.5 group-hover:bg-blue-50">
                  <div className="flex items-center gap-2">
                    {canEditRecord(item) && <InventoryRecordEditButton name={item.name} onEdit={() => onEditRecord(item)} />}
                    <InventoryLedgerDeleteAction item={item} onDeleted={onDeleted} />
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="grid gap-3 p-4 md:hidden">
        {visibleItems.map((item) => (
          <article
            key={item.recordId}
            className="min-w-0 rounded-xl border border-[#d8e5f7] bg-white p-4"
          >
            <div className="flex items-center justify-between gap-2.5">
              <div className="flex min-w-0 flex-1 items-center gap-2.5">
                <InventoryItemPhotoThumbnail name={item.name} images={item.images} onOpen={setGallery} />
                <div className="min-w-0">
                  <h3 className="truncate text-sm font-semibold text-slate-900" title={item.name}>
                    {item.name}
                  </h3>
                  <p className="mt-1 truncate text-xs text-slate-400">
                    {item.sku || '类别号待配置'} · {item.primaryCategory}
                    {item.equipment && ` · ${item.equipment}`}
                  </p>
                </div>
              </div>
              <strong
                className={cn(
                  'max-w-[40%] shrink-0 truncate text-right text-base tabular-nums',
                  item.negativeStock ? 'text-rose-700' : 'text-slate-900',
                )}
                title={`${formatNumber(item.quantity)} ${item.unit}`}
              >
                {formatNumber(item.quantity)} {item.unit}
              </strong>
            </div>
            <InventoryRecordManagementNote note={item.managementNote} />
            <div className="mt-3 flex flex-wrap items-center justify-between gap-2 text-xs text-slate-500">
              <span className="min-w-0 truncate">
                {item.building} · {item.location || '库位待配置'}
              </span>
              <InventoryRiskBadges item={item} />
              <div className="ml-auto flex items-center gap-2">
                {canEditRecord(item) && <InventoryRecordEditButton name={item.name} onEdit={() => onEditRecord(item)} />}
                <InventoryLedgerDeleteAction item={item} onDeleted={onDeleted} />
              </div>
            </div>
          </article>
        ))}
      </div>
      {gallery && <InventoryItemPhotoPreview gallery={gallery} onClose={() => setGallery(null)} />}
    </>
  );
}

function InventoryRiskBadges({ item }: { item: InventoryManagementItem }) {
  if (!item.lowStock && !item.idle && !item.pendingConfirmation) {
    return (
      <Badge className="border-emerald-100 bg-emerald-50 text-emerald-700">
        正常
      </Badge>
    );
  }
  return (
    <span className="flex flex-wrap gap-1">
      {item.negativeStock && (
        <Badge className="border-rose-200 bg-rose-100 text-rose-800">
          负库存
        </Badge>
      )}
      {item.lowStock && !item.negativeStock && (
        <Badge className="border-amber-200 bg-amber-50 text-amber-800">
          低库存
        </Badge>
      )}
      {item.idle && (
        <Badge className="border-slate-200 bg-slate-100 text-slate-700">
          长期未用
        </Badge>
      )}
      {item.pendingConfirmation && (
        <Badge className="border-blue-200 bg-blue-50 text-blue-700">
          待确认
        </Badge>
      )}
    </span>
  );
}

function InventoryAlerts({ dashboard }: { dashboard: InventoryManagementDashboard }) {
  return (
    <Panel
      title="库存预警"
      icon={AlertTriangle}
      action={
        <Badge className="border-rose-100 bg-rose-50 text-rose-700">
          {dashboard.alerts.length} 项
        </Badge>
      }
    >
      {dashboard.alerts.length ? (
        <div className="max-h-[460px] divide-y divide-slate-100 overflow-y-auto pr-1">
          {dashboard.alerts.slice(0, 30).map((item) => (
            <div
              key={item.recordId}
              className="grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-3 py-3"
            >
              <span
                className={cn(
                  'inline-flex h-9 w-9 items-center justify-center rounded-lg border',
                  item.negativeStock
                    ? 'border-rose-200 bg-rose-50 text-rose-700'
                    : 'border-amber-200 bg-amber-50 text-amber-700',
                )}
              >
                <AlertTriangle className="h-4 w-4" />
              </span>
              <span className="min-w-0">
                <strong className="block truncate text-sm text-slate-900">
                  {item.name}
                </strong>
                <span className="mt-1 flex items-center gap-1 truncate text-xs text-slate-400">
                  <MapPin className="h-3 w-3 shrink-0" />
                  {item.building} · {item.location || '库位待配置'} ·{' '}
                  {item.sku || '类别号待配置'}
                </span>
              </span>
              <span className="text-right text-xs">
                <strong
                  className={
                    item.negativeStock ? 'text-rose-700' : 'text-amber-700'
                  }
                >
                  {formatNumber(item.quantity)} /{' '}
                  {formatNumber(item.minimumQuantity)}
                </strong>
                <span className="mt-1 block text-slate-400">
                  {item.unit || '单位待补充'}
                </span>
              </span>
            </div>
          ))}
        </div>
      ) : (
        <EmptyState
          title="当前无库存预警"
          detail="所有库存均达到最小库存量。"
          success
        />
      )}
    </Panel>
  );
}

function Panel({
  title,
  icon: Icon,
  action,
  children,
}: {
  title: string;
  icon: LucideIcon;
  action?: ReactNode;
  children: ReactNode;
}) {
  return (
    <Card className="border-[#d8e5f7] bg-white/95 shadow-[0_8px_26px_rgba(27,75,143,0.08)]">
      <CardHeader className="p-5 pb-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <CardTitle className="flex items-center gap-2 text-base font-bold text-slate-900">
            <Icon className="h-5 w-5 text-blue-600" />
            {title}
          </CardTitle>
          {action}
        </div>
      </CardHeader>
      <CardContent className="px-5 pb-5">{children}</CardContent>
    </Card>
  );
}

function SectionHeading({
  id,
  icon: Icon,
  title,
  detail,
  action,
}: {
  id: string;
  icon: LucideIcon;
  title: string;
  detail: string;
  action?: ReactNode;
}) {
  return (
    <div className="flex flex-wrap items-end justify-between gap-3">
      <div>
        <h2
          id={id}
          className="flex items-center gap-2 text-base font-bold text-slate-900"
        >
          <Icon className="h-5 w-5 text-blue-600" />
          {title}
        </h2>
        <p className="mt-1 text-xs text-slate-500">{detail}</p>
      </div>
      {action}
    </div>
  );
}

function FeedbackBanner({
  tone,
  message,
  action,
  onAction,
}: {
  tone: 'warning' | 'error';
  message: string;
  action?: string;
  onAction?: () => void;
}) {
  const Icon = tone === 'error' ? AlertCircle : AlertTriangle;
  return (
    <div
      className={cn(
        'flex items-start justify-between gap-4 rounded-xl border px-4 py-3 text-sm',
        tone === 'error'
          ? 'border-rose-200 bg-rose-50 text-rose-800'
          : 'border-amber-200 bg-amber-50 text-amber-800',
      )}
    >
      <span className="flex min-w-0 items-start gap-2">
        <Icon className="mt-0.5 h-4 w-4 shrink-0" />
        <span className="leading-5">{message}</span>
      </span>
      {action && onAction && (
        <button
          type="button"
          onClick={onAction}
          className="shrink-0 font-semibold underline-offset-4 hover:underline"
        >
          {action}
        </button>
      )}
    </div>
  );
}

function EmptyState({
  title,
  detail,
  success = false,
}: {
  title: string;
  detail: string;
  success?: boolean;
}) {
  const Icon = success ? PackageCheck : Search;
  return (
    <div className="flex min-h-48 flex-col items-center justify-center px-5 text-center">
      <span
        className={cn(
          'inline-flex h-12 w-12 items-center justify-center rounded-xl',
          success
            ? 'bg-emerald-50 text-emerald-500'
            : 'bg-blue-50 text-blue-400',
        )}
      >
        <Icon className="h-6 w-6" />
      </span>
      <p className="mt-3 text-sm font-semibold text-slate-700">{title}</p>
      <p className="mt-1 text-xs text-slate-400">{detail}</p>
    </div>
  );
}

function InventorySkeleton() {
  return (
    <div className="space-y-5" aria-label="库存数据加载中">
      <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
        {Array.from({ length: 4 }, (_, index) => (
          <div
            key={index}
            className="h-36 animate-pulse rounded-xl border border-[#d8e5f7] bg-white"
          />
        ))}
      </div>
      <div className="flex h-64 items-center justify-center rounded-xl border border-[#d8e5f7] bg-white text-sm text-slate-500">
        <Loader2 className="mr-2 h-5 w-5 animate-spin text-blue-600" />
        正在同步库存驾驶舱
      </div>
    </div>
  );
}

const currencyFormat = new Intl.NumberFormat('zh-CN', {
  style: 'currency',
  currency: 'CNY',
  maximumFractionDigits: 0,
});
const numberFormat = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 2 });
const dateTimeFormat = new Intl.DateTimeFormat('zh-CN', {
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
});

function formatNumber(value: number): string {
  return numberFormat.format(value);
}

function formatCurrency(value: number): string {
  return currencyFormat.format(value);
}

function formatDateTime(value: string | null): string {
  if (!value) return '时间待补充';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '时间待补充';
  return dateTimeFormat.format(date);
}
