import { axiosForBackend } from '@lark-apaas/client-toolkit/utils/getAxiosForBackend';
import type { MonthlyAlarmsResponse } from '@shared/monthly-operations-alarms.interface';
import { createMonthlyQuery } from './query-cache';
import { useMonthlyQuery } from './use-monthly-query';
import { createContext, createElement, useContext, useMemo, type ReactNode } from 'react';
import { useAccess } from '@/access/AccessProvider';
import { canUsePageAction } from '../business-action-access';
import { canAccessPage } from '@/access/access-policy';
import { alarmReadScope, isAlarmReadDenied } from '../alarm-read-access';
const createAlarmQuery = () => createMonthlyQuery<MonthlyAlarmsResponse>({
  name: 'alarms',
  storage: () => undefined,
  discardOnAccessError: isAlarmReadDenied,
  fetch: async (range, refresh) =>
    (
      await axiosForBackend({
        url: '/api/bitable/monthly-operations-alarms',
        method: 'GET',
        params: { ...range, ...(refresh ? { refresh: '1' } : {}) },
        timeout: 40000,
      })
    ).data,
  validate: (d, r) =>
    d?.range?.start === r.start &&
    d.range?.end === r.end &&
    Array.isArray(d.records) &&
    (d.records.length === 0 || Array.isArray(d.records[0]?.tagIssues)) &&
    !!d.tagReview?.state &&
    ['ready', 'empty', 'stale'].includes(d.status),
  updating: (d) => d.status === 'stale' && d.message === '后台更新中',
});
const AlarmQueries = createContext<ReturnType<typeof createAlarmQuery> | null>(null);
export function AlarmReadProvider({ children }: { children: ReactNode }) {
  const access = useAccess();
  const scope = !access.isLoading && canAccessPage(access.role, '/monthly-operations', access.pagePaths) &&
    canUsePageAction(access, 'monthly_operations', 'read', true) ? alarmReadScope(access) : null;
  const query = useMemo(() => scope ? createAlarmQuery() : null, [scope]);
  return createElement(AlarmQueries.Provider, { key: scope ?? 'denied', value: query }, children);
}
export const useAlarmQuery = () => useContext(AlarmQueries);
export const useAlarms = (range: { start: string; end: string }) =>
  useMonthlyQuery(useAlarmQuery(), range);
