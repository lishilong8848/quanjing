import { ForbiddenException } from '@nestjs/common';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AccessPrincipal } from '../../shared/access-control.interface';
import { BORROW_FIELDS as B } from '../../shared/inventory-borrow-schema';
import { InventoryBorrowCancellationService } from '../../server/modules/inventory-management/inventory-borrow-cancellation.service';
import { InventoryBorrowStore } from '../../server/modules/inventory-management/inventory-borrow.store';
import { InventoryMovementOperationCoordinator } from '../../server/modules/inventory-management/inventory-movement-operation-coordinator';
import {
  InventoryWorkflowRecordDefinitelyNotDeletedError, InventoryWorkflowRecordStillVisibleAfterDeleteError,
  InventoryWorkflowRecordDeleteUncertainError,
} from '../../server/modules/inventory-management/inventory-workflow.gateway';

describe('借调撤销的历史原单、权限与安全重试', () => {
  const recordId = 'recHistorical';
  const principal: AccessPrincipal = { role: 'admin', accountId: 'tester', authorizationVersion: 1 };
  const source = { appToken: 'fixture', borrow: 'tblBorrow', inventory: 'tblStock' };
  let directory: string, store: InventoryBorrowStore, current: AccessPrincipal;
  let fields: Record<string, unknown> | undefined;
  const borrows = { borrowSource: jest.fn(async () => source), verifyUnboundBorrowFormula: jest.fn() };
  const gateway = {
    tryGetRecord: jest.fn(async () => fields && { record_id: recordId, fields: structuredClone(fields) }),
    deleteRecordAndConfirmAbsent: jest.fn(async () => { fields = undefined; }), invalidateRecordsCache: jest.fn(),
  };
  const service = () => new InventoryBorrowCancellationService(store, borrows as never, gateway as never,
    new InventoryMovementOperationCoordinator(), { currentPrincipal: () => current } as never, { invalidateCache: jest.fn() } as never);
  beforeEach(() => {
    jest.clearAllMocks();
    directory = mkdtempSync(join(tmpdir(), 'borrow-cancellation-'));
    store = new InventoryBorrowStore(join(directory, 'store.json'));
    current = principal;
    fields = { 借调数量: 2, 借出楼栋: 'A楼', 借入楼栋: 'B楼', 专业: '电气', 物品状态: '已归还',
      实际归还时间: Date.parse('2026-10-16T08:30:00+08:00'), 借出方确认时间: Date.parse('2026-10-16T09:00:00+08:00') };
  });
  afterEach(() => rmSync(directory, { recursive: true, force: true }));
  it.each([
    { 借入楼栋: '', 借调原因: 'B楼借用' }, { 去向楼栋: 'C楼' }, { [B.sourceId]: 'recStock' },
    { [B.sourceId]: 'recOrigin', [B.destinationId]: 'recIncoming' }, { 借出方确认时间: '' },
    { 实际归还时间: '' }, { 物品状态: '未归还' }, { [B.fingerprint]: 'unaccounted' },
  ])('历史单不完整或仍有库存关联时拒绝 %j', async (changes) => {
    Object.assign(fields!, changes);
    await expect(service().preview(recordId, principal)).rejects.toThrow();
    expect(gateway.deleteRecordAndConfirmAbsent).not.toHaveBeenCalled();
  });
  it('原单变化或最新权限只涵盖借出方时拒绝', async () => {
    const { revision } = await service().preview(recordId, principal);
    const req = { clientMutationId: 'cancel-old', revision };
    fields!.备注 = '业务员修改';
    await expect(service().cancel(recordId, req, principal)).rejects.toThrow('已变化');
    current = { ...principal, role: 'building_admin', buildings: ['A楼'] };
    await expect(service().cancel(recordId, req, principal)).rejects.toBeInstanceOf(ForbiddenException);
    expect(gateway.deleteRecordAndConfirmAbsent).not.toHaveBeenCalled();
  });
  it('已明确拒绝的 DELETE 可重试，完整归还的历史单没有库存回转', async () => {
    const command = { clientMutationId: 'cancel-legacy', revision: (await service().preview(recordId, principal)).revision };
    gateway.deleteRecordAndConfirmAbsent.mockRejectedValueOnce(new InventoryWorkflowRecordDefinitelyNotDeletedError('借调填写'));
    await expect(service().cancel(recordId, command, principal)).rejects.toThrow('未删除');
    expect(await store.getCancellation(recordId)).toBeUndefined();
    const response = await service().cancel(recordId, command, principal);
    expect(response).toEqual({ recordId, status: 'cancelled', stockReversed: false });
    expect(borrows.verifyUnboundBorrowFormula).toHaveBeenCalled();
    await expect(service().preview(recordId, principal)).resolves.toMatchObject({ status: 'cancelled', stockWillReverse: false });
  });
  it('受理后在首次派发前退出可立即按原编号恢复，后台不会代为发送', async () => {
    const req = { clientMutationId: 'cancel-before-dispatch', revision: (await service().preview(recordId, principal)).revision };
    jest.spyOn(store, 'updateCancellation').mockRejectedValueOnce(new Error('process stopped before dispatch'));
    await expect(service().cancel(recordId, req, principal)).rejects.toThrow();
    expect((await store.getCancellation(recordId))?.attempts).toBe(0);
    await service().recoverPending();
    await expect(service().preview(recordId, principal)).resolves.toMatchObject({ resumeRequired: true, clientMutationId: req.clientMutationId });
    expect(gateway.deleteRecordAndConfirmAbsent).not.toHaveBeenCalled();
    await expect(service().cancel(recordId, { ...req, resume: true }, principal)).resolves.toMatchObject({ status: 'cancelled' });
    expect(gateway.deleteRecordAndConfirmAbsent).toHaveBeenCalledTimes(1);
  });
  it('成功响应后仍可见的原单只等待回读，任何显式恢复均不能再次派发', async () => {
    const req = { clientMutationId: 'cancel-lagging-read', revision: (await service().preview(recordId, principal)).revision };
    gateway.deleteRecordAndConfirmAbsent.mockRejectedValueOnce(new InventoryWorkflowRecordStillVisibleAfterDeleteError('借调填写'));
    const now = Date.now(), clock = jest.spyOn(Date, 'now').mockReturnValue(now);
    try {
      await expect(service().cancel(recordId, req, principal)).rejects.toThrow('待核对');
      clock.mockReturnValue(now + 120_000);
      await expect(service().preview(recordId, principal)).rejects.toThrow('待核对');
      await expect(service().cancel(recordId, { ...req, resume: true }, principal)).rejects.toThrow('待核对');
      expect(gateway.deleteRecordAndConfirmAbsent).toHaveBeenCalledTimes(1);
      fields = undefined;
      await service().recoverPending();
      await expect(service().cancel(recordId, req, principal)).resolves.toMatchObject({ status: 'cancelled' });
    } finally {
      clock.mockRestore();
    }
  });
  it.each([
    new Error('lost response'),
    new InventoryWorkflowRecordStillVisibleAfterDeleteError('借调填写'),
    new InventoryWorkflowRecordDeleteUncertainError('借调填写', {response: { status: 429 }}),
  ])('未确认删除时阻止重复发送，后台只在原表查无记录后完结（%s）', async (error) => {
    const command = { clientMutationId: 'cancel-unknown', revision: (await service().preview(recordId, principal)).revision };
    gateway.deleteRecordAndConfirmAbsent.mockRejectedValueOnce(error);
    await expect(service().cancel(recordId, command, principal)).rejects.toMatchObject({ response: { code: 'BORROW_CANCEL_UNVERIFIED' } });
    await expect(service().cancel(recordId, command, principal)).rejects.toThrow('待核对');
    await service().recoverPending();
    expect(await store.pendingCancellations()).toHaveLength(1);
    fields = undefined;
    borrows.borrowSource.mockResolvedValueOnce({ ...source, borrow: 'tblOther' });
    await expect(service().cancel(recordId, command, principal)).rejects.toThrow('待核对');
    await service().recoverPending();
    expect(await store.pendingCancellations()).toHaveLength(0);
    await expect(service().cancel(recordId, command, principal)).resolves.toMatchObject({ stockReversed: false });
    expect(gateway.deleteRecordAndConfirmAbsent).toHaveBeenCalledTimes(1);
  });
});
