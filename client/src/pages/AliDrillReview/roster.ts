import { normalizeAliDrillPeople, type AliDrillIssue } from '../../../../shared/ali-drill-review.interface';
import type { MonthlySchedule } from '../../../../shared/api.interface';

export type DrillRoster = string[];
type RosterRow = Pick<MonthlySchedule, 'building' | 'buildingText' | 'scheduleDate' | 'shift' | 'shiftText' | 'team' | 'teamText' | 'dutyStaffActual' | 'personText'>;

function buildingKey(value: string) {
  const text = value.normalize('NFKC').trim().toUpperCase().replace(/^南通(?:基地)?\s*/u, '');
  const letter = text.match(/^(?:BUILDING_)?([A-EH])(?:楼|栋)?$/u)?.[1];
  if (letter) return letter;
  return /^(?:STATION_110|110(?:KV)?(?:站|变电站)?)$/u.test(text) ? '110' : null;
}

export function drillRosterKey(issue: Pick<AliDrillIssue, 'date' | 'building' | 'people'>) {
  const building = buildingKey(issue.building);
  return building && issue.date && /^\d{4}-\d{2}-\d{2}$/u.test(issue.date) && !issue.people.length ? `${issue.date}:${building}` : null;
}

const shanghaiDay = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' });

export function indexDrillRoster(rows: readonly RosterRow[]) {
  const byDate = new Map<string, Set<string>>();
  for (const row of rows) {
    const building = buildingKey(row.building || '') ?? buildingKey(row.buildingText || '');
    const shift = (row.shift?.trim() || row.shiftText?.trim() || '').toLowerCase();
    if (!building || !row.scheduleDate || !/^(?:white|白班|白)$/u.test(shift)) continue;
    // The source can mark a long-day team as "white" in the shift column.
    if (/长白|夜|long[_\s-]*white|night/iu.test([row.shiftText, row.team, row.teamText].join(' '))) continue;
    const actual = normalizeAliDrillPeople(Array.isArray(row.dutyStaffActual) ? row.dutyStaffActual : []);
    const names = actual.length ? actual : normalizeAliDrillPeople([row.personText || '']);
    if (!names.length) continue;
    const date = new Date(row.scheduleDate);
    if (!Number.isFinite(date.getTime())) continue;
    const day = /^\d{4}-\d{2}-\d{2}$/u.test(row.scheduleDate) ? row.scheduleDate : shanghaiDay.format(date);
    const key = `${day}:${building}`;
    const staff = byDate.get(key) ?? new Set<string>();
    for (const name of names) staff.add(name);
    byDate.set(key, staff);
  }
  return byDate;
}

export function resolveDrillDayRoster(entries: ReturnType<typeof indexDrillRoster>, key: string): DrillRoster {
  return [...(entries.get(key) ?? [])];
}
