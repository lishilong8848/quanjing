import { useCallback, useEffect, useRef, useState } from 'react';
import { readAuthorizedDrillRosterMonth } from '@/api/ali-drill-review';
import { indexDrillRoster } from './roster';

type RosterMonth = { status: 'ready'; entries: ReturnType<typeof indexDrillRoster> } | { status: 'error' | 'forbidden' };

export function useDrillRoster(months: readonly string[]) {
  const [results, setResults] = useState<Record<string, RosterMonth>>({});
  const [denied, setDenied] = useState(false);
  const pending = useRef(new Map<string, AbortController>());
  const cancel = useCallback(() => {
    for (const controller of pending.current.values()) controller.abort();
    pending.current.clear();
  }, []);

  useEffect(() => cancel, [cancel]);

  useEffect(() => {
    if (denied) return;
    for (const [month, controller] of pending.current) {
      if (months.includes(month)) continue;
      controller.abort();
      pending.current.delete(month);
    }
    for (const month of months) {
      if (pending.current.size >= 2) break;
      if (results[month] || pending.current.has(month)) continue;
      const controller = new AbortController();
      pending.current.set(month, controller);
      void readAuthorizedDrillRosterMonth(month, controller.signal).then(rows => ({ status: 'ready', entries: indexDrillRoster(rows) }) as const).catch((error: { response?: { status?: number } } | null) => {
        const code = error?.response?.status;
        return { status: code === 401 || code === 403 ? 'forbidden' : 'error' } as const;
      }).then(result => {
        if (controller.signal.aborted) return;
        pending.current.delete(month);
        if (result.status === 'forbidden') {
          cancel();
          setDenied(true);
          setResults({});
          return;
        }
        setResults(previous => ({ ...previous, [month]: result }));
      });
    }
  }, [months, results, denied, cancel]);

  const retry = useCallback((month: string) => setResults(previous => {
    const next = { ...previous };
    delete next[month];
    return next;
  }), []);

  const refresh = useCallback(() => {
    cancel();
    setResults({});
  }, [cancel]);

  return { results, retry, refresh, denied };
}
