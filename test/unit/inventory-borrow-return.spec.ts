import { ConflictException, ForbiddenException } from '@nestjs/common';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { feishuIdentityFingerprint } from '../../server/common/access/feishu-access-approved-grants';
import {
  InventoryBorrowStore,
  type BorrowPlan,
} from '../../server/modules/inventory-management/inventory-borrow.store';
import { InventoryBorrowReturnService } from '../../server/modules/inventory-management/inventory-borrow-return.service';
import { InventoryMovementOperationCoordinator } from '../../server/modules/inventory-management/inventory-movement-operation-coordinator';
import { INVENTORY_MOVEMENT_CORRECTION_FIELD, movementCorrectionWrite } from '../../server/modules/inventory-management/inventory-movement-correction';
import { BORROW_FIELDS as B } from '../../shared/inventory-borrow-schema';
import {
  BORROW_RETURN_FIELDS as F,
  BORROW_RETURN_STAGE_LABELS,
  type InventoryBorrowReturnRequest,
} from '../../shared/inventory-borrow-return';
import type { AccessPrincipal } from '../../shared/access-control.interface';

const appId = 'cli_test',
  recordId = 'recBorrow',
  source = 'E楼',
  destination = 'D楼';
const identities = ['source', 'destination', 'other'].map((side, index) => {
  const openId = 'ou_' + side;
  return {
    openId,
    accountId: 'feishu-' + feishuIdentityFingerprint(appId, openId),
    name: index === 0 ? '借出库管' : '借入库管',
  };
});
const principals: AccessPrincipal[] = identities.map((person, index) => ({
  role: 'inventory_admin',
  purchaseBuilding: index === 0 ? source : destination,
  accountId: person.accountId,
  displayName: person.name,
  authorizationVersion: 1,
}));
const [from, to, other] = principals;
const today = Date.now(),
  past = new Date(today - 7200000).toISOString(),
  returned = new Date(today - 3600000).toISOString();
const due = new Date(today + 86400000).toISOString(),
  later = new Date(today + 2 * 86400000).toISOString();
const report: InventoryBorrowReturnRequest = {
  action: 'report-return',
  revision: 'initial',
  clientMutationId: 'report-0001',
  returnedAt: returned,
};

describe('跨楼借调同一行双向归还', () => {
  let dir: string,
    path: string,
    store: InventoryBorrowStore,
    service: InventoryBorrowReturnService,
    plan: BorrowPlan;
  let fields: Record<string, unknown>,
    allowUpdate = true,
    stock = 8,
    failReadBack = false,
    afterFails = false;
  const gateway = {
    getFieldSchemas: jest.fn(async () => [
      { fieldName: F.evidence, type: 1, fieldId: 'fldEvidence' },
      { fieldName: F.stageLabel, type: 1, fieldId: 'fldLabel' },
      { fieldName: F.returnedAt, type: 5, fieldId: 'fldReported' },
      { fieldName: F.confirmedAt, type: 5, fieldId: 'fldClosed' },
      { fieldName: '物品状态', type: 3, optionNames: ['未归还', '已归还'] },
    ]),
    getRecord: jest.fn(async () => {
      if (failReadBack) throw new Error('offline');
      return { record_id: recordId, fields: JSON.parse(JSON.stringify(fields)) };
    }),
    updateRecord: jest.fn(async (_app: string, _table: string, id: string, next: Record<string, unknown>) => {
      if (!allowUpdate) throw { response: { status: 403 } };
      if (id !== recordId) throw new Error('wrong row');
      Object.assign(fields, JSON.parse(JSON.stringify(next)));
    }),
    invalidateRecordsCache: jest.fn(),
  };
  const borrows = {
    borrowSource: jest.fn(async () => ({
      appToken: 'test',
      borrow: 'tblBorrow',
      inventory: 'tblStock',
      catalog: 'tblCatalog',
    })),
    returnSource: jest.fn(async () => ({ appToken: 'test', borrow: 'tblBorrow', inventory: 'tblStock' })),
    verifyReturnStock: jest.fn(async (_plan: BorrowPlan, phase: string) => {
      if (phase === 'before' && stock < 8) throw new ConflictException('库存不足');
      if (phase === 'after' && afterFails) throw new Error('recalculating');
    }),
  };
  const roles = {
    resolveApprovers: jest.fn(async (b: string) => [b === source ? identities[0] : identities[1]]),
  };
  const accounts = () => identities.map((p) => ({ id: p.accountId, enabled: true, kind: 'feishu', appId }));
  const access = {
    currentPrincipal: jest.fn((id: string, version: number) =>
      version === 1 ? principals.find((p) => p.accountId === id) : undefined,
    ),
    snapshot: jest.fn(() => ({ appId, accounts: accounts() })),
  };
  const people = { read: jest.fn() };
  const start = () => {
    store = new InventoryBorrowStore(path);
    service = new InventoryBorrowReturnService(
      store,
      borrows as never,
      gateway as never,
      new InventoryMovementOperationCoordinator(),
      roles as never,
      access as never,
      { invalidateCache: jest.fn() } as never,
      people as never,
    );
  };
  beforeEach(async () => {
    jest.clearAllMocks();
    dir = mkdtempSync(join(tmpdir(), 'borrow-return-'));
    path = join(dir, 'borrow.json');
    start();
    allowUpdate = true;
    stock = 8;
    failReadBack = false;
    afterFails = false;
    const req = {
      type: 'borrow' as const,
      building: source,
      destinationBuilding: destination,
      catalogRecordId: 'recItem',
      sku: 'A2078',
      applicantOpenId: 'ou_applicant',
      operatorOpenId: 'ou_agent',
      quantity: 8,
      occurredAt: past,
      reason: '测试',
      expectedReturnAt: due,
      clientMutationId: 'original-0001',
      requiresReturn: true,
    };
    plan = {
      key: 'test',
      fingerprint: 'fingerprint',
      owner: 'owner',
      source: 'bound',
      authorization: from,
      request: req,
      itemName: '指示灯',
      unit: '个',
      specialty: '电气',
      catalogFields: {},
      sourceInventoryId: 'recOrigin',
      createdDestinationInventory: true,
      records: { borrow: recordId, inventory: 'recDestination' },
      completed: {
        clientMutationId: req.clientMutationId,
        recordId,
        building: source,
        destinationBuilding: destination,
        sku: req.sku,
        itemName: '指示灯',
        unit: '个',
        quantity: 8,
        requiresReturn: true,
        expectedReturnAt: due,
        completedAt: past,
        createdDestinationInventory: true,
      },
    };
    await store.accept(plan);
    fields = {
      [B.mutation]: '借调:test',
      [B.fingerprint]: 'fingerprint',
      [B.destination]: destination,
      [B.sourceId]: 'recOrigin',
      [B.destinationId]: 'recDestination',
      [B.requiresReturn]: '是',
      物品类别号: { link_record_ids: ['recItem'] },
      借调时间: Date.parse(past),
      借出楼栋: source,
      借调数量: 8,
      物品状态: '未归还',
      预期归还时间: Date.parse(due),
    };
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  const atSource = async () => service.apply(recordId, report, to);
  const confirm = (revision: string): InventoryBorrowReturnRequest => ({
    action: 'confirm-receipt',
    clientMutationId: 'receipt-0001',
    revision,
  });
  it('uses the corrected count and time while keeping the existing return workflow', async () => {
    const updatedAt = new Date(Date.parse(past) - 60000).toISOString();
    const changes = new Map<string, number | string>([['借调数量', 6], ['借调时间', updatedAt]]);
    fields[INVENTORY_MOVEMENT_CORRECTION_FIELD] = movementCorrectionWrite({ record_id: recordId, fields }, 'borrow', changes);
    fields.借调数量 = 6;
    fields.借调时间 = Date.parse(updatedAt);
    const initial = await service.getDetail(recordId, to);
    expect(initial.quantity).toBe(6);
    expect(initial.revision).not.toBe('initial');
    await expect(atSource()).rejects.toThrow('借调状态已变化');
    const reported = await service.apply(recordId, { ...report, revision: initial.revision }, to);
    expect(reported).toMatchObject({ quantity: 6, stage: 'awaiting-receipt' });
    expect(await store.listAwaitingSource()).toMatchObject([{ quantity: 6, recordId }]);
    await expect(service.apply(recordId, confirm(reported.revision), from))
      .resolves.toMatchObject({ quantity: 6, stage: 'completed' });
    expect(fields).toMatchObject({ [B.sourceId]: null, [B.destinationId]: null, 借调数量: 6 });
  });
  it('双方分两步；去向方登记不会还库存，来源方确认只改原记录一次；两边重复点击不重记', async () => {
    const events: string[] = [];
    store.onReturnChanged((row) => events.push(row.stage));
    expect((await service.getDetail(recordId, to)).actions).toEqual(['report-return', 'extend']);
    expect((await service.getDetail(recordId, from)).actions).toEqual([]);
    const [one, two] = await Promise.all([atSource(), atSource()]);
    expect(one.revision).toBe(two.revision);
    expect(fields).toMatchObject({
      物品状态: '未归还',
      [F.stageLabel]: BORROW_RETURN_STAGE_LABELS['awaiting-receipt'],
      [B.sourceId]: 'recOrigin',
      [B.destinationId]: 'recDestination',
      [F.returnedAt]: Date.parse(returned),
    });
    expect((await store.listAwaitingSource()).map((row) => row.revision)).toEqual([one.revision]);
    const next = confirm(one.revision);
    expect((await service.getDetail(recordId, from)).actions).toEqual(['confirm-receipt', 'extend']);
    await expect(service.apply(recordId, next, to)).rejects.toBeInstanceOf(ForbiddenException);
    const [closed] = await Promise.all([
      service.apply(recordId, next, from),
      service.apply(recordId, next, from),
    ]);
    expect(closed).toMatchObject({
      stage: 'completed',
      reportedBy: identities[1].name,
      confirmedBy: identities[0].name,
      returnedAt: returned,
      actions: [],
    });
    expect(fields).toMatchObject({
      物品状态: '已归还',
      [F.stageLabel]: BORROW_RETURN_STAGE_LABELS.completed,
      [B.sourceId]: null,
      [B.destinationId]: null,
    });
    expect(JSON.parse(fields[F.evidence] as string)).toMatchObject({
      sourceInventoryId: 'recOrigin',
      destinationInventoryId: 'recDestination',
    });
    expect(await store.listAwaitingSource()).toEqual([]);
    expect(gateway.updateRecord).toHaveBeenCalledTimes(2);
    expect(events).toEqual(['awaiting-receipt', 'completed']);
    expect((await service.apply(recordId, report, to)).stage).toBe('completed');
  });
  it('任一当前办理方可改期，来源方否认后必须重新由去向方报告，旧表单不能结单', async () => {
    const first = await service.apply(
      recordId,
      { action: 'extend', clientMutationId: 'extend-01', revision: 'initial', expectedReturnAt: later },
      to,
    );
    expect(first).toMatchObject({ stage: 'awaiting-return', expectedReturnAt: later });
    await expect(atSource()).rejects.toMatchObject({ response: { code: 'BORROW_RETURN_NOT_WRITTEN' } });
    const reported = await service.apply(recordId, { ...report, revision: first.revision }, to);
    const changed = await service.apply(
      recordId,
      { action: 'extend', clientMutationId: 'extend-02', revision: reported.revision, expectedReturnAt: due },
      from,
    );
    expect(changed).toMatchObject({
      stage: 'awaiting-return',
      expectedReturnAt: due,
      returnedAt: null,
      confirmedAt: null,
    });
    expect(fields).toMatchObject({
      [F.returnedAt]: null,
      [F.confirmedAt]: null,
      物品状态: '未归还',
      [B.sourceId]: 'recOrigin',
    });
    expect(await store.listAwaitingSource()).toEqual([]);
    await expect(service.apply(recordId, confirm(reported.revision), from)).rejects.toThrow();
    expect(gateway.updateRecord).toHaveBeenCalledTimes(3);
  });
  it('库存不足不能结单；回执丢失后的读回已足以确认，双侧公式尚未更新时保留去向库存保护', async () => {
    const r = await atSource(),
      next = confirm(r.revision);
    stock = 2;
    await expect(service.apply(recordId, next, from)).rejects.toMatchObject({
      response: { code: 'BORROW_RETURN_NOT_WRITTEN' },
    });
    expect(fields[B.destinationId]).toBe('recDestination');
    stock = 8;
    gateway.updateRecord.mockImplementationOnce(async (_a, _t, _id, update) => {
      Object.assign(fields, update);
      failReadBack = true;
      throw new Error('lost ACK');
    });
    await expect(service.apply(recordId, next, from)).rejects.toMatchObject({
      response: { code: 'BORROW_RETURN_UNVERIFIED' },
    });
    start();
    failReadBack = false;
    afterFails = true;
    expect(await store.hasUnverifiedDebit(destination, 'A2078')).toBe(true);
    await service.recoverPending();
    expect((await service.getDetail(recordId, from)).stage).toBe('unverified');
    afterFails = false;
    await service.recoverPending();
    expect(await store.hasUnverifiedDebit(destination, 'A2078')).toBe(false);
    expect((await service.apply(recordId, next, from)).stage).toBe('completed');
    expect(gateway.updateRecord).toHaveBeenCalledTimes(2);
  });
  it('HTTP 确定拒绝且回读原状时可重办；原请求派发后遇超时或冲突只能对账', async () => {
    allowUpdate = false;
    await expect(atSource()).rejects.toMatchObject({ response: { code: 'BORROW_RETURN_NOT_WRITTEN' } });
    allowUpdate = true;
    gateway.updateRecord.mockRejectedValueOnce({ response: { status: 409 } });
    await expect(atSource()).rejects.toMatchObject({ response: { code: 'BORROW_RETURN_UNVERIFIED' } });
    await expect(atSource()).rejects.toMatchObject({ response: { code: 'BORROW_RETURN_UNVERIFIED' } });
    await service.recoverPending();
    expect(gateway.updateRecord).toHaveBeenCalledTimes(2);
  });
  it('姓名相同、代操作及非本楼库管不能办理；重复编号不能更换原内容', async () => {
    await expect(service.apply(recordId, report, other)).rejects.toBeInstanceOf(ForbiddenException);
    await expect(
      service.apply(recordId, report, {
        ...to,
        impersonation: {
          actorAccountId: 'else',
          actorName: '主管',
          targetName: '张三',
          expiresAt: Date.now() + 60000,
        },
      }),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(gateway.updateRecord).not.toHaveBeenCalled();
    await atSource();
    await expect(service.apply(recordId, { ...report, returnedAt: past }, to)).rejects.toMatchObject({
      response: { code: 'BORROW_RETURN_UNVERIFIED' },
    });
    expect(gateway.updateRecord).toHaveBeenCalledTimes(1);
  });
  it('忽略终态或无需归还的移交，历史无入账凭证不能修改', async () => {
    await store.save(plan.key, (p) => {
      p.completed!.requiresReturn = false;
      p.completed!.expectedReturnAt = null;
      p.request.requiresReturn = false;
      delete p.request.expectedReturnAt;
    });
    Object.assign(fields, { [B.requiresReturn]: '否', 预期归还时间: null, 物品状态: null });
    expect(await service.getDetail(recordId, to)).toMatchObject({ stage: 'not-required', actions: [] });
    await expect(atSource()).rejects.toThrow();
    await expect(service.apply('recLegacy', report, to)).rejects.toThrow('原借调入账凭证');
    expect(gateway.updateRecord).not.toHaveBeenCalled();
  });
  it('原关联物品错绑或办理时间非法时不能入账', async () => {
    fields.物品类别号 = { link_record_ids: ['recWrong'] };
    await expect(atSource()).rejects.toMatchObject({ response: { code: 'BORROW_RETURN_NOT_WRITTEN' } });
    fields.物品类别号 = ['recItem'];
    for (const returnedAt of [new Date(today - 86400000).toISOString(), due]) {
      await expect(service.apply(recordId, { ...report, returnedAt }, to)).rejects.toThrow('实际归还时间');
    }
    expect(gateway.updateRecord).not.toHaveBeenCalled();
  });
  it('无入账凭证的历史单从原借调行读取，只读不访问旧类别表', async () => {
    const raw = {
      record_id: 'recLegacy',
      fields: {
        借出楼栋: 'E楼',
        借入楼栋: 'D楼',
        借调数量: 3,
        物品类别号: { link_record_ids: ['recOriginalItem'] },
        '物品类别号（单选）': 'A2078', 名称: '原物品', 专业: '电气', 计数单位: '个',
        物品状态: '已归还',
        实际归还时间: Date.parse(returned),
      },
    };
    for (const person of [from, to]) {
      gateway.getRecord.mockResolvedValueOnce(raw);
      await expect(service.getDetail('recLegacy', person)).resolves.toMatchObject({
        legacyReadOnly: true,
        stage: 'completed',
        actions: [],
        itemName: '原物品',
        sku: 'A2078',
        sourceBuilding: 'E楼',
        destinationBuilding: 'D楼',
        quantity: 3,
        returnedAt: returned,
        confirmedAt: null,
      });
    }
    expect(gateway.getRecord.mock.calls).toEqual([
      ['test', 'tblBorrow', 'recLegacy', '借调填写'],
      ['test', 'tblBorrow', 'recLegacy', '借调填写'],
    ]);
    await expect(service.apply('recLegacy', report, to)).rejects.toThrow('原借调入账凭证');
    expect(gateway.updateRecord).not.toHaveBeenCalled();
  });
  it('历史单不从原因推断去向，按来源库房授权且不引用其他楼栋的物品信息', async () => {
    const raw = {
      record_id: 'recLegacy',
      fields: { 借出楼栋: 'E楼', 借调原因: 'D楼使用', 借调数量: 3, [B.sourceId]: 'recInventory' },
    };
    gateway.getRecord.mockResolvedValueOnce(raw);
    await expect(service.getDetail('recLegacy', to)).rejects.toBeInstanceOf(ForbiddenException);
    expect(gateway.getRecord).toHaveBeenCalledTimes(1);
    const before = access.currentPrincipal.getMockImplementation()!;
    const electrician: AccessPrincipal = { ...from, role: 'professional_engineer', specialties: ['电气'] };
    access.currentPrincipal.mockImplementation((key, v) =>
      key === from.accountId && v === 1 ? electrician : before(key, v),
    );
    try {
      for (const cat of [
        { 楼栋: 'E楼', 专业: '消防' },
        { 楼栋: 'E楼', 专业: '' },
      ]) {
        gateway.getRecord
          .mockResolvedValueOnce(raw)
          .mockResolvedValueOnce({ record_id: 'recInventory', fields: cat });
        await expect(service.getDetail('recLegacy', electrician)).resolves.toMatchObject({
          stage: 'unverified', legacyReadOnly: true, actions: [], sourceBuilding: 'E楼', destinationBuilding: '待核对',
        });
      }
      gateway.getRecord
        .mockResolvedValueOnce(raw)
        .mockResolvedValueOnce({ record_id: 'recInventory', fields: { 楼栋: 'A楼', 名称: 'A楼物品', 专业: '电气' } });
      await expect(service.getDetail('recLegacy', electrician)).resolves.toMatchObject({
        itemName: '名称待核对', sourceBuilding: 'E楼', legacyReadOnly: true, actions: [],
      });
      gateway.getRecord
        .mockResolvedValueOnce(raw)
        .mockResolvedValueOnce({ record_id: 'recInventory', fields: { 楼栋: 'E楼', 专业: '电气' } });
      await expect(service.getDetail('recLegacy', electrician)).resolves.toMatchObject({
        stage: 'unverified',
        legacyReadOnly: true,
        actions: [],
      });
    } finally {
      access.currentPrincipal.mockImplementation(before);
    }
    expect(gateway.updateRecord).not.toHaveBeenCalled();
  });
  it('姓名密码账号以原在职记录的唯一 OpenID 匹配库管，重复身份不能继续办理', async () => {
    const id = 'local-external-localtest',
      p = { ...to, accountId: id },
      account = {
        id,
        enabled: true,
        kind: 'local',
        personnelAppId: appId,
        personnelActive: true,
        loginMethod: 'personnel-password',
      };
    const current = access.currentPrincipal.getMockImplementation()!;
    const snapshot = access.snapshot.getMockImplementation()!;
    access.currentPrincipal.mockImplementation((key, v) => (key === id && v === 1 ? p : current(key, v)));
    access.snapshot.mockImplementation(() => ({ appId, accounts: [...accounts(), account as never] }));
    try {
      const row = { personnelIdentity: id, openId: identities[1].openId, inactive: false };
      people.read.mockResolvedValue({
        appId,
        personnelComplete: true,
        employmentState: { complete: true, entries: [row, { ...row, personnelIdentity: 'different' }] },
      });
      await expect(service.apply(recordId, report, p)).rejects.toBeInstanceOf(ForbiddenException);
      people.read.mockResolvedValue({
        appId,
        personnelComplete: true,
        employmentState: { complete: true, entries: [row] },
      });
      await expect(service.apply(recordId, report, p)).resolves.toMatchObject({
        stage: 'awaiting-receipt',
        reportedBy: p.displayName,
      });
      expect(gateway.updateRecord).toHaveBeenCalledTimes(1);
    } finally {
      access.currentPrincipal.mockImplementation(current);
      access.snapshot.mockImplementation(snapshot);
    }
  });
  it('缺少原生归还选项时明确未写；源记录的实际状态标签被手动改动时必须核对', async () => {
    const r = await atSource(),
      req = confirm(r.revision);
    const schemas = await gateway.getFieldSchemas();
    gateway.getFieldSchemas.mockResolvedValueOnce(schemas.filter((f) => f.fieldName !== '物品状态'));
    await expect(service.apply(recordId, req, from)).rejects.toMatchObject({
      response: { code: 'BORROW_RETURN_NOT_WRITTEN' },
    });
    fields[F.stageLabel] = '错误阶段';
    expect((await service.getDetail(recordId, from)).stage).toBe('unverified');
    await expect(service.apply(recordId, req, from)).rejects.toMatchObject({
      response: { code: 'BORROW_RETURN_NOT_WRITTEN' },
    });
    expect(gateway.updateRecord).toHaveBeenCalledTimes(1);
  });
});
