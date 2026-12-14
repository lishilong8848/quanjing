import type {
  CrossBuildingRectification,
  CrossInspectionIssue,
  CrossRectificationStatus,
} from '@shared/risk-inspection.interface';
import { summarizeCrossClosure } from '@shared/cross-inspection-closure';

export const CROSS_STATUS_LABELS: Record<CrossRectificationStatus, string> = {
  pending: '待整改',
  unresolved: '未解决',
  verification: '待验收',
  closed: '已整改',
  unknown: '待核对',
};

export function matchesCrossIssue(issue: CrossInspectionIssue, query: string) {
  if (!query) return true;
  return [issue.description, issue.owner, issue.month, issue.tag, issue.type, issue.rectification,
    issue.building && `南通${issue.building}`, CROSS_STATUS_LABELS[issue.status]]
    .some(value => value?.toLowerCase().includes(query));
}

export interface CrossLedgerFilters {
  building: 'all' | string;
  month: 'all' | string;
  type: 'all' | string;
  status?: string;
  query: string;
}

export function filterCrossLedgerIssues(
  issues: readonly CrossInspectionIssue[],
  filters: CrossLedgerFilters,
): CrossInspectionIssue[] {
  const query = filters.query.trim().toLowerCase();

  return issues.filter(
    (issue) =>
      (filters.building === 'all' || issue.building === filters.building) &&
      (filters.month === 'all' || issue.month === filters.month) &&
      (filters.type === 'all' || issue.type === filters.type) &&
      (!filters.status || filters.status === 'all' || issue.status === filters.status) &&
      matchesCrossIssue(issue, query),
  );
}

export function getPaginationWindow(
  currentPage: number,
  totalPages: number,
): number[] {
  const safeTotalPages = Math.max(1, Math.floor(totalPages));
  const safeCurrentPage = Math.min(
    safeTotalPages,
    Math.max(1, Math.floor(currentPage)),
  );
  const windowSize = Math.min(safeTotalPages, 5);
  const centeredStart = safeCurrentPage - Math.floor(windowSize / 2);
  const start = Math.min(
    Math.max(1, centeredStart),
    safeTotalPages - windowSize + 1,
  );

  return Array.from({ length: windowSize }, (_, index) => start + index);
}

export function getDefaultCrossOverviewMonth(
  months: readonly string[],
  selectedMonth: string,
  now = new Date(),
): string {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: 'numeric',
  }).formatToParts(now).map(({ type, value }) => [type, value]));
  const currentYear = Number(parts.year);
  const currentMonth = Number(parts.month);
  const previousMonth = currentMonth === 1 ? `${currentYear - 1}年12月` : `${currentYear}年${currentMonth - 1}月`;

  if (months.includes(previousMonth)) return previousMonth;
  if (months.includes(selectedMonth)) return selectedMonth;
  return months[0] || previousMonth;
}

export function buildCrossBuildingRectification(
  issues: readonly CrossInspectionIssue[],
  month: string,
): CrossBuildingRectification[] {
  const groups = new Map<string, CrossInspectionIssue[]>();
  for (const issue of issues) {
    if (issue.month !== month || !issue.building) continue;
    const current = groups.get(issue.building) || [];
    current.push(issue);
    groups.set(issue.building, current);
  }

  return [...groups.entries()]
    .sort(([left], [right]) => compareCrossBuildings(left, right))
    .map(([building, buildingIssues]) => {
      const { unknownCount, ...stats } = summarizeCrossClosure(buildingIssues);
      return { building, ...stats, ...(unknownCount > 0 && { unknownCount }) };
    });
}

export function compareCrossBuildings(left: string, right: string): number {
  const order = ['A楼', 'B楼', 'C楼', 'D楼', 'E楼', 'H楼', '110站'];
  const leftIndex = order.indexOf(left);
  const rightIndex = order.indexOf(right);
  if (leftIndex !== -1 || rightIndex !== -1) {
    return (
      (leftIndex === -1 ? Number.MAX_SAFE_INTEGER : leftIndex) -
      (rightIndex === -1 ? Number.MAX_SAFE_INTEGER : rightIndex)
    );
  }
  return left.localeCompare(right, 'zh-CN');
}
