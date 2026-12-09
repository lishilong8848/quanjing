import type { AccessPrincipal } from './access-control.interface';
import { canAccessBuilding } from './building-access';
import { canPerformBusinessAction, isProfessionalBusinessPrincipal, normalizedBusinessBuildings } from './business-permissions';
import type { PurchaseInventoryRequestItem } from './purchase-inventory.interface';

const DELETE_PURCHASE = { module: 'purchase', action: 'delete' } as const;

export function usesConfiguredPurchaseDeleteScope(principal: AccessPrincipal): boolean {
  return !!principal.effectiveAuthorization ||
    isProfessionalBusinessPrincipal({ ...principal, permissionContext: DELETE_PURCHASE });
}

export function canDeletePurchaseItem(
  principal: AccessPrincipal,
  item: Pick<PurchaseInventoryRequestItem, 'building' | 'specialty' | 'stage' | 'purchaseCompleted' | 'pendingSync' | 'deleteScope'>,
): boolean {
  const { building, specialty } = item.deleteScope ?? item;
  if (item.pendingSync || (principal.role === 'editor' && item.stage !== 'stocked')) return false;
  if (principal.role === 'purchase_applicant' &&
      (!canAccessBuilding(principal, building) || !['application', 'approval'].includes(item.stage) || item.purchaseCompleted !== false)) return false;
  if (principal.role === 'admin') return true;
  if (usesConfiguredPurchaseDeleteScope(principal)) {
    return normalizedBusinessBuildings(building).length > 0 &&
      canPerformBusinessAction(principal, { ...DELETE_PURCHASE, building, specialty });
  }
  if (principal.role === 'building_admin') return canAccessBuilding(principal, building);
  return ['editor', 'purchase_admin', 'supply_chain_admin', 'purchase_applicant'].includes(principal.role);
}
