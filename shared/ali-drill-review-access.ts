import type { AccessPrincipal } from './access-control.interface';
import { ALI_DRILL_REVIEW_PAGE } from './ali-drill-review.interface';
import { validEffectiveAuthorization } from './business-permissions';

/** Callable only for a principal resolved by the access session service. */
export function canUseAliDrillReview(principal: AccessPrincipal | undefined): boolean {
  if (!principal || principal.requiresPasswordChange || principal.impersonation) return false;
  const profile = principal.effectiveAuthorization;
  if (profile && (!validEffectiveAuthorization(profile, principal.role === 'admin') ||
    profile.overrides.denyPages.includes(ALI_DRILL_REVIEW_PAGE))) return false;
  // Independently configured employees without a native role share guest's wire
  // role, but actual visitor sessions do not carry this managed profile.
  return principal.role !== 'guest' ||
    !!(profile && profile.baseline.nativeRole === null && principal.accountId &&
      Number.isSafeInteger(principal.authorizationVersion) && Number(principal.authorizationVersion) > 0);
}

export function projectAliDrillReviewPage(principal: AccessPrincipal, paths: readonly string[], signedIn: boolean): string[] {
  const remaining = paths.filter(path => path !== ALI_DRILL_REVIEW_PAGE);
  return signedIn && canUseAliDrillReview(principal) ? [...remaining, ALI_DRILL_REVIEW_PAGE] : remaining;
}
