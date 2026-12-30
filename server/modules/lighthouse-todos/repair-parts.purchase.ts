import { ConflictException, Injectable } from '@nestjs/common';
import type { PurchaseApplicationBatchRequest, PurchaseSpecialty } from '../../../shared/purchase-application.interface';
import type { PurchaseWorkflowRecord } from '../../../shared/purchase-workflow.interface';
import type { RepairPartsOp, RepairPartsScope } from '../../../shared/repair-parts.interface';
import { AccessConfigurationService } from '../../common/access/access-configuration.service';
import { PurchaseAccessPolicyService } from '../purchase-inventory/purchase-access-policy.service';
import { PurchaseApplicationService, buildPurchaseApplicationSubmissionFingerprint } from '../purchase-inventory/purchase-application.service';
import { PurchaseApplicationTaskLedgerStore } from '../purchase-inventory/purchase-application-task-ledger.store';
import { PurchaseInventoryService } from '../purchase-inventory/purchase-inventory.service';
import { PurchaseOnlineApprovalService } from '../purchase-inventory/purchase-online-approval.service';
import { PurchaseWorkflowGateway, mapExecutionRecord } from '../purchase-inventory/purchase-workflow.gateway';
import { PurchaseWorkflowService } from '../purchase-inventory/purchase-workflow.service';
import { PurchaseWorkflowStore } from '../purchase-inventory/purchase-workflow.store';
import { PurchaseWorkflowReceiptTaskService } from '../purchase-inventory/purchase-workflow-receipt-task.service';
import { resolvePurchaseWorkflowSession } from '../purchase-inventory/purchase-workflow-session';
import { resolvePurchaseLifecycleStage } from '../purchase-inventory/purchase-lifecycle-projection';
import { PartsReads } from './repair-parts.reads';
import { purchaseTasks } from './purchase-tasks';
import { purchaseInboundImmediateOutbound } from '../inventory-management/inventory-workflow.rules';
import { allowed, deny, invalid, recordId, warehouse, type PartsActor } from './repair-parts.access';
import { attach, files, finish, sameMaterial, text, type PartsAct, type Document } from './repair-parts.model';
import { type PartsRecord, type PartsLine, type Allocation, stale } from './repair-parts.store';

function matches(part: PartsRecord, row: PurchaseWorkflowRecord, bound = false) {
  // Execution rows created by the purchase service do not receive a SKU until warehouse mapping.
  return sameMaterial(part, { ...row, name: row.itemName, sku: row.sku || (bound ? part.sku : '') });
}

function capacity(row: PurchaseWorkflowRecord) {
  return row.actualQuantity ?? row.requestedQuantity;
}

@Injectable()
export class RepairPartsPurchase {
  private readonly reads = new PartsReads();
  constructor(private readonly applications: PurchaseApplicationService, private readonly policy: PurchaseAccessPolicyService,
    private readonly tasks: PurchaseApplicationTaskLedgerStore, private readonly inventory: PurchaseInventoryService,
    private readonly workflow: PurchaseWorkflowService, private readonly gateway: PurchaseWorkflowGateway,
    private readonly approval: PurchaseOnlineApprovalService, private readonly receipts: PurchaseWorkflowReceiptTaskService,
    private readonly batches: PurchaseWorkflowStore, private readonly access: AccessConfigurationService) {}

  private session(actor: PartsActor) {
    return resolvePurchaseWorkflowSession({ principal: actor.principal, professionalOpenId: actor.openId,
      platformIdentity: actor.purchaseIdentity(), getTenantAccessToken: () => this.gateway.getTenantAccessTokenAsApp() });
  }

  async options(actor: PartsActor, scope: RepairPartsScope, specialty: string, query: string, fresh = false) {
    const building = warehouse(scope);
    const rows = await this.applications.searchRepairPartsCatalog({ building, query, limit: 100 }, fresh);
    return rows.filter(row => row.building === building && !!row.specialty && (!specialty || row.specialty === specialty) &&
      allowed(actor, { scope, specialty: row.specialty }, 'purchase', 'create')).map(row => ({
        ...row, building, catalogRecordId: row.recordId, inventoryRecordId: '', location: '', availableQuantity: 0,
      }));
  }

  async candidates(part: PartsRecord, selected?: string): Promise<Document[]> {
    const rows = selected ? [await this.gateway.getExecutionRecordAsApp(selected)] :
      (await this.inventory.personalTaskRows()).map(row => mapExecutionRecord(row));
    return rows.filter(row => recordId(row.recordId) && (!selected || row.recordId === selected) && matches(part, row) &&
      !['unknown','terminated'].includes(resolvePurchaseLifecycleStage(row.status)) &&
      Number.isSafeInteger(capacity(row)) && capacity(row) > 0)
      .map(row => ({ recordId: row.recordId, kind: 'purchase', quantity: capacity(row), status: row.status,
        label: [row.requestCode, row.itemName, row.status, row.recordId].filter(Boolean).join(' · ') }));
  }

  private async application(actor: PartsActor, part: PartsRecord, line: PartsLine, cmd: PartsAct, committing: () => void) {
    const building = warehouse(part.scope);
    const principal = { ...actor.principal, permissionContext: { module: 'purchase', action: 'create' } as const };
    if (this.policy.assertRequestedBuilding(principal, building) !== building) deny();
    const person = await this.applications.resolveCurrentApplicant(principal, building);
    if (person.openId !== actor.openId || person.recordId !== actor.person.recordId) deny();
    const { shared, item } = cmd.payload;
    if (!shared || !item || !shared.purchaseMethod || !shared.purchaseChannel || !shared.procurementForm ||
      typeof item.unitPrice !== 'number') invalid();
    const catalogId = cmd.payload.catalogRecordId || line.catalogRecordId || item.catalogRecordId;
    const catalog = catalogId ? (await this.options(actor, part.scope, part.specialty, part.sku || part.name, true))
      .find(row => row.catalogRecordId === catalogId && sameMaterial(part, row)) : undefined;
    if (catalogId && !catalog) stale();
    const request: PurchaseApplicationBatchRequest = {
      shared: {
        applicantRecordId: person.recordId, applicantOpenId: actor.openId, applicantName: person.name,
        applicantEmployeeNo: person.employeeNo, applicantPosition: person.position, applicantBuilding: person.building,
        building, specialty: part.specialty as PurchaseSpecialty, purchaseChannel: shared.purchaseChannel,
        purchaseMethod: shared.purchaseMethod, supplier: text(shared.supplier), onlineUrl: shared.onlineUrl || '',
        procurementForm: shared.procurementForm, comparisonSatisfied: shared.procurementForm === '三方比价' ? '是' : '否',
        singleReason: shared.singleReason || '', expectedDeliveryDate: text(shared.expectedDeliveryDate),
        requirementSummary: text(shared.requirementSummary, 2000), immediateOutbound: shared.immediateOutbound === true,
        notes: (shared.notes || '') + ' [维修备件 ' + part.repairId + '/' + line.id + ']',
      },
      items: [{ lineId: line.id, mode: catalog ? 'existing' : 'new', catalogRecordId: catalog?.catalogRecordId || '',
        sku: part.sku, itemName: part.name, specification: part.specification, unit: part.unit, quantity: line.quantity,
        primaryCategory: catalog?.primaryCategory || text(item.primaryCategory),
        secondaryCategory: catalog?.secondaryCategory || text(item.secondaryCategory), brand: catalog?.brand || item.brand || '',
        unitPrice: item.unitPrice, shippingFee: item.shippingFee ?? 0, discount: item.discount ?? 0, onlineUrls: item.onlineUrls }],
    };
    const attachments = files(cmd.payload.comparisonAttachments);
    const fingerprint = buildPurchaseApplicationSubmissionFingerprint(request, attachments);
    actor.current();
    committing();
    const accepted = this.applications.acceptApplications(request, attachments, undefined, 'rp-' + cmd.mutationId,
      fingerprint, request, actor.fingerprint, true);
    line.taskId = accepted.taskId;
    line.status = '采购申请同步中';
  }

  observeApplication(part: PartsRecord, line: PartsLine): Allocation | undefined {
    if (line.pending?.op !== 'purchase') return;
    const key = 'rp-' + line.pending.mutationId;
    const entry = this.tasks.findByIdentity(warehouse(part.scope), line.fingerprint!, key);
    if (!entry) return;
    if (line.taskId && entry.task.id !== line.taskId) stale();
    const task = entry.task;
    line.taskId = task.id;
    const created = task.result?.created;
    if (created?.length === 1 && created[0].lineId === line.id) {
      return attach(line, { kind: 'purchase', recordId: created[0].executionRecordId || created[0].recordId,
        quantity: line.quantity, status: '未开始（待审批）' });
    }
    if (task.status === 'failed' && task.definitelyNotWritten) {
      line.rejectedMutation = line.pending.mutationId;
      finish(line, line.pending.previous);
      line.message = '采购申请确认未写入，请核对后重新办理';
    } else if (['failed','uncertain','completed'].includes(task.status)) line.status = '采购申请待核对';
  }

  private async execution(actor: PartsActor, part: PartsRecord, line: PartsLine) {
    const id = line.documents.purchase!;
    const row = await this.reads.get('execution:' + id, () => this.gateway.getExecutionRecordAsApp(id, true), actor.readMode);
    if (row.recordId !== id || !matches(part, row, true) || capacity(row) < line.quantity) stale();
    // Preserve an earlier opt-in across restarts and delayed or contradictory mirrors.
    line.immediateOutbound = line.submittedImmediate === true || line.immediateOutbound === true || row.immediateOutbound === true
      ? true : row.immediateOutbound === false || line.submittedImmediate === false ? false : undefined;
    return row;
  }

  async canIssue(actor: PartsActor, part: PartsRecord, line: PartsLine) {
    const row = await this.execution(actor, part, line);
    if (resolvePurchaseLifecycleStage(row.status) !== 'completed') {
      line.message = '采购原单入库状态待核对，请勿重复领用';
      return false;
    }
    if (line.immediateOutbound === undefined || (line.immediateOutbound && row.immediateOutbound !== true)) {
      line.message = '原单立即领用标记待核对，请关联已有出库单';
      return false;
    }
    if (purchaseInboundImmediateOutbound(warehouse(part.scope), line.immediateOutbound)) {
      line.message = '已选择到货后立即领用，请核对并关联原出库单';
      return false;
    }
    if (line.immediateOutbound) line.message = 'A楼按原规则不自动领用，可关联已有出库单或按需申请出库';
    else delete line.message;
    return true;
  }

  async actions(actor: PartsActor, part: PartsRecord, line: PartsLine): Promise<RepairPartsOp[]> {
    const id = line.documents.purchase!;
    const row = await this.execution(actor, part, line);
    const stage = resolvePurchaseLifecycleStage(row.status);
    if (line.pending) {
      if (line.pending.previous === row.status) {
        if (line.taskId && line.pending.actor === actor.person.recordId) {
          const session = await this.session(actor);
          const result = line.pending.op === 'receive' ? await this.receipts.getReceiptTaskStatus(line.taskId, session) :
            await this.approval.getAuthorizedDecisionTaskStatus(line.taskId, actor.principal, session);
          if (result.task?.status === 'failed') line.status = '采购步骤待核对';
        }
        return [];
      }
      finish(line, row.status);
    }
    line.status = row.status;
    line.purchaseQuantity = capacity(row);
    if (stage === 'inbound') {
      if (!allowed(actor, part, 'inventory', 'confirm')) return [];
      const duties = purchaseTasks([row], await this.batches.todoAssignments(actor.openId), this.access,
        actor.principal, actor.appId, actor.openId, [part.scope], false, true);
      return duties.some(item => item.id === id && item.kind === 'inbound')
        ? (!line.preparedCatalogRecordId && !row.sku && !part.sku ? ['prepare-category','purchase-inbound'] : ['purchase-inbound']) : [];
    }
    if (['completed','unknown','terminated'].includes(stage) || !allowed(actor, part, 'purchase', 'read')) return [];
    const detail = await this.reads.get(actor.fingerprint + ':' + id, async () => this.workflow.getDetail(id, await this.session(actor)), actor.readMode);
    if (!matches(part, detail.record, true) || detail.record.recordId !== id || detail.record.status !== row.status) stale();
    const actions: RepairPartsOp[] = [];
    for (const action of detail.allowedActions) {
      if (!allowed(actor, part, 'purchase', action === 'start' ? 'create' : action)) continue;
      if (action === 'approve') actions.push('approve-purchase','reject-purchase');
      else actions.push(action === 'start' ? 'start-purchase' : action);
    }
    return actions;
  }

  async dispatch(actor: PartsActor, part: PartsRecord, line: PartsLine, cmd: PartsAct, committing: () => void) {
    if (cmd.op === 'purchase') return this.application(actor, part, line, cmd, committing);
    const id = line.documents.purchase!;
    const session = await this.session(actor);
    const { payload, op } = cmd;
    const row = await this.gateway.getExecutionRecordAsApp(id);
    if (!matches(part, row, true) || row.recordId !== id || row.status !== line.pending!.previous) stale();
    actor.current();
    if (op === 'approve-purchase' || op === 'reject-purchase') {
      committing();
      line.taskId = (await this.approval.acceptAuthorizedDecision(id, op === 'reject-purchase' ?
        { decision: 'rejected' } : { decision: 'approved', purchaseMethod: payload.purchaseMethod }, session)).taskId;
      line.status = '采购审批同步中';
    } else if (op === 'receive') {
      const uploads = { receiptPhotos: files(payload.receiptPhotos), invoices: files(payload.invoices) };
      committing();
      line.taskId = (await this.receipts.acceptReceipt(id, session, { signer: actor.person.name, signerOpenId: actor.openId,
        clientMutationId: 'rp-' + cmd.mutationId, receiptTime: payload.receiptTime ?? Date.now(), note: payload.note || '' },
      uploads)).taskId;
      line.status = '签收同步中';
    } else if (op === 'order' || op === 'start-purchase') {
      const attachments = files(payload.paymentAttachments);
      const paymentAttachmentTokens: string[] = [];
      if (attachments.length) {
        await this.workflow.assertCanUploadOrderAttachments(id, session);
        for (const file of attachments) paymentAttachmentTokens.push(await this.gateway.uploadAttachment(file, session.accessToken));
      }
      actor.current();
      if (op === 'order' && (typeof payload.actualQuantity !== 'number' || typeof payload.actualAmount !== 'number' ||
        payload.actualQuantity < line.quantity)) throw new ConflictException('下单数量、金额与备件需求不匹配');
      committing();
      const result = op === 'start-purchase' ? await this.workflow.start(id, session) :
        await this.workflow.order(id, session, { actualQuantity: payload.actualQuantity!, actualAmount: payload.actualAmount!,
          paymentAttachmentTokens, note: payload.note || '' });
      finish(line, result.detail.record.status);
    } else invalid();
  }
}
