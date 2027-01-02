import {
  extractDisplayText,
  extractNumberValue,
  getRecordId,
  type BitableRecordItem,
} from '../../common/feishu/bitable-direct-read';
import {
  assessmentBuildingCodes as locations,
  assessmentBusinessMonth as dateMonth,
  assessmentBusinessTimestamp as businessTimestamp,
  assessmentHasValue as hasValue,
  drillBusinessMonth as drillMonth,
} from './monthly-operations-assessment.model';
import type { MonthlyPatrolProgressSection } from '../../../shared/monthly-patrol-progress';

const buildings = ['A', 'B', 'C', 'D', 'E'];
const riskCycleMonths = new Map([['季度', 3], ['半年度', 6], ['年度', 12]]);
const text = (v: unknown) => extractDisplayText(v).trim();

function quantity(value: unknown): number | null {
  const n = extractNumberValue(value);
  return n !== null && Number.isSafeInteger(n) && n >= 0 ? n : null;
}

// The current rollup covers the building's task list, including inspections
// completed earlier in the same quarter, half-year or year.
function inspectionCoversMonth(checkedMonth: string, month: string, cycle: string): boolean {
  if (checkedMonth === month) return true;
  if (checkedMonth > month || checkedMonth.slice(0, 4) !== month.slice(0, 4)) return false;
  const months = riskCycleMonths.get(cycle);
  if (!months) return false;
  return Math.floor((Number(checkedMonth.slice(5)) - 1) / months) ===
    Math.floor((Number(month.slice(5)) - 1) / months);
}

export function summarizeMonthlyRisk(
  month: string,
  summaries: BitableRecordItem[],
  details: BitableRecordItem[],
  includeCompleted = false,
): MonthlyPatrolProgressSection {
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
  const detailCounts = new Map<string, number>();
  const carriedInspections = new Set<string>();
  for (const row of details) {
    const f = row.fields ?? {};
    const checkedMonth = dateMonth(f['排查时间']);
    const eligible = checkedMonth !== null && inspectionCoversMonth(checkedMonth, month, text(f['排查周期']));
    const areas = locations(f['楼栋']);
    if (areas.length !== 1) {
      if ((!checkedMonth || eligible) && !text(f['楼栋']).includes('110')) unassigned = true;
      continue;
    }
    const [place] = areas;
    if (!buildings.includes(place)) continue;
    detailCounts.set(place, (detailCounts.get(place) ?? 0) + 1);
    if (!checkedMonth) {
      if (hasValue(text(f['排查时间']))) invalid.add(place);
      continue;
    }
    if (!eligible) continue;
    if (checkedMonth !== month) carriedInspections.add(place);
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
  const rows: MonthlyPatrolProgressSection['rows'] = [];
  let uncheckedTotal = 0;
  let pendingReviewTotal = 0;
  let valid = !unassigned;
  for (const place of buildings) {
    const building = `${place}楼`;
    const total = totals.get(place);
    const detailCount = detailCounts.get(place) ?? 0;
    const checked = inspected.get(place);
    const approvals = checked
      ? [...checked.values()].filter(Boolean).length
      : 0;
    if (
      !total ||
      invalid.has(place) ||
      detailCount < total.planned ||
      (carriedInspections.has(place) && detailCount !== total.planned) ||
      total.checked !== (checked?.size ?? 0) ||
      total.approved !== approvals
    ) {
      rows.push({ building, text: '排查数据待核对' });
      valid = false;
    } else {
      const unchecked = total.planned - total.checked;
      const pendingReview = total.checked - total.approved;
      uncheckedTotal += unchecked;
      pendingReviewTotal += pendingReview;
      if (includeCompleted || unchecked || pendingReview) {
        rows.push({ building, text: `未排查 ${unchecked} 项，待审核 ${pendingReview} 项` });
      }
    }
  }
  if (unassigned) rows.push({ text: '排查记录楼栋待核对' });
  const total = [...totals.values()].reduce((sum, item) => sum + item.planned, 0);
  return {
    summary: valid ? `未排查 ${uncheckedTotal} 项，待审核 ${pendingReviewTotal} 项` : '排查数据待核对',
    rows,
    ...(includeCompleted && valid ? {
      counts: { total, completed: total - uncheckedTotal - pendingReviewTotal },
    } : {}),
  };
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

export function selectMonthlyDrillPlans(month: string, plans: BitableRecordItem[]) {
  const selected: { row: BitableRecordItem; areas: string[]; done: boolean }[] = [];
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
    if (!areas.length && !text(fields['实施区域']).includes('110')) {
      incomplete = true;
      continue;
    }
    if (!status && areas.some(area => buildings.includes(area))) incomplete = true;
    selected.push({ row, areas, done: ['完成', '已完成'].includes(status) });
  }
  return { selected, incomplete: incomplete || !plans.length, currentMonthSeen };
}

export function summarizeMonthlyDrills(
  month: string,
  plans: BitableRecordItem[],
  includeCompleted = false,
): MonthlyPatrolProgressSection {
  const { selected, incomplete, currentMonthSeen } = selectMonthlyDrillPlans(month, plans);
  const counts = new Map<string, { planned: number; done: number }>();
  const drillDetails: NonNullable<MonthlyPatrolProgressSection['drillDetails']> = {
    registered: 0, pendingReview: [], pendingDrill: [],
  };
  for (const { row, areas, done } of selected) {
    const fields = row.fields ?? {};
    const actual = businessTimestamp(fields['实际演练时间']);
    const status = text(fields['演练状态']);
    for (const place of areas.filter(area => buildings.includes(area))) {
      const count = counts.get(place) ?? { planned: 0, done: 0 };
      count.planned++;
      if (done) count.done++;
      counts.set(place, count);
      if (!includeCompleted) continue;
      if (actual) drillDetails.registered++;
      if (status !== '待评估' && status !== '待演练') continue;
      const planned = businessTimestamp(fields['计划演练时间']);
      const item = {
        building: `${place}楼`,
        title: text(fields['演练场景']) || '未填写演练场景',
        planId: text(fields['计划ID']) || text(fields['计划编号']),
        ...(actual ? { actualTime: shanghaiDrillTime(actual) } : {}),
        ...(planned ? { plannedTime: shanghaiDrillTime(planned) } : {}),
      };
      const list = status === '待评估' ? drillDetails.pendingReview : drillDetails.pendingDrill;
      list.push(item);
    }
  }
  const rows: MonthlyPatrolProgressSection['rows'] = [];
  let planned = 0;
  let done = 0;
  for (const place of buildings) {
    const count = counts.get(place);
    if (!count) continue;
    planned += count.planned;
    done += count.done;
    if (includeCompleted || count.done < count.planned) {
      rows.push({
        building: `${place}楼`,
        text: `完成 ${count.done}/${count.planned} 项，剩余 ${count.planned - count.done} 项`,
      });
    }
  }
  if (incomplete) {
    rows.push({ text: '演练计划数据待核对' });
    return { summary: '演练计划数据待核对', rows };
  }
  if (!currentMonthSeen) return { summary: '本月暂未登记演练计划', rows };
  return {
    summary: planned ? `完成 ${done}/${planned} 项，剩余 ${planned - done} 项` : '本月无演练计划',
    rows,
    ...(includeCompleted && planned ? { counts: { total: planned, completed: done }, drillDetails } : {}),
  };
}

function shanghaiDrillTime(iso: string): string {
  return new Date(Date.parse(iso) + 8 * 3600000).toISOString().slice(0, 16).replace('T', ' ');
}
