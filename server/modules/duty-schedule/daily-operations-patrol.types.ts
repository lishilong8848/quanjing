import type { TodayOperationsKpiBuilding, TodayOperationsKpiBuildingMetricHistoryPeriod } from '../../../shared/today-operations-kpi.interface';

export type DailyOperationsPatrolCheckKey =
  | 'facility'
  | 'schedule'
  | 'plan'
  | 'weather';

export type DailyOperationsPatrolCheckStatus =
  | 'normal'
  | 'alert'
  | 'unavailable';

export interface DailyOperationsPatrolIssue {
  id: string;
  check: DailyOperationsPatrolCheckKey;
  title: string;
  detail: string;
  date: string;
  severity: 'warning' | 'unavailable';
  facilityBuilding?: TodayOperationsKpiBuilding;
  pueCorrection?: {
    building: TodayOperationsKpiBuilding;
    rawValue: number;
    correctedValue?: number;
    resultNote?: string;
    inspectionNote?: string;
  };
}
export interface DailyOperationsPatrolCheckResult {
  key: DailyOperationsPatrolCheckKey;
  label: string;
  status: DailyOperationsPatrolCheckStatus;
  count: number;
  summary: string;
  issues: DailyOperationsPatrolIssue[];
  /** The single day a facility metric check actually evaluated (patrol date - 1). */
  evaluatedDate?: string;
  /** Keep the original readings even when the correction step updates the issue. */
  pueReadings?: {
    building: TodayOperationsKpiBuilding;
    rawValue: number | null;
    issueId?: string;
  }[];
}

export interface DailyOperationsPatrolFacilityMetric {
  key: string;
  label: string;
  unit: string;
  includedBuildings?: readonly TodayOperationsKpiBuilding[];
  history?: TodayOperationsKpiBuildingMetricHistoryPeriod[];
}

export interface DailyOperationsPatrolReport {
  businessDate: string;
  startDate: string;
  endDate: string;
  generatedAt: string;
  evaluatedFacilityPoints: number;
  checks: DailyOperationsPatrolCheckResult[];
  totalIssues: number;
  hasAlerts: boolean;
}
