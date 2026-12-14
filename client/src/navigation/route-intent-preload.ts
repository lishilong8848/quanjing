import { createContext, createElement, isValidElement, memo, useContext, useEffect, useState,
  type ComponentType, type ReactNode } from 'react';
import { matchRoutes, parsePath, type RouteObject } from 'react-router-dom';
import { FEISHU_AUTH_QUERY_KEY } from './feishu-auth-route';

type LoadCode = () => Promise<unknown>;
type ConnectionHint = { saveData?: boolean; effectiveType?: string };
const routeCode = new WeakMap<object, LoadCode>();

export const RoutePendingContext = createContext<ReactNode>(null);
export const RouteIntentPreloadContext = createContext<((href: string) => void) | null>(null);

export function rememberRouteCode(component: object, load: LoadCode): void {
  routeCode.set(component, load);
}

// Keep the code cache separate from mounted pages. A resolved import can be
// mounted on this render instead of suspending the entire route a second time.
export function lazyRoute<Props extends object>(load: () => Promise<{ default: ComponentType<Props> }>) {
  type Page = ComponentType<Props>;
  let ready: Page | undefined;
  let pending: Promise<Page> | undefined;
  const start = () => (pending ??= Promise.resolve().then(load).then(
    module => (ready = module.default),
    error => { pending = undefined; throw error; },
  ));

  const component = memo(function RoutePage(props: Props) {
    const fallback = useContext(RoutePendingContext);
    const [page, setPage] = useState<Page | undefined>(() => ready);
    const [failure, setFailure] = useState<{ error: unknown }>();
    useEffect(() => {
      if (page) return;
      let active = true;
      void start().then(
        loaded => { if (active) setPage(() => loaded); },
        error => { if (active) setFailure({ error }); },
      );
      return () => { active = false; };
    }, [page]);
    if (failure) throw failure.error;
    return page ? createElement(page, props) : fallback;
  });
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
