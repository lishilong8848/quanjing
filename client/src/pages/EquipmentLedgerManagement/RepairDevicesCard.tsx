import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ArrowUpRight, CheckCheck, ClipboardList, Clock3, Wrench } from 'lucide-react';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import {
  NativeSelect,
  NativeSelectOption,
} from '@/components/ui/native-select';
import type { LedgerAsset } from '@shared/equipment-ledger.interface';
import type { EquipmentHistoryDevicesState } from '@shared/equipment-history.interface';
import { classifyLedgerAsset } from '@shared/equipment-ledger-classification';
import { formatUpdatedAt } from '../EquipmentLifecycleDashboard/model';
import { getEquipmentHistoryDevices } from './api';
import { ledgerPollDelay, type LedgerOpeningReads } from './opening-reads';
import { useLedgerQuery, type LedgerCache } from './use-ledger-query';
import {
  formatRepairFaultDate,
  getRepairDeviceView,
  getRepairDevicePage,
  REPAIR_CLOSURE_LABEL,
  type RepairDeviceStatus,
} from './repair-device-view';
import './repair-devices.css';
import { createRepairDialogFocus } from './repair-dialog-focus';

const REPAIR_REVALIDATE_MS = 60_000;
const REPAIR_POLL_MS = 1_500;
const REPAIR_WAIT_MS = 90_000;

export function RepairDevicesCard({
  opening,
  cache,
  building,
  onAsset,
  revision = 0,
}: {
  opening?: LedgerOpeningReads | null;
  cache: LedgerCache;
  building: string;
  onAsset: (asset: LedgerAsset) => void;
  revision?: number;
}) {
  const forceRefresh = useRef(false);
  const query = useLedgerQuery<EquipmentHistoryDevicesState>(
    cache,
    'repair-devices',
    (signal) => {
      const refresh = forceRefresh.current;
      forceRefresh.current = false;
      return opening ? opening.devices(refresh, signal) : getEquipmentHistoryDevices(refresh, signal);
    },
  );
  const started = useRef(Date.now());
  const [expired, setExpired] = useState(false);
  const retry = query.retry;
  const beginRefresh = useCallback(
    (force: boolean) => {
      forceRefresh.current = force;
      started.current = Date.now();
      setExpired(false);
      retry();
    },
    [retry],
  );
  const lastRevision = useRef(revision);
  useEffect(() => {
    if (lastRevision.current === revision) return;
    lastRevision.current = revision;
    beginRefresh(false);
  }, [revision, beginRefresh]);
  const refreshing = Boolean(
    query.data?.refreshing || query.data?.status === 'loading',
  );
  useEffect(() => {
    if (query.loading) return;
    const polling = refreshing && !expired && !query.error;
    if (polling && Date.now() - started.current >= REPAIR_WAIT_MS) {
      setExpired(true);
      return;
    }
    const check = () => {
      if (document.hidden) return;
      clearTimeout(timer);
      if (!polling) {
        beginRefresh(false);
      } else if (Date.now() - started.current >= REPAIR_WAIT_MS) {
        setExpired(true);
      } else {
        retry();
      }
    };
    const timer = setTimeout(
      check,
      polling
        ? ledgerPollDelay(Date.now() - started.current, query.data?.status === 'ready', REPAIR_POLL_MS)
        : REPAIR_REVALIDATE_MS,
    );
    document.addEventListener('visibilitychange', check);
    return () => {
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', check);
    };
  }, [beginRefresh, expired, query.data?.status, query.error, query.loading, refreshing, retry]);
  const [open, setOpen] = useState(false);
  const searchInput = useRef<HTMLInputElement>(null);
  const deviceList = useRef<HTMLDivElement>(null);
  const returnFocus = useRef<HTMLButtonElement | null>(null);
  const deferredFocus = useMemo(() => createRepairDialogFocus(), []);
  useEffect(() => () => deferredFocus.cancel(), [deferredFocus]);
  const changeOpen = useCallback(
    (nextOpen: boolean) => {
      if (!nextOpen) deferredFocus.cancel();
      setOpen(nextOpen);
    },
    [deferredFocus],
  );
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(1);
  const [floor, setFloor] = useState('');
  const [family, setFamily] = useState('');
  const [status, setStatus] = useState<RepairDeviceStatus>('completed');
  const devices = useMemo(
    () =>
      (query.data?.devices || []).filter(
        (d) => !building || d.asset.building === building,
      ),
    [query.data, building],
  );
  const repairCounts = query.data?.repairCounts;
  const counts = building ? repairCounts?.byBuilding[building] : repairCounts?.all;
  const completed = counts?.completed ?? devices.reduce((n, d) => n + d.completed, 0);
  const pending = counts?.pending ?? devices.reduce((n, d) => n + d.pending, 0);
  const needsClosure = counts?.needsClosure ?? devices.reduce((n, d) => n + (d.needsClosure ?? 0), 0);
  const hasClosureCounts = repairCounts?.all.needsClosure !== undefined || devices.some((d) => d.needsClosure !== undefined);
  const associationIssues = !building ? query.data?.associationIssues : undefined;
  const ready = query.data?.status === 'ready';
  const updatedAt = query.data?.updatedAt;
  const error =
    query.error ||
    query.data?.error ||
    (expired ? '维修设备更新超时，请重试' : '');
  const { groups, deviceCount, recordCount } = useMemo(
    () => getRepairDeviceView(devices, { floor, family, search, status }),
    [devices, floor, family, search, status],
  );
  const paged = useMemo(() => getRepairDevicePage(groups, page), [groups, page]);
  const deviceTable = useMemo(
    () => (
      <Table className="equipment-repair-table" aria-label="维修设备清单">
        <TableHeader>
          <TableRow>
            <TableHead>设备 / 编号</TableHead>
            <TableHead>楼栋 / 种类</TableHead>
            <TableHead className="equipment-repair-desktop-column">
              品牌 / 型号
            </TableHead>
            <TableHead className="equipment-repair-desktop-column">
              最近故障
            </TableHead>
            <TableHead className="equipment-repair-desktop-column">
              故障摘要
            </TableHead>
            <TableHead>维修记录</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {paged.groups
            .flatMap(([, rows]) => rows)
            .map((device) => {
              const kind = classifyLedgerAsset(device.asset).family;
              const date = formatRepairFaultDate(device.lastFaultAt);
              const brandModel =
                [device.asset.brand, device.asset.model]
                  .filter((value) => value && value !== '未填写')
                  .join(' · ') || '—';
              const fault = device.latestFault || '故障现象未填写';
              return (
                <TableRow key={device.asset.id}>
                  <TableCell>
                    <button
                      type="button"
                      className="equipment-repair-device-link"
                      aria-label={`查看${device.asset.name} ${device.asset.sourceCode || device.asset.code}的机历`}
                      onClick={() => {
                        returnFocus.current = null;
                        changeOpen(false);
                        onAsset(device.asset);
                      }}
                    >
                      <span className="equipment-repair-device-name">
                        <strong>{device.asset.name}</strong>
                        <span>
                          {device.asset.sourceCode || device.asset.code}
                        </span>
                      </span>
                      <ArrowUpRight aria-hidden="true" />
                    </button>
                    <span className="equipment-repair-mobile-detail">
                      {brandModel} · {date}
                    </span>
                    <span className="equipment-repair-mobile-detail equipment-repair-device-fault">
                      {fault}
                    </span>
                  </TableCell>
                  <TableCell>
                    <span className="equipment-repair-device-group">
                      <strong>{device.asset.building}</strong>
                      <span>{kind}</span>
                      {device.asset.quantity > 1 && (
                        <span>台账数量 {device.asset.quantity}</span>
                      )}
                    </span>
                  </TableCell>
                  <TableCell className="equipment-repair-desktop-column">
                    <span
                      className="equipment-repair-device-fault"
                      title={brandModel}
                    >
                      {brandModel}
                    </span>
                  </TableCell>
                  <TableCell className="equipment-repair-desktop-column">
                    <time dateTime={device.lastFaultAt || undefined}>
                      {date}
                    </time>
                  </TableCell>
                  <TableCell className="equipment-repair-desktop-column">
                    <span
                      className="equipment-repair-device-fault"
                      title={fault}
                    >
                      {fault}
                    </span>
                  </TableCell>
                  <TableCell>
                    <span className="equipment-repair-device-status">
                      <span>共 {device.count} 条</span>
                      <span className="is-completed">
                        完成 {device.completed}
                      </span>
                      {device.pending ? (
                        <span className="is-pending">
                          待维修 {device.pending}
                        </span>
                      ) : null}
                      {device.needsClosure ? (
                        <span className="is-closure">
                          待结案 {device.needsClosure}
                        </span>
                      ) : null}
                    </span>
                  </TableCell>
                </TableRow>
              );
            })}
        </TableBody>
      </Table>
    ),
    [paged, changeOpen, onAsset],
  );

  useEffect(() => {
    if (deviceList.current) deviceList.current.scrollTop = 0;
  }, [paged.page, floor, family, status, search]);
  const openDetails = (
    nextStatus: RepairDeviceStatus,
    trigger: HTMLButtonElement,
  ) => {
    returnFocus.current = trigger;
    setSearch('');
    setPage(1);
    setFamily('');
    setFloor(building);
    setStatus(nextStatus);
    setOpen(true);
  };
  const reset = () => beginRefresh(true);
  return (
    <>
      <Card className="equipment-repair-card" data-slot="card">
        <CardHeader data-slot="card-header">
          <CardTitle data-slot="card-title">
            <Wrench aria-hidden="true" />
            维修设备
          </CardTitle>
          <Button
            variant="ghost"
            size="sm"
            onClick={(event) => openDetails('all', event.currentTarget)}
            aria-haspopup="dialog"
          >
            查看设备
            <ArrowUpRight aria-hidden="true" />
          </Button>
        </CardHeader>
        <CardContent data-slot="card-content">
          <div className={'equipment-repair-totals' + (hasClosureCounts ? ' has-closure-count' : '')}>
            <Button
              variant="ghost"
              className="equipment-repair-stat is-all"
              disabled={!ready}
              aria-haspopup="dialog"
              aria-label={'查看全部维修设备，共' + (ready ? devices.length : '—') + '条设备台账'}
              onClick={(event) => openDetails('all', event.currentTarget)}
            >
              <Wrench aria-hidden="true" />
              <span>有维修记录设备</span>
              <strong>
                {ready ? devices.length : '—'}
                <small>条台账</small>
              </strong>
              <ArrowUpRight
                className="equipment-repair-stat-arrow"
                aria-hidden="true"
              />
            </Button>
            <Button
              variant="ghost"
              className="equipment-repair-stat is-completed"
              disabled={!ready}
              aria-haspopup="dialog"
              aria-label={`查看已完成维修，共${ready ? completed : '—'}条`}
              onClick={(event) => openDetails('completed', event.currentTarget)}
            >
              <CheckCheck aria-hidden="true" />
              <span>已完成维修</span>
              <strong>
                {ready ? completed : '—'}
                <small>条</small>
              </strong>
              <ArrowUpRight
                className="equipment-repair-stat-arrow"
                aria-hidden="true"
              />
            </Button>
            <Button
              variant="ghost"
              className="equipment-repair-stat is-pending"
              disabled={!ready}
              aria-haspopup="dialog"
              aria-label={`查看待维修记录，共${ready ? pending : '—'}条`}
              onClick={(event) => openDetails('pending', event.currentTarget)}
            >
              <Clock3 aria-hidden="true" />
              <span>待维修记录</span>
              <strong>
                {ready ? pending : '—'}
                <small>条</small>
              </strong>
              <ArrowUpRight
                className="equipment-repair-stat-arrow"
                aria-hidden="true"
              />
            </Button>
            {hasClosureCounts && (
              <Button
                variant="ghost"
                className="equipment-repair-stat is-closure"
                disabled={!ready}
                aria-haspopup="dialog"
                aria-label={REPAIR_CLOSURE_LABEL + '，共' + (ready ? needsClosure : '—') + '条'}
                onClick={(event) => openDetails('needsClosure', event.currentTarget)}
              >
                <ClipboardList aria-hidden="true" />
                <span>待结案记录</span>
                <strong>{ready ? needsClosure : '—'}<small>条</small></strong>
                <ArrowUpRight className="equipment-repair-stat-arrow" aria-hidden="true" />
              </Button>
            )}
          </div>
          {ready && associationIssues && associationIssues.total > 0 ? (
            <details className="equipment-repair-association-issues">
              <summary>已填设备 ID 但未进入机历 · {associationIssues.total} 条</summary>
              <dl>
                {Object.entries(associationIssues.byReason).map(([reason, total]) => (
                  <div key={reason}><dt>{reason}</dt><dd>{total} 条</dd></div>
                ))}
              </dl>
            </details>
          ) : null}
          {error ? (
            <p role="alert">
              {error}
              <Button variant="ghost" size="sm" onClick={reset}>
                重试
              </Button>
            </p>
          ) : !ready ? (
            <p role="status">正在读取维修设备…</p>
          ) : refreshing || query.loading || query.data?.stale ? (
            <p role="status">
              {refreshing || query.loading
                ? '正在更新维修记录。'
                : '当前展示最近成功读取的维修记录。'}
            </p>
          ) : null}
          {ready && updatedAt && (
            <p>最近同步 {formatUpdatedAt(updatedAt)}</p>
          )}
        </CardContent>
      </Card>
      <Dialog open={open} onOpenChange={changeOpen}>
        <DialogContent
          showCloseButton={false}
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            deferredFocus.schedule(() => searchInput.current);
          }}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            if (returnFocus.current?.isConnected)
              returnFocus.current.focus({ preventScroll: true });
          }}
          className="equipment-ledger-dialog equipment-repair-dialog sm:max-w-4xl"
        >
          <DialogHeader>
            <DialogTitle>维修设备</DialogTitle>
            <DialogDescription className="sr-only">
              按楼栋、设备种类和维修状态筛选设备，查看机历
            </DialogDescription>
          </DialogHeader>
          <div className="equipment-repair-filters">
            <Input
              ref={searchInput}
              aria-label="搜索维修设备"
              placeholder="搜索设备、编号、品牌或故障"
              value={search}
              onChange={(event) => {
                setSearch(event.target.value.slice(0, 200));
                setPage(1);
              }}
            />
            <NativeSelect
              aria-label="维修设备楼栋"
              value={floor}
              onChange={(e) => {
                setFloor(e.target.value);
                setPage(1);
              }}
            >
              <NativeSelectOption value="">全部楼栋</NativeSelectOption>
              {[...new Set(devices.map((d) => d.asset.building))]
                .sort()
                .map((b) => (
                  <NativeSelectOption key={b} value={b}>
                    {b}
                  </NativeSelectOption>
                ))}
            </NativeSelect>
            <NativeSelect
              aria-label="维修设备种类"
              value={family}
              onChange={(e) => {
                setFamily(e.target.value);
                setPage(1);
              }}
            >
              <NativeSelectOption value="">全部种类</NativeSelectOption>
              {[
                ...new Set(
                  devices.map((d) => classifyLedgerAsset(d.asset).family),
                ),
              ]
                .sort()
                .map((f) => (
                  <NativeSelectOption key={f} value={f}>
                    {f}
                  </NativeSelectOption>
                ))}
            </NativeSelect>
            <NativeSelect
              aria-label="维修记录状态"
              value={status}
              onChange={(e) => {
                const value = e.target.value;
                if (
                  value === 'all' ||
                  value === 'completed' ||
                  value === 'pending' ||
                  value === 'needsClosure'
                ) {
                  setStatus(value);
                  setPage(1);
                }
              }}
            >
              <NativeSelectOption value="completed">已维修</NativeSelectOption>
              <NativeSelectOption value="pending">待维修</NativeSelectOption>
              {(hasClosureCounts || status === 'needsClosure') && (
                <NativeSelectOption value="needsClosure">待结案</NativeSelectOption>
              )}
              <NativeSelectOption value="all">全部记录</NativeSelectOption>
            </NativeSelect>
          </div>
          {ready ? (
            <>
              {status === 'needsClosure' && (
                <p className="equipment-repair-result-count">{REPAIR_CLOSURE_LABEL}，不计入待维修。</p>
              )}
              <p className="equipment-repair-result-count">
                <strong>{deviceCount}</strong>条设备台账
                <span>·</span>
                <strong>{recordCount}</strong>条设备机历
              </p>
            </>
          ) : null}
          <div ref={deviceList} className="equipment-repair-device-list">
            {error ? (
              <p role="alert">
                {error}
                <Button variant="outline" onClick={reset}>
                  重试
                </Button>
              </p>
            ) : null}
            {!ready ? (
              error ? null : (
                <p role="status">正在读取维修设备…</p>
              )
            ) : groups.length ? (
              deviceTable
            ) : (
              <p className="equipment-ledger-empty">暂无匹配设备</p>
            )}
          </div>
          <div className="equipment-ledger-dialog-footer">
            {paged.pageCount > 1 ? (
              <nav
                aria-label="维修设备分页"
                className="equipment-repair-pagination"
              >
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={paged.page === 1}
                  onClick={() => setPage(paged.page - 1)}
                >
                  上一页
                </Button>
                <span aria-live="polite">
                  {paged.page} / {paged.pageCount}
                </span>
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={paged.page === paged.pageCount}
                  onClick={() => setPage(paged.page + 1)}
                >
                  下一页
                </Button>
              </nav>
            ) : null}
            <Button variant="outline" onClick={() => changeOpen(false)}>
              关闭
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    </>
  );
}
