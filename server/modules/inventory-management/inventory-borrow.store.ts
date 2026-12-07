import {
  ConflictException,
  Inject,
  Injectable,
  Optional,
} from '@nestjs/common';
import { dirname, join, resolve } from 'node:path';
import type { AccessPrincipal } from '../../../shared/access-control.interface';
import type {
  BorrowReturnEvidenceHeader,
  InventoryBorrowReturnAction,
} from '../../../shared/inventory-borrow-return';
import type {
  InventoryBorrowMovementCreateRequest,
  WarehouseBuilding,
} from '../../../shared/inventory-management.interface';
import { PurchaseInboundCategoryTaskLedgerStore } from './purchase-inbound-category-task-ledger.store';

export interface InventoryBorrowReceipt {
  clientMutationId: string;
  recordId: string;
  building: WarehouseBuilding;
  destinationBuilding: WarehouseBuilding;
  sku: string;
  itemName: string;
  unit: string;
  quantity: number;
  requiresReturn: boolean;
  expectedReturnAt: string | null;
  completedAt: string;
  createdDestinationInventory: boolean;
}

export type BorrowStep = 'catalog' | 'inventory' | 'borrow';
export interface BorrowCancellation {
  recordId: string;
  revision: string;
  clientMutationId: string;
  owner: string;
  source: string;
  planKey?: string;
  returnRevision?: string;
  building: WarehouseBuilding;
  destinationBuilding: WarehouseBuilding;
  specialty: string;
  sku: string;
  quantity: number;
  stockWillReverse: boolean;
  requestedAt: string;
  attempts?: number;
  acknowledged?: boolean;
  firstPresentAt?: number;
  completedAt?: string;
}
export interface BorrowReturnState extends BorrowReturnEvidenceHeader {
  expectedReturnAt: string;
  returnedAt: string | null;
  confirmedAt: string | null;
  reportedBy?: string;
  reportedByOpenId?: string;
  confirmedBy?: string;
  confirmedByOpenId?: string;
  sourceInventoryId: string;
  destinationInventoryId: string;
}
export interface BorrowReturnCommand {
  id: string;
  owner: string;
  fingerprint: string;
  action: InventoryBorrowReturnAction;
  side: 'source' | 'destination';
  actorOpenId: string;
  actorName: string;
  requestedAt: string;
  fromRevision: string;
  quantity?: number;
  next: BorrowReturnState;
}
export type InventoryBorrowReturnNoticeItem = InventoryBorrowReceipt &
  Pick<
    BorrowReturnState,
    | 'stage'
    | 'revision'
    | 'returnedAt'
    | 'confirmedAt'
    | 'reportedBy'
    | 'confirmedBy'
  >;
interface BorrowPlanBase {
  key: string;
  fingerprint: string;
  owner: string;
  authorization: Pick<
    AccessPrincipal,
    | 'accountId'
    | 'authorizationVersion'
    | 'role'
    | 'purchaseBuilding'
    | 'specialties'
    | 'buildings'
    | 'impersonation'
  >;
  source: string;
  request: InventoryBorrowMovementCreateRequest & {
    clientMutationId: string;
    destinationBuilding: WarehouseBuilding;
    requiresReturn: boolean;
  };
  itemName: string;
  unit: string;
  specialty: string;
  movementItemFields?: Record<string, string | string[]>;
  sourceLocation?: string;
  sourceInventoryId: string;
  createdDestinationInventory: boolean;
  records: Partial<Record<BorrowStep, string>>;
  inDoubt?: BorrowStep;
  inDoubtSince?: number;
  failed?: string;
  attempts?: number;
  nextAttemptAt?: number;
  completed?: InventoryBorrowReceipt;
  pendingReturn?: BorrowReturnCommand;
  returnHistory?: BorrowReturnCommand[];
}

export type BorrowPlan = BorrowPlanBase & (
  | { ledgerFields: Record<string, string | number>; legacySource?: string; catalogFields?: never }
  | { ledgerFields?: never; legacySource?: never; catalogFields: Record<string, string | number> }
);

export function inventoryBorrowLedgerPath(): string {
  if (process.env.INVENTORY_BORROW_LEDGER_PATH)
    return resolve(process.env.INVENTORY_BORROW_LEDGER_PATH);
  const directory = process.env.INVENTORY_MOVEMENT_DELETION_TASK_LEDGER_PATH
    ? dirname(resolve(process.env.INVENTORY_MOVEMENT_DELETION_TASK_LEDGER_PATH))
    : join(process.cwd(), '.runtime');
  return join(directory, 'inventory-borrow-ledger.json');
}

/** A separate journal, using the same atomic file writes and process lock as inbound tasks. */
@Injectable()
export class InventoryBorrowStore extends PurchaseInboundCategoryTaskLedgerStore {
  private readonly returnListeners = new Set<
    (item: InventoryBorrowReturnNoticeItem) => void
  >();
  private readonly completionListeners = new Set<
    (receipt: InventoryBorrowReceipt) => void
  >();
  constructor(
    @Optional() @Inject('INVENTORY_BORROW_LEDGER_PATH') file?: string,
  ) {
    super(file || inventoryBorrowLedgerPath());
  }
  private commands<T>(
    change: (plans: Record<string, BorrowPlan>, cancellations: Record<string, BorrowCancellation>) => {
      changed: boolean;
      result: T;
    },
  ) {
    return this.transactLedger((ledger) => {
      ledger.extensions ??= {};
      const plans = (ledger.extensions.borrow ??= {}) as Record<
        string,
        BorrowPlan
      >;
      const cancellations = (ledger.extensions.borrowCancellations ??= {}) as Record<string, BorrowCancellation>;
      return change(plans, cancellations);
    });
  }
  get(key: string): Promise<BorrowPlan | undefined> {
    return this.commands((plans) => ({ changed: false, result: plans[key] }));
  }
  getCancellation(recordId: string) {
    return this.commands((_, cancellations) => ({ changed: false, result: cancellations[recordId] as BorrowCancellation | undefined }));
  }
  claimCancellation(entry: BorrowCancellation) {
    return this.commands((plans, cancellations) => {
      if (cancellations[entry.recordId] || Object.values(cancellations).some(c => c.clientMutationId === entry.clientMutationId))
        throw new ConflictException('撤销编号或原借调已被受理，请核对原请求');
      if (entry.planKey && (!plans[entry.planKey]?.completed || plans[entry.planKey].pendingReturn ||
          plans[entry.planKey].returnHistory?.at(-1)?.next.revision !== entry.returnRevision))
        throw new ConflictException('原借调有待核对的办理，请稍后重试');
      cancellations[entry.recordId] = entry;
      return { changed: true, result: undefined };
    });
  }
  updateCancellation(entry: BorrowCancellation, event: 'dispatch' | 'acknowledged' | 'present') {
    return this.commands((_, cancellations) => {
      const current = cancellations[entry.recordId];
      if (!current || current.completedAt || current.clientMutationId !== entry.clientMutationId || current.revision !== entry.revision ||
          (event !== 'acknowledged' && current.attempts !== entry.attempts)) throw new ConflictException('借调撤销请求已变化，请核对原申请');
      if (event === 'dispatch') {
        if (current.acknowledged) throw new ConflictException('撤销已取得受理回执，等待库存读回');
        current.attempts = (current.attempts ?? 1) + 1;
        delete current.firstPresentAt;
      } else if (event === 'acknowledged') {
        current.acknowledged = true;
      } else {
        current.firstPresentAt ??= Date.now();
      }
      return { changed: true, result: current };
    });
  }
  settleCancellation(entry: BorrowCancellation, outcome: 'completed' | 'rejected') {
    return this.commands((_, cancellations) => {
      const current = cancellations[entry.recordId];
      if (!current || current.clientMutationId !== entry.clientMutationId || current.revision !== entry.revision ||
          (outcome === 'rejected' && (current.acknowledged || current.attempts !== entry.attempts)))
        throw new ConflictException('借调撤销凭证已变化');
      if (current.completedAt) return { changed: false, result: undefined };
      if (outcome === 'completed') current.completedAt = new Date().toISOString();
      else delete cancellations[entry.recordId];
      return { changed: true, result: undefined };
    });
  }
  pendingCancellations() {
    return this.commands((_, cancellations) => ({ changed: false, result: Object.values(cancellations).filter(c => !c.completedAt) }));
  }
  getByBorrowRecord(recordId: string) {
    return this.commands((plans) => {
      const found = Object.values(plans).filter(
        (p) => p.completed?.recordId === recordId,
      );
      if (found.length > 1)
        throw new ConflictException('借调原单存在多个入账凭证，请核对');
      return { changed: false, result: found[0] as BorrowPlan | undefined };
    });
  }
  claimReturn(key: string, command: BorrowReturnCommand) {
    return this.commands((plans, cancellations) => {
      const plan = plans[key];
      if (
        !plan?.completed ||
        plan.pendingReturn || cancellations[plan.completed.recordId] ||
        (plan.returnHistory?.at(-1)?.next.revision || 'initial') !==
          command.fromRevision ||
        plan.returnHistory?.some((old) => old.id === command.id)
      )
        throw new ConflictException('借调归还申请状态已变化');
      plan.pendingReturn = command;
      return { changed: true, result: undefined };
    });
  }
  async finishReturn(key: string, command: BorrowReturnCommand) {
    const notice = await this.commands((plans) => {
      const plan = plans[key];
      if (!plan?.completed) throw new ConflictException('未找到原借调');
      if (
        plan.returnHistory?.some(
          (old) =>
            old.id === command.id &&
            old.next.revision === command.next.revision,
        )
      )
        return { changed: false, result: undefined };
      if (plan.pendingReturn?.next.revision !== command.next.revision)
        throw new ConflictException('借调归还受理凭证已变化');
      (plan.returnHistory ??= []).push(plan.pendingReturn);
      delete plan.pendingReturn;
      return { changed: true, result: returnNotice(plan) };
    });
    if (notice)
      for (const listener of this.returnListeners) {
        try {
          listener(notice);
        } catch {
          /* Periodic delivery recovers from the durable state. */
        }
      }
  }
  pendingReturns() {
    return this.commands((plans) => ({
      changed: false,
      result: Object.values(plans).filter((p) => p.pendingReturn),
    }));
  }
  listAwaitingSource(): Promise<InventoryBorrowReturnNoticeItem[]> {
    return this.commands((plans, cancellations) => ({
      changed: false,
      result: Object.values(plans).flatMap((p) => {
        const item = returnNotice(p);
        return !p.pendingReturn && item?.stage === 'awaiting-receipt' && !cancellations[item.recordId]
          ? [item]
          : [];
      }),
    }));
  }
  onReturnChanged(listener: (item: InventoryBorrowReturnNoticeItem) => void) {
    this.returnListeners.add(listener);
    return () => {
      this.returnListeners.delete(listener);
    };
  }
  accept(plan: BorrowPlan) {
    return this.commands((plans) => {
      const existing = plans[plan.key];
      if (
        existing &&
        (existing.owner !== plan.owner ||
          existing.fingerprint !== plan.fingerprint)
      )
        throw new ConflictException('原借调申请的内容或账号已变化');
      if (existing) return { changed: false, result: existing };
      const related = Object.values(plans).filter(
        (previous) => previous.request.sku === plan.request.sku,
      );
      const buildings = [
        plan.request.building,
        plan.request.destinationBuilding,
      ];
      if (
        related.some(
          (p) =>
            !p.completed &&
            !p.failed &&
            (buildings.includes(p.request.building) ||
              buildings.includes(p.request.destinationBuilding)),
        )
      )
        throw new ConflictException('此物品已有借调正在核对，请稍后重试');
      if (plan.records.inventory) {
        // A rejected transfer may already have created the empty destination ledger.
        // Its first successful transfer takes over the outstanding warehouse notification.
        const previous = related.filter(
          (p) =>
            (p.source === plan.source || p.source === plan.legacySource) &&
            p.records.inventory === plan.records.inventory &&
            p.request.destinationBuilding ===
              plan.request.destinationBuilding &&
            p.createdDestinationInventory,
        );
        plan.createdDestinationInventory =
          previous.some((p) => p.failed) && !previous.some((p) => p.completed);
      }
      plans[plan.key] = plan;
      return { changed: true, result: plan };
    });
  }
  async save(key: string, change: (plan: BorrowPlan) => void) {
    let completed: InventoryBorrowReceipt | undefined;
    const plan = await this.commands((plans) => {
      const plan = plans[key];
      if (!plan) throw new ConflictException('未找到已受理的借调申请');
      const previous = plan.completed;
      change(plan);
      if (!previous) completed = plan.completed;
      return { changed: true, result: plan };
    });
    if (completed)
      for (const listener of this.completionListeners) {
        try {
          listener(completed);
        } catch {
          /* Periodic delivery reads the same durable receipt. */
        }
      }
    return plan;
  }
  onCompleted(listener: (receipt: InventoryBorrowReceipt) => void) {
    this.completionListeners.add(listener);
    return () => {
      this.completionListeners.delete(listener);
    };
  }
  pending() {
    return this.commands((plans) => ({
      changed: false,
      result: Object.values(plans).filter((p) => !p.completed && !p.failed),
    }));
  }
  hasUnverifiedDebit(
    building: WarehouseBuilding,
    sku: string,
    excludeBorrowKey?: string,
  ) {
    return this.commands((plans, cancellations) => ({
      changed: false,
      result: Object.values(cancellations).some(c => !c.completedAt && c.stockWillReverse && (!excludeBorrowKey || c.planKey !== excludeBorrowKey) &&
        c.destinationBuilding === building && c.sku === sku.trim().toUpperCase()) || Object.values(plans).some(
        (plan) =>
          plan.key !== excludeBorrowKey &&
          plan.request.sku === sku.trim().toUpperCase() &&
          ((plan.request.building === building &&
            !plan.failed &&
            !plan.completed &&
            (plan.inDoubt === 'borrow' || Boolean(plan.records.borrow))) ||
            (plan.request.destinationBuilding === building &&
              plan.pendingReturn?.action === 'confirm-receipt')),
      ),
    }));
  }
  listCompleted(): Promise<
    Array<
      InventoryBorrowReceipt & {
        returnStage?: BorrowReturnState['stage'] | 'unverified';
        returnRevision?: string;
        currentExpectedReturnAt?: string | null;
      }
    >
  > {
    return this.commands((plans, cancellations) => ({
      changed: false,
      result: Object.values(plans).flatMap((p) => {
        if (!p.completed || cancellations[p.completed.recordId]) return [];
        const state = p.returnHistory?.at(-1)?.next;
        return [
          {
            ...p.completed,
            ...(state
              ? {
                  returnStage: state.stage,
                  returnRevision: state.revision,
                  currentExpectedReturnAt: state.expectedReturnAt,
                }
              : {}),
            ...(p.pendingReturn ? { returnStage: 'unverified' as const } : {}),
          },
        ];
      }),
    }));
  }
}

function returnNotice(
  plan: BorrowPlan,
): InventoryBorrowReturnNoticeItem | undefined {
  const command = plan.returnHistory?.at(-1);
  const state = command?.next;
  if (!plan.completed || !state) return undefined;
  const {
    stage,
    revision,
    returnedAt,
    confirmedAt,
    reportedBy,
    confirmedBy,
    expectedReturnAt,
  } = state;
  return {
    ...plan.completed,
    quantity: command?.quantity ?? plan.completed.quantity,
    stage,
    revision,
    returnedAt,
    confirmedAt,
    reportedBy,
    confirmedBy,
    expectedReturnAt,
  };
}
