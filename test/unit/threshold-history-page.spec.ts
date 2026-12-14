import type { ThresholdRecord, ThresholdSnapshot } from '../../shared/threshold-management.interface';
import { applyCompletedAdjustments, watchAdjustmentHistory } from '../../client/src/pages/ThresholdManagement/adjustment-history';

function row(id: string, version: number, updatedAt = String(version)): ThresholdRecord {
  return { id, version, updatedAt } as ThresholdRecord;
}

describe('threshold page history', () => {
  afterEach(() => { jest.useRealTimers(); });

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
