import { BUILDING_ADMIN_BUILDINGS, type AccessPrincipal } from '../../shared/access-control.interface';
import { type EffectiveAuthorization } from '../../shared/authorization-profile';
import {
  BUSINESS_PERMISSION_CATALOG, configurableBusinessActions, createBusinessPermissionEvaluator, personalPermissionPagePaths,
  type BusinessAction, type BusinessModule, type PersonalPermissionRule,
} from '../../shared/business-permissions';
import { applyFeatureGrants, featureGrantActions, type FeatureGrant } from '../../shared/feature-authorization';
import { RETIRED_EXHAUST_VALVE_PAGE } from '../../shared/page-access';
import { PROFESSIONAL_SPECIALTIES } from '../../shared/professional-access';
import { SITE_MEMBER_BACKUP_ACCOUNT_ID } from '../../shared/site-member-backup';
import { accountAuthorizationChange } from '../../server/common/access/authorization-profile.configuration';
import { validAccount } from '../../server/common/access/access-configuration.validation';
import { assertGlobalBusinessOperation } from '../../server/common/access/global-business-operation';
import type { ConfigurationState, StoredAccount } from '../../server/common/access/access-configuration.store';
import { canAccessCreateOnlyPage } from '../../client/src/access/create-only-applications';

const person: AccessPrincipal = { role: 'guest', accountId: 'local-editor-all', purchaseBuilding: null };
function profile(): EffectiveAuthorization {
  return {
    mode: 'follow', templateId: 'custom', templateVersion: 7,
    baseline: { nativeRole: null, pages: [], rules: [] },
    overrides: { rules: [], allowPages: [], denyPages: [] },
  };
}
function grant(module: BusinessModule, ...actions: BusinessAction[]): FeatureGrant {
  return { module, actions, buildings: null, specialties: null };
}
const update: FeatureGrant = { ...grant('equipment_ledger', 'update'), buildings: ['B楼'], specialties: ['电气'] };
const rule = (g: FeatureGrant, effect: 'allow' | 'deny' = 'allow', id = 'existing'): PersonalPermissionRule =>
  ({ ...g, effect, id });
const actor = (effectiveAuthorization: EffectiveAuthorization, principal = person) =>
  ({ ...principal, effectiveAuthorization, personalRules: effectiveAuthorization.overrides.rules });

it('uses the same scoped read requirements for preview and saving without changing the selection', () => {
  for (const item of [update, grant('purchase', 'create'), grant('purchase', 'create', 'delete'),
    grant('file_publication_table', 'read', 'update'), grant('leave_requests', 'create')]) {
    const original = structuredClone(item);
    const result = applyFeatureGrants(profile(), person, [item]);
    expect(featureGrantActions(item)).toEqual(result.overrides.rules[0].actions);
    expect(item).toEqual(original);
  }
  expect(featureGrantActions(grant('purchase', 'create', 'delete'))).toEqual(['create', 'delete', 'read']);
  expect(featureGrantActions(grant('purchase', 'create'))).toEqual(['create']);
});

it('resolves all active catalog actions together and repeating them makes no change', () => {
  const selection = BUSINESS_PERMISSION_CATALOG.filter(definition => definition.page !== RETIRED_EXHAUST_VALVE_PAGE)
    .map(({ id }) => grant(id, ...configurableBusinessActions(id)));
  const result = applyFeatureGrants(profile(), person, selection);
  expect(applyFeatureGrants(result, person, selection)).toBe(result);
});

it('preserves the full template, handover layers and all other effective permission points', () => {
  const current = profile();
  current.baseline.grantSnapshots = [{
    scope: { building: 'H楼' },
    baseline: { nativeRole: 'building_admin', pages: ['/inventory-management'], rules: [] },
    overrides: { allowPages: [], denyPages: [], rules: [] },
    overrideLayers: [{ allowPages: [], denyPages: [], rules: [rule(grant('contracts', 'read'))] }],
  }];
  current.overrides.rules.push(rule(grant('training', 'read'), 'allow', 'feature-1'));
  current.overrides.denyPages.push('/organization');
  const original = structuredClone(current);
  const result = applyFeatureGrants(current, person, [update, update,
    { ...update, buildings: ['110站'], specialties: ['暖通'] }]);
  expect(result.mode).toBe('independent');
  expect(result.templateId).toBeUndefined();
  expect(result.templateVersion).toBeUndefined();
  expect(result.baseline).toEqual(current.baseline);
  expect(result.overrides.rules).toHaveLength(3);
  expect(result.overrides.rules[0]).toEqual(current.overrides.rules[0]);
  expect(result.overrides.denyPages).toEqual(current.overrides.denyPages);
  expect(personalPermissionPagePaths(actor(result), [])).toContain('/equipment-ledger-management');
  const before = createBusinessPermissionEvaluator(actor(current));
  const after = createBusinessPermissionEvaluator(actor(result));
  for (const { id: module, actions, scoped } of BUSINESS_PERMISSION_CATALOG) {
    const scope = scoped ? BUILDING_ADMIN_BUILDINGS.flatMap(building =>
      PROFESSIONAL_SPECIALTIES.map(specialty => ({ building, specialty }))) : [{ building: undefined, specialty: undefined }];
    for (const action of actions) for (const point of scope) {
      const target = { module, action, ...point };
      const changed = module === 'equipment_ledger' && ['read', 'update'].includes(action) &&
        (point.building === 'B楼' && point.specialty === '电气' || point.building === '110站' && point.specialty === '暖通');
      if (changed) expect(after(target).allowed).toBe(true);
      else expect(after(target)).toEqual(before(target));
    }
  }
  expect(applyFeatureGrants(result, person, [update])).toBe(result);
  result.baseline.grantSnapshots![0].overrides.allowPages.push('/organization');
  result.overrides.rules[0].actions.pop();
  expect(current).toEqual(original);
});

it('does not detach or duplicate an existing grant and only adds the missing action', () => {
  const current = profile();
  current.baseline.rules.push(rule({ ...update, actions: ['read'] }));
  expect(applyFeatureGrants(current, person, [{ ...update, actions: ['read'] }])).toBe(current);
  const result = applyFeatureGrants(current, person, [{ ...update, actions: ['read', 'update'] }]);
  expect(result.overrides.rules.map(r => r.actions)).toEqual([['update']]);
});

it('keeps native assignments unchanged when explicitly adding one other building and specialty', () => {
  const current = profile();
  current.baseline.nativeRole = 'professional_engineer';
  current.baseline.pages.push('/equipment-ledger-management');
  const principal: AccessPrincipal = { role: 'professional_engineer', purchaseBuilding: 'A楼', buildings: ['A楼'], specialties: ['暖通'] };
  const result = applyFeatureGrants(current, principal, [update]);
  const decide = createBusinessPermissionEvaluator(actor(result, principal));
  const canUpdate = (building: string, specialty: string) => decide({ module: 'equipment_ledger', action: 'update', building, specialty }).allowed;
  expect(canUpdate('A楼', '暖通')).toBe(true);
  expect(canUpdate('B楼', '电气')).toBe(true);
  expect(canUpdate('A楼', '电气')).toBe(false);
  expect(canUpdate('B楼', '暖通')).toBe(false);
  expect(principal.buildings).toEqual(['A楼']);
  expect(principal.specialties).toEqual(['暖通']);
});

it('does not grant sibling modules on a shared page and requires a usable change application entry', () => {
  const current = profile();
  expect(() => applyFeatureGrants(current, person, [grant('change_requests', 'create')])).toThrow('排班入口');
  const result = applyFeatureGrants(current, person, [
    grant('change_requests', 'create'), grant('monthly_schedule', 'read'), grant('file_publication_table', 'update'),
  ]);
  const decide = createBusinessPermissionEvaluator(actor(result));
  expect(personalPermissionPagePaths(actor(result), [])).toEqual(expect.arrayContaining(['/monthly-schedule', '/file-publication']));
  expect(result.overrides.allowPages).toEqual([]);
  expect(decide({ module: 'file_publication_table', action: 'read' }).allowed).toBe(true);
  for (const module of ['file_publication', 'attendance', 'personnel_schedule', 'personnel_profile'] as const) {
    expect(decide({ module, action: 'read' }).allowed).toBe(false);
  }
});

it('keeps the three create-only application forms available without opening the parent lists', () => {
  const result = applyFeatureGrants(profile(), person, [
    grant('leave_requests', 'create'), grant('overtime_requests', 'create'), grant('purchase', 'create'),
  ]);
  expect(personalPermissionPagePaths(actor(result), [])).toEqual([]);
  for (const path of ['/monthly-schedule/apply/leave', '/monthly-schedule/apply/overtime', '/purchase-inventory-management/apply/new']) {
    expect(canAccessCreateOnlyPage(actor(result), path)).toBe(true);
  }
});

it('opens new file publication without revealing publication history or table records', () => {
  const current = profile();
  current.overrides.rules.push(rule(grant('file_publication', 'read'), 'deny'));
  const result = applyFeatureGrants(current, person, [grant('file_publication', 'create')]);
  expect(personalPermissionPagePaths(actor(result), [])).toContain('/file-publication');
  const decide = createBusinessPermissionEvaluator(actor(result));
  expect(decide({ module: 'file_publication', action: 'create' }).allowed).toBe(true);
  expect(decide({ module: 'file_publication', action: 'read' }).source).toBe('deny');
  expect(decide({ module: 'file_publication_table', action: 'read' }).allowed).toBe(false);
});

it('blocks implicit borrowing unless explicitly included at every newly affected point', () => {
  const create: FeatureGrant = { ...grant('inventory', 'create'), buildings: ['A楼', 'B楼'] };
  const borrow: FeatureGrant = { ...create, actions: ['borrow'] };
  expect(() => applyFeatureGrants(profile(), person, [create])).toThrow('借调');
  expect(() => applyFeatureGrants(profile(), person, [create, { ...borrow, buildings: ['A楼'] }])).toThrow('借调');
  expect(() => applyFeatureGrants(profile(), person, [create, { ...borrow, specialties: [...PROFESSIONAL_SPECIALTIES] }])).toThrow('借调');
  const result = applyFeatureGrants(profile(), person, [create, borrow]);
  const point = { module: 'inventory', action: 'borrow', building: 'A楼', specialty: '电气' } as const;
  expect(createBusinessPermissionEvaluator(actor(result))(point).allowed).toBe(true);
  const restricted = profile();
  restricted.overrides.rules.push(rule(borrow, 'deny'));
  const createOnly = applyFeatureGrants(restricted, person, [create]);
  expect(createBusinessPermissionEvaluator(actor(createOnly))(point).source).toBe('deny');
});

it.each(['purchase', 'inventory', 'contracts'] as const)('checks the complete %s notification grid against the handler', module => {
  const notification: FeatureGrant = { ...grant(module, 'notify'), buildings: ['110站'] };
  expect(() => applyFeatureGrants(profile(), person, [notification])).toThrow('全基地');
  expect(() => applyFeatureGrants(profile(), person, [{ ...notification, buildings: null, specialties: ['电气'] }])).toThrow('全基地');
  const current = profile();
  current.baseline.rules.push(rule({ ...notification, buildings: BUILDING_ADMIN_BUILDINGS.filter(b => b !== '110站') }));
  const context = { module, action: 'notify' as const };
  expect(() => assertGlobalBusinessOperation(actor(current), context)).toThrow('全基地');
  const result = applyFeatureGrants(current, person, [notification]);
  expect(() => assertGlobalBusinessOperation(actor(result), context)).not.toThrow();
  expect(createBusinessPermissionEvaluator(actor(result))({
    module, action: 'read', building: 'A楼', specialty: '电气',
  }).allowed).toBe(false);
});

it('rejects the whole proposal when a requested action or required read conflicts with any explicit restriction', () => {
  const current = profile();
  for (const policy of [current.baseline, current.overrides]) {
    for (const action of ['read', 'update'] as const) {
      policy.rules = [rule({ ...update, actions: [action] }, 'deny')];
      expect(() => applyFeatureGrants(current, person, [grant('training', 'read'), grant('equipment_ledger', 'update')])).toThrow('冲突');
      policy.rules = [];
    }
  }
  current.overrides.denyPages.push('/equipment-ledger-management');
  expect(() => applyFeatureGrants(current, person, [update])).toThrow('冲突');
  expect(current.overrides.rules).toEqual([]);
});

it('requires active registered modules, configurable actions and exact non-empty input shapes', () => {
  const invalid = [
    [], [null], [grant('stocktake', 'read')], [grant('exhaust_valves', 'read')], [grant('knowledge', 'delete')],
    [grant('thresholds', 'approve')], [grant('inventory')], [grant('inventory', 'create', 'create')],
    [{ ...update, buildings: [] }], [{ ...update, specialties: ['电工'] }], [{ ...update, effect: 'deny' }],
    [{ ...update, module: 'configuration' }], [{ ...update, module: 'schedule_assignments' }],
  ];
  for (const grants of invalid) {
    expect(() => applyFeatureGrants(profile(), person, grants as FeatureGrant[])).toThrow();
  }
  expect(() => applyFeatureGrants(profile(), { ...person, accountId: SITE_MEMBER_BACKUP_ACCOUNT_ID }, [update])).toThrow();
  expect(() => applyFeatureGrants(profile(), { ...person, role: 'admin' }, [update])).toThrow();
});

it('does not overflow the personal rule limit or silently discard prior rules', () => {
  const current = profile();
  current.overrides.rules = Array.from({ length: 100 }, (_, i) => rule(grant('knowledge', 'read'), 'allow', 'r' + i));
  expect(applyFeatureGrants(current, person, [grant('knowledge', 'read')])).toBe(current);
  expect(() => applyFeatureGrants(current, person, [update])).toThrow('100');
  expect(current.overrides.rules).toHaveLength(100);
});

it('round trips the plan through the production account projector and validator with an isolated account', () => {
  const current = profile();
  const account: StoredAccount = {
    id: person.accountId!, role: 'guest', kind: 'local', name: '测试用户', building: null, enabled: true, deleted: false,
    source: 'configuration', version: 3, authorizationBinding: { mode: 'follow', templateId: 'custom' },
    authorizationOverrides: current.overrides, effectiveAuthorization: current,
  };
  const state: ConfigurationState = {
    revision: 7, schemaVersion: 2, legacySessionsRevoked: false, accounts: { [account.id]: account }, cardRules: {}, audit: [], mutations: {},
    authorizationTemplates: { custom: { id: 'custom', name: '测试模板', description: '', version: 7, enabled: true, builtin: false, policy: current.baseline } },
  };
  const plan = applyFeatureGrants(current, person, [update]);
  const next = accountAuthorizationChange(state, { accountId: account.id, expectedRevision: 7,
    binding: { mode: 'independent', policy: plan.baseline }, overrides: plan.overrides });
  expect(next.preview.after).toEqual(plan);
  expect(validAccount(next.account)).toBe(true);
  expect(next.account.version).toBe(4);
  expect(state.accounts[account.id]).toEqual(account);
});
