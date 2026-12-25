import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { InventoryInboundTaskLedgerStore } from '../../server/modules/inventory-management/inventory-inbound-task-ledger.store';
import { PurchaseInboundCategoryTaskLedgerStore } from '../../server/modules/inventory-management/purchase-inbound-category-task-ledger.store';
import { InventoryInboundNameApprovalService } from '../../server/modules/inventory-management/inventory-inbound-name-approval.service';
import { InventoryInboundTaskService } from '../../server/modules/inventory-management/inventory-inbound-task.service';
import { PurchaseInboundCategoryTaskService } from '../../server/modules/inventory-management/purchase-inbound-category-task.service';
import type { InventoryNewInboundMovementCreateRequest } from '../../shared/inventory-management.interface';

const principal = { role: 'admin' as const, purchaseBuilding: null };
const request: InventoryNewInboundMovementCreateRequest = {
  type: 'inbound', mode: 'new', building: 'D楼', quantity: 2, clientMutationId: 'manual-inbound-001',
  occurredAt: '2026-12-23T17:51:00+08:00',
  newItem: {
    primaryCategory: 'A备品备件类', secondaryCategory: '常备件A2', name: '空调过滤网',
    specification: '1298×703×20', location: 'D-4F-415', locationRecordId: 'recLocation',
  },
};
const waitFor = async (read: () => Promise<boolean>) => {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (await read()) return;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw new Error('任务状态超时');
};

describe('新增物品名称审批', () => {
  let folder: string;
  let inbound: InventoryInboundTaskLedgerStore;
  let category: PurchaseInboundCategoryTaskLedgerStore;
  let approval: InventoryInboundNameApprovalService;
  let manual: InventoryInboundTaskService;
  let purchase: PurchaseInboundCategoryTaskService;
  const movement = {
    getInboundNames: jest.fn(async () => ['空调过滤网']),
    assertProfessionalRequest: jest.fn(),
    createMovement: jest.fn(async () => ({ success: true })),
  };
  const roles = { resolveNotificationRecipients: jest.fn(async () => [{ openId: 'ou_h' }, { openId: 'ou_h2' }]) };
  const gateway = {
    sendInteractiveCard: jest.fn(async (id: string) => 'om_' + id),
    patchInteractiveCard: jest.fn(),
  };
  const prepareCategory = jest.fn(async () => ({ alreadyPrepared: false }));
  beforeEach(() => {
    jest.clearAllMocks();
    folder = mkdtempSync(join(tmpdir(), 'inbound-review-'));
    inbound = new InventoryInboundTaskLedgerStore(join(folder, 'inbound.json'));
    category = new PurchaseInboundCategoryTaskLedgerStore(join(folder, 'category.json'));
    approval = new InventoryInboundNameApprovalService(movement as never, roles as never, gateway as never, inbound, category);
    manual = new InventoryInboundTaskService(inbound, movement as never, {} as never,
      { ensureManualInboundCompletionNotification: jest.fn() } as never,
      { resolveSelectedLocation: async () => ({ name: 'D-4F-415', recordId: 'recLocation' }) } as never,
      {}, undefined, undefined, undefined, approval);
    purchase = new PurchaseInboundCategoryTaskService(category, { prepareCategory } as never, {}, approval);
  });
  afterEach(async () => {
    await Promise.all([manual.onModuleDestroy(), purchase.onModuleDestroy()]);
    rmSync(folder, { recursive: true, force: true });
  });
  function callback(taskId: string, action: string, actor = 'ou_h', message = 'om_ou_h') {
    return approval.handle({
      operator: { open_id: actor }, context: { open_message_id: message },
      action: { tag: 'button', value: { workflowType: 'inventory_inbound_name', taskId, action } },
    });
  }
  it('选择台账名称时服务端核对原名，直接入库', async () => {
    const accepted = await manual.acceptManual({
      ...request, newItem: { ...request.newItem, selectedLedgerName: '空调过滤网' },
    }, principal, 'admin');
    await waitFor(async () => (await inbound.findInboundByTaskId(accepted.taskId))?.task.status === 'completed');
    expect(movement.getInboundNames).toHaveBeenCalledWith(principal, 'D楼', true);
    expect(gateway.sendInteractiveCard).not.toHaveBeenCalled();
    expect(movement.createMovement).toHaveBeenCalledTimes(1);
  });
  it('未选择时只发给H楼，重新加载与重复提交均不能绕开审批，首次审批生效', async () => {
    const accepted = await manual.acceptManual(request, principal, 'admin');
    const id = accepted.taskId;
    await waitFor(async () => (await inbound.findInboundByTaskId(id))?.nameReview?.status === 'waiting');
    expect(roles.resolveNotificationRecipients).toHaveBeenCalledWith('H楼', true);
    expect(gateway.sendInteractiveCard).toHaveBeenCalledTimes(2);
    expect((await manual.acceptManual(request, principal, 'admin')).taskId).toBe(id);
    const reopened = new InventoryInboundTaskLedgerStore(join(folder, 'inbound.json'));
    expect(await reopened.listRecoverableInbounds()).toEqual([]);
    expect((await reopened.claimPendingInbound(id)).claimed).toBe(false);
    expect(movement.createMovement).not.toHaveBeenCalled();
    await expect(callback(id, 'approve', 'ou_other')).rejects.toThrow('H 楼');
    await expect(callback(id, 'approve', 'ou_h', 'om_other')).rejects.toThrow('不匹配');
    await callback(id, 'approve');
    await callback(id, 'reject', 'ou_h2', 'om_ou_h2');
    await manual.getTaskStatus(id, principal);
    await waitFor(async () => (await inbound.findInboundByTaskId(id))?.task.status === 'completed');
    expect(movement.createMovement).toHaveBeenCalledTimes(1);
    expect(gateway.sendInteractiveCard).toHaveBeenCalledTimes(2);
  });
  it('采购伪造台账名称仍需审批，驳回不建台账也不生成类别号', async () => {
    const accepted = await purchase.accept({
      ...request, executionRecordId: 'recPurchase', newItem: {
        ...request.newItem, name: '自定义名称', selectedLedgerName: '自定义名称',
      },
    }, principal, 'admin');
    const id = accepted.taskId;
    await waitFor(async () => (await category.findByTaskId(id))?.nameReview?.status === 'waiting');
    await callback(id, 'reject');
    expect((await purchase.getTaskStatus(id, principal)).task).toMatchObject({
      status: 'failed', definitelyNotPrepared: true,
    });
    expect(prepareCategory).not.toHaveBeenCalled();
  });
});

