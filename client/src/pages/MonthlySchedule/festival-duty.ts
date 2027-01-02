import type { FestivalSchedule } from '@shared/api.interface';

export function festivalDutyNames(rows: FestivalSchedule[], date: string): string[] {
  const names = new Set<string>();
  for (const row of rows) {
    if (row.appScheduleDate !== date) continue;
    const staff = (row.appDutyStaff || []).map(name => name.trim()).filter(Boolean);
    const values = staff.length ? staff : (row.appStaffText || '').split(/[，,、;；\s]+/u);
    for (const name of values) if (name) names.add(name);
  }
  return Array.from(names);
}
