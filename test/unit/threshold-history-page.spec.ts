import type { ThresholdRecord, ThresholdSnapshot } from '../../shared/threshold-management.interface';
import type { ThresholdAdjustment } from '../../shared/threshold-adjustment.interface';
import { applyCompletedAdjustments, indexThresholdChanges, watchAdjustmentHistory } from '../../client/src/pages/ThresholdManagement/adjustment-history';

function row(id: string, version: number, updatedAt = String(version)): ThresholdRecord {
  return { id, version, updatedAt } as ThresholdRecord;
}

describe('threshold page history', () => {
  afterEach(() => { jest.useRealTimers(); });

  it('groups only actual changes by threshold ID and orders them by effective time', () => {
    const adjustment = {
      id: 'approval', state: 'completed', before: { ...row('C', 2), value: '144.3' },
      value: '144', engineer: { name: '李工' }, reason: '按设备铭牌修正',
      submittedAt: '2026-12-08T01:00:00Z',
      appliedRecord: { ...row('C', 3, '2026-12-18T07:10:00Z'), value: '144' },
    } as ThresholdAdjustment;
    const direct = {
      id: 'direct', thresholdId: 'C', previousValue: '145', value: '144.3',
      operator: '管理员', changedAt: '2026-12-10T09:20:00+08:00',
    };
    const history = indexThresholdChanges([
      adjustment, adjustment,
      { ...adjustment, id: 'waiting', state: 'pending' },
      { ...adjustment, id: 'rejected', state: 'rejected' },
      { ...adjustment, id: 'unchanged', before: { ...adjustment.before, value: '144' } },
      { ...adjustment, id: 'unrelated', before: { ...adjustment.before, id: 'B' } },
    ], [direct, direct]);
    expect(history.get('C')).toEqual([{
      id: 'approval', thresholdId: 'C', previousValue: '144.3', value: '144',
      changedAt: '2026-12-18T07:10:00Z', operator: '李工', reason: '按设备铭牌修正',
    }, direct]);
    expect(history.has('B')).toBe(false);
  });

  it('applies completed rows in order without reviving deleted rows or downgrading versions', () => {
    const snapshot: ThresholdSnapshot = { records: [row('a', 2), row('b', 3)], revision: 4, updatedAt: '3' };
    expect(applyCompletedAdjustments(snapshot, [row('a', 1), row('deleted', 7)])).toBe(snapshot);
    const update = row('a', 5);
    const next = applyCompletedAdjustments(snapshot, [row('a', 4), update, row('a', 3), row('b', 2)]);
    expect(next).toEqual({ ...snapshot, records: [update, snapshot.records[1]], updatedAt: '5' });
    expect(next.records[1]).toBe(snapshot.records[1]);
    expect(snapshot.records[0].version).toBe(2);
  });

  it('visits the loaded rows at most twice for a large batch', () => {
    let visits = 0;
    const records = Array.from({ length: 5_000 }, (_, i) => ({
      ...row(String(i), 1), get id() { visits++; return String(i); },
    }));
    const updates = Array.from({ length: 500 }, (_, i) => row(String(i), 2));
    const next = applyCompletedAdjustments({ records, revision: 1, updatedAt: '1' }, updates);
    expect(visits).toBeLessThanOrEqual(2 * records.length);
    expect(next.records.slice(0, 500)).toEqual(updates);
  });

  it('never overlaps slow reads, skips hidden tabs and resumes once when visible', async () => {
    jest.useFakeTimers();
    const page = Object.assign(new EventTarget(), { hidden: false });
    let release!: () => void;
    const request = jest.fn(async (_signal: AbortSignal) => {});
    request.mockImplementationOnce(() => new Promise<void>(resolve => { release = resolve; }));
    const context = jest.fn();
    let busy = true;
    const stop = watchAdjustmentHistory(request, () => busy, context, page);
    await jest.advanceTimersByTimeAsync(9_000);
    expect(request).toHaveBeenCalledTimes(1);
    release();
    await jest.advanceTimersByTimeAsync(21_000);
    expect(request).toHaveBeenCalledTimes(8);
    expect(context).toHaveBeenCalledTimes(2);
    page.hidden = true;
    await jest.advanceTimersByTimeAsync(60_000);
    expect(request).toHaveBeenCalledTimes(8);
    expect(context).toHaveBeenCalledTimes(2);
    page.hidden = false;
    busy = false;
    page.dispatchEvent(new Event('visibilitychange'));
    await jest.advanceTimersByTimeAsync(29_999);
    expect(request).toHaveBeenCalledTimes(9);
    expect(context).toHaveBeenCalledTimes(3);
    await jest.advanceTimersByTimeAsync(1);
    expect(request).toHaveBeenCalledTimes(10);
    stop();
    expect(request.mock.calls[0][0].aborted).toBe(true);
    page.dispatchEvent(new Event('visibilitychange'));
    await jest.advanceTimersByTimeAsync(30_000);
    expect(request).toHaveBeenCalledTimes(10);
  });
});
