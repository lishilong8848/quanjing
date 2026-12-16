import { useEffect, useMemo, useRef, useState } from 'react';
import { ledgerPollDelay } from './opening-reads';
import { ChevronDown, History, Link2, RefreshCw, Search } from 'lucide-react';
import { Card } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import type { EquipmentHistoryState, EquipmentRepairHistory } from '@shared/equipment-history.interface';
import { getEquipmentHistoryState } from './api';
import { cachedHistory, historyCacheKey, invalidateCachedHistory } from './history-cache';
import type { LedgerCache } from './use-ledger-query';
import { RepairAssetBindingDialog } from './RepairAssetBindingDialog';
import { RepairInspectionDialog } from './RepairInspectionDialog';
import { RepairPartsEntry } from '@/repair-parts/RepairPartsEntry';
import './history.css';

const dateFormat = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});

function time(value: string | null): string {
  const instant = Date.parse(value || '');
  return Number.isFinite(instant) ? dateFormat.format(instant) : '未填写';
}

export function EquipmentHistoryCard({
  assetId,
  building,
  assetLabel,
  cache,
  snapshotId = '',
  canLinkInspection = false,
  onInspectionLinked,
}: {
  assetId: string;
  building?: string;
  assetLabel?: string;
  cache?: LedgerCache;
  snapshotId?: string;
  canLinkInspection?: boolean;
  onInspectionLinked?: () => void;
}) {
  const key = historyCacheKey(assetId, snapshotId);
  const [state, setState] = useState<EquipmentHistoryState | null>(() =>
    cachedHistory(cache, key, assetId),
  );
  const [error, setError] = useState('');
  const [retry, setRetry] = useState(0);
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState('');
  const [linking, setLinking] = useState<EquipmentRepairHistory | null>(null);
  const [binding, setBinding] = useState(false);
  const forceRefresh = useRef(false);
  const returnFocus = useRef<HTMLButtonElement | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const current = state?.assetId === assetId ? state : null;
  const readyToEdit = canLinkInspection && current?.status === 'ready' && !loading && !current.stale && !error;
  useEffect(() => {
    setSearch('');
    setLinking(null);
    setBinding(false);
  }, [assetId]);
  useEffect(() => {
    const cached = retry === 0 ? cachedHistory(cache, key, assetId) : null;
    if (cached) setState(cached);
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const started = Date.now();
    setLoading(true);
    setError('');
    async function read(refresh: boolean) {
      try {
        const next = await getEquipmentHistoryState(
          assetId,
          refresh,
          controller.signal,
        );
        if (controller.signal.aborted) return;
        if (next.status === 'ready') setState(next);
        if (next.status === 'ready' && !next.refreshing) {
          cache?.set(key, { value: next, at: Date.now() });
          if (cache && cache.size > 60)
            cache.delete(cache.keys().next().value!);
        }
        setLoading(next.refreshing || next.status === 'loading');
        if (next.status === 'error') {
          setError(next.error || '机历信息读取失败，请重试');
          return;
        }
        if (next.refreshing || next.status === 'loading') {
          if (Date.now() - started >= 90000) {
            setLoading(false);
            setError('读取超时，请重试');
          } else
            timer = setTimeout(() => {
              void read(false);
            }, ledgerPollDelay(Date.now() - started, next.status === 'ready' || !!cached, 1500));
        }
      } catch {
        if (!controller.signal.aborted) {
          const previous = cachedHistory(cache, key, assetId);
          const entry = cache?.get(key);
          if (previous && entry)
            cache?.set(key, {
              ...entry,
              value: {
                ...previous,
                stale: true,
                error: '机历信息读取失败，请重试',
              },
            });
          setLoading(false);
          setError('机历信息读取失败，请重试');
        }
      }
    }
    const refresh = forceRefresh.current;
    forceRefresh.current = false;
    void read(refresh);
    return () => {
      controller.abort();
      if (timer) clearTimeout(timer);
    };
  }, [assetId, retry, cache, key]);
  const refreshAfterLink = (repair: EquipmentRepairHistory, assetIds?: readonly string[]) => {
    // A linked inspection changes the shared repair and all its related equipment histories.
    invalidateCachedHistory(cache, assetIds);
    setState((previous) => {
      if (previous?.assetId !== assetId) return previous;
      const items = previous.items.some((item) => item.id === repair.id)
        ? previous.items.map((item) => item.id === repair.id ? repair : item)
        : [repair, ...previous.items];
      items.sort((a, b) => (b.faultAt || b.startedAt || '').localeCompare(a.faultAt || a.startedAt || '') ||
        b.repairNumber.localeCompare(a.repairNumber));
      return { ...previous, items };
    });
    setRetry((n) => n + 1);
    onInspectionLinked?.();
  };
  const restoreFocus = () => {
    const button = returnFocus.current;
    (button?.isConnected && !button.disabled ? button : heading.current)?.focus({ preventScroll: true });
  };
  const items = useMemo(() => {
    const query = search.trim().normalize('NFKC').toLocaleLowerCase();
    return (current?.items || []).filter(
      (item) =>
        !query ||
        [
          item.repairNumber,
          item.fault,
          item.cause,
          item.result,
          item.status,
          item.needsClosure ? '待结案 有结束时间但未结案' : '',
          item.parts,
          item.actions,
          ...(item.inspections || []).map((inspection) => inspection.title),
        ]
          .join(' ')
          .normalize('NFKC')
          .toLocaleLowerCase()
          .includes(query),
    );
  }, [current, search]);
  return (
    <Card
      className="equipment-history-card"
      aria-label="机历信息"
      aria-busy={loading}
    >
      <header className="equipment-history-heading">
        <h3 ref={heading} tabIndex={-1}>
          <History aria-hidden="true" />
          机历信息
          {current?.status === 'ready' ? (
            <span>{current.items.length}</span>
          ) : null}
        </h3>
        <div className="equipment-history-heading-actions">
          {canLinkInspection ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              aria-haspopup="dialog"
              onClick={(event) => {
                returnFocus.current = event.currentTarget;
                setBinding(true);
              }}
            >
              <Link2 aria-hidden="true" /> 关联已有维修单
            </Button>
          ) : null}
          <Button
            variant="ghost"
            size="sm"
            aria-label={error ? '重试读取机历信息' : '刷新机历信息'}
            disabled={loading}
            onClick={() => {
              forceRefresh.current = true;
              setRetry((n) => n + 1);
            }}
          >
            <RefreshCw aria-hidden="true" />
            {error ? '重试' : '刷新'}
          </Button>
        </div>
      </header>
      {error ? (
        <p className="equipment-history-message" role="alert">
          {error}
        </p>
      ) : null}
      {current?.stale ? (
        <p className="equipment-history-message" role="status">
          {current.error || '维修记录待更新'}
        </p>
      ) : null}
      {loading ? (
        <p className="equipment-history-message" role="status">
          正在读取机历信息…
        </p>
      ) : null}
      {current?.status === 'ready' ? (
        <>
          {current.items.length > 0 ? (
            <div className="equipment-history-search">
              <Search aria-hidden="true" />
              <Input
                aria-label="搜索机历信息"
                placeholder="搜索维修单、故障、检修通告"
                value={search}
                onChange={(event) => setSearch(event.target.value)}
              />
            </div>
          ) : null}
          {items.length ? (
            <ol className="equipment-history-list">
              {items.map((item) => (
                <li key={item.id}>
                  <details>
                    <summary>
                      <div className="equipment-history-row">
                        <span className="equipment-history-number">
                          {item.repairNumber || '维修记录'}
                        </span>
                        <span
                          className={'equipment-history-status ' + (item.needsClosure ? 'is-closure' : item.status === '维修完成' ? 'is-completed' : '')}
                        >
                          {item.needsClosure ? '待结案' : item.status}
                        </span>
                        {item.inspectionIds?.length ? (
                          <span className="equipment-inspection-tag">{item.inspectionIds.length} 条检修</span>
                        ) : null}
                        <ChevronDown
                          className="equipment-history-toggle"
                          aria-hidden="true"
                        />
                      </div>
                      <p className="equipment-history-fault">
                        {item.fault || '故障现象未填写'}
                      </p>
                      <span className="equipment-history-date">
                        故障时间 {time(item.faultAt)}
                      </span>
                      {item.needsClosure && (
                        <span className="equipment-history-date">
                          有结束时间但未结案 · 当前流程 {item.status}
                        </span>
                      )}
                    </summary>
                    <dl>
                      {Object.entries({
                        故障现象: item.fault,
                        维修原因: item.cause,
                        处理记录: item.result,
                        更换备件: item.parts,
                        后续措施: item.actions,
                        维修开始: time(item.startedAt),
                        维修结束: time(item.endedAt),
                      }).map(([label, value]) => (
                        <div key={label}>
                          <dt>{label}</dt>
                          <dd>{value || '未填写'}</dd>
                        </div>
                      ))}
                    </dl>
                    {building && <RepairPartsEntry buildingName={building} repairId={item.id} title={item.repairNumber || item.fault} />}
                  </details>
                  {item.inspections?.length ? (
                    <ul className="equipment-history-inspections" aria-label="已关联检修通告">
                      {item.inspections.map((inspection) => (
                        <li key={inspection.id}>
                          <div className="equipment-history-inspection-heading">
                            <strong>{inspection.title}</strong>
                            <span className="equipment-inspection-tag">已结束</span>
                          </div>
                          <div className="equipment-history-date">
                            <span>检修开始 <time dateTime={inspection.startedAt}>{time(inspection.startedAt)}</time></span>
                            <span>检修结束 <time dateTime={inspection.endedAt}>{time(inspection.endedAt)}</time></span>
                          </div>
                        </li>
                      ))}
                    </ul>
                  ) : null}
                  {readyToEdit &&
                    ['未开始', '维修中', '维修完成'].includes(item.status) ? (
                    <div className="equipment-history-actions">
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        aria-haspopup="dialog"
                        onClick={(event) => {
                          returnFocus.current = event.currentTarget;
                          setLinking(item);
                        }}
                      >
                        <Link2 aria-hidden="true" />
                        {item.inspectionIds?.length ? '继续关联检修' : '关联检修'}
                      </Button>
                    </div>
                  ) : null}
                </li>
              ))}
            </ol>
          ) : (
            <p className="equipment-history-message">
              {search ? '未找到匹配的维修记录' : '暂无已关联维修记录'}
            </p>
          )}
        </>
      ) : null}
      {canLinkInspection && binding ? (
        <RepairAssetBindingDialog
          key={assetId}
          assetId={assetId}
          open={binding}
          onOpenChange={(open) => {
            setBinding(open);
            if (!open) requestAnimationFrame(restoreFocus);
          }}
          onBound={refreshAfterLink}
        />
      ) : null}
      {canLinkInspection && linking ? (
        <RepairInspectionDialog
          key={linking.id}
          assetId={assetId}
          assetLabel={assetLabel}
          repair={linking}
          onClose={() => setLinking(null)}
          onLinked={refreshAfterLink}
          onRestoreFocus={restoreFocus}
        />
      ) : null}
    </Card>
  );
}
