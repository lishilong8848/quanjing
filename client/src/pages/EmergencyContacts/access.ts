import { canAccessPage, hasSignedInSelfServiceIdentity } from '@/access/access-policy';
import type { AccessSessionResponse } from '@shared/access-control.interface';
import { hasBusinessPermissionSomewhere, isSignedInBusinessPrincipal } from '@shared/business-permissions';

export function canReadEmergencyContacts(access: AccessSessionResponse): boolean {
  return hasSignedInSelfServiceIdentity(access) && isSignedInBusinessPrincipal(access) &&
    canAccessPage(access.role, '/emergency-contacts', access.pagePaths) &&
    hasBusinessPermissionSomewhere(access, { module: 'emergency_contacts', action: 'read' });
}

export function emergencyContactsScope(access: AccessSessionResponse): string {
  return JSON.stringify([
    access.accountId, access.principalFingerprint, access.authorizationVersion,
    access.pagePermissionsRevision, access.impersonation?.actorAccountId,
  ]);
}
