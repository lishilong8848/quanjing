import { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  BellRing,
  ChevronLeft,
  ChevronRight,
  LoaderCircle,
  MapPin,
  RefreshCw,
  UserRound,
  X,
} from 'lucide-react';
import type {
  TodayOperationsAlarmDashboardResponse,
  TodayOperationsAlarmItem,
  TodayOperationsAlarmMetric,
} from '@shared/today-operations-alarm.interface';
import { alarmFollowUpRank } from '@shared/today-operations-alarm.interface';
import { getTodayOperationsAlarmDashboard } from '@/api';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';

interface AlarmDetailDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  metric: TodayOperationsAlarmMetric;
  title: string;
  building?: string;
  showFilters?: boolean;
}

const PAGE_SIZE = 20;

const shanghaiDateTimeFormatter = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
});

function formatDateTime(value: string): string {
  if (!value) return '—';
  const timestamp = Date.parse(value);
  if (!Number.isFinite(timestamp)) return value;
  return shanghaiDateTimeFormatter.format(timestamp).replace(/\//g, '-');
}

function getErrorMessage(error: unknown): string {
  if (error instanceof Error && error.message.trim()) return error.message;
  return '告警清单加载失败，请稍后重试。';
}

function getLevelBadgeClass(level: TodayOperationsAlarmItem['level']): string {
  const normalizedLevel = level.trim();
  if (['紧急', '严重', '高危'].includes(normalizedLevel)) {
    return 'border-red-200 bg-red-50 text-red-700';
  }
  if (['重要', '中危'].includes(normalizedLevel)) {
    return 'border-orange-200 bg-orange-50 text-orange-700';
  }
  if (['次要', '预警', '低危'].includes(normalizedLevel)) {
    return 'border-blue-200 bg-blue-50 text-blue-700';
  }
  return 'border-slate-200 bg-slate-50 text-slate-600';
}

function getProcessingBadgeClass(
  status: TodayOperationsAlarmItem['processingStatus'],
): string {
  if (status.trim() === '已处理') {
    return 'border-green-200 bg-green-50 text-green-700';
  }
  if (status.trim() === '处理中') {
    return 'border-blue-200 bg-blue-50 text-blue-700';
  }
  if (status.trim() === '未处理') {
    return 'border-orange-200 bg-orange-50 text-orange-700';
  }
  return 'border-slate-200 bg-slate-50 text-slate-600';
}

function getRecoveryBadgeClass(
  status: TodayOperationsAlarmItem['recoveryStatus'],
): string {
  if (status.trim() === '已恢复') {
    return 'border-green-200 bg-green-50 text-green-700';
  }
  if (status.trim() === '未恢复') {
    return 'border-orange-200 bg-orange-50 text-orange-700';
  }
  return 'border-slate-200 bg-slate-50 text-slate-600';
}

function AlarmDetailRow({
  item,
  highlightFollowUp,
}: {
  item: TodayOperationsAlarmItem;
  highlightFollowUp: boolean;
}) {
  const rank = highlightFollowUp ? alarmFollowUpRank(item) : 4;
  const highlight =
    rank === 0
      ? 'border-red-200 border-l-4 border-l-red-600 bg-red-50'
      : rank === 1
        ? 'border-slate-200 border-l-4 border-l-red-400 bg-white'
        : rank === 2
          ? 'border-slate-200 border-l-4 border-l-amber-400 bg-white'
          : 'border-slate-200 bg-white';
  const processingBadge = (
    <Badge
      variant="outline"
      className={
        highlightFollowUp && item.processingStatus.trim() === '未处理'
          ? 'border-red-200 bg-red-50 text-red-700'
          : getProcessingBadgeClass(item.processingStatus)
      }
    >
      处理：{item.processingStatus || '未设置'}
    </Badge>
  );
  const recoveryBadge = (
    <Badge
      variant="outline"
      className={getRecoveryBadgeClass(item.recoveryStatus)}
    >
      恢复：{item.recoveryStatus || '未设置'}
    </Badge>
  );
  return (
    <li
      className={`today-panorama-detail-row rounded-lg border p-4 shadow-sm ${highlight}`}
    >
      <div className="flex flex-wrap items-start gap-3">
        <div className="min-w-0 flex-1 basis-[240px]">
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant="outline" className={getLevelBadgeClass(item.level)}>
              {item.level}
            </Badge>
            <Badge
              variant="outline"
              className={
                item.expectation === 'unexpected'
                  ? 'border-orange-200 bg-orange-50 text-orange-700'
                  : item.expectation === 'expected'
                    ? 'border-green-200 bg-green-50 text-green-700'
                    : 'border-slate-200 bg-slate-50 text-slate-600'
              }
            >
              {item.expectation === 'unexpected'
                ? '预期外'
                : item.expectation === 'expected'
                  ? '预期内'
                  : '未分类'}
            </Badge>
            {processingBadge}
            {recoveryBadge}
            <span className="text-xs text-slate-500">
              {formatDateTime(item.occurredAt)}
            </span>
          </div>
          <h3 className="mt-2 text-sm font-semibold leading-6 text-slate-950 sm:text-base">
            {item.description || '未填写告警描述'}
          </h3>
          {item.handlingDescription ? (
            <p className="mt-1 whitespace-pre-wrap text-sm leading-6 text-slate-600">
              {item.handlingDescription}
            </p>
          ) : null}
        </div>

        <dl className="grid min-w-0 grow basis-[220px] gap-2 text-xs text-slate-500 sm:grid-cols-2 lg:max-w-[350px]">
          <div className="flex min-w-0 items-start gap-2">
            <MapPin
              className="mt-0.5 size-4 shrink-0 text-cyan-600"
              aria-hidden="true"
            />
            <dt className="sr-only">位置</dt>
            <dd className="leading-5">
              {[item.building, item.location].filter(Boolean).join(' · ') ||
                '位置待补充'}
            </dd>
          </div>
          <div className="flex min-w-0 items-start gap-2">
            <UserRound
              className="mt-0.5 size-4 shrink-0 text-slate-400"
              aria-hidden="true"
            />
            <dt className="sr-only">负责人</dt>
            <dd className="leading-5">{item.owner || '负责人待补充'}</dd>
          </div>
          <div className="text-slate-500 sm:col-span-2">
            {item.alarmCategory ? `类别：${item.alarmCategory}` : '类别待补充'}
            {item.acceptedAt
              ? ` · 受理：${formatDateTime(item.acceptedAt)}`
              : ''}
          </div>
        </dl>
      </div>
    </li>
  );
}

function AlarmDetailFilter({
  label,
  options,
  value,
  onChange,
}: {
  label: string;
  options: string[];
  value: string;
  onChange: (value: string) => void;
}) {
  return (
    <Select value={value} onValueChange={onChange}>
      <SelectTrigger
        aria-label={label}
        size="sm"
        className="min-w-0 max-w-full border-slate-300 bg-white text-slate-800"
      >
        <SelectValue>{value || label}</SelectValue>
      </SelectTrigger>
      <SelectContent align="end" className="z-[90] border-slate-200 bg-white text-slate-800">
        <SelectItem value="" className="data-[state=checked]:bg-blue-50">
          全部
        </SelectItem>
        {options.map((option) => (
          <SelectItem key={option} value={option} className="data-[state=checked]:bg-blue-50">
            {option}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

export function AlarmDetailDialog({
  open,
  onOpenChange,
  metric,
  title,
  building,
  showFilters = false,
}: AlarmDetailDialogProps) {
  const [selectedBuilding, setSelectedBuilding] = useState('');
  const [selectedLevel, setSelectedLevel] = useState('');
  const requestedBuilding = showFilters ? selectedBuilding || undefined : building;
  const scopeKey = JSON.stringify([
    metric,
    requestedBuilding,
    selectedLevel,
  ]);
  const [pagination, setPagination] = useState({
    scopeKey,
    page: 1,
  });
  const [reloadToken, setReloadToken] = useState(0);
  const [dashboard, setDashboard] =
    useState<TodayOperationsAlarmDashboardResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [completedRequest, setCompletedRequest] = useState<string>();
  const requestIdRef = useRef(0);
  const page = pagination.scopeKey === scopeKey ? pagination.page : 1;
  const requestKey = JSON.stringify([scopeKey, page, reloadToken]);
  const loading = open && completedRequest !== requestKey;

  const updatePage = (nextPage: number) => {
    setPagination({ scopeKey, page: nextPage });
  };

  useEffect(() => {
    if (!open) return;

    const requestId = requestIdRef.current + 1;
    requestIdRef.current = requestId;
    setError(null);
    void getTodayOperationsAlarmDashboard({
      page,
      pageSize: PAGE_SIZE,
      metric,
      building: requestedBuilding,
      level: selectedLevel || undefined,
      drilldown: showFilters,
    })
      .then((response) => {
        if (requestIdRef.current !== requestId) return;
        setDashboard(response);
      })
      .catch((requestError: unknown) => {
        if (requestIdRef.current !== requestId) return;
        setError(getErrorMessage(requestError));
      })
      .finally(() => {
        if (requestIdRef.current !== requestId) return;
        setCompletedRequest(requestKey);
      });

    return () => {
      if (requestIdRef.current === requestId) {
        requestIdRef.current += 1;
      }
    };
  }, [
    requestedBuilding,
    metric,
    open,
    page,
    reloadToken,
    selectedLevel,
    showFilters,
    requestKey,
  ]);

  const pageData = loading || error ? undefined : dashboard?.page;
  const totalPages = Math.max(1, pageData?.totalPages ?? 1);
  const currentPage = pageData?.page ?? page;
  const visibleItems = pageData?.items ?? [];
  const pageNumbers = useMemo(() => {
    const start = Math.max(1, Math.min(currentPage - 1, totalPages - 2));
    const end = Math.min(totalPages, start + 2);
    return Array.from({ length: end - start + 1 }, (_, index) => start + index);
  }, [currentPage, totalPages]);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className="today-panorama-detail-dialog today-alarm-dialog flex max-h-[min(86vh,820px)] w-[min(1220px,calc(100vw-2rem))] max-w-none flex-col gap-0 overflow-hidden border-slate-200 p-0"
        showCloseButton={false}
      >
        <DialogHeader className="relative grid grid-cols-[auto_minmax(0,1fr)] items-start gap-x-3 gap-y-2 border-b border-slate-200 bg-slate-50/80 py-4 pr-14 pl-5 text-left sm:grid-cols-[auto_minmax(0,1fr)_auto] sm:pl-6">
          <span
            className="mt-0.5 inline-flex size-10 shrink-0 items-center justify-center rounded-lg bg-blue-50 text-blue-600"
            aria-hidden="true"
          >
            <BellRing className="size-5" />
          </span>
          <div className="min-w-0 flex-1">
            <DialogTitle className="text-lg leading-6 text-slate-950">
              {title}
            </DialogTitle>
            <DialogDescription
              className={pageData ? 'mt-1 text-sm text-slate-500' : 'sr-only'}
            >
              {pageData
                ? `共 ${pageData.total} 条 · 每页 ${PAGE_SIZE} 条`
                : `${title}正在加载`}
            </DialogDescription>
          </div>
          {showFilters ? (
            <div className="col-span-2 flex min-w-0 flex-wrap items-center gap-2 sm:col-span-1 sm:self-end">
              <AlarmDetailFilter
                label="按楼栋筛选"
                options={dashboard?.options.buildings ?? []}
                value={selectedBuilding}
                onChange={(value) => {
                  setSelectedBuilding(value);
                  updatePage(1);
                }}
              />
              <AlarmDetailFilter
                label="按告警类型筛选"
                options={dashboard?.options.levels ?? []}
                value={selectedLevel}
                onChange={(value) => {
                  setSelectedLevel(value);
                  updatePage(1);
                }}
              />
            </div>
          ) : null}
          <DialogClose asChild>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              className="absolute top-3 right-3 text-slate-500"
              aria-label={`关闭${title}`}
            >
              <X aria-hidden="true" />
            </Button>
          </DialogClose>
        </DialogHeader>

        <div
          className="min-h-0 flex-1 overflow-y-auto bg-slate-50/40"
          aria-live="polite"
        >
          {loading ? (
            <div className="flex min-h-72 flex-col items-center justify-center px-6 text-center">
              <LoaderCircle
                className="size-7 animate-spin text-blue-600"
                aria-hidden="true"
              />
              <strong className="mt-4 text-sm text-slate-900">
                正在加载告警清单
              </strong>
              <span className="mt-1 text-xs text-slate-500">
                正在读取本地或服务端快照
              </span>
            </div>
          ) : error ? (
            <div className="flex min-h-72 flex-col items-center justify-center px-6 text-center">
              <span
                className="inline-flex size-12 items-center justify-center rounded-full bg-red-50 text-red-600"
                aria-hidden="true"
              >
                <AlertTriangle className="size-5" />
              </span>
              <strong className="mt-4 text-sm text-slate-900">
                告警清单加载失败
              </strong>
              <p className="mt-1 max-w-lg text-xs leading-5 text-slate-500">
                {error}
              </p>
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="mt-4"
                onClick={() => setReloadToken((current) => current + 1)}
              >
                <RefreshCw aria-hidden="true" />
                重新加载
              </Button>
            </div>
          ) : visibleItems.length > 0 ? (
            <ol
              className="space-y-3 p-4 sm:p-5"
              aria-label={`${title}，第${currentPage}页`}
            >
              {visibleItems.map((item) => (
                <AlarmDetailRow
                  key={item.id}
                  item={item}
                  highlightFollowUp={showFilters}
                />
              ))}
            </ol>
          ) : (
            <div className="flex min-h-72 flex-col items-center justify-center px-6 text-center">
              <span
                className="inline-flex size-12 items-center justify-center rounded-full bg-blue-50 text-blue-500"
                aria-hidden="true"
              >
                <BellRing className="size-5" />
              </span>
              <strong className="mt-4 text-sm text-slate-900">
                {selectedBuilding || selectedLevel ? '当前筛选暂无告警' : '当前口径暂无告警'}
              </strong>
              <p className="mt-1 text-xs text-slate-500">
                {selectedBuilding || selectedLevel ? '可以调整楼栋或告警类型重新筛选。' : '数据同步后，符合该统计口径的记录将在此显示。'}
              </p>
            </div>
          )}
        </div>

        {pageData && pageData.total > 0 ? (
          <div className="flex flex-wrap items-center justify-between gap-3 border-t border-slate-200 bg-white px-5 py-3">
            <span className="text-xs text-slate-500">
              第 {pageData.page} / {totalPages} 页 · 共 {pageData.total} 条
            </span>
            <nav className="flex items-center gap-1" aria-label="告警清单分页">
              <Button
                type="button"
                variant="outline"
                size="icon-xs"
                aria-label="上一页"
                disabled={currentPage <= 1}
                onClick={() => updatePage(Math.max(1, currentPage - 1))}
              >
                <ChevronLeft aria-hidden="true" />
              </Button>
              {pageNumbers.map((pageNumber) => (
                <Button
                  type="button"
                  key={pageNumber}
                  variant={pageNumber === currentPage ? 'default' : 'ghost'}
                  size="icon-xs"
                  aria-label={`第 ${pageNumber} 页`}
                  aria-current={pageNumber === currentPage ? 'page' : undefined}
                  onClick={() => updatePage(pageNumber)}
                >
                  {pageNumber}
                </Button>
              ))}
              <Button
                type="button"
                variant="outline"
                size="icon-xs"
                aria-label="下一页"
                disabled={currentPage >= totalPages}
                onClick={() => updatePage(Math.min(totalPages, currentPage + 1))}
              >
                <ChevronRight aria-hidden="true" />
              </Button>
            </nav>
          </div>
        ) : null}
      </DialogContent>
    </Dialog>
  );
}
