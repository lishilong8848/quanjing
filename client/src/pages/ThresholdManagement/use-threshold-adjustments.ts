import { useCallback, useEffect, useRef, useState } from 'react';
import { axiosForBackend } from '@lark-apaas/client-toolkit/utils/getAxiosForBackend';
import type {
  ThresholdAdjustment,
  ThresholdAdjustmentContext,
  ThresholdAdjustmentInput,
  ThresholdBatchInput,
  ThresholdBatchResult,
} from '@shared/threshold-adjustment.interface';
import type { ThresholdRecord } from '@shared/threshold-management.interface';
import { thresholdError } from './api';
import { validateBatchReceipt } from './batch-model';
import { watchAdjustmentHistory } from './adjustment-history';
import { isAlarmReadDenied } from '../alarm-read-access';

export function useThresholdAdjustments(
  identity: string,
  onApplied: (records: ThresholdRecord[]) => void,
  enabled = true,
  canReadContext = true,
) {
  const [context, setContext] = useState<ThresholdAdjustmentContext>({
    engineers: [],
    roles: [],
  });
  const [records, setRecords] = useState<ThresholdAdjustment[]>([]);
  const [error, setError] = useState('');
  const applied = useRef(new Map<string, number>());
  const epoch = useRef(0);
  const historyRead = useRef(0);
  const lastHistoryRead = useRef(0);
  const mounted = useRef(true);
  const active = useRef(false);
  const contextRequest = useRef<AbortController | null>(null);
  const merge = useCallback(
    (values: ThresholdAdjustment[], fullList = false) => {
      setRecords((previous) => {
        const visible = fullList ? new Set(values.map((a) => a.id)) : null;
        const next = new Map(previous.filter((a) => !visible || visible.has(a.id)).map((a) => [a.id, a]));
        for (const value of values)
          if (
            !next.has(value.id) ||
            next.get(value.id)!.revision <= value.revision
          )
            next.set(value.id, value);
        return [...next.values()].sort((a, b) =>
          b.submittedAt.localeCompare(a.submittedAt),
        );
      });
      const updates: ThresholdRecord[] = [];
      for (const a of values)
        if (
          a.state === 'completed' &&
          a.appliedRecord &&
          (applied.current.get(a.id) || 0) < a.appliedRecord.version
        ) {
          applied.current.set(a.id, a.appliedRecord.version);
          updates.push(a.appliedRecord);
        }
      if (updates.length) onApplied(updates);
    },
    [onApplied],
  );
  const refreshContext = useCallback(async () => {
    if (contextRequest.current) return;
    const controller = new AbortController();
    contextRequest.current = controller;
    const started = epoch.current;
    try {
      const { data } = await axiosForBackend({
        url: '/api/threshold-management/adjustments/context',
        method: 'GET',
        signal: controller.signal,
        timeout: 10000,
      });
      if (mounted.current && started === epoch.current) setContext(data);
    } catch (cause) {
      if (mounted.current && started === epoch.current)
        setContext({ engineers: [], roles: [], error: thresholdError(cause) });
    } finally {
      if (contextRequest.current === controller) contextRequest.current = null;
    }
  }, []);
  const refresh = useCallback(
    async (signal?: AbortSignal) => {
      const started = epoch.current;
      const sequence = ++historyRead.current;
      try {
        const { data } = await axiosForBackend({
          url: '/api/threshold-management/adjustments',
          method: 'GET',
          signal,
          timeout: 10000,
        });
        if (!Array.isArray(data)) throw new Error('调整记录返回异常');
        if (!signal?.aborted && mounted.current && started === epoch.current && sequence > lastHistoryRead.current) {
          lastHistoryRead.current = sequence;
          merge(data, true);
          setError('');
        }
      } catch (cause) {
        if (!signal?.aborted && mounted.current && started === epoch.current && sequence > lastHistoryRead.current) {
          lastHistoryRead.current = sequence;
          if (isAlarmReadDenied(cause)) setRecords([]);
          setError(thresholdError(cause));
        }
      }
    },
    [merge],
  );
  useEffect(() => {
    mounted.current = enabled;
    epoch.current++;
    setRecords([]);
    setContext({ engineers: [], roles: [] });
    setError('');
    applied.current.clear();
    if (!enabled) return;
    const stop = watchAdjustmentHistory(refresh, () => active.current, canReadContext ? refreshContext : undefined);
    return () => {
      mounted.current = false;
      stop();
      contextRequest.current?.abort();
      contextRequest.current = null;
    };
  }, [identity, refresh, refreshContext, enabled, canReadContext]);
  useEffect(() => {
    active.current = records.some(a => a.syncState !== 'success' ||
      ['routing', 'pending', 'approved', 'awaiting_completion', 'confirmed', 'applying'].includes(a.state));
  }, [records]);
  const submit = useCallback(
    async (input: ThresholdAdjustmentInput) => {
      const started = ++epoch.current;
      const { data } = await axiosForBackend({
        url: '/api/threshold-management/adjustments',
        method: 'POST',
        data: input,
        timeout: 10000,
      });
      if (
        !data?.id ||
        data.clientMutationId !== input.clientMutationId ||
        data.before?.id !== input.thresholdId ||
        data.value !== input.value
      )
        throw new Error('申请受理结果未确认，请核对后重试');
      if (mounted.current && started === epoch.current) merge([data]);
      return data as ThresholdAdjustment;
    },
    [merge],
  );
  const retry = useCallback(
    async (id: string) => {
      const started = ++epoch.current;
      try {
        const { data } = await axiosForBackend({
          url: '/api/threshold-management/adjustments/retry',
          method: 'POST',
          data: { id },
          timeout: 10000,
        });
        if (mounted.current && started === epoch.current) merge([data]);
      } catch (cause) {
        if (mounted.current && started === epoch.current)
          setError(thresholdError(cause));
      }
    },
    [merge],
  );
  const submitBatch = useCallback(async (input: ThresholdBatchInput) => {
    const started = ++epoch.current;
    const { data } = await axiosForBackend({
      url: '/api/threshold-management/adjustments',
      method: 'POST',
      data: input,
      timeout: 10000,
    });
    const result = data as ThresholdBatchResult;
    validateBatchReceipt(result, input);
    if (mounted.current && started === epoch.current) merge(result.items);
    return result;
  }, [merge]);
  return { context, records, error, submit, submitBatch, retry, refreshContext };
}
