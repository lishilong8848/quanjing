import { createContext, isValidElement, lazy, type ComponentType } from 'react';
import { matchRoutes, parsePath, type RouteObject } from 'react-router-dom';
import { FEISHU_AUTH_QUERY_KEY } from './feishu-auth-route';

type LoadCode = () => Promise<unknown>;
type ConnectionHint = { saveData?: boolean; effectiveType?: string };
const routeCode = new WeakMap<object, LoadCode>();

export const RouteIntentPreloadContext = createContext<((href: string) => void) | null>(null);

export function rememberRouteCode(component: object, load: LoadCode): void {
  routeCode.set(component, load);
}

export function lazyRoute<T extends ComponentType<never>>(load: () => Promise<{ default: T }>) {
  let pending: Promise<{ default: T }> | undefined;
  const start = () => (pending ??= Promise.resolve().then(load).catch(error => {
    pending = undefined;
    throw error;
  }));
  const component = lazy(start);
  rememberRouteCode(component, start);
  return component;
}

function browserConnection(): ConnectionHint | undefined {
  return typeof navigator === 'undefined'
    ? undefined
    : (navigator as Navigator & { connection?: ConnectionHint }).connection;
}

/** Call only for a visible navigation entry. This starts static code, not page rendering or requests. */
export function preloadRouteIntent(
  routes: RouteObject[],
  href: string,
  connection = browserConnection(),
): void {
  if (connection?.saveData || /^(?:slow-)?2g$/u.test(connection?.effectiveType || '')) return;
  if (!href.startsWith('/') || href.startsWith('//')) return;
  const { pathname, search } = parsePath(href);
  if (!pathname || new URLSearchParams(search).has(FEISHU_AUTH_QUERY_KEY)) return;
  const element = matchRoutes(routes, { pathname })?.at(-1)?.route.element;
  // The router's own match knows the exact leaf, including nested and parameterized routes.
  if (!isValidElement(element) || typeof element.type !== 'object' || !element.type) return;
  void routeCode.get(element.type)?.().catch(() => undefined);
}
