import type { DutyStaffActualRefreshWindow } from './duty-staff-actual-refresh-window';

export interface DutyProgramModifiedRefreshInput {
  recordId: string;
  plannedStaff: string[];
  leaveStaff: string[];
  substituteStaff: string[];
  vacancySubstituteStaff: string[];
  travelStaff: string[];
}

export interface DutyProgramModifiedRefreshItem {
  recordId: string;
  resetText: string;
  finalText: string;
}

export interface DutyProgramModifiedRosterInput
  extends DutyProgramModifiedRefreshInput {
  scheduleDate: string;
  building: string;
  team: string;
  shift: string;
  actualStaff?: string[];
  rawLeaveStaff?: string[];
  rawSubstituteStaff?: string[];
  postReplacements?: { removedStaff: string; addedStaff: string }[];
  approvalVerified?: boolean;
  previous?: DutyRosterRuleState;
}

/** Last verified rule inputs and the people this refresh has actually moved. */
export interface DutyRosterRuleState {
  scheduleDate: string;
  plannedStaff: string[];
  defaultStaff: string[];
  actualStaff: string[];
  addedStaff: string[];
  removedStaff: string[];
  managedAddedStaff: string[];
  restoreStaff: string[];
}

export interface DutyProgramModifiedRosterPlanItem extends DutyProgramModifiedRefreshItem {
  state?: DutyRosterRuleState;
}

function normalizeName(value: string): string {
  return value.trim().replace(/\s+/g, ' ');
}

function normalizeNameForCompare(value: string): string {
  return normalizeName(value).replace(/\s+/g, '');
}

function appendUnique(names: string[], value: string): void {
  const normalized = normalizeName(value);
  const comparable = normalizeNameForCompare(normalized);
  if (!comparable) {
    return;
  }
  if (
    names.some(
      (name) => normalizeNameForCompare(name) === comparable,
    )
  ) {
    return;
  }
  names.push(normalized);
}

function normalizeUniqueNames(values: string[]): string[] {
  const names: string[] = [];
  values.forEach((value) => appendUnique(names, value));
  return names;
}

function buildDutyProgramModifiedStaff(input: DutyProgramModifiedRefreshInput) {
  const plannedStaff = normalizeUniqueNames(input.plannedStaff);
  const leaveNames = new Set(
    input.leaveStaff.map(normalizeNameForCompare).filter(Boolean),
  );
  const substituteStaff = normalizeUniqueNames(input.substituteStaff);
  const nextStaff: string[] = [];
  let substituteIndex = 0;

  plannedStaff.forEach((name) => {
    if (leaveNames.has(normalizeNameForCompare(name))) {
      const substitute = substituteStaff[substituteIndex++];
      if (substitute) {
        appendUnique(nextStaff, substitute);
      }
      return;
    }
    appendUnique(nextStaff, name);
  });

  input.vacancySubstituteStaff.forEach((name) => appendUnique(nextStaff, name));

  const travelNames = new Set(
    input.travelStaff.map(normalizeNameForCompare).filter(Boolean),
  );
  const finalStaff = nextStaff.filter(
    (name) => !travelNames.has(normalizeNameForCompare(name)),
  );

  return { plannedStaff, finalStaff };
}

export function buildDutyProgramModifiedRefreshItem(
  input: DutyProgramModifiedRefreshInput,
): DutyProgramModifiedRefreshItem {
  const { plannedStaff, finalStaff } = buildDutyProgramModifiedStaff(input);

  return {
    recordId: input.recordId,
    resetText: plannedStaff.join(' '),
    finalText: finalStaff.join(' '),
  };
}

const ROTATING_TEAMS = new Set(['shift_a', 'shift_b', 'shift_c', 'shift_d']);

function staffKeys(names: readonly string[]): Set<string> {
  return new Set(names.map(normalizeNameForCompare).filter(Boolean));
}

function sameStaffOrder(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length &&
    left.every((name, i) => normalizeNameForCompare(name) === normalizeNameForCompare(right[i]));
}

function sameStaffMembers(left: readonly string[], right: readonly string[]): boolean {
  const keys = staffKeys(right);
  return left.length === keys.size && left.every((name) => keys.has(normalizeNameForCompare(name)));
}

/**
 * Treat the stored actual roster as authoritative. Only a verified rule
 * change, or a plan change on a roster still following the previous default,
 * may change membership. Remember rule-caused changes so a later cancellation
 * restores the affected staff without undoing independent manual edits.
 */
export function reconcileDutyProgramModifiedRoster(
  input: DutyProgramModifiedRosterInput,
  overlappingStaff: readonly string[] = [],
): DutyProgramModifiedRosterPlanItem {
  const { plannedStaff, finalStaff: plannedResult } = buildDutyProgramModifiedStaff(input);
  const previous = input.previous;
  const actual = normalizeUniqueNames(input.actualStaff ?? (previous ? [] : plannedStaff));
  const resetText = plannedStaff.join(' ');
  if (input.approvalVerified === false) {
    return { recordId: input.recordId, resetText, finalText: (input.actualStaff ?? []).join(' ') };
  }

  const plannedKeys = staffKeys(plannedStaff);
  const actualKeys = staffKeys(actual);
  const explicitRemovals = normalizeUniqueNames([
    ...input.leaveStaff, ...input.travelStaff,
    ...(input.postReplacements ?? []).map(row => row.removedStaff),
  ]);
  const removedStaff = normalizeUniqueNames([...explicitRemovals, ...overlappingStaff]);
  const removedKeys = staffKeys(removedStaff);
  const addedStaff = normalizeUniqueNames([
    ...(input.leaveStaff.length ? input.substituteStaff : []),
    ...input.vacancySubstituteStaff,
    ...(input.postReplacements ?? []).map(row => row.addedStaff),
  ]).filter(name => !removedKeys.has(normalizeNameForCompare(name)));
  const addedKeys = staffKeys(addedStaff);
  const defaultStaff = normalizeUniqueNames([...plannedResult, ...addedStaff])
    .filter(name => !removedKeys.has(normalizeNameForCompare(name)));

  const previousPlanKeys = staffKeys(previous?.plannedStaff ?? []);
  const previousActualKeys = staffKeys(previous?.actualStaff ?? []);
  const previousAddedKeys = staffKeys(previous?.addedStaff ?? []);
  const previousRemovedKeys = staffKeys(previous?.removedStaff ?? []);
  const explicitRemovalKeys = staffKeys(explicitRemovals);
  const next = new Map(actual.map(name => [normalizeNameForCompare(name), name]));
  const restoreStaff: string[] = [];
  const managedAddedStaff: string[] = [];
  const add = (name: string) => next.set(normalizeNameForCompare(name), name);

  // A future plan may legitimately change. An independently edited actual
  // roster should not be replaced by that new template.
  const followsDefault = previous
    ? sameStaffOrder(actual, previous.defaultStaff)
    : sameStaffOrder(actual, plannedStaff);
  if (previous && followsDefault) {
    for (const name of previous.plannedStaff) {
      const key = normalizeNameForCompare(name);
      if (!plannedKeys.has(key) && !addedKeys.has(key)) next.delete(key);
    }
    for (const name of plannedStaff) {
      if (!previousPlanKeys.has(normalizeNameForCompare(name))) add(name);
    }
  }

  // Roll back only automatically introduced coverage whose source has ended.
  for (const name of previous?.managedAddedStaff ?? []) {
    const key = normalizeNameForCompare(name);
    if (addedKeys.has(key)) managedAddedStaff.push(name);
    else if (!plannedKeys.has(key)) next.delete(key);
  }
  for (const name of previous?.restoreStaff ?? []) {
    const key = normalizeNameForCompare(name);
    if (!plannedKeys.has(key) && previousPlanKeys.has(key)) continue;
    if (removedKeys.has(key)) restoreStaff.push(name);
    else add(name);
  }

  // On migration, pending/revoked raw substitutions can still be present in
  // the actual column. Undo only an evidenced stale substitution.
  const rawSubstitutesToCheck = input.rawLeaveStaff?.length ? input.rawSubstituteStaff ?? [] : [];
  const staleKeys = staffKeys(rawSubstitutesToCheck.filter(name => {
    const key = normalizeNameForCompare(name);
    return !addedKeys.has(key) && !plannedKeys.has(key) && next.has(key);
  }));
  if (staleKeys.size) {
    for (const key of staleKeys) next.delete(key);
    for (const name of input.rawLeaveStaff ?? []) {
      const key = normalizeNameForCompare(name);
      if (plannedKeys.has(key) && !removedKeys.has(key)) add(name);
    }
  }

  // A substitute or vacancy that has already been processed may subsequently
  // be edited in the actual roster. Reapply it only for a new rule.
  const rawSubstituteKeys = staffKeys(input.rawSubstituteStaff ?? []);
  const previouslyAppliedLeave = !previous && input.actualStaff !== undefined &&
    input.leaveStaff.length > 0 &&
    input.leaveStaff.every(name => !actualKeys.has(normalizeNameForCompare(name)));
  for (const name of addedStaff) {
    const key = normalizeNameForCompare(name);
    if (previousAddedKeys.has(key)) continue;
    const alreadyApplied = previouslyAppliedLeave && rawSubstituteKeys.has(key) &&
      input.substituteStaff.some(person => normalizeNameForCompare(person) === key);
    if (!alreadyApplied) add(name);
    if (!plannedKeys.has(key) && (!previous || !previousActualKeys.has(key))) {
      managedAddedStaff.push(name);
    }
  }
  for (const name of removedStaff) {
    const key = normalizeNameForCompare(name);
    const newlyRemoved = !previousRemovedKeys.has(key);
    if (next.has(key) ||
        (newlyRemoved && previousActualKeys.has(key)) ||
        (!previous && explicitRemovalKeys.has(key) && plannedKeys.has(key))) {
      appendUnique(restoreStaff, name);
    }
    next.delete(key);
  }

  let finalStaff = [...next.values()];
  if (sameStaffMembers(actual, finalStaff)) finalStaff = actual;
  else if (followsDefault && sameStaffMembers(finalStaff, defaultStaff)) finalStaff = defaultStaff;
  const state: DutyRosterRuleState = {
    scheduleDate: input.scheduleDate,
    plannedStaff, defaultStaff, actualStaff: finalStaff,
    addedStaff, removedStaff,
    managedAddedStaff: normalizeUniqueNames(managedAddedStaff),
    restoreStaff: normalizeUniqueNames(restoreStaff),
  };
  return { recordId: input.recordId, resetText, finalText: finalStaff.join(' '), state };
}

export function buildDutyProgramModifiedRefreshPlan(
  inputs: DutyProgramModifiedRosterInput[],
  window: DutyStaffActualRefreshWindow,
): DutyProgramModifiedRosterPlanItem[] {
  const roster = inputs.map(input => ({ input, result: reconcileDutyProgramModifiedRoster(input) }));
  const overlappingWhite = new Map<string, Set<string>>();
  for (const { input, result } of roster) {
    if (!result.state || !ROTATING_TEAMS.has(input.team) || input.shift !== 'white' || !input.building) continue;
    const confirmed = staffKeys([...(input.actualStaff ?? []), ...result.state.addedStaff]);
    const key = `${input.scheduleDate}:${input.building}`;
    const staff = overlappingWhite.get(key) ?? new Set<string>();
    for (const name of result.state.actualStaff) {
      const person = normalizeNameForCompare(name);
      if (confirmed.has(person)) staff.add(person);
    }
    overlappingWhite.set(key, staff);
  }
  return roster.filter(({ input }) =>
    input.scheduleDate >= window.startDate && input.scheduleDate <= window.endDate,
  ).map(({ input, result }) => {
    const isLongWhite = input.team === 'long_white' && ['', 'white', 'long_white'].includes(input.shift);
    const overlapping = overlappingWhite.get(`${input.scheduleDate}:${input.building}`);
    if (!isLongWhite || !overlapping?.size) return result;
    const explicit = staffKeys(result.state?.addedStaff ?? []);
    const overlappingStaff = input.plannedStaff.filter(name => {
      const key = normalizeNameForCompare(name);
      return overlapping.has(key) && !explicit.has(key);
    });
    return reconcileDutyProgramModifiedRoster(input, overlappingStaff);
  });
}
