import { BUILDING_ADMIN_BUILDINGS, type AccessPrincipal, type BuildingAdminBuilding } from './access-control.interface';
import { BUSINESS_ACTION_LABELS, BUSINESS_PERMISSION_CATALOG, businessModuleDefinition, configurableBusinessActions, createBusinessPermissionEvaluator, personalPermissionPagePaths, type BusinessAction, type BusinessModule, type PersonalPermissionRule } from './business-permissions';
import { createPermissionCatalog } from './permission-catalog';
import { RETIRED_EXHAUST_VALVE_PAGE } from './page-access';
import { PROFESSIONAL_SPECIALTIES, type ProfessionalSpecialty } from './professional-access';

export type RequestedPermission =
  | { kind: 'page'; path: string }
  | { kind: 'action'; module: BusinessModule; action: BusinessAction; buildings: BuildingAdminBuilding[] | null; specialties: ProfessionalSpecialty[] | null };

export interface CreatePersonnelPermissionRequest {
  clientMutationId: string;
  permissions: RequestedPermission[];
  reason: string;
}

export interface ReviewPersonnelPermissionRequest {
  clientMutationId: string;
  requestId: string;
  expectedRequestVersion: number;
  decision: 'approve' | 'reject';
  comment?: string;
}

export interface UpdatePersonnelPermissionRequest {
  clientMutationId: string;
  requestId: string;
  expectedRequestVersion: number;
  reason: string;
}
export type CancelPersonnelPermissionRequest = Omit<UpdatePersonnelPermissionRequest, 'reason'>;
export interface PersonnelRequestCapacity {
  level: 'normal' | 'warning' | 'full';
  bytes: number; maxBytes: number;
  requests: number; maxRequests: number;
  mutations: number; maxMutations: number;
  auditEntries: number; maxAuditEntries: number;
}
export interface PersonnelPermissionRequestSummary {
  total: number; pending: number; approved: number; rejected: number; cancelled: number;
  capacity: PersonnelRequestCapacity;
}

export interface PersonnelPermissionRequest {
  id: string;
  version: number;
  accountId: string;
  applicantName: string;
  permissions: RequestedPermission[];
  reason: string;
  status: 'pending' | 'approved' | 'rejected' | 'cancelled';
  createdAt: string;
  updatedAt: string;
  reviewerAccountId?: string;
  reviewerName?: string;
  comment?: string;
  verifiedConfigurationRevision?: number;
  administratorNotice?: 'pending' | 'sent' | 'attention';
  /** Advisory only. Missing read access must be requested or explicitly assigned, never inferred. */
  entryWarnings?: string[];
  /** Read-only current permission check; does not imply approval duties or document-state eligibility. */
  currentEffect?: 'current' | 'partial' | 'none' | 'unavailable';
  currentEffectRevision?: number | null;
}

const catalogPages = createPermissionCatalog().pages;
const requestablePages = new Set<string>(catalogPages.map(page => page.path));
const localPages = new Set<string>(catalogPages.filter(page => page.kind !== 'external').map(page => page.path));
export const isScopedPermissionRequestPage = (path: string) => BUSINESS_PERMISSION_CATALOG.some(item => item.page === path && item.scoped);

/** Preview selected view grants without adding them to an account or widening an operation's scope. */
export function permissionRequestEntryWarnings(principal: AccessPrincipal, permissions: RequestedPermission[], preview = false, inherited: readonly string[] = []): string[] {
  const relevant = permissions.filter(permission => permission.kind === 'page'
    ? isScopedPermissionRequestPage(permission.path)
    // The procurement application has its own create-only route.
    : businessModuleDefinition(permission.module).scoped && permission.action !== 'read' &&
      !(permission.module === 'purchase' && permission.action === 'create'));
  if (!relevant.length) return [];
  const profile = principal.effectiveAuthorization;
  let effective = principal;
  if (preview) {
    const rules = [...(profile?.overrides.rules || principal.personalRules || [])];
    for (const permission of permissions) {
      if (permission.kind === 'action' && permission.action === 'read' && rules.length < 100) {
        let id = `request-preview-${rules.length}`;
        while (rules.some(rule => rule.id === id)) id += '-r';
        const { module, buildings, specialties } = permission;
        const rule: PersonalPermissionRule = { id, module, actions: ['read'], buildings, specialties, effect: 'allow' };
        rules.push(rule);
      }
    }
    effective = { ...principal, personalRules: rules,
      ...(profile ? { effectiveAuthorization: { ...profile, overrides: { ...profile.overrides, rules } } } : {}) };
  }
  let pages: string[] | undefined;
  const hasPage = (path: string) => (pages ??= personalPermissionPagePaths(effective, inherited)).includes(path);
  const evaluate = createBusinessPermissionEvaluator(effective);
  const warnings = new Set<string>();
  for (const permission of relevant) {
    if (permission.kind === 'page') {
      if (!hasPage(permission.path)) {
        const label = catalogPages.find(page => page.path === permission.path)?.label || '该页面';
        warnings.add(`${label}缺少可查看的数据范围。请选择实际需要的楼栋和专业，并一并申请对应功能的「查看」。`);
      }
      continue;
    }
    const { module, action } = permission;
    const definition = businessModuleDefinition(module);
    const missing = (permission.buildings ?? BUILDING_ADMIN_BUILDINGS).some(building => (permission.specialties ?? PROFESSIONAL_SPECIALTIES)
      .some(specialty => !evaluate({ module, action: 'read', building, specialty }).allowed));
    if (missing || !hasPage(definition.page)) {
      warnings.add(`${definition.label}的「${BUSINESS_ACTION_LABELS[action]}」缺少同范围的「查看」权限。缺少查看权限的楼栋或专业无法从页面办理。`);
    }
  }
  return [...warnings];
}
function selection(value: unknown, options: readonly string[]): boolean {
  return value === null || (Array.isArray(value) && value.length > 0 && value.length <= options.length &&
    value.every(item => typeof item === 'string' && options.includes(item)) && new Set(value).size === value.length);
}

/** Registered external pages grant only this platform's entry; actions remain local business capabilities. */
export function validRequestedPermissions(value: unknown, allowRetired = false): value is RequestedPermission[] {
  if (!Array.isArray(value) || !value.length || value.length > 20) return false;
  return value.every(item => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return false;
    if (item.kind === 'page') return Object.keys(item).sort().join(',') === 'kind,path' &&
      (requestablePages.has(item.path) || (allowRetired && item.path === RETIRED_EXHAUST_VALVE_PAGE));
    if (item.kind !== 'action' || Object.keys(item).sort().join(',') !== 'action,buildings,kind,module,specialties') return false;
    const historicalStocktake = allowRetired && item.module === 'stocktake';
    const definition = historicalStocktake ? businessModuleDefinition('stocktake') : BUSINESS_PERMISSION_CATALOG.find(module => module.id === item.module);
    return !!definition && (localPages.has(definition.page) || (allowRetired && definition.page === RETIRED_EXHAUST_VALVE_PAGE)) &&
      (historicalStocktake ? ['read', 'export', 'create', 'update', 'confirm', 'delete'].includes(item.action) : configurableBusinessActions(definition.id).includes(item.action)) &&
      selection(item.buildings, BUILDING_ADMIN_BUILDINGS) && selection(item.specialties, PROFESSIONAL_SPECIALTIES) &&
      (definition.scoped || (item.buildings === null && item.specialties === null));
  });
}

export function canonicalRequestedPermissions(value: RequestedPermission[]): RequestedPermission[] {
  const items = value.map(item => item.kind === 'page' ? { kind: 'page' as const, path: item.path } : {
    kind: 'action' as const, module: item.module, action: item.action,
    buildings: item.buildings === null ? null : BUILDING_ADMIN_BUILDINGS.filter(building => item.buildings!.includes(building)),
    specialties: item.specialties === null ? null : PROFESSIONAL_SPECIALTIES.filter(specialty => item.specialties!.includes(specialty)),
  });
  return [...new Map(items.map(item => [JSON.stringify(item), item])).entries()].sort(([a], [b]) => a.localeCompare(b)).map(([, item]) => item);
}
