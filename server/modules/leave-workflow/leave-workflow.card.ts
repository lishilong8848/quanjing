import { createHash } from 'node:crypto';
import type {
  LeaveApprovalStageKey,
  LeaveShiftCandidateSet,
  LeaveShiftAssignmentSelection,
  LeaveShiftSubstituteAssignment,
  LeaveSubstituteCandidate,
  LeaveSubstitutePageState,
} from './leave-workflow.types';
import { LEAVE_SUBSTITUTE_CANDIDATES_PER_PAGE, LEAVE_SUBSTITUTE_SHIFTS_PER_PAGE } from './leave-workflow.types';
import { getScheduledHours, type LeaveRequestShiftGroup } from '../../../shared/leave-request-impact';
import { originalPostSignature, requiredOriginalPostGroups } from './leave-two-level-substitution';
import { leaveBackfillFieldName } from './leave-workflow.form-fields';
import { encodeLeaveSubstitutePageDraft } from './leave-substitute-page-payload';

const CARD_MAX_BYTES = 30 * 1024;
const CARD_MAX_ELEMENTS = 200;
const INLINE_SUBSTITUTE_MAX_BYTES = 24 * 1024;
const INLINE_SUBSTITUTE_MAX_ELEMENTS = 100;
const LEAVE_SHIFT_FIELD_PREFIX = 'leave_shift_substitute_';
const SHANGHAI_CARD_TIME_FORMAT = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Shanghai',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});

export interface LeaveCardContext {
  recordId: string;
  applicationKey: string;
  stageKey: LeaveApprovalStageKey;
  stageVersion: number;
  applicantName: string;
  building: string;
  position: string;
  leaveType: string;
  startAt: string;
  endAt: string;
  leaveHours: number;
  approvalDayCount: number;
  reason: string;
  screenshotImageKeys?: string[];
  screenshotStatus?: 'ready' | 'missing' | 'unavailable';
  substituteName?: string;
  substituteRequired?: boolean;
  substituteDecisionRequired?: boolean;
  substituteRequiredChoice?: boolean;
  substituteCandidates?: LeaveSubstituteCandidate[];
  shiftGroups?: LeaveRequestShiftGroup[];
  candidateSets?: LeaveShiftCandidateSet[];
  shiftAssignments?: LeaveShiftSubstituteAssignment[];
  assignmentRevision?: number;
  substitutionReview?: LeaveShiftAssignmentSelection[];
  submissionError?: string;
}

export function buildLeaveApprovalCard(
  context: LeaveCardContext,
): Record<string, unknown> {
  const canPage = !!context.shiftGroups?.length && (context.substituteDecisionRequired
    ? context.substituteRequiredChoice === true
    : context.substituteRequired === true);
  if (canPage && preferPagedSubstitution(context)) return oversizedApprovalView(context);
  let actions: Record<string, unknown>[];
  if (context.substituteDecisionRequired) {
    const substituteDecision = context.substituteRequiredChoice;
    actions = [
      ...(substituteDecision === true
        ? substituteApprovalElements(context)
        : substituteDecision === false
          ? [fullWidthAction('确认审批', 'primary_filled', 'approve', context)]
          : [substituteDecisionForm(context)]),
      ...(substituteDecision === true ? substituteReviewNavigation(context, 'approval') : []),
    ];
  } else if (context.substituteRequired) {
    actions = [
      ...substituteApprovalElements(context),
      ...substituteReviewNavigation(context, 'approval'),
    ];
  } else {
    actions = [fullWidthAction('同意', 'primary_filled', 'approve', context)];
  }
  const details = context.shiftAssignments?.length || context.substituteName
    ? [...summary(context), ...approvalEvidence(context)]
    : compactApprovalDetails(context);
  const card = buildCard('blue', titleForStage(context), [
    ...(context.submissionError ? [{ tag: 'markdown', content: escape(context.submissionError) }] : []),
    ...details,
    ...actions,
    fullWidthViewAction('驳回', 'danger', 'open_rejection', context),
  ]);
  if (!canPage) return assertMultiShiftCardSize(card, context.shiftGroups?.length || 0);
  return fitsInlineSubstitution(card) ? card : oversizedApprovalView(context);
}

function oversizedApprovalView(context: LeaveCardContext): Record<string, unknown> {
  if (context.substitutionReview !== undefined || context.substituteRequiredChoice === true) {
    return startPagedSubstitution(context);
  }
  const state = initialSubstitutePage(context);
  const shiftCount = context.shiftGroups!.length;
  const hasSavedChoices = state.draft.length === shiftCount;
  const wireState: LeaveSubstituteWirePageState = {
    ...state,
    step: hasSavedChoices ? 'summary' : 'substitute',
    draft: encodeLeaveSubstitutePageDraft(state.draft),
  };
  const pageViewKey = leaveSubstitutePageViewKey(context, wireState, 'entry');
  const card = buildCard('blue', titleForStage(context), [
    ...compactApprovalDetails(context, `**替班安排** ${shiftCount} 个班次${hasSavedChoices ? '已有人选，待核对' : '待安排'}`),
    ...(context.submissionError ? [{ tag: 'markdown', content: escape(context.submissionError) }] : []),
    substitutePageButton(context, wireState, pageViewKey, hasSavedChoices ? '核对替班' : '安排替班', undefined, 'open'),
    fullWidthViewAction('驳回', 'danger', 'open_rejection', context),
  ]);
  return assertMultiShiftCardSize(card, shiftCount);
}

function preferPagedSubstitution(context: LeaveCardContext): boolean {
  const groups = context.shiftGroups || [];
  const reviewed = context.substitutionReview;
  const sets = new Map(context.candidateSets?.map((set) => [set.shiftKey, set]));
  const selections = new Map(reviewed?.map((selection) => [selection.shiftKey, selection]));
  let elements = 32;
  for (const group of groups) {
    const set = sets.get(group.shiftKey);
    const selected = selections.get(group.shiftKey);
    const choice = selected && set?.twoLevelCandidates?.find((item) => item.person.personRecordId === selected.substitutePersonRecordId);
    elements += 5 + (choice ? choice.backfillCandidates.length + 3 : set?.candidates.length || 0);
    if (elements > INLINE_SUBSTITUTE_MAX_ELEMENTS) return true;
  }
  return false;
}

function fitsInlineSubstitution(card: Record<string, unknown>): boolean {
  return countCardElements(card) <= INLINE_SUBSTITUTE_MAX_ELEMENTS &&
    Buffer.byteLength(JSON.stringify(card), 'utf8') <= INLINE_SUBSTITUTE_MAX_BYTES;
}

function initialSubstitutePage(context: LeaveCardContext): LeaveSubstitutePageState {
  const draft = new Map((context.shiftAssignments || []).map(assignment => [assignment.shiftKey, assignmentSelection(assignment)]));
  for (const selection of context.substitutionReview || []) draft.set(selection.shiftKey, selection);
  return {
    step: 'substitute', shiftIndex: 0, candidatePage: 0,
    draft: [...draft.values()],
  };
}

function startPagedSubstitution(context: LeaveCardContext, expectedRevision?: number): Record<string, unknown> {
  return buildLeaveSubstitutePageCard(context, initialSubstitutePage(context), expectedRevision);
}

export function buildLeaveSubstitutePageCard(
  context: LeaveCardContext,
  state: LeaveSubstitutePageState,
  expectedRevision?: number,
): Record<string, unknown> {
  const groups = context.shiftGroups || [];
  const adjustment = expectedRevision !== undefined;
  const group = groups[state.shiftIndex];
  if (!group) throw new Error('替班班次已变化，请重新选择');
  const sets = new Map(context.candidateSets?.map((set) => [set.shiftKey, set]));
  const currentSet = sets.get(group.shiftKey);
  const savedAssignments = new Map(context.shiftAssignments?.map((assignment) => [assignment.shiftKey, assignment]));
  const draft = new Map(state.draft.map((selection) => [selection.shiftKey, selection]));
  const selected = groups.map((shift) => {
    const set = sets.get(shift.shiftKey);
    const selection = draft.get(shift.shiftKey);
    const choice = selection && set?.twoLevelCandidates?.find((item) => item.person.personRecordId === selection.substitutePersonRecordId);
    const substitute = set?.twoLevelCandidates ? choice?.person
      : selection && set?.candidates.find((person) => person.personRecordId === selection.substitutePersonRecordId);
    const originalGroups = requiredOriginalPostGroups(choice?.originalGroups || []);
    const backfill = originalGroups.length && selection?.originalPostSignature === originalPostSignature(originalGroups)
      ? choice?.backfillCandidates.find((person) => person.personRecordId === selection.backfillPersonRecordId)
      : undefined;
    const intentionallyEmpty = adjustment && !selection && !savedAssignments.has(shift.shiftKey);
    return { substitute, choice, originalGroups, backfill, complete: intentionallyEmpty || !!substitute && (!originalGroups.length || !!backfill) };
  });
  const missingIndex = selected.findIndex((selection) => !selection.complete);
  const completeCount = selected.reduce((count, selection) => count + Number(selection.complete), 0);
  const wireState = { ...state, draft: encodeLeaveSubstitutePageDraft(state.draft) };
  const pageViewKey = leaveSubstitutePageViewKey(context, wireState, 'editor', expectedRevision);
  const compactOptions: Array<{ text: { tag: 'plain_text'; content: string }; value: string }> = [];
  const nav = (label: string, step: LeaveSubstitutePageState['step'], shiftIndex: number, candidatePage = 0) => {
    compactOptions.push({ text: { tag: 'plain_text', content: label }, value: `page:${step}:${shiftIndex}:${candidatePage}` });
    return substitutePageButton(context, { ...wireState, step, shiftIndex, candidatePage }, pageViewKey, label, expectedRevision);
  };
  const elements: Record<string, unknown>[] = adjustment ? [pagedApplicationSummary(context)] : compactApprovalDetails(context);
  const progress = [
    ...(context.submissionError ? [escape(context.submissionError)] : []),
    `**替班安排 · 已完成 ${completeCount}/${groups.length} 班**`,
  ];

  if (state.step === 'summary') {
    const start = state.candidatePage * LEAVE_SUBSTITUTE_SHIFTS_PER_PAGE;
    const end = Math.min(groups.length, start + LEAVE_SUBSTITUTE_SHIFTS_PER_PAGE);
    const rows = groups.slice(start, end).map((shift, index) => {
      const item = selected[start + index];
      return `${start + index + 1}. ${escape(shift.scheduleDate)} ${escape(shift.shift)} · ${item.substitute ? escape(item.substitute.name) : '待选替班'}${item.originalGroups.length ? ` · ${item.backfill ? `补位 ${escape(item.backfill.name)}` : '待选补位'}` : ''}`;
    });
    const changed = adjustment && state.draft.some((selection) => {
      const current = savedAssignments.get(selection.shiftKey);
      return current?.substitutePersonRecordId !== selection.substitutePersonRecordId ||
        (current?.backfillPersonRecordId || '') !== (selection.backfillPersonRecordId || '') ||
        (current?.originalPostSignature || '') !== (selection.originalPostSignature || '');
    });
    if (adjustment && missingIndex < 0 && !changed) rows.push('替班人员未变更，无需提交。');
    elements.push({ tag: 'markdown', content: [...progress, ...rows].join('\n') });
    if (start > 0) elements.push(nav('上一页班次', 'summary', state.shiftIndex, state.candidatePage - 1));
    if (end < groups.length) elements.push(nav('下一页班次', 'summary', state.shiftIndex, state.candidatePage + 1));
    const returnIndex = missingIndex >= 0 ? missingIndex : state.shiftIndex;
    elements.push(nav(missingIndex >= 0 ? '继续填写' : '返回修改', 'substitute', returnIndex));
    if (missingIndex < 0 && (!adjustment || changed)) {
      const label = adjustment ? '提交替班调整' : '确认审批';
      compactOptions.push({ text: { tag: 'plain_text', content: label }, value: 'finish' });
      elements.push(substitutePageButton(context, wireState, pageViewKey, label, expectedRevision, 'finish'));
    }
  } else {
    const active = selected[state.shiftIndex];
    const backfillStep = state.step === 'backfill' && active.originalGroups.length > 0;
    const choices = backfillStep ? active.choice?.backfillCandidates || [] : currentSet?.candidates || [];
    const current = backfillStep ? active.backfill : active.substitute;
    const start = state.candidatePage * LEAVE_SUBSTITUTE_CANDIDATES_PER_PAGE;
    const page = choices.slice(start, start + LEAVE_SUBSTITUTE_CANDIDATES_PER_PAGE);
    const options = page.map((person) => ({
      text: { tag: 'plain_text' as const, content: pagedCandidateLabel(person, backfillStep ? [] : currentSet?.twoLevelCandidates?.find((item) => item.person.personRecordId === person.personRecordId)?.originalGroups || []) },
      value: person.personRecordId,
    }));
    compactOptions.push(...options.map((option) => ({ ...option, value: `person:${option.value}` })));
    const end = start + page.length;
    const totalPages = Math.max(1, Math.ceil(choices.length / LEAVE_SUBSTITUTE_CANDIDATES_PER_PAGE));
    const saved = savedAssignments.get(group.shiftKey);
    if (adjustment && !backfillStep && saved) {
      const label = `清空本班替班 · ${saved.substituteName}`;
      elements.push(clearShiftSubstituteButton(context, group.shiftKey, label, expectedRevision, pageViewKey));
      compactOptions.push({ text: { tag: 'plain_text', content: label }, value: `clear:${group.shiftKey}` });
    }
    const previous = saved?.substitutePersonRecordId === active.substitute?.personRecordId ? undefined : saved;
    progress.push(
      `**第 ${state.shiftIndex + 1}/${groups.length} 班 · ${backfillStep ? '原岗补位' : '选择替班'}**`,
      shiftSubstituteDetail(group, previous).content,
    );
    if (backfillStep) {
      progress.push(`**为 ${escape(active.substitute?.name)} 的原岗选择补位**`, ...active.originalGroups.map((original) => `${escape(original.buildings.join('、'))} ${escape(original.shift)} · ${escape(formatTime(original.startAt))} 至 ${escape(formatTime(original.endAt))}`));
    }
    progress.push(page.length
      ? `第 ${Math.min(state.candidatePage + 1, totalPages)}/${totalPages} 页 · ${choices.length} 人${current ? ` · 已选 ${escape(current.name)}` : ''}`
      : choices.length ? '本页已更新，请返回其他页选择。' : '本班当前无可选人员。');
    elements.push({ tag: 'markdown', content: progress.join('\n') });
    if (page.length) elements.push({
      tag: 'form',
      name: 'leave_paged_substitute_form',
      elements: [
        {
          tag: 'select_static', name: 'leave_page_candidate', required: true, width: 'fill',
          placeholder: { tag: 'plain_text', content: backfillStep ? '选择原岗补位人员' : '选择该班次替班人员' },
          ...(current && page.some((person) => person.personRecordId === current.personRecordId) ? { initial_option: current.personRecordId } : {}),
          options,
        },
        substitutePageButton(context, wireState, pageViewKey, backfillStep ? '选定补位人员' : '选定替班人员', expectedRevision, backfillStep ? 'choose_backfill' : 'choose_substitute'),
      ],
    });
    if (start > 0) elements.push(nav('上一页人员', state.step, state.shiftIndex, state.candidatePage - 1));
    if (end < choices.length) elements.push(nav('下一页人员', state.step, state.shiftIndex, state.candidatePage + 1));
    if (backfillStep) elements.push(nav('修改本班替班人', 'substitute', state.shiftIndex));
    else if (active.originalGroups.length) elements.push(nav('选择或修改补位', 'backfill', state.shiftIndex));
    if (state.shiftIndex > 0) elements.push(nav('上一班次', 'substitute', state.shiftIndex - 1));
    if (state.shiftIndex + 1 < groups.length) elements.push(nav('下一班次', 'substitute', state.shiftIndex + 1));
    elements.push(nav('核对全部班次', 'summary', state.shiftIndex));
  }
  const commonActions = !adjustment ? [
    ...(context.substituteDecisionRequired ? [fullWidthViewAction('返回审批选项', 'default', 'return_to_approval', context)] : []),
    fullWidthViewAction('驳回', 'danger', 'open_rejection', context),
  ] : [];
  const template = adjustment ? 'orange' : 'blue';
  const title = adjustment ? '请休假替班调整' : titleForStage(context);
  const card = buildCard(template, title, [...elements, ...commonActions]);
  if (fitsInlineSubstitution(card)) return card;
  return assertMultiShiftCardSize(buildCard(template, title, [
    ...elements.filter((element) => element.tag !== 'button' && element.tag !== 'form'),
    {
      tag: 'form', name: 'leave_paged_substitute_form', elements: [
        {
          tag: 'select_static', name: 'leave_page_candidate', required: true, width: 'fill',
          placeholder: { tag: 'plain_text', content: '选择人员或操作' }, options: compactOptions,
        },
        substitutePageButton(context, wireState, pageViewKey, '继续', expectedRevision, 'perform'),
      ],
    },
    ...commonActions,
  ]), groups.length);
}

function assignmentSelection({ shiftKey, substitutePersonRecordId, backfillPersonRecordId, originalPostSignature }: LeaveShiftSubstituteAssignment): LeaveShiftAssignmentSelection {
  return { shiftKey, substitutePersonRecordId, backfillPersonRecordId, originalPostSignature };
}

function clearShiftSubstituteButton(context: LeaveCardContext, shiftKey: string, label: string, expectedRevision: number, pageViewKey?: string) {
  return {
    tag: 'button', type: 'danger', width: 'fill', text: { tag: 'plain_text', content: label },
    behaviors: [{ type: 'callback', value: {
      workflowType: 'leave', version: 1, action: 'clear_shift_substitute', recordId: context.recordId,
      expectedRevision, shiftKey, ...(pageViewKey ? { pageViewKey } : {}),
    } }],
  };
}

function pagedCandidateLabel(person: LeaveSubstituteCandidate, groups: LeaveRequestShiftGroup[]): string {
  const label = [display(person.name), ...groups.map((group) => `${group.buildings.join('/')} ${group.shift}`)].join(' · ');
  const characters = Array.from(label);
  return characters.length > 80 ? `${characters.slice(0, 79).join('')}…` : label;
}

type LeaveSubstituteWirePageState = Omit<LeaveSubstitutePageState, 'draft'> & { draft: string };

function leaveSubstitutePageViewKey(
  context: LeaveCardContext,
  state: LeaveSubstituteWirePageState,
  mode: 'entry' | 'editor',
  expectedRevision?: number,
): string {
  return createHash('sha256').update(JSON.stringify([
    mode, context.recordId, context.applicationKey, context.stageKey, context.stageVersion,
    expectedRevision, state.step, state.shiftIndex, state.candidatePage, state.draft, context.submissionError,
  ])).digest('base64url').slice(0, 22);
}

export function readLeaveSubstitutePageViewKey(card: Record<string, unknown>): string | undefined {
  const elements = (card.body as { elements?: unknown } | undefined)?.elements;
  if (!Array.isArray(elements)) return undefined;
  for (const element of elements) {
    const buttons = element?.tag === 'form' && Array.isArray(element.elements) ? element.elements : [element];
    for (const button of buttons) {
      if (button?.tag !== 'button' || !Array.isArray(button.behaviors)) continue;
      for (const behavior of button.behaviors) {
        const value = behavior?.value;
        if (behavior?.type === 'callback' && value?.workflowType === 'leave' &&
            (value.action === 'substitute_page' || value.action === 'finish_substitute_page') &&
            typeof value.pageViewKey === 'string' && /^[A-Za-z0-9_-]{22}$/u.test(value.pageViewKey)) {
          return value.pageViewKey;
        }
      }
    }
  }
  return undefined;
}

function substitutePageButton(
  context: LeaveCardContext,
  state: LeaveSubstituteWirePageState,
  pageViewKey: string,
  label: string,
  expectedRevision?: number,
  command?: 'choose_substitute' | 'choose_backfill' | 'finish' | 'perform' | 'open',
): Record<string, unknown> {
  const form = command !== undefined && command !== 'finish' && command !== 'open';
  return {
    tag: 'button', type: command ? 'primary_filled' : 'default', width: 'fill',
    ...(form ? { name: 'leave_page_choose', form_action_type: 'submit' } : {}),
    text: { tag: 'plain_text', content: label },
    behaviors: [{ type: 'callback', value: {
      version: 1, workflowType: 'leave', action: command === 'finish' ? 'finish_substitute_page' : 'substitute_page',
      recordId: context.recordId, applicationKey: context.applicationKey, stageKey: context.stageKey,
      stageVersion: context.stageVersion, pageState: state, pageViewKey,
      ...(expectedRevision !== undefined ? { expectedRevision } : {}),
      ...(form ? { command } : {}),
    } }],
  };
}

export function buildLeaveSubstitutionNavigationRetryCard(
  context: LeaveCardContext, selections: LeaveShiftAssignmentSelection[], expectedRevision?: number,
): Record<string, unknown> {
  const adjustment = expectedRevision !== undefined;
  const retryDraft = Object.fromEntries(selections.flatMap(({ shiftKey, substitutePersonRecordId, backfillPersonRecordId, originalPostSignature }) => [
    [shiftSubstituteFieldName(shiftKey), substitutePersonRecordId],
    ...(backfillPersonRecordId && originalPostSignature
      ? [[leaveBackfillFieldName(shiftKey, substitutePersonRecordId, originalPostSignature), backfillPersonRecordId]]
      : []),
  ]));
  const action = adjustment ? 'retry_substitute_adjustment' : 'retry_substitute_review';
  return assertMultiShiftCardSize(buildCard('orange', adjustment ? '请休假替班调整' : titleForStage(context), [
    ...summary(context),
    { tag: 'markdown', content: context.submissionError || (selections.length
      ? '暂时无法打开替班核对页。本次已选人员已保留，可使用原选择重试。'
      : '暂时无法读取替班人员，请稍后重试。') },
    {
      tag: 'button', type: 'primary_filled', width: 'fill',
      text: { tag: 'plain_text', content: '重试' },
      behaviors: [{ type: 'callback', value: {
        version: 1, workflowType: 'leave', action, recordId: context.recordId, retryDraft,
        ...(adjustment ? { expectedRevision } : {
          applicationKey: context.applicationKey, stageKey: context.stageKey, stageVersion: context.stageVersion,
        }),
      } }],
    },
    ...(selections.length ? [adjustment
      ? substituteAdjustmentViewAction('重新选择', { ...context, assignmentRevision: expectedRevision })
      : fullWidthViewAction('重新选择', 'default', 'return_to_approval', context)] : []),
  ]), context.shiftGroups?.length || 0);
}

export function buildLeaveRejectionPromptCard(
  context: LeaveCardContext,
): Record<string, unknown> {
  return buildCard('red', `${applicationTitle(context)} · 填写驳回原因`, [
    ...summary(context),
    ...approvalEvidence(context),
    {
      tag: 'markdown',
      content:
        '<font color="grey">尚未提交驳回；填写原因并确认后才会改变审批状态。</font>',
    },
    rejectionForm(context),
    fullWidthViewAction('取消驳回', 'default', 'return_to_approval', context),
  ]);
}

function substituteDecisionForm(
  context: LeaveCardContext,
): Record<string, unknown> {
  return {
    tag: 'form',
    name: 'leave_substitute_decision',
    elements: [
      substituteRequirementSelector(context),
      {
        tag: 'button',
        name: `leave_substitute_decision_submit:${context.recordId}:${context.stageKey}:${context.stageVersion}`,
        type: 'primary_filled',
        width: 'fill',
        form_action_type: 'submit',
        text: { tag: 'plain_text', content: '确认审批' },
      },
    ],
  };
}

function substituteApprovalElements(context: LeaveCardContext): Record<string, unknown>[] {
  if (!context.substitutionReview?.length || !context.shiftGroups?.length) {
    return [substituteApprovalForm(context)];
  }

  const reviewed = new Map(context.substitutionReview.map(selection => [selection.shiftKey, selection]));
  const reviewedSubstitutes: Record<string, string> = {};
  const details: Record<string, unknown>[] = [];
  for (const group of context.shiftGroups) {
    const selection = reviewed.get(group.shiftKey);
    const choice = context.candidateSets?.find(set => set.shiftKey === group.shiftKey)
      ?.twoLevelCandidates?.find(choice => choice.person.personRecordId === selection?.substitutePersonRecordId);
    if (!choice || requiredOriginalPostGroups(choice.originalGroups).length > 0) {
      return [
        { tag: 'markdown', content: '请确认每班的替班人员并选择所需的原岗补位人员，再提交审批。' },
        substituteApprovalForm(context),
      ];
    }
    reviewedSubstitutes[shiftSubstituteFieldName(group.shiftKey)] = choice.person.personRecordId;
    details.push(shiftSubstituteDetail(group), {
      tag: 'markdown',
      content: `替班人员：${escape(choice.person.name)}`,
    });
  }
  return [
    ...details,
    fullWidthAction('确认审批', 'primary_filled', 'approve', context, reviewedSubstitutes),
  ];
}

function substituteApprovalForm(
  context: LeaveCardContext,
  includeOptionalDecision = false,
): Record<string, unknown> {
  if (context.shiftGroups?.length) {
    return multiShiftSubstituteForm(
      context,
      'approval',
      includeOptionalDecision,
    );
  }
  const hasCurrentSubstitute = Boolean(context.substituteName);
  const decisionResolved = context.substituteRequiredChoice === true;
  const showSubstituteSelection =
    !includeOptionalDecision || context.substituteRequiredChoice === true;
  return {
    tag: 'form',
    name: includeOptionalDecision
      ? 'leave_optional_substitute_approval'
      : 'leave_substitute_approval',
    elements: [
      ...(includeOptionalDecision
        ? [substituteRequirementSelector(context)]
        : []),
      ...(showSubstituteSelection
        ? [
            {
              tag: 'markdown',
              content: `**替班安排**${hasCurrentSubstitute ? '' : '  <font color="red">必填</font>'}\n<font color="grey">${
                hasCurrentSubstitute
                  ? `当前：${escape(context.substituteName)}；可重新选择，未改选则沿用当前人员`
                  : '请选择本次请休假的实际替班人员'
              }</font>`,
            },
            {
              tag: 'select_static',
              name: 'leave_substitute_person_record_id',
              required: !hasCurrentSubstitute,
              width: 'fill',
              placeholder: { tag: 'plain_text', content: '选择替班人员' },
              options: (context.substituteCandidates || []).map((person) => ({
                text: { tag: 'plain_text', content: person.name },
                value: person.personRecordId,
              })),
            },
          ]
        : []),
      {
        tag: 'button',
        name: `leave_approve_submit:${context.recordId}:${context.stageKey}:${context.stageVersion}${includeOptionalDecision ? ':o1' : decisionResolved ? ':d1' : ''}`,
        type: 'primary_filled',
        width: 'fill',
        form_action_type: 'submit',
        text: {
          tag: 'plain_text',
          content: decisionResolved ? '确认审批' : '同意并确认替班人员',
        },
      },
    ],
  };
}

function multiShiftSubstituteForm(
  context: LeaveCardContext,
  mode: 'approval' | 'adjustment',
  includeOptionalDecision = false,
): Record<string, unknown> {
  const groups = context.shiftGroups || [];
  const currentByShiftKey = new Map(
    (context.shiftAssignments || []).map(
      (assignment) => [assignment.shiftKey, assignment] as const,
    ),
  );
  const candidatesByShiftKey = new Map(
    (context.candidateSets || []).map(
      (set) => [set.shiftKey, set.candidates] as const,
    ),
  );
  const reviewByShiftKey = new Map((context.substitutionReview || []).map((selection) => [selection.shiftKey, selection]));
  const reviewing = context.substitutionReview !== undefined;
  const hasOnDutyChoices = (context.candidateSets || []).some((set) => set.twoLevelCandidates?.some((choice) => requiredOriginalPostGroups(choice.originalGroups).length > 0));
  const requireEverySelection =
    mode === 'approval' &&
    (!context.substituteDecisionRequired ||
      context.substituteRequiredChoice === true) &&
    groups.some((group) => !currentByShiftKey.has(group.shiftKey));
  const showShiftElements =
    !includeOptionalDecision || context.substituteRequiredChoice === true;
  const renderedGroups = mode === 'adjustment' && reviewing
    ? groups.filter(group => reviewByShiftKey.has(group.shiftKey))
    : groups;
  const shiftElements = showShiftElements
    ? renderedGroups.flatMap((group) => {
        const current = currentByShiftKey.get(group.shiftKey);
        const selected = reviewByShiftKey.get(group.shiftKey);
        const choices = context.candidateSets?.find((set) => set.shiftKey === group.shiftKey)?.twoLevelCandidates || [];
        const selectedChoice = choices.find((choice) => choice.person.personRecordId === selected?.substitutePersonRecordId);
        const requiredGroups = requiredOriginalPostGroups(selectedChoice?.originalGroups || []);
        if (reviewing && !selectedChoice) throw new Error('替班人员已不可选，请重新选择');
        return [
          shiftSubstituteDetail(group, current),
          {
            tag: 'select_static',
            name: shiftSubstituteFieldName(group.shiftKey),
            required: reviewing || requireEverySelection,
            width: 'fill',
            placeholder: {
              tag: 'plain_text',
              content: reviewing && mode === 'approval'
                ? '确认该班次替班人员'
                : current ? '不修改则沿用当前人员' : '选择该班次替班人员',
            },
            ...(reviewing && mode === 'adjustment' ? { initial_option: selected!.substitutePersonRecordId } : {}),
            options: (candidatesByShiftKey.get(group.shiftKey) || []).filter((person) => !reviewing || person.personRecordId === selected!.substitutePersonRecordId).map(
              (person) => ({
                text: { tag: 'plain_text', content: `${person.name}${choices.find((choice) => choice.person.personRecordId === person.personRecordId)?.originalGroups.map((original) => ` · ${original.buildings.join('/')} ${original.shift}`).join('') || ''}` },
                value: person.personRecordId,
              }),
            ),
          },
          ...(reviewing && selectedChoice && requiredGroups.length ? [
            {
              tag: 'markdown',
              content: `**原岗补位 · ${escape(selectedChoice.person.name)}**\n${requiredGroups.map((original) => `${escape(original.buildings.join('、'))} ${escape(original.shift)} · ${escape(formatTime(original.startAt))} 至 ${escape(formatTime(original.endAt))}`).join('\n')}`,
            },
            {
              tag: 'select_static',
              name: leaveBackfillFieldName(group.shiftKey, selectedChoice.person.personRecordId, originalPostSignature(requiredGroups)),
              required: true,
              width: 'fill',
              placeholder: { tag: 'plain_text', content: '选择原岗补位人员' },
              options: selectedChoice.backfillCandidates.map((person) => ({ text: { tag: 'plain_text', content: person.name }, value: person.personRecordId })),
              ...(mode === 'adjustment' && selected?.backfillPersonRecordId ? { initial_option: selected.backfillPersonRecordId } : {}),
            },
          ] : []),
        ];
      })
    : [];
  const actionName =
    mode === 'approval'
      ? `${hasOnDutyChoices && !reviewing ? 'leave_substitute_review_submit' : 'leave_approve_submit'}:${context.recordId}:${context.stageKey}:${context.stageVersion}:g${groups.length}:r${requireEverySelection ? 1 : 0}${includeOptionalDecision ? ':o1' : context.substituteRequiredChoice === true ? ':d1' : ''}`
      : `${hasOnDutyChoices && !reviewing ? 'leave_substitute_review_update_submit' : 'leave_substitute_update_submit'}:${context.recordId}:${context.assignmentRevision || 0}:g${renderedGroups.length}:r${reviewing ? 1 : 0}`;
  return {
    tag: 'form',
    name: includeOptionalDecision
      ? 'leave_optional_substitute_approval'
      : mode === 'approval'
        ? 'leave_shift_substitute_approval'
        : 'leave_shift_substitute_adjustment',
    elements: [
      ...(includeOptionalDecision
        ? [substituteRequirementSelector(context)]
        : []),
      ...(showShiftElements
        ? [
            {
              tag: 'markdown',
              content:
                mode === 'approval'
                  ? `**逐班次替班安排**${requireEverySelection ? '  <font color="red">每班必填</font>' : ''}`
                  : '**逐班次调整**  <font color="grey">只选择需要修改的班次</font>',
            },
            ...shiftElements,
          ]
        : []),
      {
        tag: 'button',
        name: actionName,
        type: 'primary_filled',
        width: 'fill',
        form_action_type: 'submit',
        text: {
          tag: 'plain_text',
          content:
            mode === 'adjustment'
              ? '提交替班调整'
              : hasOnDutyChoices && !reviewing
              ? '核对替班安排'
              : reviewing || context.substituteDecisionRequired
                ? '确认审批'
                : '同意并确认全部替班',
        },
      },
    ],
  };
}

function substituteReviewNavigation(
  context: LeaveCardContext,
  mode: 'approval' | 'adjustment',
): Record<string, unknown>[] {
  if (mode === 'approval') {
    if (!context.shiftGroups?.length || context.substitutionReview === undefined) return [];
    return [fullWidthViewAction('重新选择', 'default', 'return_to_approval', context)];
  }
  return [substituteAdjustmentViewAction('重新选择', context)];
}

function substituteAdjustmentViewAction(
  label: '调整人员' | '重新选择',
  context: LeaveCardContext,
): Record<string, unknown> {
  return {
    tag: 'button',
    type: label === '调整人员' ? 'primary_filled' : 'default',
    width: 'fill',
    text: { tag: 'plain_text', content: label },
    behaviors: [{
      type: 'callback',
      value: {
        version: 1,
        workflowType: 'leave',
        action: 'return_to_substitute_adjustment',
        recordId: context.recordId,
        expectedRevision: context.assignmentRevision || 0,
      },
    }],
  };
}

function shiftSubstituteDetail(
  group: LeaveRequestShiftGroup,
  current?: LeaveShiftSubstituteAssignment,
): { tag: 'markdown'; content: string } {
  const location = [...group.buildings, ...group.teams].filter(Boolean).join(' · ');
  return {
    tag: 'markdown',
    content: `**${escape(group.scheduleDate)} ${escape(group.shift)}**${
      location ? `  <font color="grey">${escape(location)}</font>` : ''
    }\n<font color="grey">${escape(formatTime(group.startAt))} 至 ${escape(
      formatTime(group.endAt),
    )}${current ? ` · 当前：${escape(current.substituteName)}` : ''}</font>`,
  };
}

function substituteRequirementSelector(
  context: LeaveCardContext,
): Record<string, unknown> {
  const choice = context.substituteRequiredChoice;
  return {
    tag: 'select_static',
    name: 'leave_substitute_requirement',
    required: true,
    width: 'fill',
    placeholder: { tag: 'plain_text', content: '选择是否需要替班' },
    ...(typeof choice === 'boolean'
      ? { initial_option: choice ? 'required' : 'not_required' }
      : {}),
    options: [
      {
        text: { tag: 'plain_text', content: '需要替班' },
        value: 'required',
      },
      {
        text: { tag: 'plain_text', content: '无需替班' },
        value: 'not_required',
      },
    ],
  };
}

function shiftSubstituteFieldName(shiftKey: string): string {
  return `${LEAVE_SHIFT_FIELD_PREFIX}${Buffer.from(shiftKey, 'utf8').toString(
    'base64url',
  )}`;
}

function rejectionForm(context: LeaveCardContext): Record<string, unknown> {
  return {
    tag: 'form',
    name: 'leave_rejection_form',
    direction: 'vertical',
    vertical_spacing: '8px',
    elements: [
      {
        tag: 'input',
        name: 'leave_rejection_reason',
        required: true,
        input_type: 'multiline_text',
        max_length: 500,
        rows: 2,
        width: 'fill',
        label: { tag: 'plain_text', content: '驳回原因' },
        placeholder: {
          tag: 'plain_text',
          content: '驳回时必填，2–500 字',
        },
      },
      {
        tag: 'button',
        name: `leave_reject_submit:${context.recordId}:${context.stageKey}:${context.stageVersion}`,
        type: 'danger',
        width: 'fill',
        form_action_type: 'submit',
        text: { tag: 'plain_text', content: '确认驳回' },
      },
    ],
  };
}

export function buildLeaveProgressCard(
  context: LeaveCardContext,
): Record<string, unknown> {
  return buildCard('blue', `${applicationTitle(context)}已提交`, [
    ...summary(context),
    {
      tag: 'markdown',
      content: '<font color="blue">审批处理中，结果将继续同步到此账号。</font>',
    },
  ]);
}

export function buildLeaveSubstituteAdjustmentCard(
  context: LeaveCardContext,
  expectedRevision: number,
  showEditor = context.substitutionReview !== undefined,
): Record<string, unknown> {
  const cardContext = { ...context, assignmentRevision: expectedRevision };
  const canPage = showEditor && !!context.shiftGroups?.length;
  if (canPage && preferPagedSubstitution(cardContext)) return startPagedSubstitution(cardContext, expectedRevision);
  const form = !showEditor ? undefined : context.shiftGroups?.length
    ? multiShiftSubstituteForm(cardContext, 'adjustment')
    : {
        tag: 'form',
        name: 'leave_substitute_adjustment',
        elements: [
          {
            tag: 'select_static',
            name: 'leave_substitute_person_record_id',
            required: true,
            width: 'fill',
            placeholder: { tag: 'plain_text', content: '选择新的替班人员' },
            options: (context.substituteCandidates || []).map((person) => ({
              text: { tag: 'plain_text', content: person.name },
              value: person.personRecordId,
            })),
          },
          {
            tag: 'button',
            name: `leave_substitute_update_submit:${context.recordId}:${expectedRevision}`,
            type: 'primary_filled',
            width: 'fill',
            form_action_type: 'submit',
            text: { tag: 'plain_text', content: '提交替班调整' },
          },
        ],
      };
  const card = buildCard('orange', '请休假替班调整', [
    ...summary(context),
    ...(context.shiftGroups?.length
      ? []
      : [detail('当前替班', context.substituteName || '未安排')]),
    ...(form ? [form, ...substituteReviewNavigation(cardContext, 'adjustment'),
      ...(context.substitutionReview ? [] : (context.shiftAssignments || []).map(assignment =>
        clearShiftSubstituteButton(cardContext, assignment.shiftKey, `清空 ${assignment.scheduleDate} ${assignment.shift} · ${assignment.substituteName}`, expectedRevision))),
    ] : [
      ...(context.shiftGroups || []).map(group => shiftSubstituteDetail(
        group, context.shiftAssignments?.find(assignment => assignment.shiftKey === group.shiftKey),
      )),
      { tag: 'markdown', content: '<font color="grey">人员无误，无需点击调整。</font>' },
      substituteAdjustmentViewAction('调整人员', cardContext),
    ]),
  ]);
  if (!canPage) return assertMultiShiftCardSize(card, context.shiftGroups?.length || 0);
  return fitsInlineSubstitution(card) ? card : startPagedSubstitution(cardContext, expectedRevision);
}

export function buildLeaveSubstituteAdjustmentTerminalCard(
  context: LeaveCardContext,
  actorName: string,
): Record<string, unknown> {
  const substitutes = [...new Set((context.shiftAssignments || []).map(assignment => assignment.substituteName))];
  const listedSubstitutes = substitutes.slice(0, 8).join('、');
  const currentSubstitutes = substitutes.length > 8 ? `${listedSubstitutes}等 ${substitutes.length} 人` : listedSubstitutes;
  return buildCard('green', '替班调整已提交', [
    ...summary(context),
    detail('当前替班', currentSubstitutes || context.substituteName || '未安排'),
    detail('调整人', actorName),
    {
      tag: 'markdown',
      content: '<font color="green">调整已受理，后台正在同步多维表。</font>',
    },
  ]);
}

export function buildLeaveSubstituteChangeNotificationCard(
  context: LeaveCardContext,
  input: {
    audience: 'previous_substitute' | 'new_substitute' | 'stakeholder';
    previousSubstituteName: string;
    substituteName: string;
    actorName: string;
    shiftChangeSummary?: string;
  },
): Record<string, unknown> {
  const presentation =
    input.audience === 'previous_substitute'
      ? {
          template: 'orange' as const,
          title: '原替班安排已取消',
          message: '您原承担的替班已取消',
        }
      : input.audience === 'new_substitute'
        ? {
            template: 'blue' as const,
            title: '新的替班安排',
            message: '您已被安排为新的替班人员',
          }
        : {
            template: 'orange' as const,
            title: '替班人员已变更',
            message: '审批完成后的替班安排已更新',
          };
  return buildCard(presentation.template, presentation.title, [
    ...summary(context),
    {
      tag: 'markdown',
      content: `<font color="${input.audience === 'new_substitute' ? 'blue' : 'orange'}">${escape(presentation.message)}</font>`,
    },
    detail(
      '替班变更',
      input.shiftChangeSummary ||
        `${input.previousSubstituteName || '未安排'} → ${input.substituteName}`,
    ),
    detail('调整人', input.actorName || '审批人'),
  ]);
}

export function buildLeaveTerminalCard(
  input: LeaveCardContext & {
    outcome: LeaveTerminalOutcome;
    actorName: string;
    message: string;
    rejectionReason?: string;
  },
): Record<string, unknown> {
  const template =
    input.outcome === 'rejected'
      ? 'red'
      : input.outcome === 'approved'
        ? 'green'
        : input.outcome === 'routing_invalidated'
          ? 'red'
          : 'orange';
  const title =
    input.outcome === 'rejected'
      ? '请休假申请已驳回'
      : input.outcome === 'approved'
        ? '请休假申请已通过'
        : input.outcome === 'rerouted'
          ? '请休假审批已转交'
          : input.outcome === 'routing_invalidated'
            ? '请休假审批路由异常'
            : '请休假申请阶段已完成';
  return buildCard(template, title, [
    ...summary(input),
    ...approvalEvidence(input),
    resultSummary(input.actorName, input.message, input.outcome),
    ...(input.outcome === 'rejected' && input.rejectionReason
      ? [detail('驳回原因', input.rejectionReason)]
      : []),
    disabledActionRow(input.outcome),
  ]);
}

export function buildLeaveApprovalValidationCard(context: LeaveCardContext): Record<string, unknown> {
  return buildCard('orange', `${applicationTitle(context)} · 替班安排核验中`, [
    ...summary(context),
    { tag: 'markdown', content: '确认已提交，正在核验当前排班和替班安排。审批结果将在这张卡片更新。' },
    { tag: 'button', type: 'default', width: 'fill', disabled: true, text: { tag: 'plain_text', content: '确认审批' } },
  ]);
}

function buildCard(
  template: 'blue' | 'green' | 'orange' | 'red',
  title: string,
  elements: Array<Record<string, unknown>>,
): Record<string, unknown> {
  return {
    schema: '2.0',
    config: { update_multi: true },
    header: { template, title: { tag: 'plain_text', content: title } },
    body: {
      direction: 'vertical',
      padding: '12px 12px 12px 12px',
      vertical_spacing: '8px',
      elements,
    },
  };
}

function applicationTitle(context: LeaveCardContext): string {
  return context.leaveType === '差旅' ? '差旅申请' : '请休假申请';
}

function titleForStage(context: LeaveCardContext): string {
  return context.stageKey === 'manager'
    ? `${applicationTitle(context)} · 待经理审批`
    : `${applicationTitle(context)} · 待主管审批`;
}

function applicantLine(context: LeaveCardContext): string {
  const identityDetails = [
    normalizeCardBuilding(context.building),
    stripInternalIdentifiers(context.position),
  ]
    .filter(Boolean)
    .join(' · ');
  const name = escape(stripInternalIdentifiers(context.applicantName));
  return `**${name}**${identityDetails ? `  <font color="grey">${escape(identityDetails)}</font>` : ''}`;
}

function applicationDurationMetric(context: LeaveCardContext): { label: string; value: string } {
  if (context.leaveType === '差旅' || !Number.isFinite(context.leaveHours) || context.leaveHours <= 0) {
    return { label: '审批天数', value: `${formatAmount(context.approvalDayCount)} 天` };
  }
  if (!context.shiftGroups?.length) {
    return { label: '请假天数', value: `${formatAmount(context.leaveHours / 8, 3)} 天` };
  }

  let scheduledLeaveHours = 0;
  let days = 0;
  let nights = 0;
  let partialNightHours = 0;
  for (const shift of context.shiftGroups) {
    const scheduledHours = getScheduledHours(shift.kind);
    if (!(shift.leaveHours > 0 && shift.leaveHours <= scheduledHours)) {
      return { label: '请假班次', value: '排班待核对' };
    }
    scheduledLeaveHours += shift.leaveHours;
    if (shift.kind === 'night' || shift.kind === 'station_110_night') {
      if (shift.leaveHours === scheduledHours) nights += 1;
      else partialNightHours += shift.leaveHours;
    } else {
      days += shift.leaveHours / scheduledHours;
    }
  }

  // The application total counts overlapping hours once. Distinct shift groups can overlap.
  if (scheduledLeaveHours !== context.leaveHours) return { label: '请假班次', value: '排班待核对' };
  if (!nights && !partialNightHours) return { label: '请假天数', value: `${formatAmount(days, 3)} 天` };

  const parts: string[] = [];
  if (days) parts.push(`${formatAmount(days, 3)} 天`);
  if (nights) parts.push(`${nights} 个夜班`);
  if (partialNightHours) parts.push(`夜班 ${formatAmount(partialNightHours)} 小时`);
  return { label: '请假班次', value: parts.join(' + ') };
}

function pagedApplicationSummary(context: LeaveCardContext): { tag: 'markdown'; content: string } {
  const duration = applicationDurationMetric(context);
  return {
    tag: 'markdown',
    content: [
      applicantLine(context),
      '**申请概览**',
      `类型 ${escape(context.leaveType)} · 申请工时 ${formatAmount(context.leaveHours)} 小时 · ${duration.label} ${duration.value}`,
      `**申请时段** ${escape(formatTime(context.startAt))} 至 ${escape(formatTime(context.endAt))}`,
      `**原因** ${escape(context.reason)}`,
    ].join('\n'),
  };
}

function compactApprovalDetails(context: LeaveCardContext, note?: string): Record<string, unknown>[] {
  const overview = pagedApplicationSummary(context);
  const [legend, ...attachments] = approvalEvidence(context);
  if (note) overview.content += `\n${note}`;
  if (legend?.tag === 'markdown') overview.content += `\n${legend.content}`;
  return [overview, ...attachments];
}

function summary(context: LeaveCardContext): Array<Record<string, unknown>> {
  const duration = applicationDurationMetric(context);
  return [
    {
      tag: 'markdown',
      content: applicantLine(context),
    },
    {
      tag: 'markdown',
      content: '**申请概览**',
    },
    {
      tag: 'column_set',
      horizontal_spacing: '8px',
      columns: [
        metricColumn('类型', context.leaveType),
        metricColumn('申请工时', `${formatAmount(context.leaveHours)} 小时`),
        metricColumn(duration.label, duration.value),
      ],
    },
    detail(
      '申请时段',
      `${formatTime(context.startAt)} 至 ${formatTime(context.endAt)}`,
    ),
    detail('原因', context.reason),
    ...((context.shiftAssignments || []).length
      ? [
          {
            tag: 'markdown',
            content: `**逐班次替班**\n${[...(context.shiftAssignments || [])]
              .sort((left, right) =>
                left.shiftKey.localeCompare(right.shiftKey),
              )
              .map(
                (assignment) =>
                  `${escape(assignment.scheduleDate)} ${escape(
                    assignment.shift,
                  )}：**${escape(assignment.substituteName)}**${(assignment.originalPostBackfills || []).map((backup) => `\n原岗补位 ${escape(backup.group.buildings.join('、'))} ${escape(backup.group.scheduleDate)} ${escape(backup.group.shift)} ${escape(backup.group.startAt.slice(11))}–${escape(backup.group.endAt.slice(11))}：**${escape(backup.substituteName)}**`).join('')}`,
              )
              .join('\n')}`,
          },
        ]
      : []),
    ...(context.substituteName
      ? [detail('替班人员', context.substituteName)]
      : []),
  ];
}

function approvalEvidence(
  context: LeaveCardContext,
): Array<Record<string, unknown>> {
  const imageKey = (context.screenshotImageKeys || []).find((value) =>
    /^img_[A-Za-z0-9_-]{1,300}$/u.test(String(value || '').trim()),
  );
  if (imageKey) {
    return [
      {
        tag: 'markdown',
        content: '**流程截图**  <font color="grey">审批依据</font>',
      },
      {
        tag: 'img',
        img_key: imageKey,
        alt: { tag: 'plain_text', content: '请休假流程截图' },
      },
    ];
  }
  if (
    context.screenshotStatus === 'missing' ||
    context.screenshotStatus === 'unavailable'
  ) {
    return [
      {
        tag: 'markdown',
        content:
          context.screenshotStatus === 'missing'
            ? '**流程截图**  <font color="orange">未找到已提交截图</font>'
            : '**流程截图**  <font color="orange">截图暂不可预览，不影响审批操作</font>',
      },
    ];
  }
  return [];
}

function metricColumn(label: string, value: unknown): Record<string, unknown> {
  return {
    tag: 'column',
    width: 'weighted',
    weight: 1,
    elements: [
      {
        tag: 'markdown',
        content: `**${escape(display(value))}**\n<font color="grey">${escape(label)}</font>`,
      },
    ],
  };
}

function detail(label: string, value: unknown): Record<string, unknown> {
  return {
    tag: 'div',
    text: {
      tag: 'lark_md',
      content: `<font color="grey">${escape(label)}</font>\n**${escape(display(value))}**`,
    },
  };
}

function resultSummary(
  actorName: string,
  message: string,
  outcome: LeaveTerminalOutcome,
): Record<string, unknown> {
  const color =
    outcome === 'rejected' || outcome === 'routing_invalidated'
      ? 'red'
      : outcome === 'approved'
        ? 'green'
        : 'orange';
  return {
    tag: 'markdown',
    content: `**处理结果**\n<font color="${color}">${escape(message)}</font>\n<font color="grey">处理人：${escape(actorName)}</font>`,
  };
}

function disabledActionRow(
  outcome: LeaveTerminalOutcome,
): Record<string, unknown> {
  if (outcome === 'rerouted' || outcome === 'routing_invalidated') {
    return {
      tag: 'column_set',
      horizontal_spacing: '8px',
      columns: [
        disabledActionColumn('原审批已失效'),
        disabledActionColumn('不可操作'),
      ],
    };
  }
  const approved = outcome !== 'rejected';
  return {
    tag: 'column_set',
    horizontal_spacing: '8px',
    columns: [
      disabledActionColumn(approved ? '已同意' : '同意'),
      disabledActionColumn(approved ? '驳回' : '已驳回'),
    ],
  };
}

type LeaveTerminalOutcome =
  | 'approved'
  | 'rejected'
  | 'stage_approved'
  | 'rerouted'
  | 'routing_invalidated';

function disabledActionColumn(label: string): Record<string, unknown> {
  return {
    tag: 'column',
    width: 'weighted',
    weight: 1,
    elements: [
      {
        tag: 'button',
        type: 'default',
        width: 'fill',
        disabled: true,
        disabled_tips: { tag: 'plain_text', content: '该申请已处理' },
        text: { tag: 'plain_text', content: label },
      },
    ],
  };
}

function actionColumn(
  label: string,
  type: 'primary_filled' | 'danger',
  action: 'approve' | 'reject',
  context: LeaveCardContext,
  reviewedSubstitutes?: Record<string, string>,
): Record<string, unknown> {
  return {
    tag: 'column',
    width: 'weighted',
    weight: 1,
    elements: [
      {
        tag: 'button',
        type,
        width: 'fill',
        text: { tag: 'plain_text', content: label },
        behaviors: [
          {
            type: 'callback',
            value: {
              version: 1,
              workflowType: 'leave',
              action: reviewedSubstitutes ? 'approve_reviewed_substitution' : action,
              recordId: context.recordId,
              applicationKey: context.applicationKey,
              stageKey: context.stageKey,
              stageVersion: context.stageVersion,
              ...(reviewedSubstitutes
                ? { reviewedSubstitutes, ...(context.substituteDecisionRequired ? { substituteRequired: true } : {}) }
                : context.substituteRequiredChoice === false
                ? { substituteRequired: false }
                : {}),
            },
          },
        ],
      },
    ],
  };
}

function fullWidthAction(
  label: string,
  type: 'primary_filled' | 'danger',
  action: 'approve',
  context: LeaveCardContext,
  reviewedSubstitutes?: Record<string, string>,
): Record<string, unknown> {
  return actionColumn(label, type, action, context, reviewedSubstitutes).elements[0] as Record<
    string,
    unknown
  >;
}

function fullWidthViewAction(
  label: string,
  type: 'default' | 'danger',
  action: 'open_rejection' | 'return_to_approval',
  context: LeaveCardContext,
): Record<string, unknown> {
  return {
    tag: 'button',
    type,
    width: 'fill',
    text: { tag: 'plain_text', content: label },
    behaviors: [
      {
        type: 'callback',
        value: {
          version: 1,
          workflowType: 'leave',
          action,
          recordId: context.recordId,
          applicationKey: context.applicationKey,
          stageKey: context.stageKey,
          stageVersion: context.stageVersion,
        },
      },
    ],
  };
}

function formatTime(value: string): string {
  const normalized = display(value);
  const timestamp = Date.parse(normalized);
  if (!Number.isFinite(timestamp)) return normalized.replace(/T/u, ' ');
  const parts = SHANGHAI_CARD_TIME_FORMAT.formatToParts(timestamp);
  const read = (type: Intl.DateTimeFormatPartTypes): string =>
    parts.find((part) => part.type === type)?.value || '';
  return `${read('year')}-${read('month')}-${read('day')} ${read('hour')}:${read('minute')}`;
}

function normalizeCardBuilding(value: unknown): string {
  const normalized = stripInternalIdentifiers(value)
    .replace(/\s+/gu, '')
    .toUpperCase();
  const building = /^(A|B|C|D|E|H)(?:楼)?$/u.exec(normalized);
  if (building) return `${building[1]}楼`;
  return /^110(?:站)?$/u.test(normalized) ? '110站' : '';
}

function stripInternalIdentifiers(value: unknown): string {
  return display(value)
    .replace(/(?:opt|ou_|rec)[A-Za-z0-9_-]{3,}/gu, '')
    .replace(/\s+/gu, ' ')
    .trim();
}

function formatAmount(value: number, digits = 2): string {
  return Number.isFinite(value)
    ? Number(value.toFixed(digits)).toString()
    : '未提供';
}

function display(value: unknown): string {
  const normalized = String(value ?? '')
    .normalize('NFC')
    .replace(/[\u0000-\u001f\u007f-\u009f]/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
  return normalized || '未提供';
}

function escape(value: unknown): string {
  return display(value).replace(/[\\`*_{}\[\]<>!|~()]/gu, '\\$&');
}

function assertMultiShiftCardSize(
  card: Record<string, unknown>,
  groupCount: number,
): Record<string, unknown> {
  if (
    groupCount > 0 &&
    Buffer.byteLength(JSON.stringify(card), 'utf8') > CARD_MAX_BYTES
  ) {
    throw new Error(`飞书逐班次替班卡片超过 30 KB：班次数 ${groupCount}`);
  }
  if (countCardElements(card) > CARD_MAX_ELEMENTS) {
    const body = card.body as { elements: Record<string, unknown>[] };
    body.elements = compactCardText(body.elements);
    if (countCardElements(card) > CARD_MAX_ELEMENTS) {
      throw new Error(`飞书请休假卡片完整保留候选项后仍超过 ${CARD_MAX_ELEMENTS} 个元素`);
    }
  }
  return card;
}

// The Card JSON 2.0 limit also counts nested elements, including option labels.
function countCardElements(value: unknown): number {
  if (!value || typeof value !== 'object') return 0;
  let count = 'tag' in value && typeof value.tag === 'string' ? 1 : 0;
  for (const child of Object.values(value)) count += countCardElements(child);
  return count;
}

function compactCardText(elements: Record<string, unknown>[]): Record<string, unknown>[] {
  const result: Record<string, unknown>[] = [];
  let lines: string[] = [];
  for (const element of elements) {
    const text = element.tag === 'div' ? element.text : element;
    if (Object.keys(element).length === 2 && text && typeof text === 'object'
        && Object.keys(text).length === 2 && 'tag' in text
        && (element.tag === 'markdown' || (element.tag === 'div' && text.tag === 'lark_md'))
        && 'content' in text && typeof text.content === 'string') {
      lines.push(text.content);
    } else {
      if (lines.length) result.push({ tag: 'markdown', content: lines.join('\n\n') });
      lines = [];
      result.push(element);
    }
  }
  if (lines.length) result.push({ tag: 'markdown', content: lines.join('\n\n') });
  return result;
}
