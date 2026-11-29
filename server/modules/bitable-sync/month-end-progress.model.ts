import {
  extractDisplayText,
  extractNumberValue,
  getRecordId,
  type BitableRecordItem,
} from '../../common/feishu/bitable-direct-read';
import { assessmentDate } from './monthly-operations-assessment.model';

export interface MonthEndProgress {
  risk: string[];
  drill: string[];
}

const buildings = ['A', 'B', 'C', 'D', 'E'];
const englishMonths = [
  'january',
  'february',
  'march',
  'april',
  'may',
  'june',
  'july',
  'august',
  'september',
  'october',
  'november',
  'december',
];
type Fields = Record<string, unknown>;
const text = (v: unknown) => extractDisplayText(v).trim();
const hasValue = (value: string) =>
  value !== '' && !/^(-|null|undefined)$/i.test(value);

// Numeric formulas use Excel's 1900 calendar in Beijing local time.
function businessTimestamp(value: unknown): string | null {
  const raw = text(value);
  if (/^\d+(?:\.\d+)?$/.test(raw)) {
    const serial = Number(raw);
    if (serial >= 25569 && serial < 2958466)
      return new Date(
        Date.UTC(1899, 11, 30) + Math.round(serial * 86400000) - 8 * 3600000,
      ).toISOString();
    if (!/^(?:\d{10}|\d{13})$/.test(raw)) return null;
  }
  const local = assessmentDate(value);
  if (local) return Date.parse(local) > 0 ? local : null;
  if (
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(
      raw,
    ) ||
    !assessmentDate(raw.slice(0, 10))
  )
    return null;
  const stamp = Date.parse(raw);
  return Number.isFinite(stamp) && stamp > 0
    ? new Date(stamp).toISOString()
    : null;
}

function dateMonth(value: unknown): string | null {
  const iso = businessTimestamp(value);
  return iso
    ? new Date(Date.parse(iso) + 8 * 3600000).toISOString().slice(0, 7)
    : null;
}

function locations(value: unknown): string[] {
  return [
    ...new Set(
      Array.from(
        text(value)
          .normalize('NFKC')
          .toUpperCase()
          .matchAll(/(?:^|[^A-Z0-9])([A-H])(?=楼|栋|[^A-Z0-9]|$)/g),
        (match) => match[1],
      ),
    ),
  ];
}

function quantity(value: unknown): number | null {
  const n = extractNumberValue(value);
  return n !== null && Number.isSafeInteger(n) && n >= 0 ? n : null;
}

export function monthEndRiskProgress(
  month: string,
  summaries: BitableRecordItem[],
  details: BitableRecordItem[],
): string[] {
  const totals = new Map<
    string,
    { planned: number; checked: number; approved: number }
  >();
  const invalid = new Set<string>();
  let unassigned = false;
  for (const row of summaries) {
    const f = row.fields ?? {};
    const deadline = dateMonth(f['审核截止时间']);
    const formatted = dateMonth(f['审核截止时间-文本']);
    const period = formatted ?? deadline;
    if (period && period !== month && deadline !== month) continue;
    const areas = locations(f['楼栋']);
    if (areas.length !== 1) {
      if (!text(f['楼栋']).includes('110')) unassigned = true;
      continue;
    }
    const [place] = areas;
    if (!buildings.includes(place)) continue;
    const planned = quantity(f['应完成条目']);
    const checked = quantity(f['排查完成数量']);
    const approved = quantity(f['审核完成数量']);
    if (
      !period ||
      (formatted && deadline && formatted !== deadline) ||
      totals.has(place) ||
      planned === null ||
      planned === 0 ||
      checked === null ||
      approved === null ||
      approved > checked ||
      checked > planned
    ) {
      invalid.add(place);
      continue;
    }
    totals.set(place, { planned, checked, approved });
  }
  const inspected = new Map<string, Map<string, boolean>>();
  for (const row of details) {
    const f = row.fields ?? {};
    // Historical rows have no parent month. An audit alone cannot identify this month's inspection.
    if (dateMonth(f['排查时间']) !== month) continue;
    const areas = locations(f['楼栋']);
    if (areas.length !== 1) {
      if (!text(f['楼栋']).includes('110')) unassigned = true;
      continue;
    }
    const [place] = areas;
    if (!buildings.includes(place)) continue;
    const rows = inspected.get(place) ?? new Map<string, boolean>();
    const components = ['检查项目', '检查地点', '排查周期'].map((key) =>
      text(f[key]),
    );
    const identity =
      text(f['风险编号']) ||
      (components.every(Boolean)
        ? JSON.stringify(components)
        : getRecordId(row));
    const approved = businessTimestamp(f['审核时间']);
    if (
      !identity ||
      rows.has(identity) ||
      (hasValue(text(f['审核时间'])) && !approved)
    )
      invalid.add(place);
    rows.set(identity, Boolean(approved));
    inspected.set(place, rows);
  }
  const lines: string[] = [];
  for (const place of buildings) {
    const total = totals.get(place);
    const checked = inspected.get(place);
    const approvals = checked
      ? [...checked.values()].filter(Boolean).length
      : 0;
    if (
      !total ||
      invalid.has(place) ||
      total.checked !== (checked?.size ?? 0) ||
      total.approved !== approvals
    ) {
      lines.push(`${place}楼　排查数据待核对`);
    } else if (total.planned > total.approved) {
      lines.push(
        `${place}楼　未排查 ${total.planned - total.checked} 项，待审核 ${total.checked - total.approved} 项`,
      );
    }
  }
  if (unassigned) lines.push('排查记录楼栋待核对');
  return lines;
}

function drillMonth(fields: Fields): string | null {
  const year = text(fields['演练年份']).replace(/年$/, '');
  const rawMonth = text(fields['演练月份']).toLowerCase().replace(/月$/, '');
  const named =
    englishMonths.findIndex(
      (name) =>
        rawMonth === name ||
        name.slice(0, 3) === rawMonth ||
        (rawMonth === 'sept' && name === 'september'),
    ) + 1;
  const number =
    named || (/^(0?[1-9]|1[0-2])$/.test(rawMonth) ? Number(rawMonth) : 0);
  if (
    (hasValue(year) && !/^\d{4}$/.test(year)) ||
    (hasValue(rawMonth) && !number)
  )
    return null;
  if (hasValue(year) && number)
    return `${year}-${String(number).padStart(2, '0')}`;
  return (
    dateMonth(fields['计划演练时间']) ??
    dateMonth(fields['实际演练时间']) ??
    dateMonth(fields['创建时间'])
  );
}

function updated(row: BitableRecordItem): number {
  return (
    Date.parse(
      businessTimestamp(row.fields?.['最后更新']) ??
        businessTimestamp(row.last_modified_time) ??
        '',
    ) || 0
  );
}

export function monthEndDrillProgress(
  month: string,
  plans: BitableRecordItem[],
): string[] {
  const counts = new Map<string, { planned: number; done: number }>();
  let incomplete = false;
  let currentMonthSeen = false;
  const unique = new Map<
    string,
    {
      row: BitableRecordItem;
      period: string | null;
      stamp: number;
      conflict: boolean;
    }
  >();
  for (const row of plans) {
    const fields = row.fields ?? {};
    const number = text(fields['计划编号']);
    const period = drillMonth(fields);
    const id =
      text(fields['计划ID']) || (number && period ? `${period}/${number}` : '');
    if (!id) {
      if (!period || period === month) incomplete = true;
      continue;
    }
    const prior = unique.get(id);
    const stamp = updated(row);
    if (!prior || stamp > prior.stamp)
      unique.set(id, { row, period, stamp, conflict: false });
    else if (
      stamp === prior.stamp &&
      (!period || !prior.period || period === month || prior.period === month)
    ) {
      const different = ['实施区域', '演练状态', '执行状态'].some(
        (key) => text(fields[key]) !== text(prior.row.fields?.[key]),
      );
      if (different || period !== prior.period) prior.conflict = true;
    }
  }
  for (const { row, period, conflict } of unique.values()) {
    if (conflict) {
      incomplete = true;
      continue;
    }
    const fields = row.fields ?? {};
    const status = text(fields['演练状态']);
    const execution = text(fields['执行状态']);
    const stopped = [status, execution].some((state) =>
      ['终止', '已终止'].includes(state),
    );
    if (period !== month) {
      if (!period && !stopped) incomplete = true;
      continue;
    }
    currentMonthSeen = true;
    if (stopped) continue;
    const areas = locations(fields['实施区域']);
    if (!areas.length && !text(fields['实施区域']).includes('110'))
      incomplete = true;
    for (const place of areas.filter((area) => buildings.includes(area))) {
      if (!status) incomplete = true;
      const count = counts.get(place) ?? { planned: 0, done: 0 };
      count.planned++;
      if (['完成', '已完成'].includes(status)) count.done++;
      counts.set(place, count);
    }
  }
  const lines: string[] = [];
  for (const place of buildings) {
    const count = counts.get(place);
    if (count && count.done < count.planned)
      lines.push(
        `${place}楼　完成 ${count.done}/${count.planned} 项，剩余 ${count.planned - count.done} 项`,
      );
  }
  if (!currentMonthSeen || incomplete) lines.push('演练计划数据待核对');
  return lines;
}
