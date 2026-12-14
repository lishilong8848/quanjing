import { legacyAuthorizationOverrides, legacyAuthorizationPolicy, legacyScopedReadAllowed } from '../../server/common/access/legacy-authorization-migration';
import type { ManagedAccount } from '../../shared/access-configuration.interface';
import { BUILDING_ADMIN_BUILDINGS, type AccessPrincipal } from '../../shared/access-control.interface';
import { createBusinessPermissionEvaluator, personalPermissionPagePaths } from '../../shared/business-permissions';
import { canReadPage, RETIRED_EXHAUST_VALVE_PAGE } from '../../shared/page-access';
import { PROFESSIONAL_SPECIALTIES } from '../../shared/professional-access';

describe('professional role migration with omitted building', () => {
  it.each(['professional_admin', 'professional_engineer'] as const)('keeps the V1 %s boundary and the retired page closed', role => {
    const legacy: ManagedAccount = {
      id: 'synthetic-member', kind: 'feishu', name: '合成专业账号', role, specialties: ['消防', 'EHS'],
      building: role === 'professional_admin' ? null : 'A楼',
      ...(role === 'professional_engineer' && { buildings: [...BUILDING_ADMIN_BUILDINGS] }),
      version: 1, enabled: true, deleted: false, source: 'configuration',
    };
    const baseline = legacyAuthorizationPolicy(role);
    const { overrides, checks } = legacyAuthorizationOverrides(legacy, baseline);
    expect(checks).toContainEqual({ module: 'exhaust_valves', action: 'read', checkedTargets: 233, equivalent: true });
    const principal: AccessPrincipal = {
      role, purchaseBuilding: legacy.building, buildings: legacy.buildings, specialties: legacy.specialties,
      effectiveAuthorization: { mode: 'independent', baseline, overrides },
    };
    const read = createBusinessPermissionEvaluator(principal);
    const action = { module: 'exhaust_valves', action: 'read' } as const;
    expect(read({ ...action, specialty: '消防' }).allowed).toBe(role === 'professional_admin');
    expect(read({ ...action, building: 'A楼' }).allowed).toBe(false);
    expect(read({ ...action, specialty: ['消防', '电气'] }).allowed).toBe(false);
    for (const building of [...BUILDING_ADMIN_BUILDINGS, undefined]) {
      for (const specialty of [...PROFESSIONAL_SPECIALTIES, undefined]) {
        const target = { ...action, building, specialty };
        expect(read(target).allowed).toBe(legacyScopedReadAllowed(legacy, target));
      }
    }
    const pages = personalPermissionPagePaths(principal, []);
    expect(pages).not.toContain(RETIRED_EXHAUST_VALVE_PAGE);
    expect(canReadPage(role, RETIRED_EXHAUST_VALVE_PAGE, pages)).toBe(false);
  });
});
