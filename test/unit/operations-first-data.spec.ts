import type { AliRiskIssue, AliRiskInspectionDashboard } from '../../shared/risk-inspection.interface';
import type { AliDrillIssue } from '../../shared/ali-drill-review.interface';
import { patchAliRiskIssue } from '../../client/src/pages/RiskInspectionDashboard/model';
import { drillFacetOptions, sortDrillIssues } from '../../client/src/pages/AliDrillReview/model';
import { ledgerPollDelay, startLedgerReads } from '../../client/src/pages/EquipmentLedgerManagement/opening-reads';
import { getLedgerItems, getEquipmentHistoryDevices } from '../../client/src/pages/EquipmentLedgerManagement/api';

jest.mock('../../client/src/pages/EquipmentLedgerManagement/api', () => ({
  getLedgerItems: jest.fn(), getEquipmentHistoryDevices: jest.fn(),
}));

describe('equipment ledger first data', () => {
  const list = getLedgerItems as jest.Mock;
  const repairs = getEquipmentHistoryDevices as jest.Mock;
  const query = { building: 'A楼', search: '' };
  const signal = new AbortController().signal;
  beforeEach(() => {
    list.mockReset().mockResolvedValue({ snapshotId: 'first', items: [{ id: 'a' }] });
    repairs.mockReset().mockResolvedValue({ status: 'ready', devices: [{ id: 'device' }] });
  });

  it('starts both reads immediately and consumes each result only once', async () => {
    const opening = startLedgerReads(query, signal);
    expect(list).toHaveBeenCalledWith(query, signal);
    expect(repairs).toHaveBeenCalledWith(false, signal);
    await expect(opening.page(query, 'first', signal)).resolves.toMatchObject({ items: [{ id: 'a' }] });
    await expect(opening.devices(false, signal)).resolves.toMatchObject({ devices: [{ id: 'device' }] });
    expect(list).toHaveBeenCalledTimes(1);
    expect(repairs).toHaveBeenCalledTimes(1);
    await opening.page(query, 'first', signal);
    await opening.devices(false, signal);
    expect(list).toHaveBeenCalledTimes(2);
    expect(repairs).toHaveBeenCalledTimes(2);
  });

  it('does not serve an initial page under a different snapshot or filter', async () => {
    for (const [current, snapshotId] of [[query, 'updated'], [{ building: 'B楼' }, 'first']] as const) {
      list.mockResolvedValueOnce({ snapshotId: 'first' }).mockResolvedValueOnce({ snapshotId, items: [{ id: 'b' }] });
      const opening = startLedgerReads(query, signal);
      await expect(opening.page(current, snapshotId, signal)).resolves.toMatchObject({ items: [{ id: 'b' }] });
      expect(list).toHaveBeenLastCalledWith(current, signal);
    }
  });

  it('respects forced refresh and never reuses a discarded opening request', async () => {
    const controller = new AbortController();
    const opening = startLedgerReads(query, controller.signal);
    await opening.devices(true, signal);
    expect(repairs).toHaveBeenLastCalledWith(true, signal);
    controller.abort();
    await opening.page(query, 'first', signal);
    expect(list).toHaveBeenLastCalledWith(query, signal);
  });

  it('does not reuse an opening response after a lengthy dashboard failure', async () => {
    jest.useFakeTimers();
    try {
      const opening = startLedgerReads(query, signal);
      jest.advanceTimersByTime(30_000);
      await opening.page(query, 'first', signal);
      await opening.devices(false, signal);
      expect(list).toHaveBeenCalledTimes(2);
      expect(repairs).toHaveBeenCalledTimes(2);
    } finally {
      jest.useRealTimers();
    }
  });

  it('fails explicitly on a failed read, then retries with a new request', async () => {
    list.mockRejectedValueOnce(new Error('unavailable'));
    const opening = startLedgerReads(query, signal);
    await expect(opening.page(query, 'first', signal)).rejects.toThrow('unavailable');
    await expect(opening.page(query, 'first', signal)).resolves.toMatchObject({ snapshotId: 'first' });
    expect(list).toHaveBeenCalledTimes(2);
  });

  it('bounds fast polls to the empty initial state', () => {
    for (const normal of [1500, 2000]) {
      expect(ledgerPollDelay(0, true, normal)).toBe(normal);
      expect(ledgerPollDelay(0, false, normal)).toBe(250);
      expect(ledgerPollDelay(260, false, normal)).toBe(400);
      expect(ledgerPollDelay(680, false, normal)).toBe(normal);
    }
  });
});

it('retains Chinese numeric ordering for issue codes and tied building filters', () => {
  const rows = ['10', '2', '1'].map(n => ({
    recordId: n, code: '编号' + n, date: '2026-12-13', building: n + '楼',
  } as AliDrillIssue));
  expect(sortDrillIssues(rows, 'newest').map(row => row.recordId)).toEqual(['1', '2', '10']);
  expect(drillFacetOptions(rows, 'building').map(row => row.value)).toEqual(['1楼', '2楼', '10楼']);
});

it('updates only affected trend weeks when a saved risk changes dates across years', () => {
  const row = { id: 'original', discoveredAt: '2026-12-30', specialty: '电气', overdueDays: 0, status: 'completed', level: 'low' } as AliRiskIssue;
  const untouched = { label: '12/20', value: 0 };
  const dashboard = {
    issues: [row], month: '2027-01', syncedAt: '2027-01-05T14:00:00+08:00',
    categoryDistribution: [{ label: '电气', normal: 1, overdue: 0 }, { label: '暖通', normal: 0, overdue: 0 }],
    completionTrend: [untouched, { label: '12/27', value: 100 }, { label: '1/3', value: 0 }],
  } as AliRiskInspectionDashboard;
  const updated = patchAliRiskIssue(dashboard, row.id, { ...row, discoveredAt: '2027-01-04' });
  expect(updated.completionTrend.map(t => t.value)).toEqual([0, 0, 100]);
  expect(updated.completionTrend[0]).toBe(untouched);
  expect(updated.categoryDistribution).toEqual(dashboard.categoryDistribution);
});
