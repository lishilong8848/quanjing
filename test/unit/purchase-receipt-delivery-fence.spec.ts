jest.mock('../../server/common/config/external-services.config', () => ({ readEnv: (name: string) => process.env[name] || '' }));

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PurchaseManagerApprovalService } from '../../server/modules/purchase-inventory/purchase-manager-approval.service';
import { serializePurchaseManagerBatchApprovalCardContext } from '../../server/modules/purchase-inventory/purchase-manager-batch-approval-card';
import { PurchaseWorkflowStore } from '../../server/modules/purchase-inventory/purchase-workflow.store';

describe('原签收通知先于 Base 扫描被领取', () => {
  const env = process.env, batchId = 'batch-receipt-proof', recordId = 'recReceiptProof';
  const requester = 'ou_requester', purchaser = 'ou_purchaser';
  let directory: string, store: PurchaseWorkflowStore;
  beforeEach(async () => {
    process.env = { ...env, FEISHU_APP_ID: 'cli_fixture', PURCHASE_MANAGER_APPROVAL_CARD_ENABLED: 'true',
      PURCHASE_MANAGER_APPROVER_OPEN_ID: 'ou_manager', PURCHASE_MANAGER_APPROVER_NAME: '经理', PURCHASE_WORKFLOW_PROGRAM_ENABLED: 'false' };
    directory = await mkdtemp(join(tmpdir(), 'purchase-receipt-proof-'));
    store = new PurchaseWorkflowStore(join(directory, 'ledger.json'));
    await store.onModuleInit();
  });
  afterEach(async () => {
    try { await store.onModuleDestroy(); await rm(directory, { recursive: true, force: true }); }
    finally { process.env = env; }
  });
  type Prewrite = { skipClaim?: boolean; creationAgeAtClaimMs?: number; attempts?: number;
    lastAttemptOffsetMs?: number | null; state?: '投递中' | '送达待核对' };
  async function runWithRemoteEvidence(evidence: 'foreign-unknown' | 'delivered' | 'own-in-flight' | 'prewrite',
    elapsedMs = 1000, prewrite: Prewrite = {}) {
    const now = new Date(Date.now() + 1000), delivered = evidence === 'delivered';
    const item = { executionRecordId: recordId, title: '隔离物品', specification: 'TEST', quantity: '2', unit: '个',
      amount: '20', status: 'approved' as const, choice: 'comprehensive' as const, rejectionReason: '' };
    const original = await store.recoverManagerReceiptBatchAndEnqueue({
      approvalBatchId: batchId, recipientOpenId: 'ou_manager', requesterOpenId: requester, recordIds: [recordId],
      cardContext: serializePurchaseManagerBatchApprovalCardContext({ version: 3, approvalBatchId: batchId, requesterName: '申请人',
        requesterOpenId: requester, building: 'H楼', requestCode: 'CG01', expectedDeliveryAt: '2026-09-21',
        createdAt: '2026-09-20 09:00', items: [item] }),
      items: [{ executionRecordId: recordId, choice: 'comprehensive', purchaserOpenId: purchaser, purchaserName: '采购人',
        actualQuantity: 2, actualAmount: 20, paymentAttachmentTokens: [] }],
    }, new Date(now.getTime() - (prewrite.creationAgeAtClaimMs ?? 1000)));
    expect(original.notification?.sendOutcome).toBe('unattempted');
    const remoteUuid = evidence === 'foreign-unknown' ? 'other-sender-delivery-uuid' : original.notification!.deliveryUuid;
    if (evidence === 'own-in-flight' || (evidence === 'prewrite' && !prewrite.skipClaim)) {
      const claimed = (await store.takeNextManagerApprovalNotification(now))!;
      if (evidence === 'prewrite') {
        expect(claimed).toMatchObject({ attempts: 1, status: 'processing', sendOutcome: 'unattempted', firstSendAttemptAt: '' });
      } else {
        const started = await store.markManagerApprovalBatchSendStarted(claimed.key, claimed.claimToken, claimed.cardContext, now);
        expect(started).toMatchObject({ sendOutcome: 'unknown', deliveryUuid: remoteUuid });
        await store.rescheduleNotification(claimed.key, claimed.claimToken, new Error('响应中断'), new Date(now.getTime() + 1000), now);
      }
      await store.onModuleDestroy();
      store = new PurchaseWorkflowStore(join(directory, 'ledger.json'));
      await store.onModuleInit();
    }
    const remote = { recordId, requestCode: 'CG01', status: '下单完成（待签收）', itemName: item.title, specification: item.specification,
      building: 'H楼', specialty: '电气', requesterOpenId: requester, requesterName: '申请人', purchaserOpenId: purchaser, purchaserName: '采购人',
      purchaseMethod: '综合采购', requestedQuantity: 2, unit: '个', unitPrice: 10, actualQuantity: 2, actualAmount: 20,
      paymentAttachmentTokens: [], receiptPhotoTokens: [], invoiceTokens: [], approvalCompleted: true, warehouseConfirmed: true,
      purchaseCompleted: true, receiptConfirmed: false, createdAt: Date.parse('2026-09-20T01:00Z'), expectedDeliveryDate: Date.parse('2026-09-21T00:00Z'),
      receiptCardBatchId: batchId, receiptCardDeliveryStatus: delivered ? '已送达' : evidence === 'own-in-flight' ? '投递中' : '送达待核对',
      receiptCardDeliveryUuid: remoteUuid, receiptCardMessageId: delivered ? 'om_original_receipt' : '', receiptCardDeliveryAttempts: 1,
      ...(evidence === 'prewrite' ? {
        receiptCardDeliveryStatus: prewrite.state || '投递中', receiptCardDeliveryAttempts: prewrite.attempts ?? 1,
        receiptCardLastAttemptAt: prewrite.lastAttemptOffsetMs === null ? undefined : now.getTime() + (prewrite.lastAttemptOffsetMs ?? 0),
      } : {}) };
    const gateway = {
      ensureManagerApprovalFieldsAsApp: jest.fn(),
      listExecutionRecordsAsApp: jest.fn(async (filter: string) => filter.includes('下单完成（待签收）') ? [remote] : []),
      getExecutionRecordAsApp: jest.fn(async () => ({ ...remote })),
      updateExecutionRecordAsApp: jest.fn(async (_id: string, _patch: Record<string, unknown>) => undefined),
      sendInteractiveCard: jest.fn(async () => 'om_unwanted_duplicate'),
      updateInteractiveCard: jest.fn(),
    };
    const service = new PurchaseManagerApprovalService(gateway as never, store, undefined, undefined, undefined,
      { canUseFeishuBusinessIdentity: () => true } as never);
    await service.runPendingTasks(20, new Date(now.getTime() + elapsedMs));
    return { gateway, remote, notification: (await store.listNotifications({ kind: 'manager_batch_receipt_requested' }))[0] };
  }

  it('Base 有异 UUID 的送达待核对证据，本地未派发任务不得发新卡或重置围栏', async () => {
    const { gateway, remote, notification } = await runWithRemoteEvidence('foreign-unknown');
    expect(gateway.sendInteractiveCard).not.toHaveBeenCalled();
    expect(notification?.sendOutcome).not.toBe('delivered');
    for (const [, patch] of gateway.updateExecutionRecordAsApp.mock.calls) {
      if ('采购签收卡片投递标识' in patch) expect(patch['采购签收卡片投递标识']).toBe(remote.receiptCardDeliveryUuid);
      if ('采购签收卡片投递状态' in patch) expect(patch['采购签收卡片投递状态']).toBe('送达待核对');
      if ('采购签收卡片批次号' in patch) expect(patch['采购签收卡片批次号']).toBe(batchId);
    }
  });
  it('Base 已送达、同批同 UUID 且消息号完整时核对原回执', async () => {
    const { gateway, remote, notification } = await runWithRemoteEvidence('delivered');
    expect(gateway.sendInteractiveCard).not.toHaveBeenCalled();
    expect(notification).toMatchObject({ status: 'completed', sendOutcome: 'delivered',
      messageId: remote.receiptCardMessageId, deliveryUuid: remote.receiptCardDeliveryUuid });
  });
  it('原请求已派发、Base 同批同 UUID 投递中，重启后在一小时内沿原 UUID 核对投递', async () => {
    const { gateway, remote, notification } = await runWithRemoteEvidence('own-in-flight', 5 * 60_000);
    expect(gateway.sendInteractiveCard).toHaveBeenCalledTimes(1);
    expect(gateway.sendInteractiveCard).toHaveBeenCalledWith(requester, expect.anything(), remote.receiptCardDeliveryUuid);
    expect(notification).toMatchObject({ status: 'completed', sendOutcome: 'delivered', deliveryUuid: remote.receiptCardDeliveryUuid });
  });
  it('原请求满一小时，即便 Base UUID 相同也只核对', async () => {
    const { gateway, notification } = await runWithRemoteEvidence('own-in-flight', 60 * 60_000);
    expect(gateway.sendInteractiveCard).not.toHaveBeenCalled();
    expect(notification).toMatchObject({ status: 'manual_reconciliation', sendOutcome: 'manual_reconciliation' });
  });
  it('Base 已预写投递中但本地尚未 send_started，重启后凭原领取的时间和次数沿用同一 UUID', async () => {
    const { gateway, remote, notification } = await runWithRemoteEvidence('prewrite', 5 * 60_000);
    expect(gateway.sendInteractiveCard).toHaveBeenCalledTimes(1);
    expect(gateway.sendInteractiveCard).toHaveBeenCalledWith(requester, expect.anything(), remote.receiptCardDeliveryUuid);
    expect(notification).toMatchObject({ status: 'completed', sendOutcome: 'delivered', deliveryUuid: remote.receiptCardDeliveryUuid });
  });
  it.each<[string, number, Prewrite]>([
    ['仅 Base 有标识、本地没有前次领取', 300_000, { skipClaim: true }],
    ['远端次数为零', 300_000, { attempts: 0 }],
    ['远端次数与上次领取不符', 300_000, { attempts: 2 }],
    ['没有远端领取时间', 300_000, { lastAttemptOffsetMs: null }],
    ['远端时间在窗口内但与前次领取不匹配', 300_000, { lastAttemptOffsetMs: 15_000 }],
    ['只有送达待核对', 300_000, { state: '送达待核对' }],
    ['前次领取满一小时', 3_600_000, {}],
    ['创建已满一小时但上次领取仍在窗口内', 300_000, { creationAgeAtClaimMs: 3_500_000 }],
  ])('预写断点证据不足不能恢复：%s', async (_description, elapsedMs, prewrite) => {
    const { gateway, notification } = await runWithRemoteEvidence('prewrite', elapsedMs, prewrite);
    expect(gateway.sendInteractiveCard).not.toHaveBeenCalled();
    expect(notification?.sendOutcome).not.toBe('delivered');
  });
});
