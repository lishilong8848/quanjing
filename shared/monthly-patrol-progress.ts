export const MONTHLY_OPERATION_BUILDINGS = ['A楼', 'B楼', 'C楼', 'D楼', 'E楼', 'H楼', '110站'] as const;

export interface MonthlyPatrolException {
  title: string;
  code: string;
  detail: string;
}

export interface MonthlyPatrolDrillItem {
  building: string;
  title: string;
  planId: string;
  actualTime?: string;
  plannedTime?: string;
}

export interface MonthlyPatrolProgressSection {
  summary: string;
  rows: { building?: string; text: string; exceptions?: MonthlyPatrolException[] }[];
  drillDetails?: {
    registered: number;
    pendingReview: MonthlyPatrolDrillItem[];
    pendingDrill: MonthlyPatrolDrillItem[];
  };
  // Earlier saved morning briefs only have summary and rows.
  counts?: {
    total: number;
    completed: number;
    running?: number;
    overdue?: number;
    missingBuilding?: number;
    differences?: number;
  };
}

export interface MonthlyPatrolProgress {
  maintenance: MonthlyPatrolProgressSection;
  // Older saved briefs may contain this section. New patrol cards omit it.
  unplanned?: MonthlyPatrolProgressSection;
  training: MonthlyPatrolProgressSection;
  risk: MonthlyPatrolProgressSection;
  drill: MonthlyPatrolProgressSection;
  stocktake?: MonthlyPatrolProgressSection;
}

export const unavailableMonthlyPatrolProgress = (): MonthlyPatrolProgressSection => ({
  summary: '数据待核对',
  rows: [],
});
