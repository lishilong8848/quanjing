import type { TodayOperationsKpiBuilding } from '../../../shared/today-operations-kpi.interface';

export const PUE_BUILDINGS = ['A楼', 'B楼', 'C楼', 'D楼', 'E楼'] as const;

export function pueRange(building: TodayOperationsKpiBuilding) {
  const [min, max] = building === 'E楼' ? [1.1, 1.7] : [1, 1.5];
  return { min, max, label: `${min}～${max}` };
}

export function isNormalPue(building: TodayOperationsKpiBuilding, value: number): boolean {
  const { min, max } = pueRange(building);
  return Number.isFinite(value) && value >= min && value <= max;
}
