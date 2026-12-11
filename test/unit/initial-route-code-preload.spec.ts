import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const modules = ['ImmersiveSandbox', 'FilePublication'] as const;
const imported: string[] = [];

async function initialize(pathname: string, search = '') {
  const { preloadInitialRouteCode } = await import('../../client/src/navigation/route-page-loaders');
  preloadInitialRouteCode(pathname, search);
  await Promise.resolve();
}

beforeEach(() => {
  jest.resetModules();
  imported.length = 0;
  for (const moduleName of modules) {
    jest.doMock(`../../client/src/pages/${moduleName}`, () => {
      imported.push(moduleName);
      return { default: () => null, __esModule: true };
    });
  }
});

test.each([
  ['/immersive-sandbox', 'ImmersiveSandbox'],
  ['/file-publication', 'FilePublication'],
  ['/IMMERSIVE-SANDBOX/', 'ImmersiveSandbox'],
  ['/immersive-sandbox/ups-maintenance-bypass', 'ImmersiveSandbox'],
  ['/immersive-sandbox/5af044b5-d346-44dd-9bba-740c4805dfbf', 'ImmersiveSandbox'],
])('starts only the code for %s', async (path, moduleName) => {
  await initialize(path, '?kind=drill');
  expect(imported).toEqual([moduleName]);
});

test.each([
  ['/unknown-page', ''], ['/login', ''], ['/system-configuration', ''], ['//immersive-sandbox', ''],
  ['/monthly-schedule/apply/change', ''], ['/employee-onboarding', ''],
  ['/purchase-inventory-management/apply/new', ''], ['/immersive-sandbox/unknown', ''],
  ['/immersive-sandbox', '?feishu_auth=success'], ['/file-publication', '?feishu_auth='],
  ['/immersive-sandbox/ups-maintenance-bypass', '?feishu_auth=success'],
])('does not warm business code at %s %s', async (path, search) => {
  await initialize(path, search);
  expect(imported).toEqual([]);
});

test('swallows a failed speculative import so normal route error handling can still run', async () => {
  jest.doMock('../../client/src/pages/FilePublication', () => {
    throw new Error('synthetic chunk failure');
  });
  await initialize('/file-publication');
  expect(imported).toEqual([]);
});

test('shares the loaded route with navigation without evaluating the page again', async () => {
  await initialize('/immersive-sandbox');
  const { loadImmersiveSandbox } = await import('../../client/src/navigation/route-page-loaders');
  await loadImmersiveSandbox();
  expect(imported).toEqual(['ImmersiveSandbox']);
});

test('starts the cold sandbox code preload before importing the application shell', () => {
  const bootstrap = readFileSync(resolve(__dirname, '../../client/src/index.tsx'), 'utf8');
  const beforeShell = bootstrap.split('const Entry = React.lazy')[0];
  expect(beforeShell).toMatch(/else if.*immersive-sandbox[^\n]+\n\s*preloadInitialRouteCode\(pathname, window\.location\.search\)/);
  expect(beforeShell).not.toMatch(/getImmersiveSandbox|\/api\/immersive-sandbox/);
});
