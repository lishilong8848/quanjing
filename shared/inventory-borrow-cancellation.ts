import type { AccessPrincipal } from './access-control.interface';
import { canPerformBusinessAction } from './business-permissions';
import { WAREHOUSE_BUILDINGS } from './inventory-management.interface';

export interface InventoryBorrowCancelPreview {
  recordId: string;
  revision: string;
  building: string;
  destinationBuilding: string;
  quantity: number;
  stockWillReverse: boolean;
  status: 'ready' | 'cancelled';
  resumeRequired?: true;
  clientMutationId?: string;
}

export interface InventoryBorrowCancelRequest {
  clientMutationId: string;
  revision: string;
  resume?: true;
}

export interface InventoryBorrowCancelReceipt {
  recordId: string;
  status: 'cancelled';
  stockReversed: boolean;
}

/** A reversal changes both buildings. Check the signed-in account against each one. */
export function canCancelInventoryBorrow(
  principal: AccessPrincipal,
  record: { building: string; destinationBuilding?: string; specialty?: string },
): boolean {
  if (!principal.accountId || principal.requiresPasswordChange || principal.impersonation ||
      record.building === record.destinationBuilding) return false;
  return [record.building, record.destinationBuilding].every(building =>
    WAREHOUSE_BUILDINGS.some(known => known === building) &&
    canPerformBusinessAction(principal, { module: 'inventory', action: 'delete', building, specialty: record.specialty }),
  );
}
