import type { SystemMonthlyReportDashboard, SystemMonthlyReportIdentitySessionResponse, SystemMonthlyReportTask } from '@shared/system-monthly-report.interface';

interface FirstRead {
  session: SystemMonthlyReportIdentitySessionResponse;
  dashboard?: SystemMonthlyReportDashboard;
}

// The dashboard endpoint resolves the module identity and projects rooms
// on the server. Only its validated viewer may stand in for identity-session.
export async function readReportEntry(
  useViewer: boolean,
  readDashboard: () => Promise<SystemMonthlyReportDashboard>,
  readSession: () => Promise<SystemMonthlyReportIdentitySessionResponse>,
  signal: AbortSignal,
): Promise<FirstRead> {
  signal.throwIfAborted();
  if (useViewer) {
    try {
      const dashboard = await readDashboard();
      signal.throwIfAborted();
      const viewer = dashboard.viewer;
      if ((viewer?.mode === 'person' && viewer.person?.id && viewer.person.name) ||
          (viewer?.mode === 'privileged' && viewer.person === null)) {
        return {
          dashboard,
          session: { selected: true, mode: viewer.mode, person: viewer.person, expiresAt: null },
        };
      }
    } catch (error) {
      const status = (error as { response?: { status?: number } })?.response?.status;
      if (status !== 403) throw error;
    }
  }
  signal.throwIfAborted();
  const session = await readSession();
  signal.throwIfAborted();
  return { session };
}

// Stored task IDs can include several attempts on the same room. Preserve
// the latest successful read per record even when reads finish out of order.
export async function restoreReportTasks(
  ids: string[],
  read: (id: string, signal: AbortSignal) => Promise<SystemMonthlyReportTask>,
  signal: AbortSignal,
): Promise<Record<string, SystemMonthlyReportTask>> {
  const latestFirst = [...new Set(ids.slice().reverse())];
  const results: SystemMonthlyReportTask[] = [];
  let cursor = 0;
  async function next() {
    while (cursor < latestFirst.length && !signal.aborted) {
      const index = cursor++;
      const id = latestFirst[index];
      try {
        const task = await read(id, signal);
        if (task.id === id) results[index] = task;
      } catch {
        // Expired or unavailable tasks do not block other rooms.
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(3, latestFirst.length) }, next));
  if (signal.aborted) return {};
  const restored: Record<string, SystemMonthlyReportTask> = {};
  for (const task of results) {
    if (task && !Object.prototype.hasOwnProperty.call(restored, task.targetRecordId)) restored[task.targetRecordId] = task;
  }
  return restored;
}
