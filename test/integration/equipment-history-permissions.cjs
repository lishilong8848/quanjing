require('reflect-metadata');
require('ts-node').register({
  transpileOnly: true,
  compilerOptions: {
    module: 'CommonJS',
    moduleResolution: 'node',
    experimentalDecorators: true,
    emitDecoratorMetadata: true,
    esModuleInterop: true,
  },
});
const path = require('node:path');
const fs = require('node:fs');
const crypto = require('node:crypto');
const root = path.resolve(__dirname, '../..');
require('tsconfig-paths').register({
  baseUrl: root,
  paths: { '@server/*': ['server/*'], '@shared/*': ['shared/*'] },
});
const assert = require('node:assert/strict');
const { Test } = require('@nestjs/testing');
const { APP_GUARD } = require('@nestjs/core');
const { Logger, Controller, Get, Post } = require('@nestjs/common');
Logger.overrideLogger(false);
const helpers = require('../../server/common/feishu/bitable-direct-read');
const floors = ['A楼', 'B楼', 'C楼', 'D楼', 'E楼'];
let repairReads = 0;
let lifecycleReads = 0;
let bindingWrites = 0;
let inspectionWrites = 0;
let inspectionReverseWrites = 0;
const fixtureAssetId = (index) => `recFixtureAsset${index}`;
const multiDevice = process.argv.includes('--multi-device');
const extraDeviceId = 'recFixtureAssetB2';
const inspection = { record_id: 'recFixtureInspectionB', fields: {
  '名称（标题）': '隔离多设备检修', 楼栋: ['B楼'], 检修状态: '结束',
  实际开始时间: Date.parse('2026-12-08T10:00:00+08:00'), 实际结束时间: Date.parse('2026-12-08T11:00:00+08:00'),
  '进度（完成情况）': '隔离检修完成',
} };
const ledger = floors.map((b, i) => ({
  record_id: fixtureAssetId(i),
  fields: {
    机楼: b,
    楼栋标识: b,
    设备名称: 'UPS',
    设备编号: `${b[0]}-311-UPS-01`,
    数量: 1,
  },
}));
if (multiDevice) ledger.push({ record_id: extraDeviceId, fields: {
  ...ledger[1].fields, 设备编号: 'B-311-UPS-02',
} });
const repairs = floors.map((b, i) => ({
  record_id: `repair-${i}`,
  fields: {
    维修单号: `单-${i}`,
    '所属数据中心/楼栋-使用-L': b,
    '设备编号-L': `${b[0]}-311-UPS-01`,
    '设备名称-L': 'UPS',
    台账关联状态: '已关联',
    关联台账记录ID: fixtureAssetId(i),
    流程: '未开始',
    '流程-L': i ? '维修完成' : '未开始',
    '故障发生现象描述-L': `${b}故障`,
  },
}));
for (const [index, id] of [[0, 'recFixturePendingA'], [1, 'recFixturePendingB']]) {
  repairs.push({
    record_id: id,
    fields: { ...repairs[index].fields, 维修单号: `待确认单-${index}`,
      ...(multiDevice && index === 1 ? { '流程-L': '维修中' } : {}),
      台账关联状态: index ? '待确认' : '已关联', 关联台账记录ID: index ? null : [{ type: 'text', text: '  ' }] },
  });
}
repairs.push({
  record_id: 'stale-binding',
  fields: {
    ...repairs[0].fields,
    维修单号: '旧关联单',
    关联台账记录ID: 'removed-device',
  },
});
helpers.createBitableBackgroundRefresh = () => ({ start() {}, stop() {} });
helpers.readLatestPersistedBitableRecordSnapshot = async () => null;
helpers.resolveBitableAppToken = async () => 'fixture';
helpers.fetchBitableRecords = async (_http, options) => {
  if (options.tableId === 'tblschT48zXwigUG') {
    ++repairReads;
    return repairs;
  }
  return ledger;
};
const repairReader = require('../../server/modules/equipment-lifecycle/equipment-repair-source.reader');
repairReader.fetchEquipmentRepairRecords = async () => {
  ++repairReads;
  return repairs;
};
repairReader.readPersistedRepairSnapshot = async () => null;
repairReader.persistRepairSnapshot = async () => {};
const {
  EquipmentLifecycleModule,
} = require('../../server/modules/equipment-lifecycle/equipment-lifecycle.module');
const {
  EquipmentLedgerService,
} = require('../../server/modules/equipment-lifecycle/equipment-ledger.service');
const {
  EquipmentLifecycleService,
} = require('../../server/modules/equipment-lifecycle/equipment-lifecycle.service');
const {
  EquipmentRepairLinkGateway,
} = require('../../server/modules/equipment-lifecycle/equipment-repair-link.gateway');
const {
  UnifiedAccessGuard,
} = require('../../server/common/access/unified-access.guard');
const {
  UnifiedAccessService,
} = require('../../server/common/access/unified-access.service');
const {
  mapEquipmentLifecycleDashboard,
} = require('../../server/modules/equipment-lifecycle/equipment-lifecycle.mapper');
const principals = Object.fromEntries(
  floors.map((purchaseBuilding, i) => [
    `supervisor-${i}`,
    { role: 'building_admin', purchaseBuilding },
  ]),
);
for (const role of [
  'admin',
  'editor',
  'guest',
  'inventory_admin',
  'purchase_admin',
  'purchase_applicant',
  'duty_editor',
  'construction_admin',
  'supply_chain_admin',
])
  principals[role] = { role, purchaseBuilding: null };
principals.station = { role: 'building_admin', purchaseBuilding: '110站' };
let checks = 0;
const check = (actual, expected) => {
  assert.deepEqual(actual, expected);
  ++checks;
};
class InventoryGuardProbe {
  overview() {
    return { fixture: true };
  }
  confirm() {
    return { fixture: true };
  }
  undo() {
    return { fixture: true };
  }
  retry() {
    return { fixture: true };
  }
  wrongMethod() {
    return { fixture: true };
  }
  nearby() {
    return { fixture: true };
  }
}
class EquipmentMethodProbe {
  denied() {
    return { fixture: true };
  }
}
Controller('api/equipment-ledger')(EquipmentMethodProbe);
for (const route of ['history-devices', 'lifecycle-dashboard']) {
  const name = route.replace('-', '_');
  EquipmentMethodProbe.prototype[name] = function () {
    return { fixture: true };
  };
  Post(route)(
    EquipmentMethodProbe.prototype,
    name,
    Object.getOwnPropertyDescriptor(EquipmentMethodProbe.prototype, name),
  );
}
Controller('api/inventory-management/stocktake')(InventoryGuardProbe);
for (const [method, route, action] of [
  [Get, 'overview', 'overview'],
  [Post, 'bulk-confirm', 'confirm'],
  [Post, 'bulk-undo', 'undo'],
  [Post, 'retry-sync', 'retry'],
  [Get, 'bulk-confirm', 'wrongMethod'],
  [Post, 'bulk-confirm/extra', 'nearby'],
])
  method(route)(
    InventoryGuardProbe.prototype,
    action,
    Object.getOwnPropertyDescriptor(InventoryGuardProbe.prototype, action),
  );
(async () => {
  const runtime = await Test.createTestingModule({
    imports: [EquipmentLifecycleModule],
    controllers: [InventoryGuardProbe, EquipmentMethodProbe],
    providers: [
      UnifiedAccessGuard,
      { provide: APP_GUARD, useExisting: UnifiedAccessGuard },
      {
        provide: UnifiedAccessService,
        useValue: {
          cookieName: 'fixture_session',
          isAccessControlEnabled: () => true,
          renew: (token) =>
            principals[token]
              ? { principal: principals[token], principalFingerprint: token }
              : null,
        },
      },
    ],
  })
    .overrideProvider(EquipmentRepairLinkGateway)
    .useValue({
      listInspections: async () => multiDevice ? [inspection] : [],
      readInspection: async (id) => multiDevice && id === inspection.record_id ? structuredClone(inspection) : null,
      readRepair: async (id) => structuredClone(repairs.find((row) => row.record_id === id)),
      updateRepair: async (id, fields) => {
        if (Object.hasOwn(fields, '设备检修关联-L')) ++inspectionWrites;
        else ++bindingWrites;
        Object.assign(repairs.find((row) => row.record_id === id).fields, fields);
      },
      updateInspectionRepair: async (id, repairId) => {
        assert.equal(id, inspection.record_id);
        inspectionReverseWrites += 1;
        inspection.fields['维修汇总记录ID-L'] = repairId;
      },
    })
    .overrideProvider(EquipmentLifecycleService)
    .useValue({
      getDashboard: async (_refresh, building) => {
        lifecycleReads++;
        const rows = ledger.slice(0, floors.length).map((record, i) => ({
          ...record,
          fields: {
            ...record.fields,
            楼栋: floors[i],
            状态: '未到期',
            合同当前状态: '在保',
          },
        }));
        const sources = Object.fromEntries(
          [
            'equipment',
            'keyParts',
            'longTermMaintenance',
            'maintenanceContracts',
          ].map((k) => [k, { records: rows, status: 'fresh' }]),
        );
        return mapEquipmentLifecycleDashboard(sources, {
          month: '2026-10',
          syncedAt: '2026-10-03T00:00:00Z',
          building,
        });
      },
    })
    .compile();
  const app = runtime.createNestApplication();
  try {
    await runtime.get(EquipmentLedgerService).getDashboard();
    await app.listen(0, '127.0.0.1');
    const url = await app.getUrl();
    const get = async (token, assetId, refresh) => {
      const r = await fetch(
        `${url}/api/equipment-ledger/history?${new URLSearchParams({ ...(assetId === undefined ? {} : { assetId }), ...(refresh ? { refresh: '1' } : {}) })}`,
        { headers: token ? { cookie: `fixture_session=${token}` } : {} },
      );
      return {
        status: r.status,
        body: await r.json(),
        cache: r.headers.get('cache-control'),
      };
    };
    for (const token of ['supervisor-0', 'guest', 'inventory_admin', 'station'])
      check(
        (await get(token, fixtureAssetId(1))).status,
        token === 'supervisor-0' ? 404 : 403,
      );
    check(repairReads, 0);
    const endpoint = async (token, name, params = '', method = 'GET', body) => {
      const r = await fetch(`${url}/api/equipment-ledger/${name}${params}`, {
        method,
        headers: { ...(token ? { cookie: `fixture_session=${token}` } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      return {
        status: r.status,
        body: await r.json(),
        cache: r.headers.get('cache-control'),
      };
    };
    for (const name of ['history-devices', 'lifecycle-dashboard']) {
      for (const token of [
        '',
        'guest',
        'inventory_admin',
        'station',
        'purchase_admin',
        'purchase_applicant',
        'duty_editor',
        'construction_admin',
        'supply_chain_admin',
      ]) {
        check((await endpoint(token, name)).status, 403);
      }
      for (let i = 0; i < 5; i++)
        check(
          (await endpoint(`supervisor-${i}`, name, '', 'POST')).status,
          403,
        );
    }
    check(repairReads, 0);
    check(lifecycleReads, 0);
    check(
      (await endpoint('supervisor-0', 'lifecycle-dashboard', '?building=B楼'))
        .status,
      403,
    );
    check(
      (await endpoint('admin', 'lifecycle-dashboard', '?building=110站'))
        .status,
      400,
    );
    check(lifecycleReads, 0);
    for (const token of [
      'admin',
      'editor',
      ...floors.map((_, i) => `supervisor-${i}`),
    ]) {
      const expectedFloors = token.startsWith('supervisor')
        ? [floors[Number(token.slice(-1))]]
        : floors;
      const response = await endpoint(token, 'lifecycle-dashboard');
      check(response.status, 200);
      check(response.cache, 'no-store');
      check(
        [...new Set(response.body.assets.map((a) => a.building))],
        expectedFloors,
      );
      check(response.body.summary.equipmentTotal, expectedFloors.length);
      check(
        response.body.sourceTables.every(
          (t) => t.recordCount === expectedFloors.length,
        ),
        true,
      );
      const devices = await endpoint(token, 'history-devices');
      if (devices.body.status === 'loading')
        await new Promise((resolve) => setImmediate(resolve));
      const readyDevices =
        devices.body.status === 'loading'
          ? await endpoint(token, 'history-devices')
          : devices;
      check(readyDevices.status, 200);
      check(readyDevices.cache, 'no-store');
      check(readyDevices.body.status, 'ready');
      check(
        readyDevices.body.devices.map((d) => d.asset.building),
        expectedFloors,
      );
      check(
        readyDevices.body.devices.reduce((n, d) => n + d.completed, 0),
        expectedFloors.filter((b) => b !== 'A楼').length,
      );
      check(
        readyDevices.body.devices.reduce((n, d) => n + d.pending, 0),
        expectedFloors.includes('A楼') ? 1 : 0,
      );
    }
    check((await get('', fixtureAssetId(0))).status, 403);
    check((await get('admin', undefined)).status, 400);
    await get('admin', fixtureAssetId(0));
    for (const token of [
      'admin',
      'editor',
      ...floors.map((_, i) => `supervisor-${i}`),
    ]) {
      const allowed = token.startsWith('supervisor')
        ? [Number(token.slice(-1))]
        : [0, 1, 2, 3, 4];
      for (const i of allowed) {
        const response = await get(token, fixtureAssetId(i));
        check(response.status, 200);
        check(response.cache, 'no-store');
        check(
          response.body.items.map((r) => r.id),
          [`repair-${i}`],
        );
        check(response.body.items[0].status, i ? '维修完成' : '未开始');
        check(response.body.items[0].fault, `${floors[i]}故障`);
        check(
          Object.keys(response.body).sort(),
          [
            'assetId',
            'error',
            'items',
            'refreshing',
            'stale',
            'status',
            'updatedAt',
          ].sort(),
        );
      }
    }
    for (let i = 0; i < 5; i++)
      for (let j = 0; j < 5; j++)
        if (i !== j)
          check((await get(`supervisor-${i}`, fixtureAssetId(j))).status, 404);
    for (const token of [
      'guest',
      'inventory_admin',
      'purchase_admin',
      'purchase_applicant',
      'duty_editor',
      'construction_admin',
      'supply_chain_admin',
      'station',
    ])
      check((await get(token, fixtureAssetId(0))).status, 403);
    check(repairReads, 1);
    const own = { assetId: fixtureAssetId(0), repairId: 'recFixturePendingA' };
    const bind = (token, body) => endpoint(token, 'repair-asset', '', 'POST', body);
    const candidates = (token) => endpoint(token, 'unbound-repairs', `?assetId=${own.assetId}`);
    const repairQueue = (token) => endpoint(token, 'unbound-repairs', '');
    const devices = (token, repairId) => endpoint(token, 'repair-asset-candidates', `?repairId=${repairId}`);
    check((await candidates('')).status, 403);
    check((await candidates('supervisor-1')).status, 404);
    const options = await candidates('supervisor-0');
    check(options.status, 200);
    check(options.cache, 'no-store');
    check(options.body.items.map((row) => row.id), [own.repairId]);
    check((await repairQueue('supervisor-0')).body.items.map((row) => row.id), [own.repairId]);
    check((await repairQueue('admin')).body.items.map((row) => row.id).sort(), [own.repairId, 'recFixturePendingB'].sort());
    check((await devices('', own.repairId)).status, 403);
    check((await devices('supervisor-1', own.repairId)).status, 404);
    const eligible = await devices('supervisor-0', own.repairId);
    check(eligible.status, 200);
    check(eligible.cache, 'no-store');
    check(eligible.body.items.map((row) => ({ id: row.id, suggested: row.suggested })), [{ id: own.assetId, suggested: true }]);
    check((await bind('guest', own)).status, 403);
    check((await bind('supervisor-1', own)).status, 404);
    check((await bind('supervisor-0', { ...own, repairId: 'recFixturePendingB' })).status, 404);
    check(bindingWrites, 0);
    const binding = await bind('supervisor-0', own);
    check(binding.status, 201);
    check(binding.cache, 'no-store');
    check(binding.body.repair.id, own.repairId);
    check(binding.body.alreadyLinked, false);
    check(repairs.find((row) => row.record_id === own.repairId).fields['关联台账记录ID'], own.assetId);
    check(repairs.find((row) => row.record_id === own.repairId).fields['台账关联状态'], '已关联');
    check((await bind('supervisor-0', own)).body.alreadyLinked, true);
    check(bindingWrites, 1);
    check((await candidates('supervisor-0')).body.items, []);
    check((await repairQueue('supervisor-0')).body.items, []);
    check((await devices('supervisor-0', own.repairId)).status, 404);
    check((await get('supervisor-0', own.assetId)).body.items.map((row) => row.id).sort(), [own.repairId, 'repair-0'].sort());
    if (multiDevice) {
      const pair = [fixtureAssetId(1), extraDeviceId];
      const repairId = 'recFixturePendingB';
      const bulk = { repairId, assetIds: [...pair].reverse() };
      check((await bind('supervisor-0', bulk)).status, 404);
      check((await bind('admin', { ...bulk, assetIds: [fixtureAssetId(0), pair[0]] })).status, 400);
      check(bindingWrites, 1);
      const saved = await bind('supervisor-1', bulk);
      check(saved.status, 201);
      check(saved.body.assetIds, pair);
      check(saved.body.repair.status, '维修中');
      const changed = repairs.find(row => row.record_id === repairId);
      check(changed.fields['关联台账记录ID'], pair.join(','));
      check(changed.fields['台账关联状态'], '已关联');
      check((await bind('supervisor-1', { repairId, assetIds: pair })).body.alreadyLinked, true);
      check((await bind('supervisor-1', { repairId, assetId: pair[0] })).status, 409);
      check(bindingWrites, 2);
      check((await repairQueue('supervisor-1')).body.items, []);
      for (const id of pair) {
        const read = await get('supervisor-1', id);
        check(read.status, 200);
        check(read.body.items.filter(row => row.id === repairId), [saved.body.repair]);
      }
      const summary = (await endpoint('supervisor-1', 'history-devices')).body;
      check(summary.repairCounts.all, { completed: 1, pending: 1, needsClosure: 0 });
      check(summary.repairCounts.byBuilding['B楼'], { completed: 1, pending: 1, needsClosure: 0 });
      check(summary.associationIssues, undefined);
      check((await endpoint('admin', 'history-devices')).body.associationIssues.total, 1);
      check(summary.devices.map(row => row.pending), [1, 1]);
      const link = await endpoint('supervisor-1', 'repair-inspection', '', 'POST', {
        repairId, assetId: extraDeviceId, inspectionId: inspection.record_id,
      });
      check(link.status, 201);
      check(inspectionWrites, 1);
      check(inspectionReverseWrites, 1);
      check(changed.fields['关联台账记录ID'], pair.join(','));
      check(changed.fields['设备检修关联-L'], inspection.record_id);
      check(inspection.fields['维修汇总记录ID-L'], repairId);
      check(changed.fields['流程-L'], '维修中');
      for (const id of pair) {
        const row = (await get('supervisor-1', id)).body.items.find(item => item.id === repairId);
        check(row.status, '维修中');
        check(row.needsClosure, true);
        check(row.result, '隔离检修完成');
        check(row.inspections[0].endedAt, '2026-12-08T03:00:00.000Z');
      }
      const completedSummary = (await endpoint('supervisor-1', 'history-devices')).body;
      check(completedSummary.repairCounts.all, { completed: 1, pending: 0, needsClosure: 1 });
      check(completedSummary.devices.map(row => row.needsClosure), [1, 1]);
    }
    let inventoryChecks = 0;
    for (const token of process.argv.includes('--equipment-only') ? [] : [
      'inventory_admin',
      'supervisor-0',
      'guest',
      'purchase_admin',
      'duty_editor',
      'construction_admin',
    ]) {
      for (const [method, route, allowed] of [
        ['GET', 'overview', true],
        ['POST', 'bulk-confirm', true],
        ['POST', 'bulk-undo', true],
        ['POST', 'retry-sync', true],
        ['GET', 'bulk-confirm', false],
        ['POST', 'bulk-confirm/extra', false],
      ]) {
        const result = await fetch(
          `${url}/api/inventory-management/stocktake/${route}`,
          { method, headers: { cookie: `fixture_session=${token}` } },
        );
        const authorized =
          allowed && ['inventory_admin', 'supervisor-0'].includes(token);
        check(result.status, authorized ? (method === 'GET' ? 200 : 201) : 403);
        ++inventoryChecks;
      }
    }
    const guardPath = path.join(
      root,
      'server/common/access/unified-access.guard.ts',
    );
    const out = process.env.EQUIPMENT_HISTORY_TEST_REPORT_DIR || path.join(root, 'output/equipment-ledger-20261003-check');
    fs.mkdirSync(out, { recursive: true });
    fs.writeFileSync(
      path.join(out, 'http-permissions.json'),
      JSON.stringify(
        {
          checks,
          inventoryChecks,
          repairReads,
          lifecycleReads,
          bindingWrites,
          inspectionWrites,
          checkedAt: new Date().toISOString(),
          command: ['node test/integration/equipment-history-permissions.cjs', ...process.argv.slice(2)].join(' '),
          files: [
            'server/common/access/unified-access.guard.ts',
            'server/modules/equipment-lifecycle/equipment-lifecycle.module.ts',
            'server/modules/equipment-lifecycle/equipment-ledger.controller.ts',
            'server/modules/equipment-lifecycle/equipment-ledger-access.ts',
            'server/modules/equipment-lifecycle/equipment-ledger.service.ts',
            'server/modules/equipment-lifecycle/equipment-ledger.model.ts',
            'server/modules/equipment-lifecycle/equipment-history.service.ts',
            'server/modules/equipment-lifecycle/equipment-history.model.ts',
            'server/modules/equipment-lifecycle/equipment-repair-source.service.ts',
            'server/modules/equipment-lifecycle/equipment-repair-asset-binding.service.ts',
            'server/modules/equipment-lifecycle/equipment-lifecycle.mapper.ts',
            'test/integration/equipment-history-permissions.cjs',
          ].map((file) => ({
            file,
            sha256: crypto
              .createHash('sha256')
              .update(fs.readFileSync(path.join(root, file)))
              .digest('hex'),
          })),
          guardSha256: crypto
            .createHash('sha256')
            .update(fs.readFileSync(guardPath))
            .digest('hex'),
          status: 'PASS',
        },
        null,
        2,
      ),
    );
    console.log(
      `HISTORY_HTTP_PASS checks=${checks} inventoryChecks=${inventoryChecks} repairReads=${repairReads} bindingWrites=${bindingWrites}`,
    );
  } finally {
    await app.close();
  }
})().catch((e) => {
  console.error(e.stack);
  process.exitCode = 1;
});
