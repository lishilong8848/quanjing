import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AttendanceCorrectionFeishu } from '../../server/modules/attendance-correction/attendance-correction.feishu';
import { AttendanceCorrectionService } from '../../server/modules/attendance-correction/attendance-correction.service';
import { AttendanceCorrectionStore, type CorrectionRecord } from '../../server/modules/attendance-correction/attendance-correction.store';
import {
  DingTalkCorrectionGatewayError, type DingTalkCorrectionGateway, type DingTalkNativeApproval,
} from '../../server/modules/attendance-correction/dingtalk-correction.gateway';
import { DingTalkApiBudgetError } from '../../server/modules/duty-schedule/dingtalk-api-budget';

jest.mock('../../server/common/hotfix-runtime-activation', () => ({
  currentHotfixActivation: () => ({ isAcceptingNewWork: () => true }),
  cancelHotfixInitialization: async () => undefined,
}));

const minute = 60_000;
const owner = { accountId: 'employee', openId: 'ou_employee', dingId: 'ding-employee', name: '测试申请人', approvers: ['manager'] };
const manager = { accountId: 'manager', openId: 'ou_manager', dingId: 'ding-manager', name: '测试主管', approvers: [] };
const successor = { accountId: 'successor', openId: 'ou_successor', dingId: 'ding-successor', name: '下一级主管', approvers: [] };
const nativeId = 'test-native-001';
const processCode = 'PROC-NATIVE-FIXTURE';
const originalUrl = 'https://aflow.dingtalk.com/test-native-001';
const proof = { instanceId: nativeId, processCode, credentialFingerprint: 'a'.repeat(64) };
const completedTask = { taskId: '101', userId: manager.dingId, status: 'COMPLETED', result: 'agree' };
const approved: DingTalkNativeApproval = {
  instanceId: nativeId, processCode, proof, originatorUserId: owner.dingId, status: 'COMPLETED', result: 'agree',
  title: '测试补卡', createTime: '2026-12-08 08:30:00', detailUrl: originalUrl, tasks: [completedTask], formValues: [],
};

describe('native approval reconciliation', () => {
  let scratch: string;
  let store: AttendanceCorrectionStore;
  let service: AttendanceCorrectionService;
  let originalEnv: NodeJS.ProcessEnv;
  const gateway = { executeNativeTask: jest.fn(), getNativeApproval: jest.fn(), listNativeApprovalIds: jest.fn() };
  const start = () => {
    store = new AttendanceCorrectionStore();
    service = new AttendanceCorrectionService(store, gateway as unknown as DingTalkCorrectionGateway, {} as AttendanceCorrectionFeishu);
  };
  const tick = async (advance = 0) => {
    jest.setSystemTime(Date.now() + advance);
    await service.drain();
    await service.waitForNativeDiscovery();
  };
  const seed = (overrides: Partial<CorrectionRecord> = {}) => {
    const stamp = new Date().toISOString();
    const row: CorrectionRecord = {
      id: 'isolated-native-correction', source: 'dingtalk', owner, approvers: [manager], nativeId, nativeProof: proof,
      nativeTasks: [{ taskId: completedTask.taskId, userId: manager.dingId }], originalUrl,
      revision: 2, status: 'processing', workDate: '2026-12-08', pointId: '', pointLabel: '钉钉原生补卡',
      expectedAt: '', actualAt: '', reason: '', evidenceIds: [], dingTalkTodo: false, flowTasks: {}, cards: {},
      decision: { value: 'approve', taskId: completedTask.taskId, actor: manager, at: stamp },
      createdAt: stamp, updatedAt: stamp, ...overrides,
    };
    store.save(row);
    store.enqueue(row.id, 'native', row.revision);
    return row.id;
  };
  beforeEach(() => {
    jest.useFakeTimers().setSystemTime(new Date('2026-12-08T01:00:00Z'));
    jest.resetAllMocks();
    scratch = mkdtempSync(join(tmpdir(), 'native-reconciliation-fixture-'));
    originalEnv = process.env;
    process.env = {
      ...originalEnv, ATTENDANCE_CORRECTION_DB_PATH: join(scratch, 'fixture.sqlite'), ATTENDANCE_CORRECTION_ENABLED: '1',
      ATTENDANCE_CORRECTION_NATIVE_READ: '1', ATTENDANCE_CORRECTION_NATIVE_APPROVAL: '1',
      ATTENDANCE_CORRECTION_NATIVE_PROCESS_CODE: processCode, ATTENDANCE_CORRECTION_NATIVE_SINCE: '2026-12-07T01:00:00Z',
      ATTENDANCE_CORRECTION_NATIVE_SYNC_MINUTES: '120', ATTENDANCE_CORRECTION_FEISHU_CARDS: '0',
      ATTENDANCE_CORRECTION_MEMBERS_JSON: JSON.stringify([owner, manager, successor]),
    };
    gateway.listNativeApprovalIds.mockResolvedValue([]);
    start();
  });
  afterEach(() => {
    store.onModuleDestroy();
    process.env = originalEnv;
    jest.useRealTimers();
    rmSync(scratch, { force: true, recursive: true });
  });

  it.each([
    ['missing proof', { processCode: '', proof: undefined }],
    ['conflicting proof', { processCode: 'OTHER-TEMPLATE' }],
    ['wrong instance', { instanceId: 'wrong-instance' }],
    ['wrong applicant', { originatorUserId: 'wrong-applicant' }],
    ['wrong approver', { tasks: [{ ...completedTask, userId: successor.dingId }] }],
    ['wrong task', { tasks: [{ ...completedTask, taskId: '901' }] }],
    ['wrong action', { tasks: [{ ...completedTask, result: 'refuse' }] }],
    ['absent task', { tasks: [] }],
    ['duplicate task ID', { tasks: [completedTask, { ...completedTask, userId: successor.dingId }] }],
    ['no confirmed next stage', { status: 'RUNNING', result: '' }],
  ] satisfies [string, Partial<DingTalkNativeApproval>][])('bounds readback with %s and preserves the original link', async (_, invalid) => {
    const id = seed({ effect: 'unknown' });
    gateway.getNativeApproval.mockResolvedValue({ ...approved, ...invalid });
    await tick();
    for (let i = 0; i < 4; i++) await tick(5 * minute);
    expect(store.get(id)).toMatchObject({ status: 'review', effect: 'unknown', nativeVerificationAttempts: 5, originalUrl });
    expect(service.view(store.get(id)!, manager)).toMatchObject({ status: 'review', canApprove: false, originalUrl });
    await tick(15 * minute);
    expect(gateway.getNativeApproval).toHaveBeenCalledTimes(5);
    expect(gateway.executeNativeTask).not.toHaveBeenCalled();
  });

  it('bounds ambiguous dispatch followed by ordinary read failures across a process restart', async () => {
    const id = seed();
    gateway.executeNativeTask.mockRejectedValueOnce(new DingTalkCorrectionGatewayError('unknown', 'simulated lost acknowledgment'));
    gateway.getNativeApproval.mockRejectedValue(new Error('simulated HTTP failure'));
    await tick();
    expect(store.get(id)).toMatchObject({ status: 'processing', effect: 'unknown', nativeVerificationAttempts: 1 });
    store.onModuleDestroy();
    start();
    for (let i = 0; i < 4; i++) await tick(5 * minute);
    expect(store.get(id)).toMatchObject({ status: 'review', effect: 'unknown', nativeVerificationAttempts: 5, originalUrl });
    expect(gateway.executeNativeTask).toHaveBeenCalledTimes(1);
    expect(gateway.getNativeApproval).toHaveBeenCalledTimes(4);
  });

  it('defers post-write quota without recording a failed read or resending and reconciles even with writes off', async () => {
    const id = seed();
    const quota = new DingTalkApiBudgetError('fixture quota', 'daily', 30 * minute);
    gateway.executeNativeTask.mockRejectedValueOnce(new DingTalkCorrectionGatewayError('unknown', 'simulated missing readback', quota));
    gateway.getNativeApproval.mockRejectedValue(quota);
    await tick();
    expect(store.get(id)).toMatchObject({ status: 'processing', effect: 'unknown', nativeVerificationAttempts: 0 });
    process.env.ATTENDANCE_CORRECTION_NATIVE_APPROVAL = '0';
    await tick(29 * minute);
    expect(gateway.getNativeApproval).not.toHaveBeenCalled();
    await tick(minute);
    for (let i = 0; i < 5; i++) await tick(30 * minute);
    expect(gateway.getNativeApproval).toHaveBeenCalledTimes(6);
    expect(store.get(id)).toMatchObject({ status: 'processing', effect: 'unknown', nativeVerificationAttempts: 0 });
    gateway.getNativeApproval.mockResolvedValue(approved);
    await tick(30 * minute);
    expect(store.get(id)?.status).toBe('completed');
    expect(gateway.executeNativeTask).toHaveBeenCalledTimes(1);
  });

  it('releases only a definite pre-dispatch quota refusal and later performs the correctly scoped original action', async () => {
    const id = seed();
    gateway.executeNativeTask.mockRejectedValueOnce(new DingTalkApiBudgetError('fixture quota', 'daily', 25 * minute)).mockResolvedValue(approved);
    await tick();
    expect(store.get(id)).toMatchObject({ status: 'processing', nativeVerificationAttempts: 0 });
    expect(store.get(id)?.effect).toBeUndefined();
    await tick(24 * minute);
    expect(gateway.executeNativeTask).toHaveBeenCalledTimes(1);
    await tick(minute);
    expect(gateway.executeNativeTask).toHaveBeenCalledTimes(2);
    expect(gateway.executeNativeTask).toHaveBeenLastCalledWith(expect.objectContaining({
      instanceId: nativeId, originatorUserId: owner.dingId, actionerUserId: manager.dingId, taskId: completedTask.taskId,
    }));
    expect(gateway.getNativeApproval).not.toHaveBeenCalled();
    expect(store.get(id)?.status).toBe('completed');
  });

  it('advances only from a proven processed task to a real successor and does not claim overall completion', async () => {
    const id = seed();
    const nextTask = { taskId: '102', userId: successor.dingId, status: 'RUNNING', result: 'none' };
    gateway.executeNativeTask.mockResolvedValue({ ...approved, status: 'RUNNING', result: '', tasks: [completedTask, nextTask] });
    await tick();
    expect(store.get(id)).toMatchObject({ status: 'pending', nativeTasks: [{ taskId: nextTask.taskId, userId: successor.dingId }] });
    expect(gateway.executeNativeTask).toHaveBeenCalledTimes(1);
  });

  it('does not send from an old tenant scope or an unproven old row', async () => {
    const oldScope = seed({ nativeScope: 'previous-workflow-app-or-template' });
    await tick();
    expect(store.get(oldScope)).toMatchObject({ status: 'review', originalUrl });
    const noProvenance = seed({ id: 'unproven', nativeId: 'another-native-id', nativeProof: undefined });
    await tick();
    expect(store.get(noProvenance)).toMatchObject({ status: 'review', originalUrl });
    expect(gateway.executeNativeTask).not.toHaveBeenCalled();
    expect(gateway.getNativeApproval).not.toHaveBeenCalled();
  });
});
