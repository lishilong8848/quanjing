import express from 'express';
import type { NantongAssistantBusinessQuery as Query } from '../../shared/nantong-assistant.interface';
import { readAuthorizedAssistantData } from '../../server/modules/bitable-sync/nantong-assistant-business-reader';
import { traceAssistantPurchase } from '../../server/modules/bitable-sync/nantong-assistant-purchase-trace';
import { parseInventoryMovementsQuery } from '../../server/modules/inventory-management/inventory-management.query';
import {
  projectInventoryMovementRows, purchaseOriginKey, queryInventoryMovements,
} from '../../server/modules/inventory-management/inventory-management.mapper';

const query = { question: '追溯采购单 CG260601-601', keyword: 'CG260601-601' };
const order = {
  requestCode: query.keyword, title: '隔离样品', quantity: 9, unit: '箱', building: 'H楼',
  executionRecordId: 'recExeA', inventorySku: 'C4019', stage: 'stocked', statusLabel: '采购完成（已入库）',
  createdAt: '2026-05-31T16:03:00Z', orderedAt: '2026-06-02T06:10:00Z', receivedAt: '2026-06-03T10:10:00Z',
  warehouseConfirmed: true, warehouseRequired: true, requester: '不可显示', supplier: '不可显示',
};
const inbound = {
  type: 'inbound', sourceKind: 'purchase', purchaseTraceKey: purchaseOriginKey('recExeA'),
  sku: order.inventorySku, building: order.building, unit: order.unit, quantity: 9, occurredAt: '2026-06-04T06:19:00Z',
};
const outbound = { ...inbound, type: 'outbound', quantity: 3, status: '已出库', occurredAt: '2026-06-08T02:18:00Z' };
const stock = { sku: inbound.sku, building: 'H楼', unit: '箱', quantity: 42 };
type Data = Record<string, Record<string, unknown> | null>;
function fixture(changes: Data = {}) {
  const pages: Data = {
    'purchase-orders': { requests: [{...order, requestCode:'CG260601-6010', executionRecordId:'recOtherApplication', title:'不可显示'}, order] },
    'purchase-inbounds': { items: [] },
    'inventory-inbound': { items: [
      inbound,
      { ...inbound, purchaseTraceKey: purchaseOriginKey('recExeOther'), quantity: 26 },
      { ...inbound, building: 'D楼', quantity: 27 },
    ] },
    'inventory-outbound': { items: [
      outbound,
      { ...outbound, occurredAt: '2026-06-01T01:06:00Z', quantity: 28 },
      { ...outbound, building: 'B楼', quantity: 29 },
      { ...outbound, sku: 'C40190', quantity: 30 },
      { ...outbound, status: '待审批', quantity: 31 },
      { ...outbound, pendingSync: true, quantity: 32 },
      { ...outbound, specialty: '不可见', quantity: 33 },
    ] },
    'inventory-ledger': { items: [stock, { ...stock, sku: 'C40190', quantity: 34 }, { ...stock, quantity: 35, specialty: '不可见' }] },
    ...changes,
  };
  return jest.fn(async (id: string, _query: Query) => {
    if (!(id in pages)) throw new Error('unexpected source');
    const data = pages[id];
    return data ? { data, scope: (row: Record<string, unknown>) => row.specialty !== '不可见' } : null;
  });
}

it('checks private origin only on the exact search and keeps ordinary search, export and building scope intact', () => {
  const fields = { 物品类别号: 'C4019', 楼栋: 'H楼', 入库数量: 9, 计数单位: '箱', 入库日期: Date.parse(inbound.occurredAt) };
  const records = ['采购:recExeA','采购:recExea','手工:recExeA','采购:recExeA、recB','采购:recExeA'].map((origin, index) => ({
    record_id: 'recItem' + index, fields: { ...fields, 楼栋: index === 4 ? 'D楼' : 'H楼', 入库来源: origin },
  }));
  const items = projectInventoryMovementRows(records, 'inbound', [], []);
  const search = purchaseOriginKey('recExeA')!;
  expect(search).toMatch(/^po:[a-f0-9]{8}(?::[a-f0-9]{8}){7}$/);
  const normal = queryInventoryMovements({ inbound: items }, { type:'inbound',search:'C4019' });
  expect(normal.total).toBe(5);
  expect(JSON.stringify(normal)).not.toContain('recExe');
  expect(JSON.stringify(normal)).not.toContain('purchaseTraceKey');
  const result = queryInventoryMovements({ inbound:items }, { type:'inbound',search,allowedBuildings:['H楼'] });
  expect(result.items).toEqual([expect.objectContaining({recordId:'recItem0',purchaseTraceKey:search})]);
  expect(result.summary.totalQuantity).toBe(9);
  expect(JSON.stringify(queryInventoryMovements({ inbound: items }, { type:'inbound',search }, 'all'))).not.toContain('purchaseTraceKey');
  expect(JSON.stringify(items)).not.toContain(search);
});

it('links by exact per-line execution ID, never names, and distinguishes item movements from batch attribution', async () => {
  const read = fixture();
  const result = await traceAssistantPurchase({ ...query, month: '2026-06', building:'H楼' }, read);
  expect(result.answer).toContain('下单 2026-06-02 14:10，签收 2026-06-03 18:10');
  expect(result.answer).toContain('已关联入库 9箱');
  expect(result.answer).toContain('C4019 当前库存 · 42箱');
  expect(result.answer).toContain('同楼同物品后续出库 · 2026-06-08 10:18 3箱');
  expect(result.answer).toContain('不能据此计算本单剩余');
  expect(JSON.stringify(result)).not.toMatch(/不可显示|recExe|po:|(?:26|27|28|29|30|31|32|33|34|35)箱/);
  expect(read).toHaveBeenCalledWith('inventory-inbound', expect.objectContaining({ keyword:inbound.purchaseTraceKey, building:'H楼' }));
  expect(read).toHaveBeenCalledTimes(4);
  expect(result.sources?.map(s => s.id)).toEqual(['purchase-orders','inventory-inbound','inventory-ledger','inventory-outbound']);
});

it('passes the exact origin through the registered GET and rejects a changed session between steps', async () => {
  const principal = { role:'admin', purchaseBuilding:null };
  const identity = { accessPrincipal:principal, accessPrincipalFingerprint:'isolated-session' };
  const access = {
    cookieName:'vnet_access_session', isAccessControlEnabled:()=>true, getUnrestrictedPrincipalFingerprint:()=>'unrestricted',
    readSessionIdentity:()=>({principal, principalFingerprint:identity.accessPrincipalFingerprint}), pagePermissions:()=>({paths:[]}),
  } as unknown as Parameters<typeof readAuthorizedAssistantData>[3];
  const app = express();
  const req = {
    ...identity, app, socket:{remoteAddress:'192.0.2.1'}, headers:{cookie:'vnet_access_session=isolated-session'},
  } as unknown as Parameters<typeof readAuthorizedAssistantData>[2];
  const fields = { 物品类别号:'C4019', 楼栋:'H楼', 入库数量:9, 计数单位:'箱', 入库日期:Date.parse(inbound.occurredAt), 入库来源:'采购:recExeA' };
  const rows = projectInventoryMovementRows([{record_id:'recItem', fields}], 'inbound', [], []);
  let changed = false;
  app.use((request, _res, next) => { Object.assign(request, identity); next(); });
  app.get('/api/purchase-inventory/dashboard', (request, res) =>
    res.json({requests:request.query.view === 'orders' ? [order] : []}));
  app.get('/api/inventory-management/movements', (request, res) => {
    if (changed) Object.assign(request, { accessPrincipalFingerprint:'other' });
    const { query:params } = parseInventoryMovementsQuery(request.query);
    res.json(queryInventoryMovements({inbound:rows}, params));
  });
  app.get('/api/inventory-management/items', (request, res) => res.json({
    items:request.query.search === 'C4019' && request.query.building === 'H楼' ? [stock] : [],
  }));
  const trace = () => traceAssistantPurchase(query, (id, q) => readAuthorizedAssistantData(id, q, req, access));
  const result = await trace();
  expect(result.answer).toContain('C4019 当前库存 · 42箱');
  changed = true;
  const denied = await trace();
  expect(denied.answer).not.toMatch(/已关联入库|42箱/);
  expect(denied.sources?.map(source => source.id)).toEqual(['purchase-orders']);
});

it('does not query downstream data when the order is unavailable, stale, inactive or mismatched', async () => {
  for (const data of [null, { requests:[order], refreshState:'stale' }, {requests:[order],partial:true},
    {requests:[order],hasMore:true}, {requests:[order,{...order,requestCode:'CG260601-602'}]}, { requests:[{...order,specialty:'不可见'}] },
    { requests:[{...order,building:'D楼'}] }, { requests:[{...order,stage:'rejected'}] }, { requests:[{...order,executionRecordId:null}] }]) {
    const read = fixture({ 'purchase-orders':data });
    const result = await traceAssistantPurchase({ ...query, building:'H楼' },read);
    expect(read).toHaveBeenCalledTimes(1);
    expect(result.answer).not.toContain('42箱');
  }
  const reader = fixture();
  await traceAssistantPurchase({ question:'追溯采购单' },reader);
  await traceAssistantPurchase({ ...query,question:'CG260601-601 和 CG260601-602' },reader);
  expect(reader).not.toHaveBeenCalled();
});

it('does not make a guess from the same SKU, an ambiguous origin, or a stale, partial or unauthorized movement', async () => {
  for (const data of [null, {items:[{...inbound, purchaseTraceKey:undefined}]}, {items:[inbound],refreshPending:true},
    {items:[inbound,inbound]}, {items:[inbound],totalPages:2}, {items:[{...inbound,sku:'C40190'}]}]) {
    const read=fixture({'inventory-inbound':data});
    const result=await traceAssistantPurchase(query,read);
    expect(read).toHaveBeenCalledTimes(2);
    expect(result.answer).not.toMatch(/42箱|3箱/);
  }
});

it('matches pending entries by request, execution and building; a matching pending row blocks contradictory attribution', async () => {
  const rows = { ...order, stage:'inbound', warehouseConfirmed:false, statusLabel:'到货已签收（待入库）' };
  for (const pending of [order, { ...order, executionRecordId:'recOther' }, { ...order, requestCode:'CG260601-600' },
    { ...order, building:'D楼' }, { ...order, specialty:'不可见' }]) {
    const read = fixture({ 'purchase-orders':{requests:[rows]}, 'purchase-inbounds':{items:[pending]} });
    const result = await traceAssistantPurchase(query,read);
    expect(result.answer.includes('待入库清单已匹配本单')).toBe(pending===order);
    if (pending===order) expect(read).toHaveBeenCalledTimes(3);
  }
});

it('keeps every line scoped, does not sum duplicate ledgers, and degrades a denied or failed endpoint independently', async () => {
  const read = fixture({ 'purchase-orders':{ requests:[order,{...order,executionRecordId:'recExeB',title:'另一行'}] },
    'inventory-ledger':{ items:[stock,stock] }, 'inventory-outbound':null });
  const result = await traceAssistantPurchase(query,read);
  expect(result.answer).toContain('未核实唯一台账');
  expect(result.answer).toContain('另一行');
  expect(result.answer).not.toMatch(/42箱|84箱/);
  expect(result.sources?.map(s=>s.id)).not.toContain('inventory-outbound');
  const failed = await traceAssistantPurchase(query,async () => { throw new Error('private detail'); });
  expect(failed.answer).not.toContain('private');
  expect(failed.sources).toBeUndefined();
});
