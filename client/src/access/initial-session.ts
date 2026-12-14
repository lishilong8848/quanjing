import type { AccessSessionResponse } from '@shared/access-control.interface';
import { FEISHU_AUTH_QUERY_KEY } from '../navigation/feishu-auth-route';

type Session = AccessSessionResponse & { sessionCookieStatus?: string };
type ReadSession = () => Promise<Session>;
let boot: { href: string; started: number; result: Promise<Session | undefined>; cancel: () => void } | undefined;

// Only the standalone same-origin shell uses this read. No login, renewal,
// permission change or callback confirmation may consume the startup response.
export function beginInitialSession() {
  if (boot || typeof fetch !== 'function' || typeof AbortController === 'undefined' ||
      document.visibilityState === 'hidden' || new URLSearchParams(location.search).has(FEISHU_AUTH_QUERY_KEY)) return;
  const controller = new AbortController();
  const cancel = () => {
    controller.abort();
    if (boot?.cancel === cancel) boot = undefined;
  };
  const timeout = window.setTimeout(cancel, 10_000);
  const forget = () => {
    window.removeEventListener('pagehide', cancel);
    window.removeEventListener('storage', cancel);
    document.removeEventListener('visibilitychange', cancel);
  };
  window.addEventListener('pagehide', cancel);
  window.addEventListener('storage', cancel);
  document.addEventListener('visibilitychange', cancel);
  const href = location.href;
  const result = fetch('/api/access/session', {
    credentials: 'same-origin', mode: 'same-origin', cache: 'no-store', redirect: 'error',
    signal: controller.signal, headers: { Accept: 'application/json' },
  }).then(async response => {
    if (!response.ok || !response.headers.get('content-type')?.includes('application/json')) return;
    const data = await response.json() as Session;
    if (typeof data?.role !== 'string' || !data.capabilities) return;
    const status = response.headers.get('x-access-session-cookie');
    return status && ['absent','duplicate','malformed','rejected','valid','disabled'].includes(status)
      ? { ...data, sessionCookieStatus: status } : data;
  }).catch(() => undefined);
  boot = {
    href, started: performance.now(), cancel,
    result: result.then(data => controller.signal.aborted ? undefined : data),
  };
  // Even an application chunk that failed to mount must release its listeners.
  controller.signal.addEventListener('abort', () => { clearTimeout(timeout); forget(); }, { once: true });
}

export function consumeInitialSession(fallback: ReadSession): ReadSession {
  const current = boot;
  boot = undefined;
  if (!current) return fallback;
  if (location.href !== current.href || performance.now() - current.started > 1500) {
    current.cancel();
    return fallback;
  }
  let first = true;
  return async () => {
    if (!first) return fallback();
    first = false;
    const data = await current.result;
    current.cancel();
    return data ?? fallback();
  };
}
