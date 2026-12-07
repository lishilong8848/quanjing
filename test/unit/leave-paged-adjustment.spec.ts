import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { LeaveWorkflowStore } from '../../server/modules/leave-workflow/leave-workflow.store';
import { LeaveWorkflowService } from '../../server/modules/leave-workflow/leave-workflow.service';
import { FeishuCardActionRouter } from '../../server/modules/purchase-inventory/feishu-card-action.router';
import { currentHotfixActivation } from '../../server/common/hotfix-runtime-activation';
import { applicant, backup, fixture, primary, replacement, schedules } from './fixtures/leave-two-level';

const recordId = fixture().application.recordId;
const messageId = 'om_test_paged_adjustment';
function pagedSubmission(personRecordId = replacement.personRecordId, token = 'synthetic-adjustment-attempt') {
  return {
    event_type: 'card.action.trigger', token, operator: { open_id: 'ou_supervisor' },
    context: { open_message_id: messageId },
    action: { tag: 'button', value: {
      version: 1, workflowType: 'leave', action: 'finish_substitute_page', recordId,
      applicationKey: `leave:${recordId}`, stageKey: 'manager', stageVersion: 1, expectedRevision: 3,
      pageState: { step: 'summary', shiftIndex: 0, candidatePage: 0,
        draft: [{ shiftKey: fixture().selection.shiftKey, substitutePersonRecordId: personRecordId }] },
    } },
  };
}
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(ready => { resolve = ready; });
  return { promise, resolve };
}

describe('paged leave adjustment admission', () => {
  let directory: string, file: string, store: LeaveWorkflowStore, service: LeaveWorkflowService, router: FeishuCardActionRouter;
  let gateway: { patchInteractiveCard: jest.Mock }, sync: any, previousAppId: string | undefined;

  beforeEach(async () => {
    previousAppId = process.env.FEISHU_APP_ID;
    process.env.FEISHU_APP_ID = 'cli_paged_adjustment_synthetic';
    const activation = currentHotfixActivation();
    activation.completeBootstrap();
    await activation.refresh();
    directory = await mkdtemp(join(tmpdir(), 'leave-paged-adjustment-owned-'));
    file = join(directory, 'ledger.json');
    store = new LeaveWorkflowStore(file);
    const data = fixture();
    await store.acceptApplication(data.application);
    await store.patchApplication(recordId, {
      approvalPlan: data.plan, status: 'approved',
      snapshot: { ...data.application.snapshot, shiftAssignments: data.assignments, assignmentRevision: 3 },
    });
    await store.recordSubstituteAdjustmentCardDelivery(recordId, {
      recipientOpenId: 'ou_supervisor', messageId, businessKey: `leave:${recordId}:substitute-adjustment:3:ou_supervisor`,
    });
    const route = await store.takeNextTask();
    await store.completeTask(route!.key, route!.claimToken);
    gateway = { patchInteractiveCard: jest.fn().mockResolvedValue(undefined) };
    const personnel = [applicant, primary, backup, replacement].map(person => ({
      ...person, recordId: person.personRecordId, employeeNo: null, systemPosition: '', supervisorNames: [],
    }));
    sync = {
      getCachedLeaveRequestImpactSchedules: jest.fn().mockResolvedValue(structuredClone(schedules)),
      getCachedActivePersonnelDirectory: jest.fn().mockResolvedValue({ personnel, selectablePersonnel: personnel }),
    };
    const access = { canUseFeishuBusinessIdentity: () => true } as never;
    service = new LeaveWorkflowService(store, gateway as never, sync, {} as never, access);
    const unused = { isEnabled: () => false } as never;
    router = new FeishuCardActionRouter(unused, service, unused, unused, unused, unused, unused, undefined, access);
  });

  afterEach(async () => {
    if (previousAppId === undefined) delete process.env.FEISHU_APP_ID;
    else process.env.FEISHU_APP_ID = previousAppId;
    if (!resolve(directory).startsWith(resolve(tmpdir()) + sep) || !directory.includes('leave-paged-adjustment-owned-')) {
      throw new Error('Unsafe temporary test directory cleanup');
    }
    await rm(directory, { recursive: true, force: true });
  });

  it('acknowledges a paged adjustment after one durable admission and before any external read', async () => {
    const payload = pagedSubmission();
    const receive = () => router.handle(payload);
    const accepted = { toast: { type: 'info', content: '已提交，正在核验替班调整，请稍后查看原卡片' } };
    await expect(Promise.all([receive(), receive()])).resolves.toEqual([accepted, accepted]);
    await expect(router.handle(pagedSubmission(replacement.personRecordId, 'another-click'))).resolves.toEqual(accepted);
    expect(sync.getCachedActivePersonnelDirectory).not.toHaveBeenCalled();
    expect(sync.getCachedLeaveRequestImpactSchedules).not.toHaveBeenCalled();
    expect((await store.getApplication(recordId))!.snapshot.assignmentRevision).toBe(3);

    const reopened = new LeaveWorkflowStore(file);
    const tasks = (await reopened.listTasks()).filter(task => task.payload.validationType === 'substitute_update');
    expect(tasks).toHaveLength(1);
    expect(tasks[0]).toMatchObject({ kind: 'validate_stage_approval', status: 'pending', payload: { expectedRevision: 3, messageId } });
    const source = sync.getCachedActivePersonnelDirectory.getMockImplementation();
    const started = deferred(), release = deferred();
    sync.getCachedActivePersonnelDirectory.mockImplementationOnce(async () => {
      started.resolve();
      await release.promise;
      return source();
    });
    const worker = new LeaveWorkflowService(reopened, gateway as never, sync, {} as never, { canUseFeishuBusinessIdentity: () => true } as never);
    const work = worker.runPendingTasks(new Date(), 1);
    try {
      await Promise.race([started.promise, work.then(() => { throw new Error('Worker completed before candidate validation'); })]);
      await expect(receive()).resolves.toEqual(accepted);
      expect(await reopened.getSubstituteUpdate(recordId, 4)).toBeNull();
    } finally {
      release.resolve();
      await work;
    }
    await expect(work).resolves.toEqual({ processed: 1, failed: 0 });
    expect(await reopened.getSubstituteUpdate(recordId, 4)).toMatchObject({
      previousShiftAssignments: [{ backfillPersonRecordId: backup.personRecordId }],
      shiftAssignments: [{ substitutePersonRecordId: replacement.personRecordId }],
    });
    const update = await reopened.getSubstituteUpdate(recordId, 4);
    expect(update!.shiftAssignments[0].originalPostBackfills || []).toEqual([]);
    expect((await reopened.listTasks()).filter(task => task.kind === 'apply_substitute_update')).toHaveLength(1);
  });

  it('clears the last substitute through the card and still runs roster sync with the old assignment', async () => {
    jest.spyOn(service, 'runPendingTasks').mockResolvedValue({ processed: 0, failed: 0 });
    const submission = pagedSubmission();
    const data = fixture();
    const shiftKey = data.selection.shiftKey;
    const response = await router.handle({
      ...submission,
      action: {
        tag: 'button',
        value: { version: 1, workflowType: 'leave', action: 'clear_shift_substitute', recordId, expectedRevision: 3, shiftKey },
      },
    });
    expect(response).toMatchObject({ toast: { type: 'info' }, card: expect.any(Object) });
    expect(await store.getSubstituteUpdate(recordId, 4)).toMatchObject({
      changedShiftKeys: [shiftKey],
      previousShiftAssignments: [{ substitutePersonRecordId: primary.personRecordId }],
      shiftAssignments: [],
    });

    const fields: Record<string, unknown> = {};
    const updateLeaveRecord = jest.fn(async (_id, patch) => { Object.assign(fields, patch); });
    const readLeaveRecord = jest.fn(async () => ({ fields }));
    const detail = { ensurePendingRows: jest.fn(), upsertCurrentAssignments: jest.fn() };
    const syncApprovedLeaveScheduleSnapshot = jest.fn();
    const worker = new LeaveWorkflowService(store, { ...gateway, readLeaveRecord, updateLeaveRecord } as never,
      { ...sync, syncApprovedLeaveScheduleSnapshot } as never, detail as never,
      { canUseFeishuBusinessIdentity: () => true } as never);
    await expect(worker.runPendingTasks(new Date(), 3)).resolves.toEqual({ processed: 3, failed: 0 });
    expect(updateLeaveRecord).toHaveBeenCalledWith(recordId, expect.objectContaining({
      '是否需要替班（替班打√）': false, '替班人员（填姓名）': '', 替班安排: '', 替班调整版本: 4,
    }));
    expect(detail.upsertCurrentAssignments).toHaveBeenCalledWith(recordId, 4, [], expect.arrayContaining([
      expect.objectContaining({ shiftKey }),
    ]));
    expect(syncApprovedLeaveScheduleSnapshot).toHaveBeenCalledWith([], expect.objectContaining({
      request: expect.objectContaining({ revision: 4, previousAssignments: [
        { scheduleRecordIds: data.assignments[0].scheduleRecordIds, substituteName: primary.name },
      ] }),
    }));
  });

  it('verifies multi-person card writeback without merging separate substitute names', async () => {
    const fields = { '替班人员（填姓名）': [{ text: '保留丙、替班乙' }], 替班安排: [{ text: '白班：替班乙\n夜班：保留丙' }] };
    const worker = new LeaveWorkflowService(store, { readLeaveRecord: jest.fn().mockResolvedValue({ fields }) } as never,
      sync, undefined, { canUseFeishuBusinessIdentity: () => true } as never);
    const verify = (expected: Record<string, string>) => worker['assertBitableState'](recordId, expected);
    await expect(verify({ '替班人员（填姓名）': '替班乙、保留丙', 替班安排: '白班：替班乙\n夜班：保留丙' })).resolves.toBeUndefined();
    await expect(verify({ '替班人员（填姓名）': '保留丙替班乙' })).rejects.toThrow('替班人员（填姓名）');
  });

  it('keeps the previous schedule and restores the same card if a paged selection fails validation', async () => {
    const payload = pagedSubmission('rec_missing_candidate');
    await expect(router.handle(payload)).resolves.toMatchObject({ toast: { type: 'info' } });
    await expect(service.runPendingTasks(new Date(), 1)).resolves.toEqual({ processed: 1, failed: 0 });
    expect(await store.getSubstituteUpdate(recordId, 4)).toBeNull();
    expect((await store.getApplication(recordId))!.snapshot).toMatchObject({
      assignmentRevision: 3,
      shiftAssignments: [{ substitutePersonRecordId: primary.personRecordId, backfillPersonRecordId: backup.personRecordId }],
    });
    expect(gateway.patchInteractiveCard).toHaveBeenCalledTimes(1);
    expect(gateway.patchInteractiveCard).toHaveBeenCalledWith(messageId, expect.any(Object));
    expect(JSON.stringify(gateway.patchInteractiveCard.mock.calls[0][1])).toContain('替班调整未通过核验');
    await expect(router.handle(payload)).resolves.toMatchObject({ toast: { type: 'error' } });
    await expect(router.handle(pagedSubmission(replacement.personRecordId, 'synthetic-new-valid-click'))).resolves.toMatchObject({ toast: { type: 'info' } });
    expect((await store.listTasks()).filter(task => task.payload.validationType === 'substitute_update')).toHaveLength(2);
    expect((await store.listTasks()).filter(task => task.kind === 'apply_substitute_update')).toHaveLength(0);
  });

  it('checks the operator again before committing if their permission changes during candidate validation', async () => {
    await expect(router.handle(pagedSubmission())).resolves.toMatchObject({ toast: { type: 'info' } });
    let canAdjust = true;
    const source = sync.getCachedActivePersonnelDirectory.getMockImplementation();
    sync.getCachedActivePersonnelDirectory.mockImplementationOnce(async () => {
      canAdjust = false;
      return source();
    });
    const worker = new LeaveWorkflowService(store, gateway as never, sync, {} as never,
      { canUseFeishuBusinessIdentity: () => canAdjust } as never);
    await expect(worker.runPendingTasks(new Date(), 1)).resolves.toEqual({ processed: 1, failed: 0 });
    expect(sync.getCachedActivePersonnelDirectory).toHaveBeenCalledTimes(1);
    expect(await store.getSubstituteUpdate(recordId, 4)).toBeNull();
    expect((await store.getApplication(recordId))!.snapshot.assignmentRevision).toBe(3);
    expect(gateway.patchInteractiveCard).not.toHaveBeenCalled();
  });
});
