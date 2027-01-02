import type { ApprovedLeaveRequest } from '@server/common/feishu/leave-approval-source';
import { normalizeBuildingForFrontend, normalizeShiftForFrontend } from '../../common/feishu/bitable-direct-read';
import type { DutyScheduleService } from './duty-schedule.service';
import type { TodayAttendanceEntry } from '@shared/today-attendance.interface';

type Point = Pick<TodayAttendanceEntry, 'key' | 'name' | 'building' | 'shiftLabel' | 'direction' | 'expectedAt' | 'reason'>;
const normalize = (name: string) => name.replace(/\s+/gu, '');

// Read one bounded range for the whole report. Never infer cancellation from a
// missing date, failed read, or a partial roster with no identifiable people.
export async function supersededAttendanceKeys(
  schedules: DutyScheduleService,
  entries: readonly Point[],
  approvedLeave?: readonly ApprovedLeaveRequest[],
): Promise<Set<string>> {
  const removed = new Set<string>();
  const candidates = entries.flatMap(entry => {
    if (!/^(白|夜|长白)(班)?$/u.test(entry.shiftLabel.trim())) return [];
    const shift = normalizeShiftForFrontend(entry.shiftLabel);
    const building = normalizeBuildingForFrontend(entry.building);
    const day = entry.expectedAt.slice(0, 10);
    if (!building || !/^\d{4}-\d{2}-\d{2}$/u.test(day) || !Number.isFinite(Date.parse(day))) return [];
    const date = shift === 'night' && entry.direction === 'OffDuty'
      ? new Date(Date.parse(day) - 86400000).toISOString().slice(0, 10) : day;
    return [{ entry, building, shift, date }];
  });
  if (!candidates.length) return removed;

  const dates = candidates.map(c => c.date).sort();
  const from = dates[0], until = dates[dates.length - 1];
  const approval = approvedLeave ? { verified: true, requests: [...approvedLeave] } : undefined;
  const rows = await schedules.getDutySchedules(from, until, approval);
  const slots = new Map<string, Set<string>>();
  const verified = new Set<string>();
  for (const row of rows) {
    const shift = row.team === 'long_white' ? 'long_white' : row.shift;
    const key = [row.scheduleDate, row.building, shift].join(':');
    const members = slots.get(key) ?? new Set<string>();
    const names = [...row.dutyStaffActual, ...(row.substituteStaff || []), ...(row.leaveStaff || [])];
    for (const name of names.map(normalize).filter(Boolean)) members.add(name);
    slots.set(key, members);
    if (row.recordId && members.size) verified.add(key);
  }
  // The long-white roster includes vacancy substitutes and cross-building moves.
  const whiteDates = new Set(candidates.filter(c => c.shift === 'long_white').map(c => c.date));
  if (whiteDates.size === 1 && schedules.getLongWhiteDutyStaff) {
    const [date] = whiteDates;
    const white = await schedules.getLongWhiteDutyStaff(date, Boolean(approval), approval);
    for (const row of white.buildings) {
      const key = [date, row.building, 'long_white'].join(':');
      const members = new Set([...row.staff, ...(row.substituteStaff || [])].map(normalize).filter(Boolean));
      if (members.size) {
        slots.set(key, members);
        verified.add(key);
      }
    }
  }

  for (const { entry, date, building, shift } of candidates) {
    const prefix = date + ':' + building + ':';
    const key = prefix + shift;
    const name = normalize(entry.name);
    if (!name || slots.get(key)?.has(name)) continue;
    if (!/^(未打卡|未查询到有效打卡|NotSigned)$/iu.test(entry.reason || '')) continue;
    const reassigned =
      ['white', 'night', 'long_white'].some(other => slots.get(prefix + other)?.has(name));
    if (verified.has(key) || reassigned) removed.add(entry.key);
  }
  return removed;
}
