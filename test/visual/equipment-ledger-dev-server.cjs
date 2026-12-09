const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { rspack } = require('@rspack/core');
const root = path.resolve(__dirname, '../..');
const fixture = path.join(root, 'test/fixtures/equipment-ledger-browser');
const permissions = process.argv[2] === 'permissions';
const pendingRepairs = process.argv[2] === 'pending-repairs';
const port = pendingRepairs ? 43199 : 43191;
const revision3 = process.argv[2] === 'revision-3' || permissions;
const output = path.join(
  root,
  pendingRepairs ? 'output/equipment-ledger-pending-repairs-check/browser' : permissions ? 'output/equipment-ledger-permissions-check' : `output/equipment-ledger-revision-${revision3 ? '3' : '2'}-check`,
);
fs.mkdirSync(output, { recursive: true });
const started = Date.now();
const compiler = rspack({
  context: root,
  mode: 'development',
  devtool: false,
  target: 'web',
  entry: path.join(fixture, permissions ? 'permissions-entry.tsx' : 'entry.tsx'),
  output: {
    path: output,
    filename: 'app.js',
    cssFilename: 'app.css',
    publicPath: '/',
  },
  resolve: {
    extensions: ['.tsx', '.ts', '.js'],
    alias: {
      ...(permissions ? { '@/access/AccessProvider$': path.join(fixture, 'permission-access.tsx') } : {}),
      '@': path.join(root, 'client/src'),
      '@shared': path.join(root, 'shared'),
      '@lark-apaas/client-toolkit/logger$': path.join(fixture, 'api.ts'),
      '@lark-apaas/client-toolkit/utils/getAxiosForBackend$': path.join(
        fixture,
        'api.ts',
      ),
    },
  },
  module: {
    rules: [
      { test: /\.svg$/, type: 'asset/inline' },
      {
        test: /\.[jt]sx?$/,
        exclude: /node_modules/,
        use: {
          loader: 'builtin:swc-loader',
          options: {
            jsc: {
              parser: { syntax: 'typescript', tsx: true },
              transform: { react: { runtime: 'automatic' } },
              target: 'es2022',
            },
          },
        },
      },
      {
        test: /\.css$/,
        type: 'css/auto',
        use: {
          loader: 'postcss-loader',
          options: {
            postcssOptions: { plugins: { '@tailwindcss/postcss': {} } },
          },
        },
      },
    ],
  },
  experiments: { css: true },
});
compiler.run((error, stats) => {
  if (error || stats.hasErrors()) {
    console.error(error || stats.toString({ all: false, errors: true }));
    compiler.close(() => {});
    process.exitCode = 1;
    return;
  }
  compiler.close(start);
});
async function start() {
  require('ts-node').register({
    transpileOnly: true,
    compilerOptions: {
      module: 'CommonJS',
      moduleResolution: 'node',
      experimentalDecorators: true,
      emitDecoratorMetadata: true,
    },
  });
  require('tsconfig-paths').register({
    baseUrl: root,
    paths: { '@server/*': ['server/*'], '@shared/*': ['shared/*'] },
  });
  const {
    mapLedgerRecords,
    summarizeLedger,
    queryLedger,
  } = require('../../server/modules/equipment-lifecycle/equipment-ledger.model');
  const asOf = '2026-10-01';
  let fixtureSnapshotId = 'fixture-40000';
  let fixtureUpdatedAt = '2026-10-01T05:00:00Z';
  let rows = Array.from({ length: pendingRepairs ? 120 : 40000 }, (_, i) => ({
    record_id: pendingRepairs ? `recFixture${i}` : `test-${i}`,
    fields: {
      编号: `TEST-${i}`,
      设备编号: i % 503 === 0 ? '全部测试设备' : `测试-${i}`,
      机楼: `${String.fromCharCode(65 + (i % 5))}楼`,
      设备名称: [
        '冷水机组',
        'UPS电源',
        '低压配电柜',
        '精密空调',
        '蓄电池',
        '柴油发电机',
        '交换机',
        '消防探测器',
      ][i % 8],
      大设备类型: ['暖通设备', '电源设备', '配电设备', '制冷设备'][i % 4],
      系统名称: ['暖通', '配电', '弱电', '消防'][i % 4],
      品牌: ['测试品牌A', '测试品牌B', '测试品牌C'][i % 3],
      型号: i % 5 ? `M-${i % 19}/型号${i % 4}` : '',
      数量: 1,
      安装日期: '2020-06-01',
      维保截止日期:
        i % 3 === 0 ? '2025-07-01' : i % 3 === 1 ? '2027-06-01' : '',
      质保年限来源: i % 17 === 0 ? '参考推定' : '原台账',
      '质保期（年）': 5,
      安装位置: `${1 + (i % 8)}层/测试机房${i % 20}`,
      '序列号/出厂编号': `SNTEST${i}`,
      产品其它参数: i % 7 === 0 ? '测试参数长文本 '.repeat(80) : '',
    },
  }));
  if (revision3) {
    const {
      readLatestPersistedBitableRecordSnapshot,
    } = require('../../server/common/feishu/bitable-direct-read');
    const {
      EQUIPMENT_LEDGER_FIELDS,
    } = require('../../server/modules/equipment-lifecycle/equipment-ledger.service');
    const snapshot = await readLatestPersistedBitableRecordSnapshot({
      appToken: 'WMcQbPn71aXwoGsNv0vcnzz2n6c',
      tableId: 'tblPIgIZ5fyEeQnY',
      tableName: '南通各机楼设备台账',
      fieldNames: EQUIPMENT_LEDGER_FIELDS,
    });
    if (!snapshot) throw new Error('Verified local ledger snapshot missing');
    rows = snapshot.records;
    fixtureSnapshotId = require('node:crypto')
      .createHash('sha256')
      .update(JSON.stringify({ records: rows, asOf }))
      .digest('hex');
    fixtureUpdatedAt = new Date(snapshot.fetchedAt).toISOString();
  }
  const assets = mapLedgerRecords(rows, asOf);
  const dashboard = {
    snapshotId: fixtureSnapshotId,
    updatedAt: fixtureUpdatedAt,
    asOf,
    stale: false,
    overview: summarizeLedger(assets),
    buildings: ['A楼', 'B楼', 'C楼', 'D楼', 'E楼'].map((building) =>
      summarizeLedger(assets, building),
    ),
  };
  const lifecycle = {
    status: 'fresh',
    assets: [
      {
        id: 'life1',
        building: 'A楼',
        name: '冷水机组',
        status: '未到期',
        dueDate: '2027-12-01',
      },
    ],
    maintenanceContracts: [
      {
        id: 'contract1',
        building: 'A楼',
        name: '测试冷机维保合同',
        status: '在保',
        dueDate: '2027-06-01',
      },
    ],
    longTermMaintenance: [],
    keyParts: [],
  };
  const requests = [];
  const bound = new Map();
  const repairs = pendingRepairs ? Array.from({ length: 23 }, (_, i) => ({
    id: `recPending${i}`, repairNumber: `隔离维修-${String(i + 1).padStart(2, '0')}`,
    status: '维修完成', faultAt: '2026-12-08T00:00:00.000Z',
    deviceName: i === 0 ? '冷水机组' : '', deviceCode: i === 0 ? '全部测试设备' : '',
    building: i === 1 ? '楼栋未填写' : 'A楼', fault: i === 0 ? '机组出水温度异常' : '待补关联测试记录',
  })) : [];
  const historyItem = repair => ({ ...repair,
    startedAt: repair.id === 'recPending0' ? '2026-12-08T01:00:00.000Z' : null,
    endedAt: repair.id === 'recPending0' ? '2026-12-08T02:30:00.000Z' : null,
    cause: '', result: repair.id === 'recPending0' ? '隔离维修进展' : '', parts: '', actions: '',
  });
  function listPage(items, query) {
    const search = String(query.search || '').trim().toLowerCase();
    const filtered = items.filter(row => !search || JSON.stringify(row).toLowerCase().includes(search));
    const totalPages = Math.max(1, Math.ceil(filtered.length / 20));
    const page = Math.max(1, Math.min(Number(query.page) || 1, totalPages));
    return { items: filtered.slice((page - 1) * 20, page * 20), total: filtered.length, totalPages, page };
  }
  const { ledgerAccessBuilding, scopeLedgerDashboard, scopeLedgerQuery, scopeLedgerLifecycle, scopedLedgerSnapshotId } = require('../../server/modules/equipment-lifecycle/equipment-ledger-access');
  const coldStarted = new Map();
  let openResponses = 0;
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, `http://127.0.0.1:${port}`);
    if (url.pathname.startsWith('/api/equipment-ledger/')) {
      const query = Object.fromEntries(url.searchParams);
      const identity = decodeURIComponent(req.headers['x-fixture-principal'] || 'admin');
      let building = null;
      try {
        if (permissions) building = ledgerAccessBuilding({ role: ['admin', 'editor', 'guest'].includes(identity) ? identity : 'building_admin', purchaseBuilding: identity === 'station' ? '110站' : ['A楼', 'B楼', 'C楼', 'D楼', 'E楼'].includes(identity) ? identity : null });
        if (permissions && url.pathname.endsWith('/items')) Object.assign(query, scopeLedgerQuery(query, building));
      } catch {
        res.statusCode = 403;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ message: '无设备台账访问权限' }));
        return;
      }
      const scopedDashboard = permissions ? scopeLedgerDashboard(dashboard, building) : dashboard;
      requests.push({ path: url.pathname, query, identity, at: Date.now() });
      if (pendingRepairs && req.method === 'POST' && url.pathname.endsWith('/repair-asset')) {
        let raw = '';
        req.on('data', (chunk) => { raw += chunk; if (raw.length > 8192) req.destroy(); });
        req.on('end', () => {
          try {
            const { assetId, assetIds, repairId } = JSON.parse(raw);
            const multi = assetIds !== undefined;
            const ids = multi ? assetIds : [assetId];
            const repair = repairs.find(item => item.id === repairId);
            if (!repair || (multi && assetId !== undefined) || !Array.isArray(ids) || ids.length < 1 || ids.length > 50 || new Set(ids).size !== ids.length) throw new Error('invalid fixture binding');
            const sortedIds = [...ids].sort();
            const devices = sortedIds.map(id => assets.find(item => item.id === id && item.kind === 'detail' && item.quantity === 1));
            if (devices.some(device => !device || device.building !== devices[0].building || (repair.building !== '楼栋未填写' && repair.building !== device.building))) throw new Error('invalid fixture device');
            const previous = bound.get(repairId);
            if (previous && previous.join(',') !== sortedIds.join(',')) throw new Error('conflicting fixture binding');
            if (!previous) bound.set(repairId, sortedIds);
            res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify({ repair: historyItem(repair), alreadyLinked: Boolean(previous), ...(multi ? { assetIds: sortedIds } : {}) }));
          } catch {
            res.writeHead(409, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ message: '维修单已关联或超出楼栋范围' }));
          }
        });
        return;
      }
      const send = () => {
        --openResponses;
        if (res.destroyed) return;
        res.setHeader('Content-Type', 'application/json');
        if (query.__case === 'error') {
          res.statusCode = 503;
          res.end(JSON.stringify({ message: '测试读取失败' }));
          return;
        }
        const stale = query.__case === 'stale';
        if (pendingRepairs && url.pathname.endsWith('/unbound-repairs')) {
          const target = assets.find(item => item.id === query.assetId);
          const rows = repairs.filter(row => !bound.has(row.id) && (!target || target.building === row.building));
          res.end(JSON.stringify(listPage(rows, query)));
          return;
        }
        if (pendingRepairs && url.pathname.endsWith('/repair-asset-candidates')) {
          const repair = repairs.find(item => item.id === query.repairId && !bound.has(item.id));
          if (!repair) {
            res.statusCode = 404;
            res.end(JSON.stringify({ message: '待关联维修单不存在' }));
            return;
          }
          const rows = assets.filter(asset => asset.kind === 'detail' && (repair.building === '楼栋未填写' || asset.building === repair.building))
            .map(asset => ({ id: asset.id, name: asset.name, building: asset.building, code: asset.code, model: asset.model,
              location: asset.location, serial: asset.serial, suggested: asset.sourceCode === repair.deviceCode }));
          res.end(JSON.stringify(listPage(rows, query)));
          return;
        }
        if (pendingRepairs && url.pathname.endsWith('/history')) {
          res.end(JSON.stringify({ assetId: query.assetId, status: 'ready', refreshing: false, stale: false, updatedAt: dashboard.updatedAt,
            items: repairs.filter(repair => bound.get(repair.id)?.includes(query.assetId)).map(historyItem), error: '' }));
          return;
        }
        if (pendingRepairs && url.pathname.endsWith('/history-devices')) {
          const counts = records => {
            const completed = records.filter(row => row.status === '维修完成').length;
            return { completed, pending: records.length - completed };
          };
          const linked = repairs.filter(repair => bound.has(repair.id));
          const repairCounts = { all: counts(linked), byBuilding: Object.fromEntries(['A楼', 'B楼', 'C楼', 'D楼', 'E楼'].map(floor => [floor,
            counts(linked.filter(repair => assets.find(asset => asset.id === bound.get(repair.id)[0])?.building === floor)),
          ])) };
          res.end(JSON.stringify({ status: 'ready', refreshing: false, stale: false, updatedAt: dashboard.updatedAt, error: '',
            repairCounts,
            devices: assets.flatMap(asset => {
              const entries = repairs.filter(repair => bound.get(repair.id)?.includes(asset.id));
              return entries.length ? [{ asset, count: entries.length, ...counts(entries), lastFaultAt: entries[0].faultAt, latestFault: entries[0].fault }] : [];
            }) }));
          return;
        }
        if (url.pathname.endsWith('/dashboard')) {
          const mode = query.__case;
          if (query.async === '1') {
            if (['cold', 'hang', 'cold-error'].includes(mode)) {
              if (query.refresh === '1' || !coldStarted.has(mode))
                coldStarted.set(mode, Date.now());
              const elapsed = Date.now() - coldStarted.get(mode);
              if (mode === 'cold-error' && elapsed > 600) {
                res.end(
                  JSON.stringify({
                    status: 'error',
                    dashboard: null,
                    refreshing: false,
                    error: '设备台账读取失败，请重试',
                  }),
                );
                return;
              }
              if (mode === 'hang' || elapsed < 1800) {
                res.end(
                  JSON.stringify({
                    status: 'loading',
                    dashboard: null,
                    refreshing: true,
                    error: '',
                  }),
                );
                return;
              }
            }
            res.end(
              JSON.stringify({
                status: 'ready',
                dashboard: { ...scopedDashboard, stale },
                refreshing: false,
                error: '',
              }),
            );
          } else res.end(JSON.stringify({ ...scopedDashboard, stale }));
        } else if (url.pathname.endsWith('/lifecycle'))
          res.end(JSON.stringify(permissions ? scopeLedgerLifecycle(lifecycle, building) : lifecycle));
        else
          res.end(
            JSON.stringify({
              ...queryLedger(assets, query),
              snapshotId: scopedLedgerSnapshotId(dashboard.snapshotId, building),
              updatedAt: dashboard.updatedAt,
              asOf,
              stale,
            }),
          );
      };
      ++openResponses;
      const delay =
        query.__case === 'timeout'
          ? 600
          : query.__case === 'late' && String(query.search).includes('旧查询')
            ? 1000
            : 30;
      setTimeout(send, delay);
      return;
    }
    if (url.pathname === '/fixture-diagnostics') {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ rows: rows.length, openResponses, requests, ...(pendingRepairs ? {
        bindings: [...bound].map(([repairId, ids]) => [repairId, ids.length === 1 ? ids[0] : ids]),
        bindingFields: [...bound].map(([repairId, ids]) => ({ repairId, 关联台账记录ID: ids.join(','), 台账关联状态: '已关联' })),
      } : {}) }));
      return;
    }
    const file =
      url.pathname === '/app.js'
        ? 'app.js'
        : url.pathname === '/app.css'
          ? 'app.css'
          : url.pathname === '/assets/vnet-official-logo.png'
            ? 'logo'
            : null;
    if (file) {
      res.setHeader(
        'Content-Type',
        file === 'app.js'
          ? 'text/javascript'
          : file === 'app.css'
            ? 'text/css'
            : 'image/png',
      );
      let bytes = fs.readFileSync(
        file === 'logo'
          ? path.join(root, 'client/public/assets/vnet-official-logo.png')
          : path.join(output, file),
      );
      if (file === 'app.css' && url.searchParams.get('missingBase') === '1')
        bytes = Buffer.from(
          bytes
            .toString('utf8')
            .replace(/\.equipment-ledger-page\s*\{[^}]*\}/u, ''),
        );
      res.end(bytes);
      return;
    }
    res.setHeader('Content-Type', 'text/html');
    res.end(
      `<!doctype html><html lang="zh-CN" data-ledger-source="${pendingRepairs ? 'pending-repairs' : revision3 ? 'snapshot' : 'representative'}"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>设备台账开发验收</title><link rel="stylesheet" href="/app.css${url.searchParams.get('missingBase') === '1' ? '?missingBase=1' : ''}"><div id="root"></div><script src="/app.js"></script></html>`,
    );
  });
  server.listen(port, '127.0.0.1', () =>
    console.log(
      `LEDGER_FIXTURE_READY port=${port} rows=${rows.length} developmentMs=${Date.now() - started}`,
    ),
  );
  const close = () => {
    fs.writeFileSync(
      path.join(output, 'browser-network-evidence.json'),
      JSON.stringify({ rows: rows.length, requests, openResponses }, null, 2),
    );
    server.close(() => process.exit());
  };
  process.on('SIGINT', close);
  process.on('SIGTERM', close);
}
