import type {
  TodayAttendanceSnapshot,
  TodayAttendanceFinalTask,
} from '@shared/today-attendance.interface';
export function resolveFinalAttendanceTask(
  runStatus?: Pick<
    NonNullable<TodayAttendanceSnapshot['runStatus']>,
    'task' | 'scheduledAt'
  > | null,
): TodayAttendanceFinalTask | undefined {
  const task = runStatus?.task;
  if (task === 'evening-off-duty-check' || task === 'morning-off-duty-check') {
    return task;
  }
  const hhmm = (runStatus?.scheduledAt || '').slice(-5);
  if (hhmm === '18:40' || hhmm === '18:35') {
    return 'evening-off-duty-check';
  }
  if (hhmm === '09:35' || hhmm === '09:30') {
    return 'morning-off-duty-check';
  }
  return undefined;
}
