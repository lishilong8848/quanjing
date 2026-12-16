import { ConflictException, Injectable } from '@nestjs/common';
import type { AccessPrincipal } from '../../../shared/access-control.interface';
import type { BusinessAction } from '../../../shared/business-permissions';
import { BORROW_RETURN_STAGE_LABELS } from '../../../shared/inventory-borrow-return';
import { canCancelInventoryBorrow } from '../../../shared/inventory-borrow-cancellation';
import type { InventoryMovementType, InventoryMovementItem, InventoryBorrowMovementCreateRequest,
  PurchaseInboundConfirmRequest } from '../../../shared/inventory-management.interface';
import type { RepairPartsOp, RepairPartsScope } from '../../../shared/repair-parts.interface';
import { InventoryManagementService } from '../inventory-management/inventory-management.service';
import { InventoryMovementCommandService } from '../inventory-management/inventory-movement-command.service';
import { InventoryStorageLocationService } from '../inventory-management/inventory-storage-location.service';
import { InventoryOutboundWorkflowService } from '../inventory-management/inventory-outbound-workflow.service';
import { InventoryOutboundTaskLedgerStore } from '../inventory-management/inventory-outbound-task-ledger.store';
import { InventoryInboundTaskService } from '../inventory-management/inventory-inbound-task.service';
import { InventoryInboundTaskLedgerStore } from '../inventory-management/inventory-inbound-task-ledger.store';
import { InventoryInboundPhotoService } from '../inventory-management/inventory-inbound-photo.service';
import { PurchaseInboundConfirmationService } from '../inventory-management/purchase-inbound-confirmation.service';
import { PurchaseInboundCategoryTaskService } from '../inventory-management/purchase-inbound-category-task.service';
import { PurchaseInboundCategoryTaskLedgerStore } from '../inventory-management/purchase-inbound-category-task-ledger.store';
import { InventoryBorrowService } from '../inventory-management/inventory-borrow.service';
import { InventoryBorrowStore } from '../inventory-management/inventory-borrow.store';
import { InventoryBorrowReturnService } from '../inventory-management/inventory-borrow-return.service';
import { InventoryBorrowCancellationService } from '../inventory-management/inventory-borrow-cancellation.service';
import { assertInventoryMovementScope, assertPurchaseInboundScope, scopeInventoryMovementOptionsQuery,
  scopeInventoryMovementsQuery, scopePendingPurchaseInbounds, scopeStorageLocationQuery } from '../inventory-management/inventory-access-policy';
import { purchaseOriginKey } from '../inventory-management/inventory-management.mapper';
import { InventoryOutboundApprovalStore } from '../inventory-outbound-approval/inventory-outbound-approval.store';
import { InventoryOutboundApprovalService } from '../inventory-outbound-approval/inventory-outbound-approval.service';
import { PartsReads } from './repair-parts.reads';
import { allowed, invalid, recordId, warehouse, type PartsActor } from './repair-parts.access';
import { assertMatchingPart, attach, files, finish, sameMaterial, text, type Document, type PartsAct } from './repair-parts.model';
import { hash, stale, type Allocation, type PartsRecord, type PartsLine } from './repair-parts.store';

const principal = (actor: PartsActor, action: BusinessAction): AccessPrincipal =>
  ({ ...actor.principal, permissionContext: { module: 'inventory', action } });

@Injectable()
export class RepairPartsInventory {
  private readonly reads = new PartsReads();
  constructor(private readonly inventory: InventoryManagementService,
    private readonly movements: InventoryMovementCommandService, private readonly storage: InventoryStorageLocationService,
    private readonly outbound: InventoryOutboundWorkflowService, private readonly outboundTasks: InventoryOutboundTaskLedgerStore,
    private readonly approvals: InventoryOutboundApprovalService, private readonly decisions: InventoryOutboundApprovalStore,
    private readonly inbound: InventoryInboundTaskService, private readonly inboundTasks: InventoryInboundTaskLedgerStore,
    private readonly photos: InventoryInboundPhotoService, private readonly purchases: PurchaseInboundConfirmationService,
    private readonly categories: PurchaseInboundCategoryTaskService, private readonly categoryTasks: PurchaseInboundCategoryTaskLedgerStore,
    private readonly borrows: InventoryBorrowService, private readonly borrowStore: InventoryBorrowStore,
    private readonly returns: InventoryBorrowReturnService, private readonly cancellations: InventoryBorrowCancellationService) {}

  async options(actor: PartsActor, scope: RepairPartsScope, specialty: string, type: InventoryMovementType, query: string, refresh = false) {
    const user = principal(actor, type === 'borrow' ? 'borrow' : 'read');
    const building = warehouse(scope);
    const rows = await this.movements.getOptions(scopeInventoryMovementOptionsQuery(user,
      { type, building, query, limit: 100, refresh }), user);
    return rows.filter(row => row.building === building && !!row.specialty && (!specialty || row.specialty === specialty) &&
      allowed(actor, { scope, specialty: row.specialty }, 'inventory', type === 'borrow' ? 'borrow' : 'read'));
  }

  async locations(actor: PartsActor, scope: RepairPartsScope) {
    const user = principal(actor, 'create');
    const items = await this.storage.list(scopeStorageLocationQuery(user, { building: warehouse(scope), limit: 100 }));
    return items.filter(row => row.building === warehouse(scope)).map(({ recordId, name }) => ({ recordId, name }));
  }

  private async select(actor: PartsActor, part: PartsRecord, line: PartsLine, cmd: PartsAct, type: InventoryMovementType) {
    const scope = type === 'borrow' ? line.sourceScope! : part.scope;
    const query = line.generatedSku || part.sku || part.name;
    const items = await this.options(actor, scope, part.specialty, type, query, true);
    const original = !line.documents.borrow && !line.documents.purchase && !line.documents.inbound;
    const catalog = cmd.payload.catalogRecordId || (original ? line.catalogRecordId : undefined);
    const inventory = cmd.payload.inventoryRecordId || (original ? line.inventoryRecordId : undefined);
    const matches = items.filter(row => sameMaterial(part, row, scope) && (!catalog || row.catalogRecordId === catalog) &&
      (!inventory || row.inventoryRecordId === inventory) && (!line.generatedSku || row.sku === line.generatedSku));
    const row = matches[0];
    if (matches.length !== 1 || row.stockConsistencyError || !recordId(row.inventoryRecordId) ||
      !recordId(row.catalogRecordId)) throw new ConflictException('未找到唯一匹配的库存物料，请重新选择');
    if (type !== 'inbound' && !(row.availableQuantity >= line.quantity)) throw new ConflictException('当前可用库存不足');
    return row;
  }

  private async rows(actor: PartsActor, part: PartsRecord, line: PartsLine, type: InventoryMovementType, trace?: string) {
    const source = type === 'borrow' ? line.sourceScope! : part.scope;
    const user = principal(actor, 'read');
    const query = scopeInventoryMovementsQuery(user, { type, building: warehouse(source),
      search: trace || line.generatedSku || part.sku || part.name, pageSize: 100 });
    const matches: InventoryMovementItem[] = [];
    for (let page = 1; ; page++) {
      const res = await this.inventory.getMovements({ ...query, page }, page === 1, user);
      matches.push(...res.items.filter(row => row.type === type && recordId(row.recordId) &&
        sameMaterial(part, row, source) && (!line.generatedSku || line.generatedSku === row.sku) &&
        Number.isSafeInteger(row.quantity) && row.quantity > 0 &&
        (type !== 'borrow' || row.destinationBuilding === warehouse(part.scope))));
      if (page >= res.totalPages) break;
    }
    return matches;
  }

  async candidates(actor: PartsActor, part: PartsRecord, line: PartsLine, type: InventoryMovementType): Promise<Document[]> {
    const rows = await this.rows(actor, part, line, type);
    return rows.filter(row => {
      if (type === 'outbound') return !row.clientMutationId?.startsWith('rp-') &&
        (row.status === '已出库' && !!row.occurredAt || ['待审批','待库房确认'].includes(row.status));
      if (type === 'borrow') return ['无需归还','借调中','未归还','待归还','逾期未归还'].includes(row.status);
      return ['已入库','是','已添加'].includes(row.status);
    }).map(row => ({ kind: type, recordId: row.recordId, quantity: row.quantity, status: row.status, sku: row.sku,
      label: [row.sku, row.name, row.status, row.occurredAt, row.recordId].filter(Boolean).join(' · ') }));
  }

  private async approval(actor: PartsActor, part: PartsRecord, line: PartsLine) {
    const id = line.documents.outbound!;
    const entries = (await this.reads.get('approvals', () => this.decisions.listEntries(), actor.readMode)).filter(e => e.snapshot.recordId === id)
      .sort((a, b) => b.snapshot.version - a.snapshot.version);
    const entry = entries[0];
    if (!entry || entry.personnelHandover || entry.registration.status !== 'ready') return;
    const s = entry.snapshot;
    if (s.building !== warehouse(part.scope) || s.sku !== (line.generatedSku || part.sku) ||
      s.quantity < line.quantity || s.itemName !== part.name || s.specification !== part.specification || s.unit !== part.unit) stale();
    const card = entry.approvalCards.find(c => c.recipientOpenId === actor.openId && c.status === 'completed' && c.messageId);
    return { entry, messageId: card?.messageId };
  }

  async outboundActions(actor: PartsActor, part: PartsRecord, line: PartsLine): Promise<RepairPartsOp[]> {
    const found = await this.approval(actor, part, line);
    const canConfirm = allowed(actor, part, 'inventory', 'confirm');
    if (found) {
      const { entry, messageId } = found;
      line.outboundVersion = entry.snapshot.version;
      if (entry.decision) {
        const complete = entry.baseSync?.status === 'completed';
        const approved = entry.decision.action === 'approve';
        line.status = approved ? (complete ? '已出库' : '审批通过，出库同步中') : (complete ? '已驳回' : '驳回同步中');
        line.used = approved && complete ? line.quantity : 0;
      } else {
        line.status = '待审批';
        if (canConfirm && messageId && entry.snapshot.approvers.some(p => p.openId === actor.openId) &&
          (await this.reads.get('approvals:' + actor.openId, () => this.approvals.personalApprovals(actor.openId), actor.readMode))
            .some(p => p.id === entry.snapshot.recordId + ':' + entry.snapshot.version))
          return ['approve-outbound', 'reject-outbound'];
      }
    } else if (!line.used && allowed(actor, part, 'inventory', 'read')) {
      const rows = await this.rows(actor, part, line, 'outbound');
      const current = rows.filter(row => row.recordId === line.documents.outbound);
      if (current.length !== 1 || current[0].quantity < line.quantity) stale();
      line.status = current[0].status;
      if (line.status === '已出库' && current[0].occurredAt) line.used = line.quantity;
      if (line.status === '待库房确认' && canConfirm) return ['confirm-outbound'];
    }
    return [];
  }

  async borrowActions(actor: PartsActor, part: PartsRecord, line: PartsLine): Promise<RepairPartsOp[]> {
    const id = line.documents.borrow!;
    const actions: RepairPartsOp[] = [];
    const from = warehouse(line.sourceScope!), to = warehouse(part.scope);
    if ((await this.borrowStore.getCancellation(id))?.completedAt) { finish(line, '已撤销'); return []; }
    const user = principal(actor, 'borrow');
    if (allowed(actor, part, 'inventory', 'borrow') || allowed(actor, { ...part, scope: line.sourceScope! }, 'inventory', 'borrow')) {
      const info = await this.returns.getDetail(id, user);
      if (info.sourceBuilding !== from || info.destinationBuilding !== to || info.sku !== (line.generatedSku || part.sku) ||
          info.quantity < line.quantity || info.unit !== part.unit) stale();
      line.revision = info.revision;
      line.status = BORROW_RETURN_STAGE_LABELS[info.stage];
      line.returnStatus = line.status;
      if (info.quantity === line.quantity) actions.push(...info.actions);
    }
    if (canCancelInventoryBorrow(actor.principal, { building: from, destinationBuilding: to, specialty: part.specialty }) &&
        !line.documents.outbound && line.status !== '双方已确认归还') {
      try {
        const preview = await this.cancellations.preview(id, principal(actor, 'delete'));
        if (preview.status === 'cancelled') { finish(line, '已撤销'); return []; }
        if (!preview.resumeRequired && preview.building === from && preview.destinationBuilding === to && preview.quantity === line.quantity) {
          line.cancelRevision = preview.revision;
          actions.push('cancel-borrow');
        }
      } catch { /* Cancellation requires additional reversal evidence. Return actions remain independent. */ }
    }
    return actions;
  }

  private async decide(actor: PartsActor, part: PartsRecord, line: PartsLine, cmd: PartsAct, committing: () => void) {
    const found = await this.approval(actor, part, line);
    if (!found?.messageId || found.entry.decision || found.entry.snapshot.version !== line.outboundVersion) stale();
    const reject = cmd.op === 'reject-outbound';
    const reason = reject ? text(cmd.payload.reason, 500) : '';
    if (reject && Array.from(reason).length < 2) invalid();
    actor.current();
    // Reuse the recipient's registered delivery and the same atomic claim as a card click.
    committing();
    await this.decisions.claimDecision({ recordId: line.documents.outbound!, version: line.outboundVersion!,
      actorOpenId: actor.openId, messageId: found.messageId, eventId: 'repair-' + cmd.mutationId,
      action: reject ? 'reject' : 'approve', reason });
    finish(line, reject ? '驳回同步中' : '审批通过，出库同步中');
  }

  async dispatch(actor: PartsActor, part: PartsRecord, line: PartsLine, cmd: PartsAct, committing: () => void): Promise<Allocation | undefined> {
    const { op, payload } = cmd;
    const clientMutationId = 'rp-' + cmd.mutationId;
    const building = warehouse(part.scope);
    const occurredAt = payload.occurredAt || new Date(line.pending!.startedAt).toISOString();
    if (typeof occurredAt !== 'string' || !Number.isFinite(Date.parse(occurredAt))) invalid();
    const reason = text(payload.reason || '维修备件领用', 1700) + ' [' + part.repairId + '/' + line.id + ']';
    const common = { clientMutationId, quantity: line.quantity, building, occurredAt, applicantOpenId: actor.openId, reason };
    if (op === 'approve-outbound' || op === 'reject-outbound') {
      await this.decide(actor, part, line, cmd, committing);
    } else if (op === 'confirm-outbound') {
      actor.current();
      committing();
      const response = await this.outbound.confirm(line.documents.outbound!, { clientMutationId }, principal(actor, 'confirm'));
      if (response.recordId !== line.documents.outbound || response.movement.status !== '已出库') stale();
      finish(line, '已出库');
      line.used = line.quantity;
    } else if (op === 'outbound') {
      const item = await this.select(actor, part, line, cmd, 'outbound');
      const user = principal(actor, 'create');
      const request = { ...common, type: 'outbound' as const, catalogRecordId: item.catalogRecordId, sku: item.sku };
      assertInventoryMovementScope(user, request);
      actor.current();
      committing();
      const result = await this.outbound.acceptPending(request, user, actor.fingerprint);
      line.taskId = result.taskId;
      line.generatedSku = item.sku;
      line.status = '出库申请同步中';
    } else if (op === 'borrow') {
      const item = await this.select(actor, part, line, cmd, 'borrow');
      const user = principal(actor, 'borrow');
      const request: InventoryBorrowMovementCreateRequest = { ...common, type: 'borrow', building: warehouse(line.sourceScope!),
        destinationBuilding: building, catalogRecordId: item.catalogRecordId, inventoryRecordId: item.inventoryRecordId,
        sku: item.sku, operatorOpenId: actor.openId, requiresReturn: payload.requiresReturn ?? true,
        expectedReturnAt: payload.expectedReturnAt };
      assertInventoryMovementScope(user, request);
      actor.current();
      committing();
      const result = await this.borrows.create(request, user, actor.fingerprint);
      line.generatedSku = item.sku;
      return attach(line, { kind: 'borrow', recordId: result.recordId, quantity: line.quantity,
        status: request.requiresReturn ? '待借入方归还' : '无需归还' });
    } else if (op === 'cancel-borrow') {
      if (!line.cancelRevision || payload.revision !== line.cancelRevision) stale();
      actor.current();
      committing();
      await this.cancellations.cancel(line.documents.borrow!, { clientMutationId, revision: line.cancelRevision }, principal(actor, 'delete'));
      finish(line, '已撤销');
    } else if (op === 'report-return' || op === 'extend' || op === 'confirm-receipt') {
      if (!line.revision || payload.revision !== line.revision) stale();
      actor.current();
      committing();
      const result = await this.returns.apply(line.documents.borrow!, { clientMutationId, revision: line.revision, action: op,
        ...(op === 'extend' ? { expectedReturnAt: payload.expectedReturnAt } : {}),
        ...(op === 'report-return' ? { returnedAt: payload.returnedAt } : {}) }, principal(actor, 'borrow'));
      line.revision = result.revision;
      finish(line, BORROW_RETURN_STAGE_LABELS[result.stage]);
    } else if (op === 'inbound' || op === 'purchase-inbound' || op === 'prepare-category') {
      const user = principal(actor, op === 'inbound' ? 'create' : 'confirm');
      const newItem = payload.newItem && { name: part.name, specification: part.specification, unit: part.unit,
        specialty: part.specialty, primaryCategory: text(payload.newItem.primaryCategory),
        secondaryCategory: text(payload.newItem.secondaryCategory), location: text(payload.newItem.location),
        locationRecordId: text(payload.newItem.locationRecordId) };
      const uploads = files(payload.inboundPhotos);
      actor.current();
      const photoIds = uploads.length ? (await this.photos.stage(user, building, clientMutationId, uploads)).photos.map(p => p.id) : [];
      if (op === 'inbound') {
        if (newItem && part.sku) invalid();
        const item = newItem ? undefined : await this.select(actor, part, line, cmd, 'inbound');
        const request = { type: 'inbound' as const, ...common, photoIds, operatorOpenId: actor.openId };
        actor.current();
        committing();
        const result = await this.inbound.acceptManual(newItem ? { ...request, mode: 'new', newItem } :
          { ...request, mode: 'existing', catalogRecordId: item!.catalogRecordId, sku: item!.sku }, user, actor.fingerprint);
        line.taskId = result.taskId;
      } else {
        const executionRecordId = line.documents.purchase!;
        const pending = scopePendingPurchaseInbounds(user, await this.purchases.listPending(true)).items
          .filter(row => row.executionRecordId === executionRecordId);
        if (pending.length !== 1 || pending[0].quantity < line.quantity) stale();
        const row = pending[0];
        assertMatchingPart(part, { ...row, name: row.itemName, sku: row.sku || part.sku });
        if (payload.responsibilityGeneration !== undefined && payload.responsibilityGeneration !== row.responsibilityGeneration) stale();
        const base = { building, executionRecordId, quantity: row.quantity, clientMutationId, occurredAt };
        if (op === 'prepare-category') {
          if (!newItem || row.mode === 'existing' || row.preparedCategory) invalid();
          const request = { ...base, newItem: { ...newItem, brand: row.brand } };
          actor.current();
          committing();
          line.taskId = (await this.categories.accept(request, user, actor.fingerprint)).taskId;
          line.status = '类别准备中';
          return;
        }
        const prepared = row.preparedCategory;
        let request: PurchaseInboundConfirmRequest;
        if (prepared) {
          if (payload.generatedSku && prepared.sku !== payload.generatedSku ||
            payload.preparedCatalogRecordId && prepared.catalogRecordId !== payload.preparedCatalogRecordId ||
            prepared.quantity !== row.quantity || prepared.building !== building || prepared.newItem.name !== part.name ||
            prepared.newItem.specialty !== part.specialty || prepared.newItem.specification !== part.specification) stale();
          request = { ...base, occurredAt: prepared.occurredAt, mode: 'new', preparedCatalogRecordId: prepared.catalogRecordId,
            generatedSku: prepared.sku, newItem: prepared.newItem };
        } else {
          const item = await this.select(actor, part, line, cmd, 'inbound');
          request = { ...base, mode: 'existing', catalogRecordId: item.catalogRecordId, sku: item.sku };
        }
        if (row.responsibilityGeneration !== undefined) request.responsibilityGeneration = row.responsibilityGeneration;
        request.photoIds = photoIds;
        actor.current();
        committing();
        line.taskId = (await this.inbound.acceptPurchase(assertPurchaseInboundScope(user, request, pending), user, actor.fingerprint)).taskId;
      }
      line.status = '入库同步中';
    } else invalid();
  }

  async observe(part: PartsRecord, line: PartsLine): Promise<Allocation | undefined> {
    const op = line.pending?.op;
    if (!op) return;
    const mutation = 'rp-' + line.pending!.mutationId;
    if (op === 'outbound') {
      const entry = await this.outboundTasks.findByMutationId(mutation);
      if (!entry) return;
      if (entry.principalFingerprint !== line.fingerprint || entry.building !== warehouse(part.scope) ||
          entry.request.quantity !== line.quantity || line.taskId && entry.task.id !== line.taskId) stale();
      const { task } = entry;
      line.taskId = task.id;
      if (task.status === 'completed') {
        const { movement, recordId } = task.result;
        if (movement.recordId !== recordId || movement.sku !== entry.request.sku ||
          movement.building !== entry.building || movement.quantity !== line.quantity) stale();
        line.generatedSku = movement.sku;
        return attach(line, { kind: 'outbound', recordId, quantity: movement.quantity, status: movement.status });
      }
      if (task.status === 'uncertain') line.status = '出库待核对';
      if (task.status === 'failed' && task.definitelyNotWritten) this.notWritten(line);
    } else if (op === 'inbound' || op === 'purchase-inbound') {
      const entry = await this.inboundTasks.findInboundByMutationId(mutation);
      if (!entry) return;
      const { task, request } = entry;
      if (entry.principalFingerprint !== line.fingerprint || request.building !== warehouse(part.scope) ||
        line.taskId && line.taskId !== task.id || request.quantity < line.quantity ||
        (op === 'purchase-inbound' && (!('executionRecordId' in request) || request.executionRecordId !== line.documents.purchase))) stale();
      line.taskId = task.id;
      if (task.status === 'completed') {
        const result = task.result;
        const id = 'inboundRecordId' in result ? result.inboundRecordId : result.recordId;
        if (result.movement?.sku) line.generatedSku = result.movement.sku;
        return attach(line, { kind: 'inbound', recordId: id, quantity: request.quantity, status: '已入库' });
      }
      if (task.status === 'failed' && task.definitelyNotWritten) this.notWritten(line);
    } else if (op === 'prepare-category' && line.taskId) {
      const entry = await this.categoryTasks.findByTaskId(line.taskId);
      if (!entry || entry.principalFingerprint !== line.fingerprint || entry.request.clientMutationId !== mutation ||
        entry.request.executionRecordId !== line.documents.purchase) stale();
      if (entry.task.status === 'completed') {
        line.preparedCatalogRecordId = entry.task.result.catalogRecordId;
        line.generatedSku = entry.task.result.sku;
        finish(line, '物品签收（待入库）');
      } else if (entry.task.status === 'failed') this.notWritten(line);
    } else if (op === 'borrow') {
      const plan = await this.borrowStore.get(hash(mutation));
      if (!plan?.completed) return;
      const result = plan.completed;
      if (result.quantity !== line.quantity || result.building !== warehouse(line.sourceScope!) ||
        result.destinationBuilding !== warehouse(part.scope) || part.sku && result.sku !== part.sku || result.unit !== part.unit) stale();
      line.generatedSku = result.sku;
      return attach(line, { kind: 'borrow', recordId: result.recordId, quantity: result.quantity,
        status: result.requiresReturn ? '待借入方归还' : '无需归还' });
    } else if (op === 'cancel-borrow') {
      if ((await this.borrowStore.getCancellation(line.documents.borrow!))?.completedAt) finish(line, '已撤销');
    } else if (op === 'extend' || op === 'report-return' || op === 'confirm-receipt') {
      const plan = await this.borrowStore.getByBorrowRecord(line.documents.borrow!);
      const state = plan?.returnHistory?.find(item => item.id === mutation)?.next;
      if (state) finish(line, BORROW_RETURN_STAGE_LABELS[state.stage]);
    }
  }

  private notWritten(line: PartsLine) {
    line.rejectedMutation = line.pending!.mutationId;
    finish(line, line.pending!.previous);
    line.message = '原任务已确认未写入，请核对后重新办理';
  }

  async findPurchaseInbound(actor: PartsActor, part: PartsRecord, line: PartsLine) {
    const key = purchaseOriginKey(line.documents.purchase!);
    if (!key || !allowed(actor, part, 'inventory', 'read')) return;
    const rows = await this.rows(actor, part, line, 'inbound', key);
    if (rows.length !== 1 || rows[0].purchaseTraceKey !== key || rows[0].sourceKind !== 'purchase' ||
      !['已入库','是','已添加'].includes(rows[0].status)) return;
    line.generatedSku = rows[0].sku;
    return attach(line, { kind: 'inbound', recordId: rows[0].recordId, quantity: rows[0].quantity, status: '已入库' });
  }
}
