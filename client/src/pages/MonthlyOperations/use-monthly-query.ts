import { useCallback, useEffect, useSyncExternalStore } from 'react';
import { useAccess } from '@/access/AccessProvider';
import { createMonthlyQuery, type QueryRange, type QueryState } from './query-cache';
import { canUsePageAction } from '../business-action-access';

const denied = { key: '', data: null, loading: false, error: '当前账号无读取权限' } as const;
export function useMonthlyQuery<T>(
  query: ReturnType<typeof createMonthlyQuery<T>> | null,
  { start, end }: QueryRange,
) {
  const access = useAccess();
  const canForceRefresh = canUsePageAction(access, 'monthly_operations', 'refresh', access.role !== 'guest');
  const read = useCallback(
    (): QueryState<T> => query?.read({ start, end }) ?? denied,
    [query, start, end],
  );
  const subscribe = useCallback(
    (notify: () => void) => query?.subscribe({ start, end }, notify) ?? (() => {}),
    [query, start, end],
  );
  const state = useSyncExternalStore(subscribe, read, read);
  useEffect(() => {
    void query?.load({ start, end }, false, canForceRefresh);
  }, [query, start, end, canForceRefresh]);
  const retry = useCallback(() => {
    void query?.load({ start, end }, true, canForceRefresh);
  }, [query, start, end, canForceRefresh]);
  return { ...state, retry };
}
