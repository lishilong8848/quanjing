import {
  BadRequestException, ConflictException, ForbiddenException, Injectable, Logger, NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import type { AccessPrincipal } from '../../../shared/access-control.interface';
import { hasBusinessPermissionSomewhere } from '../../../shared/business-permissions';
import {
  canCancelInventoryBorrow, type InventoryBorrowCancelPreview, type InventoryBorrowCancelReceipt,
  type InventoryBorrowCancelRequest,
} from '../../../shared/inventory-borrow-cancellation';
import { BORROW_RETURN_FIELDS, hasBorrowReturnEvidence } from '../../../shared/inventory-borrow-return';
import { BORROW_FIELDS } from '../../../shared/inventory-borrow-schema';
import { WAREHOUSE_BUILDINGS } from '../../../shared/inventory-management.interface';
import { INVENTORY_MOVEMENT_NATIVE_SKU_FIELD } from '../../../shared/inventory-movement-metadata';
import { AccessConfigurationService } from '../../common/access/access-configuration.service';
import { extractDisplayText, extractNumberValue, getRecordId, type BitableRecordItem } from '../../common/feishu/bitable-direct-read';
import { borrowReturnOperationKeys, validBorrowReturnRow } from './inventory-borrow-return.service';
import { borrowLedgerSpecialty, InventoryBorrowService } from './inventory-borrow.service';
import { readInventoryLedgerSpecialty } from './inventory-inbound-catalog.rules';
import { InventoryBorrowStore, type BorrowCancellation, type BorrowPlan } from './inventory-borrow.store';
import { buildStableInventoryMutationFingerprint as fingerprint } from './inventory-idempotency-fingerprint';
import { parseDeterministicDateTime, readBorrowRecordTerms } from './inventory-management.mapper';
import { InventoryManagementService } from './inventory-management.service';
import { InventoryMovementOperationCoordinator } from './inventory-movement-operation-coordinator';
import {
  InventoryWorkflowGateway, InventoryWorkflowRecordDefinitelyNotDeletedError, InventoryWorkflowRecordStillVisibleAfterDeleteError,
} from './inventory-workflow.gateway';

const tableName = '借调填写';
type Scope = Pick<BorrowCancellation, 'building' | 'destinationBuilding' | 'specialty'>;
type Snapshot = Omit<BorrowCancellation, 'clientMutationId' | 'owner' | 'requestedAt' | 'completedAt'>;
type Source = Awaited<ReturnType<InventoryBorrowService['borrowSource']>>;
const sourceIdentity = (s: Source) => fingerprint([s.appToken, s.borrow, s.inventory]);
const revisionFor = (source: string, row: BitableRecordItem, plan?: BorrowPlan) =>
  fingerprint([source, getRecordId(row), row.fields || {}, plan?.key, plan?.returnHistory?.at(-1)?.next.revision]);
const uncertain = () => new ServiceUnavailableException({
  code: 'BORROW_CANCEL_UNVERIFIED', message: '撤销结果待核对，请保留原请求编号，一分钟后重新打开撤销对话框核对',
});
// After an uncertain transport outcome, require two matching reads at least a minute apart.
const mayResume = (entry: BorrowCancellation) => !entry.acknowledged && (entry.attempts === 0 ||
  (entry.firstPresentAt !== undefined && Date.now() - entry.firstPresentAt >= 60_000));

function asPreview(snapshot: Snapshot, status: InventoryBorrowCancelPreview['status']): InventoryBorrowCancelPreview {
  const { recordId, revision, building, destinationBuilding, quantity, stockWillReverse } = snapshot;
  return { recordId, revision, building, destinationBuilding, quantity, stockWillReverse, status };
}

@Injectable()
export class InventoryBorrowCancellationService {
  private readonly logger = new Logger(InventoryBorrowCancellationService.name);
  constructor(
    private readonly store: InventoryBorrowStore,
    private readonly borrows: InventoryBorrowService,
    private readonly gateway: InventoryWorkflowGateway,
    private readonly coordinator: InventoryMovementOperationCoordinator,
    private readonly access: AccessConfigurationService,
    private readonly management: InventoryManagementService,
  ) {}

  private authorize(principal: AccessPrincipal, scope?: Scope) {
    const current = principal.accountId && !principal.requiresPasswordChange && !principal.impersonation
      ? this.access.currentPrincipal(principal.accountId, principal.authorizationVersion) : undefined;
    if (!current || current.accountId !== principal.accountId || current.requiresPasswordChange || current.impersonation ||
        !(scope ? canCancelInventoryBorrow(current, scope) : hasBusinessPermissionSomewhere(current, { module: 'inventory', action: 'delete' })))
      throw new ForbiddenException('撤销借调需要本人具有对应专业和双方楼栋的库存删除权限');
  }

  private async locked<T>(recordId: string, work: (plan?: BorrowPlan) => Promise<T>) {
    if (!/^rec[A-Za-z0-9_-]{1,125}$/.test(recordId)) throw new BadRequestException('借调记录标识无效');
    const known = await this.store.getByBorrowRecord(recordId);
    return this.coordinator.run([
      'movement:borrow:' + recordId, ...(known ? borrowReturnOperationKeys(known) : []),
    ], async () => {
      const plan = await this.store.getByBorrowRecord(recordId);
      if (plan?.key !== known?.key) throw new ConflictException('原借调入账状态已变化，请刷新');
      return work(plan);
    });
  }

  private async snapshot(recordId: string, plan: BorrowPlan | undefined, principal: AccessPrincipal) {
    if (plan) this.authorize(principal, { ...plan.request, specialty: plan.specialty });
    const source = plan ? await this.borrows.returnSource(plan) : await this.borrows.borrowSource();
    const row = await this.gateway.tryGetRecord(source.appToken, source.borrow, recordId, tableName);
    if (!row || getRecordId(row) !== recordId) throw new NotFoundException('未找到原借调记录');
    const fields = row.fields || {};
    const from = extractDisplayText(fields['借出楼栋']).trim(), terms = readBorrowRecordTerms(fields);
    const building = WAREHOUSE_BUILDINGS.find(b => b === from);
    const destinationBuilding = WAREHOUSE_BUILDINGS.find(b => b === terms.destinationBuilding);
    if (!building || !destinationBuilding || building === destinationBuilding)
      throw new ConflictException('借调双方楼栋缺失或冲突，请先核对原单');
    const recordedDevice = borrowLedgerSpecialty(row);
    const specialty = plan?.specialty || recordedDevice;
    const scope = { building, destinationBuilding, specialty };
    this.authorize(principal, scope);
    const quantity = extractNumberValue(fields['借调数量']);
    if (quantity === null || !Number.isSafeInteger(quantity) || quantity <= 0)
      throw new ConflictException('借调数量缺失或无效，请先核对原单');
    let stockWillReverse = false;
    if (plan) {
      // Older select fields can contain the short label for a device recorded as text in the ledger.
      const shortLabel = readInventoryLedgerSpecialty({ record_id: '', fields: { 所属设备: plan.specialty } });
      if (plan.pendingReturn || !validBorrowReturnRow(row, plan) ||
          (recordedDevice && recordedDevice !== plan.specialty && recordedDevice !== shortLabel) ||
          (plan.ledgerFields && extractDisplayText(fields[INVENTORY_MOVEMENT_NATIVE_SKU_FIELD]).trim().toUpperCase() !== plan.request.sku) ||
          terms.destinationBuilding !== plan.request.destinationBuilding)
        throw new ConflictException('借调或归还凭证与原单不一致，请先核对');
      stockWillReverse = plan.returnHistory?.at(-1)?.next.stage !== 'completed';
      await this.borrows.verifyReturnStock(plan, stockWillReverse ? 'before' : 'after', true);
    } else {
      this.checkHistorical(row, terms.status);
      await this.borrows.verifyUnboundBorrowFormula(source);
    }
    const revision = revisionFor(sourceIdentity(source), row, plan);
    const snapshot: Snapshot = { ...scope, quantity, recordId, revision, stockWillReverse, source: sourceIdentity(source),
      sku: plan?.request.sku || '', ...(plan ? { planKey: plan.key, returnRevision: plan.returnHistory?.at(-1)?.next.revision } : {}) };
    return { snapshot, source };
  }

  private checkHistorical(row: BitableRecordItem, status: string) {
    const fields = row.fields || {};
    const returned = parseDeterministicDateTime(fields[BORROW_RETURN_FIELDS.returnedAt]);
    const confirmed = parseDeterministicDateTime(fields[BORROW_RETURN_FIELDS.confirmedAt]);
    const hasBinding = [BORROW_FIELDS.sourceId, BORROW_FIELDS.destinationId, BORROW_FIELDS.mutation, BORROW_FIELDS.fingerprint]
      .some(name => extractDisplayText(fields[name]).trim());
    if (hasBinding || hasBorrowReturnEvidence(fields[BORROW_RETURN_FIELDS.evidence]) || status !== '已归还' ||
        extractDisplayText(fields['物品状态']).trim() !== '已归还' || !returned || !confirmed || confirmed < returned)
      throw new ConflictException('历史借调缺少可核对的原入账凭证或完整归还记录，无法确认撤销对库存的影响');
  }

  async preview(recordId: string, principal: AccessPrincipal): Promise<InventoryBorrowCancelPreview> {
    this.authorize(principal);
    return this.locked(recordId, async plan => {
      const entry = await this.store.getCancellation(recordId);
      if (entry) {
        this.authorize(principal, entry);
        if (entry.completedAt || await this.reconcile(entry, plan)) return asPreview(entry, 'cancelled');
        if (entry.owner !== principal.accountId || !mayResume(entry)) throw uncertain();
        const { snapshot } = await this.snapshot(recordId, plan, principal);
        if (snapshot.revision !== entry.revision) throw new ConflictException('已受理撤销后原单已变化，请人工核对');
        this.authorize(principal, snapshot);
        return { ...asPreview(entry, 'ready'), resumeRequired: true, clientMutationId: entry.clientMutationId };
      }
      const { snapshot } = await this.snapshot(recordId, plan, principal);
      this.authorize(principal, snapshot);
      return asPreview(snapshot, 'ready');
    });
  }

  async cancel(recordId: string, input: InventoryBorrowCancelRequest, principal: AccessPrincipal): Promise<InventoryBorrowCancelReceipt> {
    this.authorize(principal);
    if (typeof input?.clientMutationId !== 'string' || !/^[A-Za-z0-9_-]{8,128}$/.test(input.clientMutationId) ||
        typeof input.revision !== 'string' || !/^[a-f0-9]{64}$/.test(input.revision) ||
        (input.resume !== undefined && typeof input.resume !== 'boolean'))
      throw new BadRequestException('撤销编号或确认版本无效');
    return this.locked(recordId, async plan => {
      const old = await this.store.getCancellation(recordId);
      if (old) {
        this.authorize(principal, old);
        if (old.clientMutationId !== input.clientMutationId || old.revision !== input.revision || old.owner !== principal.accountId)
          throw new ConflictException('原借调已有撤销申请，请打开原记录核对');
        if (old.completedAt || await this.reconcile(old, plan))
          return { recordId, status: 'cancelled', stockReversed: old.stockWillReverse };
        if (!input.resume || !mayResume(old)) throw uncertain();
      } else if (input.resume) {
        throw new ConflictException('未找到需要恢复的原撤销申请，请重新核对');
      }
      const { snapshot, source } = await this.snapshot(recordId, plan, principal);
      if (snapshot.revision !== input.revision) throw new ConflictException('原借调记录已变化，请重新核对后撤销');
      // Formula reads can take time. Bind every dispatch to the row the operator approved.
      const latest = await this.gateway.tryGetRecord(source.appToken, source.borrow, recordId, tableName);
      if (!latest || revisionFor(snapshot.source, latest, plan) !== input.revision)
        throw new ConflictException('原借调记录已变化，请重新核对后撤销');
      this.authorize(principal, snapshot);
      let entry: BorrowCancellation = old || { ...snapshot, clientMutationId: input.clientMutationId,
        owner: principal.accountId!, requestedAt: new Date().toISOString(), attempts: 0 };
      if (!old) await this.store.claimCancellation(entry);
      entry = await this.store.updateCancellation(entry, 'dispatch');
      try {
        this.authorize(principal, snapshot);
      } catch (error) {
        if (entry.attempts === 1) await this.store.settleCancellation(entry, 'rejected');
        throw error;
      }
      try {
        await this.gateway.deleteRecordAndConfirmAbsent(source.appToken, source.borrow, recordId, tableName);
        await this.store.updateCancellation(entry, 'acknowledged');
      } catch (error) {
        if (error instanceof InventoryWorkflowRecordStillVisibleAfterDeleteError) {
          await this.store.updateCancellation(entry, 'acknowledged');
        } else if (error instanceof InventoryWorkflowRecordDefinitelyNotDeletedError && entry.attempts === 1) {
          await this.store.settleCancellation(entry, 'rejected');
          throw new ConflictException('撤销请求未删除原借调，请核对后重试');
        }
        // Reply lost or inconclusive. Only a fresh absence and matching stock can complete this receipt.
      }
      if (!await this.reconcile(entry, plan)) throw uncertain();
      return { recordId, status: 'cancelled', stockReversed: entry.stockWillReverse };
    });
  }

  private async reconcile(entry: BorrowCancellation, plan?: BorrowPlan) {
    try {
      if (plan?.key !== entry.planKey || plan?.returnHistory?.at(-1)?.next.revision !== entry.returnRevision) throw uncertain();
      const source = plan ? await this.borrows.returnSource(plan) : await this.borrows.borrowSource();
      if (sourceIdentity(source) !== entry.source) throw uncertain();
      const row = await this.gateway.tryGetRecord(source.appToken, source.borrow, entry.recordId, tableName);
      if (row) {
        if (revisionFor(entry.source, row, plan) !== entry.revision) throw uncertain();
        if (!entry.firstPresentAt && !entry.acknowledged && entry.attempts !== 0)
          await this.store.updateCancellation(entry, 'present');
        return false;
      }
      if (!entry.acknowledged) await this.store.updateCancellation(entry, 'acknowledged');
      if (plan) await this.borrows.verifyReturnStock(plan, 'after');
      else await this.borrows.verifyUnboundBorrowFormula(source);
      this.gateway.invalidateRecordsCache(source.appToken, source.borrow);
      this.gateway.invalidateRecordsCache(source.appToken, source.inventory);
      this.management.invalidateCache();
      await this.store.settleCancellation(entry, 'completed');
      return true;
    } catch {
      throw uncertain();
    }
  }

  async recoverPending() {
    for (const entry of await this.store.pendingCancellations()) {
      try {
        await this.locked(entry.recordId, async plan => {
          const current = await this.store.getCancellation(entry.recordId);
          if (current && !current.completedAt) await this.reconcile(current, plan);
        });
      } catch {
        this.logger.warn('借调撤销结果待核对，将继续回读原单和双方库存');
      }
    }
  }
}
