require('reflect-metadata');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const root = path.resolve(__dirname, '../..');
require('ts-node').register({
  transpileOnly: true,
  compilerOptions: {
    module: 'CommonJS', moduleResolution: 'node', experimentalDecorators: true,
    emitDecoratorMetadata: true, esModuleInterop: true,
  },
});
require('tsconfig-paths').register({
  baseUrl: root, paths: { '@server/*': ['server/*'], '@shared/*': ['shared/*'] },
});
Object.assign(process.env, {
  FEISHU_APP_ID: 'cli_stocktake_fixture',
  FEISHU_PURCHASE_INVENTORY_APP_TOKEN: 'stocktake_fixture',
  FEISHU_PURCHASE_EXECUTION_TABLE_ID: 'tblStocktakeFixture',
});
const { Test } = require('@nestjs/testing');
const { Global, Module } = require('@nestjs/common');
const { ModulesContainer } = require('@nestjs/core');
const { UnifiedAccessModule } = require('../../server/common/access/unified-access.module.ts');
const { UnifiedAccessGuard } = require('../../server/common/access/unified-access.guard.ts');
const load = name => require(`../../server/modules/inventory-management/${name}.ts`);
const { InventoryManagementModule } = load('inventory-management.module');
const { InventoryManagementService } = load('inventory-management.service');

class TestDatabaseModule {}
Global()(TestDatabaseModule);
Module({
  providers: [{ provide: 'DRIZZLE_DATABASE', useValue: Object.freeze({}) }],
  exports: ['DRIZZLE_DATABASE'],
})(TestDatabaseModule);

const retired = {
  'inventory-stocktake.controller': 'InventoryStocktakeController',
  'inventory-stocktake.service': 'InventoryStocktakeService',
  'inventory-stocktake.source': 'InventoryStocktakeSource',
  'inventory-stocktake.store': 'InventoryStocktakeStore',
  'inventory-stocktake-photo.service': 'InventoryStocktakePhotoService',
  'inventory-stocktake-generation.service': 'InventoryStocktakeGenerationService',
  'inventory-stocktake-reminder.service': 'InventoryStocktakeReminderService',
  'inventory-stocktake-results.gateway': 'InventoryStocktakeResultsGateway',
  'inventory-stocktake-results.sync': 'InventoryStocktakeResultsSync',
  'inventory-stocktake-bulk.service': 'InventoryStocktakeBulkService',
};
const removedRoutes = {
  GET: ['overview', 'sheet', 'photo', 'export', 'people', 'bulk-status', 'sync-status'],
  POST: ['generate', 'start', 'draft', 'confirm', 'refresh-line', 'complete', 'photo', 'bulk-confirm', 'bulk-undo', 'retry-sync'],
};

async function verify() {
  const previousDirectory = process.cwd();
  const temp = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'nt-stocktake-retirement-'));
  const runtime = path.join(temp, '.runtime');
  const photoDirectory = path.join(runtime, 'inventory-stocktake-photos');
  const ledger = path.join(runtime, 'inventory-stocktake-ledger.json');
  const photo = path.join(photoDirectory, 'fixture.jpg');
  const ledgerBytes = Buffer.from('{"fixtureHistory":"preserved"}\n');
  const photoBytes = Buffer.from('fixture photo bytes');
  fs.mkdirSync(photoDirectory, { recursive: true });
  fs.writeFileSync(ledger, ledgerBytes);
  fs.writeFileSync(photo, photoBytes);
  process.chdir(temp);

  let app;
  try {
    const mod = await Test.createTestingModule({
      imports: [TestDatabaseModule, UnifiedAccessModule, InventoryManagementModule],
    }).overrideProvider(UnifiedAccessGuard).useValue({
      canActivate(context) {
        context.switchToHttp().getRequest().accessPrincipal = { role: 'admin', purchaseBuilding: null };
        return true;
      },
    }).overrideProvider(InventoryManagementService).useValue({
      getDashboard: async () => ({ summary: { inventoryLines: 0 }, sectionStatus: { inventory: { configured: true } } }),
      getMovements: async query => ({ items: [], total: 0, type: query.type }),
    }).compile();

    for (const [file, name] of Object.entries(retired)) {
      const provider = load(file)[name];
      assert.equal(typeof provider, 'function', `${name} fixture is missing`);
      assert.throws(() => mod.get(provider), /could not find/i, `${name} remains registered`);
    }
    for (const [file, name] of [
      ['inventory-borrow-return.service', 'InventoryBorrowReturnService'],
      ['inventory-borrow-notice.service', 'InventoryBorrowNoticeService'],
      ['inventory-ledger-deletion.service', 'InventoryLedgerDeletionService'],
      ['inventory-record-edit.service', 'InventoryRecordEditService'],
      ['inventory-outbound-workflow.service', 'InventoryOutboundWorkflowService'],
    ]) {
      const Type = load(file)[name];
      assert(mod.get(Type) instanceof Type, `${name} was disconnected`);
    }

    app = mod.createNestApplication({ logger: false });
    // Inventory and purchase still run their own scheduling. Suppress it in the HTTP fixture.
    for (const moduleRef of app.get(ModulesContainer).values()) {
      for (const { instance } of moduleRef.providers.values()) {
        if (instance && typeof instance.onModuleInit === 'function') instance.onModuleInit = () => {};
        if (instance && typeof instance.onApplicationBootstrap === 'function') instance.onApplicationBootstrap = () => {};
      }
    }
    await app.listen(0, '127.0.0.1');
    const base = `${await app.getUrl()}/api/inventory-management`;
    const request = (route, method = 'GET') => fetch(`${base}/${route}`, { method, signal: AbortSignal.timeout(3000) });
    const dashboard = await request('dashboard');
    assert.equal(dashboard.status, 200);
    assert.deepEqual(await dashboard.json(), { summary: { inventoryLines: 0 }, sectionStatus: { inventory: { configured: true } } });
    for (const type of ['inbound', 'outbound', 'borrow']) {
      const response = await request(`movements?type=${type}`);
      assert.equal(response.status, 200);
      assert.equal((await response.json()).type, type);
    }
    for (const [method, routes] of Object.entries(removedRoutes)) {
      for (const route of routes) {
        const response = await request(`stocktake/${route}`, method);
        assert.equal(response.status, 404, `${method} inventory stocktake/${route} is still reachable`);
        await response.json();
      }
    }
    assert.deepEqual(fs.readdirSync(runtime).sort(), ['inventory-stocktake-ledger.json', 'inventory-stocktake-photos']);
    assert.deepEqual(fs.readdirSync(photoDirectory), ['fixture.jpg']);
    assert.deepEqual(fs.readFileSync(ledger), ledgerBytes);
    assert.deepEqual(fs.readFileSync(photo), photoBytes);
    console.log(JSON.stringify({ passed: true, retiredProviders: Object.keys(retired).length, retiredRoutes: 17, dashboard: true, movementTypes: 3, historicalFilesUnchanged: true }));
  } finally {
    await app?.close();
    process.chdir(previousDirectory);
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

verify().catch(error => { console.error(error); process.exitCode = 1; });
