import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const modules = ['ImmersiveSandbox', 'FilePublication', 'MonthlySchedule', 'InventoryManagement', 'PurchaseInventoryManagement', 'ThresholdManagement', 'EquipmentLedgerManagement', 'RiskInspectionDashboard', 'MonthlyAlarmOverview', 'SystemMonthlyReport'] as const;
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
  ['/monthly-schedule', 'MonthlySchedule'],
  ['/inventory-management', 'InventoryManagement'],
  ['/purchase-inventory-management', 'PurchaseInventoryManagement'],
  ['/threshold-management', 'ThresholdManagement'],
  ['/equipment-ledger-management', 'EquipmentLedgerManagement'],
  ['/risk-inspection-dashboard/cross', 'RiskInspectionDashboard'],
  ['/monthly-alarm-overview', 'MonthlyAlarmOverview'],
  ['/system-monthly-report', 'SystemMonthlyReport'],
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
  ['/monthly-schedule', '?feishu_auth=success'], ['/threshold-management', '?feishu_auth=success'],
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
  const beforeShell = bootstrap.split('function loadEntry()')[0];
  expect(bootstrap.indexOf('const entry = loadEntry()')).toBeGreaterThan(0);
  expect(bootstrap.indexOf('const entry = loadEntry()')).toBeLessThan(bootstrap.indexOf('root.render('));
  const shell = beforeShell.split('function loadApplicationShell()')[1];
  const preload = shell.indexOf('preloadInitialRouteCode(pathname, window.location.search)');
  expect(preload).toBeGreaterThan(-1);
  expect(preload).toBeLessThan(shell.indexOf("import('./app-entry')"));
  expect(beforeShell).not.toMatch(/getImmersiveSandbox|\/api\/immersive-sandbox/);
});
