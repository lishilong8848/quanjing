jest.mock('../../server/common/config/external-services.config', () => ({
  readEnv: jest.fn((name: string) => process.env[name] || ''),
}));

import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { PurchaseManagerApprovalService as ActualPurchaseManagerApprovalService } from '../../server/modules/purchase-inventory/purchase-manager-approval.service';
import { withSyntheticBusinessIdentity } from './synthetic-business-identity.fixture';
const PurchaseManagerApprovalService = withSyntheticBusinessIdentity(ActualPurchaseManagerApprovalService, 5);
type PurchaseManagerApprovalService = ActualPurchaseManagerApprovalService;
import { serializePurchaseBatchFulfillmentCommandContext } from '../../server/modules/purchase-inventory/purchase-batch-fulfillment-card';
import { serializePurchaseManagerBatchApprovalCardContext } from '../../server/modules/purchase-inventory/purchase-manager-batch-approval-card';
import type { PurchaseWorkflowGateway } from '../../server/modules/purchase-inventory/purchase-workflow.gateway';
import { PurchaseWorkflowService } from '../../server/modules/purchase-inventory/purchase-workflow.service';
import {
  PurchaseWorkflowStore,
  type PurchaseManagerReceiptBatchRecoveryInput,
} from '../../server/modules/purchase-inventory/purchase-workflow.store';
import type { PurchaseWorkflowRecord } from '../../shared/purchase-workflow.interface';

const originalEnv = { ...process.env };

function pendingReceiptRecord(
  overrides: Partial<PurchaseWorkflowRecord> = {},
): PurchaseWorkflowRecord {
  return {
    recordId: 'rec_base_only_receipt_1',
    requestCode: 'CG260920-001',
    status: '下单完成（待签收）',
    itemName: '签收恢复测试物品',
    specification: 'TEST-SPEC',
    building: 'H楼',
    requesterOpenId: 'ou_requester',
    requesterName: '申请人',
    purchaserOpenId: 'ou_purchaser',
    purchaserName: '采购人',
    purchaseMethod: '综合采购',
    requestedQuantity: 2,
    unit: '个',
    unitPrice: 10,
    createdAt: Date.parse('2026-09-20T01:00:00.000Z'),
    actualQuantity: 2,
    actualAmount: 19.8,
    paymentAttachmentTokens: [],
    approvalCompleted: true,
    warehouseConfirmed: true,
    purchaseCompleted: true,
    receiptConfirmed: false,
    signer: '',
    receiptTime: null,
    receiptPhotoTokens: [],
    invoiceTokens: [],
    expectedDeliveryDate: Date.parse('2026-09-21T00:00:00.000Z'),
    approvalSource: '程序卡片',
    approvalWorkflowStatus: '已通过',
    approvalPolicyVersion: 'purchase-manager-card-v2',
    approvalBatchId: 'purchase-application-task-base-only',
    approvalCardMessageId: 'om_existing_manager_card',
    ...overrides,
  };
}

function recoveryInput(
  record: PurchaseWorkflowRecord,
  approvalBatchId: string,
): PurchaseManagerReceiptBatchRecoveryInput {
  return {
    approvalBatchId,
    recipientOpenId: 'ou_manager',
    requesterOpenId: record.requesterOpenId,
    recordIds: [record.recordId],
    cardContext: serializePurchaseManagerBatchApprovalCardContext({
      version: 3,
      approvalBatchId,
      requesterName: record.requesterName,
      requesterOpenId: record.requesterOpenId,
      building: record.building,
      requestCode: record.requestCode,
      expectedDeliveryAt: '2026-09-21',
      createdAt: '2026-09-20 09:00',
      items: [
        {
          executionRecordId: record.recordId,
          title: record.itemName,
          specification: record.specification,
          quantity: String(record.requestedQuantity),
          unit: record.unit,
          amount: String(record.unitPrice || 0),
          status: 'approved',
          choice: 'comprehensive',
          rejectionReason: '',
        },
      ],
    }),
    items: [
      {
        executionRecordId: record.recordId,
        choice: 'comprehensive',
        purchaserOpenId: record.purchaserOpenId,
        purchaserName: record.purchaserName,
        actualQuantity: record.actualQuantity!,
        actualAmount: record.actualAmount!,
        paymentAttachmentTokens: [],
      },
    ],
  };
}

describe('purchase requester receipt card Base recovery', () => {
  let directory = '';
  let ledgerPath = '';
  let store: PurchaseWorkflowStore;

  beforeEach(async () => {
    process.env = {
      ...originalEnv,
      PURCHASE_MANAGER_APPROVAL_CARD_ENABLED: 'true',
      PURCHASE_MANAGER_APPROVER_OPEN_ID: 'ou_manager',
      PURCHASE_MANAGER_APPROVER_NAME: '经理',
      PURCHASE_WORKFLOW_PROGRAM_ENABLED: 'false',
    };
    directory = await mkdtemp(join(tmpdir(), 'purchase-receipt-base-'));
    ledgerPath = join(directory, 'ledger.json');
    store = new PurchaseWorkflowStore(ledgerPath);
    await store.onModuleInit();
  });

  afterEach(async () => {
    process.env = { ...originalEnv };
    await store.onModuleDestroy();
    await rm(directory, { recursive: true, force: true });
  });

  it('recovers and sends a receipt card when Base is the only durable source', async () => {
    const record = pendingReceiptRecord();
    const gateway = {
      ensureManagerApprovalFieldsAsApp: jest.fn().mockResolvedValue(undefined),
      listExecutionRecordsAsApp: jest.fn(async (filter: string) =>
        filter.includes('下单完成（待签收）') ? [record] : [],
      ),
      getExecutionRecordAsApp: jest.fn(async () => ({ ...record })),
      updateExecutionRecordAsApp: jest.fn().mockResolvedValue(undefined),
      sendInteractiveCard: jest.fn().mockResolvedValue('om_receipt_recovered'),
      updateInteractiveCard: jest.fn().mockResolvedValue(undefined),
    };
    let service = new PurchaseManagerApprovalService(
      gateway as unknown as PurchaseWorkflowGateway,
      store,
    );

    await service.runPendingTasks(20, new Date('2026-09-20T02:00:00.000Z'));

    expect(gateway.listExecutionRecordsAsApp).toHaveBeenCalledWith(
      'CurrentValue.[采购流程]="下单完成（待签收）"',
    );
    expect(gateway.sendInteractiveCard).toHaveBeenCalledTimes(1);
    expect(gateway.sendInteractiveCard).toHaveBeenCalledWith(
      'ou_requester',
      expect.any(Object),
      expect.any(String),
    );
    const receipts = await store.listNotifications({
      kind: 'manager_batch_receipt_requested',
    });
    expect(receipts).toEqual([
      expect.objectContaining({
        recipientOpenId: 'ou_requester',
        status: 'completed',
        sendOutcome: 'delivered',
        messageId: 'om_receipt_recovered',
      }),
    ]);
    const approvalBatchId = receipts[0]!.businessEventId.replace(
      /^manager_batch_receipt_requested:/u,
      '',
    );
    expect(gateway.updateExecutionRecordAsApp).toHaveBeenCalledWith(
      record.recordId,
      expect.objectContaining({
        采购签收卡片投递状态: '已送达',
        采购签收卡片消息标识: 'om_receipt_recovered',
        采购签收卡片批次号: approvalBatchId,
      }),
    );
    await store.onModuleDestroy();
    store = new PurchaseWorkflowStore(join(directory, 'ledger.json'));
    await store.onModuleInit();
    service = new PurchaseManagerApprovalService(
      gateway as unknown as PurchaseWorkflowGateway,
      store,
    );
    const opened = await service.handlePurchaseBatchFulfillmentCardAction({
      kind: 'purchase_batch_fulfillment_action',
      eventId: 'evt_open_recovered_receipt',
      operatorOpenId: 'ou_requester',
      messageId: 'om_receipt_recovered',
      action: 'open_receipt',
      approvalBatchId,
      executionRecordId: record.recordId,
    });
    expect(JSON.stringify(opened.card)).toContain('签收人');
    expect(JSON.stringify(opened.card)).toContain('签收备注');

    await service.runPendingTasks(20, new Date('2026-09-20T02:10:00.000Z'));
    expect(gateway.sendInteractiveCard).toHaveBeenCalledTimes(1);
  });

  it('hands off a website order after restart without waiting for the receipt list, delivers once and opens the receipt form', async () => {
    process.env.FEISHU_APP_ID = 'cli_synthetic';
    const record = pendingReceiptRecord({
      status: '审批通过（待下单）', purchaseCompleted: false, actualQuantity: null, actualAmount: null,
    });
    const gateway = {
      getExecutionRecord: jest.fn(async () => structuredClone(record)),
      resolveUser: jest.fn(async () => ({ openId:'ou_purchaser', name:'采购人', positions:['综合管理'], buildings:['H楼'] })),
      updateExecutionRecord: jest.fn(async () => { Object.assign(record, {
        status:'下单完成（待签收）', purchaseCompleted:true, actualQuantity:2, actualAmount:19.8, note:'',
      }); }),
      ensureManagerApprovalFieldsAsApp: jest.fn(),
      getExecutionRecordAsApp: jest.fn(async () => structuredClone(record)),
      listExecutionRecordsAsApp: jest.fn(async (_filter: string): Promise<PurchaseWorkflowRecord[]> => []),
      updateExecutionRecordAsApp: jest.fn(),
      sendInteractiveCard: jest.fn(async () => 'om_web_receipt'),
      updateInteractiveCard: jest.fn(),
    };
    const api = gateway as unknown as PurchaseWorkflowGateway;
    const workflow = new PurchaseWorkflowService(api, store);
    const session = { accessToken:'synthetic', openId:'ou_purchaser', userName:'采购人', accessRole:'admin' as const };
    const input = { actualQuantity:2, actualAmount:19.8, paymentAttachmentTokens:[], note:'' };
    const wake = jest.fn();
    const unsubscribe = store.onWebOrderCompleted(wake);
    await workflow.order(record.recordId, session, input);
    await workflow.order(record.recordId, session, input);
    expect(gateway.updateExecutionRecord).toHaveBeenCalledTimes(1);
    expect(wake).toHaveBeenCalledTimes(1);
    unsubscribe();
    expect(await store.listWebOrdersAwaitingReceiptCard(1, '')).toHaveLength(1);
    await store.onModuleDestroy();
    store = new PurchaseWorkflowStore(ledgerPath);
    await store.onModuleInit();
    const worker = new PurchaseManagerApprovalService(api, store);
    gateway.getExecutionRecordAsApp.mockRejectedValueOnce(new Error('temporary read failure'));
    const firstAttempt = new Date();
    await worker.runWebOrderReceiptTasks(firstAttempt);
    expect(gateway.sendInteractiveCard).not.toHaveBeenCalled();
    const retryTime = new Date(firstAttempt.getTime() + 30_001);
    expect(await store.listWebOrdersAwaitingReceiptCard(1, '', firstAttempt)).toHaveLength(0);
    expect(await store.listWebOrdersAwaitingReceiptCard(1, '', retryTime)).toHaveLength(1);
    let releaseScan!: () => void;
    let markStarted!: () => void;
    const scanStarted = new Promise<void>(resolve => { markStarted = resolve; });
    gateway.listExecutionRecordsAsApp.mockImplementationOnce(() => new Promise(resolve => {
      releaseScan = () => resolve([]); markStarted();
    }));
    const slowScan = worker.runPendingTasks(20, firstAttempt);
    await scanStarted;
    try {
      await worker.runWebOrderReceiptTasks(retryTime);
      expect(gateway.sendInteractiveCard).toHaveBeenCalledTimes(1);
    } finally { releaseScan(); await slowScan; }
    await worker.runPendingTasks();
    expect(gateway.sendInteractiveCard).toHaveBeenCalledTimes(1);
    expect(gateway.sendInteractiveCard).toHaveBeenCalledWith('ou_requester', expect.any(Object), expect.any(String));
    expect(await store.listWebOrdersAwaitingReceiptCard(1, '')).toEqual([]);
    const [card] = await store.listNotifications({kind:'manager_batch_receipt_requested'});
    const {approvalBatchId} = JSON.parse(card.cardContext);
    const opened = await worker.handlePurchaseBatchFulfillmentCardAction({
      kind:'purchase_batch_fulfillment_action', eventId:'evt_web_open', operatorOpenId:'ou_requester',
      messageId:'om_web_receipt', action:'open_receipt', approvalBatchId, executionRecordId:record.recordId,
    });
    expect(JSON.stringify(opened.card)).toContain('签收人');
    await workflow.onModuleDestroy();
  });

  it('updates a delivered receipt card when a second web order belongs to the same batch', async () => {
    process.env.FEISHU_APP_ID = 'cli_synthetic';
    const first = pendingReceiptRecord(), second = pendingReceiptRecord({recordId:'recSecond'});
    const batchId = 'purchase-web-two-items';
    const a = recoveryInput(first, batchId), b = recoveryInput(second, batchId);
    const context = JSON.parse(a.cardContext);
    context.items.push(...JSON.parse(b.cardContext).items);
    await store.recoverManagerReceiptBatchAndEnqueue({
      ...a, recordIds:[first.recordId, second.recordId], cardContext:serializePurchaseManagerBatchApprovalCardContext(context),
      items:[...a.items,...b.items], delivered: {messageId:'om_original',deliveryUuid:'',attempts:1,deliveredAt:Date.now()},
    });
    const key = 'order:' + second.recordId;
    await store.recordCommand({
      key, recordId:second.recordId, action:'order', fingerprint:'synthetic', actorOpenId:second.purchaserOpenId,
      accessRole:'admin', authenticationMode:'feishu-oauth', completedAt:new Date().toISOString(), notificationWarnings:[],
      orderNotice:{text:'已下单',recipientOpenIds:[],receiptCardHandoff:{
        appId:'cli_synthetic',requesterOpenId:second.requesterOpenId,purchaserOpenId:second.purchaserOpenId,
      }},
    });
    await store.recoverManagerReceiptBatchAndEnqueue({...b, webOrderKey:key});
    await expect(store.recoverManagerReceiptBatchAndEnqueue({...b, webOrderKey:key})).rejects.toThrow('交接记录');
    expect(await store.listNotifications({kind:'manager_batch_receipt_requested'})).toEqual([
      expect.objectContaining({messageId:'om_original', status:'completed', attempts:1}),
    ]);
    expect(await store.listNotifications({kind:'manager_batch_receipt_refresh'})).toEqual([
      expect.objectContaining({recordId:second.recordId,recipientOpenId:second.requesterOpenId,status:'pending'}),
    ]);
  });

  it('rehydrates an already delivered Base card after local ledger loss without resending it', async () => {
    const record = {
      ...pendingReceiptRecord(),
      receiptCardDeliveryStatus: '已送达',
      receiptCardBatchId: 'purchase-receipt-delivered-base-only',
      receiptCardMessageId: 'om_already_delivered',
      receiptCardDeliveryUuid: 'receipt-delivered-uuid',
      receiptCardDeliveryAttempts: 1,
      receiptCardDeliveredAt: Date.parse('2026-09-20T02:59:00.000Z'),
    };
    const gateway = {
      ensureManagerApprovalFieldsAsApp: jest.fn().mockResolvedValue(undefined),
      listExecutionRecordsAsApp: jest.fn(async (filter: string) =>
        filter.includes('下单完成（待签收）') ? [record] : [],
      ),
      updateExecutionRecordAsApp: jest.fn().mockResolvedValue(undefined),
      sendInteractiveCard: jest.fn().mockResolvedValue('om_duplicate'),
    };
    const service = new PurchaseManagerApprovalService(
      gateway as unknown as PurchaseWorkflowGateway,
      store,
    );

    await service.runPendingTasks(20, new Date('2026-09-20T03:00:00.000Z'));

    expect(gateway.sendInteractiveCard).not.toHaveBeenCalled();
    const receipts = await store.listNotifications({
      kind: 'manager_batch_receipt_requested',
    });
    expect(receipts).toEqual([
      expect.objectContaining({
        status: 'completed',
        sendOutcome: 'delivered',
        messageId: 'om_already_delivered',
      }),
    ]);
    const opened = await service.handlePurchaseBatchFulfillmentCardAction({
      kind: 'purchase_batch_fulfillment_action',
      eventId: 'evt_open_rehydrated_receipt',
      operatorOpenId: 'ou_requester',
      messageId: 'om_already_delivered',
      action: 'open_receipt',
      approvalBatchId: 'purchase-receipt-delivered-base-only',
      executionRecordId: record.recordId,
    });
    expect(JSON.stringify(opened.card)).toContain('签收备注');
  });

  it('does not invent a callback batch for delivered Base evidence without a durable batch id', async () => {
    const record = {
      ...pendingReceiptRecord(),
      receiptCardDeliveryStatus: '已送达',
      receiptCardMessageId: 'om_delivered_without_batch',
      receiptCardDeliveryAttempts: 1,
      receiptCardDeliveredAt: Date.parse('2026-09-20T03:09:00.000Z'),
    };
    const gateway = {
      ensureManagerApprovalFieldsAsApp: jest.fn().mockResolvedValue(undefined),
      listExecutionRecordsAsApp: jest.fn(async (filter: string) =>
        filter.includes('下单完成（待签收）') ? [record] : [],
      ),
      updateExecutionRecordAsApp: jest.fn().mockResolvedValue(undefined),
      sendInteractiveCard: jest.fn().mockResolvedValue('om_duplicate'),
    };
    const service = new PurchaseManagerApprovalService(
      gateway as unknown as PurchaseWorkflowGateway,
      store,
    );

    await service.runPendingTasks(20, new Date('2026-09-20T03:10:00.000Z'));

    expect(gateway.sendInteractiveCard).not.toHaveBeenCalled();
    expect(await store.listManagerApprovalBatchIds()).toEqual([]);
    expect(
      await store.listNotifications({
        kind: 'manager_batch_receipt_requested',
      }),
    ).toEqual([]);
    expect(gateway.updateExecutionRecordAsApp).toHaveBeenCalledWith(
      record.recordId,
      expect.objectContaining({
        采购签收卡片投递状态: '送达待核对',
      }),
    );
  });

  it('treats a partially marked delivered batch as one delivered card', async () => {
    const batchId = 'purchase-receipt-shared-delivered';
    const records = [
      pendingReceiptRecord({
        recordId: 'rec_shared_delivered_1',
        receiptCardBatchId: batchId,
        receiptCardDeliveryStatus: '已送达',
        receiptCardMessageId: 'om_shared_delivered',
        receiptCardDeliveryUuid: 'receipt-shared-uuid',
        receiptCardDeliveryAttempts: 1,
        receiptCardDeliveredAt: Date.parse('2026-09-20T03:29:00.000Z'),
      }),
      pendingReceiptRecord({
        recordId: 'rec_shared_delivered_2',
        receiptCardBatchId: batchId,
        itemName: '同批次后续物品',
      }),
    ];
    const gateway = {
      ensureManagerApprovalFieldsAsApp: jest.fn().mockResolvedValue(undefined),
      listExecutionRecordsAsApp: jest.fn(async (filter: string) =>
        filter.includes('下单完成（待签收）') ? records : [],
      ),
      updateExecutionRecordAsApp: jest.fn().mockResolvedValue(undefined),
      sendInteractiveCard: jest.fn().mockResolvedValue('om_duplicate'),
    };
    const service = new PurchaseManagerApprovalService(
      gateway as unknown as PurchaseWorkflowGateway,
      store,
    );

    await service.runPendingTasks(20, new Date('2026-09-20T03:30:00.000Z'));

    expect(gateway.sendInteractiveCard).not.toHaveBeenCalled();
    const receipts = await store.listNotifications({
      kind: 'manager_batch_receipt_requested',
    });
    expect(receipts).toHaveLength(1);
    expect(receipts[0]).toMatchObject({
      messageId: 'om_shared_delivered',
      sendOutcome: 'delivered',
    });
    for (const record of records) {
      expect(gateway.updateExecutionRecordAsApp).toHaveBeenCalledWith(
        record.recordId,
        expect.objectContaining({
          采购签收卡片批次号: batchId,
          采购签收卡片投递状态: '已送达',
          采购签收卡片消息标识: 'om_shared_delivered',
        }),
      );
    }
  });

  it('does not combine a delivered flag on one row with an unknown message ID on its sibling', async () => {
    const group = { receiptCardBatchId: 'purchase-batch-markers', receiptCardDeliveryAttempts: 1 };
    const rows = [
      pendingReceiptRecord({ ...group, receiptCardDeliveryStatus: '已送达' }),
      pendingReceiptRecord({ ...group, recordId: 'recSecondRow', receiptCardDeliveryStatus: '送达待核对',
        receiptCardMessageId: 'om_from_other_row' }),
    ];
    const gateway = {
      ensureManagerApprovalFieldsAsApp: jest.fn(),
      listExecutionRecordsAsApp: jest.fn(async (filter: string) => filter.includes('下单完成（待签收）') ? rows : []),
      updateExecutionRecordAsApp: jest.fn(),
      sendInteractiveCard: jest.fn(),
    };
    const service = new PurchaseManagerApprovalService(gateway as unknown as PurchaseWorkflowGateway, store);
    const result = await service.runPendingTasks(20, new Date());
    expect(result.errors.join(' ')).toContain('送达证据不完整或相互冲突');
    expect(await store.listNotifications({ kind: 'manager_batch_receipt_requested' })).toEqual([]);
    expect(gateway.updateExecutionRecordAsApp).not.toHaveBeenCalled();
    expect(gateway.sendInteractiveCard).not.toHaveBeenCalled();
  });

  it('reuses an existing receipt owner instead of creating a second recovery batch', async () => {
    const record = pendingReceiptRecord();
    await store.recoverManagerReceiptBatchAndEnqueue(
      recoveryInput(record, 'purchase-existing-receipt-owner'),
      new Date('2026-09-20T03:40:00.000Z'),
    );
    const gateway = {
      ensureManagerApprovalFieldsAsApp: jest.fn().mockResolvedValue(undefined),
      listExecutionRecordsAsApp: jest.fn(async (filter: string) =>
        filter.includes('下单完成（待签收）') ? [record] : [],
      ),
      getExecutionRecordAsApp: jest.fn(async () => ({ ...record })),
      updateExecutionRecordAsApp: jest.fn().mockResolvedValue(undefined),
      sendInteractiveCard: jest.fn().mockResolvedValue('om_existing_owner'),
      updateInteractiveCard: jest.fn().mockResolvedValue(undefined),
    };
    const service = new PurchaseManagerApprovalService(
      gateway as unknown as PurchaseWorkflowGateway,
      store,
    );

    await service.runPendingTasks(20, new Date('2026-09-20T03:41:00.000Z'));

    expect(gateway.sendInteractiveCard).toHaveBeenCalledTimes(1);
    const receipts = await store.listNotifications({
      kind: 'manager_batch_receipt_requested',
    });
    expect(receipts).toHaveLength(1);
    expect(receipts[0]?.businessEventId).toBe(
      'manager_batch_receipt_requested:purchase-existing-receipt-owner',
    );
  });

  it('rejects a persisted Base batch id that conflicts with the local record owner', async () => {
    const record = pendingReceiptRecord();
    await store.recoverManagerReceiptBatchAndEnqueue(
      recoveryInput(record, 'purchase-existing-receipt-owner'),
      new Date('2026-09-20T03:42:00.000Z'),
    );

    await expect(
      store.recoverManagerReceiptBatchAndEnqueue(
        {
          ...recoveryInput(record, 'purchase-base-authoritative-owner'),
          batchIdSource: 'persisted',
        },
        new Date('2026-09-20T03:43:00.000Z'),
      ),
    ).rejects.toThrow('采购签收恢复批次与已有台账冲突');
  });

  it('compacts identical receipt proofs and leaves repeated delivered reconciliation byte-for-byte unchanged', async () => {
    const record = pendingReceiptRecord();
    const batchId = 'purchase-receipt-duplicate-proof';
    const deliveredAt = new Date('2026-09-20T03:44:00.000Z');
    const input = {
      ...recoveryInput(record, batchId), batchIdSource: 'persisted' as const,
      delivered: { messageId: 'om_verified_receipt', deliveryUuid: 'receipt-proof-uuid', attempts: 1, deliveredAt },
    };
    const first = await store.recoverManagerReceiptBatchAndEnqueue(input, deliveredAt);
    const raw = JSON.parse(await readFile(ledgerPath, 'utf8'));
    const task = raw.notifications.find((row: { key: string }) => row.key === first.notification!.key);
    const proof = task.deliveryAudit[0];
    const otherProof = { ...proof, at: new Date(deliveredAt.getTime() - 1000).toISOString(), operatorOpenId: 'ou_reviewer' };
    const send = { ...proof, action: 'send_started', at: new Date(deliveredAt.getTime() - 2000).toISOString(), messageId: '' };
    task.deliveryAudit = [send, otherProof, ...Array.from({ length: 998 }, () => ({ ...proof }))];
    await writeFile(ledgerPath, JSON.stringify(raw));

    // A read-only cache hit must still allow the next reconciliation to persist the compaction.
    expect((await store.getNotification(first.notification!.key))?.deliveryAudit).toEqual([send, otherProof, proof]);
    const recovered = await store.recoverManagerReceiptBatchAndEnqueue(input, new Date(deliveredAt.getTime() + 60_000));
    expect(recovered.notification?.deliveryAudit).toEqual([send, otherProof, proof]);
    const saved = await readFile(ledgerPath, 'utf8');
    expect(JSON.parse(saved).notifications.find((row: { key: string }) => row.key === first.notification!.key).deliveryAudit).toEqual([send, otherProof, proof]);
    const write = jest.spyOn(store as any, 'write');
    try {
      await store.recoverManagerReceiptBatchAndEnqueue(input, new Date(deliveredAt.getTime() + 120_000));
      expect(write).not.toHaveBeenCalled();
      expect(await readFile(ledgerPath, 'utf8')).toBe(saved);
    } finally { write.mockRestore(); }

    const confirmedRecord = pendingReceiptRecord({
      receiptCardBatchId: batchId, receiptCardDeliveryStatus: '已送达',
      receiptCardMessageId: input.delivered.messageId, receiptCardDeliveryUuid: input.delivered.deliveryUuid,
      receiptCardDeliveredAt: deliveredAt.getTime(), receiptCardDeliveryAttempts: 1,
      receiptCardLastAttemptAt: deliveredAt.getTime(), receiptCardDeliveryError: '',
    });
    const gateway = {
      listExecutionRecordsAsApp: jest.fn(async (filter: string) => filter.includes('下单完成（待签收）') ? [confirmedRecord] : []),
      getExecutionRecordAsApp: jest.fn(async () => confirmedRecord),
      updateExecutionRecordAsApp: jest.fn(), sendInteractiveCard: jest.fn(),
    };
    const service = new PurchaseManagerApprovalService(gateway as never, store);
    await expect(service.runPendingTasks(20, new Date(deliveredAt.getTime() + 180_000))).resolves.toMatchObject({ failed: 0 });
    expect(gateway.sendInteractiveCard).not.toHaveBeenCalled();
    expect(gateway.updateExecutionRecordAsApp).not.toHaveBeenCalled();
    expect(await readFile(ledgerPath, 'utf8')).toBe(saved);
  });

  it('retains completed receipt tombstones beyond the terminal history limit', async () => {
    const record = pendingReceiptRecord();
    const batchId = 'purchase-receipt-retention-owner';
    const recovered = await store.recoverManagerReceiptBatchAndEnqueue(
      {
        ...recoveryInput(record, batchId),
        batchIdSource: 'persisted',
        delivered: {
          messageId: 'om_receipt_retention',
          deliveryUuid: 'receipt-retention-uuid',
          attempts: 1,
          deliveredAt: new Date('2026-09-20T03:44:00.000Z'),
        },
      },
      new Date('2026-09-20T03:44:00.000Z'),
    );
    expect(recovered.notification?.sendOutcome).toBe('delivered');
    const receiptContext = {
      version: 4 as const,
      workflowType: 'purchase_batch_fulfillment' as const,
      action: 'receipt' as const,
      approvalBatchId: batchId,
      executionRecordId: record.recordId,
      actorOpenId: record.requesterOpenId,
      signerOpenId: record.requesterOpenId,
      receiptTime: Date.parse('2026-09-20T03:45:00.000Z'),
      note: '',
      receiptPhotoTokens: ['file_receipt_retention'],
      invoiceTokens: [],
    };
    const claimed = await store.claimPurchaseBatchFulfillmentCommand(
      {
        approvalBatchId: batchId,
        messageId: 'om_receipt_retention',
        actorOpenId: record.requesterOpenId,
        role: 'requester',
      },
      receiptContext,
      'evt_receipt_retention',
      new Date('2026-09-20T03:45:00.000Z'),
    );
    expect(claimed.claimed).toBe(true);
    const command = await store.takeNextManagerApprovalNotification(
      new Date('2026-09-20T03:45:00.000Z'),
      30_000,
    );
    expect(command?.kind).toBe('manager_batch_receipt_command');
    await store.completePurchaseBatchFulfillmentCommandAndEnqueue(
      command!.key,
      command!.claimToken,
      [],
      new Date('2026-09-20T03:45:01.000Z'),
    );

    await store.onModuleDestroy();
    const ledger = JSON.parse(await readFile(ledgerPath, 'utf8')) as {
      notifications: Array<Record<string, unknown>>;
    };
    const orderTemplate = ledger.notifications.find(
      (entry) => entry.kind === 'manager_batch_order_command',
    );
    expect(orderTemplate).toBeDefined();
    for (let index = 0; index < 501; index += 1) {
      ledger.notifications.push({
        ...orderTemplate,
        businessEventId: `manager_batch_order_command:history-${index}`,
      });
    }
    await writeFile(ledgerPath, JSON.stringify(ledger), 'utf8');
    store = new PurchaseWorkflowStore(ledgerPath);
    await store.onModuleInit();

    expect(
      await store.listNotifications({
        kind: 'manager_batch_receipt_command',
      }),
    ).toEqual([
      expect.objectContaining({
        recordId: record.recordId,
        status: 'completed',
        cardContext:
          serializePurchaseBatchFulfillmentCommandContext(receiptContext),
      }),
    ]);
    await expect(
      store.claimPurchaseBatchFulfillmentCommand(
        {
          approvalBatchId: batchId,
          messageId: 'om_receipt_retention',
          actorOpenId: record.requesterOpenId,
          role: 'requester',
        },
        receiptContext,
        'evt_receipt_retention_retry',
        new Date('2026-09-20T04:00:00.000Z'),
      ),
    ).resolves.toMatchObject({ claimed: false });
  });

  it('does not send when the Base delivery fence cannot be persisted', async () => {
    const record = pendingReceiptRecord();
    const gateway = {
      ensureManagerApprovalFieldsAsApp: jest.fn().mockResolvedValue(undefined),
      listExecutionRecordsAsApp: jest.fn(async (filter: string) =>
        filter.includes('下单完成（待签收）') ? [record] : [],
      ),
      getExecutionRecordAsApp: jest.fn(async () => ({ ...record })),
      updateExecutionRecordAsApp: jest.fn(
        async (_recordId: string, fields: Record<string, unknown>) => {
          if ('采购签收卡片投递状态' in fields) {
            throw new Error('Base receipt delivery fields unavailable');
          }
        },
      ),
      sendInteractiveCard: jest.fn().mockResolvedValue('om_must_not_send'),
      updateInteractiveCard: jest.fn().mockResolvedValue(undefined),
    };
    const service = new PurchaseManagerApprovalService(
      gateway as unknown as PurchaseWorkflowGateway,
      store,
    );

    await service.runPendingTasks(20, new Date('2026-09-20T03:50:00.000Z'));

    expect(gateway.sendInteractiveCard).not.toHaveBeenCalled();
  });

  it('sends every Base-only pending receipt record once and keeps requesters separate', async () => {
    const records = [
      pendingReceiptRecord({
        recordId: 'rec_group_a_1',
        itemName: '物品 A1',
      }),
      pendingReceiptRecord({
        recordId: 'rec_group_a_2',
        itemName: '物品 A2',
      }),
      pendingReceiptRecord({
        recordId: 'rec_group_b_1',
        requestCode: 'CG260920-002',
        approvalBatchId: 'purchase-application-task-base-other',
        requesterOpenId: 'ou_requester_b',
        requesterName: '申请人乙',
        itemName: '物品 B1',
      }),
    ];
    const byId = new Map(records.map((record) => [record.recordId, record]));
    const gateway = {
      ensureManagerApprovalFieldsAsApp: jest.fn().mockResolvedValue(undefined),
      listExecutionRecordsAsApp: jest.fn(async (filter: string) =>
        filter.includes('下单完成（待签收）') ? records : [],
      ),
      getExecutionRecordAsApp: jest.fn(async (recordId: string) => ({
        ...byId.get(recordId)!,
      })),
      updateExecutionRecordAsApp: jest.fn().mockResolvedValue(undefined),
      sendInteractiveCard: jest.fn(
        async (recipientOpenId: string) => `om_${recipientOpenId}`,
      ),
      updateInteractiveCard: jest.fn().mockResolvedValue(undefined),
    };
    const service = new PurchaseManagerApprovalService(
      gateway as unknown as PurchaseWorkflowGateway,
      store,
    );

    await service.runPendingTasks(20, new Date('2026-09-20T04:00:00.000Z'));

    expect(gateway.sendInteractiveCard).toHaveBeenCalledTimes(3);
    expect(
      gateway.sendInteractiveCard.mock.calls.map(([recipient]) => recipient),
    ).toEqual(expect.arrayContaining(['ou_requester', 'ou_requester_b']));
    const receipts = await store.listNotifications({
      kind: 'manager_batch_receipt_requested',
    });
    expect(receipts).toHaveLength(3);
    expect(receipts.every((entry) => entry.status === 'completed')).toBe(true);
    for (const record of records) {
      expect(gateway.updateExecutionRecordAsApp).toHaveBeenCalledWith(
        record.recordId,
        expect.objectContaining({ 采购签收卡片投递状态: '已送达' }),
      );
    }
  });
});
