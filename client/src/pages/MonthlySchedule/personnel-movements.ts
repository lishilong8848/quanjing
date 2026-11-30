import type {
  MonthlySchedule,
  MonthlyScheduleLeaveAssignment,
} from '@shared/api.interface';
import { normalizeDutyStaffDisplayName } from '@shared/duty-staff-name';

export interface DutyStaffActualUpdate {
  recordId: string;
  dutyStaffActual: string[];
}

interface ScheduleWithDutyStaffActual {
  recordId: string;
  dutyStaffActual: string[];
}

interface ScheduleWithPersonnelMovement {
  scheduleDate: string | null;
  building: string;
  buildingText: string;
  shift: string;
  shiftText: string;
  team: string;
  teamText: string;
  leaveStaff: string[];
  substituteStaff: string[];
  leaveAssignments?: MonthlyScheduleLeaveAssignment[];
  travelStaff?: string[];
}

export interface PersonnelMovementLeaveSubstitutionGroup {
  shift: 'white' | 'night' | 'long_white';
  shiftLabel: string;
  leaveStaff: string[];
  substituteStaff: string[];
  assignments?: MonthlyScheduleLeaveAssignment[];
}

const SHIFT_LABELS: Record<PersonnelMovementLeaveSubstitutionGroup['shift'], string> = {
  white: '白', night: '夜', long_white: '长白',
};

export function applyDutyStaffActualUpdates<T extends ScheduleWithDutyStaffActual>(
  schedules: T[],
  updates: DutyStaffActualUpdate[],
): T[] {
  const updatesByRecordId = new Map(
    updates
      .filter((update) => Boolean(update.recordId))
      .map((update) => [update.recordId, update.dutyStaffActual]),
  );
  if (updatesByRecordId.size === 0) {
    return schedules;
  }

  let changed = false;
  const nextSchedules = schedules.map((schedule) => {
    const nextDutyStaffActual = updatesByRecordId.get(schedule.recordId);
    if (!nextDutyStaffActual) {
      return schedule;
    }
    if (
      schedule.dutyStaffActual.length === nextDutyStaffActual.length &&
      schedule.dutyStaffActual.every((name, index) => name === nextDutyStaffActual[index])
    ) {
      return schedule;
    }

    changed = true;
    return {
      ...schedule,
      dutyStaffActual: [...nextDutyStaffActual],
    };
  });

  return changed ? nextSchedules : schedules;
}

export interface PersonnelMovementBuilding {
  building: string;
  buildingName: string;
  leaveStaff: string[];
  substituteStaff: string[];
  travelStaff: string[];
}

interface BuildPersonnelMovementOverviewOptions {
  schedules: ScheduleWithPersonnelMovement[];
  date: string;
  buildingOrder: string[];
  buildingNameMap: Record<string, string>;
}

interface MutablePersonnelMovementBuilding {
  building: string;
  buildingName: string;
  leaveStaff: Set<string>;
  substituteStaff: Set<string>;
  travelStaff: Set<string>;
}

export function readSchedulePersonnelMovements(
  schedules: MonthlySchedule[],
  date: string,
): ScheduleWithPersonnelMovement[] {
  return schedules.flatMap(({ scheduleDate, building, buildingText, shift, shiftText, team, teamText, personnelMovement }) => {
    if (scheduleDate !== date || !personnelMovement) return [];
    const { leaveStaff, substituteStaff, travelStaff } = personnelMovement;
    return [{ scheduleDate, building, buildingText, shift, shiftText, team, teamText, leaveStaff, substituteStaff, travelStaff }];
  });
}

function normalizeBuildingKey(value: string): string {
  const text = value.trim().toUpperCase();
  if (!text) return '';
  if (text.includes('110')) return 'station_110';
  if (text.includes('A楼') || text.includes('A栋') || text === 'A' || text.includes('BUILDING_A')) return 'building_a';
  if (text.includes('B楼') || text.includes('B栋') || text === 'B' || text.includes('BUILDING_B')) return 'building_b';
  if (text.includes('C楼') || text.includes('C栋') || text === 'C' || text.includes('BUILDING_C')) return 'building_c';
  if (text.includes('D楼') || text.includes('D栋') || text === 'D' || text.includes('BUILDING_D')) return 'building_d';
  if (text.includes('E楼') || text.includes('E栋') || text === 'E' || text.includes('BUILDING_E')) return 'building_e';
  if (text.includes('H楼') || text.includes('H栋') || text === 'H' || text.includes('BUILDING_H')) return 'building_h';
  return value;
}

function resolvePersonnelMovementShift(
  schedule: ScheduleWithPersonnelMovement,
): PersonnelMovementLeaveSubstitutionGroup['shift'] | null {
  const text = [
    schedule.shift,
    schedule.shiftText,
    schedule.team,
    schedule.teamText,
  ].filter(Boolean).join(' ');

  if (/long_white|longwhite|长白/i.test(text)) return 'long_white';
  if (/night|夜/i.test(text)) return 'night';
  if (/white|白/i.test(text)) return 'white';
  return null;
}

function splitPersonnelMovementNames(names: string[]): string[] {
  return names
    .flatMap((name) => String(name || '').split(/[\s、,，;；/]+/))
    .map(normalizeDutyStaffDisplayName)
    .filter(Boolean);
}

export function buildLeaveSubstitutionGroupsByBuilding(
  schedules: ScheduleWithPersonnelMovement[],
  date: string,
): Map<string, PersonnelMovementLeaveSubstitutionGroup[]> {
  const shiftOrder: PersonnelMovementLeaveSubstitutionGroup['shift'][] = [
    'white',
    'night',
    'long_white',
  ];
  const groupsByBuilding = new Map<string, Map<
    PersonnelMovementLeaveSubstitutionGroup['shift'],
    {
      leaveStaff: Set<string>;
      substituteStaff: Set<string>;
      assignments: Map<string, MonthlyScheduleLeaveAssignment>;
    }
  >>();

  schedules.forEach((schedule) => {
    const leaveStaff = splitPersonnelMovementNames(schedule.leaveStaff);
    if (schedule.scheduleDate !== date || leaveStaff.length === 0) {
      return;
    }

    const shift = resolvePersonnelMovementShift(schedule);
    const building =
      normalizeBuildingKey(schedule.building) ||
      normalizeBuildingKey(schedule.buildingText);
    if (!shift || !building) {
      return;
    }

    const groups = groupsByBuilding.get(building) || new Map();
    const group = groups.get(shift) || {
      leaveStaff: new Set<string>(),
      substituteStaff: new Set<string>(),
      assignments: new Map<string, MonthlyScheduleLeaveAssignment>(),
    };
    leaveStaff.forEach((name) => group.leaveStaff.add(name));
    splitPersonnelMovementNames(schedule.substituteStaff)
      .forEach((name) => group.substituteStaff.add(name));
    (schedule.leaveAssignments || []).forEach((assignment) => {
      const leaveStaffName = normalizeDutyStaffDisplayName(
        assignment.leaveStaffName,
      );
      if (!leaveStaffName) return;
      const normalizedAssignment: MonthlyScheduleLeaveAssignment = {
        ...assignment,
        leaveStaffName,
        substituteStaff: splitPersonnelMovementNames(
          assignment.substituteStaff,
        ),
      };
      group.assignments.set(
        `${assignment.requestRecordId}:${leaveStaffName}`,
        normalizedAssignment,
      );
    });
    groups.set(shift, group);
    groupsByBuilding.set(building, groups);
  });

  return new Map(
    [...groupsByBuilding.entries()].map(([building, groups]) => [
      building,
      shiftOrder
        .filter((shift) => groups.has(shift))
        .map((shift) => {
          const group = groups.get(shift)!;
          const assignments = [...group.assignments.values()];
          return {
            shift,
            shiftLabel: SHIFT_LABELS[shift],
            leaveStaff: [...group.leaveStaff],
            substituteStaff: [...group.substituteStaff],
            ...(assignments.length > 0 ? { assignments } : {}),
          };
        }),
    ]),
  );
}

function getOrCreateBuilding(
  buildings: Map<string, MutablePersonnelMovementBuilding>,
  building: string,
  buildingName: string,
  buildingNameMap: Record<string, string>,
): MutablePersonnelMovementBuilding {
  const key = normalizeBuildingKey(building) || normalizeBuildingKey(buildingName);
  const stableKey = key || building || buildingName;
  const existing = buildings.get(stableKey);
  if (existing) {
    return existing;
  }

  const created: MutablePersonnelMovementBuilding = {
    building: stableKey,
    buildingName: buildingNameMap[stableKey] || buildingName || stableKey,
    leaveStaff: new Set<string>(),
    substituteStaff: new Set<string>(),
    travelStaff: new Set<string>(),
  };
  buildings.set(stableKey, created);
  return created;
}

function addNames(target: Set<string>, names: string[]): void {
  splitPersonnelMovementNames(names).forEach((name) => target.add(name));
}

export function buildPersonnelMovementOverview({
  schedules,
  date,
  buildingOrder,
  buildingNameMap,
}: BuildPersonnelMovementOverviewOptions): PersonnelMovementBuilding[] {
  const buildings = new Map<string, MutablePersonnelMovementBuilding>();

  schedules.forEach((schedule) => {
    if (schedule.scheduleDate !== date || (!schedule.building && !schedule.buildingText)) return;
    const building = getOrCreateBuilding(buildings, schedule.building, schedule.buildingText, buildingNameMap);
    addNames(building.leaveStaff, schedule.leaveStaff);
    addNames(building.substituteStaff, schedule.substituteStaff);
    addNames(building.travelStaff, schedule.travelStaff || []);
  });

  const orderRank = new Map(buildingOrder.map((building, index) => [building, index]));

  return [...buildings.values()]
    .filter((item) => (
      item.leaveStaff.size > 0 ||
      item.substituteStaff.size > 0 ||
      item.travelStaff.size > 0
    ))
    .sort((a, b) => (
      (orderRank.get(a.building) ?? 999) - (orderRank.get(b.building) ?? 999) ||
      a.buildingName.localeCompare(b.buildingName, 'zh-CN')
    ))
    .map((item) => ({
      building: item.building,
      buildingName: item.buildingName,
      leaveStaff: [...item.leaveStaff],
      substituteStaff: [...item.substituteStaff],
      travelStaff: [...item.travelStaff],
    }));
}
