import type { PersonalPermissionRule } from '../../shared/business-permissions';
import type { SystemMonthlyReportDashboard, SystemMonthlyReportTask } from '../../shared/system-monthly-report.interface';
import type { PublicationBatch } from '../../client/src/pages/FilePublication/api';
import { canStartPublicationHistory, projectReview } from '../../client/src/pages/FilePublication/history-load';
import { readReportEntry, restoreReportTasks } from '../../client/src/pages/SystemMonthlyReport/first-read';
import { watchReportProgress } from '../../client/src/pages/SystemMonthlyReport/system-monthly-report.logic';

describe('file publication bounded history load', () => {
  function actor(module: PersonalPermissionRule['module'], actions: PersonalPermissionRule['actions']): Parameters<typeof canStartPublicationHistory>[0] {
    return {
      role: 'guest', accountId: 'fixture-user', principalFingerprint: 'fixture-fingerprint',
      expiresAt: Date.now() + 5000, purchaseBuilding: null,
      isLoading: false, isChangingIdentity: false, isConfirmingIdentity: false,
      capabilities: { canEdit: false, canDelete: false, canForceRefresh: false, canAccessContracts: false },
      effectiveAuthorization: {
        mode: 'independent',
        baseline: { nativeRole: null, pages: [], rules: [{ id: module, module, actions, effect: 'allow', buildings: null, specialties: null }] },
        overrides: { allowPages: [], denyPages: [], rules: [] },
      },
    };
  }
  it('only starts history in parallel for a confirmed, currently authorized reader', () => {
    const reader = actor('file_publication', ['read']);
    expect(canStartPublicationHistory(reader)).toBe(true);
    expect(canStartPublicationHistory(actor('file_publication', ['create']))).toBe(false);
    expect(canStartPublicationHistory(actor('file_publication_table', ['read']))).toBe(false);
    expect(canStartPublicationHistory({ ...reader, isChangingIdentity: true })).toBe(false);
    expect(canStartPublicationHistory({ ...reader, isConfirmingIdentity: true })).toBe(false);
    expect(canStartPublicationHistory({ ...reader, expiresAt: 1 })).toBe(false);
    expect(canStartPublicationHistory({ ...reader, principalFingerprint: null })).toBe(false);
    reader.effectiveAuthorization!.overrides.rules = [
      { id: 'deny', module: 'file_publication', actions: ['read'], effect: 'deny', buildings: null, specialties: null },
    ];
    expect(canStartPublicationHistory(reader)).toBe(false);
  });

  it('applies the reviewed batch without overwriting a newer delivery or an unrelated batch', () => {
    const batch = (id: string, status: PublicationBatch['status']) => ({ id, status } as PublicationBatch);
    const original = { batches: [batch('a', 'pending'), batch('b', 'published')], page: 1, pageSize: 20, total: 2 };
    const result = projectReview(original, batch('a', 'publishing'))!;
    expect(result.batches.map(x => x.status)).toEqual(['publishing', 'published']);
    expect(original.batches[0].status).toBe('pending');
    expect(projectReview(original, batch('b', 'publishing'))).toBe(original);
    expect(projectReview(original, batch('c', 'rejected'))).toBe(original);
  });
});

describe('monthly report scoped reads', () => {
  const session = { selected: false, mode: 'none' as const, person: null, expiresAt: null };
  const dashboard = { viewer: { mode: 'person', person: { id: 'id-A', name: '样例甲' }, canPackage: false, canForceRefresh: false } } as SystemMonthlyReportDashboard;
  it('uses the server-projected viewer and dashboard from one read', async () => {
    const readSession = jest.fn().mockResolvedValue(session);
    const read = jest.fn().mockResolvedValue(dashboard);
    const result = await readReportEntry(true, read, readSession, new AbortController().signal);
    expect(result.session).toMatchObject({ selected: true, person: dashboard.viewer!.person });
    expect(result.dashboard).toBe(dashboard);
    expect(read).toHaveBeenCalledTimes(1);
    expect(readSession).not.toHaveBeenCalled();
  });
  it('does not fetch a dashboard for manual selection or reuse one without a verified viewer', async () => {
    const readSession = jest.fn().mockResolvedValue(session);
    const read = jest.fn().mockResolvedValue({});
    const signal = new AbortController().signal;
    expect(await readReportEntry(false, read, readSession, signal)).toEqual({ session });
    expect(read).not.toHaveBeenCalled();
    expect(await readReportEntry(true, read, readSession, signal)).toEqual({ session });
    read.mockRejectedValueOnce({ response: { status: 403 } });
    expect(await readReportEntry(true, read, readSession, signal)).toEqual({ session });
    expect(readSession).toHaveBeenCalledTimes(3);
  });
  it('drops a response from a previous identity without starting a second read', async () => {
    const abort = new AbortController();
    const readSession = jest.fn();
    await expect(readReportEntry(true, async () => {
      abort.abort();
      return dashboard;
    }, readSession, abort.signal)).rejects.toHaveProperty('name', 'AbortError');
    expect(readSession).not.toHaveBeenCalled();
  });
  it('bounds restoration to three concurrent reads, preserves newest task identity and ignores a missing task', async () => {
    let busy = 0, peak = 0;
    const read = jest.fn(async (id: string) => {
      peak = Math.max(peak, ++busy);
      await Promise.resolve();
      busy--;
      if (id === 'gone') throw new Error('expired');
      return { id, targetRecordId: id.startsWith('a') ? 'room-A' : 'room-B' } as SystemMonthlyReportTask;
    });
    const restored = await restoreReportTasks(['a1', 'b1', 'a2', 'gone', 'b2', 'a2'], read, new AbortController().signal);
    expect(peak).toBe(3);
    expect(read).toHaveBeenCalledTimes(5);
    expect(restored['room-A'].id).toBe('a2');
    expect(restored['room-B'].id).toBe('b2');
  });
  it('checks early progress twice, then returns to the normal interval and cancels on exit', async () => {
    jest.useFakeTimers();
    try {
      const read = jest.fn(async () => {});
      const stop = watchReportProgress(read);
      await jest.advanceTimersByTimeAsync(900);
      expect(read).toHaveBeenCalledTimes(2);
      await jest.advanceTimersByTimeAsync(900);
      expect(read).toHaveBeenCalledTimes(3);
      stop();
      await jest.advanceTimersByTimeAsync(5000);
      expect(read).toHaveBeenCalledTimes(3);
    } finally { jest.useRealTimers(); }
  });
});
