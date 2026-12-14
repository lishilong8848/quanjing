import type { AccessPrincipal } from '@shared/access-control.interface';
import { createPagePermissionChecker, hasBusinessPermissionSomewhere, type BusinessAction, type BusinessModule } from '@shared/business-permissions';

// Only provider-created, immutable render snapshots opt in. An editor can still
// validate a mutable draft without ever reading decisions from a previous draft.
const pageChecks = new WeakMap<AccessPrincipal, ReturnType<typeof createPagePermissionChecker>>();
export function bindPageActions<T extends AccessPrincipal>(snapshot: T): T {
  if (snapshot.effectiveAuthorization) {
    const evaluate = createPagePermissionChecker(snapshot);
    const results = new Map<string, boolean>();
    pageChecks.set(snapshot, context => {
      const key = context.module + '/' + context.action;
      if (!results.has(key)) results.set(key, evaluate(context));
      return results.get(key)!;
    });
  }
  return snapshot;
}

/** Preserve legacy checks until an explicit authorization profile exists. */
export function canUsePageAction(principal: AccessPrincipal, module: BusinessModule, action: BusinessAction, legacyAllowed: boolean): boolean {
  if (!principal.effectiveAuthorization) return legacyAllowed;
  return pageChecks.get(principal)?.({ module, action }) ?? hasBusinessPermissionSomewhere(principal, { module, action });
}
