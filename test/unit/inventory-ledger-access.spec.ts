import { canEditInventoryLedger, canEditInventoryRecord } from '../../shared/inventory-record-edit-access';
import type { AccessPrincipal, AccessRole } from '../../shared/access-control.interface';
import type { PersonalPermissionRule } from '../../shared/business-permissions';

const A = 'A楼', B = 'B楼', C = 'C楼';
const allow: PersonalPermissionRule = {
  id: 'test', effect: 'allow', module: 'inventory',
  actions: ['update'], buildings: null, specialties: null,
};

describe('canEditInventoryLedger — building scope', () => {
  const scoped = [
    { role: 'building_admin', purchaseBuilding: A, buildings: [A] },
    { role: 'inventory_admin', purchaseBuilding: A, buildings: [A] },
  ] as const satisfies readonly AccessPrincipal[];

  it.each(scoped)('$role on A can edit A, not B', (actor) => {
    expect(canEditInventoryLedger(actor, { building: A })).toBe(true);
    expect(canEditInventoryLedger(actor, { building: B })).toBe(false);
  });
});

describe('multi-building principals (purchaseBuilding A, buildings [A, C])', () => {
  const admins = [
    { role: 'building_admin', purchaseBuilding: A, buildings: [A, C] },
    { role: 'inventory_admin', purchaseBuilding: A, buildings: [A, C] },
  ] as const satisfies readonly AccessPrincipal[];

  it.each(admins)('$role can edit A/C but not B', (actor) => {
    expect(canEditInventoryLedger(actor, { building: A })).toBe(true);
    expect(canEditInventoryLedger(actor, { building: C })).toBe(true);
    expect(canEditInventoryLedger(actor, { building: B })).toBe(false);
  });

  it('honors the authorized buildings when the session omits the legacy primary building', () => {
    const actor = {
      role: 'inventory_admin', purchaseBuilding: null, buildings: [A, C],
      effectiveAuthorization: {
        mode: 'follow',
        baseline: { nativeRole: 'inventory_admin', pages: ['/inventory-management'], rules: [] },
        overrides: { rules: [], allowPages: [], denyPages: [] },
      },
    } as const satisfies AccessPrincipal;
    expect(canEditInventoryLedger(actor, { building: A })).toBe(true);
    expect(canEditInventoryLedger(actor, { building: C })).toBe(true);
    expect(canEditInventoryLedger(actor, { building: B })).toBe(false);
  });
});

describe('canEditInventoryRecord — movement policy unchanged', () => {
  const admin = { role: 'admin', purchaseBuilding: null } as const satisfies AccessPrincipal;
  it('admin (purchaseBuilding:null) keeps movement editing', () =>
    expect(canEditInventoryRecord(admin, { building: A })).toBe(true));
});

describe('ledger editing uses the existing inventory update permission', () => {
  const roles = ['admin', 'editor', 'supply_chain_admin'] as const satisfies readonly AccessRole[];

  it.each(roles)('%s can edit ledger records when inventory update is allowed', (role) => {
    const actor = { role, purchaseBuilding: null } as const satisfies AccessPrincipal;
    expect(canEditInventoryLedger(actor, { building: A })).toBe(true);
    expect(canEditInventoryLedger(actor, { building: B })).toBe(true);
    expect(canEditInventoryLedger(actor, { building: '未配置' })).toBe(false);
  });

  it('matches explicit update grants to the record and respects a password reset', () => {
    const actor = { role: 'site_member', purchaseBuilding: null } as const satisfies AccessPrincipal;
    const granted: AccessPrincipal = { ...actor, personalRules: [{ ...allow, buildings: [A] }] };
    expect(canEditInventoryLedger(actor, { building: A })).toBe(false);
    expect(canEditInventoryLedger(granted, { building: A })).toBe(true);
    expect(canEditInventoryLedger(granted, { building: B })).toBe(false);
    expect(canEditInventoryLedger({ ...granted, requiresPasswordChange: true }, { building: A })).toBe(false);
  });

  const deny: PersonalPermissionRule = { ...allow, id: 'deny', effect: 'deny', specialties: ['暖通'] };
  it('an update grant cannot extend the warehouse role past its own building', () => {
    const actor: AccessPrincipal = { role: 'inventory_admin', purchaseBuilding: A, personalRules: [allow] };
    expect(canEditInventoryLedger(actor, { building: B })).toBe(false);
    expect(canEditInventoryLedger(actor, { building: A })).toBe(true);
  });
  it('lets an explicit personal exception extend a followed role to only the configured building and specialty', () => {
    const principal: AccessPrincipal = {
      role: 'inventory_admin', purchaseBuilding: A, buildings: [A],
      effectiveAuthorization: {
        mode: 'follow', baseline: { nativeRole: 'inventory_admin', pages: ['/inventory-management'], rules: [] },
        overrides: { rules: [{ ...allow, buildings: [B], specialties: ['电气'] }, { ...deny, buildings: [A] }], allowPages: [], denyPages: [] },
      },
    };
    expect(canEditInventoryLedger(principal, { building: B, specialty: '电气' })).toBe(true);
    expect(canEditInventoryLedger(principal, { building: B, specialty: '暖通' })).toBe(false);
    expect(canEditInventoryLedger(principal, { building: C, specialty: '电气' })).toBe(false);
    expect(canEditInventoryLedger(principal, { building: A, specialty: '暖通' })).toBe(false);
    expect(canEditInventoryLedger(principal, { building: A, specialty: '电气' })).toBe(true);
  });
  it('deny on 暖通 blocks the allowed building', () => {
    const actor = {
      role: 'inventory_admin', purchaseBuilding: A, buildings: [A],
      specialties: ['暖通'], personalRules: [deny],
    } as const satisfies AccessPrincipal;
    expect(canEditInventoryLedger(actor, { building: A, specialty: '暖通' })).toBe(false);
    expect(canEditInventoryLedger(actor, { building: A, specialty: '电气' })).toBe(true);
    expect(canEditInventoryLedger(actor, { building: A })).toBe(false);
  });
});
