import type { LeaveRequestShiftGroup } from '../../../shared/leave-request-impact';
import { advanceLeaveSubstitutePage } from './leave-substitute-page';
import { parseLeaveLongConnectionCardAction } from './leave-workflow.callback';
import { buildLeaveApprovalCard } from './leave-workflow.card';
import { LeaveWorkflowService } from './leave-workflow.service';
import type { LeaveShiftCandidateSet, LeaveSubstitutePageState } from './leave-workflow.types';

function shift(day: string): LeaveRequestShiftGroup {
  const startAt = `${day}T09:00`;
  const endAt = `${day}T18:00`;
  return { shiftKey: `${startAt}__${endAt}`, scheduleDate: day, startAt, endAt, kind: 'white', shift: '白班',
    buildings: ['A楼'], teams: ['一班'], scheduleRecordIds: [`rec_${day}`], leaveHours: 8 };
}

const person = (id: string) => ({ personRecordId: `rec_${id}`, openId: `ou_${id}`, name: `测试${id}`, position: '值班员', buildings: ['A楼'] });
const groups = [shift('2026-11-29'), shift('2026-12-01')];
const firstShiftCandidates = Array.from({ length: 60 }, (_, index) => person(String(index)));
const backfills = Array.from({ length: 51 }, (_, index) => person(`backup_${index}`));
const lastShiftCandidate = person('last');
const candidateSets: LeaveShiftCandidateSet[] = [
  { shiftKey: groups[0].shiftKey, candidates: firstShiftCandidates, twoLevelCandidates: firstShiftCandidates.map(primary => ({
    person: primary,
    originalGroups: primary.personRecordId === 'rec_50' ? [shift('2026-11-28')] : [],
    backfillCandidates: backfills,
  })) },
  { shiftKey: groups[1].shiftKey, candidates: [lastShiftCandidate], twoLevelCandidates: [
    { person: lastShiftCandidate, originalGroups: [], backfillCandidates: [] },
  ] },
];
const firstPage: LeaveSubstitutePageState = { step: 'substitute', shiftIndex: 0, candidatePage: 0, draft: [] };

const stage = { key: 'supervisor', version: 1, approverOpenIds: ['ou_approver'] };
const recordId = 'rec_long_leave';
const messageId = 'om_long_leave';
const application = {
  key: `leave:${recordId}`, recordId, status: 'supervisor_pending', currentStage: stage,
  stageCards: [{ messageId, recipientOpenId: 'ou_approver', businessKey: `leave:${recordId}:stage:supervisor:1:ou_approver` }],
  snapshot: {
    applicantName: '测试申请人', startAt: groups[0].startAt, endAt: groups[1].endAt,
    substituteRequired: true, shiftGroups: groups, shiftAssignments: [], candidateSets,
  },
};
const view = { recordId, messageId, actorOpenId: 'ou_approver', stageKey: 'supervisor' as const,
  stageVersion: 1, view: 'substitute_page' as const, pageState: { ...firstPage, candidatePage: 2 } };

describe('large leave substitution cards', () => {
  const previousAppId = process.env.FEISHU_APP_ID;

  beforeEach(() => { process.env.FEISHU_APP_ID = 'cli_leave_paging_fixture'; });
  afterEach(() => {
    if (previousAppId === undefined) delete process.env.FEISHU_APP_ID;
    else process.env.FEISHU_APP_ID = previousAppId;
  });

  it('reaches the last candidate and backfill pages, keeps the cross-month draft, and invalidates old backfill on replacing a primary', () => {
    const choose = (pageState: LeaveSubstitutePageState, pageCommand: 'choose_substitute' | 'choose_backfill', pageCandidate: string) =>
      advanceLeaveSubstitutePage(groups, candidateSets, { pageState, pageCommand, pageCandidate });
    expect(() => choose(firstPage, 'choose_substitute', 'rec_50')).toThrow('不在本页候选');
    const placeholder = choose({ ...firstPage, candidatePage: 2 }, 'choose_substitute', 'rec_50');
    expect(placeholder).toMatchObject({ step: 'backfill', shiftIndex: 0, candidatePage: 0 });
    expect(placeholder.draft[0]).toMatchObject({ substitutePersonRecordId: 'rec_50', originalPostSignature: expect.any(String) });
    const outdated = { ...placeholder, draft: [{ ...placeholder.draft[0], originalPostSignature: 'a'.repeat(64) }] };
    expect(() => choose(outdated, 'choose_backfill', 'rec_backup_0')).toThrow('原岗安排已变化');
    const filled = choose({ ...placeholder, candidatePage: 2 }, 'choose_backfill', 'rec_backup_50');
    expect(filled).toMatchObject({ step: 'substitute', shiftIndex: 1 });
    expect(filled.draft[0].backfillPersonRecordId).toBe('rec_backup_50');
    const summary = choose(filled, 'choose_substitute', 'rec_last');
    expect(summary).toMatchObject({ step: 'summary', draft: [
      { shiftKey: groups[0].shiftKey, substitutePersonRecordId: 'rec_50', backfillPersonRecordId: 'rec_backup_50' },
      { shiftKey: groups[1].shiftKey, substitutePersonRecordId: 'rec_last' },
    ] });
    const updated = choose({ ...summary, step: 'substitute', shiftIndex: 0 }, 'choose_substitute', 'rec_2');
    expect(updated.draft).toEqual([
      { shiftKey: groups[0].shiftKey, substitutePersonRecordId: 'rec_2' },
      summary.draft[1],
    ]);
  });

  it('updates only the original authorized card and reuses the captured candidate list', async () => {
    const store = {
      getApplication: jest.fn().mockResolvedValue(application),
      claimStageAction: jest.fn(),
    };
    const gateway = { patchInteractiveCard: jest.fn(), sendInteractiveCard: jest.fn() };
    const bitable = { getCachedActivePersonnelDirectory: jest.fn() };
    const service = new LeaveWorkflowService(store as never, gateway as never, bitable as never, undefined,
      { canUseFeishuBusinessIdentity: () => true } as never);
    await expect(service.prepareApprovalCardNavigation({ ...view, messageId: 'om_another_card' })).rejects.toThrow('不匹配');
    store.getApplication.mockClear();
    const patch = await service.prepareApprovalCardNavigation(view);
    expect(store.getApplication).toHaveBeenCalledTimes(1);
    expect(gateway.patchInteractiveCard).not.toHaveBeenCalled();
    await patch();
    expect(gateway.patchInteractiveCard.mock.calls[0][0]).toBe(messageId);
    expect(JSON.stringify(gateway.patchInteractiveCard.mock.calls[0][1])).toContain('测试59');
    expect(bitable.getCachedActivePersonnelDirectory).not.toHaveBeenCalled();
    expect(gateway.sendInteractiveCard).not.toHaveBeenCalled();
    expect(store.claimStageAction).not.toHaveBeenCalled();
    expect(store.getApplication).toHaveBeenCalledTimes(3);
  });

  it('opens the first candidate page from the compact approval card on the original message', async () => {
    const card = buildLeaveApprovalCard({
      recordId, applicationKey: application.key, stageKey: view.stageKey, stageVersion: stage.version,
      ...application.snapshot, building: 'A楼', position: '值班员', leaveType: '年假',
      leaveHours: 16, approvalDayCount: 2, reason: '测试请休假',
    });
    const { elements } = card.body as { elements: Array<{
      tag: string;
      text?: { content: string };
      behaviors?: Array<{ value: unknown }>;
    }> };
    const open = elements.find(element => element.tag === 'button' && element.text?.content === '安排替班');
    expect(open?.behaviors?.[0]?.value).toMatchObject({ action: 'substitute_page' });
    expect(JSON.stringify(card)).not.toContain('leave_page_candidate');
    const action = parseLeaveLongConnectionCardAction({
      event_type: 'card.action.trigger', operator: { open_id: view.actorOpenId },
      context: { open_message_id: messageId },
      action: { tag: 'button', value: open?.behaviors?.[0]?.value },
    });
    expect(action).toMatchObject({ kind: 'view', view: 'substitute_page', pageState: firstPage });
    if (action.kind !== 'view') throw new Error('替班入口未解析为卡片导航');

    const store = { getApplication: jest.fn().mockResolvedValue(application), claimStageAction: jest.fn() };
    const gateway = { patchInteractiveCard: jest.fn(), sendInteractiveCard: jest.fn() };
    const bitable = {
      getCachedActivePersonnelDirectory: jest.fn(),
      getCachedLeaveRequestImpactSchedules: jest.fn(),
    };
    const service = new LeaveWorkflowService(store as never, gateway as never, bitable as never, undefined,
      { canUseFeishuBusinessIdentity: () => true } as never);
    const patch = await service.prepareApprovalCardNavigation(action);
    expect(gateway.patchInteractiveCard).not.toHaveBeenCalled();
    expect(bitable.getCachedActivePersonnelDirectory).not.toHaveBeenCalled();
    expect(bitable.getCachedLeaveRequestImpactSchedules).not.toHaveBeenCalled();
    await patch();

    expect(gateway.patchInteractiveCard).toHaveBeenCalledTimes(1);
    const [target, updatedCard] = gateway.patchInteractiveCard.mock.calls[0];
    const form = updatedCard.body.elements.find((element: { tag: string }) => element.tag === 'form');
    const select = form.elements.find((element: { name?: string }) => element.name === 'leave_page_candidate');
    expect(target).toBe(messageId);
    expect(select.options.map((option: { value: string }) => option.value))
      .toEqual(firstShiftCandidates.slice(0, 24).map(candidate => candidate.personRecordId));
    expect(bitable.getCachedActivePersonnelDirectory).not.toHaveBeenCalled();
    expect(bitable.getCachedLeaveRequestImpactSchedules).not.toHaveBeenCalled();
    expect(store.claimStageAction).not.toHaveBeenCalled();
    expect(gateway.sendInteractiveCard).not.toHaveBeenCalled();
  });

  it('discards an old page request queued while the current selection is being displayed', async () => {
    const store = { getApplication: jest.fn().mockResolvedValue(application), claimStageAction: jest.fn() };
    let releasePatch!: () => void;
    let patchStarted!: () => void;
    const started = new Promise<void>(resolve => { patchStarted = resolve; });
    const patchResult = new Promise<void>(resolve => { releasePatch = resolve; });
    const gateway = { patchInteractiveCard: jest.fn(async (_messageId: string, _card: unknown) => {
      patchStarted();
      await patchResult;
    }) };
    const service = new LeaveWorkflowService(store as never, gateway as never, {} as never, undefined,
      { canUseFeishuBusinessIdentity: () => true } as never);
    const oldPageViewKey = 'a'.repeat(22);
    const choose = await service.prepareApprovalCardNavigation({
      ...view, pageViewKey: oldPageViewKey, pageState: firstPage, pageCommand: 'choose_substitute', pageCandidate: 'rec_23',
    });
    const choice = choose();
    await started;
    const next = await service.prepareApprovalCardNavigation({
      ...view, pageViewKey: oldPageViewKey, pageState: { ...firstPage, candidatePage: 1 },
    });
    const latePage = next();
    releasePatch();
    await Promise.all([choice, latePage]);

    expect(gateway.patchInteractiveCard).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(gateway.patchInteractiveCard.mock.calls[0][1])).toContain('已完成 1/2 班');
    await expect(service.acceptApprovalAction({
      recordId, messageId, pageViewKey: oldPageViewKey, eventId: 'old-page-finish',
      actorOpenId: view.actorOpenId, stageKey: view.stageKey, stageVersion: view.stageVersion, action: 'approve',
    }, { deferSubstituteValidation: true })).rejects.toThrow('卡片已更新');
    expect(store.claimStageAction).not.toHaveBeenCalled();
  });

  it('stops a queued page update when the operator loses permission after acknowledgement', async () => {
    let canOperate = true;
    const store = { getApplication: jest.fn().mockResolvedValue(application) };
    const gateway = { patchInteractiveCard: jest.fn() };
    const service = new LeaveWorkflowService(store as never, gateway as never, {} as never, undefined,
      { canUseFeishuBusinessIdentity: () => canOperate } as never);

    const patch = await service.prepareApprovalCardNavigation(view);
    canOperate = false;

    await expect(patch()).rejects.toThrow('当前人员不可办理');
    expect(gateway.patchInteractiveCard).not.toHaveBeenCalled();
  });

  it.each([false, true])('preserves the terminal card if approval finishes around the page PATCH (during: %s)', async during => {
    let active = true;
    const store = {
      getApplication: jest.fn(async () => active ? application : { ...application, status: 'approved', currentStage: null }),
      getStageAction: jest.fn().mockResolvedValue({ action: 'approve', actorName: '测试审批人' }),
    };
    const gateway = { patchInteractiveCard: jest.fn(async (_messageId: string, _card: unknown) => { if (during) active = false; }) };
    const service = new LeaveWorkflowService(store as never, gateway as never, {} as never, undefined,
      { canUseFeishuBusinessIdentity: () => true } as never);

    const patch = await service.prepareApprovalCardNavigation(view);
    if (!during) active = false;
    await patch();

    expect(gateway.patchInteractiveCard).toHaveBeenCalledTimes(during ? 2 : 1);
    expect(JSON.stringify(gateway.patchInteractiveCard.mock.calls.at(-1)?.[1])).toContain('请休假申请已通过');
    expect(store.getApplication).toHaveBeenCalledTimes(during ? 3 : 2);
  });
});
