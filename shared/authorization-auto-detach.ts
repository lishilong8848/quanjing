import { BUILDING_ADMIN_BUILDINGS, type AccessPrincipal } from './access-control.interface';
import type { ManagedAccount } from './access-configuration.interface';
import type { AuthorizationOverrides, EffectiveAuthorization } from './authorization-profile';
import { businessModuleDefinition, businessModulesForPage, createBusinessPermissionEvaluator,
  personalPermissionPagePaths, type BusinessPermissionContext, type BusinessPermissionTarget,
  type PersonalPermissionRule } from './business-permissions';
import { PROFESSIONAL_SPECIALTIES } from './professional-access';
import { SITE_MEMBER_BACKUP_ACCOUNT_ID } from './site-member-backup';

type AccountScope = Partial<Pick<ManagedAccount, 'id' | 'building' | 'buildings' | 'specialties'>>;
const grantKey = (rule: PersonalPermissionRule) => JSON.stringify([rule.module, rule.actions, rule.buildings, rule.specialties]);

/** Compare the same target role and scope three ways. Existing exceptions, role changes
 * and new restrictions alone must not detach someone from their role. */
export function shouldDetachAuthorization(
  effective: EffectiveAuthorization,
  previousOverrides?: AuthorizationOverrides,
  scope: AccountScope = {},
): boolean {
  const { baseline, overrides } = effective;
  if (effective.mode !== 'follow' || baseline.nativeRole === 'admin' || scope.id === SITE_MEMBER_BACKUP_ACCOUNT_ID ||
      !overrides.allowPages.length && !overrides.rules.some(rule => rule.effect === 'allow')) return false;
  const empty: AuthorizationOverrides = { rules: [], allowPages: [], denyPages: [] };
  const prior = previousOverrides ?? empty;
  // Avoid reevaluating every building and specialty of unchanged grants on each editor keystroke.
  const known = new Set(prior.rules.filter(rule => rule.effect === 'allow').map(grantKey));
  const candidates = overrides.rules.filter(rule => {
    if (rule.effect !== 'allow') return false;
    const key = grantKey(rule);
    if (known.has(key)) return false;
    known.add(key);
    return true;
  });
  const pages = overrides.allowPages.filter(page => !prior.allowPages.includes(page));
  if (!candidates.length && !pages.length) return false;
  const principal = (layer: AuthorizationOverrides): AccessPrincipal => ({
    role: baseline.nativeRole ?? 'guest', accountId: scope.id, purchaseBuilding: scope.building ?? null,
    buildings: scope.buildings, specialties: scope.specialties, effectiveAuthorization: { ...effective, overrides: layer },
  });
  const role = createBusinessPermissionEvaluator(principal(empty));
  const before = createBusinessPermissionEvaluator(principal(prior));
  const after = createBusinessPermissionEvaluator(principal(overrides));
  const added = (target: BusinessPermissionTarget) =>
    !before(target).allowed && after(target).allowed && !role(target).allowed;

  function expands(target: BusinessPermissionContext, buildings = [...BUILDING_ADMIN_BUILDINGS], specialties = [...PROFESSIONAL_SPECIALTIES]) {
    if (!businessModuleDefinition(target.module).scoped) return added(target);
    return buildings.some(building => specialties.some(specialty => added({ ...target, building, specialty })));
  }
  for (const rule of candidates) {
    if (rule.actions.some(action =>
      expands({ module: rule.module, action }, rule.buildings ?? undefined, rule.specialties ?? undefined))) return true;
  }
  if (!pages.length) return false;
  if (pages.some(page => businessModulesForPage(page).some(module => expands({ module, action: 'read' })))) return true;
  const visible = (layer: AuthorizationOverrides) => personalPermissionPagePaths(principal(layer), []);
  const previous = visible(prior), inherited = visible(empty), current = visible(overrides);
  return pages.some(page => current.includes(page) && !previous.includes(page) && !inherited.includes(page));
}
