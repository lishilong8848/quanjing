'use strict';
const fs = require('node:fs'),
  path = require('node:path'),
  { chromium } = require('playwright-core'),
  assert = require('node:assert/strict');
const { evaluateSeries } = require('../helpers/interaction-performance.cjs');
const ts = require('typescript');

// Usage: node test/visual/first-data-performance.cjs <client-build> [repetitions]
// Isolate the standalone HTML renderer from Nest bootstrap and all business modules.
function getRenderer() {
  const src = path.resolve(__dirname, '../../server/main.ts');
  const ast = ts.createSourceFile(
    src,
    fs.readFileSync(src, 'utf8'),
    ts.ScriptTarget.Latest,
    true,
  );
  const renderers = ast.statements.filter(
    (stmt) =>
      ts.isFunctionDeclaration(stmt) &&
      ['renderStandaloneIndex', 'serializeInlineJson'].includes(
        stmt.name?.text,
      ),
  );
  assert.equal(renderers.length, 2);
  const js = ts.transpileModule(
    renderers.map((stmt) => stmt.getText(ast)).join('\n'),
    {
      compilerOptions: {
        target: ts.ScriptTarget.ES2022,
        module: ts.ModuleKind.CommonJS,
      },
    },
  ).outputText;
  const context = { exports: {}, readFileSync: fs.readFileSync };
  require('node:vm').runInNewContext(js, context);
  return context.exports.renderStandaloneIndex;
}
const renderStandaloneIndex = getRenderer();
const local = path.resolve(process.argv[2] || 'dist/client');
const runs = Number(process.argv[3] || 20);
assert.ok(Number.isSafeInteger(runs) && runs > 0);
assert.ok(fs.existsSync(path.join(local, 'index.html')));
const mime = {
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2',
};
const session = {
  role: 'admin',
  capabilities: {
    canEdit: true,
    canDelete: true,
    canForceRefresh: true,
    canAccessContracts: true,
  },
  accountId: 'demo',
  authorizationVersion: 1,
  displayName: '隔离验证',
  purchaseBuilding: null,
  expiresAt: Date.now() + 3600000,
  principalFingerprint: 'read-only-fixture',
};
const cases = [
  [
    '/file-publication',
    '/api/file-publication/batches',
    {
      batches: [
        {
          id: '6f6e4f8e-928e-40a5-b6ba-ede91e4d52ee',
          title: '隔离发布记录',
          groups: [],
          code: 'ISOLATED',
          publisher: '隔离',
          status: 'published',
          submittedAt: '2026-12-10T03:15:00.000Z',
          files: [],
          canReview: false,
          canDownload: false,
        },
      ],
      page: 1,
      pageSize: 20,
      total: 1,
    },
    '隔离发布记录',
  ],
  [
    '/immersive-sandbox',
    '/api/immersive-sandbox/scenes',
    {
      canUpload: false,
      builtInRemoved: true,
      scenes: [
        {
          id: '550e8400-e29b-41d4-a716-446655440000',
          title: '隔离冷机测试场景',
          description: '仅用于目录渲染',
          category: '暖通',
        },
      ],
    },
    '隔离冷机测试场景',
  ],
  [
    '/operations-kb',
    '/api/operations-kb/stats',
    {
      total: 5576,
      modules: 76,
      attachments: 3262,
      latestUpdatedAt: '2026-12-12',
    },
    '2026-12-12',
  ],
  [
    '/ali-drill-review',
    '/api/risk-inspection/ali-drill-review',
    {
      issues: Array.from({ length: 82 }, (_, i) => ({
        recordId: 'rec' + i,
        code: 'DR' + i,
        scene: '隔离联动场景' + i,
        date: '2026-12-10',
        building: 'A楼',
        specialty: '电气',
        risk: '中',
        aliIssue: '回读演练明细' + i,
        vnetIssue: '协作',
        people: [],
        peopleSource: 'missing',
        aliScore: 90,
        score: 90,
        passingScore: 80,
        grade: 'A',
        reviewUrl: '',
        hasEopLink: false,
        sourceUrl: '',
      })),
      syncedAt: '2026-12-12T03:01:00Z',
      stale: false,
      canRefresh: true,
    },
    '隔离联动场景',
  ],
  [
    '/construction-management',
    '/api/duty-schedules/construction-management',
    {
      generatedAt: '2026-12-12T01:53:00Z',
      summary: {
        total: 19,
        active: 0,
        pendingApproval: 0,
        endingSoon: 0,
        attachmentIssues: 0,
        completedFollowups: 0,
        latestUpdatedAt: '2026-12-12T01:53:00Z',
      },
      items: [],
      followups: [],
      imageAuditStatus: {
        configured: false,
        enabled: false,
        supportsImageInput: false,
        message: '',
        provider: '',
      },
      sectionStatus: {
        overview: { configured: true },
        followups: { configured: true },
      },
    },
    '09:53',
  ],
];
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function run(browser, root, [pagePath, endpoint, data, text], latency) {
  const ctx = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    serviceWorkers: 'block',
    locale: 'zh-CN',
    timezoneId: 'Asia/Shanghai',
  });
  const page = await ctx.newPage(),
    seen = [],
    errors = [];
  page.on('pageerror', (e) => errors.push(e.message.slice(0, 134)));
  const base = 'https://isolated.invalid';
  await ctx.routeWebSocket('**/*', (s) => s.close());
  await ctx.route('**/*', async (r) => {
    const req = r.request(),
      url = new URL(req.url()),
      u = url.pathname;
    if (url.origin !== base) return r.abort();
    const respond = (status, body) =>
      r.fulfill({
        status,
        contentType: 'application/json',
        body: JSON.stringify(body),
      });
    if (req.method() !== 'GET') return respond(404, {});
    if (u === pagePath)
      return r.fulfill({
        contentType: 'text/html; charset=utf-8',
        body: renderStandaloneIndex(
          path.join(root, 'index.html'),
          'synthetic',
          'fixture',
        ),
      });
    if (u === '/api/access/session') {
      seen.push(u);
      await wait(latency.session);
      return respond(200, session);
    }
    if (u === '/api/file-publication/options') {
      seen.push(u);
      await wait(latency.data);
      return respond(200, {
        groups: [],
        sources: [],
        canPublish: false,
        canReview: false,
        canReadPublication: true,
      });
    }
    if (u === endpoint) {
      seen.push(u);
      await wait(latency.data);
      return respond(200, data);
    }
    if (u.endsWith('/summary')) return respond(200, { pending: 0 });
    if (u.startsWith('/api/')) {
      seen.push(u);
      return respond(404, {});
    }
    if (u.startsWith('/chunks/')) await wait(latency.chunk);
    const f = path.join(root, u);
    if (
      f.startsWith(root + path.sep) &&
      mime[path.extname(f)] &&
      fs.existsSync(f)
    )
      return r.fulfill({ path: f, contentType: mime[path.extname(f)] });
    return respond(404, {});
  });
  await page.addInitScript(
    ({ needle }) => {
      const check = () => {
        if (document.querySelector('main')?.innerText?.includes(needle)) {
          window.firstData = performance.now();
          return;
        }
        requestAnimationFrame(check);
      };
      requestAnimationFrame(check);
    },
    { needle: text },
  );
  try {
    await page.goto(base + pagePath, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(
      () => window.firstData !== undefined,
      undefined,
      { timeout: 5000 },
    );
    const timing = await page.evaluate(
      ({ ep }) => ({
        visibleMs: Math.ceil(window.firstData),
        api: performance
          .getEntriesByType('resource')
          .filter((e) => new URL(e.name).pathname === ep)
          .map((e) => [Math.round(e.startTime), Math.round(e.responseEnd)]),
      }),
      { ep: endpoint },
    );
    const chunkUrls = await page.evaluate(() =>
      performance
        .getEntriesByType('resource')
        .map((e) => new URL(e.name).pathname)
        .filter((x) => x.startsWith('/chunks/')),
    );
    assert.equal(new Set(chunkUrls).size, chunkUrls.length);
    if (pagePath === '/file-publication')
      assert.equal(
        seen.filter((x) => x === '/api/file-publication/options').length,
        1,
      );
    assert.equal(seen.filter((x) => x === endpoint).length, 1);
    assert.equal(seen.filter((x) => x === '/api/access/session').length, 1);
    assert.equal(errors.length, 0);
    return { path: pagePath, ...timing };
  } catch (e) {
    console.error(pagePath, e.message.slice(0, 150), errors, seen.slice(0, 8));
    throw e;
  } finally {
    await ctx.close();
  }
}
(async () => {
  const browser = await chromium.launch({
    headless: true,
    args: [
      '--host-resolver-rules=MAP * ~NOTFOUND',
      '--disable-background-networking',
      '--disable-gpu',
    ],
  });
  const results = [],
    latency = { session: 145, chunk: 175, data: 425 };
  try {
    for (let i = 0; i < runs; i++)
      for (const input of cases) {
        results.push(await run(browser, local, input, latency));
      }
  } finally {
    await browser.close();
  }
  const summary = {};
  for (const [route] of cases) {
    const times = results
      .filter((result) => result.path === route)
      .map((result) => result.visibleMs);
    summary[route] = evaluateSeries(times, runs, 1000);
    if (!summary[route].everySamplePassed) process.exitCode = 1;
  }
  console.log(
    JSON.stringify({ synthetic: true, latency, summary, results }, null, 2),
  );
})().catch((err) => {
  console.error(err.message);
  process.exitCode = 1;
});
