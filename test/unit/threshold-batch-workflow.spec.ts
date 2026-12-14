import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { ThresholdAdjustmentService } from '../../server/modules/threshold-management/threshold-adjustment.service';
import { ThresholdStore } from '../../server/modules/threshold-management/threshold.store';
import { ThresholdController } from '../../server/modules/threshold-management/threshold.controller';
import { FeishuCardActionRouter } from '../../server/modules/purchase-inventory/feishu-card-action.router';
import * as io from '../../server/common/approval-ledger-io';
import { currentHotfixActivation, closeHotfixActivation } from '../../server/common/hotfix-runtime-activation';
import { feishuIdentityFingerprint } from '../../server/common/access/feishu-access-approved-grants';
import * as cfg from '../../server/common/config/external-services.config';
import { thresholdContentFingerprint } from '../../shared/threshold-bitable';
import type { ThresholdRecord } from '../../shared/threshold-management.interface';
import type { ThresholdAdjustmentEntry } from '../../server/modules/threshold-management/threshold-adjustment.store';
import type { ThresholdBatchInput } from '../../shared/threshold-adjustment.interface';

const employee = (key: string, position: string, buildings = ['A楼', 'B楼']) =>
  ({ name: key, openId: 'ou_fixture_' + key, position, buildings, professions: ['电气'] });
const roles = [employee('employee', '电气工程师'), employee('A', '设施运维主管', ['A楼']),
  employee('B', '设施运维主管', ['B楼']), employee('lead', '电气主管'), employee('manager', '设施运维经理')];
const actor = { role: 'editor' as const, purchaseBuilding: null,
  accountId: 'feishu-' + feishuIdentityFingerprint('cli_fixture', roles[0].openId) };
const context = { roles, engineers: [{ ...roles[0], profession: '电气' }] };
let dir: string, previousPath: string | undefined, previousAppId: string | undefined;
const services: ThresholdAdjustmentService[] = [];
beforeAll(async () => {
  const gate = currentHotfixActivation();
  gate.completeBootstrap();
  await gate.refresh();
  expect(gate.isAcceptingNewWork()).toBe(true);
});
afterAll(() => closeHotfixActivation());
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'threshold-batch-test-'));
  previousPath = process.env.THRESHOLD_APPROVAL_LEDGER_PATH;
  previousAppId = process.env.FEISHU_APP_ID;
  process.env.THRESHOLD_APPROVAL_LEDGER_PATH = join(dir, 'approval.json');
  process.env.FEISHU_APP_ID = 'cli_fixture';
  jest.spyOn(cfg, 'getFeishuAuthPayload').mockReturnValue({ app_id: 'cli_fixture', app_secret: 'synthetic' });
});
afterEach(async () => {
  await Promise.all(services.splice(0).map(s => s.onModuleDestroy()));
  if (previousPath === undefined) delete process.env.THRESHOLD_APPROVAL_LEDGER_PATH;
  else process.env.THRESHOLD_APPROVAL_LEDGER_PATH = previousPath;
  if (previousAppId === undefined) delete process.env.FEISHU_APP_ID;
  else process.env.FEISHU_APP_ID = previousAppId;
  jest.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

async function fixture(count = 6, twoBuildings = false, syncEnabled = false) {
  const records: ThresholdRecord[] = Array.from({length: count}, (_,i) => ({
    id: 'param-' + i, profession: '电气', building: twoBuildings && i % 2 ? 'B楼' : 'A楼', device: 'UPS',
    parameter: '输出-' + i, section: '输出', location: '配电间', unit: 'V', kind: '设定', enabled: '', note: '',
    value: '220', version: 1, updatedAt: '', source: null,
  }));
  const store = new ThresholdStore(join(dir, 'records.json'), records, [], syncEnabled);
  const input: ThresholdBatchInput = { clientMutationId: 'threshold-' + randomUUID(), plannedAt: new Date(Date.now() - 500).toISOString(),
    reason: '隔离测试', items: records.map((r,i) => ({thresholdId: r.id, expectedVersion: 1, expectedContent: thresholdContentFingerprint(r), value: String(221+i)})) };
  const gateway = { readContext: jest.fn(async () => context), peekContext: jest.fn(() => context),
    recover: jest.fn(async (): Promise<ThresholdAdjustmentEntry[]> => []),
    syncBatch: jest.fn(async (entries: ThresholdAdjustmentEntry[]) => entries.map(e => 'rec_' + e.adjustment.id)) };
  let seq = 0;
  const messages = { sendInteractiveCard: jest.fn(async (_actor: string, _card: any, _uuid: string) => 'om_fixture_' + ++seq),
    patchInteractiveCard: jest.fn(async (_message: string, _card: any) => {}) };
  const sync = { kick: jest.fn() };
  const access = { canUseFeishuBusinessIdentity: jest.fn(() => true) };
  const restart = async () => {
    const service = new ThresholdAdjustmentService(store, sync as never, gateway as never, messages as never, access as never);
    services.push(service);
    jest.spyOn(service, 'kick').mockImplementation(() => {});
    await service.runPending();
    return service;
  };
  const service = await restart();
  const controller = new ThresholdController(store, sync as never, service);
  const router = new FeishuCardActionRouter({} as never,{} as never,{} as never,{} as never,{} as never,{} as never,{} as never,service);
  const submit = async () => controller.submitAdjustment(input, { accessPrincipal: actor } as never) as ReturnType<typeof service.submitBatch>;
  const callback = (role: string, action: string, i = 0, ids?: string[], page = 0) => {
    const row = service.ledger.list().find(e => e.batchOrder === i)!;
    const m = row.messages.filter(r => r.batchRole === role).at(-1)!;
    return { event_type:'card.action.trigger', operator: {open_id:m.openId}, context:{open_message_id:m.messageId},
      action: {tag:'button', value:{workflowType:'threshold_adjustment',groupId:row.adjustment.batch!.groupId,role,action,page,
        ...(ids ? {ids} : ['approve','complete','not_completed'].includes(action) ? {scope:'all'} : {})}} };
  };
  return { store, service, input, submit, callback, gateway, messages, sync, router, access, restart };
}

it('100项一次受理，两个角色各一张，跨页全批审批及确认均一次落账，重试不重复生效', async () => {
  const {service, store, submit, callback, gateway, messages, router, restart} = await fixture(100);
  const writes = jest.spyOn(io, 'writeApprovalLedger');
  const durations: Record<string, number> = {};
  const start = performance.now();
  const batch = await submit();
  durations.submit = Math.round(performance.now()-start);
  expect(batch.items).toHaveLength(100);
  expect(writes).toHaveBeenCalledTimes(1);
  expect((await submit()).batchId).toBe(batch.batchId);
  expect(messages.sendInteractiveCard).not.toHaveBeenCalled();
  await service.runPending();
  expect(messages.sendInteractiveCard).toHaveBeenCalledTimes(2);
  expect(messages.patchInteractiveCard).not.toHaveBeenCalled();
  const click = async (role: string, action: string) => {
    const payload = callback(role, action, 0, undefined, 19);
    writes.mockClear();
    const syncs = gateway.syncBatch.mock.calls.length;
    const start = performance.now();
    const response = await router.handle(payload);
    durations[role] = Math.round(performance.now()-start);
    expect(response.toast.content).toContain('100 项');
    expect(response.card?.type).toBe('raw');
    expect(writes).toHaveBeenCalledTimes(1);
    expect(gateway.syncBatch).toHaveBeenCalledTimes(syncs);
    const retry = await router.handle(payload);
    expect(retry.toast.content).toContain('已处理');
    expect(writes).toHaveBeenCalledTimes(1);
  };
  await click('building','approve');
  expect(service.ledger.list().every(e => e.adjustment.state === 'pending')).toBe(true);
  await click('professional','approve');
  await service.runPending();
  expect(store.list().records.every(r => r.version === 1)).toBe(true);
  expect(messages.sendInteractiveCard.mock.calls.filter(call => call[1].header.title.content.includes('工程师确认'))).toHaveLength(1);
  await click('engineer','complete');
  expect(service.ledger.list().every(e => e.adjustment.state === 'confirmed')).toBe(true);
  await service.runPending();
  expect(service.ledger.list().every(e => e.adjustment.state === 'completed' && e.adjustment.syncState === 'success')).toBe(true);
  expect(store.list().records.every(r => r.version === 2 && r.value === String(221+Number(r.id.slice(6))))).toBe(true);
  const total = messages.sendInteractiveCard.mock.calls.length;
  const recovered = await restart();
  await recovered.runPending();
  expect(messages.sendInteractiveCard).toHaveBeenCalledTimes(total);
  expect(store.list().records.every(r => r.version === 2)).toBe(true);
  process.stdout.write('THRESHOLD_BATCH_100_MS ' + JSON.stringify(durations) + '\n');
  for (const duration of Object.values(durations)) expect(duration).toBeLessThan(1000);
}, 20000);

it('跨楼分组、身份和选择范围校验，全组预检失败不部分写入，批次键不能复用', async () => {
  const { service, submit, input, callback, messages, access } = await fixture(6,true);
  input.items[5].expectedVersion=9;
  await expect(submit()).rejects.toThrow('原阈值已变化');
  expect(service.ledger.list()).toHaveLength(0);
  input.items[5].expectedVersion=1;
  const result = await submit();
  expect(new Set(result.items.map(item => item.batch!.groupId)).size).toBe(2);
  input.items[0].value='changed';
  await expect(submit()).rejects.toThrow('不一致');
  await service.runPending();
  expect(messages.sendInteractiveCard).toHaveBeenCalledTimes(4);
  const a = callback('building','approve');
  const b = callback('building','approve',1);
  await expect(service.handleCardAction({...a,operator:b.operator})).rejects.toThrow('不匹配');
  await expect(service.handleCardAction({...a,context:b.context})).rejects.toThrow('批次消息不存在或不属于本人');
  await expect(service.handleCardAction(callback('building','approve',0,[result.items[1].id]))).rejects.toThrow('范围');
  access.canUseFeishuBusinessIdentity.mockReturnValue(false);
  await expect(service.handleCardAction(a)).rejects.toThrow('不可办理');
  access.canUseFeishuBusinessIdentity.mockReturnValue(true);
  await service.handleCardAction(a);
  expect(service.ledger.list().filter(row => row.adjustment.stages[0].decision)).toHaveLength(3);
  expect(service.ledger.list().filter(row => row.adjustment.before.building==='B楼').every(row => !row.adjustment.stages[0].decision)).toBe(true);
});

it('先核对全批人员与楼栋，未到计划时间不发确认卡，恢复时整批只落一次', async () => {
  const {service, submit, input, messages, callback, restart, gateway} = await fixture(6);
  input.plannedAt = new Date(Date.now()+86400000).toISOString();
  input.items[5].engineerOpenId = roles[1].openId;
  await expect(submit()).rejects.toThrow('代提交仅限管理员');
  expect(service.ledger.list()).toHaveLength(0);
  delete input.items[5].engineerOpenId;
  await submit();
  await service.runPending();
  await service.handleCardAction(callback('building','approve'));
  await service.handleCardAction(callback('professional','approve'));
  await service.runPending();
  const rows = service.ledger.list();
  expect(rows.every(e => e.adjustment.state === 'awaiting_completion' && !e.messages.some(m => m.kind==='confirmation'))).toBe(true);
  const before = messages.sendInteractiveCard.mock.calls.length;
  gateway.recover.mockResolvedValue(rows.reverse());
  process.env.THRESHOLD_APPROVAL_LEDGER_PATH = join(dir, 'recovered.json');
  const writes = jest.spyOn(io,'writeApprovalLedger');
  const restored = await restart();
  expect(writes).toHaveBeenCalledTimes(1);
  expect(restored.ledger.list()).toHaveLength(6);
  expect(messages.sendInteractiveCard).toHaveBeenCalledTimes(before);
  jest.spyOn(Date,'now').mockReturnValue(Date.parse(input.plannedAt)+1);
  await restored.runPending();
  expect(messages.sendInteractiveCard).toHaveBeenCalledTimes(before + 1);
  expect(restored.ledger.list().every(e => e.messages.filter(m => m.kind==='confirmation').length === 1)).toBe(true);
}, 20000);

it('同楼同专业但工程师不同也分卡，确认和更新都只限来卡设备', async () => {
  const {service,input,callback,gateway,messages,store} = await fixture(2);
  const another = {...employee('other','电气工程师'), profession:'电气'};
  gateway.peekContext.mockReturnValue({...context,engineers:[...context.engineers,another]});
  input.items[0].engineerOpenId = roles[0].openId;
  input.items[1].engineerOpenId = another.openId;
  const {items} = await service.submitBatch(input,{...actor,role:'admin'});
  expect(items[0].batch!.groupId).not.toBe(items[1].batch!.groupId);
  await service.runPending();
  for (const i of [0,1]) {
    await service.handleCardAction(callback('building','approve',i));
    await service.handleCardAction(callback('professional','approve',i));
  }
  await service.runPending();
  const confirmations = messages.sendInteractiveCard.mock.calls.filter(c => c[1].header.title.content.includes('工程师确认'));
  expect(confirmations).toHaveLength(2);
  for (const [recipient, card] of confirmations)
    expect(JSON.stringify(card)).not.toContain(recipient === another.openId ? '输出-0' : '输出-1');
  const first = callback('engineer','complete');
  const second = callback('engineer','complete',1);
  await expect(service.handleCardAction({...first,operator:second.operator})).rejects.toThrow('不匹配');
  await service.handleCardAction(second);
  await service.runPending();
  expect(store.list().records.find(r=>r.id==='param-0')?.version).toBe(1);
  expect(store.list().records.find(r=>r.id==='param-1')?.version).toBe(2);
}, 20000);

it('只处理原消息内的选中项，已驳回项不能覆盖，旧确认轮次不可反悔', async () => {
  const { service, store, submit, callback, router } = await fixture(7);
  const {items} = await submit();
  await service.runPending();
  const initial = callback('building','approve');
  const g = items[0].batch!.groupId;
  const form = (name:string, form_value:Record<string,unknown>) => ({...initial, action:{tag:'button',name,form_value}});
  const rejected = await router.handle(form('threshold_batch_reject:'+g+':building:0:'+items[0].id, {threshold_rejection_reason:'设备未到场'}));
  expect(rejected.toast.content).toContain('驳回 1 项');
  const picked = await router.handle(form('threshold_batch_pick:'+g+':building:1', {threshold_item_ids:[items[5].id,items[6].id]}));
  expect(picked.toast.content).toContain('同意 2 项');
  await expect(service.handleCardAction(callback('building','approve',0,[items[6].id],0))).rejects.toThrow('范围');
  await Promise.all([service.handleCardAction(initial),service.handleCardAction(callback('professional','approve'))]);
  await service.runPending();
  const confirmations=callback('engineer','complete',1);
  await service.handleCardAction(callback('engineer','not_completed',1,[items[1].id]));
  expect((await service.handleCardAction(confirmations)).toast).toContain('完成 5 项');
  await service.runPending();
  expect(service.ledger.get(items[0].id)!.adjustment.state).toBe('rejected');
  expect(service.ledger.get(items[1].id)!.adjustment.execution!.round).toBe(2);
  expect(store.list().records.filter(r=>r.version===2)).toHaveLength(5);
  expect((await service.handleCardAction(confirmations)).claimed).toBe(false);
  expect(service.ledger.get(items[1].id)!.adjustment.state).toBe('awaiting_completion');
});

it('工程师确认后按原版本逐项生效，已变更项不被覆盖；同步未完成不提前宣称成功', async () => {
  const {service, submit, callback, store, messages} = await fixture(3,false,true);
  const {items} = await submit();
  await service.runPending();
  await service.handleCardAction(callback('building','approve'));
  await service.handleCardAction(callback('professional','approve'));
  await service.runPending();
  const before=items[1].before;
  const other = store.mutate({operation:'update',id:before.id, clientMutationId:'synthetic-external-001', expectedVersion:1,
    expectedContent:thresholdContentFingerprint(before),record:{...before,value:'333'}},'fixture-other');
  store.finishSync(other.clientMutationId,{state:'success'});
  await service.handleCardAction(callback('engineer','complete'));
  await service.runPending();
  expect(service.ledger.get(items[1].id)!.adjustment.state).toBe('conflict');
  expect(store.list().records.find(r=>r.id===before.id)?.value).toBe('333');
  expect(service.ledger.get(items[0].id)!.adjustment.state).toBe('applying');
  expect(messages.sendInteractiveCard.mock.calls.some(c=>c[0]===roles[4].openId)).toBe(false);
  store.finishSync('approved-'+items[0].id,{state:'success'});
  await service.runPending();
  expect(messages.sendInteractiveCard.mock.calls.some(c=>c[0]===roles[4].openId)).toBe(false);
  store.finishSync('approved-'+items[2].id,{state:'success'});
  await service.runPending();
  expect(service.ledger.list().filter(e=>e.adjustment.state==='completed')).toHaveLength(2);
  expect(messages.sendInteractiveCard.mock.calls.filter(c=>c[0]===roles[4].openId)).toHaveLength(1);
});

it('失败不返回成功且保留原字节，重复和并发点击只记一份决定', async () => {
  const {service, submit, callback} = await fixture();
  await submit();
  await service.runPending();
  const file=service.ledger.path;
  const before=readFileSync(file);
  const payload=callback('building','approve');
  const write=jest.spyOn(io,'writeApprovalLedger').mockRejectedValueOnce(new Error('synthetic failed write'));
  await expect(service.handleCardAction(payload)).rejects.toThrow('synthetic failed write');
  expect(readFileSync(file)).toEqual(before);
  write.mockClear();
  const responses=await Promise.all([service.handleCardAction(payload), service.handleCardAction(payload)]);
  expect(responses.map(r=>r.claimed).sort()).toEqual([false,true]);
  expect(write).toHaveBeenCalledTimes(1);
  expect(service.ledger.list().every(e=>e.adjustment.stages.filter(s=>s.decision).length===1)).toBe(true);
});

it('发第二张审批卡时第一人驳回，结果仍送申请人且不能再次审批', async () => {
  const {service, submit, callback, messages} = await fixture(2);
  const {items} = await submit();
  messages.sendInteractiveCard.mockResolvedValueOnce('om_fixture_building').mockImplementationOnce(async () => {
    const initial = callback('building','approve');
    const name = 'threshold_batch_reject:' + items[0].batch!.groupId + ':building:0:all';
    const action = {tag:'button', name, form_value:{threshold_rejection_reason:'暂停调整'}};
    expect((await service.handleCardAction({...initial,action})).claimed).toBe(true);
    return 'om_fixture_professional';
  });
  await service.runPending();
  await service.runPending();
  expect(messages.sendInteractiveCard.mock.calls.filter(c => c[0] === roles[0].openId)).toHaveLength(1);
  expect(service.ledger.list().every(e => e.adjustment.state === 'rejected')).toBe(true);
  expect((await service.handleCardAction(callback('professional','approve'))).claimed).toBe(false);
});

it('审批同步持续失败按上限退避，人工作业恢复后原卡不残留同步异常', async () => {
  const {service, submit, gateway, messages} = await fixture(1);
  const {items} = await submit();
  await service.runPending();
  const row = () => service.ledger.get(items[0].id)!;
  const clock = jest.spyOn(Date, 'now');
  const normal = gateway.syncBatch.getMockImplementation()!;
  gateway.syncBatch.mockRejectedValue(new Error('fake outage'));
  await service.retry(items[0].id, actor);
  for (let i=1;i<=6;i++) {
    await service.runPending();
    expect(row().attempts).toBe(i);
    expect(row().adjustment.syncState).toBe('error');
    clock.mockReturnValue(row().nextAttemptAt!+1);
  }
  const attempts = gateway.syncBatch.mock.calls.length;
  await service.runPending();
  expect(gateway.syncBatch).toHaveBeenCalledTimes(attempts);
  gateway.syncBatch.mockImplementation(normal);
  await service.retry(items[0].id, actor);
  messages.patchInteractiveCard.mockRejectedValueOnce(new Error('fake patch outage'));
  await service.runPending();
  expect(row().attempts).toBe(1);
  clock.mockReturnValue(row().nextAttemptAt!+1);
  messages.patchInteractiveCard.mockClear();
  await service.runPending();
  expect(row().attempts).toBe(0);
  expect(row().adjustment.syncState).toBe('success');
  expect(messages.patchInteractiveCard).toHaveBeenCalled();
  expect(JSON.stringify(messages.patchInteractiveCard.mock.calls)).not.toContain('同步异常');
  expect(messages.sendInteractiveCard).toHaveBeenCalledTimes(2);
}, 20000);

it('确认卡回执丢失后有增量待确认，旧范围按原 UUID 恢复，新增项分开发送', async () => {
  const {service, submit, callback, messages} = await fixture(2);
  const {items} = await submit();
  await service.runPending();
  await service.handleCardAction(callback('building','approve'));
  await service.handleCardAction(callback('professional','approve',0,[items[0].id]));
  messages.sendInteractiveCard.mockResolvedValueOnce('om_fixture_applicant')
    .mockRejectedValueOnce(new Error('lost receipt'));
  await service.runPending();
  const before = service.ledger.get(items[0].id)!;
  const uuid = before.pendingBatchCard!.uuid;
  expect(messages.sendInteractiveCard.mock.calls.at(-1)![2]).toBe(uuid);
  await service.handleCardAction(callback('professional','approve',1,[items[1].id]));
  jest.spyOn(Date, 'now').mockReturnValue(before.nextAttemptAt!+1);
  await service.runPending();
  const sent = messages.sendInteractiveCard.mock.calls.slice(-2);
  expect(sent[0][2]).toBe(uuid);
  expect(sent[1][2]).not.toBe(uuid);
  expect(service.ledger.list().every(e => !e.pendingBatchCard)).toBe(true);
  expect((await service.handleCardAction(callback('engineer','complete'))).toast).toContain('完成 1 项');
  expect(service.ledger.get(items[1].id)!.adjustment.state).toBe('awaiting_completion');
}, 20000);

it('批量审批在等待中的普通任务之前落账，独立后台任务不阻塞审批', async () => {
  const {service,submit,callback} = await fixture();
  const {items}=await submit();
  await service.runPending();
  const order:string[]=[];
  const first=items[0].id;
  const jobs=Array.from({length:8},()=>service.ledger.change(first,()=>{order.push('ordinary');}));
  const approval=service.handleCardAction(callback('building','approve')).then(()=>{order.push('approved');});
  await Promise.all([...jobs,approval]);
  expect(order[0]).toBe('approved');
});
