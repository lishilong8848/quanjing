jest.mock('../../server/common/config/external-services.config', () => ({
  readEnv: (name: string) => process.env[name] || '',
}));

import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { PurchaseWorkflowRecord } from '../../shared/purchase-workflow.interface';
import { PurchaseManagerApprovalService } from '../../server/modules/purchase-inventory/purchase-manager-approval.service';
import { serializePurchaseManagerBatchApprovalCardContext } from '../../server/modules/purchase-inventory/purchase-manager-batch-approval-card';
import { createPlatformLegacyApprovalWorker } from '../../server/modules/purchase-inventory/purchase-platform-legacy-approval-worker';
import type { PurchaseWorkflowGateway } from '../../server/modules/purchase-inventory/purchase-workflow.gateway';
import { PurchaseWorkflowService } from '../../server/modules/purchase-inventory/purchase-workflow.service';
import { PurchaseWorkflowStore } from '../../server/modules/purchase-inventory/purchase-workflow.store';
import { withSyntheticBusinessIdentity } from './synthetic-business-identity.fixture';

const Manager = withSyntheticBusinessIdentity(PurchaseManagerApprovalService, 5);
const originalEnv = process.env;
const batchId = 'purchase-original-legacy-batch';
const appId = 'cli_receipt_test';
const conflict = '采购签收恢复批次与已有台账冲突';
const requester = 'ou_requester';
const purchaser = 'ou_purchaser';
const session = { accessToken: 'synthetic', openId: purchaser, userName: '采购人', accessRole: 'admin' as const };
const order = { actualQuantity: 2, actualAmount: 15, paymentAttachmentTokens: [], note: '' };

function baseRecord(id: string): PurchaseWorkflowRecord {
  return {
    recordId: id, requestCode: 'CG-SYNTHETIC', status: '未开始（待审批）', itemName: id, building: 'H楼', specialty: '电气',
    requesterOpenId: requester, requesterName: '申请人', purchaserOpenId: purchaser, purchaserName: '采购人',
    purchaseMethod: '综合采购', requestedQuantity: 2, unit: '个', actualQuantity: null, actualAmount: null,
    approvalBatchId: batchId, approvalActionId: '', approvalCompleted: false, warehouseConfirmed: true,
    purchaseCompleted: false, receiptConfirmed: false, signer: '', receiptTime: null, receiptPhotoTokens: [], invoiceTokens: [],
  };
}

// These fields were written by the old registration error handler before any delivery was attempted.
function preDeliveryConflict(record: PurchaseWorkflowRecord) {
  Object.assign(record, {
    receiptCardBatchId: 'purchase-receipt-record-v1-' + createHash('sha256').update(record.recordId).digest('hex').slice(0, 20),
    receiptCardDeliveryStatus: '送达待核对', receiptCardDeliveryError: conflict, receiptCardDeliveryAttempts: 0,
    receiptCardLastAttemptAt: null, receiptCardDeliveredAt: null, receiptCardDeliveryUuid: '', receiptCardMessageId: '',
  });
}

describe('网页下单后恢复原审批批次签收卡', () => {
  let directory: string;
  let ledgerPath: string;
  let store: PurchaseWorkflowStore;
  let workflow: PurchaseWorkflowService | undefined;

  beforeEach(async () => {
    process.env = { ...originalEnv, FEISHU_APP_ID: appId, PURCHASE_MANAGER_APPROVAL_CARD_ENABLED: 'true',
      PURCHASE_MANAGER_APPROVER_OPEN_ID: 'ou_manager', PURCHASE_MANAGER_APPROVER_NAME: '经理', PURCHASE_WORKFLOW_PROGRAM_ENABLED: 'false' };
    directory = await mkdtemp(join(tmpdir(), 'legacy-receipt-repair-'));
    ledgerPath = join(directory, 'ledger.json');
    store = new PurchaseWorkflowStore(ledgerPath);
    await store.onModuleInit();
  });
  afterEach(async () => {
    await workflow?.onModuleDestroy();
    workflow = undefined;
    await store.onModuleDestroy();
    await rm(directory, { recursive: true, force: true });
    process.env = originalEnv;
  });

  async function fixture(ids = ['recLegacyOrder']) {
    const rows = ids.map(baseRecord);
    const record = (id: string) => {
      const row = rows.find(item => item.recordId === id);
      if (!row) throw new Error('Unexpected fixture record ' + id);
      return row;
    };
    const now = new Date();
    const context = serializePurchaseManagerBatchApprovalCardContext({
      version: 3, approvalBatchId: batchId, requesterOpenId: requester, requesterName: '申请人', building: 'H楼',
      requestCode: rows[0]!.requestCode, expectedDeliveryAt: null, createdAt: null, items: rows.map(row => ({
        executionRecordId: row.recordId, title: row.itemName, specification: '/', quantity: '2', unit: '个', amount: '15',
        status: 'pending', choice: '', rejectionReason: '',
      })),
    });
    await store.registerManagerApprovalBatch({ approvalBatchId: batchId, recipientOpenId: 'ou_manager', requesterOpenId: requester, recordIds: ids }, now);
    const initial = (await store.takeNextManagerApprovalNotification(now))!;
    await store.markManagerApprovalBatchSendStarted(initial.key, initial.claimToken, context, now);
    await store.completeManagerApprovalBatchRequestAndRegisterCard(initial.key, initial.claimToken, { messageId: 'om_approval' }, now);
    async function approve(row: PurchaseWorkflowRecord) {
      const claim = await store.claimPlatformLegacyApproval({
        record: row, requestId: 'legacy_claim_for_' + row.recordId, decision: 'approved', appId, sourceFingerprint: 'a'.repeat(64),
        identity: { source: 'platform', actorAccountId: 'manager', actorDisplayName: '经理', actorAuthorizationVersion: 1,
          subjectAccountId: 'manager', subjectDisplayName: '经理', subjectAuthorizationVersion: 1,
          sessionFamilyFingerprint: 'x'.repeat(43), expiresAt: Date.now() + 3_600_000 },
      }, () => true);
      const approval = createPlatformLegacyApprovalWorker(store, {
        verifyMarker: async () => {}, readSnapshot: async id => ({ record: structuredClone(record(id)), markerPresent: true }),
        writeDecision: async (id, fields) => { Object.assign(record(id), {
          status: fields['采购流程'], purchaseMethod: fields['1️⃣物品采购方式'], approvalActionId: fields['采购审批动作标识'], approvalCompleted: true,
        }); },
      });
      expect(await approval.run(claim.entry.eventId)).toBe('completed');
      expect(row.approvalActionId).toBe(claim.entry.serverActionId);
      expect((await store.findManagerApprovalBatch(batchId))?.items.find(item => item.executionRecordId === row.recordId))
        .toMatchObject({ status: 'approved', purchaserOpenId: '', actionEventId: claim.entry.eventId });
    }
    const gateway = {
      getExecutionRecord: jest.fn(async (id: string) => structuredClone(record(id))),
      getExecutionRecordAsApp: jest.fn(async (id: string) => structuredClone(record(id))),
      resolveUser: jest.fn(async () => ({ openId: purchaser, name: '采购人', positions: ['综合管理'], buildings: ['H楼'] })),
      updateExecutionRecord: jest.fn(async (id: string, fields: Record<string, unknown>) => { Object.assign(record(id), {
        status: fields['采购流程'], actualQuantity: fields['实际采购数量'], actualAmount: fields['实际付款金额'],
        purchaseCompleted: fields['采购完成'], note: fields['采购备注'],
      }); }),
      ensureManagerApprovalFieldsAsApp: jest.fn(), listExecutionRecordsAsApp: jest.fn(async () => []),
      updateExecutionRecordAsApp: jest.fn(async (id: string, fields: Record<string, unknown>) => {
        const row = record(id);
        if (typeof fields['采购签收卡片批次号'] === 'string') row.receiptCardBatchId = fields['采购签收卡片批次号'];
        if (typeof fields['采购签收卡片消息标识'] === 'string') row.receiptCardMessageId = fields['采购签收卡片消息标识'];
        if (typeof fields['采购签收卡片投递状态'] === 'string') row.receiptCardDeliveryStatus = fields['采购签收卡片投递状态'];
        if (typeof fields['采购签收卡片投递错误'] === 'string') row.receiptCardDeliveryError = fields['采购签收卡片投递错误'];
        if (typeof fields['采购签收卡片投递次数'] === 'number') row.receiptCardDeliveryAttempts = fields['采购签收卡片投递次数'];
        if (typeof fields['采购签收卡片投递标识'] === 'string') row.receiptCardDeliveryUuid = fields['采购签收卡片投递标识'];
        if (typeof fields['采购签收卡片最后投递时间'] === 'number') row.receiptCardLastAttemptAt = fields['采购签收卡片最后投递时间'];
        if (typeof fields['采购签收卡片投递时间'] === 'number') row.receiptCardDeliveredAt = fields['采购签收卡片投递时间'];
      }),
      sendInteractiveCard: jest.fn(async (_recipient: string, _card: unknown, _uuid: string) => 'om_receipt'),
      updateInteractiveCard: jest.fn(async (_messageId: string, _card: unknown) => {}),
    };
    const api = gateway as unknown as PurchaseWorkflowGateway;
    workflow = new PurchaseWorkflowService(api, store);
    const worker = new Manager(api, store);
    async function placeOrder(row: PurchaseWorkflowRecord) {
      await workflow!.order(row.recordId, session, order);
      expect(row.status).toBe('下单完成（待签收）');
      expect(await store.listWebOrdersAwaitingReceiptCard(10, '')).toEqual(expect.arrayContaining([
        expect.objectContaining({ recordId: row.recordId, orderNotice: expect.objectContaining({
          receiptCardHandoff: expect.objectContaining({ appId, requesterOpenId: requester, purchaserOpenId: purchaser }),
        }) }),
      ]));
    }
    return { rows, approve, placeOrder, gateway, worker };
  }

  it('仅复用原批次一次发送，重查后可从原消息打开该行签收表单', async () => {
    const f = await fixture();
    const row = f.rows[0]!;
    await f.approve(row);
    await f.placeOrder(row);
    preDeliveryConflict(row);
    await f.worker.runWebOrderReceiptTasks();
    await f.worker.runPendingTasks();
    expect(f.gateway.updateExecutionRecord).toHaveBeenCalledTimes(1);
    expect(f.gateway.sendInteractiveCard).toHaveBeenCalledTimes(1);
    expect(f.gateway.sendInteractiveCard).toHaveBeenCalledWith(requester, expect.any(Object), expect.any(String));
    expect(await store.listManagerApprovalBatchIds()).toEqual([batchId]);
    expect(await store.listNotifications({ kind: 'manager_batch_receipt_requested' })).toEqual([
      expect.objectContaining({ businessEventId: 'manager_batch_receipt_requested:' + batchId, messageId: 'om_receipt', sendOutcome: 'delivered' }),
    ]);
    expect(row).toMatchObject({ receiptCardBatchId: batchId, receiptCardDeliveryStatus: '已送达', receiptCardMessageId: 'om_receipt' });
    const opened = await f.worker.handlePurchaseBatchFulfillmentCardAction({ kind: 'purchase_batch_fulfillment_action',
      operatorOpenId: requester, eventId: 'evt_open_receipt', messageId: 'om_receipt', approvalBatchId: batchId,
      executionRecordId: row.recordId, action: 'open_receipt' });
    expect(JSON.stringify(opened.card)).toContain('签收人');
  });

  it.each([
    { receiptCardDeliveryUuid: 'original-send-uuid' }, { receiptCardLastAttemptAt: Date.now() }, { receiptCardMessageId: 'om_unknown' },
    { receiptCardDeliveryAttempts: 1 }, { receiptCardDeliveredAt: Date.now() }, { receiptCardDeliveryError: '接收响应超时' }, { receiptCardDeliveryError: '' },
    { receiptCardBatchId: 'other-persisted-batch' }, { approvalActionId: 'pa_' + 'b'.repeat(43) },
  ])('投递证据或原单归属不能确认时不重发 %o', async change => {
    const f = await fixture();
    const row = f.rows[0]!;
    await f.approve(row);
    await f.placeOrder(row);
    preDeliveryConflict(row);
    Object.assign(row, change);
    const now = new Date();
    await f.worker.runWebOrderReceiptTasks(now);
    await f.worker.runWebOrderReceiptTasks(new Date(now.getTime() + 600_000));
    expect(f.gateway.sendInteractiveCard).not.toHaveBeenCalled();
    expect(await store.listNotifications({ kind: 'manager_batch_receipt_requested' })).toHaveLength(0);
    expect(await store.listManagerApprovalBatchIds()).toEqual([batchId]);
  });

  it.each(['纠正写入超时', '纠正后回读仍是旧批次'])('%s时保留原交接，核实后只发送一次', async fault => {
    const f = await fixture();
    const row = f.rows[0]!;
    await f.approve(row);
    await f.placeOrder(row);
    preDeliveryConflict(row);
    const original = (await store.listWebOrdersAwaitingReceiptCard(1, ''))[0]!;
    if (fault === '纠正写入超时') {
      f.gateway.updateExecutionRecordAsApp.mockRejectedValueOnce(new Error('合成写入超时'));
    } else {
      const stale = structuredClone(row);
      f.gateway.getExecutionRecordAsApp.mockResolvedValueOnce(stale).mockResolvedValueOnce(stale).mockResolvedValueOnce(stale);
    }
    const now = new Date();
    await f.worker.runWebOrderReceiptTasks(now);
    expect(f.gateway.updateExecutionRecordAsApp).toHaveBeenCalledWith(row.recordId, expect.objectContaining({
      采购签收卡片批次号: batchId, 采购签收卡片投递状态: '待投递',
    }));
    expect(f.gateway.sendInteractiveCard).not.toHaveBeenCalled();
    expect(await store.listNotifications({ kind: 'manager_batch_receipt_requested' })).toHaveLength(0);
    const retryAt = new Date(now.getTime() + 600_000);
    expect(await store.listWebOrdersAwaitingReceiptCard(1, '', retryAt))
      .toEqual([expect.objectContaining({ key: original.key, fingerprint: original.fingerprint })]);

    await workflow?.onModuleDestroy();
    workflow = undefined;
    await store.onModuleDestroy();
    store = new PurchaseWorkflowStore(ledgerPath);
    await store.onModuleInit();
    const restarted = new Manager(f.gateway as unknown as PurchaseWorkflowGateway, store);
    await restarted.runWebOrderReceiptTasks(retryAt);
    await restarted.runWebOrderReceiptTasks(new Date(retryAt.getTime() + 600_000));
    expect(row).toMatchObject({ receiptCardBatchId: batchId, receiptCardDeliveryStatus: '已送达', receiptCardMessageId: 'om_receipt' });
    expect(f.gateway.updateExecutionRecord).toHaveBeenCalledTimes(1);
    expect(f.gateway.sendInteractiveCard).toHaveBeenCalledTimes(1);
    expect(await store.listNotifications({ kind: 'manager_batch_receipt_requested' })).toHaveLength(1);
    expect(await store.listWebOrdersAwaitingReceiptCard(1, '', retryAt)).toHaveLength(0);
  });

  it('审批原方式与当前自采原文不符时保留待核对', async () => {
    const f = await fixture();
    const row = f.rows[0]!;
    row.purchaseMethod = '需求自采（楼内）';
    await f.approve(row);
    await f.placeOrder(row);
    preDeliveryConflict(row);
    row.purchaseMethod = '需求自采';
    await f.worker.runWebOrderReceiptTasks();
    expect(f.gateway.sendInteractiveCard).not.toHaveBeenCalled();
    expect(await store.listNotifications({ kind: 'manager_batch_receipt_requested' })).toHaveLength(0);
    expect(row.receiptCardDeliveryStatus).toBe('送达待核对');
  });

  it('同批分次审批和下单，第二行加入原签收消息，两行均可打开', async () => {
    const f = await fixture(['recPartialFirst', 'recPartialSecond']);
    const [first, second] = f.rows;
    await f.approve(first!);
    await f.placeOrder(first!);
    await f.worker.runWebOrderReceiptTasks();
    expect(f.gateway.sendInteractiveCard).toHaveBeenCalledTimes(1);
    expect((await store.findManagerApprovalBatch(batchId))?.state).toBe('active');
    await f.approve(second!);
    await f.placeOrder(second!);
    await f.worker.runWebOrderReceiptTasks();
    await f.worker.runPendingTasks();
    expect(f.gateway.sendInteractiveCard).toHaveBeenCalledTimes(1);
    const updates = f.gateway.updateInteractiveCard.mock.calls.filter(([id]) => id === 'om_receipt');
    expect(updates.length).toBeGreaterThan(0);
    for (const row of f.rows) {
      expect(JSON.stringify(updates[updates.length - 1]![1])).toContain(row.itemName);
      const opened = await f.worker.handlePurchaseBatchFulfillmentCardAction({ kind: 'purchase_batch_fulfillment_action',
        operatorOpenId: requester, eventId: 'evt_open_' + row.recordId, messageId: 'om_receipt',
        approvalBatchId: batchId, executionRecordId: row.recordId, action: 'open_receipt' });
      expect(JSON.stringify(opened.card)).toContain('签收人');
    }
  });

  it('原台账已有不同采购人时保留原归属，禁止发卡', async () => {
    const f = await fixture();
    const row = f.rows[0]!;
    await f.approve(row);
    await f.placeOrder(row);
    preDeliveryConflict(row);
    const ledger = JSON.parse(await readFile(ledgerPath, 'utf8'));
    ledger.managerApprovalBatches[0].items[0].purchaserOpenId = 'ou_other_buyer';
    await writeFile(ledgerPath, JSON.stringify(ledger), 'utf8');
    await f.worker.runWebOrderReceiptTasks();
    expect(f.gateway.sendInteractiveCard).not.toHaveBeenCalled();
    expect((await store.findManagerApprovalBatch(batchId))?.items[0]?.purchaserOpenId).toBe('ou_other_buyer');
  });
});
