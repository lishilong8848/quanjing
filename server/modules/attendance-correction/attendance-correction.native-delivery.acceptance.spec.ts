import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AttendanceCorrectionCardActions } from './attendance-correction.card-actions';
import type { AttendanceCorrectionFeishu } from './attendance-correction.feishu';
import { AttendanceCorrectionService } from './attendance-correction.service';
import { AttendanceCorrectionStore, type CorrectionMember } from './attendance-correction.store';
import type { DingTalkCorrectionGateway, DingTalkNativeApproval } from './dingtalk-correction.gateway';

jest.mock('../../common/hotfix-runtime-activation', () => ({
  currentHotfixActivation: () => ({ isAcceptingNewWork: () => true }),
  cancelHotfixInitialization: async () => undefined,
}));

const template = 'PROC-isolated-native-correction';
const hA = member('h-approver-a', 'H楼测试审批人甲');
const hB = member('h-approver-b', 'H楼测试审批人乙');
const oldHead = member('old-floor-head', '测试原楼长');
const newHead = member('new-floor-head', '测试接任楼长');
const fallback = member('fallback-liu', '测试兜底审批人');
// A deliberately different portal-configured approver must not become a native approver.
const hApplicant = member('h-applicant', 'H楼测试申请人', [fallback.accountId]);
const floorApplicant = member('floor-applicant', '测试转交申请人', [oldHead.accountId]);
const unmappedDingId = 'isolated-ding-unmapped-applicant';

function member(key: string, name: string, approvers: string[] = []): CorrectionMember {
  return { accountId: `isolated-${key}`, openId: `ou_isolated_${key.replaceAll('-', '_')}`, dingId: `isolated-ding-${key}`, name, approvers };
}

function task(taskId: string, user: CorrectionMember, status = 'RUNNING') {
  return { taskId, userId: user.dingId, status, result: 'none' };
}

function original(instanceId: string, originatorUserId: string, tasks: DingTalkNativeApproval['tasks']): DingTalkNativeApproval {
  return {
    instanceId, originatorUserId, tasks, processCode: template, title: '测试钉钉原生补卡',
    status: 'RUNNING', result: '', createTime: '2032-11-14T08:30:00+08:00',
    proof: { instanceId, processCode: template, credentialFingerprint: 'a'.repeat(64) },
    detailUrl: `https://aflow.dingtalk.com/isolated/${instanceId}`,
    formValues: [{ id: 'synthetic-clock', name: '补卡时间', value: '2032-11-13 18:03:00', extValue: '' }],
  };
}

type Node = { disabled?: boolean; tag?: string; name?: string; elements?: Node[]; behaviors?: { value?: Record<string, unknown>; default_url?: string }[] };
type Card = { body: { elements: Node[] } };
type Delivery = { recipient: string; messageId: string; card: Card };

function fields(card: Card) {
  const descend = (nodes: Node[]): Node[] => nodes.flatMap(node => [node, ...descend(node.elements ?? [])]);
  return descend(card.body.elements);
}

function approvalAction(card: Card, approve = true) {
  if (!approve) {
    const name = fields(card).find(node => !node.disabled && node.name?.startsWith('attendance_correction_reject:'))?.name;
    expect(name).toBeDefined();
    return { tag: 'button', name, form_value: { correction_rejection_reason: '隔离数据模拟驳回' } };
  }
  const value = fields(card).filter(node => !node.disabled).flatMap(node => node.behaviors ?? [])
    .find(behavior => behavior.value?.action === 'attendance_correction_approve')?.value;
  expect(value).toBeDefined();
  return { tag: 'button', value };
}

describe('native correction delivery and original task routing (isolated acceptance)', () => {
  let storageDirectory: string;
  let savedEnv: NodeJS.ProcessEnv;
  let ledger: AttendanceCorrectionStore;
  let service: AttendanceCorrectionService;
  let consumer: AttendanceCorrectionCardActions;
  const active = new Map<string, DingTalkNativeApproval>();
  const deliveries: Delivery[] = [];
  const gateway = {
    listNativeApprovalIds: jest.fn(), getNativeApproval: jest.fn(), executeNativeTask: jest.fn(),
    listPunchPoints: jest.fn(), writeApprovedCorrection: jest.fn(), cancelApprovedCorrection: jest.fn(),
    createFlowInstance: jest.fn(), createFlowTask: jest.fn(),
  };
  const feishu = { send: jest.fn(), patch: jest.fn() };

  beforeEach(() => {
    jest.useFakeTimers().setSystemTime(new Date('2032-11-14T01:00:00Z'));
    jest.resetAllMocks();
    active.clear();
    deliveries.length = 0;
    storageDirectory = mkdtempSync(join(tmpdir(), 'panorama-native-correction-acceptance-'));
    savedEnv = process.env;
    process.env = { ...savedEnv,
      ATTENDANCE_CORRECTION_DB_PATH: join(storageDirectory, 'test.sqlite'),
      ATTENDANCE_CORRECTION_ENABLED: '1', ATTENDANCE_CORRECTION_NATIVE_READ: '1', ATTENDANCE_CORRECTION_NATIVE_APPROVAL: '1',
      ATTENDANCE_CORRECTION_FEISHU_CARDS: '1', ATTENDANCE_CORRECTION_DINGTALK_TODO: '0',
      ATTENDANCE_CORRECTION_WRITE_ATTENDANCE: '1', ATTENDANCE_CORRECTION_NATIVE_SYNC_MINUTES: '120',
      ATTENDANCE_CORRECTION_NATIVE_SINCE: '2032-11-13T00:00:00+08:00', ATTENDANCE_CORRECTION_NATIVE_PROCESS_CODE: template,
      ATTENDANCE_CORRECTION_PORTAL_ORIGIN: 'https://isolated-panorama.example.test', FEISHU_APP_ID: 'cli_isolated_native_correction',
      ATTENDANCE_CORRECTION_MEMBERS_JSON: JSON.stringify([hApplicant, floorApplicant, hA, hB, oldHead, newHead, fallback]),
    };
    ledger = new AttendanceCorrectionStore();
    service = new AttendanceCorrectionService(ledger, gateway as unknown as DingTalkCorrectionGateway,
      feishu as unknown as AttendanceCorrectionFeishu, { canUseFeishuBusinessIdentity: () => true } as never);
    consumer = new AttendanceCorrectionCardActions(service, feishu as unknown as AttendanceCorrectionFeishu);

    gateway.listNativeApprovalIds.mockImplementation(async () => [...active.keys()]);
    gateway.getNativeApproval.mockImplementation(async (instanceId: string) => structuredClone(active.get(instanceId)!));
    gateway.executeNativeTask.mockImplementation(async (input: Parameters<DingTalkCorrectionGateway['executeNativeTask']>[0]) => {
      const value = active.get(input.instanceId)!;
      expect(value.status).toBe('RUNNING');
      expect(input.processCode).toBe(template);
      expect(value.tasks).toContainEqual(expect.objectContaining({ taskId: input.taskId, userId: input.actionerUserId, status: 'RUNNING' }));
      const next = { ...value, status: 'COMPLETED', result: input.decision,
        tasks: value.tasks.map(item => item.taskId === input.taskId
          ? { ...item, status: 'COMPLETED', result: input.decision }
          : { ...item, status: 'CANCELED' }) };
      active.set(value.instanceId, next);
      return structuredClone(next);
    });
    feishu.send.mockImplementation(async (recipient: string, card: Card) => {
      const messageId = `om_isolated_native_${deliveries.length + 1}`;
      deliveries.push({ recipient, messageId, card });
      return messageId;
    });
    feishu.patch.mockResolvedValue(undefined);
  });

  afterEach(() => {
    ledger.onModuleDestroy();
    process.env = savedEnv;
    jest.useRealTimers();
    rmSync(storageDirectory, { force: true, recursive: true });
  });

  async function flush(elapsed = 0) {
    jest.setSystemTime(Date.now() + elapsed);
    for (let i = 0; i < 4; i++) {
      await service.drain();
      await service.waitForNativeDiscovery();
    }
  }

  const sentTo = (person: CorrectionMember) => deliveries.filter(card => card.recipient === person.openId);
  const action = (person: CorrectionMember, delivered: Delivery, eventId: string, approve = true) => ({
    event_type: 'card.action.trigger', event_id: eventId, operator: { open_id: person.openId },
    context: { open_message_id: delivered.messageId }, action: approvalAction(delivered.card, approve),
  });

  function expectNativeOnly() {
    expect(gateway.listPunchPoints).not.toHaveBeenCalled();
    expect(gateway.writeApprovedCorrection).not.toHaveBeenCalled();
    expect(gateway.cancelApprovedCorrection).not.toHaveBeenCalled();
    expect(gateway.createFlowInstance).not.toHaveBeenCalled();
    expect(gateway.createFlowTask).not.toHaveBeenCalled();
  }

  it('honors both H original OR tasks and admits only the first reply to the same DingTalk original', async () => {
    const row = original('isolated-original-h-or', hApplicant.dingId, [task('31001', hA), task('31002', hB)]);
    active.set(row.instanceId, row);
    await flush();
    const [cardA] = sentTo(hA);
    const [cardB] = sentTo(hB);
    expect(cardA).toBeDefined();
    expect(cardB).toBeDefined();
    expect(cardA.messageId).not.toBe(cardB.messageId);
    expect(sentTo(fallback)).toHaveLength(0);
    expect(fields(cardA.card).flatMap(node => node.behaviors ?? []).some(item => item.default_url === row.detailUrl)).toBe(true);

    const winner = action(hA, cardA, 'isolated-h-or-first');
    const rival = action(hB, cardB, 'isolated-h-or-second', false);
    const raced = await Promise.allSettled([consumer.handle(winner), consumer.handle(rival)]);
    expect(raced[0]).toMatchObject({ status: 'fulfilled', value: { toast: { content: expect.stringContaining('已受理') } } });
    expect(raced[1]).toMatchObject({ status: 'fulfilled', value: { toast: { content: '此待办已处理' } } });
    await expect(consumer.handle(winner)).resolves.toMatchObject({ toast: { content: expect.stringContaining('已受理') } });
    expect(gateway.executeNativeTask).not.toHaveBeenCalled();
    await flush();
    expect(ledger.native(row.instanceId)).toMatchObject({ source: 'dingtalk', status: 'completed', decision: { value: 'approve', actor: { accountId: hA.accountId }, taskId: '31001' } });
    expect(active.get(row.instanceId)?.tasks[1]).toMatchObject({ taskId: '31002', status: 'CANCELED' });
    expect(gateway.executeNativeTask).toHaveBeenCalledTimes(1);
    expect(gateway.executeNativeTask).toHaveBeenCalledWith(expect.objectContaining({ instanceId: row.instanceId, taskId: '31001', actionerUserId: hA.dingId, decision: 'agree' }));
    expectNativeOnly();
  });

  it('mirrors the transferred original to the new floor head, invalidates the old card and uses only the new task for rejection', async () => {
    const row = original('isolated-original-transfer', floorApplicant.dingId, [task('32001', oldHead)]);
    active.set(row.instanceId, row);
    await flush();
    const initial = ledger.native(row.instanceId)!;
    const [oldCard] = sentTo(oldHead);
    const staleReject = action(oldHead, oldCard, 'isolated-transferred-old-card', false);
    active.set(row.instanceId, { ...row, tasks: [task('32001', oldHead, 'CANCELED'), task('32002', newHead)] });
    // Pending-original details are throttled. Advance a full shared detail recheck interval.
    await flush(6 * 3_600_000 + 1);
    const moved = ledger.native(row.instanceId)!;
    const [newCard] = sentTo(newHead);
    expect(moved).toMatchObject({ id: initial.id, nativeId: row.instanceId, status: 'pending', nativeTasks: [{ taskId: '32002', userId: newHead.dingId }] });
    expect(moved.revision).toBeGreaterThan(initial.revision);
    expect(sentTo(oldHead)).toHaveLength(1);
    expect(sentTo(newHead)).toHaveLength(1);
    expect(feishu.patch).toHaveBeenCalledWith(oldCard.messageId, expect.any(Object));
    const lockedOld = feishu.patch.mock.calls.filter(([messageId]) => messageId === oldCard.messageId).at(-1)?.[1] as Card;
    expect(fields(lockedOld).some(node => !node.disabled && (node.name?.startsWith('attendance_correction_reject:') ||
      node.behaviors?.some(behavior => behavior.value?.action === 'attendance_correction_approve')))).toBe(false);
    await expect(consumer.handle(staleReject)).rejects.toThrow(/待办已经变化|不是此申请的审批人|没有可处理的原单待办|记录不存在或不可查看/);
    expect(gateway.executeNativeTask).not.toHaveBeenCalled();
    expect(service.view(moved, newHead).canApprove).toBe(true);
    await consumer.handle(action(newHead, newCard, 'isolated-transferred-current-task', false));
    await flush();
    expect(ledger.native(row.instanceId)).toMatchObject({ status: 'rejected', decision: { actor: { accountId: newHead.accountId }, taskId: '32002' } });
    expect(gateway.executeNativeTask).toHaveBeenCalledTimes(1);
    expect(gateway.executeNativeTask).toHaveBeenCalledWith(expect.objectContaining({ instanceId: row.instanceId, taskId: '32002', actionerUserId: newHead.dingId, decision: 'refuse' }));
    expectNativeOnly();
  });

  it('only delivers unmatched applicant fallback when DingTalk itself assigned the verified fallback reviewer', async () => {
    const assigned = original('isolated-fallback-assigned', unmappedDingId, [task('33001', fallback)]);
    const notAssigned = original('isolated-fallback-not-assigned', unmappedDingId, [
      task('33002', fallback, 'PENDING'), { taskId: '33003', userId: 'isolated-ding-unmapped-approver', status: 'RUNNING', result: 'none' },
    ]);
    active.set(assigned.instanceId, assigned);
    active.set(notAssigned.instanceId, notAssigned);
    await flush();
    const pending = ledger.native(assigned.instanceId)!;
    expect(pending).toMatchObject({ owner: { openId: '', accountId: expect.stringMatching(/^native-only\//) }, approvers: [fallback], nativeTasks: [{ taskId: '33001', userId: fallback.dingId }] });
    expect(ledger.native(notAssigned.instanceId)).toBeUndefined();
    expect(deliveries).toHaveLength(1);
    const [card] = sentTo(fallback);
    expect(JSON.stringify(card.card)).not.toContain(unmappedDingId);
    expect(JSON.stringify(card.card)).not.toContain(notAssigned.instanceId);
    await expect(consumer.handle(action(hA, card, 'isolated-fallback-wrong-recipient'))).rejects.toThrow();
    expect(gateway.executeNativeTask).not.toHaveBeenCalled();
    await consumer.handle(action(fallback, card, 'isolated-fallback-assigned-reviewer'));
    await flush();
    expect(ledger.native(assigned.instanceId)).toMatchObject({ status: 'completed', decision: { actor: { accountId: fallback.accountId }, taskId: '33001' } });
    expect(gateway.executeNativeTask).toHaveBeenCalledTimes(1);
    expect(gateway.executeNativeTask).toHaveBeenCalledWith(expect.objectContaining({ instanceId: assigned.instanceId, taskId: '33001', actionerUserId: fallback.dingId }));

    active.set(notAssigned.instanceId, { ...notAssigned, tasks: [task('33004', fallback)] });
    await flush(6 * 3_600_000 + 1);
    expect(ledger.native(notAssigned.instanceId)).toMatchObject({ status: 'pending', nativeTasks: [{ taskId: '33004', userId: fallback.dingId }] });
    expect(sentTo(fallback)).toHaveLength(2);
    expect(gateway.executeNativeTask).toHaveBeenCalledTimes(1);
    expectNativeOnly();
  });
});
