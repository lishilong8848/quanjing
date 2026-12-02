export const MONTHLY_OPERATION_BUILDINGS = ['A楼', 'B楼', 'C楼', 'D楼', 'E楼', 'H楼', '110站'] as const;

export interface MonthlyPatrolProgressSection {
  summary: string;
  rows: { building?: string; text: string }[];
}

export interface MonthlyPatrolProgress {
  maintenance: MonthlyPatrolProgressSection;
  unplanned: MonthlyPatrolProgressSection;
  training: MonthlyPatrolProgressSection;
  risk: MonthlyPatrolProgressSection;
  drill: MonthlyPatrolProgressSection;
}

export const unavailableMonthlyPatrolProgress = (): MonthlyPatrolProgressSection => ({
  summary: '数据待核对',
  rows: [],
});
