import type { AccessPrincipal } from './access-control.interface';
import { canAccessBuilding } from './building-access';
import { decideBusinessPermission } from './business-permissions';
import { WAREHOUSE_BUILDINGS } from './inventory-management.interface';

export function isInventoryEditableRecordId(value: unknown): value is string {
  return typeof value === 'string' && /^rec[A-Za-z0-9_-]{1,125}$/.test(value);
}

export function isInventoryLedgerEditor(principal: AccessPrincipal): boolean {
  return !principal.requiresPasswordChange && (principal.role === 'building_admin' || principal.role === 'inventory_admin');
}

export function canEditInventoryLedger(
  principal: AccessPrincipal,
  record: { building: string; specialty?: string },
): boolean {
  if (!isInventoryLedgerEditor(principal) || !canAccessBuilding(principal, record.building)) return false;
  return decideBusinessPermission(principal, {
    module: 'inventory', action: 'update', building: record.building, specialty: record.specialty,
  }).allowed;
}

export function canEditInventoryRecord(
  principal: AccessPrincipal,
  record: { building: string; destinationBuilding?: string; specialty?: string },
): boolean {
  const decisions = WAREHOUSE_BUILDINGS
    .filter(building => building === record.building || building === record.destinationBuilding)
    .map(building => decideBusinessPermission(principal, { module: 'inventory', action: 'update', building, specialty: record.specialty }));
  return !decisions.some(decision => decision.source === 'deny') && decisions.some(decision => decision.allowed);
}
