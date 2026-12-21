import type {
  AliRiskInspectionDashboard,
  AliRiskIssue,
  AliRiskLevel,
  AliRiskStatus,
  CrossInspectionDashboard,
  CrossInspectionIssue,
  RiskDistributionItem,
} from '@shared/risk-inspection.interface';
import { summarizeCrossClosure } from '@shared/cross-inspection-closure';
import { buildCrossBuildingRectification, compareCrossBuildings, matchesCrossIssue } from './dashboard-model';

export interface RiskDashboardFilters {
  specialty: 'all' | string;
  level: 'all' | AliRiskLevel;
  status: 'all' | AliRiskStatus;
}

export const DEFAULT_RISK_FILTERS: RiskDashboardFilters = {
  specialty: 'all',
  level: 'all',
  status: 'all',
};

export type AliMetricListKey =
  | 'historyTotal'
  | 'unclosed'
  | 'overdueUnclosed'
  | 'monthlyAdded'
  | 'rectificationRate'
  | 'monthlyClosed';

export type AliChartIssueScope =
  | { kind: 'severity'; level: AliRiskLevel }
  | { kind: 'status'; status: AliRiskStatus }
  | { kind: 'specialty'; specialty: string }
  | { kind: 'trend'; periodStart: string };

export type CrossMetricListKey = keyof CrossInspectionDashboard['summary'];

export function selectAliMetricIssues(
  dashboard: AliRiskInspectionDashboard,
  key: AliMetricListKey,
): AliRiskIssue[] {
  if (key === 'unclosed') return dashboard.unresolvedIssues.slice();

  return dashboard.issues.filter((issue) => {
    switch (key) {
      case 'historyTotal':
        return true;
      case 'overdueUnclosed':
        return issue.status !== 'completed' && issue.overdueDays > 0;
      case 'monthlyAdded':
        return issue.discoveredAt?.startsWith(dashboard.month);
      case 'rectificationRate':
        return issue.status === 'completed' || issue.status === 'rectifying';
      case 'monthlyClosed':
        return issue.closedAt?.startsWith(dashboard.month);
    }
  });
}

const trendMonthFormat = new Intl.DateTimeFormat('en-CA', {
  year: 'numeric', month: '2-digit', timeZone: 'Asia/Shanghai',
});

function trendMonthFor(dashboard: AliRiskInspectionDashboard) {
  if (dashboard.trendMonth) return dashboard.trendMonth;
  if (!dashboard.syncedAt) return dashboard.month;
  const syncedAt = new Date(dashboard.syncedAt);
  return Number.isNaN(syncedAt.getTime()) ? dashboard.month : trendMonthFormat.format(syncedAt);
}

export function selectAliChartIssues(
  dashboard: AliRiskInspectionDashboard,
  scope: AliChartIssueScope,
): AliRiskIssue[] {
  if (scope.kind === 'trend') {
    const period = resolveAliTrendPeriod(scope.periodStart, trendMonthFor(dashboard));
    if (!period) return [];

    return dashboard.issues.filter(({ discoveredAt }) => {
      const date = discoveredAt?.slice(0, 10);
      return Boolean(date && date >= period.start && date <= period.end);
    });
  }

  return dashboard.issues.filter((issue) => {
    switch (scope.kind) {
      case 'severity':
        return issue.level === scope.level;
      case 'status':
        return (
          issue.status === scope.status &&
          issue.discoveredAt?.startsWith(dashboard.month)
        );
      case 'specialty':
        return issue.specialty === scope.specialty;
    }
  });
}

export function selectCrossMetricIssues(
  dashboard: CrossInspectionDashboard,
  key: CrossMetricListKey,
): CrossInspectionIssue[] {
  switch (key) {
    case 'historyTotal':
    case 'closureRate':
      return dashboard.issues.slice();
    case 'monthlyTotal':
      return dashboard.issues.filter(
        ({ month }) => month === dashboard.selectedMonth,
      );
    case 'legacyTotal':
      return dashboard.legacyIssues.slice();
  }
}

export function filterAliMetricIssues(
  items: readonly AliRiskIssue[],
  query: string,
): AliRiskIssue[] {
  const normalizedQuery = query.trim().toLocaleLowerCase('zh-CN');

  if (!normalizedQuery) {
    return items.slice();
  }

  return items.filter((issue) =>
    [
      issue.description,
      issue.building,
      issue.specialty,
      issue.owner,
      issue.levelLabel,
      issue.statusLabel,
      issue.discoveredAt,
      issue.dueAt,
      issue.closedAt,
    ].some((value) =>
      String(value || '')
        .toLocaleLowerCase('zh-CN')
        .includes(normalizedQuery),
    ),
  );
}

export function filterCrossMetricIssues(
  items: readonly CrossInspectionIssue[],
  query: string,
): CrossInspectionIssue[] {
  const normalizedQuery = query.trim().toLocaleLowerCase('zh-CN');

  if (!normalizedQuery) {
    return items.slice();
  }

  return items.filter(issue => matchesCrossIssue(issue, normalizedQuery));
}

export function getAliRectificationStats(items: readonly AliRiskIssue[]): {
  completed: number;
  eligible: number;
  rate: number;
} {
  const completed = items.filter(({ status }) => status === 'completed').length;
  const eligible = items.filter(
    ({ status }) => status === 'completed' || status === 'rectifying',
  ).length;

  return {
    completed,
    eligible,
    rate: eligible === 0 ? 0 : Math.round((completed / eligible) * 1_000) / 10,
  };
}

export function replaceEditedIssue<T extends { id: string }>(rows: T[], expectedId: string, saved: T): T[] {
  if (saved.id !== expectedId || !rows.some(row => row.id === expectedId)) return rows;
  return rows.map(row => row.id === expectedId ? saved : row);
}

const oneDecimal = (value: number) => Math.round(value * 10) / 10;
const levelLabels: Record<AliRiskLevel, string> = { high: '高风险', medium: '中风险', low: '低风险', 'ultra-low': '超低风险', unknown: '未分级' };
const statusLabels: Record<AliRiskStatus, string> = { completed: '已完成', rectifying: '整改中', suspended: '已挂起', unknown: '状态未知' };
const levelOptions: AliRiskLevel[] = ['low', 'medium', 'high', 'ultra-low', 'unknown'];

function issueDistribution<T extends string>(items: readonly T[], labels: Record<T, string>): RiskDistributionItem[] {
  const counts = new Map<T, number>();
  for (const item of items) counts.set(item, (counts.get(item) || 0) + 1);
  return (Object.keys(labels) as T[]).flatMap(key => counts.has(key) ? [{ key, value: counts.get(key)!, label: labels[key] }] : [])
    .sort((a, b) => b.value - a.value);
}

export function patchAliRiskIssue(data: AliRiskInspectionDashboard, expectedId: string, saved: AliRiskIssue): AliRiskInspectionDashboard {
  const issues = replaceEditedIssue(data.issues, expectedId, saved);
  if (issues === data.issues) return data;
  const previous = data.issues.find(issue => issue.id === expectedId)!;
  const unresolvedIssues = issues.filter(issue => issue.status !== 'completed').sort((a, b) =>
    (a.dueAt || '9999-12-31').localeCompare(b.dueAt || '9999-12-31') || a.id.localeCompare(b.id));
  const overdueIssues = unresolvedIssues.filter(issue => issue.overdueDays > 0).sort((a, b) => b.overdueDays - a.overdueDays);
  const monthly = issues.filter(({ discoveredAt }) => discoveredAt?.startsWith(data.month));
  const counts = new Map<string, { normal: number; overdue: number }>();
  for (const issue of issues) {
    const row = counts.get(issue.specialty) ?? { normal: 0, overdue: 0 };
    if (issue.overdueDays > 0) row.overdue++;
    else row.normal++;
    counts.set(issue.specialty, row);
  }
  const categoryDistribution = data.categoryDistribution.map(category => ({
    ...category, ...(counts.get(category.label) ?? { normal: 0, overdue: 0 }),
  }));
  const changedDates = [previous.discoveredAt?.slice(0, 10), saved.discoveredAt?.slice(0, 10)];
  const trendChanged = (previous.status === 'completed') !== (saved.status === 'completed') || changedDates[0] !== changedDates[1];
  const trendMonth = trendChanged ? trendMonthFor(data) : '';
  return { ...data, issues, unresolvedIssues, overdueIssues, categoryDistribution,
    summary: { ...data.summary, rectificationRate: getAliRectificationStats(issues).rate, monthlyClosed: issues.filter(({ closedAt }) => closedAt?.startsWith(data.month)).length },
    severityDistribution: issueDistribution(issues.map(issue => issue.level), levelLabels),
    statusDistribution: issueDistribution(monthly.map(issue => issue.status), statusLabels),
    completionTrend: !trendChanged ? data.completionTrend : data.completionTrend.map(period => {
      const range = resolveAliTrendPeriod(period.label, trendMonth);
      if (!range || !changedDates.some(day => day && day >= range.start && day <= range.end)) return period;
      let total = 0, completed = 0;
      for (const issue of issues) {
        const day = issue.discoveredAt?.slice(0, 10);
        if (!day || day < range.start || day > range.end) continue;
        total++;
        if (issue.status === 'completed') completed++;
      }
      return { ...period, value: total ? oneDecimal(completed / total * 100) : 0 };
    }),
    options: { ...data.options, levels: levelOptions.filter(level => issues.some(issue => issue.level === level)),
      statuses: (Object.keys(statusLabels) as AliRiskStatus[]).filter(status => unresolvedIssues.some(issue => issue.status === status)) },
  };
}

function crossPeriod(month: string): number {
  const parts = /^(\d{4})年(1[0-2]|0?[1-9])月$/u.exec(month);
  return parts ? Number(parts[1]) * 12 + Number(parts[2]) : 0;
}

export function patchCrossRiskIssue(data: CrossInspectionDashboard, expectedId: string, saved: CrossInspectionIssue, create = false): CrossInspectionDashboard {
  let issues = replaceEditedIssue(data.issues, expectedId, saved);
  if (issues === data.issues && create && saved.id === expectedId) issues = [saved, ...issues];
  if (issues === data.issues) return data;
  const selectedPeriod = crossPeriod(data.selectedMonth);
  const legacyIssues = issues.filter(issue => {
    const period = crossPeriod(issue.month);
    return period > 0 && period < selectedPeriod && (issue.status === 'unresolved' || issue.status === 'pending');
  });
  const { unknownCount: unknownStatuses, rate: closureRate } = summarizeCrossClosure(issues);
  const unknownPeriods = issues.filter(issue => crossPeriod(issue.month) === 0).length;
  return { ...data, issues, legacyIssues, buildingRectification: buildCrossBuildingRectification(issues, data.selectedMonth),
    summary: { historyTotal: issues.length, monthlyTotal: issues.filter(issue => issue.month === data.selectedMonth).length, legacyTotal: legacyIssues.length,
      closureRate },
    warnings: [...data.warnings.filter(warning => !/^\d+ 项(?:整改状态待核对|问题缺少可核对的年月)/u.test(warning)),
      ...(unknownStatuses ? [`${unknownStatuses} 项整改状态待核对，未计入已销项数量。`] : []),
      ...(unknownPeriods ? [`${unknownPeriods} 项问题缺少可核对的年月，未纳入按月和历史遗留统计。`] : [])],
    options: { ...data.options, buildings: [...new Set(issues.map(issue => issue.building).filter(Boolean))].sort(compareCrossBuildings),
      types: [...new Set(issues.map(issue => issue.type).filter(Boolean))],
      months: [...new Set(issues.map(issue => issue.month).filter(month => crossPeriod(month) > 0))].sort((a, b) => crossPeriod(b) - crossPeriod(a)) },
  };
}

export function getRiskDashboardView(
  dashboard: AliRiskInspectionDashboard,
  filters: RiskDashboardFilters,
): AliRiskInspectionDashboard {
  return {
    ...dashboard,
    unresolvedIssues: dashboard.unresolvedIssues.filter(
      (issue) =>
        (filters.specialty === 'all' ||
          issue.specialty === filters.specialty) &&
        (filters.level === 'all' || issue.level === filters.level) &&
        (filters.status === 'all' || issue.status === filters.status),
    ),
  };
}

export function paginateRiskIssues(
  items: readonly AliRiskIssue[],
  page: number,
  pageSize: number,
): AliRiskIssue[] {
  const safePage = Math.max(1, Math.floor(page));
  const safePageSize = Math.max(1, Math.floor(pageSize));
  const start = (safePage - 1) * safePageSize;
  return items
    .slice(start, start + safePageSize)
    .map((issue) => ({ ...issue }));
}

function resolveAliTrendPeriod(
  label: string,
  dashboardMonth: string,
): { start: string; end: string } | null {
  const labelMatch = label.trim().match(/^(\d{1,2})\/(\d{1,2})$/u);
  const monthMatch = dashboardMonth.match(/^(\d{4})-(\d{2})$/u);
  if (!labelMatch || !monthMatch) return null;

  const dashboardYear = Number(monthMatch[1]);
  const dashboardMonthNumber = Number(monthMatch[2]);
  const periodMonth = Number(labelMatch[1]);
  const periodDay = Number(labelMatch[2]);
  let periodYear = dashboardYear;
  if (periodMonth - dashboardMonthNumber > 6) periodYear -= 1;
  if (dashboardMonthNumber - periodMonth > 6) periodYear += 1;

  const start = new Date(Date.UTC(periodYear, periodMonth - 1, periodDay));
  if (Number.isNaN(start.getTime())) return null;
  const end = new Date(start);
  end.setUTCDate(end.getUTCDate() + 6);

  const formatDate = (date: Date) =>
    `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(
      2,
      '0',
    )}-${String(date.getUTCDate()).padStart(2, '0')}`;

  return {
    start: formatDate(start),
    end: formatDate(end),
  };
}
