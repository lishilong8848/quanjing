import { createHash, createHmac } from 'node:crypto';
import type { ManagedAccount } from '../../../shared/access-configuration.interface';
import type { AccessConfigurationDirectory } from '../../common/access/access-configuration.directory';
import type { AccessConfigurationService } from '../../common/access/access-configuration.service';
import { OPEN_ID_PATTERN } from '../../common/access/access-configuration.validation';
import { feishuIdentityFingerprint } from '../../common/access/feishu-access-approved-grants';
import { readAccessCookie } from '../../common/access/unified-access.guard';
import type { UnifiedAccessService } from '../../common/access/unified-access.service';
import { getEffectiveFeishuAppCredentials } from '../../common/config/external-services.config';

export type TrainingSessionResolver = (cookie: string, method: string, path: string) =>
  Promise<{ identity: string; time: string; signature: string } | undefined>;

function active(account?: ManagedAccount): account is ManagedAccount {
  return !!account?.enabled && !account.deleted && !account.permissionsRevoked &&
    !account.reactivationRequired && account.personnelActive !== false && account.role !== 'guest';
}

// The authenticated account determines privileges. Its verified Feishu alias supplies only identity.
export async function signTrainingSession(
  cookie: string, method: string, path: string, access: UnifiedAccessService,
  config: AccessConfigurationService, directory: AccessConfigurationDirectory,
): ReturnType<TrainingSessionResolver> {
  if (!access.isAccessControlEnabled()) return;
  const { value } = readAccessCookie(cookie, access);
  if (!value) return;
  const { principal, expiresAt } = access.readSession(value);
  const { accountId, authorizationVersion, role } = principal;
  if (!expiresAt || expiresAt <= Date.now() || !accountId || !authorizationVersion ||
      principal.impersonation || principal.requiresPasswordChange || role === 'guest') return;
  const { appId, appSecret } = getEffectiveFeishuAppCredentials();
  if (!appId || !appSecret || appId !== process.env.FEISHU_APP_ID?.trim()) return;
  const snapshot = config.snapshot();
  if (snapshot.appId !== appId) return;
  const account = snapshot.accounts.find(row => row.id === accountId);
  if (!active(account) || account.version !== authorizationVersion || account.role !== role) return;
  const admin = role === 'admin' && account.building === null && !account.buildings?.length &&
    (!account.effectiveAuthorization || account.effectiveAuthorization.baseline.nativeRole === 'admin');
  let uid: string | undefined;
  let name = account.name.trim();
  // Global admins do not need a deliverable card address. Never invent an open_id for them.
  if (admin && (account.kind === 'local' || !account.openId)) {
    if (account.kind === 'feishu' && (account.appId !== appId || !/^[a-f0-9]{64}$/.test(account.identityHash || '') ||
        accountId !== 'feishu-' + account.identityHash || !config.canUseFeishuBusinessIdentity(accountId, appId))) return;
    uid = 'local_' + createHash('sha256').update(accountId).digest('hex');
  } else {
    const aliasId = account.kind === 'local' ? config.verifiedPersonnelFeishuAccountId(principal) : accountId;
    const alias = snapshot.accounts.find(row => row.id === aliasId);
    if (!active(alias) || alias.kind !== 'feishu' || alias.appId !== appId ||
        !alias.identityHash || alias.id !== 'feishu-' + alias.identityHash) return;
    uid = alias.openId;
    if (!uid) {
      // Older approved accounts only store the app-scoped fingerprint. Never join by name.
      const source = await directory.read();
      if (source.appId !== appId || !source.personnelComplete || !Number.isSafeInteger(source.snapshotAt) ||
          Math.abs(Date.now() - source.snapshotAt) > 300_000) return;
      const matches = source.employees.filter(person => !person.inactive && OPEN_ID_PATTERN.test(person.openId) &&
        feishuIdentityFingerprint(appId, person.openId) === alias.identityHash);
      if (matches.length !== 1) return;
      uid = matches[0].openId;
      name = matches[0].name.trim();
      // A directory refresh can outlive a logout or account change.
      const current = access.readSession(value);
      if (!current.expiresAt || current.expiresAt <= Date.now() || current.principal.impersonation ||
          current.principal.requiresPasswordChange || current.principal.accountId !== accountId ||
          current.principal.authorizationVersion !== authorizationVersion || current.principal.role !== role) return;
    }
    if (!OPEN_ID_PATTERN.test(uid) || feishuIdentityFingerprint(appId, uid) !== alias.identityHash ||
        !config.canUseFeishuBusinessIdentity(alias.id, appId)) return;
    const linked = config.feishuPrincipal(uid, appId);
    if (!linked || linked.impersonation || linked.accountId !== alias.id ||
        linked.authorizationVersion !== alias.version || linked.role !== alias.role) return;
  }
  const current = config.currentPrincipal(accountId, authorizationVersion);
  if (!current || current.impersonation || current.requiresPasswordChange || current.role !== role ||
      current.accountId !== accountId || !name || name.length > 160) return;
  const identity = Buffer.from(JSON.stringify({ uid, name, admin })).toString('base64url');
  const time = String(Math.floor(Date.now() / 1000));
  const signature = createHmac('sha256', appSecret)
    .update(['etraining-session-v1', time, method, path, identity].join('\n')).digest('hex');
  return { identity, time, signature };
}
