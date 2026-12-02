import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { InventoryBorrowNoticeService, dueBorrow } from '../../server/modules/inventory-management/inventory-borrow-notice.service';
import { InventoryBorrowNoticeStore } from '../../server/modules/inventory-management/inventory-borrow-notice.store';
import type { InventoryBorrowReceipt, InventoryBorrowReturnNoticeItem } from '../../server/modules/inventory-management/inventory-borrow.store';
import { BORROW_RETURN_FIELDS as F, BORROW_RETURN_STAGE_LABELS } from '../../shared/inventory-borrow-return';
import * as activation from '../../server/common/hotfix-runtime-activation';

describe('跨楼借调通知', () => {
  const date = '2026-11-26';
  const receipt: InventoryBorrowReceipt = {
    recordId: 'recBorrow', clientMutationId: 'borrow-1', building: 'E楼', destinationBuilding: 'D楼',
    sku: 'A2078', itemName: '消防应急疏散指示灯', quantity: 8, unit: '个', requiresReturn: true,
    expectedReturnAt: date + 'T17:59:00+08:00', completedAt: '2026-11-25T17:59:00+08:00', createdDestinationInventory: true,
  };
  const row = (extra: Record<string, unknown> = {}) => ({ record_id: 'recBorrow', fields: {
    借出楼栋: 'E楼', 借调数量: 8, 物品状态: '未归还', 预期归还时间: Date.parse(receipt.expectedReturnAt!), ...extra,
  } });
  let directory: string;
  const env = process.env;
  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'inventory-borrow-notice-'));
    process.env = { ...env, FEISHU_WAREHOUSE_APP_TOKEN: 'appFixture', FEISHU_WAREHOUSE_BORROW_TABLE_ID: 'tblFixture', PUBLIC_BASE_URL: 'https://inventory.example.test' };
  });
  afterEach(() => { process.env = env; rmSync(directory, { recursive: true, force: true }); });
  function setup() {
    let now = Date.parse(date + 'T09:00:00+08:00');
    const options = { now: () => now, enabled: () => true, directory, appId: () => 'cli_warehouse' };
    const borrow = { listCompleted: jest.fn().mockResolvedValue([receipt]), listAwaitingSource:jest.fn().mockResolvedValue([]),
      getByBorrowRecord:jest.fn(), getCancellation:jest.fn(),
      onReturnChanged: jest.fn((_listener:(item:InventoryBorrowReturnNoticeItem)=>void)=>jest.fn()),
      onCompleted: jest.fn((_listener: (receipt: InventoryBorrowReceipt) => void) => jest.fn()) };
    const roles = { resolveApprovers: jest.fn().mockResolvedValue([{ openId:'ou_D1' }, { openId:'ou_D1' }, { openId:'ou_D2' }]) };
    const send = jest.fn(async (id: string, _card: object, _uuid: string, _tag: string) => 'om_' + id);
    const source = { searchRecords: jest.fn().mockResolvedValue([row()]), getRecord:jest.fn() };
    const service = () => new InventoryBorrowNoticeService(borrow as never, { recoverPending:jest.fn().mockResolvedValue(undefined) } as never,
      roles as never, { sendInteractiveCard:send } as never, source as never, {} as never, options);
    return { setTime: (value: string) => { now=Date.parse(value); }, service, roles, source, borrow, send };
  }
  const reportedAt = '2026-11-26T07:30:00+08:00';
  const pending: InventoryBorrowReturnNoticeItem = {...receipt, createdDestinationInventory:false, stage:'awaiting-receipt',
    revision:'return-round-1', returnedAt:reportedAt, confirmedAt:null };
  const version = (stage:string, revision:string) => JSON.stringify({v:1,stage,revision});
  const pendingRecord = (revision=pending.revision) => row({去向楼栋:'D楼', 借调创建标识:'借调:fixture',
    [F.stageLabel]:BORROW_RETURN_STAGE_LABELS['awaiting-receipt'], [F.returnedAt]:Date.parse(reportedAt),
    [F.evidence]:version(pending.stage,revision)});

  it('撤销受理后屏蔽已排队的建账、到期及归还待确认提醒', async () => {
    const f = setup();
    f.borrow.getCancellation.mockResolvedValue({ recordId: receipt.recordId });
    f.borrow.listAwaitingSource.mockResolvedValue([pending]);
    f.source.searchRecords.mockResolvedValue([row({ 去向楼栋: 'D楼' })]);
    await f.service().runPending();
    expect(f.borrow.getCancellation).toHaveBeenCalledTimes(3);
    expect(f.source.getRecord).not.toHaveBeenCalled();
    expect(f.send).not.toHaveBeenCalled();
  });

  it('飞书首次回读旧轮次时保留本地待办，下一分钟读到正确轮次即发，不等待重扫历史',async()=>{
    const f=setup(), service=f.service();
    f.borrow.listCompleted.mockResolvedValue([pending]);
    f.borrow.listAwaitingSource.mockResolvedValue([pending]);
    f.borrow.getByBorrowRecord.mockResolvedValue({returnHistory:[{next:pending}]});
    f.source.getRecord.mockResolvedValueOnce(pendingRecord('prior-round')).mockResolvedValue(pendingRecord());
    f.roles.resolveApprovers.mockResolvedValue([{openId:'ou_E'}]);
    f.setTime(date+'T07:31:00+08:00'); await service.runPending();
    expect(f.send).not.toHaveBeenCalled();
    f.setTime(date+'T07:32:00+08:00'); await service.runPending();
    f.setTime(date+'T07:33:00+08:00'); await service.runPending();
    expect(f.borrow.listAwaitingSource).toHaveBeenCalledTimes(1);
    expect(f.source.getRecord).toHaveBeenCalledTimes(2);
    expect(f.send.mock.calls.map(c=>[c[0],c[3]])).toEqual([['ou_E','borrow:confirm:recBorrow:'+pending.revision]]);
  });

  it('去向已登记归还后只通知来源楼库管核对原记录，重启不会重发，也不再催去向楼', async () => {
    const f=setup(), record=pendingRecord();
    f.borrow.listCompleted.mockResolvedValue([pending]);
    f.borrow.listAwaitingSource.mockResolvedValue([pending]);
    f.source.getRecord.mockResolvedValue(record);
    f.source.searchRecords.mockResolvedValue([record]);
    f.roles.resolveApprovers.mockResolvedValue([{openId:'ou_E1'}]);
    f.setTime(date+'T07:31:00+08:00');
    await f.service().runPending();
    f.setTime(date+'T09:00:00+08:00');
    await f.service().runPending();
    expect(f.send).toHaveBeenCalledTimes(1);
    const [to,card,,event]=f.send.mock.calls[0];
    expect([to,event]).toEqual(['ou_E1','borrow:confirm:recBorrow:return-round-1']);
    expect(f.roles.resolveApprovers.mock.calls).toEqual([['E楼',true]]);
    const serialized=JSON.stringify(card);
    expect(serialized).toContain('借调归还待收回确认');
    expect(serialized).toContain('07:30');
    expect(serialized).toContain('view=borrow&borrowRecordId=recBorrow');
    expect(f.source.getRecord).toHaveBeenCalledTimes(1);
  });

  it.each(['awaiting-return','completed','awaiting-receipt'])('本地凭证已进入 %s 的下一轮时丢弃旧确认提醒',async(stage)=>{
    const f=setup(), service=f.service();
    f.borrow.listCompleted.mockResolvedValue([pending]);
    f.borrow.listAwaitingSource.mockResolvedValue([pending]);
    f.borrow.getByBorrowRecord.mockResolvedValue({returnHistory:[{next:pending},{next:{stage,revision:'new-round'}}]});
    f.source.getRecord.mockResolvedValue(pendingRecord('other-round'));
    f.setTime(date+'T07:31:00+08:00'); await service.runPending();
    f.setTime(date+'T07:32:00+08:00'); await service.runPending();
    expect(f.source.getRecord).toHaveBeenCalledTimes(1);
    expect(f.send).not.toHaveBeenCalled();
  });

  it('过期轮次停止催收，延期按新日期和新轮次只提醒去向库管一次，旧到期日失效',async()=>{
    const f=setup(), revision='rejected-and-extended', tomorrow='2026-11-27';
    const newDue=tomorrow+'T17:59:00+08:00';
    const extended=row({去向楼栋:'D楼', 借调创建标识:'借调:fixture', 预期归还时间:Date.parse(newDue),
      [F.stageLabel]:BORROW_RETURN_STAGE_LABELS['awaiting-return'], [F.evidence]:version('awaiting-return',revision)});
    const renewed={...pending,returnStage:'awaiting-return' as const,returnRevision:revision,currentExpectedReturnAt:newDue};
    f.borrow.listCompleted.mockResolvedValue([renewed]);
    f.borrow.listAwaitingSource.mockResolvedValue([pending]);
    f.source.searchRecords.mockResolvedValue([extended]);
    f.source.getRecord.mockResolvedValue(extended);
    await f.service().runPending();
    expect(f.send).not.toHaveBeenCalled();
    f.setTime(tomorrow+'T09:00:00+08:00');
    await f.service().runPending();
    await f.service().runPending();
    expect(f.send.mock.calls.map(([to,,,event])=>[to,event])).toEqual([
      ['ou_D1','borrow:due:recBorrow:2026-11-27:'+revision],['ou_D2','borrow:due:recBorrow:2026-11-27:'+revision]]);
    expect(dueBorrow(row({[F.evidence]:version('completed','closed')}),pending,tomorrow)).toBeNull();
    expect(dueBorrow(row({[F.evidence]:'not valid'}),pending,tomorrow)).toBe('unverified');
    expect(dueBorrow(row(),renewed,date)).toBe('unverified');
    expect(dueBorrow(extended,{...renewed, returnStage:'unverified'},tomorrow)).toBe('unverified');
    expect(dueBorrow(extended,{...renewed, returnStage:'awaiting-receipt'},tomorrow)).toBeNull();
  });

  it('新归还即时唤醒；路由期间已延期时取消旧轮次，下一次登记仍可通知借出方',async()=>{
    const init = jest.spyOn(activation,'runHotfixInitialization').mockImplementation(async(_o,start)=>{await start();});
    const stop = jest.spyOn(activation,'cancelHotfixInitialization').mockResolvedValue(undefined);
    const f=setup(),service=f.service();
    try {
      process.env.NODE_ENV='production';
      f.setTime(date+'T08:00:00+08:00');
      f.borrow.listCompleted.mockResolvedValue([{...receipt,createdDestinationInventory:false}]);
      await service.onModuleInit(); await service.runPending();
      const [changed]=f.borrow.onReturnChanged.mock.calls[0];
      let markLookup!:()=>void,release!:()=>void;
      const lookupStarted=new Promise<void>(r=>{markLookup=r;});
      f.roles.resolveApprovers.mockImplementationOnce(()=>new Promise(resolve=>{markLookup();release=()=>resolve([{openId:'ou_E'}]);}));
      f.source.getRecord.mockResolvedValue(pendingRecord());
      changed(pending);
      await lookupStarted;
      changed({...pending,stage:'awaiting-return',revision:'extended',returnedAt:null});
      release();
      await service.runPending();
      expect(f.send).not.toHaveBeenCalled();
      const next={...pending,revision:'another-report'};
      f.source.getRecord.mockResolvedValue(pendingRecord(next.revision));
      f.roles.resolveApprovers.mockResolvedValue([{openId:'ou_E'}]);
      changed(next);
      await new Promise<void>(r=>setImmediate(r));await service.runPending();
      expect(f.send.mock.calls.map(c=>[c[0],c[3]])).toEqual([['ou_E','borrow:confirm:recBorrow:another-report']]);
    } finally {await service.onModuleDestroy();init.mockRestore();stop.mockRestore();}
  });
  it('首次建目的台账和到期日各发一张，重启复跑不重发，按目标楼库房责任人员去重', async () => {
    const f = setup();
    await f.service().runPending();
    expect(f.roles.resolveApprovers).toHaveBeenCalledTimes(1);
    expect(f.roles.resolveApprovers).toHaveBeenCalledWith('D楼',true);
    expect(f.send.mock.calls.map(([to,,,event])=>[to,event])).toEqual([
      ['ou_D1','borrow:created:recBorrow'], ['ou_D2','borrow:created:recBorrow'],
      ['ou_D1','borrow:due:recBorrow:2026-11-26'], ['ou_D2','borrow:due:recBorrow:2026-11-26'],
    ]);
    expect(JSON.stringify(f.send.mock.calls[2][1])).toContain('消防应急疏散指示灯');
    expect(f.source.searchRecords.mock.calls[0][0].filter.conditions).toEqual([{field_name:'预期归还时间',operator:'is',value:['ExactDate',String(Date.parse(date+'T00:00:00+08:00'))]}]);
    await f.service().runPending();
    expect(f.send).toHaveBeenCalledTimes(4);
  });
  it('目的楼已有物品或无需还不误发，上午九点后才查询当前北京时间日期', async () => {
    const f=setup(), svc=f.service();
    f.borrow.listCompleted.mockResolvedValue([{...receipt,requiresReturn:false,expectedReturnAt:null,createdDestinationInventory:false}]);
    f.setTime(date+'T08:59:00+08:00'); await svc.runPending();
    expect(f.source.searchRecords).not.toHaveBeenCalled();
    f.setTime(date+'T09:00:00+08:00'); await svc.runPending();
    expect(f.source.searchRecords).toHaveBeenCalledTimes(1);
    expect(f.send).not.toHaveBeenCalled();
    f.borrow.listCompleted.mockResolvedValue([{...receipt,requiresReturn:false,expectedReturnAt:null,createdDestinationInventory:true}]);
    await f.service().runPending();
    expect(f.send.mock.calls.map(c=>c[3])).toEqual(['borrow:created:recBorrow','borrow:created:recBorrow']);
  });
  it('旧记录有明确去向和到期日可提醒；不猜借调原因中的楼栋，也不提醒已归还和未确认入账', () => {
    expect(dueBorrow(row({去向楼栋:'D楼', 名称:'指示灯'}),undefined,date)).toMatchObject({destinationBuilding:'D楼',quantity:8});
    expect(dueBorrow(row({借调原因:'D楼用'}),undefined,date)).toBe('unverified');
    expect(dueBorrow(row({去向楼栋:'A楼'}),receipt,date)).toBe('unverified');
    expect(dueBorrow(row({借调创建标识:'pending',去向楼栋:'D楼'}),undefined,date)).toBe('unverified');
    for (const extra of [{物品状态:'已归还'}, {是否需要归还:'否'}, {实际归还时间:Date.now()}]) {
      expect(dueBorrow(row(extra),receipt,date)).toBeNull();
    }
    expect(dueBorrow(row({预期归还时间:Date.parse('2026-11-26T16:01:00Z')}),receipt,date)).toBeNull();
    expect(dueBorrow(row({预期归还时间:null}),receipt,date)).toBe('unverified');
  });
  it('23:59刚入账的当天应还借调唤醒已扫描过的服务；已还记录不会发卡', async () => {
    const init = jest.spyOn(activation, 'runHotfixInitialization').mockImplementation(async (_owner, start) => { await start(); });
    const stop = jest.spyOn(activation, 'cancelHotfixInitialization').mockResolvedValue(undefined);
    const f=setup(), service=f.service();
    try {
      process.env.NODE_ENV='production';
      f.setTime(date+'T23:57:00+08:00');
      f.borrow.listCompleted.mockResolvedValue([]);
      f.source.searchRecords.mockResolvedValue([]);
      await service.onModuleInit(); await service.runPending();
      expect(f.source.searchRecords).toHaveBeenCalledTimes(1);
      f.setTime(date+'T23:59:00+08:00');
      const late = {...receipt, createdDestinationInventory:false, expectedReturnAt:date+'T23:59:30+08:00'};
      f.borrow.listCompleted.mockResolvedValue([late]);
      f.source.searchRecords.mockResolvedValue([row({预期归还时间:Date.parse(late.expectedReturnAt)}),
        {...row({物品状态:'已归还',去向楼栋:'E楼'}),record_id:'recAlreadyReturned'}]);
      const [notify] = f.borrow.onCompleted.mock.calls[0];
      notify(late);
      await new Promise<void>(resolve => setImmediate(resolve)); await service.runPending();
      expect(f.source.searchRecords).toHaveBeenCalledTimes(2);
      expect(f.send.mock.calls.map(c=>c[3])).toEqual(['borrow:due:recBorrow:2026-11-26','borrow:due:recBorrow:2026-11-26']);
    } finally { await service.onModuleDestroy(); init.mockRestore(); stop.mockRestore(); }
  });
  it('回执不明只在飞书去重窗口重试原 UUID，已成功人员不会重发，过窗停自动推送', async () => {
    const f=setup();
    f.source.searchRecords.mockResolvedValue([]);
    f.send.mockImplementation(async id=>{if(id==='ou_D2') throw Error('uncertain'); return 'om_d1';});
    await f.service().runPending();
    await f.service().runPending();
    expect(f.send).toHaveBeenCalledTimes(2);
    f.setTime(date+'T09:06:00+08:00'); await f.service().runPending();
    expect(f.send).toHaveBeenCalledTimes(3);
    expect(f.send.mock.calls[2][2]).toBe(f.send.mock.calls[1][2]);
    f.setTime(date+'T11:00:00+08:00'); await f.service().runPending();
    expect(f.send).toHaveBeenCalledTimes(3);
  });
  it('同日新单在上一轮读取历史期间完成，立即补查新的当天单据', async () => {
    const init = jest.spyOn(activation, 'runHotfixInitialization').mockImplementation(async (_owner, start) => { await start(); });
    const stop = jest.spyOn(activation, 'cancelHotfixInitialization').mockResolvedValue(undefined);
    const f = setup(), service = f.service();
    try {
      process.env.NODE_ENV='production';
      f.setTime(date+'T23:59:00+08:00');
      const late = {...receipt, createdDestinationInventory:false, expectedReturnAt:date+'T23:59:30+08:00'};
      let finishRead!: () => void;
      f.borrow.listCompleted.mockImplementationOnce(() => new Promise(resolve => { finishRead = () => resolve([]); }))
        .mockResolvedValue([late]);
      f.source.searchRecords.mockResolvedValueOnce([]).mockResolvedValue([row({预期归还时间:Date.parse(late.expectedReturnAt)})]);
      await service.onModuleInit();
      const [notify] = f.borrow.onCompleted.mock.calls[0];
      notify(late);
      finishRead();
      await new Promise<void>(resolve => setImmediate(resolve)); await service.runPending();
      expect(f.source.searchRecords).toHaveBeenCalledTimes(2);
      expect(f.send.mock.calls.map(call=>call[3])).toEqual(Array(2).fill('borrow:due:recBorrow:'+date));
    } finally { await service.onModuleDestroy(); init.mockRestore(); stop.mockRestore(); }
  });
  it('使用库存持久目录，兼容旧的整卡回执、逐人回执和投递中的原 UUID', () => {
    const oldRoot = join(directory, 'previous'), newRoot = join(directory, 'persistent');
    process.env.INVENTORY_MOVEMENT_DELETION_TASK_LEDGER_PATH = join(newRoot, 'inventory-deletion.json');
    delete process.env.INVENTORY_BORROW_LEDGER_PATH;
    const service = new InventoryBorrowNoticeService({} as never, {} as never, {} as never, {} as never, {} as never, {} as never);
    expect(service['options'].directory).toBe(join(newRoot,'inventory-borrow-notices'));
    const old = new InventoryBorrowNoticeStore(oldRoot);
    const first = Date.parse(date+'T09:00:00+08:00');
    old.finish('settled', false);
    old.sent('partial', 'ou_D1', 'om_one');
    const send = old.claim('partial', 'ou_D2', 'cli_test', {}, first);
    const upgraded = new InventoryBorrowNoticeStore(newRoot, oldRoot);
    expect(upgraded.closed('settled')).toBe(true);
    expect(upgraded.claim('partial', 'ou_D1', 'cli_test', {}, first)).toEqual({status:'sent'});
    expect(upgraded.claim('partial', 'ou_D2', 'cli_test', {}, first)).toEqual({status:'wait'});
    const restarted = new InventoryBorrowNoticeStore(newRoot);
    expect(restarted.closed('settled')).toBe(true);
    expect(restarted.claim('partial', 'ou_D1', 'cli_test', {}, first)).toEqual({status:'sent'});
    expect(restarted.claim('partial', 'ou_D2', 'cli_test', {}, first + 6 * 60_000)).toEqual(send);
  });
  it('临近午夜读取失败会在下一分钟重新核对仍未归还的记录', async () => {
    const f = setup(), service = f.service();
    f.borrow.listCompleted.mockResolvedValue([{...receipt,createdDestinationInventory:false}]);
    f.setTime(date+'T23:55:00+08:00');
    f.source.searchRecords.mockRejectedValueOnce(Error('offline'));
    await expect(service.runPending()).rejects.toThrow('offline');
    f.setTime(date+'T23:56:00+08:00');
    await service.runPending();
    expect(f.source.searchRecords).toHaveBeenCalledTimes(2);
    expect(f.send.mock.calls.map(call=>call[3])).toEqual(Array(2).fill('borrow:due:recBorrow:'+date));
  });
  it('空闲轮询不会每分钟反复读取全部历史借调回执', async () => {
    const f = setup(), service = f.service();
    f.source.searchRecords.mockResolvedValue([]);
    f.setTime(date+'T05:00:00+08:00');
    await service.runPending();
    f.setTime(date+'T05:01:00+08:00');
    await service.runPending();
    expect(f.borrow.listCompleted).toHaveBeenCalledTimes(1);
    expect(f.roles.resolveApprovers).toHaveBeenCalledTimes(1);
    expect(f.send).toHaveBeenCalledTimes(2);
    f.setTime(date+'T09:00:00+08:00');
    await service.runPending();
    expect(f.source.searchRecords).toHaveBeenCalledTimes(1);
    expect(f.send).toHaveBeenCalledTimes(2);
  });
  it('重试按现任库房责任人补发，已送达不重发，离任人员不再补发', async () => {
    const f = setup(), service = f.service();
    f.borrow.listCompleted.mockResolvedValue([{...receipt,createdDestinationInventory:false}]);
    f.send.mockImplementationOnce(async ()=>'om_done').mockRejectedValueOnce(Error('lost receipt'));
    await service.runPending();
    f.roles.resolveApprovers.mockResolvedValue([{openId:'ou_D1'},{openId:'ou_new'}]);
    f.setTime(date+'T09:01:00+08:00');
    await service.runPending();
    expect(f.send.mock.calls.map(call=>call[0])).toEqual(['ou_D1','ou_D2','ou_new']);
  });
});
