import { shouldDetachAuthorization } from '../../shared/authorization-auto-detach';
import type { AuthorizationOverrides, EffectiveAuthorization } from '../../shared/authorization-profile';
import type { PersonalPermissionRule } from '../../shared/business-permissions';
import { SITE_MEMBER_BACKUP_ACCOUNT_ID } from '../../shared/site-member-backup';

const allow: PersonalPermissionRule = { id: 'grant', module: 'inventory', actions: ['update'], effect: 'allow',
  buildings: ['B楼'], specialties: ['电气'] };
const grants = (...rules: PersonalPermissionRule[]): AuthorizationOverrides => ({ rules, allowPages: [], denyPages: [] });
const role = (overrides: AuthorizationOverrides): EffectiveAuthorization => ({
  mode: 'follow', templateId: 'custom-test', templateVersion: 2,
  baseline: { nativeRole: null, pages: ['/operations-kb'], rules: [] }, overrides,
});

describe('automatic snapshot on an additional personal grant', () => {
  it('only counts rights newly added above the target role and any previously saved exceptions', () => {
    const old = grants(allow);
    const changed = role(grants({ ...allow, id: 'renamed' }));
    expect(shouldDetachAuthorization(changed, old)).toBe(false);
    expect(shouldDetachAuthorization(changed)).toBe(true);
    changed.baseline.rules = [{ ...allow, id: 'inherited' }];
    expect(shouldDetachAuthorization(changed)).toBe(false);
    changed.overrides.rules[0].actions = ['update', 'delete'];
    expect(shouldDetachAuthorization(changed, old)).toBe(true);
    changed.overrides.rules.push({ ...allow, id: 'restriction', actions: ['delete'], effect: 'deny' });
    expect(shouldDetachAuthorization(changed, old)).toBe(false);
  });

  it('evaluates the complete building/specialty pair rather than flattening the two scopes', () => {
    const current = role(grants({ ...allow, buildings: ['B楼', 'C楼'], specialties: ['电气', '暖通'] }));
    const prior = grants(allow, { ...allow, id: 'second', buildings: ['C楼'], specialties: ['暖通'] });
    expect(shouldDetachAuthorization(current, prior)).toBe(true);
    current.baseline.rules = [{ ...allow, buildings: ['C楼'] }, { ...allow, id: 'other', specialties: ['暖通'] }];
    expect(shouldDetachAuthorization(current, prior)).toBe(false);
  });

  it('does not let repeated historical grants hide a new unrelated action or detach a restrictions-only edit', () => {
    const prior = grants(...Array.from({ length: 90 }, (_, index) => ({
      ...allow, id: 'legacy-' + index, buildings: null, specialties: null,
    })));
    const current = role({ ...structuredClone(prior), denyPages: ['/operations-kb'] });
    expect(shouldDetachAuthorization(current, prior)).toBe(false);
    current.overrides.rules.push({ ...allow, id: 'new', actions: ['delete'] });
    expect(shouldDetachAuthorization(current, prior)).toBe(true);
  });

  it('distinguishes a true additional page from inherited and denied entries', () => {
    const current = role({ ...grants(), allowPages: ['/operations-kb'] });
    expect(shouldDetachAuthorization(current)).toBe(false);
    current.overrides.allowPages.push('/operations-architecture');
    expect(shouldDetachAuthorization(current)).toBe(true);
    expect(shouldDetachAuthorization(current, structuredClone(current.overrides))).toBe(false);
    expect(shouldDetachAuthorization(role({ ...grants(), denyPages: ['/operations-kb'] }))).toBe(false);
  });

  it('uses native and transferred grants without turning duplicate permissions into extra rights', () => {
    const current = role(grants(allow));
    current.baseline.nativeRole = 'professional_engineer';
    const account = { building: 'A楼' as const, buildings: ['A楼', 'B楼'] as ['A楼', 'B楼'], specialties: ['电气'] as ['电气'] };
    expect(shouldDetachAuthorization(current, undefined, account)).toBe(false);
    expect(shouldDetachAuthorization(current, undefined, { ...account, specialties: ['暖通'] })).toBe(true);
    current.baseline.grantSnapshots = [{ baseline: { nativeRole: null, pages: [], rules: [allow] },
      scope: { building: null }, overrides: grants() }];
    expect(shouldDetachAuthorization(current, undefined, { ...account, specialties: ['暖通'] })).toBe(false);
  });

  it('leaves administrator, backup and already independent bindings untouched', () => {
    const current = role(grants(allow));
    expect(shouldDetachAuthorization(current, undefined, { id: SITE_MEMBER_BACKUP_ACCOUNT_ID })).toBe(false);
    expect(shouldDetachAuthorization({ ...current, mode: 'independent' })).toBe(false);
    expect(shouldDetachAuthorization({ ...current, baseline: { ...current.baseline, nativeRole: 'admin' } })).toBe(false);
  });
});
