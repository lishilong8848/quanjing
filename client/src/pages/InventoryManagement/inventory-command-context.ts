import type { AccessPrincipal } from '@shared/access-control.interface';

export function inventoryCommandIdentity(principal: AccessPrincipal & { principalFingerprint?: string | null }): string {
  return JSON.stringify([
    principal.accountId || principal.principalFingerprint || '',
    principal.impersonation?.actorAccountId || '',
    principal.authorizationVersion ?? null,
    principal.role,
    principal.purchaseBuilding,
    principal.buildings || [],
    principal.specialties || [],
    principal.effectiveAuthorization || null,
    principal.personalRules || [],
  ]);
}

export function inventoryCommandError(error: unknown): string {
  const value = (error || {}) as {
    response?: { data?: { message?: unknown } };
    message?: string;
    code?: string;
    name?: string;
  };
  const message = value.response?.data?.message;
  if (typeof message === 'string') return message;
  if (Array.isArray(message)) return message.join('；');
  if (['ECONNABORTED', 'ETIMEDOUT'].includes(value.code || '') || value.name === 'TimeoutError')
    return '请求超时，保存结果待确认，请保留草稿并重试';
  return value.message || '未能确认保存结果，请保留草稿并重试';
}
