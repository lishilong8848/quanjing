import { renderToStaticMarkup } from 'react-dom/server';
import { createElement } from 'react';
import type { RouteObject } from 'react-router-dom';
import { lazyRoute, preloadRouteIntent } from '../../client/src/navigation/route-intent-preload';

const Page = () => null;
const flush = async () => { for (let count = 0; count < 5; count += 1) await Promise.resolve(); };

test('warms only the selected leaf of the real route tree shape and deduplicates repeated intent', async () => {
  const rootLoad = jest.fn(async () => ({ default: Page }));
  const detailLoad = jest.fn(async () => ({ default: Page }));
  const neighborLoad = jest.fn(async () => ({ default: Page }));
  const routes: RouteObject[] = [{
    element: createElement(lazyRoute(rootLoad)),
    children: [
      { path: '/ledger/:recordId', element: createElement(lazyRoute(detailLoad)) },
      { path: '/purchases', element: createElement(lazyRoute(neighborLoad)) },
    ],
  }];
  preloadRouteIntent(routes, '/ledger/test-17?source=list');
  preloadRouteIntent(routes, '/ledger/test-17?source=list#history');
  await flush();
  expect(detailLoad).toHaveBeenCalledTimes(1);
  expect(rootLoad).not.toHaveBeenCalled();
  expect(neighborLoad).not.toHaveBeenCalled();
});

test('does not preheat external, auth-handshake, missing, save-data, or very slow destinations', async () => {
  const load = jest.fn(async () => ({ default: Page }));
  const routes: RouteObject[] = [{ path: '/ledger', element: createElement(lazyRoute(load)) }];
  for (const destination of ['//external.invalid/ledger', 'https://external.invalid/ledger',
    '/ledger?feishu_auth=success', '/unknown']) {
    preloadRouteIntent(routes, destination);
  }
  for (const connection of [{ saveData: true }, { effectiveType: 'slow-2g' }, { effectiveType: '2g' }]) {
    preloadRouteIntent(routes, '/ledger', connection);
  }
  await flush();
  expect(load).not.toHaveBeenCalled();
});

test('a failed speculative read is retryable and never mounts the page or triggers its data read', async () => {
  const RenderPage = jest.fn(() => null);
  const load = jest.fn<Promise<{ default: typeof RenderPage }>, []>()
    .mockRejectedValueOnce(new Error('synthetic chunk offline'))
    .mockResolvedValueOnce({ default: RenderPage });
  const routes: RouteObject[] = [{ path: '/ledger', element: createElement(lazyRoute(load)) }];
  preloadRouteIntent(routes, '/ledger');
  await flush();
  preloadRouteIntent(routes, '/ledger');
  await flush();
  expect(load).toHaveBeenCalledTimes(2);
  expect(RenderPage).not.toHaveBeenCalled();
});

test('a warmed module can render immediately, preserves route props, and never caches rendered contents', async () => {
  const Page = ({ scope }: {scope: string}) => createElement('p', null, scope);
  const load = jest.fn(async () => ({ default: Page }));
  const Slot = lazyRoute(load);
  const first = createElement(Slot, { scope: 'A' });
  const routes = [{ path: '/ledger', element: first }];
  expect(renderToStaticMarkup(first)).toBe('');
  expect(load).not.toHaveBeenCalled();
  preloadRouteIntent(routes, '/ledger');
  await flush();
  expect(renderToStaticMarkup(first)).toBe('<p>A</p>');
  expect(renderToStaticMarkup(createElement(Slot, {scope: 'B'}))).toBe('<p>B</p>');
  expect(load).toHaveBeenCalledTimes(1);
});
