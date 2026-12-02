import type { AccessSessionResponse } from '@shared/access-control.interface';

export function alarmReadScope(access: AccessSessionResponse) {
  return JSON.stringify([
    access.role, access.principalFingerprint, access.accountId,
    access.authorizationVersion, access.pagePermissionsRevision, access.impersonation?.actorAccountId,
    access.purchaseBuilding, access.buildings, access.specialties, access.personalRules, access.effectiveAuthorization,
  ]);
}

export function isAlarmReadDenied(error: unknown) {
  const status = (error as { response?: { status?: number } } | null)?.response?.status;
  return status === 401 || status === 403;
}
