import { useAccess } from '@/access/AccessProvider';
import { canUsePageAction } from '../business-action-access';
import {
  CalendarDays,
  ChevronLeft,
  ChevronRight,
  CircleAlert,
  RefreshCw,
} from 'lucide-react';
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';

import { getEquipmentLifecycleDashboard } from '@/api';
import { formatSuccessfulSyncTime } from '../../lib/sync-time';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { NativeSelect, NativeSelectOption } from '@/components/ui/native-select';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';

import LifecycleOverview from './LifecycleOverview';
import { LifecycleDrilldownDialog } from './LifecycleDrilldownDialog';
import {
  DEFAULT_LIFECYCLE_FILTERS,
  buildLifecycleDrilldown,
  filterLifecycleAssets,
  getLifecycleFilterOptions,
  paginateLifecycleAssets,
  type EquipmentLifecycleView,
  type LifecycleDrilldownTarget,
  type LifecycleAsset,
  type LifecycleFilters,
  type LifecycleMonth,
} from './model';

import './styles.css';
import './overview.css';

function getErrorMessage(error: unknown): string {
  if (error instanceof Error && error.message.trim()) return error.message;
  return '无法读取设备生命周期数据，请稍后重试';
}

function FilterSelect({
  label,
  allLabel,
  value,
  options,
  onValueChange,
}: {
  label: string;
  allLabel: string;
  value: string;
  options: readonly string[];
  onValueChange: (value: string) => void;
}) {
  return (
    <label>
      <span className="sr-only">{label}</span>
      <NativeSelect value={value} onChange={(event) => onValueChange(event.currentTarget.value)}>
        <NativeSelectOption value="all">{allLabel}</NativeSelectOption>
        {options.map((option) => <NativeSelectOption value={option} key={option}>{option}</NativeSelectOption>)}
      </NativeSelect>
    </label>
  );
}

function getStatusTone(status: string): string {
  if (status.includes('未到期') || status.includes('在保')) return 'success';
  if (status.includes('即将') || status.includes('预警') || status.includes('评估')) return 'warning';
  if (status.includes('过保') || status.includes('到期')) return 'error';
  return 'muted';
}

function AssetLedger({
  filters,
  items,
  filteredTotal,
  catalogTotal,
  page,
  pageSize,
  totalPages,
  updatedAt,
  jumpPage,
  onJumpPageChange,
  onJump,
  onPageChange,
  onPageSizeChange,
  onClearFilters,
}: {
  filters: ReactNode;
  items: readonly LifecycleAsset[];
  filteredTotal: number;
  catalogTotal: number;
  page: number;
  pageSize: number;
  totalPages: number;
  updatedAt: string;
  jumpPage: string;
  onJumpPageChange: (value: string) => void;
  onJump: () => void;
  onPageChange: (page: number) => void;
  onPageSizeChange: (pageSize: number) => void;
  onClearFilters: () => void;
}) {
  const pageButtons =
    totalPages <= 5
      ? Array.from({ length: totalPages }, (_, index) => index + 1)
      : page <= 3
        ? [1, 2, 3, -1, totalPages]
        : page >= totalPages - 2
          ? [1, -1, totalPages - 2, totalPages - 1, totalPages]
          : [1, -1, page, -1, totalPages];

  return (
    <Card data-slot="card" className="lifecycle-ledger-card">
      <CardHeader data-slot="card-header" className="lifecycle-ledger-header">
        <div>
          <h2 data-slot="card-title">设备台账清单</h2>
          <span>共 {filteredTotal.toLocaleString()} 条 · 每页 {pageSize} 条</span>
        </div>
        <span className="lifecycle-updated-at">最近成功同步：{updatedAt}</span>
      </CardHeader>
      <CardContent data-slot="card-content" className="lifecycle-ledger-content">
        {filters}

        <div
          className="lifecycle-ledger-scroll"
          tabIndex={0}
          aria-label="设备台账横向滚动区域"
        >
          <Table className="lifecycle-ledger-table">
            <TableHeader>
              <TableRow>
                <TableHead>描述</TableHead>
                <TableHead>楼栋</TableHead>
                <TableHead>设备名称</TableHead>
                <TableHead>专业</TableHead>
                <TableHead>管理员</TableHead>
                <TableHead>运维服务年限</TableHead>
                <TableHead>上次更换日期</TableHead>
                <TableHead>本次到期日期</TableHead>
                <TableHead>状态</TableHead>
                <TableHead>预计下次更换日期</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {items.length > 0 ? (
                items.map((asset) => (
                  <TableRow key={asset.id}>
                    <TableCell className="lifecycle-description-cell">
                      {asset.description}
                    </TableCell>
                    <TableCell>
                      {asset.building}
                    </TableCell>
                    <TableCell>
                      {asset.deviceName}
                    </TableCell>
                    <TableCell>
                      {asset.specialty}
                    </TableCell>
                    <TableCell>
                      <span className="lifecycle-manager">
                        <i aria-hidden="true">{asset.managerInitial}</i>
                        {asset.manager}
                      </span>
                    </TableCell>
                    <TableCell className="lifecycle-number-cell">
                      {asset.serviceYears ?? '—'}
                    </TableCell>
                    <TableCell>{asset.lastReplacementDate ?? '—'}</TableCell>
                    <TableCell>{asset.currentExpiryDate ?? '—'}</TableCell>
                    <TableCell>
                      <Badge
                        variant="outline"
                        className={`equipment-ledger-status tone-${getStatusTone(asset.status)}`}
                      >
                        {asset.status}
                      </Badge>
                    </TableCell>
                    <TableCell>{asset.nextReplacementDate ?? '—'}</TableCell>
                  </TableRow>
                ))
              ) : (
                <TableRow>
                  <TableCell colSpan={10} className="lifecycle-ledger-empty">
                    <CircleAlert aria-hidden="true" />
                    <strong>未找到匹配的设备台账</strong>
                    <span>请调整查询条件，或清除全部筛选后重试。</span>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={onClearFilters}
                    >
                      清除筛选
                    </Button>
                  </TableCell>
                </TableRow>
              )}
            </TableBody>
          </Table>
        </div>

        <div className="lifecycle-pagination">
          <span>
            共 {filteredTotal === catalogTotal ? catalogTotal : filteredTotal}{' '}
            条
          </span>
          <Button
            type="button"
            variant="outline"
            size="icon-sm"
            aria-label="上一页"
            disabled={page <= 1}
            onClick={() => onPageChange(page - 1)}
          >
            <ChevronLeft aria-hidden="true" />
          </Button>
          <div className="lifecycle-page-buttons">
            {pageButtons.map((pageButton, index) =>
              pageButton === -1 ? (
                <span key={`ellipsis-${index}`}>…</span>
              ) : (
                <button
                  type="button"
                  key={pageButton}
                  className={pageButton === page ? 'is-active' : undefined}
                  aria-current={pageButton === page ? 'page' : undefined}
                  onClick={() => onPageChange(pageButton)}
                >
                  {pageButton}
                </button>
              ),
            )}
          </div>
          <Button
            type="button"
            variant="outline"
            size="icon-sm"
            aria-label="下一页"
            disabled={page >= totalPages}
            onClick={() => onPageChange(page + 1)}
          >
            <ChevronRight aria-hidden="true" />
          </Button>
          <NativeSelect
            className="lifecycle-page-size"
            aria-label="每页显示条数"
            value={String(pageSize)}
            onChange={(event) => onPageSizeChange(Number(event.currentTarget.value))}
          >
            <NativeSelectOption value="10">10 条 / 页</NativeSelectOption>
            <NativeSelectOption value="20">20 条 / 页</NativeSelectOption>
          </NativeSelect>
          <label className="lifecycle-page-jump">
            跳至
            <Input
              value={jumpPage}
              inputMode="numeric"
              aria-label="跳转页码"
              onChange={(event) =>
                onJumpPageChange(event.currentTarget.value.replace(/\D/g, ''))
              }
              onKeyDown={(event) => {
                if (event.key === 'Enter') onJump();
              }}
            />
            页
          </label>
        </div>
      </CardContent>
    </Card>
  );
}

export default function EquipmentLifecycleDashboard({
  embedded = false,
  loader = getEquipmentLifecycleDashboard,
}: {
  embedded?: boolean;
  loader?: typeof getEquipmentLifecycleDashboard;
} = {}) {
  const canRefresh = canUsePageAction(useAccess(), 'equipment_lifecycle', 'refresh', true);
  const Container = embedded ? 'section' : 'main';
  const [month, setMonth] = useState<LifecycleMonth | null>(null);
  const [view, setView] = useState<EquipmentLifecycleView | null>(null);
  const [filters, setFilters] = useState<LifecycleFilters>(
    DEFAULT_LIFECYCLE_FILTERS,
  );
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(20);
  const [jumpPage, setJumpPage] = useState('');
  const [isLoading, setIsLoading] = useState(true);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [drilldownTarget, setDrilldownTarget] =
    useState<LifecycleDrilldownTarget | null>(null);
  const [announcement, setAnnouncement] = useState('设备生命周期看板加载中');
  const viewRef = useRef<EquipmentLifecycleView | null>(null);
  const requestSequenceRef = useRef(0);

  const loadDashboard = useCallback(
    async (
      options: { month?: LifecycleMonth; refresh?: boolean } = {},
    ): Promise<void> => {
      const requestSequence = ++requestSequenceRef.current;
      const hasExistingView = viewRef.current !== null;

      setError(null);
      if (hasExistingView) {
        setIsRefreshing(true);
      } else {
        setIsLoading(true);
      }

      try {
        const response = await loader({ ...options, refresh: Boolean(options.refresh) && canRefresh });
        if (requestSequence !== requestSequenceRef.current) return;

        viewRef.current = response;
        setView(response);
        setMonth(response.month);
        setIsLoading(false);
        setAnnouncement(`${response.month} 设备生命周期数据已加载`);
      } catch (loadError) {
        if (requestSequence !== requestSequenceRef.current) return;

        const message = getErrorMessage(loadError);
        setError(message);
        setIsLoading(false);
        setAnnouncement(`设备生命周期数据加载失败：${message}`);
      } finally {
        if (requestSequence === requestSequenceRef.current) {
          setIsRefreshing(false);
        }
      }
    },
    [loader, canRefresh],
  );

  useEffect(() => {
    void loadDashboard();
  }, [loadDashboard]);

  const filterOptions = useMemo(
    () =>
      view ? getLifecycleFilterOptions(view.assets, view.filterOptions) : null,
    [view],
  );
  const filteredAssets = useMemo(
    () => (view ? filterLifecycleAssets(view.assets, filters) : []),
    [filters, view],
  );
  const pagination = useMemo(
    () => paginateLifecycleAssets(filteredAssets, page, pageSize),
    [filteredAssets, page, pageSize],
  );
  const drilldownResult = useMemo(
    () =>
      view && drilldownTarget
        ? buildLifecycleDrilldown(view, drilldownTarget)
        : null,
    [drilldownTarget, view],
  );

  useEffect(() => {
    if (page !== pagination.page) setPage(pagination.page);
  }, [page, pagination.page]);

  const updateFilter = <K extends keyof LifecycleFilters>(
    key: K,
    value: LifecycleFilters[K],
    label: string,
  ) => {
    setFilters((current) => ({ ...current, [key]: value }));
    setPage(1);
    setAnnouncement(
      value === 'all' ? `${label}已清除` : `${label}已更新为 ${value}`,
    );
  };

  const clearFilters = () => {
    setFilters(DEFAULT_LIFECYCLE_FILTERS);
    setPage(1);
    setAnnouncement('已清除全部设备台账筛选条件');
  };

  const openDrilldown = (target: LifecycleDrilldownTarget) => {
    setDrilldownTarget(target);
    setAnnouncement(`${target.title}已打开`);
  };

  const handleJump = () => {
    if (!jumpPage) return;
    const target = Math.min(
      pagination.totalPages,
      Math.max(1, Number(jumpPage)),
    );
    setPage(target);
    setJumpPage('');
    setAnnouncement(`已跳转到第 ${target} 页`);
  };

  const availableMonths = view
    ? view.availableMonths.length > 0
      ? view.availableMonths
      : [view.month]
    : [];
  const sourceWarnings = view?.warnings.filter(warning => !warning.includes('未纳入使用状态比例')) ?? [];
  const sourceHasWarning =
    Boolean(error) ||
    view?.sourceStatus === 'stale' ||
    view?.sourceStatus === 'partial' ||
    sourceWarnings.length > 0;
  const hasMissingStatusWarning = Boolean(
    view?.warnings.some((warning) => warning.includes('状态未填写')),
  );
  const sourceWarningTitle = error
    ? '本次刷新失败，继续显示上次成功数据'
    : view?.sourceStatus === 'stale'
      ? '当前显示最近一次成功缓存'
      : view?.sourceStatus === 'partial'
        ? '部分数据源读取失败'
        : '数据质量提示';
  const sourceWarningDetail =
    error || sourceWarnings.join('；') || '请稍后刷新重试';

  if (!view) {
    return (
      <Container
        className={`equipment-lifecycle-dashboard lifecycle-error-page ${embedded ? 'lifecycle-embedded' : ''}`}
        aria-label="设备生命周期看板"
        aria-busy={isLoading}
      >
        <section
          role={isLoading ? 'status' : 'alert'}
          className="lifecycle-error-panel"
          data-screenshot-target="equipment-lifecycle-dashboard"
          data-screenshot-ready="false"
        >
          {isLoading ? (
            <RefreshCw className="lifecycle-loading-icon" aria-hidden="true" />
          ) : (
            <CircleAlert aria-hidden="true" />
          )}
          <h1>
            {isLoading
              ? '正在连接设备生命周期数据'
              : '设备生命周期看板暂时无法加载'}
          </h1>
          <p>
            {isLoading
              ? '正在加载…'
              : error || '未获取到设备生命周期数据，请稍后重试。'}
          </p>
          {!isLoading ? (
            <Button
              type="button"
              onClick={() =>
                void loadDashboard({
                  month: month ?? undefined,
                  refresh: true,
                })
              }
            >
              重新加载
            </Button>
          ) : null}
        </section>
      </Container>
    );
  }

  const DashboardTitle = embedded ? 'h2' : 'h1';
  return (
    <Container
      className={`equipment-lifecycle-dashboard ${embedded ? 'lifecycle-embedded' : ''}`}
      aria-label="设备生命周期看板"
      aria-busy={isLoading || isRefreshing}
    >
      <div className="lifecycle-dashboard-frame">
        <section
          className="lifecycle-dashboard-stage"
          data-screenshot-target="equipment-lifecycle-dashboard"
          data-screenshot-ready={view !== null ? 'true' : 'false'}
          data-dashboard-month={view.month}
        >
          {isRefreshing ? (
            <div className="lifecycle-loading-bar" role="status">
              <i />
              <span>正在刷新 {month || view.month} 数据</span>
            </div>
          ) : null}

          <header className="lifecycle-dashboard-header">
            <div className="lifecycle-title">
              <DashboardTitle>设备生命周期</DashboardTitle>
            </div>
            <div className="lifecycle-header-actions">
              {sourceHasWarning ? (
                <button
                  type="button"
                  className="lifecycle-source-warning"
                  role="status"
                  title={sourceWarningDetail}
                  aria-haspopup={hasMissingStatusWarning ? 'dialog' : undefined}
                  disabled={!hasMissingStatusWarning}
                  onClick={() =>
                    openDrilldown({
                      source: 'equipment',
                      title: '状态未填写设备清单',
                      description: '设备状态字段尚未填写的台账记录',
                      status: '未填写',
                    })
                  }
                >
                  <CircleAlert aria-hidden="true" />
                  <span>
                    <strong>{sourceWarningTitle}</strong>
                    {sourceWarningDetail}
                  </span>
                </button>
              ) : null}
              <label className="lifecycle-month-picker">
                <CalendarDays aria-hidden="true" />
                <span className="sr-only">统计月份</span>
                <NativeSelect
                  value={month || view.month}
                  disabled={isRefreshing}
                  onChange={(event) => {
                    const value = event.currentTarget.value;
                    setMonth(value);
                    setFilters(DEFAULT_LIFECYCLE_FILTERS);
                    setPage(1);
                    void loadDashboard({ month: value });
                  }}
                >
                  {availableMonths.map((option) => (
                    <NativeSelectOption value={option} key={option}>{option}</NativeSelectOption>
                  ))}
                </NativeSelect>
              </label>
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="lifecycle-refresh-button"
                aria-label="刷新设备生命周期数据"
                disabled={isRefreshing}
                onClick={() =>
                  void loadDashboard({
                    month: month || view.month,
                    refresh: true,
                  })
                }
              >
                <RefreshCw
                  className={isRefreshing ? 'is-spinning' : undefined}
                  aria-hidden="true"
                />
                刷新
              </Button>
            </div>
          </header>

          <LifecycleOverview view={view} open={openDrilldown} />

          <AssetLedger
            filters={
              <section className="equipment-ledger-filters lifecycle-filter-grid" aria-label="设备台账筛选">
                <FilterSelect
                  label="按楼栋查询"
                  allLabel="全部楼栋"
                  value={filters.building}
                  options={filterOptions?.buildings || []}
                  onValueChange={(value) =>
                    updateFilter(
                      'building',
                      value as LifecycleFilters['building'],
                      '楼栋筛选',
                    )
                  }
                />
                <FilterSelect
                  label="按专业查询"
                  allLabel="全部专业"
                  value={filters.specialty}
                  options={filterOptions?.specialties || []}
                  onValueChange={(value) =>
                    updateFilter(
                      'specialty',
                      value as LifecycleFilters['specialty'],
                      '专业筛选',
                    )
                  }
                />
                <FilterSelect
                  label="按管理员查询"
                  allLabel="全部管理员"
                  value={filters.manager}
                  options={filterOptions?.managers || []}
                  onValueChange={(value) =>
                    updateFilter('manager', value, '管理员筛选')
                  }
                />
                <FilterSelect
                  label="按状态查询"
                  allLabel="全部状态"
                  value={filters.status}
                  options={filterOptions?.statuses || []}
                  onValueChange={(value) =>
                    updateFilter(
                      'status',
                      value as LifecycleFilters['status'],
                      '状态筛选',
                    )
                  }
                />
                <Button type="button" variant="outline" onClick={clearFilters}>重置</Button>
              </section>
            }
            items={pagination.items}
            filteredTotal={pagination.total}
            catalogTotal={view.summary.equipmentTotal ?? view.assets.length}
            page={pagination.page}
            pageSize={pagination.pageSize}
            totalPages={pagination.totalPages}
            updatedAt={formatSuccessfulSyncTime(view.syncedAt)}
            jumpPage={jumpPage}
            onJumpPageChange={setJumpPage}
            onJump={handleJump}
            onPageChange={(nextPage) => {
              setPage(nextPage);
              setAnnouncement(`已切换到第 ${nextPage} 页`);
            }}
            onPageSizeChange={(nextPageSize) => {
              setPageSize(nextPageSize);
              setPage(1);
              setAnnouncement(`已切换为每页 ${nextPageSize} 条`);
            }}
            onClearFilters={clearFilters}
          />

          <p className="sr-only" aria-live="polite" aria-atomic="true">
            {announcement}
          </p>
        </section>
      </div>
      <LifecycleDrilldownDialog
        result={drilldownResult}
        onOpenChange={(open) => {
          if (!open) setDrilldownTarget(null);
        }}
      />
    </Container>
  );
}
