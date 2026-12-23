import type { AccessPrincipal } from '@shared/access-control.interface';
import { decideInventoryPermission, hasBusinessPermissionSomewhere, isProfessionalBusinessPrincipal, type BusinessAction } from '@shared/business-permissions';

export function canUseInventoryAction(principal: AccessPrincipal, action: BusinessAction, record?: { building?: unknown; specialty?: unknown }): boolean {
  if (principal.requiresPasswordChange) return false;
  const context = { module: 'inventory' as const, action };
  if (action !== 'borrow' && action !== 'create' && !principal.effectiveAuthorization &&
      !isProfessionalBusinessPrincipal({ ...principal, permissionContext: context })) return true;
  return record
    ? decideInventoryPermission(principal, { ...context, building: record.building }).allowed
    : hasBusinessPermissionSomewhere(principal, context);
}
