import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AttendanceCorrectionService } from './attendance-correction.service';
import { AttendanceCorrectionStore } from './attendance-correction.store';
import type { DingTalkNativeApproval } from './dingtalk-correction.gateway';

jest.mock('../../common/hotfix-runtime-activation', () => ({
  currentHotfixActivation: () => ({ isAcceptingNewWork: () => true }),
}));

const hour = 3_600_000;
const template = 'PROC_TEST_DISCOVERY';
const owner = { accountId: 'person-fixture', openId: 'ou_owner_fixture', dingId: 'ding-owner-fixture', name: '测试申请人', approvers: [] };
const manager = { accountId: 'manager-fixture', openId: 'ou_manager_fixture', dingId: 'ding-manager-fixture', name: '测试审核人', approvers: [] };
const source = (id: string, applicant = 'ding-guest-fixture', actor = manager.dingId): DingTalkNativeApproval => ({
  instanceId: id, processCode: template, proof: { instanceId: id, processCode: template, credentialFingerprint: 'b'.repeat(64) },
  originatorUserId: applicant, status: 'RUNNING', result: '', title: '', createTime: '2026-12-08T00:45:00Z',
  detailUrl: 'https://aflow.dingtalk.com/fixture-discovery', formValues: [],
  tasks: [{ userId: actor, taskId: '2001', status: 'RUNNING', result: '' }],
});

describe('original DingTalk discovery with isolated durable SQLite retries', () => {
  let stateDir: string;
  let previousEnv: NodeJS.ProcessEnv;
  let store: AttendanceCorrectionStore;
  let service: AttendanceCorrectionService;
  const gateway = { listNativeApprovalIds: jest.fn(), getNativeApproval: jest.fn(), executeNativeTask: jest.fn() };
  const feishu = { send: jest.fn(), patch: jest.fn() };
  const access = { canUseFeishuBusinessIdentity: jest.fn() };
  const directory = (...people: object[]) => { process.env.ATTENDANCE_CORRECTION_MEMBERS_JSON = JSON.stringify(people); };
  const reopen = () => {
    store?.onModuleDestroy();
    store = new AttendanceCorrectionStore();
    service = new AttendanceCorrectionService(store, gateway as never, feishu as never, access as never);
  };
  const tick = async (advance = 1) => {
    jest.setSystemTime(Date.now() + advance);
    await service.drain();
    await service.waitForNativeDiscovery();
  };

  beforeEach(() => {
    jest.useFakeTimers().setSystemTime(new Date('2026-12-08T01:00:00Z'));
    jest.resetAllMocks();
    previousEnv = process.env;
    stateDir = mkdtempSync(join(tmpdir(), 'native-discovery-fixture-'));
    process.env = { ...previousEnv, ATTENDANCE_CORRECTION_DB_PATH: join(stateDir, 'fixture.sqlite'),
      ATTENDANCE_CORRECTION_ENABLED: '1', ATTENDANCE_CORRECTION_NATIVE_READ: '1', ATTENDANCE_CORRECTION_NATIVE_APPROVAL: '0',
      ATTENDANCE_CORRECTION_NATIVE_PROCESS_CODE: template, ATTENDANCE_CORRECTION_NATIVE_SINCE: '2026-12-08T00:00:00Z',
      ATTENDANCE_CORRECTION_NATIVE_SYNC_MINUTES: '120', ATTENDANCE_CORRECTION_DINGTALK_CORP_ID: 'ding_fixture_org',
      ATTENDANCE_CORRECTION_FEISHU_CARDS: '1', FEISHU_APP_ID: 'cli_fixture_correction' };
    directory(manager);
    access.canUseFeishuBusinessIdentity.mockReturnValue(true);
    feishu.send.mockImplementation(async (id:string) => `om_${id}`);
    feishu.patch.mockResolvedValue(undefined);
    reopen();
  });
  afterEach(() => {
    store.onModuleDestroy();
    process.env = previousEnv;
    jest.useRealTimers();
    rmSync(stateDir, { recursive: true, force: true });
  });

  it('enrolls an original only after its verified actor is mapped, even after restart beyond the 48-hour list range', async () => {
    const original = source('fixture-late-bound', 'ding-guest-fixture', 'ding-late-fixture');
    const late = { ...manager, dingId: 'ding-late-fixture' };
    gateway.listNativeApprovalIds.mockResolvedValueOnce([original.instanceId]).mockResolvedValue([]);
    gateway.getNativeApproval.mockResolvedValue(original);
    await tick();
    expect(store.native(original.instanceId)).toBeUndefined();
    expect(feishu.send).not.toHaveBeenCalled();

    reopen();
    directory(late);
    await tick(49 * hour);
    expect(gateway.listNativeApprovalIds.mock.calls[1][1]).toBeGreaterThan(Date.parse(original.createTime));
    expect(gateway.getNativeApproval).toHaveBeenNthCalledWith(2, original.instanceId, {
      background: true, discovery: true, expectedProcessCode: template, proof: original.proof,
    });
    await tick();
    expect(store.native(original.instanceId)).toMatchObject({ status: 'pending', approvers: [late], nativeProof: original.proof });
    expect(feishu.send).toHaveBeenCalledTimes(1);
    expect(feishu.send).toHaveBeenCalledWith(late.openId, expect.any(Object), expect.any(String));
    expect(gateway.executeNativeTask).not.toHaveBeenCalled();
  });

  it('keeps deferred work isolated to its activation, tenant and template, and never enrolls terminal or earlier rows', async () => {
    const original = source('fixture-deferred-scope', 'ding-guest-fixture', 'ding-not-yet-mapped');
    const early = { ...source('fixture-earlier', owner.dingId), createTime: '2026-12-07T23:00:00Z' };
    gateway.listNativeApprovalIds.mockResolvedValueOnce([original.instanceId, early.instanceId]).mockResolvedValue([]);
    gateway.getNativeApproval.mockImplementation(async (id: string) => id === early.instanceId ? early : original);
    await tick();
    expect(store.native(early.instanceId)).toBeUndefined();
    process.env.ATTENDANCE_CORRECTION_DINGTALK_CORP_ID = 'ding_fixture_other_org';
    reopen();
    await tick(6 * hour);
    expect(gateway.getNativeApproval).toHaveBeenCalledTimes(2);
    process.env.ATTENDANCE_CORRECTION_DINGTALK_CORP_ID = 'ding_fixture_org';
    process.env.ATTENDANCE_CORRECTION_NATIVE_PROCESS_CODE = 'PROC_TEST_DIFFERENT';
    reopen();
    await tick(2 * hour);
    expect(gateway.getNativeApproval).toHaveBeenCalledTimes(2);
    process.env.ATTENDANCE_CORRECTION_NATIVE_PROCESS_CODE = template;
    process.env.ATTENDANCE_CORRECTION_NATIVE_SINCE = '2026-12-08T00:50:00Z';
    reopen();
    await tick(2 * hour);
    expect(gateway.getNativeApproval).toHaveBeenCalledTimes(2);
    process.env.ATTENDANCE_CORRECTION_NATIVE_SINCE = '2026-12-08T00:00:00Z';
    directory({ ...manager, dingId: 'ding-not-yet-mapped' });
    gateway.getNativeApproval.mockResolvedValue({ ...original, status: 'COMPLETED', result: 'agree' });
    reopen();
    await tick(2 * hour);
    expect(gateway.getNativeApproval).toHaveBeenCalledTimes(3);
    expect(store.native(original.instanceId)).toBeUndefined();
    await tick(6 * hour);
    expect(gateway.getNativeApproval).toHaveBeenCalledTimes(3);
    expect(feishu.send).not.toHaveBeenCalled();
  });

  it('shares a fixed recheck allotment fairly when earlier mirrors and deferred IDs are both due', async () => {
    const mirrored = Array.from({ length: 5 }, (_, i) => source(`fixture-mirrored-${i}`));
    const delayed = Array.from({ length: 5 }, (_, i) => source(`fixture-deferred-${i}`, 'ding-guest-fixture', 'ding-unmapped-fixture'));
    const rows = new Map([...mirrored, ...delayed].map(original => [original.instanceId, original]));
    gateway.listNativeApprovalIds.mockResolvedValueOnce([...rows.keys()]).mockResolvedValue([]);
    let rejectKnown = false;
    gateway.getNativeApproval.mockImplementation(async (id:string) => {
      if (rejectKnown && id.startsWith('fixture-mirrored-') && !id.endsWith('-4')) throw new Error('模拟局部详情失败');
      return rows.get(id);
    });
    await tick();
    rejectKnown = true;
    gateway.getNativeApproval.mockClear();
    await tick(6 * hour);
    const first = gateway.getNativeApproval.mock.calls.map(([id]) => String(id));
    expect(first.filter(id => id.includes('-mirrored-'))).toHaveLength(4);
    expect(first.filter(id => id.includes('-deferred-'))).toHaveLength(4);
    gateway.getNativeApproval.mockClear();
    await tick(2 * hour);
    const next = gateway.getNativeApproval.mock.calls.map(([id]) => String(id));
    expect(next).toHaveLength(2);
    expect(next.every(id => !first.includes(id))).toBe(true);
  });

  it('refreshes the original Feishu card on capability change and the recipient on binding change without approving', async () => {
    const original = source('fixture-same-tasks', owner.dingId);
    original.formValues = [{id:'clock', name:'补卡时间', value:'2026-12-07 18:05', extValue:''}];
    directory(owner, manager);
    gateway.listNativeApprovalIds.mockResolvedValueOnce([original.instanceId]).mockResolvedValue([]);
    gateway.getNativeApproval.mockResolvedValue(original);
    await tick();
    await tick();
    expect(store.native(original.instanceId)?.nativeCardCapability).toBe('view');
    expect(JSON.stringify(feishu.send.mock.calls)).not.toContain('attendance_correction_approve');
    const revision = store.native(original.instanceId)!.revision;
    process.env.ATTENDANCE_CORRECTION_NATIVE_APPROVAL = '1';
    await tick(6 * hour);
    await tick();
    expect(store.native(original.instanceId)).toMatchObject({ nativeCardCapability: 'approve', revision: revision + 1 });
    expect(JSON.stringify(feishu.patch.mock.calls.find(([id]) => id === `om_${manager.openId}`))).toContain('attendance_correction_approve');

    const rebound = { ...manager, accountId: 'new-manager-binding', openId: 'ou_manager_rebound' };
    directory(owner, rebound);
    await tick(6 * hour);
    await tick();
    expect(feishu.send.mock.calls.filter(([id]) => id === rebound.openId)).toHaveLength(1);
    expect(gateway.executeNativeTask).not.toHaveBeenCalled();
  });

  it('does not reopen an uncertain original task and can apply proven readback after its mapped applicant is removed', async () => {
    const original = source('fixture-owner-removed', owner.dingId);
    directory(owner, manager);
    gateway.listNativeApprovalIds.mockResolvedValueOnce([original.instanceId]).mockResolvedValue([]);
    gateway.getNativeApproval.mockResolvedValue(original);
    await tick();
    await tick();
    const initial = store.native(original.instanceId)!;
    store.save({ ...initial, status: 'review', effect: 'unknown', decision: { value: 'approve', actor: manager,
      taskId: original.tasks[0].taskId, at: new Date().toISOString() } });
    directory(manager);
    process.env.ATTENDANCE_CORRECTION_NATIVE_APPROVAL = '1';
    feishu.send.mockClear();
    feishu.patch.mockClear();
    await tick(6 * hour);
    expect(store.native(original.instanceId)?.status).toBe('review');
    gateway.getNativeApproval.mockResolvedValueOnce({ ...original, originatorUserId: 'ding-wrong-fixture', status: 'COMPLETED', result: 'agree',
      tasks: [{ ...original.tasks[0], status: 'COMPLETED', result: 'agree' }] });
    await tick(6 * hour);
    expect(store.native(original.instanceId)?.status).toBe('review');
    gateway.getNativeApproval.mockResolvedValueOnce({ ...original, status: 'COMPLETED', result: 'agree',
      tasks: [{ ...original.tasks[0], status: 'COMPLETED', result: 'agree' }] });
    await tick(6 * hour);
    await tick();
    expect(store.native(original.instanceId)).toMatchObject({ status: 'completed', owner });
    expect(store.native(original.instanceId)?.effect).toBeUndefined();
    expect(feishu.patch.mock.calls.map(([id]) => id)).toEqual([`om_${manager.openId}`]);
    expect(feishu.send).not.toHaveBeenCalled();
    expect(gateway.executeNativeTask).not.toHaveBeenCalled();
  });

  it('stops automatic rechecks after exhausted verification, then shows original termination without claiming a local action', async () => {
    const original = source('fixture-original-cancelled', owner.dingId);
    directory(owner, manager);
    gateway.listNativeApprovalIds.mockResolvedValueOnce([original.instanceId]).mockResolvedValue([]);
    gateway.getNativeApproval.mockResolvedValue(original);
    await tick();
    const initial = store.native(original.instanceId)!;
    store.save({ ...initial, status: 'review', effect: 'unknown', nativeVerificationAttempts: 5,
      decision: { value: 'approve', actor: manager, taskId: original.tasks[0].taskId, at: new Date().toISOString() } });
    await tick(6 * hour);
    expect(gateway.getNativeApproval).toHaveBeenCalledTimes(1);
    const duplicated = { ...original.tasks[0], status: 'COMPLETED', result: 'agree' };
    gateway.getNativeApproval.mockResolvedValue({ ...original, status: 'TERMINATED', tasks: [duplicated, duplicated] });
    jest.setSystemTime(Date.now() + 20 * 60_000);
    expect(service.requestNativeSync(manager).queued).toBe(true);
    await service.waitForNativeDiscovery();
    expect(store.native(original.instanceId)).toMatchObject({ status: 'cancelled', effect: 'unknown',
      detail: expect.stringContaining('未确认是否由本次全景操作完成') });
    expect(gateway.executeNativeTask).not.toHaveBeenCalled();
  });
});
