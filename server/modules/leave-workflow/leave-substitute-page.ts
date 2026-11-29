import { BadRequestException } from '@nestjs/common';
import type { LeaveRequestShiftGroup } from '../../../shared/leave-request-impact';
import { originalPostSignature, requiredOriginalPostGroups } from './leave-two-level-substitution';
import {
  LEAVE_SUBSTITUTE_CANDIDATES_PER_PAGE,
  LEAVE_SUBSTITUTE_SHIFTS_PER_PAGE,
  type LeaveShiftAssignmentSelection,
  type LeaveShiftCandidateSet,
  type LeaveSubstitutePageNavigation,
  type LeaveSubstitutePageState,
} from './leave-workflow.types';

export function advanceLeaveSubstitutePage(
  groups: LeaveRequestShiftGroup[],
  candidateSets: LeaveShiftCandidateSet[],
  navigation: LeaveSubstitutePageNavigation,
): LeaveSubstitutePageState {
  const state = navigation.pageState;
  if (!state || !groups[state.shiftIndex]) throw new BadRequestException('替班班次已变化，请从原卡片重新打开');

  const groupByKey = new Set(groups.map(group => group.shiftKey));
  if (state.draft.some(choice => !groupByKey.has(choice.shiftKey))) {
    throw new BadRequestException('替班选择包含无效班次');
  }
  const sets = new Map(candidateSets.map(set => [set.shiftKey, set]));
  const choices = new Map<string, LeaveShiftAssignmentSelection>();
  for (const selection of state.draft) {
    const set = sets.get(selection.shiftKey);
    const candidate = set?.candidates.find(person => person.personRecordId === selection.substitutePersonRecordId);
    if (!candidate) {
      choices.delete(selection.shiftKey);
      continue;
    }
    const details = set?.twoLevelCandidates?.find(row => row.person.personRecordId === candidate.personRecordId);
    const required = requiredOriginalPostGroups(details?.originalGroups || []);
    const signature = required.length ? originalPostSignature(required) : undefined;
    const backfill = signature && signature === selection.originalPostSignature &&
      details?.backfillCandidates.find(person => person.personRecordId === selection.backfillPersonRecordId);
    choices.set(selection.shiftKey, {
      shiftKey: selection.shiftKey,
      substitutePersonRecordId: candidate.personRecordId,
      ...(signature ? { originalPostSignature: signature } : {}),
      ...(backfill ? { backfillPersonRecordId: backfill.personRecordId } : {}),
    });
  }

  let { step, shiftIndex, candidatePage } = state;
  const group = groups[shiftIndex];
  const set = sets.get(group.shiftKey);
  const previous = choices.get(group.shiftKey);
  if (step === 'backfill' && !previous?.originalPostSignature) {
    step = 'substitute';
    candidatePage = 0;
  }
  const backfillOptions = set?.twoLevelCandidates?.find(row => row.person.personRecordId === previous?.substitutePersonRecordId)?.backfillCandidates || [];
  const candidates = step === 'backfill' ? backfillOptions : set?.candidates || [];
  const limit = LEAVE_SUBSTITUTE_CANDIDATES_PER_PAGE;
  if (navigation.pageCommand) {
    const start = candidatePage * limit;
    if (step !== (navigation.pageCommand === 'choose_substitute' ? 'substitute' : 'backfill') ||
        !candidates.slice(start, start + limit).some(person => person.personRecordId === navigation.pageCandidate)) {
      throw new BadRequestException('所选人员已不在本页候选中，请重新选择');
    }

    let next: LeaveShiftAssignmentSelection;
    if (navigation.pageCommand === 'choose_substitute') {
      const personRecordId = navigation.pageCandidate!;
      const details = set?.twoLevelCandidates?.find(row => row.person.personRecordId === personRecordId);
      const required = requiredOriginalPostGroups(details?.originalGroups || []);
      next = previous?.substitutePersonRecordId === personRecordId ? previous : {
        shiftKey: group.shiftKey,
        substitutePersonRecordId: personRecordId,
        ...(required.length ? { originalPostSignature: originalPostSignature(required) } : {}),
      };
    } else {
      if (!previous) throw new BadRequestException('请先选定替班人员');
      if (state.draft.find(choice => choice.shiftKey === group.shiftKey)?.originalPostSignature !== previous.originalPostSignature) {
        throw new BadRequestException('原岗安排已变化，请核对后重新选择补位人员');
      }
      next = { ...previous, backfillPersonRecordId: navigation.pageCandidate };
    }
    choices.set(group.shiftKey, next);
    candidatePage = 0;
    if (next.originalPostSignature && !next.backfillPersonRecordId) {
      step = 'backfill';
    } else if (shiftIndex + 1 < groups.length) {
      shiftIndex += 1;
      step = 'substitute';
    } else {
      step = 'summary';
      shiftIndex = 0;
    }
  } else {
    const lastPage = step === 'summary'
      ? Math.ceil(groups.length / LEAVE_SUBSTITUTE_SHIFTS_PER_PAGE) - 1
      : Math.ceil(candidates.length / limit) - 1;
    candidatePage = Math.min(candidatePage, Math.max(0, lastPage));
  }

  return { step, shiftIndex, candidatePage, draft: [...choices.values()] };
}
