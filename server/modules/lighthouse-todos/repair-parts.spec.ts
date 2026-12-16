/// <reference types="jest" />
import 'reflect-metadata';
jest.mock('../../runtime-env', () => ({}));
jest.mock('../../app.module', () => ({ AppModule: class AppModule {} }));
jest.mock('@lark-apaas/fullstack-nestjs-core', () => ({ configureApp: jest.fn() }));
import { createApiCsrfValidationMiddleware, createStandaloneCsrfSeedMiddleware } from '../../main';
import { Test } from '@nestjs/testing';
import { Reflector } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as bitable from '../../common/feishu/bitable-direct-read';
import { feishuIdentityFingerprint } from '../../common/access/feishu-access-approved-grants';
import { UnifiedAccessGuard } from '../../common/access/unified-access.guard';
import { DEFAULT_ACTIVE_PERSONNEL_TABLE_ID } from '../bitable-sync/active-personnel-directory';
import { InventoryOutboundApprovalStore } from '../inventory-outbound-approval/inventory-outbound-approval.store';
import { PeerKey } from './peer-key';
import { purchaseOriginKey } from '../inventory-management/inventory-management.mapper';
import { PurchaseWorkflowGateway } from '../purchase-inventory/purchase-workflow.gateway';
import { RepairPartsAccess } from './repair-parts.access';
import { repairPartsBodyOptions } from './repair-parts.body';
import { RepairPartsController } from './repair-parts.controller';
import { RepairPartsInventory } from './repair-parts.inventory';
import { RepairPartsPurchase } from './repair-parts.purchase';
import { RepairPartsStore } from './repair-parts.store';
import { RepairPartsService } from './repair-parts.service';

const nonce = () => randomBytes(16).toString('hex');
const context = { scope: 'A', repairId: 'recRepair', followupId: 'recFollow' };
const goods = { name: '测试备件', specialty: '电气', unit: '只', specification: 'S', sku: 'SKU01' };
const choice = { ...goods, building: 'A楼', inventoryRecordId: 'recStock', catalogRecordId: 'recStock', availableQuantity: 10 };
const create = (source = 'stock', count = 2) => ({ ...context, ...goods, action: 'create', quantity: count, mutationId: nonce(),
  lines: [{ source, quantity: count, ...(source === 'borrow' ? { sourceScope: 'B' } : {}) }] });
const act = (part: any, op: string, payload = {}) => ({ ...context, action: 'act', partId: part.id, lineId: part.lines[0].id,
  version: part.version, op, mutationId: nonce(), payload });
const list = { ...context, action: 'list' };
const id = 'recOutbound', appId = 'cli_test';
const key = randomBytes(32);
const person = (n: string) => ({ name: '测试' + n, recordId: 'recPerson' + n, openId: 'ou_test' + n,
  type: 'employee', active: true, buildings: ['A楼'], specialties: ['电气'] });
const one = person('1'), two = person('2');
const principal = (p = one) => ({ role: 'admin', purchaseBuilding: null, displayName: p.name,
  accountId: 'feishu-' + feishuIdentityFingerprint(appId, p.openId), authorizationVersion: 1 });
const fake = (value = {}): any => value;
let directory: string;
let store: RepairPartsStore;
let decisions: InventoryOutboundApprovalStore;
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'repair-parts-fixture-'));
  store = new RepairPartsStore(join(directory, 'parts.sqlite'));
  decisions = new InventoryOutboundApprovalStore(join(directory, 'decisions.json'));
  jest.spyOn(PeerKey.prototype, 'get').mockResolvedValue(key);
  jest.spyOn(bitable, 'fetchBitableRecordsByIds').mockImplementation(async (_http, _source, [record_id]) => [{
    record_id, fields: record_id === context.followupId ? { '维修汇总记录ID-L': context.repairId, '楼栋-L': 'A楼', '所属专业-L': '电气' }
      : { '所属数据中心/楼栋-使用-L': ['A楼'], '所属专业-L': '电气' },
  }]);
});
afterEach(() => {
  jest.restoreAllMocks();
  store.onModuleDestroy();
  rmSync(directory, { recursive: true, force: true });
});

function envelope(command: any, overrides = {}) {
  return { tableId: DEFAULT_ACTIVE_PERSONNEL_TABLE_ID, recordId: one.recordId, scopes: ['A'], timestamp: Math.floor(Date.now() / 1000),
    nonce: nonce(), command, ...overrides };
}
function sign(raw: string) {
  const secret = createHmac('sha256', key).update('lighthouse-panorama/repair-parts/1').digest();
  return createHmac('sha256', secret).update('parts-v1\n' + createHash('sha256').update(raw).digest('hex')).digest('hex');
}

function fixture(scope = 'A') {
  const building = scope + '楼';
  const users = [one, two];
  const principals = users.map(principal);
  const accounts = users.map((p, index) => ({ ...p, kind: 'feishu', enabled: true, appId, id: principals[index].accountId, version: 1 }));
  const config = {
    pagePermissions: (role: string) => ({ paths: role === 'site_member' ? [] :
      ['/inventory-management','/equipment-ledger-management','/purchase-inventory-management'], revision: 1 }),
    currentPrincipal: (id: string) => principals.find(p => p.accountId === id),
    feishuPrincipal: (openId: string) => principals[users.findIndex(p => p.openId === openId)],
    snapshot: () => ({ appId, accounts }),
  };
  const access = new RepairPartsAccess(fake({ read: async () => ({
    appId, snapshotAt: Date.now(), personnelComplete: true, personnelAuthority: {
      people: users, source: { appId, appToken: 'fixture', tableId: DEFAULT_ACTIVE_PERSONNEL_TABLE_ID },
    } }) }), fake(config), fake({ bind: () => ({}) }), store, fake());
  const movement = { ...goods, type: 'outbound', building: 'A楼', quantity: 3, status: '已出库',
    recordId: id, occurredAt: '2026-01-01T00:00:00Z' };
  const rows = [movement];
  const outbound = jest.fn(async (..._args: any[]) => ({ taskId: 'taskOUT' }));
  const outboundTasks = jest.fn<any, any[]>(async () => undefined);
  const inboundTasks = jest.fn<any, any[]>(async () => undefined);
  const manual = jest.fn(async (..._args: any[]) => ({ taskId: 'taskIN' }));
  const purchaseInbound = jest.fn(async (..._args: any[]) => ({ taskId: 'taskPI' }));
  const borrow = jest.fn(async (..._args: any[]) => ({ recordId: 'recBorrow' }));
  const borrowDetail = { sourceBuilding: 'B楼', destinationBuilding: 'A楼', sku: goods.sku, unit: goods.unit,
    quantity: 2, revision: 'revision', stage: 'awaiting-return', actions: ['report-return','extend'] };
  const apply = jest.fn(async (..._args: any[]) => Object.assign(borrowDetail, { revision: 'next', stage: 'awaiting-receipt', actions: ['confirm-receipt'] }));
  const cancel = jest.fn(async (..._args: any[]) => ({ status: 'cancelled' }));
  const getMovements = jest.fn(async ({ type }: any) => ({ items: rows.filter(r => r.type === type), totalPages: 1 }));
  const inventory = new RepairPartsInventory(fake({ getMovements }),
    fake({ getOptions: async ({ building }: any) => [{ ...choice, building }] }), fake({ list: async () => [] }),
    fake({ acceptPending: outbound }), fake({ findByMutationId: outboundTasks }),
    fake({ personalApprovals: (openId: string) => decisions.pendingFor(openId) }), decisions,
    fake({ acceptManual: manual, acceptPurchase: purchaseInbound }), fake({ findInboundByMutationId: inboundTasks }),
    fake({ stage: async () => ({ photos: [{ id: 'photo' }] }) }),
    fake({ listPending: async () => ({ items: [{ ...choice, itemName: goods.name, quantity: 2, executionRecordId: 'recPO' }] }) }),
    fake(), fake(), fake({ create: borrow }), fake({ getCancellation: async () => undefined }),
    fake({ getDetail: async () => borrowDetail, apply }),
    fake({ preview: async () => ({ revision: 'cancel', building: 'B楼', destinationBuilding: 'A楼', quantity: 2 }), cancel }));
  const po = { ...choice, building, recordId: 'recPO', itemName: goods.name, status: '未开始（待审批）',
    requestedQuantity: 2, actualQuantity: null, immediateOutbound: undefined as boolean | undefined };
  const submit = jest.fn((..._args: any[]) => ({ taskId: 'taskPO' }));
  const findPO = jest.fn<any, any[]>(() => undefined);
  const approve = jest.fn(async (..._args: any[]) => ({ taskId: 'taskApproval' }));
  const order = jest.fn(async (..._args: any[]) => { po.status = '下单完成（待签收）'; return { detail: { record: po } }; });
  const receive = jest.fn(async (..._args: any[]) => ({ taskId: 'taskReceipt' }));
  const loadPO = jest.fn(async () => po);
  const purchase = new RepairPartsPurchase(fake({ acceptApplications: submit,
    resolveCurrentApplicant: async () => ({ ...one, position: '值班', building, employeeNo: 'TEST' }) }),
    fake({ assertRequestedBuilding: () => building }), fake({ findByIdentity: findPO }), fake(),
    fake({ getDetail: async () => ({ record: po, allowedActions: [po.status === '未开始（待审批）' ? 'approve' :
      po.status === '审批通过（待下单）' ? 'order' : 'receive'] }), order }),
    fake({ getExecutionRecordAsApp: loadPO, getTenantAccessTokenAsApp: async () => 'fixture' }),
    fake({ acceptAuthorizedDecision: approve, getAuthorizedDecisionTaskStatus: () => ({}) }),
    fake({ acceptReceipt: receive, getReceiptTaskStatus: async () => ({}) }), fake({ todoAssignments: async () => ({
      handled: new Set(), batches: [], direct: new Set(), single: new Set(),
    }) }), fake({ currentDutyRoutePeople: () => [one] }));
  const service = new RepairPartsService(store, access, inventory, purchase);
  const relay = async (cmd: any, user = one) => {
    const body = envelope(cmd, { recordId: user.recordId, scopes: [scope] });
    return (await service.execute(await access.signed(body as any, sign(JSON.stringify(body))), cmd)).data as any;
  };
  return { relay, access, service, users, principals, config, movement, rows, getMovements, outbound, outboundTasks, manual, inboundTasks,
    purchaseInbound, borrow, borrowDetail, apply, cancel, po, loadPO, submit, findPO, approve, order, receive };
}

async function seedApproval() {
  await decisions.registerPending({ recordId: id, version: 1, outboundNumber: 'TEST-NUMBER', policyVersion: 'warehouse-manager-v1',
    applicantOpenId: one.openId, applicantName: one.name, itemName: goods.name, sku: goods.sku, specification: goods.specification,
    brand: '测试', quantity: 2, unit: goods.unit, availableStock: 10, building: 'A楼', location: '测试库位', reason: '测试领用',
    appliedAt: '2026-01-01T00:00:00.000Z', approvers: [{ openId: two.openId, name: two.name }] });
  await decisions.confirmPendingRegistration(id, 1);
  const ref = { recordId: id, version: 1, kind: 'approvalCardDelivery' as const, recipientOpenId: two.openId };
  const lease = await decisions.claimWork(ref);
  if (!lease.claimed) throw new Error('missing lease');
  await decisions.completeWork({ ...ref, leaseToken: lease.leaseToken, messageId: 'om_fixture' });
}

test('both POST routes use the same JSON result and authority, only scoped parsers accept a large raw body', async () => {
  const f = fixture();
  const test = await Test.createTestingModule({
    controllers: [RepairPartsController],
    providers: [{ provide: RepairPartsAccess, useValue: f.access }, { provide: RepairPartsService, useValue: f.service }],
  }).compile();
  const app = test.createNestApplication<NestExpressApplication>({ rawBody: true, bodyParser: false, logger: false });
  app.useBodyParser('json', repairPartsBodyOptions('/api'));
  app.useBodyParser('json', { limit: '1mb' });
  app.use(createStandaloneCsrfSeedMiddleware());
  app.use('/api', createApiCsrfValidationMiddleware());
  const { CsrfMiddleware } = jest.requireActual('@lark-apaas/fullstack-nestjs-core');
  const platformCsrf = new CsrfMiddleware();
  app.use('/api', platformCsrf.use.bind(platformCsrf));
  const token = 'c'.repeat(43);
  const browser = { cookie: 'testsession=valid; suda-csrf-token=' + token, 'x-suda-csrf-token': token };
  const auth = { cookieName: 'testsession', isAccessControlEnabled: () => true, renew: (value: string) =>
    value === 'valid' ? { principal: f.principals[0], principalFingerprint: 'test-fingerprint' } : null };
  app.useGlobalGuards(new UnifiedAccessGuard(new Reflector(), fake(auth)));
  await app.listen(0, '127.0.0.1');
  try {
    const base = await app.getUrl();
    const post = (route: string, body: string, extra = {}) => fetch(base + '/api/' + route,
      { method: 'POST', headers: { 'Content-Type': 'application/json', ...extra }, body });
    const path = 'inventory-management/repair-parts', signed = 'lighthouse/repair-parts';
    const raw = JSON.stringify(envelope(create()), null, 2);
    const res = await post(signed, raw, { 'X-Lighthouse-Signature': sign(raw) });
    expect(res.status).toBe(200);
    const saved = await res.json() as any;
    expect(saved).toMatchObject({ ok: true, data: { item: { ...context, used: 0, version: 1 } } });
    expect((await post(signed, raw, { 'X-Lighthouse-Signature': sign(raw) })).status).toBe(403);
    expect((await post(path, JSON.stringify({ ...list, recordId: one.recordId }))).status).toBe(403);
    const large = JSON.stringify(list) + ' '.repeat(1_100_000);
    expect((await post(path, large, { cookie: 'testsession=valid', 'X-Lighthouse-Signature': sign(large) })).status).toBe(403);
    expect((await post(signed, raw, { cookie: 'testsession=valid', 'X-Lighthouse-Signature': sign(raw) })).status).toBe(403);
    const response = await post(path, large, browser);
    expect(response.status).toBe(200);
    const full = await response.json() as any;
    expect(full).toMatchObject({ ok: true, data: { items: [saved.data.item] } });
    const poll = { ...list, ifRevision: full.data.revision };
    const nativePoll = await post(path, JSON.stringify(poll), browser);
    expect(await nativePoll.json()).toEqual({ ok: true, data: {
      revision: full.data.revision, unchanged: true, items: [], permissions: full.data.permissions,
    } });
    const signedPoll = JSON.stringify(envelope(poll));
    const fromRelay = await post(signed, signedPoll, { 'X-Lighthouse-Signature': sign(signedPoll) });
    const signedFull = await fromRelay.json() as any;
    expect(signedFull.data.items).toEqual([saved.data.item]);
    expect(signedFull.data.revision).not.toBe(full.data.revision);
    const again = JSON.stringify(envelope({ ...list, ifRevision: signedFull.data.revision }));
    const signedHit = await post(signed, again, { 'X-Lighthouse-Signature': sign(again) });
    expect(await signedHit.json()).toEqual({ ok: true, data: {
      revision: signedFull.data.revision, unchanged: true, items: [], permissions: signedFull.data.permissions,
    } });
    const todo = { action: 'todos', scope: 'A', scopes: ['A','B'] };
    const native = await post(path, JSON.stringify(todo), browser);
    const forwarded = JSON.stringify(envelope(todo, { scopes: ['A','B','H'] }));
    const remote = await post(signed, forwarded, { 'X-Lighthouse-Signature': sign(forwarded) });
    expect([native.status, remote.status]).toEqual([200,200]);
    const result = await native.json() as any;
    expect(result).toEqual({ ok: true, data: { items: [], revision: expect.any(String), changeRevision: expect.any(String) } });
    expect(await remote.json()).toEqual({ ok: true, data: { items: [], revision: result.data.revision } });
    expect((await post(path, JSON.stringify({ ...todo, scopes: ['B'] }), browser)).status).toBe(400);
    const outside = JSON.stringify(envelope(todo));
    expect((await post(signed, outside, { 'X-Lighthouse-Signature': sign(outside) })).status).toBe(403);
    const bigSigned = JSON.stringify(envelope(list)) + ' '.repeat(1_100_000);
    expect((await post(signed, bigSigned, { 'X-Lighthouse-Signature': sign(bigSigned) })).status).toBe(200);
    expect((await post('other', large)).status).toBe(413);
    Object.assign(f.principals[0], { impersonation: {} });
    expect((await post(path, JSON.stringify(list), browser)).status).toBe(403);
  } finally { await app.close(); }
}, 30000);

test('wrong key, tampering, stale messages, repeated nonce across restart and ambiguous people are rejected', async () => {
  const f = fixture();
  for (const changes of [{ scopes: ['B'] }, { scopes: ['A','A'] }, { timestamp: 1 }, { tableId: 'wrong' }, { recordId: 'recUnknown' }]) {
    const payload = envelope(list, changes);
    await expect(f.access.signed(payload as any, sign(JSON.stringify(payload)))).rejects.toThrow();
  }
  const payload = envelope(list);
  const raw = JSON.stringify(payload);
  await expect(f.access.signed(payload as any, createHmac('sha256', key).update(raw).digest('hex'))).rejects.toThrow();
  await expect(f.access.signed({ ...payload, command: create() } as any, sign(raw))).rejects.toThrow();
  await f.access.signed(payload as any, sign(raw));
  store.onModuleDestroy();
  await expect(f.access.signed(payload as any, sign(raw))).rejects.toThrow();
  f.users.push({ ...one });
  await expect(f.relay(list)).rejects.toThrow();
});

test('repair identity, specialty, quantity, action, owner and assignment are checked on the server', async () => {
  const f = fixture();
  await expect(f.relay({ ...create(), specialty: '暖通' })).rejects.toThrow();
  await expect(f.relay({ ...create(), quantity: 4 })).rejects.toThrow();
  await expect(f.relay({ ...create(), followupId: 'recOther' })).rejects.toThrow();
  f.principals[0].role = 'site_member';
  await expect(f.relay(create())).rejects.toThrow();
  const options = await f.relay({ ...context, action: 'options', specialty: goods.specialty, source: 'stock' });
  expect(options.items).toEqual([]);
  expect(options.assignees).toEqual([{ id: two.recordId, name: two.name }]);
  const { item } = await f.relay({ ...create(), lines: [{ source: 'stock', quantity: 2, assignee: two.recordId }] });
  expect(item.lines[0].actions).toEqual([]);
  await expect(f.relay(act(item, 'accept'))).rejects.toThrow();
  const owned = (await f.relay(act(item, 'accept'), two)).item;
  expect(owned.lines[0].actions).toContain('outbound');
  await expect(f.relay(act(owned, 'outbound'))).rejects.toThrow();
  await expect(f.relay({ ...act(owned, 'outbound'), repairId: 'recOther' }, two)).rejects.toThrow();
  await expect(f.relay(act(owned, 'purchase'), two)).rejects.toThrow();
  await expect(f.relay(act(item, 'accept'), two)).rejects.toThrow();
  expect(f.outbound).not.toHaveBeenCalled();
});

test('same mutation, competing existing-document allocations, remaining quantity and persistence', async () => {
  const f = fixture();
  const cmd = create();
  const [a,b] = await Promise.all([f.relay(cmd), f.relay(cmd)]);
  expect(a.item.id).toBe(b.item.id);
  await expect(f.relay({ ...cmd, name: '其他物料' })).rejects.toThrow();
  const c = await f.relay(create());
  const bind = (part: any) => act(part, 'bind', { kind: 'outbound', recordId: id });
  const requests = [a.item, c.item].map(bind);
  const results = await Promise.allSettled(requests.map(r => f.relay(r)));
  expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1);
  const winner = results.findIndex(r => r.status === 'fulfilled');
  store.onModuleDestroy();
  expect((await f.relay(requests[winner])).item.used).toBe(2);
  const check = { ...requests[1-winner], action: 'candidates', kind: 'outbound' };
  expect((await f.relay(check)).items[0].availableQuantity).toBe(1);
  const last = await f.relay(create('stock', 1));
  expect((await f.relay(bind(last.item))).item.used).toBe(1);
  expect((await f.relay(check)).items).toHaveLength(0);
  expect((await f.relay(list)).items.reduce((n: number, p: any) => n + p.used, 0)).toBe(3);
});

test.each(['approve-outbound','reject-outbound'])('asynchronous stock and actual shared card decision %s', async op => {
  const f = fixture();
  const { item } = await f.relay(create());
  const cmd = act(item, 'outbound', { applicantOpenId: two.openId });
  const result = await f.relay(cmd);
  expect(result.item.used).toBe(0);
  expect(result.item.lines[0].taskId).toBe('taskOUT');
  await f.relay(cmd);
  expect(f.outbound).toHaveBeenCalledTimes(1);
  const [request,, fingerprint] = f.outbound.mock.calls[0];
  expect(request.applicantOpenId).toBe(one.openId);
  await seedApproval();
  f.outboundTasks.mockResolvedValue({ request, building: 'A楼', principalFingerprint: fingerprint,
    task: { id: 'taskOUT', status: 'completed', result: { recordId: id,
      movement: { ...f.movement, status: '待审批', quantity: 2 } } } });
  const ready = (await f.relay(list, two)).items[0];
  expect(ready.lines[0].documents.outbound).toBe(id);
  expect(ready.lines[0].actions).toContain(op);
  await expect(f.relay(act(ready, op))).rejects.toThrow();
  const decision = act(ready, op, op === 'reject-outbound' ? { reason: '库存不足' } : {});
  expect((await f.relay(decision, two)).item.used).toBe(0);
  expect((await decisions.find(id,1))?.decision?.actorOpenId).toBe(two.openId);
  await expect(decisions.claimDecision({ recordId: id, version: 1, actorOpenId: two.openId,
    messageId: 'om_fixture', action: op === 'approve-outbound' ? 'reject' : 'approve', reason: op === 'approve-outbound' ? '拒绝' : '', eventId: 'other' })).rejects.toThrow();
  const inProgress = await f.relay(list);
  const ref = { recordId: id, version: 1, kind: 'baseSync' as const };
  const lease = await decisions.claimWork(ref);
  if (!lease.claimed) throw new Error('missing base lease');
  await decisions.completeWork({ ...ref, leaseToken: lease.leaseToken });
  const start = Date.now();
  const next = await f.relay({ ...list, ifRevision: inProgress.revision });
  expect(next.unchanged).toBeUndefined();
  expect(next.revision).not.toBe(inProgress.revision);
  const confirmed = next.items[0];
  expect(Date.now() - start).toBeLessThan(2000);
  expect(confirmed.used).toBe(op === 'approve-outbound' ? 2 : 0);
  expect(confirmed.lines[0].used).toBe(confirmed.used);
  expect(confirmed.lines[0].actions).toEqual([]);
  expect(JSON.stringify(confirmed)).not.toContain('fingerprint');
});

test('Lighthouse field projection reads linked IDs, rejects conflicting scope, preserves empty profile specialty and coalesces polling', async () => {
  const f = fixture();
  f.principals[0].role = 'site_member';
  f.users[0] = { ...one, specialties: [] };
  const read = jest.mocked(bitable.fetchBitableRecordsByIds);
  const follow = { '维修汇总记录ID-L': { link_record_ids: [context.repairId] }, '楼栋-L': ['A楼'], '所属专业-L': [{ text: '电气' }] };
  read.mockImplementation(async (_http, _source, [record_id]) => [{ record_id, fields: record_id === context.followupId ? follow :
    { '所属数据中心/楼栋-使用-L': ['A楼'], '所属专业-L': '电气', '所属专业': '暖通' } }]);
  const results = await Promise.all(Array.from({ length: 10 }, () => f.relay(list)));
  expect(results[0].permissions).toContain('create');
  expect(read).toHaveBeenCalledTimes(2);
  await f.relay(list);
  expect(read).toHaveBeenCalledTimes(2);
  const cmd = { ...create(), lines: [{ source: 'stock', quantity: 2, assignee: two.recordId }] };
  const item = (await f.relay(cmd)).item;
  expect(item.lines[0].status).toBe('待接单');
  expect(read).toHaveBeenCalledTimes(4);
  follow['楼栋-L'] = ['B楼'];
  await expect(f.relay(act(item, 'accept'), two)).rejects.toThrow();
  follow['楼栋-L'] = ['A楼'];
  follow['维修汇总记录ID-L'].link_record_ids.push('recOther');
  await expect(f.relay(act(item, 'accept'), two)).rejects.toThrow();
});

test('a definitely rejected submission never replays as success, even after restart', async () => {
  const f = fixture();
  const { item } = await f.relay(create());
  const cmd = act(item, 'outbound');
  const { BadRequestException } = await import('@nestjs/common');
  f.outbound.mockRejectedValueOnce(new BadRequestException({ writeDisposition: 'definitely-not-written', message: '未通过' }));
  await expect(f.relay(cmd)).rejects.toThrow();
  store.onModuleDestroy();
  await expect(f.relay(cmd)).rejects.toThrow('原操作确认未成功');
  expect(f.outbound).toHaveBeenCalledTimes(1);
  const next = (await f.relay(list)).items[0];
  expect(next.lines[0].actions).toContain('outbound');
  await f.relay(act(next, 'outbound'));
  expect(f.outbound).toHaveBeenCalledTimes(2);
});

test('unknown result blocks new writes and same-ID retries', async () => {
  const f = fixture();
  const { item } = await f.relay(create());
  const cmd = act(item, 'outbound');
  f.outbound.mockRejectedValueOnce(new Error('timeout'));
  await expect(f.relay(cmd)).rejects.toThrow('待核对');
  await expect(f.relay(cmd)).rejects.toThrow('待核对');
  const row = (await f.relay(list)).items[0];
  expect(row.lines[0].actions).toEqual([]);
  await expect(f.relay(act(row, 'outbound'))).rejects.toThrow();
  expect(f.outbound).toHaveBeenCalledTimes(1);
});

test('manual inbound confirms only its own task and requires a separate outbound', async () => {
  const f = fixture();
  const { item } = await f.relay(create());
  await f.relay(act(item, 'inbound', { catalogRecordId: 'recStock',
    inboundPhotos: [{ name: 'fixture.jpg', mimeType: 'image/jpeg', base64: 'YWJj' }] }));
  const [request,, principalFingerprint] = f.manual.mock.calls[0];
  expect(request).toMatchObject({ mode: 'existing', type: 'inbound', photoIds: ['photo'], building: 'A楼', quantity: 2 });
  f.inboundTasks.mockResolvedValue({ request, principalFingerprint, task: { id: 'taskIN', status: 'completed',
    result: { recordId: 'recIN', movement: choice } } });
  const part = (await f.relay(list)).items[0];
  expect(part.used).toBe(0);
  expect(part.lines[0].documents.inbound).toBe('recIN');
  expect(part.lines[0].actions).toEqual(['outbound','bind']);
  await f.relay(act(part, 'outbound'));
  expect(f.outbound).toHaveBeenCalledTimes(1);
});

test('a returnable loan can be issued once by the receiving building and still requires return', async () => {
  const f = fixture();
  const { item } = await f.relay(create('borrow'));
  const loan = (await f.relay(act(item, 'borrow', { requiresReturn: true, expectedReturnAt: '2099-01-01T00:00:00Z' }))).item;
  expect(loan.lines[0].actions).toEqual(expect.arrayContaining(['outbound','bind','report-return']));
  const bound = (await f.relay(act(loan,'bind',{kind:'outbound',recordId:id}))).item;
  expect(bound.used).toBe(2);
  expect(bound.lines[0].status).toBe('待借入方归还');
  expect(bound.lines[0].actions).toContain('report-return');
  await expect(f.relay(act(bound, 'outbound'))).rejects.toThrow();
  await expect(f.relay(act(bound, 'cancel-borrow', { revision:'cancel' }))).rejects.toThrow();
  const reported = (await f.relay(act(bound,'report-return',{revision:'revision',returnedAt:new Date().toISOString()}))).item;
  expect(reported.used).toBe(2);
  expect(reported.lines[0].actions).toEqual(['confirm-receipt']);
  expect(f.outbound).not.toHaveBeenCalled();
});

test.each(['return','cancel'])('a loan uses both buildings, original versions and %s workflow', async mode => {
  const f = fixture();
  const { item } = await f.relay(create('borrow'));
  const loan = (await f.relay(act(item, 'borrow', { requiresReturn: true, expectedReturnAt: '2099-01-01T00:00:00Z' }))).item;
  expect(f.borrow.mock.calls[0][0]).toMatchObject({ building: 'B楼', destinationBuilding: 'A楼', quantity: 2, operatorOpenId: one.openId });
  expect(loan.lines[0].actions).toEqual(expect.arrayContaining(['report-return','extend','cancel-borrow']));
  if (mode === 'return') {
    const returned = (await f.relay(act(loan, 'report-return', { revision: 'revision', returnedAt: new Date().toISOString() }))).item;
    expect(returned.lines[0].actions).toContain('confirm-receipt');
    expect(f.apply.mock.calls[0][1]).toMatchObject({ action: 'report-return', revision: 'revision' });
    expect(returned.used).toBe(0);
  } else {
    const cancelled = (await f.relay(act(loan, 'cancel-borrow', { revision: 'cancel' }))).item;
    expect(f.cancel.mock.calls[0][1]).toMatchObject({ revision: 'cancel' });
    expect(cancelled.status).toBe('已撤销');
    expect(cancelled.used).toBe(0);
  }
});

test('purchase application, platform approval, order, receipt, warehouse inbound and subsequent outbound share one line', async () => {
  const f = fixture();
  const { item } = await f.relay(create('purchase'));
  const payload = { shared: { purchaseMethod: '综合采购', purchaseChannel: '线下', procurementForm: '单一采购', supplier: '测试供应商',
    singleReason: '测试', requirementSummary: '测试维修', expectedDeliveryDate: '2099-01-01', applicantOpenId: two.openId, immediateOutbound: true },
    item: { primaryCategory: '测试', secondaryCategory: '测试件', unitPrice: 1, quantity: 100 } };
  await f.relay(act(item, 'purchase', payload));
  const [request] = f.submit.mock.calls[0];
  expect(request.shared).toMatchObject({ applicantOpenId: one.openId, immediateOutbound: true });
  f.po.immediateOutbound = true;
  expect(request.items[0].quantity).toBe(2);
  f.findPO.mockReturnValue({ task: { id: 'taskPO', status: 'completed', result: { created: [{ lineId: item.lines[0].id, recordId: 'recPO' }] } } });
  const [first] = await Promise.all(Array.from({ length: 8 }, () => f.relay(list)));
  expect(f.loadPO).toHaveBeenCalledTimes(1);
  const ready = first.items[0];
  expect(ready.lines[0].actions).toContain('approve-purchase');
  const accepted = await f.relay(act(ready, 'approve-purchase', { purchaseMethod: '综合采购' }));
  expect(accepted.item.used).toBe(0);
  expect(f.approve.mock.calls[0][2].platformProof.actorFeishuOpenId).toBe(one.openId);
  f.po.status = '审批通过（待下单）';
  const approved = (await f.relay(list)).items[0];
  const ordered = (await f.relay(act(approved, 'order', { actualAmount: 3, actualQuantity: 2 }))).item;
  expect(ordered.lines[0].actions).toContain('receive');
  await f.relay(act(ordered, 'receive', { signerOpenId: two.openId }));
  expect(f.receive.mock.calls[0][2].signerOpenId).toBe(one.openId);
  f.po.status = '物品签收（待入库）';
  const received = (await f.relay(list)).items[0];
  expect(received.lines[0].actions).toContain('purchase-inbound');
  const options = await f.relay({ ...context, action: 'options', source: 'purchase', partId: item.id, lineId: item.lines[0].id });
  expect(options.items[0].inventoryRecordId).toBe('recStock');
  await f.relay(act(received, 'purchase-inbound', { inventoryRecordId: 'recStock' }));
  const [input,, principalFingerprint] = f.purchaseInbound.mock.calls[0];
  expect(input.executionRecordId).toBe('recPO');
  f.inboundTasks.mockResolvedValue({ request: input, principalFingerprint,
    task: { id: 'taskPI', status: 'completed', result: { executionRecordId: 'recPO', inboundRecordId: 'recPI' } } });
  f.po.status = '采购完成（已入库）';
  const receivedStock = (await f.relay(list)).items[0];
  expect(receivedStock.lines[0].message).toContain('A楼');
  expect(receivedStock.lines[0].actions).toContain('outbound');
  expect(receivedStock.used).toBe(0);
  expect(receivedStock.lines[0].documents).toEqual({ purchase: 'recPO', inbound: 'recPI' });
  await f.relay(act(receivedStock, 'outbound'));
  expect(f.outbound).toHaveBeenCalledTimes(1);
});

test('an unavailable purchase read on one screen does not invalidate the other screen’s confirmed version', async () => {
  const f = fixture();
  const { item } = await f.relay(create('purchase'));
  const ready = (await f.relay(act(item, 'bind', { kind:'purchase', recordId:'recPO' }))).item;
  expect(ready.lines[0].actions).toContain('approve-purchase');
  f.loadPO.mockRejectedValueOnce(new Error('temporary upstream read failure'));
  const uncertain = (await f.relay(list, two)).items[0];
  expect(uncertain.lines[0].message).toContain('暂时无法核实');
  expect(uncertain.lines[0].actions).toEqual([]);
  expect(uncertain.version).toBe(ready.version);
  expect(store.get(item.id)?.lines[0].message).toBeUndefined();
  expect((await f.relay(list)).items[0].version).toBe(ready.version);
  const approval = act(ready, 'approve-purchase', { purchaseMethod:'综合采购' });
  await f.relay(approval);
  await f.relay(approval);
  expect(f.approve).toHaveBeenCalledTimes(1);
});

test('two independent in-flight lines retain both original task receipts without overwriting each other', async () => {
  const f = fixture();
  const { item } = await f.relay({ ...create(), lines: [
    { source: 'stock', quantity: 1 }, { source: 'stock', quantity: 1 },
  ] });
  let release!: (result: { taskId: string }) => void;
  let entered!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  f.outbound.mockImplementationOnce(async () => new Promise(resolve => { release = resolve; entered(); }));
  const first = f.relay(act(item, 'outbound'));
  await started;
  const during = (await f.relay(list)).items[0];
  expect(during.lines[0].actions).toEqual([]);
  await f.relay({ ...act(during, 'inbound'), lineId: item.lines[1].id });
  release({ taskId: 'first' });
  await first;
  const result = (await f.relay(list)).items[0];
  expect(result.lines.map((l: any) => l.taskId)).toEqual(['first','taskIN']);
  expect(result.used).toBe(0);
  expect(f.outbound).toHaveBeenCalledTimes(1);
  expect(f.manual).toHaveBeenCalledTimes(1);
});

test('failed background task retains a failure receipt for the old mutation after retry', async () => {
  const f = fixture();
  const { item } = await f.relay(create());
  const cmd = act(item, 'outbound');
  await f.relay(cmd);
  const [request,, principalFingerprint] = f.outbound.mock.calls[0];
  f.outboundTasks.mockResolvedValue({ request, principalFingerprint, building: 'A楼',
    task: { id: 'taskOUT', status: 'failed', definitelyNotWritten: true } });
  const refreshed = (await f.relay(list)).items[0];
  expect(refreshed.lines[0].actions).toContain('outbound');
  await expect(f.relay(cmd)).rejects.toThrow('原操作确认未成功');
  expect(f.outbound).toHaveBeenCalledTimes(1);
});

test('wrong stock or wrong building never submits, fresh selection can retry after preflight', async () => {
  const f = fixture();
  const { item } = await f.relay(create());
  const wrong = act(item, 'outbound', { inventoryRecordId: 'recWrong' });
  await expect(f.relay(wrong)).rejects.toThrow();
  await expect(f.relay(wrong)).rejects.toThrow();
  expect(f.outbound).not.toHaveBeenCalled();
  const refreshed = (await f.relay(list)).items[0];
  expect(refreshed.lines[0].actions).toContain('outbound');
  f.rows[0].building = 'B楼';
  await expect(f.relay(act(refreshed, 'bind', { kind: 'outbound', recordId: id }))).rejects.toThrow();
  await f.relay(act(refreshed, 'outbound', { inventoryRecordId: 'recStock' }));
  expect(f.outbound).toHaveBeenCalledTimes(1);
});

test('todos groups only my currently acceptable lines across signed buildings, with zero remote business reads', async () => {
  const f = fixture();
  const assigned = (source = 'stock', quantity = 1) => ({ source, quantity, assignee: two.recordId });
  const first = (await f.relay({ ...create('stock', 7), lines: [
    assigned('stock', 3), assigned('purchase', 2), { ...assigned('borrow'), sourceScope: 'B' }, { source: 'stock', quantity: 1 },
  ] })).item;
  const second = (await f.relay({ ...create(), lines: [assigned('stock', 2)] })).item;
  const copy = store.get(second.id)!;
  copy.id = nonce();
  copy.scope = 'B';
  copy.lines[0].id = nonce();
  copy.repairId = 'recOtherBuilding';
  store.save(copy, 0);
  const read = jest.mocked(bitable.fetchBitableRecordsByIds);
  read.mockClear();
  const directoryRead = jest.spyOn(f.access['directory'], 'read');
  const keyRead = jest.mocked(PeerKey.prototype.get);
  keyRead.mockClear();
  const query = async (scopes?: string[], user = two) => {
    const cmd = { action: 'todos', scope: 'A', ...(scopes && { scopes }) };
    const body = envelope(cmd, { scopes: ['B','A','H'], recordId: user.recordId });
    return (await f.service.execute(await f.access.signed(body as any, sign(JSON.stringify(body))), cmd as any)).data as any;
  };
  const both = await query(['B','A']);
  expect(both.items.map((item: any) => item.id)).toEqual([copy.id, second.id, first.id]);
  expect(both.items[2]).toEqual({ ...context, id: first.id, name: goods.name, specialty: goods.specialty, count: 3, version: first.version });
  expect((await query(['A','B'])).revision).toBe(both.revision);
  expect((await query()).items.map((row: any) => row.scope)).toEqual(['A','A']);
  expect((await query(['A','B'], one)).items).toEqual([]);
  Object.assign(f.principals[1], { role: 'inventory_admin', purchaseBuilding: 'A楼', buildings: ['A楼'] });
  const restricted = await query(['A','B']);
  expect(restricted.items.map((item: any) => [item.id, item.count])).toEqual([[second.id,1],[first.id,1]]);
  expect(restricted.revision).not.toBe(both.revision);
  expect(keyRead.mock.calls.every(([refresh, localOnly]) => !refresh && localOnly)).toBe(true);
  expect(directoryRead.mock.calls.every(([force, localOnly]) => !force && localOnly)).toBe(true);
  expect(read).not.toHaveBeenCalled();
  expect(f.getMovements).not.toHaveBeenCalled();
  expect(f.loadPO).not.toHaveBeenCalled();
  expect(store.get(first.id)?.version).toBe(first.version);
  await f.relay(act(second, 'accept'), two);
  expect((await query()).items.map((row: any) => row.id)).toEqual([first.id]);
  f.principals[1].role = 'site_member';
  expect((await query()).items).toEqual([]);
});

test.each([{}, {scope:'A', scopes:[]}, {scope:'A', scopes:['A','A']}, {scope:'A', scopes:'A'},
  {scope:'B', scopes:['A']}, {scope:'A', scopes:['A','F']}, {scope:'A', scopes:['A','110']}])(
  'todos rejects an invalid or unsigned scope selection %j', async selection => {
    const f = fixture();
    await expect(f.relay({ action: 'todos', ...selection })).rejects.toThrow();
  });

test('ifRevision is isolated by viewer, scope, repair filter and effective grants even for identical empty lists', async () => {
  const f = fixture();
  const initial = await f.relay(list);
  const check = { ...list, ifRevision: initial.revision };
  expect(await f.relay(check)).toEqual({ ...initial, unchanged: true, items: [] });
  expect((await f.relay(check, two)).revision).not.toBe(initial.revision);
  expect((await f.relay({ ...check, followupId: undefined })).revision).not.toBe(initial.revision);
  const a = await f.relay({ action: 'list', scope: 'A' });
  const body = envelope({ action: 'list', scope: 'B', ifRevision: a.revision }, { scopes: ['A','B'] });
  const actor = await f.access.signed(body as any, sign(JSON.stringify(body)));
  expect((await f.service.execute(actor, body.command) as any).data.revision).not.toBe(a.revision);
  const pages = f.config.pagePermissions('admin');
  f.config.pagePermissions = () => ({ ...pages, revision: 2 });
  const updated = await f.relay(check);
  expect(updated.permissions).toEqual(initial.permissions);
  expect(updated.revision).not.toBe(initial.revision);
  expect(updated.unchanged).toBeUndefined();
  await expect(f.relay({ ...check, ifRevision: 1 })).rejects.toThrow();
});

test('revoked access returns a full empty list and newly granted access restores the item', async () => {
  const f = fixture();
  const { item } = await f.relay(create());
  const full = await f.relay(list, two);
  expect(full.items[0].id).toBe(item.id);
  f.principals[1].role = 'site_member';
  const empty = await f.relay({ ...list, ifRevision: full.revision }, two);
  expect(empty.items).toEqual([]);
  expect(empty.unchanged).toBeUndefined();
  expect(empty.revision).not.toBe(full.revision);
  expect(empty.permissions).not.toEqual(full.permissions);
  expect((await f.relay({ ...list, ifRevision: empty.revision }, two)).unchanged).toBe(true);
  f.principals[1].role = 'admin';
  const restored = await f.relay({ ...list, ifRevision: empty.revision }, two);
  expect(restored.unchanged).toBeUndefined();
  expect(restored.items[0].id).toBe(item.id);
});

test('borrow status and relation refresh within 600ms, and a 950ms poll sees the next change', async () => {
  const f = fixture();
  const { item } = await f.relay(create('borrow'));
  await f.relay(act(item, 'borrow', { requiresReturn: true, expectedReturnAt: '2099-01-01T00:00:00Z' }));
  const read = jest.mocked(bitable.fetchBitableRecordsByIds);
  read.mockClear();
  const now = Date.now();
  const clock = jest.spyOn(Date, 'now').mockReturnValue(now);
  const first = await f.relay(list);
  expect(first.items[0].lines[0].revision).toBe('revision');
  const poll = { ...list, ifRevision: first.revision };
  f.borrowDetail.revision = 'second';
  clock.mockReturnValue(now + 599);
  expect(await f.relay(poll)).toEqual({ revision: first.revision, permissions: first.permissions, unchanged: true, items: [] });
  expect(read).toHaveBeenCalledTimes(2);
  clock.mockReturnValue(now + 600);
  const second = await f.relay(poll);
  expect(read).toHaveBeenCalledTimes(4);
  expect(second.items[0].lines[0].revision).toBe('second');
  expect(second.revision).not.toBe(first.revision);
  f.borrowDetail.revision = 'third';
  clock.mockReturnValue(now + 600 + 950);
  const third = await f.relay({ ...list, ifRevision: second.revision });
  expect(third.items[0].lines[0].revision).toBe('third');
  expect(third.revision).not.toBe(second.revision);
  expect(read).toHaveBeenCalledTimes(6);
});

test('write-time checks bypass a warm view and do not join an older in-flight relation read', async () => {
  const f = fixture();
  const { item } = await f.relay(create('borrow'));
  await f.relay(act(item, 'borrow', { requiresReturn: true, expectedReturnAt: '2099-01-01T00:00:00Z' }));
  const full = await f.relay(list);
  f.borrowDetail.revision = 'changed';
  await expect(f.relay(act(full.items[0], 'report-return', { revision: 'revision', returnedAt: new Date().toISOString() })))
    .rejects.toThrow('已变化');
  expect(f.apply).not.toHaveBeenCalled();
  const read = jest.mocked(bitable.fetchBitableRecordsByIds);
  let resume!: () => void;
  const waiting = new Promise<void>(resolve => { resume = resolve; });
  read.mockImplementationOnce(async () => {
    await waiting;
    return [{ record_id: context.repairId, fields: { '所属数据中心/楼栋-使用-L': 'A楼', '所属专业-L': '电气' } }];
  });
  const before = f.access.checkRelation(context as any, undefined, false);
  read.mockResolvedValueOnce([{ record_id: context.repairId, fields: { '所属数据中心/楼栋-使用-L': 'B楼', '所属专业-L': '电气' } }]);
  try { await expect(f.relay(create())).rejects.toThrow('无法确认'); }
  finally { resume(); }
  expect(await before).toEqual(['电气']);
  expect(store.list({ scope: 'A' })).toHaveLength(1);
});

test('native changeRevision follows visible ledger saves independently of todos, without exposing foreign scope changes', async () => {
  const f = fixture();
  const command = { action: 'todos' as const, scope: 'A' as const, scopes: ['A','B'] as ['A','B'] };
  const native = async () => {
    const actor = await f.access.browser({ headers: {}, accessPrincipal: fake(f.principals[1]), accessPrincipalFingerprint: 'native-test' }, true);
    return (await f.service.execute(actor, command)).data as any;
  };
  Object.assign(f.principals[1], { role: 'professional_engineer', purchaseBuilding: 'A楼', buildings: ['A楼'], specialties: ['电气'] });
  const fullRead = jest.spyOn(store, 'list');
  const initial = await native();
  expect(initial.changeRevision).toMatch(/^[a-f0-9]{64}$/);
  const cmd = create();
  const { item } = await f.relay(cmd);
  const visible = await native();
  expect(visible.changeRevision).not.toBe(initial.changeRevision);
  expect(visible.items).toEqual([]);
  expect(visible.revision).toBe(initial.revision);
  await f.relay(cmd);
  expect((await native()).changeRevision).toBe(visible.changeRevision);
  const other = store.get(item.id)!;
  other.id = nonce(); other.scope = 'B';
  store.save(other, 0);
  other.id = nonce(); other.scope = 'A'; other.specialty = '暖通';
  store.save(other, 0);
  expect((await native()).changeRevision).toBe(visible.changeRevision);
  expect(fullRead).not.toHaveBeenCalled();
  const updated = await f.relay(act(item, 'outbound'));
  expect(updated.item.lines[0].taskId).toBe('taskOUT');
  const after = await native();
  expect(after.changeRevision).not.toBe(visible.changeRevision);
  expect(after.revision).toBe(initial.revision);
  store.onModuleDestroy();
  expect(await native()).toEqual(after);
  expect(await f.relay({ action: 'todos', scope: 'A', native: true })).not.toHaveProperty('changeRevision');
  f.principals[1].role = 'site_member';
  expect(await native()).not.toHaveProperty('changeRevision');
});

test('purchase-only change signal excludes stock-only demands and non-permitted buildings', async () => {
  const f = fixture();
  Object.assign(f.principals[1], { role: 'purchase_applicant', purchaseBuilding: 'A楼', buildings: ['A楼'] });
  const get = async (scope: 'A' | 'B') => {
    const actor = await f.access.browser({ accessPrincipal: fake(f.principals[1]), accessPrincipalFingerprint: 'native-test', headers: {} }, true);
    return (await f.service.execute(actor, { action: 'todos', scope })).data as any;
  };
  const initial = await get('A');
  expect(initial.changeRevision).toBeTruthy();
  expect(await get('B')).not.toHaveProperty('changeRevision');
  await f.relay(create('stock'));
  expect(await get('A')).toEqual(initial);
  await f.relay(create('purchase'));
  expect((await get('A')).changeRevision).not.toBe(initial.changeRevision);
});

function buildingFixture(scope: string) {
  const f = fixture(scope);
  const building = scope + '楼';
  f.movement.building = building;
  jest.mocked(bitable.fetchBitableRecordsByIds).mockImplementation(async (_http, _source, [record_id]) => [{
    record_id, fields: record_id === context.followupId ? { '维修汇总记录ID-L': context.repairId, '楼栋-L': building, '所属专业-L': '电气' }
      : { '所属数据中心/楼栋-使用-L': [building], '所属专业-L': '电气' },
  }]);
  f.rows.push(fake({ ...choice, sourceKind: 'purchase', purchaseTraceKey: purchaseOriginKey('recPO'), building,
    recordId: 'recInbound', type: 'inbound', quantity: 2, status: '已入库' }));
  const run = (cmd: any) => f.relay({ ...cmd, scope });
  return { ...f, run };
}

test('selected B-building immediate issue survives restart and only allows allocation of a verified existing outbound', async () => {
  const f = buildingFixture('B');
  const { item } = await f.run(create('purchase'));
  const payload = { shared: { purchaseMethod: '综合采购', purchaseChannel: '线下', procurementForm: '单一采购',
    supplier: '测试', requirementSummary: '测试', expectedDeliveryDate: '2099-01-01', immediateOutbound: true },
    item: { primaryCategory: '测试', secondaryCategory: '测试', unitPrice: 1 } };
  await f.run(act(item, 'purchase', payload));
  expect(f.submit.mock.calls[0][0].shared.immediateOutbound).toBe(true);
  f.findPO.mockReturnValue({ task: { id: 'taskPO', status: 'completed', result: { created: [{ lineId: item.lines[0].id, recordId: 'recPO' }] } } });
  f.po.immediateOutbound = true;
  f.po.status = '采购完成（已入库）';
  store.onModuleDestroy();
  const ready = (await f.run(list)).items[0];
  expect(ready.used).toBe(0);
  expect(ready.lines[0]).toMatchObject({ immediateOutbound: true, actions: ['bind'], documents: { inbound: 'recInbound' } });
  await expect(f.run(act(ready, 'outbound', { immediateOutbound: false }))).rejects.toThrow();
  await expect(f.run(act(ready, 'bind', { kind: 'outbound', recordId: 'recUnrelated' }))).rejects.toThrow();
  const linked = await f.run(act(ready, 'bind', { kind: 'outbound', recordId: id }));
  expect(linked.item.used).toBe(2);
  expect(linked.item.lines[0].documents.outbound).toBe(id);
  expect(f.outbound).not.toHaveBeenCalled();
});

test.each([['H',true,false], ['B',undefined,false], ['E',false,true], ['A',true,true], ['A',undefined,false]] as const)(
  'externally linked purchase reads its original checkbox in %s (value %s)', async (scope, choice, manual) => {
    const f = buildingFixture(scope);
    f.po.status = '采购完成（已入库）';
    f.po.immediateOutbound = choice;
    const { item } = await f.run(create('purchase'));
    const linked = (await f.run(act(item, 'bind', { kind: 'purchase', recordId: 'recPO', shared: { immediateOutbound: !choice } }))).item;
    expect(linked.lines[0].actions.includes('outbound')).toBe(manual);
    expect(linked.lines[0].actions).toContain('bind');
    expect(linked.used).toBe(0);
    if (!manual) await expect(f.run(act(linked, 'outbound'))).rejects.toThrow();
    else if (scope === 'E') {
      f.po.immediateOutbound = true;
      await expect(f.run(act(linked, 'outbound'))).rejects.toThrow();
    }
    expect(f.outbound).not.toHaveBeenCalled();
  });

test.each([[true,true], [{ value: ['是'] },true], [false,false], ['0',false], [null,undefined], [[true,false],undefined], ['unknown',undefined]])(
  'purchase gateway preserves the original checkbox or marks it unknown (%j)', async (raw, expected) => {
    const gateway = Object.create(PurchaseWorkflowGateway.prototype) as PurchaseWorkflowGateway;
    Object.assign(gateway, { readExecutionRecordAsApp: async () => ({
      record_id: 'recPO', fields: { '采购到货入库后是否需要立即领用出库': raw },
    }) });
    expect((await gateway.getExecutionRecordAsApp('recPO', true)).immediateOutbound).toBe(expected);
    expect(await gateway.getExecutionRecordAsApp('recPO')).not.toHaveProperty('immediateOutbound');
  });
