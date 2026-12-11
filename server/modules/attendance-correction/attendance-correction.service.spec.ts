import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ServiceUnavailableException } from '@nestjs/common';
import { AttendanceCorrectionService } from './attendance-correction.service';
import { AttendanceCorrectionStore } from './attendance-correction.store';
import type { DingTalkCorrectionGateway, DingTalkNativeApproval } from './dingtalk-correction.gateway';
import type { AttendanceCorrectionFeishu } from './attendance-correction.feishu';
import { DingTalkApiBudgetError } from '../duty-schedule/dingtalk-api-budget';

jest.mock('../../common/hotfix-runtime-activation', () => ({
  currentHotfixActivation: () => ({ isAcceptingNewWork: () => true }),
  runHotfixInitialization: async (_: unknown, fn: () => unknown) => fn(),
  cancelHotfixInitialization: async () => undefined,
}));

const admin = { accountId: 'feishu-' + 'b'.repeat(64), openId: 'ou_adminA', dingId: 'ding-admin-A', name: '测试主管甲', approvers: [] };
const second = { accountId: 'feishu-' + 'c'.repeat(64), openId: 'ou_adminB', dingId: 'ding-admin-B', name: '测试主管乙', approvers: [] };
const owner = { accountId: 'feishu-' + 'a'.repeat(64), openId: 'ou_workerA', dingId: 'ding-worker-A', name: '测试员工', approvers: [admin.accountId, second.accountId] };
const stranger = { accountId: 'outside-A', openId: 'ou_outsideA', dingId: 'ding-outside', name: '无关人员', approvers: [] };
const point = { workDate: '2026-12-06', punchId: '701234', punchCheckTime: '2026-12-07 09:00:00', checkType: 'OffDuty', checkStatus: 'Timeout', eligibleForCorrection: true };
const draft = { clientMutationId: 'local-fixture-request', workDate: '2026-12-06', pointId: point.punchId,
  reason: '测试跨夜打卡点', actualAt: '2026-12-07T09:04' };
const unbound: DingTalkNativeApproval = { instanceId: 'native-unbound-fixture', originatorUserId: 'ding-fixture-guest',
  processCode: 'PROC-native-fixture', title: '不应用标题推断申请人', createTime: '2026-12-08 08:30:00', status: 'RUNNING', result: '',
  detailUrl: 'https://aflow.dingtalk.com/native-fixture', formValues: [
    { id: 'fixture-time', name: '补卡时间', value: '2026-12-07 09:04', extValue: JSON.stringify({ planId: point.punchId, workDate: point.workDate }) },
  ], tasks: [{ taskId: '1201', userId: admin.dingId, status: 'RUNNING', result: 'none' }] };

describe('isolated correction workflow with durable SQLite admission', () => {
  let scratch: string;
  let store: AttendanceCorrectionStore;
  let service: AttendanceCorrectionService;
  let previous: NodeJS.ProcessEnv;
  const gateway = {
    listPunchPoints: jest.fn(), writeApprovedCorrection: jest.fn(), verifyApprovedCorrection: jest.fn(),
    cancelApprovedCorrection: jest.fn(), createFlowInstance: jest.fn(), createFlowTask: jest.fn(), completeFlowTask: jest.fn(),
    completeFlowInstance: jest.fn(), listNativeApprovalIds: jest.fn(), getNativeApproval: jest.fn(), executeNativeTask: jest.fn(),
  };
  const feishu = { send: jest.fn(), patch: jest.fn() };
  const access = { canUseFeishuBusinessIdentity: jest.fn(), verifiedPersonnelFeishuAccountId: jest.fn() };
  const newService = () => new AttendanceCorrectionService(store, gateway as unknown as DingTalkCorrectionGateway,
    feishu as unknown as AttendanceCorrectionFeishu, access as never);
  const enableNative = () => Object.assign(process.env, { ATTENDANCE_CORRECTION_NATIVE_READ: '1', ATTENDANCE_CORRECTION_NATIVE_APPROVAL: '1',
    ATTENDANCE_CORRECTION_NATIVE_PROCESS_CODE: unbound.processCode, ATTENDANCE_CORRECTION_NATIVE_SINCE: '2026-12-07T01:00:00Z' });
  const tick = async (ms = 1) => { jest.setSystemTime(Date.now() + ms); await service.drain(); await service.waitForNativeDiscovery(); };
  beforeEach(() => {
    jest.useFakeTimers().setSystemTime(new Date('2026-12-08T01:00:00Z'));
    jest.resetAllMocks();
    scratch = mkdtempSync(join(tmpdir(), 'panorama-correction-isolated-'));
    store = new AttendanceCorrectionStore();
    service = newService();
    previous = process.env;
    process.env = { ...previous, ATTENDANCE_CORRECTION_DB_PATH: join(scratch, 'sandbox.sqlite'),
      ATTENDANCE_CORRECTION_ENABLED: '1', ATTENDANCE_CORRECTION_WRITE_ATTENDANCE: '1',
      ATTENDANCE_CORRECTION_FEISHU_CARDS: '0', ATTENDANCE_CORRECTION_NATIVE_READ: '0', ATTENDANCE_CORRECTION_DINGTALK_TODO: '0',
      ATTENDANCE_CORRECTION_PORTAL_ORIGIN: 'https://panorama.example.test', ATTENDANCE_CORRECTION_MEMBERS_JSON: JSON.stringify([owner, admin, second, stranger]),
      FEISHU_APP_ID: 'cli_fixture_correction' };
    access.canUseFeishuBusinessIdentity.mockReturnValue(true);
    gateway.listPunchPoints.mockResolvedValue([point]);
    gateway.verifyApprovedCorrection.mockResolvedValue('applied');
  });
  afterEach(() => {
    store.onModuleDestroy();
    process.env = previous;
    jest.useRealTimers();
    rmSync(scratch, { recursive: true, force: true });
  });
  function configureRouting(building: string) {
    const fallback = { ...second, name: '隔离兜底人员' };
    const elective = { accountId: 'choice-only', openId: 'ou_choiceOnly', dingId: 'ding-choice-only', name: '隔离可选人员', approvers: [] };
    process.env.ATTENDANCE_CORRECTION_MEMBERS_JSON = JSON.stringify([{ ...owner, building }, { ...admin, building: '110站' }, fallback, elective, stranger]);
    process.env.ATTENDANCE_CORRECTION_APPROVER_ROUTING_JSON = JSON.stringify({
      buildings: { '110站': [admin.accountId], 'H楼': [admin.accountId, elective.accountId] },
      additionalApprovers: [elective.accountId], fallbackAccountId: fallback.accountId, selfApprovalAccountId: fallback.accountId,
    });
    return { fallback, elective };
  }
  it('checks both eligible and already-normal points for a reminder without changing the normal picker', async () => {
    const normalPoint = { ...point, punchId: '701235', punchCheckTime: '2026-12-06 18:00:00',
      checkType: 'OnDuty', checkStatus: 'Normal', eligibleForCorrection: false };
    gateway.listPunchPoints.mockResolvedValue([point, normalPoint, { ...point, punchId: '701236', workDate: '2026-12-07' }]);
    const picker = await service.points(owner, point.workDate);
    expect(picker.map(item => item.id)).toEqual([point.punchId]);
    expect(picker[0]).not.toHaveProperty('eligibleForCorrection');
    const reminder = await service.points(owner, point.workDate, false, true);
    expect(reminder.map(item => [item.id, item.eligibleForCorrection])).toEqual([[point.punchId, true], [normalPoint.punchId, false]]);
    expect(service.isReminderPointAlreadyInProgress(owner, reminder[0])).toBe(false);
    service.submit(owner, draft);
    expect(service.isReminderPointAlreadyInProgress(owner, reminder[0])).toBe(true);
  });
  it('requires the active card feature and the actual linked pair before offering a reminder', () => {
    expect(service.canOfferAttendanceReminder(owner.openId, owner.dingId)).toBe(false);
    process.env.ATTENDANCE_CORRECTION_FEISHU_CARDS = '1';
    expect(service.canOfferAttendanceReminder(owner.openId, owner.dingId)).toBe(true);
    expect(service.canOfferAttendanceReminder(owner.openId, admin.dingId)).toBe(false);
    expect(service.canOfferAttendanceReminder('ou_missing', owner.dingId)).toBe(false);
    access.canUseFeishuBusinessIdentity.mockReturnValue(false);
    expect(service.canOfferAttendanceReminder(owner.openId, owner.dingId)).toBe(false);
    expect(gateway.listPunchPoints).not.toHaveBeenCalled();
  });
  it('defaults to the station head, both H leads, or global fallback based on verified building', () => {
    const { fallback, elective } = configureRouting('110站');
    const defaults = () => service.approverChoices(owner).defaults.map(row => row.accountId);
    expect(defaults()).toEqual([admin.accountId]);
    configureRouting('H楼');
    expect(defaults()).toEqual([admin.accountId, elective.accountId]);
    configureRouting('未归属');
    expect(defaults()).toEqual([fallback.accountId]);
    expect(service.approverChoices(admin).defaults.map(row => row.accountId)).toEqual([fallback.accountId]);
  });
  it('selects one permitted reviewer and rejects an unlisted, self, or changed idempotent selection', () => {
    const { elective, fallback } = configureRouting('110站');
    expect(() => service.submit(owner, { ...draft, approverAccountId: stranger.accountId })).toThrow('权限');
    expect(() => service.submit(admin, { ...draft, approverAccountId: admin.accountId })).toThrow('权限');
    const chosen = { ...draft, approverAccountId: elective.accountId };
    const row = service.submit(owner, chosen);
    expect(row.approvers.map(actor => actor.accountId)).toEqual([elective.accountId]);
    expect(service.submit(owner, chosen).id).toBe(row.id);
    expect(() => service.submit(owner, { ...draft, approverAccountId: fallback.accountId })).toThrow('原请求内容已变化');
  });
  it('requires an explicit approval by the verified fallback identity even on their own application', async () => {
    const { fallback } = configureRouting('110站');
    const created = service.submit(fallback, draft);
    await tick();
    const row = service.visible(created.id, fallback);
    expect(row.status).toBe('pending');
    expect(service.view(row, fallback)).toMatchObject({ isMine: true, canApprove: true });
    expect(gateway.writeApprovedCorrection).not.toHaveBeenCalled();
    expect(service.decide(fallback, row.id, { clientMutationId: 'fixture-manual-self', decision: 'approve', revision: row.revision }).status).toBe('approved_sync');
  });
  it('mirrors only the assigned native task for permitted self approval; another lead cannot approve their own request', async () => {
    const { fallback } = configureRouting('110站');
    enableNative();
    const originals = [fallback, admin].map((person, i) => ({
      ...unbound, instanceId: 'native-self-case-' + i, originatorUserId: person.dingId,
      tasks: [{ taskId: String(201 + i), userId: person.dingId, status: 'RUNNING', result: 'none' }],
    }));
    gateway.listNativeApprovalIds.mockResolvedValue(originals.map(row => row.instanceId));
    gateway.getNativeApproval.mockImplementation(async id => originals.find(row => row.instanceId === id));
    await tick();
    const first = store.native(originals[0].instanceId)!;
    const other = store.native(originals[1].instanceId)!;
    expect(service.view(first, fallback).canApprove).toBe(true);
    expect(service.view(other, admin).canApprove).toBe(false);
    expect(service.view(other, fallback).canApprove).toBe(false);
    expect(gateway.executeNativeTask).not.toHaveBeenCalled();
    expect(service.decide(fallback, first.id, {clientMutationId: 'native-manual-self', decision: 'approve', revision: first.revision}).decision?.taskId).toBe('201');
  });
  it('persists admission before external access, shares one card point, and validates next-day clock-out', async () => {
    const record = service.submit(owner, draft);
    expect(record.status).toBe('validating');
    expect(gateway.listPunchPoints).not.toHaveBeenCalled();
    expect(service.submit(owner, draft).id).toBe(record.id);
    expect(() => service.submit(owner, { ...draft, clientMutationId: 'another-valid-request' })).toThrow('同一个卡点');
    expect(() => service.submit(owner, { ...draft, reason: '不同内容' })).toThrow('原请求内容已变化');
    expect(() => service.visible(record.id, stranger)).toThrow('不可查看');
    await tick();
    const accepted = service.visible(record.id, admin);
    expect(accepted).toMatchObject({ status: 'pending', workDate: '2026-12-06', actualAt: '2026-12-07T09:04:00+08:00', pointLabel: '下班卡' });
    expect(gateway.listPunchPoints).toHaveBeenCalledWith('ding-worker-A', '2026-12-06');
  });
  it('protects current approver, binds original message, and writes only once across competing decisions', async () => {
    const created = service.submit(owner, draft);
    await tick();
    const row = store.get(created.id)!;
    const approve = { clientMutationId: 'local-fixture-approve', revision: row.revision, decision: 'approve' };
    expect(() => service.decide(owner, row.id, approve)).toThrow('不是此申请的审批人');
    expect(() => service.decide(admin, row.id, approve, 'om_wrong_message')).toThrow('原审批卡');
    expect(service.decide(admin, row.id, approve).status).toBe('approved_sync');
    expect(service.decide(second, row.id, { ...approve, clientMutationId: 'local-fixture-reject', decision: 'reject', reason: '并发驳回' }).status).toBe('approved_sync');
    expect(gateway.writeApprovedCorrection).not.toHaveBeenCalled();
    await tick();
    expect(gateway.writeApprovedCorrection).toHaveBeenCalledTimes(1);
    expect(gateway.writeApprovedCorrection).toHaveBeenCalledWith(expect.objectContaining({ approveId: row.id, workDate: '2026-12-06', punchId: '701234' }));
    expect(store.get(row.id)).toMatchObject({ status: 'completed', effect: 'applied', decision: { actor: { accountId: admin.accountId } } });
    expect(service.decide(admin, row.id, approve).status).toBe('completed');
  });
  it('never sends the same attendance mutation twice after uncertain response and restart', async () => {
    gateway.writeApprovedCorrection.mockRejectedValueOnce(new Error('lost response'));
    gateway.verifyApprovedCorrection.mockResolvedValueOnce('not-observed').mockResolvedValueOnce('applied');
    const created = service.submit(owner, draft);
    await tick();
    service.decide(admin, created.id, { clientMutationId: 'local-fixture-approve', revision: store.get(created.id)!.revision, decision: 'approve' });
    await tick();
    expect(store.get(created.id)).toMatchObject({ status: 'approved_sync', effect: 'unknown' });
    store.onModuleDestroy();
    store = new AttendanceCorrectionStore();
    service = newService();
    await tick(30_000);
    expect(store.get(created.id)?.status).toBe('completed');
    expect(gateway.writeApprovedCorrection).toHaveBeenCalledTimes(1);
  });
  it('does not apply refused corrections and permits a corrected new submission to the same point', async () => {
    const created = service.submit(owner, draft);
    await tick();
    const revision = store.get(created.id)!.revision;
    expect(() => service.decide(admin, created.id, { clientMutationId: 'local-fixture-reject', revision, decision: 'reject' })).toThrow('请填写驳回原因');
    service.decide(admin, created.id, { clientMutationId: 'local-fixture-reject', revision, decision: 'reject', reason: '截图与日期不符' });
    await tick();
    expect(store.get(created.id)?.status).toBe('rejected');
    expect(gateway.writeApprovedCorrection).not.toHaveBeenCalled();
    expect(service.submit(owner, { ...draft, clientMutationId: 'replacement-valid-request' }).id).not.toBe(created.id);
  });
  it('creates one integrated DingTalk record and closes the same tasks after Panorama approval', async () => {
    process.env.ATTENDANCE_CORRECTION_DINGTALK_TODO = '1';
    process.env.ATTENDANCE_CORRECTION_DINGTALK_TODO_PROCESS_CODE = 'process-fixture';
    gateway.createFlowInstance.mockResolvedValue('instance-fixture');
    gateway.createFlowTask.mockResolvedValueOnce('1001').mockResolvedValueOnce('1002');
    const created = service.submit(owner, { ...draft, dingTalkTodo: true });
    await tick();
    expect(gateway.createFlowInstance).toHaveBeenCalledTimes(1);
    expect(gateway.createFlowTask).toHaveBeenCalledTimes(2);
    service.decide(admin, created.id, { clientMutationId: 'local-fixture-approve', revision: store.get(created.id)!.revision, decision: 'approve' });
    await tick();
    expect(gateway.completeFlowTask.mock.calls).toEqual([
      [{ instanceId: 'instance-fixture', taskId: '1001', decision: 'agree' }],
      [{ instanceId: 'instance-fixture', taskId: '1002', decision: 'cancel' }],
    ]);
    expect(gateway.completeFlowInstance).toHaveBeenCalledTimes(1);
    expect(gateway.writeApprovedCorrection).toHaveBeenCalledTimes(1);
  });
  it('keeps native correction read-only until explicitly enabled, then executes the exact original current task', async () => {
    process.env.ATTENDANCE_CORRECTION_NATIVE_READ = '1';
    process.env.ATTENDANCE_CORRECTION_NATIVE_PROCESS_CODE = 'PROC-native-fixture';
    process.env.ATTENDANCE_CORRECTION_NATIVE_SINCE = '2026-12-07T01:00:00Z';
    const pending: DingTalkNativeApproval = { instanceId: 'native-fixture', originatorUserId: owner.dingId, processCode: 'PROC-native-fixture',
      title: '补卡', createTime: '2026-12-08 08:30:00', status: 'RUNNING', result: '',
      detailUrl: 'https://aflow.dingtalk.com/fixture', formValues: [
        { id: 'test-time', name: '补卡时间', value: '2026-12-07 09:04', extValue: '' },
      ], tasks: [{ taskId: '432', userId: admin.dingId, status: 'RUNNING', result: 'none' },
        { taskId: '879', userId: second.dingId, status: 'PENDING', result: '' }] };
    gateway.listNativeApprovalIds.mockResolvedValue([pending.instanceId]);
    gateway.getNativeApproval.mockResolvedValue(pending);
    await tick();
    const row = store.native(pending.instanceId)!;
    expect(service.view(row, admin)).toMatchObject({ source: 'dingtalk', canApprove: false });
    expect(() => service.visible(row.id, second)).toThrow('不可查看');
    process.env.ATTENDANCE_CORRECTION_NATIVE_APPROVAL = '1';
    gateway.executeNativeTask.mockResolvedValue({ ...pending, status: 'COMPLETED', result: 'agree',
      tasks: [{ ...pending.tasks[0], status: 'COMPLETED', result: 'agree' }] });
    expect(service.view(row, admin).canApprove).toBe(true);
    service.decide(admin, row.id, { clientMutationId: 'native-fixture-approve', revision: row.revision, decision: 'approve' });
    await tick();
    expect(gateway.executeNativeTask).toHaveBeenCalledWith(expect.objectContaining({
      instanceId: pending.instanceId, taskId: '432', actionerUserId: admin.dingId, decision: 'agree',
    }));
    expect(gateway.writeApprovedCorrection).not.toHaveBeenCalled();
    expect(store.get(row.id)?.status).toBe('completed');
  });
  it('mirrors a new unbound applicant only to its verified current original approver, then completes the exact native task', async () => {
    enableNative();
    process.env.ATTENDANCE_CORRECTION_FEISHU_CARDS = '1';
    feishu.send.mockResolvedValue('om_native_fixture_approver');
    feishu.patch.mockResolvedValue(undefined);
    const pending = { ...unbound, tasks: [...unbound.tasks,
      { taskId: '1202', userId: second.dingId, status: 'PENDING', result: '' },
      { taskId: '1203', userId: unbound.originatorUserId, status: 'RUNNING', result: 'none' }] };
    gateway.listNativeApprovalIds.mockResolvedValue([pending.instanceId]);
    gateway.getNativeApproval.mockResolvedValue(pending);
    const enqueue = jest.spyOn(store, 'enqueue');
    await tick();
    await tick();
    const row = store.native(pending.instanceId)!;
    expect(row.owner).toMatchObject({ accountId: /^native-only\//u, openId: '', dingId: pending.originatorUserId });
    expect(row.owner.accountId).not.toContain(pending.originatorUserId);
    expect(row.approvers).toEqual([admin]);
    expect(row.nativeTasks).toEqual([{ taskId: '1201', userId: admin.dingId }]);
    expect(() => service.visible(row.id, row.owner)).toThrow('不可查看');
    expect(() => service.visible(row.id, second)).toThrow('不可查看');
    expect(() => service.principal({ accountId: row.owner.accountId, role: 'site_member', purchaseBuilding: null })).toThrow('请使用已绑定的本人账号');
    const view = service.view(row, admin);
    expect(view).toMatchObject({ applicantName: expect.stringContaining('钉钉原单'), canApprove: true, isMine: false, originalUrl: pending.detailUrl });
    expect(JSON.stringify([view, feishu.send.mock.calls[0]?.[1]])).not.toContain(pending.originatorUserId);
    expect(JSON.stringify(feishu.send.mock.calls[0]?.[1])).not.toContain(pending.title);
    expect(feishu.send).toHaveBeenCalledTimes(1);
    expect(feishu.send).toHaveBeenCalledWith(admin.openId, expect.any(Object), expect.any(String));
    expect(gateway.getNativeApproval).toHaveBeenCalledTimes(1);

    const linked = { ...owner, dingId: pending.originatorUserId };
    process.env.ATTENDANCE_CORRECTION_MEMBERS_JSON = JSON.stringify([linked, admin, second, stranger]);
    expect(() => service.visible(row.id, linked)).toThrow('不可查看');
    expect(() => service.submit(linked, draft)).toThrow('这个班次已存在钉钉原生补卡');
    // Even if an inconsistent snapshot listed the owner as an approver, their DingTalk identity still blocks self-approval.
    expect(service.view({ ...row, approvers: [linked], nativeTasks: [{ taskId: '1203', userId: linked.dingId }] }, linked).canApprove).toBe(false);
    const approve = { clientMutationId: 'fixture-unbound-approve', revision: row.revision, decision: 'approve' };
    access.canUseFeishuBusinessIdentity.mockReturnValueOnce(false);
    expect(() => service.decide(admin, row.id, approve, 'om_native_fixture_approver')).toThrow('没有可处理的原单待办');
    expect(() => service.decide(admin, row.id, approve, 'om_fixture_wrong')).toThrow('原审批卡');
    gateway.executeNativeTask.mockResolvedValue({ ...pending, status: 'COMPLETED', result: 'agree',
      tasks: [{ ...pending.tasks[0], status: 'COMPLETED', result: 'agree' }] });
    expect(service.decide(admin, row.id, approve, 'om_native_fixture_approver').status).toBe('processing');
    await tick();
    expect(store.get(row.id)?.status).toBe('completed');
    expect(gateway.executeNativeTask).toHaveBeenCalledTimes(1);
    expect(gateway.executeNativeTask).toHaveBeenCalledWith(expect.objectContaining({
      instanceId: pending.instanceId, taskId: '1201', actionerUserId: admin.dingId, decision: 'agree',
    }));
    expect(gateway.writeApprovedCorrection).not.toHaveBeenCalled();
    expect(gateway.createFlowInstance).not.toHaveBeenCalled();
    expect(feishu.send).toHaveBeenCalledTimes(1);
    expect(enqueue.mock.calls.filter(([, kind]) => kind === 'card').every(([, , suffix]) =>
      typeof suffix === 'string' && suffix.endsWith(`:${admin.openId}`))).toBe(true);
  });
  it('never enrolls unbound old, completed, unauthorized or self-only originals even when the list returns them', async () => {
    enableNative();
    access.canUseFeishuBusinessIdentity.mockReturnValue(false);
    const candidates = [
      { ...unbound, instanceId: 'fixture-old-original', createTime: '2026-12-07 08:30:00' },
      { ...unbound, instanceId: 'fixture-completed-original', status: 'COMPLETED', result: 'agree' },
      { ...unbound, instanceId: 'fixture-revoked-original' },
      { ...unbound, instanceId: 'fixture-unmapped-task', tasks: [{ taskId: '1211', userId: 'ding-unmapped-test', status: 'RUNNING', result: '' }] },
      { ...unbound, instanceId: 'fixture-self-task', tasks: [{ taskId: '1212', userId: unbound.originatorUserId, status: 'RUNNING', result: '' }] },
      { ...unbound, instanceId: 'fixture-future-review', tasks: [{ taskId: '1213', userId: admin.dingId, status: 'PENDING', result: '' }] },
    ];
    gateway.listNativeApprovalIds.mockResolvedValue(candidates.map(row => row.instanceId));
    gateway.getNativeApproval.mockImplementation(async (id: string) => candidates.find(row => row.instanceId === id));
    await tick();
    await tick(2 * 3_600_000);
    expect(candidates.map(row => store.native(row.instanceId))).toEqual(candidates.map(() => undefined));
    expect(gateway.getNativeApproval).toHaveBeenCalledTimes(candidates.length);
    expect(access.canUseFeishuBusinessIdentity).toHaveBeenCalledTimes(1);
    expect(feishu.send).not.toHaveBeenCalled();
  });
  it('rechecks an unbound original after a temporary identity-store failure without advancing past it', async () => {
    enableNative();
    gateway.listNativeApprovalIds.mockResolvedValue([unbound.instanceId]);
    gateway.getNativeApproval.mockResolvedValue(unbound);
    access.canUseFeishuBusinessIdentity.mockImplementationOnce(() => { throw new ServiceUnavailableException('模拟授权账本暂不可读'); });
    await tick();
    expect(store.native(unbound.instanceId)).toBeUndefined();
    expect(gateway.getNativeApproval).toHaveBeenCalledTimes(1);
    const firstSince = gateway.listNativeApprovalIds.mock.calls[0][1];
    await tick(2 * 3_600_000);
    expect(gateway.listNativeApprovalIds.mock.calls[1][1]).toBe(firstSince);
    expect(gateway.getNativeApproval).toHaveBeenCalledTimes(2);
    expect(store.native(unbound.instanceId)).toMatchObject({ status: 'pending', approvers: [admin] });
    expect(gateway.executeNativeTask).not.toHaveBeenCalled();
  });
  it('keeps the opaque duplicate fence scoped to the same DingTalk applicant and work window', async () => {
    enableNative();
    gateway.listNativeApprovalIds.mockResolvedValue([unbound.instanceId]);
    gateway.getNativeApproval.mockResolvedValue(unbound);
    await tick();
    const linked = { ...owner, accountId: 'later-bound', dingId: unbound.originatorUserId };
    process.env.ATTENDANCE_CORRECTION_MEMBERS_JSON = JSON.stringify([linked, admin, second, { ...stranger, approvers: [admin.accountId] }]);
    expect(() => service.submit(linked, draft)).toThrow('这个班次已存在钉钉原生补卡');
    expect(service.submit(linked, { ...draft, pointId: 'distinct-test-point' }).status).toBe('validating');
    expect(service.submit(stranger, draft).status).toBe('validating');
    expect(gateway.listPunchPoints).not.toHaveBeenCalled();
  });
  it('uses a persisted two-hour scan interval and a shared manual cooldown without querying on page loads', async () => {
    process.env.ATTENDANCE_CORRECTION_NATIVE_READ = '1';
    process.env.ATTENDANCE_CORRECTION_NATIVE_SYNC_MINUTES = '120';
    process.env.ATTENDANCE_CORRECTION_NATIVE_PROCESS_CODE = 'PROC-native-fixture';
    process.env.ATTENDANCE_CORRECTION_NATIVE_SINCE = '2026-12-07T01:00:00Z';
    gateway.listNativeApprovalIds.mockResolvedValue([]);
    await tick();
    const first = Date.now();
    expect(gateway.listNativeApprovalIds).toHaveBeenCalledTimes(1);
    const principal = { accountId: admin.accountId, authorizationVersion: 1, role: 'admin' as const, purchaseBuilding: null };
    for (let i = 0; i < 10; i++) expect(service.list(principal).nativeSyncAvailable).toBe(true);
    expect(service.requestNativeSync(admin)).toMatchObject({ queued: false });
    expect(() => service.requestNativeSync(stranger)).toThrow('不能同步');
    expect(gateway.listNativeApprovalIds).toHaveBeenCalledTimes(1);
    store.onModuleDestroy();
    store = new AttendanceCorrectionStore();
    service = newService();
    await tick(19 * 60_000);
    expect(gateway.listNativeApprovalIds).toHaveBeenCalledTimes(1);
    expect(service.requestNativeSync(second)).toMatchObject({ queued: false });
    jest.setSystemTime(first + 20 * 60_000);
    expect(service.requestNativeSync(second)).toMatchObject({ queued: true });
    expect(service.requestNativeSync(admin)).toMatchObject({ queued: false });
    await service.waitForNativeDiscovery();
    expect(gateway.listNativeApprovalIds).toHaveBeenNthCalledWith(2, 'PROC-native-fixture', first - 15 * 60_000, first + 20 * 60_000);
    await tick(119 * 60_000);
    expect(gateway.listNativeApprovalIds).toHaveBeenCalledTimes(2);
    await tick(60_000);
    expect(gateway.listNativeApprovalIds).toHaveBeenCalledTimes(3);
  });
  it('does not reread an unmapped native instance every scan', async () => {
    process.env.ATTENDANCE_CORRECTION_NATIVE_READ = '1';
    process.env.ATTENDANCE_CORRECTION_NATIVE_PROCESS_CODE = 'PROC-native-fixture';
    process.env.ATTENDANCE_CORRECTION_NATIVE_SINCE = '2026-12-07T01:00:00Z';
    gateway.listNativeApprovalIds.mockResolvedValue(['outside-xj']);
    gateway.getNativeApproval.mockResolvedValue({ instanceId: 'outside-xj', processCode: 'PROC-native-fixture', originatorUserId: 'not-mapped' });
    await tick();
    await tick(2 * 3_600_000);
    await tick(2 * 3_600_000);
    expect(gateway.listNativeApprovalIds).toHaveBeenCalledTimes(3);
    expect(gateway.getNativeApproval).toHaveBeenCalledTimes(1);
  });
  it('keeps a definitely quota-blocked write eligible to resume without a false readback', async () => {
    const blocked = new DingTalkApiBudgetError('测试额度不足', 'daily', 20 * 60_000);
    gateway.writeApprovedCorrection.mockRejectedValueOnce(blocked).mockResolvedValueOnce(undefined);
    const created = service.submit(owner, draft);
    await tick();
    service.decide(admin, created.id, { clientMutationId: 'local-fixture-approve', revision: store.get(created.id)!.revision, decision: 'approve' });
    await tick();
    expect(store.get(created.id)?.effect).toBeUndefined();
    expect(store.get(created.id)?.status).toBe('approved_sync');
    expect(gateway.verifyApprovedCorrection).not.toHaveBeenCalled();
    await tick(19 * 60_000);
    expect(gateway.writeApprovedCorrection).toHaveBeenCalledTimes(1);
    await tick(2 * 60_000);
    expect(store.get(created.id)?.status).toBe('completed');
    expect(gateway.verifyApprovedCorrection).toHaveBeenCalledTimes(1);
  });
  it('does not send the mutation again when quota is exhausted only on post-write readback', async () => {
    const blocked = new DingTalkApiBudgetError('测试回读额度不足', 'daily', 20 * 60_000);
    gateway.verifyApprovedCorrection.mockRejectedValueOnce(blocked).mockResolvedValueOnce('applied');
    const created = service.submit(owner, draft);
    await tick();
    service.decide(admin, created.id, { clientMutationId: 'local-fixture-approve', revision: store.get(created.id)!.revision, decision: 'approve' });
    await tick();
    expect(store.get(created.id)?.effect).toBe('sending');
    await tick(21 * 60_000);
    expect(store.get(created.id)?.status).toBe('completed');
    expect(gateway.writeApprovedCorrection).toHaveBeenCalledTimes(1);
    expect(gateway.verifyApprovedCorrection).toHaveBeenCalledTimes(2);
  });
  async function approvePanorama() {
    const created = service.submit(owner, draft);
    await tick();
    service.decide(admin, created.id, { clientMutationId: 'bounded-fixture-approve', revision: store.get(created.id)!.revision, decision: 'approve' });
    return created.id;
  }
  async function exhaustReads() {
    await tick();
    for (let attempt = 1; attempt < 5; attempt++) await tick(5 * 60_000);
  }
  it('preserves the existing not-enrolled text only for a signed-in unbound account', () => {
    const accountId = 'feishu-' + 'e'.repeat(64);
    expect(() => service.principal({ accountId, authorizationVersion: 1, role: 'guest', purchaseBuilding: null })).toThrow('当前账号未开通补卡');
    expect(() => service.principal({ accountId, role: 'guest', purchaseBuilding: null })).toThrow('请使用已绑定的本人账号办理补卡');
    expect(service.principal({ accountId: owner.accountId, authorizationVersion: 1, role: 'guest', purchaseBuilding: null })).toEqual(owner);
    expect(() => service.principal({ accountId: 'local-site_member-all', authorizationVersion: 1, role: 'site_member', purchaseBuilding: null })).toThrow('请使用已绑定的本人账号办理补卡');
  });
  it('keeps one correction owner across an already verified personal login and Feishu', () => {
    const principal = { accountId: 'local-external-' + 'f'.repeat(64), authorizationVersion: 1, displayName: owner.name, role: 'guest', purchaseBuilding: null } as const;
    expect(() => service.principal(principal)).toThrow('当前账号未开通补卡');
    access.verifiedPersonnelFeishuAccountId.mockReturnValueOnce(owner.accountId);
    expect(service.principal(principal)).toEqual(owner);
    expect(access.verifiedPersonnelFeishuAccountId).toHaveBeenLastCalledWith(principal, { forAttendanceCorrection: true });
    access.verifiedPersonnelFeishuAccountId.mockReturnValueOnce('bound-identity-missing-from-correction-directory');
    expect(() => service.principal(principal)).toThrow('当前账号未开通补卡');
  });
  it('stops a failed initial card-point lookup and allows a new application because no write was attempted', async () => {
    gateway.listPunchPoints.mockRejectedValue(new Error('fixture ordinary attendance read failure'));
    const created = service.submit(owner, draft);
    await exhaustReads();
    expect(store.get(created.id)).toMatchObject({
      status: 'review', detail: expect.stringContaining('未进入审批或写入考勤'),
      attendanceVerification: { phase: 'validate', attempts: 5 },
    });
    expect(store.get(created.id)?.claimKey).toBeUndefined();
    await tick(10 * 60_000);
    expect(gateway.listPunchPoints).toHaveBeenCalledTimes(5);
    expect(gateway.writeApprovedCorrection).not.toHaveBeenCalled();
    expect(service.submit(owner, { ...draft, clientMutationId: 'bounded-fixture-new-application' }).status).toBe('validating');
  });
  it('preserves the existing invalid-card-point result on a successful empty lookup', async () => {
    gateway.listPunchPoints.mockResolvedValue([]);
    const created = service.submit(owner, draft);
    await tick();
    expect(store.get(created.id)).toMatchObject({ status: 'invalid', detail: '该卡点不再可补，或实际补卡日期与班次不符' });
    expect(gateway.listPunchPoints).toHaveBeenCalledTimes(1);
    expect(gateway.writeApprovedCorrection).not.toHaveBeenCalled();
  });
  it('stops before the first write after five failed freshness checks and says no correction was submitted', async () => {
    const id = await approvePanorama();
    gateway.listPunchPoints.mockRejectedValue(new Error('fixture HTTP permission error'));
    await exhaustReads();
    expect(store.get(id)).toMatchObject({
      status: 'review', detail: expect.stringContaining('未提交补卡'),
      attendanceVerification: { phase: 'prewrite', attempts: 5 },
    });
    expect(store.get(id)?.claimKey).toBeUndefined();
    expect(store.get(id)?.effect).toBeUndefined();
    await tick(10 * 60_000);
    expect(gateway.listPunchPoints).toHaveBeenCalledTimes(6);
    expect(gateway.writeApprovedCorrection).not.toHaveBeenCalled();
    expect(gateway.verifyApprovedCorrection).not.toHaveBeenCalled();
  });
  it('ends ordinary post-write read failures across a restart and updates the same Feishu receipt without another write', async () => {
    process.env.ATTENDANCE_CORRECTION_FEISHU_CARDS = '1';
    feishu.send.mockImplementation(async (openId: string) => `om_fixture_${openId}`);
    const id = await approvePanorama();
    gateway.writeApprovedCorrection.mockRejectedValueOnce(new Error('fixture lost POST response'));
    gateway.verifyApprovedCorrection.mockRejectedValue(new Error('fixture repeated read failure'));
    await tick();
    expect(store.get(id)).toMatchObject({ status: 'approved_sync', effect: 'unknown', attendanceVerification: { phase: 'write', attempts: 1 } });
    store.onModuleDestroy();
    store = new AttendanceCorrectionStore();
    service = newService();
    process.env.ATTENDANCE_CORRECTION_WRITE_ATTENDANCE = '0';
    for (let attempt = 1; attempt < 5; attempt++) await tick(5 * 60_000);
    const record = store.get(id)!;
    expect(record).toMatchObject({ status: 'review', effect: 'unknown', attendanceVerification: { phase: 'write', attempts: 5 } });
    expect(record.claimKey).toBeDefined();
    expect(feishu.patch.mock.calls.some(([id, card]) =>
      id === record.cards[owner.openId].messageId && JSON.stringify(card).includes('补卡结果待核对'))).toBe(true);
    await tick(10 * 60_000);
    expect(gateway.writeApprovedCorrection).toHaveBeenCalledTimes(1);
    expect(gateway.verifyApprovedCorrection).toHaveBeenCalledTimes(5);
  });
  it('does not count any quota refusal as a read failure, even after many deferred worker claims', async () => {
    const id = await approvePanorama();
    const window = 20 * 60_000;
    gateway.verifyApprovedCorrection.mockRejectedValue(new DingTalkApiBudgetError('fixture quota refusal', 'daily', window));
    await tick();
    process.env.ATTENDANCE_CORRECTION_WRITE_ATTENDANCE = '0';
    for (let refusal = 1; refusal < 6; refusal++) await tick(window);
    expect(store.get(id)?.attendanceVerification).toBeUndefined();
    gateway.verifyApprovedCorrection.mockResolvedValueOnce('not-observed').mockResolvedValueOnce('applied');
    await tick(window);
    expect(store.get(id)).toMatchObject({ status: 'approved_sync', attendanceVerification: { phase: 'write', attempts: 1 } });
    await tick(15_000);
    expect(store.get(id)?.status).toBe('completed');
    expect(gateway.writeApprovedCorrection).toHaveBeenCalledTimes(1);
  });
  it.each(['prewithdraw', 'withdraw'] as const)('bounds ordinary %s lookup failures without replaying cancellation', async phase => {
    const id = await approvePanorama();
    await tick();
    service.cancel(owner, id, { clientMutationId: 'bounded-fixture-cancel', revision: store.get(id)!.revision });
    gateway.verifyApprovedCorrection.mockClear().mockRejectedValue(new Error('fixture cancellation lookup failed'));
    if (phase === 'withdraw') gateway.verifyApprovedCorrection.mockResolvedValueOnce('applied');
    await exhaustReads();
    expect(store.get(id)).toMatchObject({
      status: 'review', effect: phase === 'prewithdraw' ? 'applied' : 'cancelled', attendanceVerification: { phase, attempts: 5 },
    });
    expect(store.get(id)?.claimKey).toBeDefined();
    await tick(5 * 60_000);
    expect(gateway.cancelApprovedCorrection).toHaveBeenCalledTimes(phase === 'prewithdraw' ? 0 : 1);
    expect(gateway.verifyApprovedCorrection).toHaveBeenCalledTimes(phase === 'prewithdraw' ? 5 : 6);
  });
  it('reads after an uncertain cancellation but never treats absence alone as proof or repeats the mutation', async () => {
    const id = await approvePanorama();
    await tick();
    service.cancel(owner, id, { clientMutationId: 'bounded-fixture-uncertain-cancel', revision: store.get(id)!.revision });
    gateway.cancelApprovedCorrection.mockRejectedValueOnce(new Error('fixture lost cancel response'));
    gateway.verifyApprovedCorrection.mockClear().mockResolvedValueOnce('applied').mockResolvedValueOnce('not-observed');
    await tick();
    expect(store.get(id)).toMatchObject({
      status: 'review', effect: 'cancel_unknown', detail: expect.stringContaining('撤销回执未确认'),
    });
    await tick(10 * 60_000);
    expect(gateway.cancelApprovedCorrection).toHaveBeenCalledTimes(1);
    expect(gateway.verifyApprovedCorrection).toHaveBeenCalledTimes(2);
  });
  it('only withdraws the owner’s already-applied correction and given approveId', async () => {
    const created = service.submit(owner, draft);
    await tick();
    service.decide(admin, created.id, { clientMutationId: 'local-fixture-approve', revision: store.get(created.id)!.revision, decision: 'approve' });
    await tick();
    const request = { clientMutationId: 'local-fixture-cancel', revision: store.get(created.id)!.revision };
    expect(() => service.cancel(admin, created.id, request)).toThrow('本人');
    gateway.verifyApprovedCorrection.mockResolvedValueOnce('applied').mockResolvedValueOnce('not-observed');
    service.cancel(owner, created.id, request);
    await tick();
    expect(gateway.cancelApprovedCorrection).toHaveBeenCalledTimes(1);
    expect(gateway.cancelApprovedCorrection).toHaveBeenCalledWith({ userId: owner.dingId, approveId: created.id });
    expect(store.get(created.id)).toMatchObject({ status: 'cancelled', effect: 'cancelled' });
  });
});
