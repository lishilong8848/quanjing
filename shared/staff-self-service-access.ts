import type { AccessPrincipal } from './access-control.interface';
import { IMMERSIVE_SANDBOX_PAGE } from './immersive-sandbox';
import { SITE_MEMBER_BACKUP_ACCOUNT_ID } from './site-member-backup';

export const ATTENDANCE_CORRECTION_SELF_SERVICE_PAGE = '/attendance-corrections';

const MANAGED_ID = /^(?:feishu-[a-f0-9]{64}|local-[A-Za-z0-9_-]{1,153})$/u;

/** Use only with a resolved, authenticated principal, not request-supplied role or identity. */
function activeManagedAccount(principal: AccessPrincipal | undefined): principal is AccessPrincipal & { accountId: string } {
  return !!principal && typeof principal.accountId === 'string' && MANAGED_ID.test(principal.accountId) &&
    Number.isSafeInteger(principal.authorizationVersion) && Number(principal.authorizationVersion) >= 1 &&
    !principal.requiresPasswordChange && !principal.impersonation;
}

function explicitlyDenied(principal: AccessPrincipal, page: string): boolean {
  const denied = principal.effectiveAuthorization?.overrides?.denyPages;
  return Array.isArray(denied) && denied.includes(page);
}

export function canUseDefaultSandboxPage(principal: AccessPrincipal | undefined): boolean {
  return activeManagedAccount(principal) && !explicitlyDenied(principal, IMMERSIVE_SANDBOX_PAGE);
}

/** Attendance correction still requires the verified DingTalk binding and per-record participant checks. */
export function canUseOwnAttendanceCorrection(principal: AccessPrincipal | undefined): principal is AccessPrincipal & { accountId: string } {
  return activeManagedAccount(principal) && principal.accountId !== SITE_MEMBER_BACKUP_ACCOUNT_ID &&
    !explicitlyDenied(principal, ATTENDANCE_CORRECTION_SELF_SERVICE_PAGE);
}

export function applyStaffSelfServicePages(principal: AccessPrincipal, pages: readonly string[]): string[] {
  const result = new Set(pages);
  if (canUseDefaultSandboxPage(principal)) result.add(IMMERSIVE_SANDBOX_PAGE);
  if (canUseOwnAttendanceCorrection(principal)) result.add(ATTENDANCE_CORRECTION_SELF_SERVICE_PAGE);
  else result.delete(ATTENDANCE_CORRECTION_SELF_SERVICE_PAGE);
  return [...result];
}
