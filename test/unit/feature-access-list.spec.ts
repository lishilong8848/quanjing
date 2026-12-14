import type { AccessConfigurationResponse, ManagedAccount } from '../../shared/access-configuration.interface';
import type { EffectiveAuthorization } from '../../shared/authorization-profile';
import type { PersonalPermissionRule } from '../../shared/business-permissions';
import { featureAccessCount, featureAccessGroups, featureAccessRows, prepareFeatureAccounts, type FeatureSelection } from '../../client/src/pages/SystemConfiguration/feature-access';

function account(input: Partial<ManagedAccount> = {}): ManagedAccount {
  return { id: 'fixture', kind: 'feishu', name: '测试甲', appId: 'app', enabled: true, deleted: false,
    version: 1, source: 'configuration', building: null, role: 'guest', ...input };
}
function rule(module: PersonalPermissionRule['module'], actions: PersonalPermissionRule['actions'], input: Partial<PersonalPermissionRule> = {}): PersonalPermissionRule {
  return { id: 'rule', module, effect: 'allow', actions, buildings: null, specialties: null, ...input };
}
function profile(rules: PersonalPermissionRule[] = []): EffectiveAuthorization {
  return { mode: 'independent', baseline: { nativeRole: null, pages: [], rules: [] },
    overrides: { allowPages: [], denyPages: [], rules } };
}
function rows(module: FeatureSelection, ...accounts: ManagedAccount[]) {
  const data: AccessConfigurationResponse = { appId: 'app', accounts, audit: [], cardRules: [], revision: 1 };
  return featureAccessRows(prepareFeatureAccounts(data), module);
}

describe('配置 · 按功能反查人员权限', () => {
  it('preserves the exact building-specialty pairs and does not cross product sources', () => {
    const effective = profile([
      rule('inventory', ['read', 'update'], { id: 'A', buildings: ['A楼', 'H楼'], specialties: ['弱电'] }),
      rule('inventory', ['read', 'update'], { id: 'B', buildings: ['B楼'], specialties: ['电气'] }),
      rule('inventory', ['update'], { id: 'deny', effect: 'deny', buildings: ['H楼'], specialties: ['弱电'] }),
    ]);
    effective.mode = 'follow';
    effective.baseline.rules = [rule('inventory', ['read'], { buildings: ['110站'], specialties: ['消防'] })];
    const [row] = rows('inventory', account({ effectiveAuthorization: effective }));
    expect(row).toMatchObject({ entry: true, state: 'active' });
    expect(row.grants).toEqual(expect.arrayContaining([
      { actions: ['read'], source: '个人增补', scope: 'A楼、H楼 · 弱电 / B楼 · 电气' },
      { actions: ['read'], source: '角色模板', scope: '110站 · 消防' },
      { actions: ['update'], source: '个人增补', scope: 'A楼 · 弱电 / B楼 · 电气' },
    ]));
    expect(row.restrictions).toEqual([{ actions: ['update'], source: '明确限制', scope: 'H楼 · 弱电' }]);
  });

  it('isolates the actions of modules sharing a single page', () => {
    const member = account({ effectiveAuthorization: profile([rule('file_publication', ['read', 'create'])]) });
    expect(rows('file_publication', member)[0].grants).toEqual([
      { actions: ['read', 'create'], source: '个人增补', scope: '不分楼栋和专业' },
    ]);
    expect(rows('file_publication_table', member)[0]).toMatchObject({ entry: true, state: 'none', grants: [] });
  });

  it('shows creation-only applications, missing entry and missing read scope separately', () => {
    const [self] = rows('leave_requests', account({ effectiveAuthorization: profile([rule('leave_requests', ['create'])]) }));
    expect(self).toMatchObject({ entry: false, direct: true, state: 'active', condition: expect.stringContaining('独立申请入口') });
    const [hidden, limited] = rows('inventory',
      account({ effectiveAuthorization: profile([rule('inventory', ['update'])]) }),
      account({ effectiveAuthorization: profile([rule('inventory', ['update'], { buildings: ['H楼'] }),
        rule('inventory', ['read'], { id: 'read-a', buildings: ['A楼'] })]) }));
    expect(hidden).toMatchObject({ entry: false, state: 'hidden' });
    expect(limited).toMatchObject({ entry: true, state: 'active', condition: expect.stringContaining('同范围') });
  });

  it('never credits a missing or invalid snapshot with built-in privileges', () => {
    const binding = { mode: 'follow' as const, templateId: 'fixture' };
    const invalid = profile();
    invalid.baseline.nativeRole = 'admin';
    for (const row of rows('purchase', account({ authorizationBinding: binding, role: 'editor' }),
      account({ role: 'editor', effectiveAuthorization: invalid }))) {
      expect(row).toMatchObject({ state: 'unknown', entry: false, grants: [] });
    }
  });

  it('restricts inactive and revoked accounts, even if the old native role was admin', () => {
    const admin = { role: 'admin' as const };
    const result = rows('purchase', account({ ...admin, enabled: false }), account({ ...admin, deleted: true }),
      account({ ...admin, personnelActive: false }), account({ ...admin, reactivationRequired: true }),
      account({ ...admin, loginMethod: 'personnel-password', passwordConfigured: false }),
      account({ ...admin, permissionsRevoked: true, guestLoginAllowed: true }));
    expect(result.map(row => row.state)).toEqual(['disabled', 'disabled', 'disabled', 'disabled', 'disabled', 'none']);
    expect(featureAccessGroups(result, '', 'approve', '')).toEqual([]);
  });

  it('keeps a verified member’s conditional cross-inspection entry separate from general risk access', () => {
    const effective = profile();
    effective.baseline = { nativeRole: 'site_member', pages: ['/risk-inspection-dashboard/cross'],
      rules: [rule('risk', ['read'], { effect: 'deny' })] };
    const member = account({ id: 'feishu-' + 'a'.repeat(64), role: 'site_member', effectiveAuthorization: effective });
    const [row, backup] = rows('risk', member, { ...member, id: 'local-site_member-all' });
    expect(row).toMatchObject({ entry: false, state: 'conditional', grants: [
      { source: '交叉互查独立入口', scope: '仅本人在职楼栋', actions: ['read', 'update'] },
    ] });
    expect(backup).toMatchObject({ entry: false, state: 'none', grants: [] });
    effective.overrides.rules.push(rule('risk', ['update'], { effect: 'deny' }));
    expect(rows('risk', member)[0].grants[0].actions).toEqual(['read']);
  });

  it('does not credit a different application or an unconfigured shared login', () => {
    const oldApplication = account({ role: 'admin', appId: 'other' });
    const missingPassword = account({ role: 'admin', kind: 'local', passwordConfigured: false });
    expect(rows('purchase', oldApplication, missingPassword).map(row => row.state)).toEqual(['disabled', 'disabled']);
  });

  it('groups only verified identities, preserves each login status, and filters by name or granted action', () => {
    const member = account({ name: 'Tester', siteMember: true, personnelIdentity: 'personA', role: 'admin' });
    const password = { ...member, id: 'password', personnelAppId: 'app', kind: 'local' as const,
      loginMethod: 'personnel-password' as const, passwordConfigured: false };
    const result = rows('inventory', member, password,
      { ...member, id: 'external', external: true, role: 'guest' },
      { ...member, id: 'other', name: '乙', personnelIdentity: 'personB', role: 'guest' });
    const found = featureAccessGroups(result, ' test ', '', '');
    expect(found.map(group => group.map(row => row.account.id))).toEqual([['fixture', 'password'], ['external']]);
    expect(featureAccessGroups(result, '', 'delete', '').flat().map(row => row.account.id)).toEqual(['fixture']);
    expect(featureAccessGroups(result, '', '', 'none').flat().map(row => row.account.id).sort()).toEqual(['external', 'other']);
    expect(featureAccessGroups(result, '', '', 'disabled').flat().map(row => row.account.id)).toEqual(['password']);
  });

  it('uses the live borrow fallback and recomputes after a change without retaining previous grants', () => {
    const effective = profile([rule('inventory', ['read', 'create'], { buildings: ['B楼'] })]);
    const person = account({ effectiveAuthorization: effective });
    const before = rows('inventory', person);
    expect(before[0].grants[0]).toMatchObject({ actions: ['read', 'create', 'borrow'], scope: 'B楼 · 全部专业' });
    effective.overrides.rules.push(rule('inventory', ['borrow'], { id: 'limit', effect: 'deny' }));
    const after = rows('inventory', person);
    expect(featureAccessGroups(after, '', 'borrow', '')).toHaveLength(0);
    expect(featureAccessGroups(before, '', 'borrow', '')).toHaveLength(1);
  });

  it.each(['inventory', 'purchase', 'contracts'] as const)('requires all building and specialty combinations for %s notifications', module => {
    const effective = profile([rule(module, ['notify'], { buildings: ['110站'] })]);
    effective.baseline.rules = [rule(module, ['read']), rule(module, ['notify'], {
      id: 'six', buildings: ['A楼', 'B楼', 'C楼', 'D楼', 'E楼', 'H楼'],
    })];
    const member = account({ effectiveAuthorization: effective });
    const complete = rows(module, member);
    expect(complete[0].notificationWarning).toBeUndefined();
    expect(complete[0].grants.some(group => group.source === '自定义')).toBe(true);
    expect(featureAccessGroups(complete, '', 'notify', '')).toHaveLength(1);
    effective.overrides.rules.push(rule(module, ['notify'], {
      id: 'deny-one', effect: 'deny', buildings: ['D楼'], specialties: ['暖通'],
    }));
    const partial = rows(module, member);
    expect(partial[0].notificationWarning).toContain('41/42');
    expect(featureAccessGroups(partial, '', 'notify', '')).toHaveLength(0);
    expect(featureAccessGroups(partial, '', 'read', '')).toHaveLength(1);
    expect(partial[0].restrictions).toEqual([{ actions: ['notify'], source: '明确限制', scope: 'D楼 · 暖通' }]);
    const single = rows(module, account({ effectiveAuthorization: profile([rule(module, ['notify'], { buildings: ['A楼'] })]) }));
    expect(single[0]).toMatchObject({ notificationWarning: expect.stringContaining('6/42'), grants: [], state: 'none' });
  });

  it('counts verified people once, separates shared accounts, and excludes inactive accounts', () => {
    const member = account({ role: 'admin', siteMember: true, personnelIdentity: 'personA' });
    const result = rows('inventory', member,
      { ...member, id: 'password', kind: 'local', loginMethod: 'personnel-password', personnelAppId: 'app' },
      account({ id: 'shared', role: 'admin', kind: 'local' }), account({ id: 'inactive', role: 'admin', enabled: false }));
    expect(featureAccessCount(featureAccessGroups(result, '', 'notify', ''))).toEqual({ people: 1, shared: 1 });
  });
});

describe('独立入口按登录身份反查', () => {
  const personal = account({ id: 'feishu-' + 'b'.repeat(64), role: 'site_member', siteMember: true });
  const backup = account({ id: 'local-site_member-all', role: 'site_member', kind: 'local' });
  const visitor = account({ id: 'visitor' });
  const custom = account({ id: 'feishu-' + 'c'.repeat(64), role: 'guest', effectiveAuthorization: profile() });

  it.each([
    ['/attendance-corrections', [true, false, false, true]],
    ['/immersive-sandbox', [true, true, false, true]],
    ['/ali-drill-review', [true, true, false, true]],
    ['/risk-inspection-dashboard/cross', [true, false, false, false]],
  ] as const)('uses the dedicated guard for %s, without assigning any operation', (page, expected) => {
    const result = rows(page, personal, backup, visitor, custom);
    expect(result.map(row => row.entry)).toEqual(expected);
    expect(result.every(row => !row.grants.length && !!row.condition)).toBe(true);
    expect(featureAccessGroups(result, '', 'approve', '')).toEqual([]);
    const effectiveAuthorization = profile();
    effectiveAuthorization.baseline.pages = [page];
    effectiveAuthorization.overrides.denyPages = [page];
    expect(rows(page, { ...personal, effectiveAuthorization })[0]).toMatchObject({
      state: 'none', entry: false, condition: expect.stringContaining('明确限制'),
    });
    expect(rows(page, { ...personal, enabled: false })[0]).toMatchObject({ state: 'disabled', entry: false });
  });

  it('distinguishes dedicated cross entry from risk dashboard access and refuses to infer any writing power', () => {
    const page = '/risk-inspection-dashboard/cross';
    const effective = profile();
    effective.baseline.pages = [page];
    const [member, independent] = rows(page, { ...personal, effectiveAuthorization: effective }, { ...custom, effectiveAuthorization: effective });
    expect(member).toMatchObject({ entry: true, grants: [], condition: expect.stringContaining('在职楼栋') });
    expect(independent).toMatchObject({ entry: true, grants: [], condition: expect.stringContaining('风险排查') });
  });

  it('does not restore a denied cross entry from the allowed risk parent page', () => {
    const effective = profile([rule('risk', ['read', 'update'])]);
    effective.baseline.pages = ['/risk-inspection-dashboard'];
    effective.overrides.denyPages = ['/risk-inspection-dashboard/cross'];
    const actor = { ...custom, effectiveAuthorization: effective };
    expect(rows('risk', actor)[0].entry).toBe(true);
    expect(rows('/risk-inspection-dashboard/cross', actor)[0]).toMatchObject({
      entry: false, state: 'none', grants: [], condition: expect.stringContaining('明确限制'),
    });
  });
});
