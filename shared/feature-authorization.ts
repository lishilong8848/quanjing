import { BUILDING_ADMIN_BUILDINGS, type AccessPrincipal } from './access-control.interface';
import type { EffectiveAuthorization } from './authorization-profile';
import { validBuildingScope } from './building-access';
import {
  BUSINESS_ACTION_LABELS, BUSINESS_PERMISSION_CATALOG, businessModuleDefinition, configurableBusinessActions,
  createBusinessPermissionEvaluator, personalPermissionPagePaths, validEffectiveAuthorization, validPersonalRules,
  type BusinessAction, type BusinessPermissionTarget, type PersonalPermissionRule,
} from './business-permissions';
import { canReadPage, RETIRED_EXHAUST_VALVE_PAGE } from './page-access';
import { PROFESSIONAL_SPECIALTIES, professionalScopeIsValid } from './professional-access';
import { SITE_MEMBER_BACKUP_ACCOUNT_ID } from './site-member-backup';

export type FeatureGrant = Pick<PersonalPermissionRule, 'module' | 'actions' | 'buildings' | 'specialties'>;

// These forms have an independent navigation entry. Filing one need not reveal the parent list.
function hasDirectForm({ module, action }: BusinessPermissionTarget) {
  return action === 'create' && ['purchase', 'leave_requests', 'overtime_requests'].includes(module);
}

/** Preview the same required reads that the account planner will check. */
export function featureGrantActions({ module, actions }: FeatureGrant): BusinessAction[] {
  const required = new Set(actions);
  // File publication also supports creating a batch without reading publication history.
  const createOnly = required.size === 1 && required.has('create') &&
    (module === 'file_publication' || hasDirectForm({ module, action: 'create' }));
  if (!createOnly && required.size && configurableBusinessActions(module).includes('read')) required.add('read');
  return [...required];
}

function checkGrants(grants: readonly FeatureGrant[]) {
  if (!Array.isArray(grants) || !grants.length || grants.length > 100 || !validPersonalRules(
    Array.from(grants, (grant, i) => {
      if (!grant || typeof grant !== 'object' || Array.isArray(grant) ||
          Object.keys(grant).sort().join(',') !== 'actions,buildings,module,specialties') return null;
      return { ...grant, id: String(i), effect: 'allow' };
    }),
  )) throw new Error('请选择有效的功能、操作和楼栋专业范围');
  for (const grant of grants) {
    const definition = BUSINESS_PERMISSION_CATALOG.find(item => item.id === grant.module);
    if (!definition || definition.page === RETIRED_EXHAUST_VALVE_PAGE ||
        !grant.actions.every((action: BusinessAction) => configurableBusinessActions(grant.module).includes(action))) {
      throw new Error('所选功能或操作不在可授权目录中');
    }
  }
}

function pointKey({ module, action, building, specialty }: BusinessPermissionTarget) {
  return [module, action, building, specialty].join('/');
}

/**
 * Plan a single account's additive change using its resolved policy. The caller
 * verifies administrator access, account eligibility and revision before saving.
 */
export function applyFeatureGrants(
  current: EffectiveAuthorization, principal: AccessPrincipal, grants: readonly FeatureGrant[],
): EffectiveAuthorization {
  if (!validEffectiveAuthorization(current) || principal.role !== (current.baseline.nativeRole ?? 'guest') ||
      principal.accountId === SITE_MEMBER_BACKUP_ACCOUNT_ID ||
      !validBuildingScope(principal.role, principal.purchaseBuilding, principal.buildings) ||
      (['professional_admin', 'professional_engineer'].includes(principal.role)
        ? !professionalScopeIsValid(principal.specialties) : principal.specialties !== undefined)) {
    throw new Error('账号权限或任职范围无效，请刷新后重试');
  }
  checkGrants(grants);
  const subject = (effectiveAuthorization: EffectiveAuthorization): AccessPrincipal =>
    ({ ...principal, effectiveAuthorization, personalRules: effectiveAuthorization.overrides.rules });
  const before = createBusinessPermissionEvaluator(subject(current));
  const requested = new Map<string, BusinessPermissionTarget>();
  const added: PersonalPermissionRule[] = [];
  const ids = new Set(current.overrides.rules.map(rule => rule.id));
  let serial = 0;
  for (const grant of grants) {
    const { module, buildings, specialties } = grant;
    const definition = businessModuleDefinition(module);
    // Wildcards can apply to legacy inventory rows with missing scope metadata.
    // Their implicit borrow permission must also be covered by an explicit selection.
    const unclassified = module === 'inventory' && grant.actions.some(a => a === 'create' || a === 'borrow') ? [undefined] : [];
    const selectedBuildings = buildings ?? [...BUILDING_ADMIN_BUILDINGS, ...unclassified];
    const selectedSpecialties = specialties ?? [...PROFESSIONAL_SPECIALTIES, ...unclassified];
    const scope = definition.scoped ? selectedBuildings.flatMap(building =>
      selectedSpecialties.map(specialty => ({ building, specialty }))) : [{}];
    const missing: BusinessAction[] = [];
    for (const action of featureGrantActions(grant)) {
      let needed = false;
      for (const point of scope) {
        const target = { module, action, ...point };
        const key = pointKey(target);
        if (requested.has(key)) continue;
        const decision = before(target);
        if (decision.source === 'deny') {
          throw new Error(definition.label + '的「' + BUSINESS_ACTION_LABELS[action] + '」与现有限制冲突，请先核对禁止规则');
        }
        requested.set(key, target);
        if (!decision.allowed) needed = true;
      }
      if (needed) missing.push(action);
    }
    if (!missing.length) continue;
    let id: string;
    do { id = 'feature-' + ++serial; } while (ids.has(id));
    added.push({ id, effect: 'allow', module, actions: missing, buildings, specialties });
  }

  // Same effective result keeps the template binding and the current account revision.
  const next: EffectiveAuthorization = added.length ? {
    mode: 'independent', baseline: structuredClone(current.baseline),
    overrides: structuredClone({ ...current.overrides, rules: [...current.overrides.rules, ...added] }),
  } : current;
  if (!validEffectiveAuthorization(next)) throw new Error('个人权限规则最多 100 条，请先整理现有规则');
  const actor = subject(next);
  const after = added.length ? createBusinessPermissionEvaluator(actor) : before;
  const paths = personalPermissionPagePaths(actor, []);
  for (const { module, actions } of grants) {
    const definition = businessModuleDefinition(module);
    // These three notification handlers check the full effective grid, including existing permissions.
    if (actions.includes('notify') && ['purchase', 'inventory', 'contracts'].includes(module) &&
        !BUILDING_ADMIN_BUILDINGS.every(building => PROFESSIONAL_SPECIALTIES.every(specialty =>
          after({ module, action: 'notify', building, specialty }).allowed))) {
      throw new Error(definition.label + '的手动通知覆盖全基地，需完整的楼栋和专业权限');
    }
    if (!actions.every(action => hasDirectForm({ module, action })) && !canReadPage(actor.role, definition.page, paths)) {
      if (module === 'change_requests') throw new Error('变更申请缺少排班入口，请一并选择排班总览的查看权限');
      throw new Error(definition.label + '缺少可用的页面入口');
    }
  }
  for (const target of requested.values()) {
    if (!after(target).allowed) throw new Error(businessModuleDefinition(target.module).label + '的权限未能在所选范围生效');
    // Legacy accounts fall back to "create" for borrowing until an explicit borrow rule exists.
    if (target.module === 'inventory' && target.action === 'create') {
      const borrow = { ...target, action: 'borrow' as const };
      if (!requested.has(pointKey(borrow)) && !before(borrow).allowed && after(borrow).allowed) {
        throw new Error('库存新增会同时开放借调，请明确勾选同范围的借调权限，或单独配置该账号');
      }
    }
  }
  return next;
}
