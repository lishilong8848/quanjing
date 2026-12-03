import type { PurchaseInventoryRequestItem, PurchaseInventoryResponse } from '@shared/purchase-inventory.interface';
import { createEmptyPurchaseInventoryDashboard, replacePurchaseApplicationOverlay } from './logic';

export type DashboardRefreshMode = boolean | 'active';
type ReadDashboard = (mode: DashboardRefreshMode) => Promise<PurchaseInventoryResponse>;

const REVISIT_SNAPSHOT_MAX_AGE_MS = 5 * 60 * 1000;

export function reconcileDashboardApplications(
  pending: Map<string, PurchaseInventoryRequestItem[]>,
  observed: PurchaseInventoryRequestItem[],
) {
  if (!pending.size) return;
  const observedIds = new Set(observed.flatMap(item =>
    [item.recordId, item.submissionRecordId, item.executionRecordId].filter(Boolean)));
  const observedLines = new Set(observed.filter(item => item.clientMutationId && item.clientLineId)
    .map(item => JSON.stringify([item.clientMutationId, item.clientLineId])));
  for (const [mutationId, items] of pending) {
    const remaining = items.filter(item =>
      !observedLines.has(JSON.stringify([mutationId, item.clientLineId])) &&
      (item.pendingSync || ![item.recordId, item.submissionRecordId, item.executionRecordId].some(id => id && observedIds.has(id))));
    if (!remaining.length) pending.delete(mutationId);
    else if (remaining.length !== items.length) pending.set(mutationId, remaining);
  }
}

export function purchaseDashboardReadFailure(error: unknown) {
  const status = (error as { response?: { status?: number } })?.response?.status;
  if (status === 403) return { denied: true, message: '当前账号没有读取采购数据的权限。' };
  if (status === 401) return { denied: true, message: '登录状态已失效，请重新登录。' };
  return { denied: false, message: '采购数据读取失败，请检查网络或飞书数据源后重试。' };
}

export function createPurchaseDashboardReadCache(readDashboard: ReadDashboard) {
  let active: {
    identity: string;
    scope: ReturnType<typeof createScope>;
  } | undefined;

  function createScope() {
    let latestRequestAt = -Infinity;
    let requestSequence = 0;
    let snapshot: { response: PurchaseInventoryResponse; receivedAt: number } | undefined;
    const requests = new Map<DashboardRefreshMode, Promise<PurchaseInventoryResponse>>();
    const pendingApplications = new Map<string, PurchaseInventoryRequestItem[]>();

    const scope = {
      pendingApplications,
      readError: null as string | null,
      hasInFlight: () => requests.size > 0,
      recentSnapshot() {
        const baseline = snapshot && Date.now() - snapshot.receivedAt < REVISIT_SNAPSHOT_MAX_AGE_MS
          ? snapshot.response
          : null;
        if (!pendingApplications.size) return baseline;
        return replacePurchaseApplicationOverlay(baseline ?? createEmptyPurchaseInventoryDashboard(),
          [...pendingApplications.values()].flat(), 'server');
      },
      shouldRefresh(interval: number) {
        return requests.size === 0 && Date.now() - latestRequestAt >= interval;
      },
      invalidate(keepSnapshot = false) {
        if (!keepSnapshot) snapshot = undefined;
        latestRequestAt = -Infinity;
        requestSequence += 1;
        requests.clear();
      },
      read(mode: DashboardRefreshMode) {
        const existing = requests.get(mode) ??
          (mode === false ? requests.get(true) ?? requests.get('active') : undefined);
        if (existing) return existing;

        const sequence = ++requestSequence;
        latestRequestAt = Date.now();
        const request = readDashboard(mode).then((response) => {
          if (sequence === requestSequence && active?.scope === scope) {
            const complete = response.refreshState !== 'partial' && response.refreshState !== 'stale' && !response.refreshPending;
            scope.readError = complete ? null : response.refreshError ||
              (response.refreshPending ? scope.readError : '采购数据暂未完全同步，当前显示最近一次可用结果。');
            if (!response.refreshPending && pendingApplications.size) reconcileDashboardApplications(pendingApplications, response.requests);
            if (complete || !snapshot || Date.now() - snapshot.receivedAt >= REVISIT_SNAPSHOT_MAX_AGE_MS) {
              snapshot = { response, receivedAt: Date.now() };
            }
          }
          return response;
        }).catch((error: unknown) => {
          if (sequence === requestSequence && active?.scope === scope) {
            const failure = purchaseDashboardReadFailure(error);
            if (failure.denied) {
              snapshot = undefined;
              pendingApplications.clear();
            }
            scope.readError = failure.message;
          }
          throw error;
        }).finally(() => {
          if (requests.get(mode) === request) requests.delete(mode);
        });
        requests.set(mode, request);
        return request;
      },
    };
    return scope;
  }

  return {
    current(identity: string | null) {
      return identity && active?.identity === identity ? active.scope : undefined;
    },
    recentSnapshot(identity: string | null) {
      return identity && active?.identity === identity ? active.scope.recentSnapshot() : null;
    },
    activate(identity: string | null) {
      if (identity && active?.identity === identity) return active.scope;
      active?.scope.invalidate();
      active?.scope.pendingApplications.clear();
      active = identity ? { identity, scope: createScope() } : undefined;
      return active?.scope;
    },
  };
}
