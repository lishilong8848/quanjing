import type { FeatureGrant } from './feature-authorization';
import type { ManagedAccount } from './access-configuration.interface';
import { SITE_MEMBER_BACKUP_ACCOUNT_ID } from './site-member-backup';

export interface FeatureGrantRequest {
  expectedRevision: number;
  clientMutationId: string;
  accountIds: string[];
  grants: FeatureGrant[];
}
export interface FeatureGrantPreview {
  revision: number;
  confirmation: string;
  accounts: { id: string; name: string; changed: boolean; detached: boolean; linked: boolean }[];
}
export type FeatureGrantConfirmation = FeatureGrantRequest & { confirmation: string };

export function canReceiveFeatureGrant(account: ManagedAccount, appId: string): boolean {
  return account.enabled && !account.deleted && !account.permissionsRevoked && !account.reactivationRequired &&
    account.personnelActive !== false && account.id !== SITE_MEMBER_BACKUP_ACCOUNT_ID && account.role !== 'admin' &&
    !!appId && (account.kind === 'feishu' ? account.appId === appId :
      account.loginMethod === 'personnel-password' && account.personnelActive === true && account.personnelAppId === appId);
}
