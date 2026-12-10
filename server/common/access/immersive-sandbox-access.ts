import type { Request } from 'express';
import type { AccessPrincipal } from '../../../shared/access-control.interface';

export function canManageImmersiveSandbox(principal?: AccessPrincipal): boolean {
  return principal?.role === 'admin' && !principal.impersonation && !principal.requiresPasswordChange;
}

export function isImmersiveSandboxWriteOrigin(request: Request): boolean {
  const origin = request.headers.origin;
  const site = request.headers['sec-fetch-site'];
  if (typeof origin !== 'string' || site === 'cross-site' || site === 'same-site') return false;
  try {
    const url = new URL(origin);
    if (url.origin !== origin || !['https:', 'http:'].includes(url.protocol)) return false;
    // The frontend dev proxy rewrites Host. Browser fetch metadata still verifies the real origin.
    if (site === 'same-origin') return true;
    const expected = process.env.PUBLIC_BASE_URL?.trim() || `${request.protocol}://${request.get('host')}`;
    return new URL(expected).origin === origin;
  } catch {
    return false;
  }
}
