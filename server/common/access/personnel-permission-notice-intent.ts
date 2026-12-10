import { createHash } from 'node:crypto';
import type { PermissionRequestsState } from './personnel-permission-requests.store';

const digest = (value: string) => createHash('sha256').update(value).digest('hex');
// Normal mutation keys hash JSON arrays. The distinct prefix keeps this intent outside that namespace.
const intentKey = (id: string) => digest('permission-request-notice-v1\0' + id);
export const permissionNoticeFingerprint = (appId: string) => digest('permission-request-notice-app-v1\0' + appId);
export type PermissionNoticeIntent = 'pending' | 'attention' | undefined;

export function permissionNoticeApplication(): string {
  const appId = process.env.FEISHU_APP_ID?.trim() || '';
  return /^cli_[A-Za-z0-9_-]{1,128}$/u.test(appId) ? appId : '';
}

/** An extra entry in the existing, strictly validated mutation index is atomic with saving the request.
 * The older reader can still open this exact schema after code rollback. No historical request is enrolled. */
export function reservePermissionNotice(state: PermissionRequestsState, requestId: string, appId: string): void {
  state.mutations[intentKey(requestId)] = { requestId, fingerprint: permissionNoticeFingerprint(appId) };
}

/** Never route an intent created under a different app to the application currently configured. */
export function readPermissionNotice(state: PermissionRequestsState, requestId: string, currentAppFingerprint?: string): PermissionNoticeIntent {
  const intent = state.mutations[intentKey(requestId)];
  if (!intent || intent.requestId !== requestId) return undefined;
  return intent.fingerprint === currentAppFingerprint ? 'pending' : 'attention';
}
