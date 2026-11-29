import type { ZhihangChangeProgress } from '@shared/monthly-operations-progress.interface';

export type ProgressFocus = 'all' | 'customer' | 'post' | 'delayed';
export const PROGRESS_FOCUS = {
  all: '全部',
  customer: '客服审批',
  post: '实施后审批',
  delayed: '计划延期',
} as const;
const laterBy = (original: string | null, deferred: string | null) =>
  original && deferred
    ? Math.max(0, Date.parse(deferred) - Date.parse(original))
    : 0;

export function progressAttention(row: ZhihangChangeProgress) {
  const delayMs = Math.max(
    laterBy(row.plannedStart, row.deferredStart),
    laterBy(row.plannedEnd, row.deferredEnd),
  );
  return {
    customer: /客服.*审批/.test(row.node),
    post: /实施后.*审批/.test(row.node),
    delayed: delayMs > 0 || /计划.*延期|延期.*计划/.test(row.node),
    delayMs,
  };
}

export function delayLabel(row: ZhihangChangeProgress) {
  const { delayMs } = progressAttention(row);
  if (!delayMs) return '计划延期';
  const days = delayMs / 86400000;
  return `顺延 ${days >= 1 ? `${Number(days.toFixed(1))} 天` : `${Number((days * 24).toFixed(1))} 小时`}`;
}

function day(iso: string) {
  return new Date(Date.parse(iso) + 8 * 3600000).toISOString().slice(0, 10);
}

const effectiveStart = (row: ZhihangChangeProgress) =>
  row.deferredStart || row.plannedStart || '';

const closedStatus =
  /^(?:已?(?:完成|结束|关闭|取消|终止|撤销|作废|驳回)|实施(?:成功|失败|完成|结束))$/;

export function isUpcomingProgress(
  row: ZhihangChangeProgress,
  periodEnd: string,
) {
  const begins = effectiveStart(row);
  return (
    !!begins &&
    day(begins) > periodEnd &&
    !row.actualEnd &&
    !closedStatus.test(row.status) &&
    !closedStatus.test(row.executionStatus)
  );
}

export function progressScope(
  rows: ZhihangChangeProgress[],
  start: string,
  end: string,
  building: string,
  history = false,
  includeUpcoming = false,
) {
  const inScope: ZhihangChangeProgress[] = [];
  const upcoming: ZhihangChangeProgress[] = [];
  for (const row of rows) {
    if (building !== 'all' && !row.buildings.includes(building)) continue;
    const begins = effectiveStart(row);
    const ends = row.deferredEnd || row.plannedEnd || begins;
    if (history || (begins && day(begins) <= end && day(ends) >= start)) {
      inScope.push(row);
    } else if (includeUpcoming && isUpcomingProgress(row, end)) {
      upcoming.push(row);
    }
  }
  const score = (row: ZhihangChangeProgress) => {
    const { customer, post, delayed } = progressAttention(row);
    return Number(customer) * 4 + Number(post) * 4 + Number(delayed) * 2;
  };
  inScope.sort(
    (a, b) =>
      score(b) - score(a) ||
      effectiveStart(b).localeCompare(effectiveStart(a)) ||
      a.id.localeCompare(b.id),
  );
  upcoming.sort(
    (a, b) =>
      effectiveStart(a).localeCompare(effectiveStart(b)) ||
      a.id.localeCompare(b.id),
  );
  return inScope.concat(upcoming);
}

export function filterProgress(
  rows: ZhihangChangeProgress[],
  focus: ProgressFocus,
  query: string,
) {
  const word = query.trim().toLocaleLowerCase();
  return rows.filter(
    (row) =>
      (focus === 'all' || progressAttention(row)[focus]) &&
      (!word ||
        [
          row.code,
          row.workOrder,
          row.title,
          row.node,
          row.status,
          row.buildings.join(' '),
        ]
          .join(' ')
          .toLocaleLowerCase()
          .includes(word)),
  );
}
