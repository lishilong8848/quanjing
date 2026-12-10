import type { AccessPrincipal } from '@shared/access-control.interface';
import { hasBusinessPermissionSomewhere, type BusinessModule } from '@shared/business-permissions';

export const CREATE_ONLY_APPLICATIONS = [
  { path: '/monthly-schedule/apply/leave', module: 'leave_requests' },
  { path: '/monthly-schedule/apply/overtime', module: 'overtime_requests' },
  { path: '/purchase-inventory-management/apply/new', module: 'purchase' },
] as const;

export function canAccessCreateOnlyPage(access: AccessPrincipal, pathname: string): boolean {
  const entry = CREATE_ONLY_APPLICATIONS.find(item => item.path === pathname.toLowerCase().replace(/\/+$/, ''));
  return !!access.effectiveAuthorization && !!entry && hasBusinessPermissionSomewhere(access, { module: entry.module, action: 'create' });
}

export function createOnlyApplicationPath(module: BusinessModule): string | undefined {
  return CREATE_ONLY_APPLICATIONS.find(entry => entry.module === module)?.path;
}
