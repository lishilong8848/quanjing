import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { LeaveWorkflowStore } from '../../server/modules/leave-workflow/leave-workflow.store';
import { LeaveWorkflowService } from '../../server/modules/leave-workflow/leave-workflow.service';
import { parseLeaveLongConnectionCardAction } from '../../server/modules/leave-workflow/leave-workflow.callback';
import { buildLeaveApprovalCard } from '../../server/modules/leave-workflow/leave-workflow.card';
import { FeishuCardActionRouter } from '../../server/modules/purchase-inventory/feishu-card-action.router';
import { currentHotfixActivation } from '../../server/common/hotfix-runtime-activation';
import { applicant, backup, fixture, primary, replacement, schedules } from './fixtures/leave-two-level';

describe('leave callback concurrency and recovery', () => {
  let directory: string;
  let store: LeaveWorkflowStore;
  let service: LeaveWorkflowService;
  let rows: typeof schedules;
  let gateway: { patchInteractiveCard: jest.Mock };
  let sync: any;
  let detail: any;
  let previousAppId: string | undefined;
  const data = () => fixture();
  beforeEach(async () => {
    previousAppId = process.env.FEISHU_APP_ID; process.env.FEISHU_APP_ID = 'cli_two_level_synthetic';
    directory = await mkdtemp(join(tmpdir(), 'leave-two-level-service-owned-'));
    store = new LeaveWorkflowStore(join(directory, 'ledger.json'));
    await store.acceptApplication({ ...data().application, snapshot: { ...data().application.snapshot, applicantNotificationOpenIds: [] } });
    await store.patchApplication(data().application.recordId, { approvalPlan: data().plan });
    await store.setPendingStage(data().application.recordId, { key: 'supervisor', version: 1, approverOpenIds: ['ou_supervisor'] });
    await store.recordStageCardDelivery(data().application.recordId, { recipientOpenId: 'ou_supervisor', messageId: 'om_test_two_level', businessKey: `leave:${data().application.recordId}:stage:supervisor:1:ou_supervisor` });
    rows = structuredClone(schedules);
    const personnel = [applicant, primary, backup, replacement].map(person => ({ ...person, recordId: person.personRecordId, buildings: ['C'], employeeNo: null, systemPosition: '', supervisorNames: [] }));
    sync = { getCachedLeaveRequestImpactSchedules: jest.fn().mockImplementation(async () => rows), getCachedActivePersonnelDirectory: jest.fn().mockResolvedValue({ personnel, selectablePersonnel: personnel, managers: [], snapshot: { fetchedAt: Date.now(), expiresAt: Date.now() + 60_000, stale: false }, quality: {} }), syncApprovedLeaveScheduleSnapshot: jest.fn().mockResolvedValue({ nonDutyRecords: 1, scheduleRecords: 1 }) };
    gateway = { patchInteractiveCard: jest.fn().mockResolvedValue(undefined) };
    detail = { assertOriginalPostFieldReady: jest.fn().mockResolvedValue(undefined), ensurePendingRows: jest.fn().mockResolvedValue(undefined), upsertCurrentAssignments: jest.fn().mockResolvedValue(undefined) };
    service = new LeaveWorkflowService(store, gateway as never, sync, detail, { canUseFeishuBusinessIdentity: () => true } as never);
  });
  afterEach(async () => {
    if (previousAppId === undefined) delete process.env.FEISHU_APP_ID; else process.env.FEISHU_APP_ID = previousAppId;
    if (!resolve(directory).startsWith(resolve(tmpdir()) + sep) || !directory.includes('leave-two-level-service-owned-')) throw Error('Unsafe cleanup');
    await rm(directory, { recursive: true, force: true });
  });

  const observations: object[] = [];
  afterAll(async () => { if (process.env.LEAVE_STABILITY_OUTPUT) await writeFile(process.env.LEAVE_STABILITY_OUTPUT, JSON.stringify(observations, null, 2)); });
  async function makeRouter() {
    const activation = currentHotfixActivation(); activation.completeBootstrap(); await activation.refresh();
    const unused = { isEnabled: () => false } as never;
    jest.spyOn(service, 'runPendingTasks').mockResolvedValue({ processed: 0, failed: 0 });
    return new FeishuCardActionRouter(unused, service, unused, unused, unused, unused, unused, undefined, { canUseFeishuBusinessIdentity: () => true } as never);
  }
  function payload(recordId = data().application.recordId, messageId = 'om_test_two_level', eventId = 'evt_stability', actor = 'ou_supervisor', selection = data().selection) {
    return { event_type: 'card.action.trigger', event_id: eventId, operator: { open_id: actor }, context: { open_message_id: messageId }, action: { tag: 'button', name: `leave_approve_submit:${recordId}:supervisor:1:g1:r1`, form_value: {
      [`leave_shift_substitute_${Buffer.from(selection.shiftKey).toString('base64url')}`]: primary.personRecordId,
      [`leave_shift_backfill_${Buffer.from(JSON.stringify([selection.shiftKey, primary.personRecordId, selection.originalPostSignature])).toString('base64url')}`]: backup.personRecordId,
    } } };
  }
  async function validatePersisted(ledger = store) {
    const worker = new LeaveWorkflowService(ledger, gateway as never, sync, detail, { canUseFeishuBusinessIdentity: () => true } as never);
    for (let step = 0; step < 10; step += 1) {
      const task = await ledger.takeNextTask();
      if (!task) break;
      if (task.kind === 'validate_stage_approval') {
        await (worker as any).processTask(task, new Date());
        await ledger.completeTask(task.key, task.claimToken);
        return;
      }
      await ledger.completeTask(task.key, task.claimToken);
    }
    throw new Error('Missing persisted approval validation');
  }

  it('stability: coalesces 30 same-action clicks, persists once and survives reopening', async () => {
    const router = await makeRouter(); const start = performance.now();
    const responses = await Promise.all(Array.from({length:30},(_,i)=>router.handle(payload(undefined,undefined,`evt_repeat_${i}`))));
    const receiptMs = performance.now() - start;
    expect(responses.every(r=>r.card?.type==='raw' && r.toast.content === '已提交，正在核验替班安排')).toBe(true);
    expect(sync.getCachedActivePersonnelDirectory).not.toHaveBeenCalled();
    const reopened = new LeaveWorkflowStore(join(directory,'ledger.json'));
    expect(await reopened.getStageAction(data().application.recordId,'supervisor',1)).toBeNull();
    expect((await reopened.listTasks()).filter(task => task.kind === 'validate_stage_approval')).toHaveLength(1);
    await validatePersisted(reopened);
    expect(sync.getCachedActivePersonnelDirectory).toHaveBeenCalledTimes(1);
    const ledger = JSON.parse(await readFile(join(directory,'ledger.json'),'utf8'));
    expect(ledger.actions).toHaveLength(1);
    expect(ledger.tasks.filter((t:any)=>t.kind==='apply_stage_action')).toHaveLength(1);
    expect(ledger.tasks.filter((t:any)=>t.kind==='sync_stage_action_cards')).toHaveLength(1);
    expect(await reopened.getStageAction(data().application.recordId,'supervisor',1)).not.toBeNull();
    observations.push({case:'30 duplicate clicks',ms:receiptMs,actions:ledger.actions.length,rawCards:responses.filter(r=>r.card?.type==='raw').length});
  });

  it('picks a last-page substitute and original-post backup, then approves only once through the original card', async () => {
    const source = data();
    const recordId = source.application.recordId;
    const messageId = 'om_test_two_level';
    const [originalSet] = source.candidateSets;
    const candidates = [
      ...Array.from({ length: 73 }, (_, index) => ({
        ...backup, personRecordId: `rec_test_candidate_${index}`,
        openId: `ou_test_candidate_${index}`, name: `测试候选 ${index}`,
      })),
      ...originalSet.candidates.filter(person => person.personRecordId !== primary.personRecordId), primary,
    ];
    const candidateSets = [{ ...originalSet, candidates }];
    const application = await store.getApplication(recordId);
    await store.patchApplication(recordId, { snapshot: { ...application!.snapshot, candidateSets } });

    type Element = {
      tag: string; name?: string; text?: { content: string }; elements?: Element[];
      options?: Array<{ value: string }>; behaviors?: Array<{ value: unknown }>;
    };
    const elements = (card: Record<string, unknown>) => (card.body as { elements: Element[] }).elements;
    const controls = (card: Record<string, unknown>) => elements(card).flatMap(element => element.elements || [element]);
    const options = (card: Record<string, unknown>) => controls(card).find(element => element.name === 'leave_page_candidate')?.options?.map(option => option.value) || [];
    let card = buildLeaveApprovalCard({ ...source.cardContext, candidateSets });
    const click = (label: string, eventId: string, selected?: string) => {
      const button = controls(card).find(element => element.tag === 'button' && element.text?.content === label);
      if (!button?.behaviors?.[0]) throw new Error(`Missing button: ${label}`);
      return {
        event_type: 'card.action.trigger', event_id: eventId,
        operator: { open_id: 'ou_supervisor' }, context: { open_message_id: messageId },
        action: {
          tag: 'button', value: button.behaviors[0].value,
          ...(button.name ? { name: button.name } : {}),
          ...(selected === undefined ? {} : { form_value: { leave_page_candidate: selected } }),
        },
      };
    };

    const sendInteractiveCard = jest.fn();
    Object.assign(gateway, { sendInteractiveCard });
    const router = await makeRouter();
    const prepare = service.prepareApprovalCardNavigation.bind(service);
    let navigationSettled: (navigation: Promise<void>) => void;
    jest.spyOn(service, 'prepareApprovalCardNavigation').mockImplementation(async input => {
      const navigate = await prepare(input);
      return () => {
        const patched = navigate();
        navigationSettled(patched);
        return patched;
      };
    });
    const pageTimings: Array<{ label: string; ackMs: number; patchedMs: number }> = [];
    const navigate = async (label: string, selected?: string) => {
      const navigation = new Promise<void>(resolve => { navigationSettled = resolve; });
      const start = performance.now();
      const before = gateway.patchInteractiveCard.mock.calls.length;
      const response = await router.handle(click(label, `evt_page_${before}`, selected));
      const ackMs = performance.now() - start;
      expect(response.toast.content).toBe('正在更新替班安排');
      await navigation;
      pageTimings.push({ label, ackMs, patchedMs: performance.now() - start });
      expect(gateway.patchInteractiveCard).toHaveBeenCalledTimes(before + 1);
      const [target, rendered] = gateway.patchInteractiveCard.mock.calls[before];
      expect(target).toBe(messageId);
      card = rendered;
    };

    expect(options(card)).toEqual([]);
    await navigate('安排替班');
    expect(options(card)).toEqual(candidates.slice(0, 24).map(person => person.personRecordId));
    for (let page = 1; page <= 3; page += 1) await navigate('下一页人员');
    expect(options(card).at(-1)).toBe(primary.personRecordId);
    await navigate('选定替班人员', primary.personRecordId);
    expect(options(card)).toContain(backup.personRecordId);
    await navigate('选定补位人员', backup.personRecordId);
    expect(JSON.stringify(card)).toContain('已完成 1/1 班');
    expect(sync.getCachedActivePersonnelDirectory).not.toHaveBeenCalled();
    expect(sync.getCachedLeaveRequestImpactSchedules).not.toHaveBeenCalled();
    expect(await store.getStageAction(recordId, 'supervisor', 1)).toBeNull();

    const submittedAt = performance.now();
    const responses = await Promise.all([
      router.handle(click('确认审批', 'evt_finish_one')),
      router.handle(click('确认审批', 'evt_finish_two')),
    ]);
    const approvalAckMs = performance.now() - submittedAt;
    expect(responses.map(response => response.toast.content)).toEqual([
      '已提交，正在核验替班安排', '已提交，正在核验替班安排',
    ]);
    expect((await store.listTasks()).filter(task => task.kind === 'validate_stage_approval')).toHaveLength(1);
    expect(sync.getCachedActivePersonnelDirectory).not.toHaveBeenCalled();
    expect(sync.getCachedLeaveRequestImpactSchedules).not.toHaveBeenCalled();

    await validatePersisted();
    const persisted = JSON.parse(await readFile(join(directory, 'ledger.json'), 'utf8'));
    expect(persisted.actions).toHaveLength(1);
    expect(persisted.actions[0]).toMatchObject({ action: 'approve', messageId, shiftAssignments: [source.selection] });
    expect(persisted.tasks.filter((task: { kind: string }) => task.kind === 'apply_stage_action')).toHaveLength(1);
    expect(sync.getCachedActivePersonnelDirectory).toHaveBeenCalledTimes(1);
    expect(sync.getCachedLeaveRequestImpactSchedules).toHaveBeenCalledTimes(1);
    expect(sendInteractiveCard).not.toHaveBeenCalled();
    observations.push({ case: 'last-page substitution and backfill through original card', pageTimings, approvalAckMs, actions: persisted.actions.length });
  });

  it('stability: concurrent authorized approvers share exactly one decision', async () => {
    const id=data().application.recordId;
    await store.setPendingStage(id,{key:'supervisor',version:1,approverOpenIds:['ou_supervisor','ou_supervisor_2']});
    await store.recordStageCardDelivery(id,{recipientOpenId:'ou_supervisor_2',messageId:'om_second',businessKey:`leave:${id}:stage:supervisor:1:ou_supervisor_2`});
    const router=await makeRouter();
    const responses=await Promise.all([router.handle(payload()),router.handle(payload(id,'om_second','evt_second','ou_supervisor_2'))]);
    expect(responses.filter(r=>r.card?.type==='raw')).toHaveLength(1);
    expect(responses.filter(r=>r.toast.content==='本阶段正在核验，请稍后查看卡片')).toHaveLength(1);
    expect((await store.listTasks()).filter(task => task.kind === 'validate_stage_approval')).toHaveLength(1);
    await validatePersisted();
    const ledger=JSON.parse(await readFile(join(directory,'ledger.json'),'utf8'));
    expect(ledger.actions).toHaveLength(1);
    observations.push({case:'2 authorized approvers',actions:ledger.actions.length,acceptedResponses:responses.filter(r=>r.card?.type==='raw').length});
  });
  it('stability: failed atomic save reports failure and retry accepts exactly once', async () => {
    const router=await makeRouter(), fs=require('node:fs');
    const original=await readFile(join(directory,'ledger.json'),'utf8');
    const rename=jest.spyOn(fs,'renameSync').mockImplementation(() => { throw Object.assign(new Error('synthetic write denied'),{code:'EACCES'}); });
    let failed;
    try { failed=await router.handle(payload()); } finally { rename.mockRestore(); }
    expect(failed.toast.type).toBe('error'); expect(failed.card).toBeUndefined();
    expect(await readFile(join(directory,'ledger.json'),'utf8')).toBe(original);
    const recovered=await router.handle(payload(undefined,undefined,'evt_retry_after_io'));
    expect(recovered.card?.type).toBe('raw');
    expect((await store.listTasks()).filter(task => task.kind === 'validate_stage_approval')).toHaveLength(1);
    await validatePersisted();
    const ledger=JSON.parse(await readFile(join(directory,'ledger.json'),'utf8'));
    expect(ledger.actions).toHaveLength(1);
    observations.push({case:'atomic save failure and retry',failureToast:failed.toast.type,retryRawCard:recovered.card?.type==='raw',actions:ledger.actions.length});
  });
  it('accepts a fresh click with the same input after failed validation while rejecting the original delivery', async () => {
    const router = await makeRouter();
    const original = payload();
    expect((await router.handle(original)).card?.type).toBe('raw');
    rows = [];
    await validatePersisted();
    expect((await router.handle(original)).toast.type).toBe('error');
    expect(await store.getStageAction(data().application.recordId, 'supervisor', 1)).toBeNull();
    rows = structuredClone(schedules);
    expect((await router.handle({ ...original, event_id: 'evt_manual_retry' })).card?.type).toBe('raw');
    await validatePersisted();
    expect(await store.getStageAction(data().application.recordId, 'supervisor', 1)).not.toBeNull();
  });
  it('stability: real background bookkeeping progresses during 40 queued business writes', async () => {
    const file=join(directory,'ledger.json'), ledger=JSON.parse(await readFile(file,'utf8')); ledger.tasks=[];await writeFile(file,JSON.stringify(ledger));
    await store.enqueueTask({recordId:data().application.recordId,businessKey:'stability-background',kind:'sync_leave_shift_details'});
    const task=(await store.takeNextTask())!;
    let release!:()=>void;const gate=new Promise<void>(resolve=>release=resolve);
    const active=(store as any).enqueue(()=>gate,false); await new Promise<void>(resolve=>setImmediate(resolve));
    const order:string[]=[];
    const background=store.completeTask(task.key,task.claimToken).then(()=>order.push('background'));
    const writes=Array.from({length:40},(_,i)=>store.patchApplication(data().application.recordId,{lastError:`iteration-${i}`}).then(()=>order.push(`write-${i}`)));
    release(); await Promise.all([active,background,...writes]);
    expect(order.indexOf('background')).toBeLessThanOrEqual(4);
    expect((await store.getApplication(data().application.recordId))?.lastError).toBe('iteration-39');
    expect((await store.listTasks()).find(t=>t.key===task.key)?.status).toBe('completed');
    observations.push({case:'40 business writes with background completion',backgroundPosition:order.indexOf('background'),lastWritePreserved:true,taskCompleted:true});
  });
  it('acknowledges a cold production-size ledger and reuses history for the first card after restart', async () => {
    const count = 10;
    const file = join(directory, 'ledger.json');
    const ledger = JSON.parse(await readFile(file, 'utf8'));
    const base = ledger.applications[0];
    const withoutSubstitute = { ...base.snapshot, substituteRequired: false, substituteDecisionRequired: true,
      substituteDecisionMade: false, shiftAssignments: [] };
    const people = Array.from({ length: 160 }, (_, index) => ({
      personRecordId: `rec_load_person_${index}`, name: `TEST_${index}`,
      openId: `ou_load_${index}`, position: '运维值班员', buildings: ['C楼'],
    }));
    ledger.applications = Array.from({ length: 510 }, (_, index) => ({
      ...base,
      key: `leave:rec_load_${index}`,
      recordId: `rec_load_${index}`,
      clientMutationId: `load_${index}`,
      snapshot: index === count ? withoutSubstitute : index < count + 3 ? base.snapshot : {
        ...base.snapshot, substituteCandidates: people,
        candidateSets: [{ shiftKey: data().selection.shiftKey, candidates: people }],
      },
      ...(index === count ? {
        status: 'manager_pending', currentStage: { ...base.currentStage, key: 'manager' },
        approvalPlan: { ...base.approvalPlan, stages: [{ ...base.approvalPlan.stages[0], key: 'manager' }] },
      } : {}),
      stageCards: [{
        ...base.stageCards[0], messageId: `om_load_${index}`,
        businessKey: `leave:rec_load_${index}:stage:${index === count ? 'manager' : 'supervisor'}:1:ou_supervisor`,
      }],
    }));
    const content = JSON.stringify(ledger);
    const ledgerBytes = Buffer.byteLength(content);
    expect(ledgerBytes).toBeGreaterThan(20_000_000);
    await writeFile(file, content);
    store = new LeaveWorkflowStore(file, file);
    const initializationAt = performance.now();
    await store.onModuleInit();
    const initializationMs = performance.now() - initializationAt;
    service = new LeaveWorkflowService(store, gateway as never, sync, detail, { canUseFeishuBusinessIdentity: () => true } as never);
    const router = await makeRouter();
    sync.getCachedActivePersonnelDirectory.mockImplementation(() => new Promise(() => {}));
    const start = performance.now();
    const responses = await Promise.all(Array.from({ length: count }, (_, index) => (
      router.handle(payload(`rec_load_${index}`, `om_load_${index}`, `evt_load_${index}`))
        .then(response => ({ response, ms: performance.now() - start }))
    )));
    const maxMs = Math.max(...responses.map(result => result.ms));
    expect(responses.every(({ response }) => response.card?.type === 'raw' && response.toast.content === '已提交，正在核验替班安排')).toBe(true);
    expect(sync.getCachedActivePersonnelDirectory).not.toHaveBeenCalled();
    const persisted = JSON.parse(await readFile(file, 'utf8'));
    const tasks = persisted.tasks.filter((task: any) => task.kind === 'validate_stage_approval');
    observations.push({ case: '10 simultaneous first approvals after cold initialization, blocked source', ledgerBytes, initializationMs, timesMs: responses.map(result => result.ms), maxMs, pending: tasks.length });
    expect(tasks).toHaveLength(count);
    expect(persisted.actions).toHaveLength(0);
    expect(maxMs).toBeLessThan(1_000);

    store = new LeaveWorkflowStore(file, file);
    await store.onModuleInit();
    service = new LeaveWorkflowService(store, gateway as never, sync, detail, { canUseFeishuBusinessIdentity: () => true } as never);
    const restarted = await makeRouter();
    const stringify = jest.spyOn(JSON, 'stringify');
    const approval = (index: number) => payload(`rec_load_${index}`, `om_load_${index}`, `evt_load_${index}`);
    const noSubstitute = approval(count);
    const managerCard = { version: 1, workflowType: 'leave', recordId: `rec_load_${count}`,
      applicationKey: `leave:rec_load_${count}`, stageKey: 'manager', stageVersion: 1 };
    const rejection = approval(count + 2);
    const cases = [
      { name: 'without substitute', click: { ...noSubstitute, action: {
        tag: 'button', value: { ...managerCard, action: 'approve', substituteRequired: false },
      } }, toast: '审批操作已受理' },
      { name: 'with substitute', click: approval(count + 1), toast: '已提交，正在核验替班安排' },
      { name: 'reject', click: { ...rejection, action: {
        tag: 'button', name: `leave_reject_submit:rec_load_${count + 2}:supervisor:1`,
        form_value: { leave_rejection_reason: '测试驳回' },
      } }, toast: '审批操作已受理' },
    ];
    const timesMs: Record<string, number> = {};
    const bookkeepingTimesMs: Record<string, number> = {};
    const activeRecordId = `rec_load_${count + 1}`;
    const resultDelivery = {
      recipientOpenId: 'ou_supervisor',
      messageId: 'om_history_skip_result',
      businessKey: `leave:${activeRecordId}:result:history-skip`,
    };
    const ledgerReads = jest.spyOn(require('node:fs/promises'), 'readFile');
    try {
      let releaseWrite!: () => void;
      const writeGate = new Promise<void>(resolve => { releaseWrite = resolve; });
      const activeWrite: Promise<void> = (store as any).enqueue(() => writeGate, false);
      await new Promise<void>(resolve => setImmediate(resolve));
      try {
        const startedAt = performance.now();
        const response = await restarted.handle({ ...noSubstitute, event_id: 'evt_load_select_no_substitute', action: {
          tag: 'select_static', option: 'not_required', value: { ...managerCard, action: 'select_substitute_requirement' },
        } });
        timesMs['select without substitute during an active write'] = performance.now() - startedAt;
        expect(response.toast.content).toBe('已选择无需替班');
        expect(gateway.patchInteractiveCard).not.toHaveBeenCalled();
      } finally {
        releaseWrite();
        await activeWrite;
      }
      for (const { name, click, toast } of cases) {
        const startedAt = performance.now();
        const response = await restarted.handle(click);
        timesMs[name] = performance.now() - startedAt;
        expect(response.toast.content).toBe(toast);
      }
      const patchAt = performance.now();
      await store.patchApplication(activeRecordId, { lastError: 'Synthetic active application update' });
      bookkeepingTimesMs.patchApplication = performance.now() - patchAt;

      const deliveryAt = performance.now();
      await store.recordResultCardDelivery(activeRecordId, resultDelivery);
      bookkeepingTimesMs.recordResultCardDelivery = performance.now() - deliveryAt;

      const bookkeepingAt = performance.now();
      const task = await store.takeNextTask();
      expect(task?.kind).toBe('validate_stage_approval');
      await store.completeTask(task!.key, task!.claimToken);
      expect((await store.listTasks()).find(row => row.key === task!.key)?.status).toBe('completed');
      bookkeepingTimesMs.taskBookkeeping = performance.now() - bookkeepingAt;

      const historicalSerializations = stringify.mock.calls.filter(([value]) => value?.snapshot?.substituteCandidates?.length === people.length).length;
      observations.push({ case: 'post-restart card actions and bookkeeping', ledgerBytes, timesMs, bookkeepingTimesMs, historicalSerializations });
      expect(historicalSerializations).toBe(0);
      expect(ledgerReads.mock.calls.filter(([path]) => path === file)).toHaveLength(0);
    } finally {
      stringify.mockRestore();
      ledgerReads.mockRestore();
    }
    const reopened = new LeaveWorkflowStore(file, file);
    expect((await reopened.listTasks()).filter(task => task.kind === 'validate_stage_approval')).toHaveLength(count + 1);
    expect(await reopened.getStageAction(`rec_load_${count}`, 'manager', 1)).toMatchObject({ action: 'approve' });
    expect(await reopened.getStageAction(`rec_load_${count + 2}`, 'supervisor', 1)).toMatchObject({ action: 'reject', rejectionReason: '测试驳回' });
    expect(await reopened.getApplication(activeRecordId)).toMatchObject({
      lastError: 'Synthetic active application update', resultCards: [resultDelivery],
    });
    expect((await reopened.getApplication(`rec_load_${ledger.applications.length - 1}`))?.snapshot.candidateSets?.[0].candidates).toEqual(people);
    expect(Math.max(...Object.values(timesMs))).toBeLessThan(1_000);
  }, 20_000);
  // Exercises the synchronous service contract independently from the new card receipts.
  it.each([{count:4,conflict:true},{count:4,conflict:false},{count:8,conflict:false},{count:16,conflict:false},{count:8,conflict:false,background:true},{count:16,conflict:false,background:true}])('stability: $count simultaneous approvals, candidate conflict=$conflict, background=$background, cold 10MB ledger',async ({count,conflict,background=false})=>{
    const file=join(directory,'ledger.json'),ledger=JSON.parse(await readFile(file,'utf8')),base=ledger.applications[0];
    const datasets=Array.from({length:count},(_,i)=>{
      const day=`2026-11-${String(i+1).padStart(2,'0')}`;
      const source=JSON.stringify({...data(),roster:schedules});
      const set=JSON.parse(conflict?source:source.replaceAll('2026-10-16',day).replaceAll('rec_schedule_d',`rec_schedule_d_${i}`).replaceAll('rec_schedule_c',`rec_schedule_c_${i}`));
      set.selection.originalPostSignature=require('../../server/modules/leave-workflow/leave-two-level-substitution').originalPostSignature(set.originalGroups);
      return set;
    });
    rows=conflict?structuredClone(schedules):datasets.flatMap(set=>set.roster);
    const people=Array.from({length:160},(_,i)=>({personRecordId:`rec_load_person_${i}`,name:`TEST_${i}`,openId:`ou_load_${i}`,position:'运维值班员',buildings:['C楼']}));
    ledger.applications=Array.from({length:237},(_,i)=>({...base,key:`leave:rec_load_${i}`,recordId:`rec_load_${i}`,clientMutationId:`load_${i}`,snapshot:i<count?datasets[i].application.snapshot:{...base.snapshot,substituteCandidates:people,candidateSets:[{shiftKey:data().selection.shiftKey,candidates:people}]},stageCards:[{...base.stageCards[0],messageId:`om_load_${i}`,businessKey:`leave:rec_load_${i}:stage:supervisor:1:ou_supervisor`}]}));
    ledger.tasks=Array.from({length:1543},(_,i)=>({key:`load_task_${i}`,businessKey:`load_task_${i}`,recordId:'rec_load_0',kind:'route_application',payload:{},status:'completed',attempts:1,createdAt:base.createdAt,updatedAt:base.updatedAt,nextAttemptAt:base.createdAt,leaseUntil:'',claimToken:'',completedAt:base.updatedAt,lastError:''}));
    const text=JSON.stringify(ledger);expect(Buffer.byteLength(text)).toBeGreaterThan(9_000_000);await writeFile(file,text);
    store=new LeaveWorkflowStore(file);service=new LeaveWorkflowService(store,gateway as never,sync,detail,{canUseFeishuBusinessIdentity:()=>true} as never);
    const cloud = new Map<string,object>();
    Object.assign(gateway, {updateLeaveRecord:jest.fn(async(id:string,fields:object)=>cloud.set(id,{...cloud.get(id),...fields})),readLeaveRecord:jest.fn(async(id:string)=>({record_id:id,fields:cloud.get(id)||{}}))});
    const tasks: Promise<any>[] = [];
    const start = performance.now();
    const finished = await Promise.allSettled(Array.from({ length: count }, async (_, i) => {
      const input = parseLeaveLongConnectionCardAction(payload(`rec_load_${i}`, `om_load_${i}`, `evt_load_${i}`, 'ou_supervisor', datasets[i].selection));
      if (input.kind !== 'approval') throw new Error('Expected approval');
      const result = await service.acceptApprovalAction(input);
      if (result.claimed && background) tasks.push(service.runPendingTasks(new Date(), 1));
    }));
    const workers = await Promise.allSettled(tasks);
    const persisted = JSON.parse(await readFile(file, 'utf8'));
    observations.push({ case: `${count} concurrent worker validations`, conflict, background, workerFailures: workers.filter((r:any)=>r.status==='rejected'||r.value.failed>0).length, cardPatches: gateway.patchInteractiveCard.mock.calls.length, ledgerBytes: Buffer.byteLength(text), durableActions: persisted.actions.length, acceptanceFailures: finished.filter(r => r.status === 'rejected').length, allSettledMs: performance.now() - start });
    expect(persisted.actions).toHaveLength(conflict?1:count);expect(finished.filter(r=>r.status==='rejected')).toHaveLength(conflict?count-1:0);
    if(conflict) expect(finished.filter(r=>r.status==='rejected').every((r:any)=>r.reason.message.includes('已被其他请假安排占用'))).toBe(true);
    expect(workers.filter((r:any)=>r.status==='rejected'||r.value.failed>0)).toHaveLength(0);
    if (background) {
      expect([...cloud.values()]).toHaveLength(count);
      expect([...cloud.values()]).toEqual(Array.from({ length: count }, () => expect.objectContaining({ 请假工作流状态: '已审批' })));
      expect(gateway.patchInteractiveCard).not.toHaveBeenCalled();
    }
  },30000);
});
