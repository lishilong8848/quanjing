// Run in a separate process. Compile all real providers without starting listeners or lifecycle hooks.
const { strict: assert } = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const root = path.resolve(__dirname, '../../..');
const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'repair-parts-app-'));
const original = process.cwd();
process.chdir(directory);
for (const name of Object.keys(process.env)) {
  if (!/^(systemroot|temp|tmp|windir|comspec|path)$/i.test(name)) delete process.env[name];
}
Object.assign(process.env, { NODE_ENV: 'test', FORCE_FRAMEWORK_DISABLE_DATAPASS: 'true',
  FORCE_AUTHN_INNERAPI_DOMAIN: 'http://127.0.0.1:1', TS_NODE_PROJECT: path.join(root, 'tsconfig.node.json'),
  FEISHU_APP_ID: 'cli_offlineFixture', FEISHU_PURCHASE_INVENTORY_APP_TOKEN: 'offlineFixtureBase',
  FEISHU_PURCHASE_EXECUTION_TABLE_ID: 'tblFixtureOnly', TYPHOON_WARNING_LOCAL_MONITOR_ENABLED: 'false',
  USERPROFILE: directory, HOME: directory, APPDATA: directory, LOCALAPPDATA: directory });
let attempted = 0;
require('node:net').Socket.prototype.connect = function () { attempted++; throw new Error('offline fixture'); };
require('reflect-metadata');
require('ts-node').register({ project: path.join(root, 'tsconfig.node.json'), transpileOnly: true });


async function check() {
  const { Test } = require('@nestjs/testing');
  const { AppModule } = require('../../app.module');
  const { RepairPartsController } = require('./repair-parts.controller');
  const { RepairPartsService } = require('./repair-parts.service');
  const { RepairPartsStore, repairPartsLedgerPath } = require('./repair-parts.store');
  const { InventoryOutboundApprovalStore } = require('../inventory-outbound-approval/inventory-outbound-approval.store');
  const { PurchaseWorkflowService } = require('../purchase-inventory/purchase-workflow.service');
  assert.equal(repairPartsLedgerPath(), path.join(directory, '.runtime', 'repair-parts.sqlite'));
  process.env.INVENTORY_MOVEMENT_DELETION_TASK_LEDGER_PATH = path.join(directory, 'inventory', 'deletions.json');
  assert.equal(repairPartsLedgerPath(), path.join(directory, 'inventory', 'repair-parts.sqlite'));
  process.env.INVENTORY_BORROW_LEDGER_PATH = path.join(directory, 'borrow', 'ledger.json');
  assert.equal(repairPartsLedgerPath(), path.join(directory, 'borrow', 'repair-parts.sqlite'));
  process.env.REPAIR_PARTS_DB_PATH = path.join(directory, 'separate', 'parts.sqlite');
  const app = await Test.createTestingModule({ imports: [AppModule] }).compile();
  const controller = app.get(RepairPartsController);
  const service = app.get(RepairPartsService);
  const store = app.get(RepairPartsStore);
  assert.equal(controller.service, service);
  assert.equal(service.store, store);
  assert.equal(controller.access.store, store);
  assert.equal(service.inventory.decisions, app.get(InventoryOutboundApprovalStore));
  assert.equal(service.purchase.workflow, app.get(PurchaseWorkflowService));
  assert.equal(store.file, process.env.REPAIR_PARTS_DB_PATH);
  assert.deepEqual(store.list({ scope: 'A' }), []);
  assert.ok(fs.existsSync(process.env.REPAIR_PARTS_DB_PATH));
  store.onModuleDestroy();
  assert.equal(attempted, 0);
  console.log('PASS AppModule, controller, shared ledger, outbound decisions, purchase workflow, four path cases, no network');
}
check().catch(error => { console.error(error.message.slice(0, 800)); process.exitCode = 1; })
  .finally(() => {
    process.chdir(original);
    fs.rmSync(directory, { recursive: true, force: true, maxRetries: 3 });
  });
