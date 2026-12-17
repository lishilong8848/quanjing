const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { brotliCompressSync, constants } = require('node:zlib');
const ts = require('typescript');
const { rspack } = require('@rspack/core');
const { chromium } = require('playwright-core');
const { createPrivateUpsPlayback } = require('../../client/immersive-ups-build.cjs');
const base = require('../helpers/meeting-browser.rspack.cjs');

const root = path.resolve(__dirname, '../..');
const local = value => path.join(root, value);
const sceneId = 'ec583c2a-763e-4d78-8fbc-d2c6b81eacff';
const api = '/api/immersive-sandbox/scenes';
const prefixSource = ts.transpileModule(require('node:fs').readFileSync(local('shared/immersive-sandbox.ts'), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS },
});
const sandbox = { exports: {} };
require('node:vm').runInNewContext(prefixSource.outputText, sandbox);
const { IMMERSIVE_SCENE_CSP, IMMERSIVE_SCENE_DOCUMENT_PREFIX, IMMERSIVE_UPS_PLAYBACK_TYPE, UPS_BYPASS_SCENE } = sandbox.exports;

async function build(target) {
  const entry = path.join(target, 'entry.tsx');
  const source = [
    "import { createRoot } from 'react-dom/client';",
    "import { BrowserRouter, Route, Routes } from 'react-router-dom';",
    'import { AccessProvider } from ' + JSON.stringify(local('client/src/access/AccessProvider')) + ';',
    'import ImmersiveSandbox from ' + JSON.stringify(local('client/src/pages/ImmersiveSandbox')) + ';',
    'import ' + JSON.stringify(local('test/helpers/meeting-browser.css')) + ';',
    "createRoot(document.getElementById('root')!).render(<BrowserRouter><AccessProvider><Routes><Route path='/immersive-sandbox/:sceneId?' element={<ImmersiveSandbox />} /></Routes></AccessProvider></BrowserRouter>);",
  ];
  await fs.writeFile(entry, source.join('\n'));
  const compiler = rspack({
    ...base, entry: { main: entry }, output: { ...base.output, path: target, clean: false },
    resolve: { ...base.resolve, modules: ['node_modules', local('node_modules')] },
  });
  await new Promise((resolve, reject) => compiler.run((error, stats) => {
    if (error || stats.hasErrors()) return reject(error || new Error(stats.toString({ all: false, errors: true })));
    compiler.close(resolve);
  }));
}

async function exerciseFallback(page) {
  const frame = page.frameLocator('iframe').first();
  const panel = frame.locator('.ups-compatibility');
  await panel.getByRole('heading', { name: 'UPS 兼容模式' }).waitFor();
  await page.getByRole('navigation', { name: '仿真工具' }).waitFor();
  await panel.getByText('UPS 面板 · 输出保护中 · 供电 逆变').waitFor();
  const off = panel.getByRole('button', { name: '0 关闭逆变器' });
  await off.focus();
  await page.keyboard.down('Space');
  await page.waitForTimeout(3100);
  await page.keyboard.up('Space');
  await panel.getByRole('button', { name: '确认关闭' }).click();
  await panel.getByText('UPS 面板 · 自动旁路 · 供电 自动旁路').waitFor();
  await panel.getByRole('button', { name: '维修旁路钥匙' }).click();
  await panel.getByRole('button', { name: /维修旁路 MAINT/ }).click();
  await panel.getByText(/供电 手动维修旁路/).waitFor();
  for (const name of [/总进线 FEED/, /Q4 内部输出/, /Q1 主路输入/, /^主路电源/, /Q2 旁路输入/, /^旁路电源/, /电池组 S1/, /电池组 S2/]) {
    await panel.getByRole('button', { name }).click();
  }
  await panel.getByText(/操作完成/).waitFor();
  await frame.getByText('考核', { exact: true }).click();
  assert(await frame.getByLabel('考核').isChecked());
  assert.equal(await panel.locator('[data-next=true]').count(), 0);
  await frame.getByLabel('场景').selectOption('toInverter');
  await panel.getByText(/供电 手动维修旁路/).waitFor();
  await frame.getByRole('button', { name: '重置当前场景' }).click();
  assert.equal(await panel.getByRole('button', { name: /电池组 S1/ }).getAttribute('aria-pressed'), 'false');
  await panel.getByRole('button', { name: /电池组 S1/ }).click();
  assert.equal(await panel.getByRole('button', { name: /电池组 S1/ }).getAttribute('aria-pressed'), 'true');
  await page.getByRole('link', { name: '返回场景目录' }).click();
  await page.getByRole('heading', { name: '实境沙盘' }).waitFor();
}

async function main() {
  const target = await fs.mkdtemp(path.join(os.tmpdir(), 'ups-compatibility-browser-'));
  await build(target);
  const original = await fs.readFile(local('client/public/' + UPS_BYPASS_SCENE));
  const playback = brotliCompressSync(createPrivateUpsPlayback(original, IMMERSIVE_SCENE_DOCUMENT_PREFIX), {
    params: { [constants.BROTLI_PARAM_QUALITY]: 3 },
  });
  const session = {
    role: 'viewer', accountId: 'ups-browser-fixture', displayName: '测试用户', expiresAt: Date.now() + 3600000,
    principalFingerprint: 'ups-browser-fixture', capabilities: { canEdit: false, canDelete: false, canForceRefresh: false },
  };
  const server = http.createServer(async (req, res) => {
    const pathname = new URL(req.url, 'http://127.0.0.1').pathname;
    const json = body => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(body)); };
    if (pathname === '/api/access/session') return json(session);
    if (pathname === '/api/access/feishu/config') return json({ enabled: false });
    if (pathname === api) return json({ scenes: [], canUpload: false });
    if (pathname === '/' + UPS_BYPASS_SCENE) {
      res.writeHead(200, { 'content-type': 'text/html', 'content-security-policy': IMMERSIVE_SCENE_CSP });
      return res.end(original);
    }
    if (pathname === api + '/' + sceneId + '/document') {
      res.writeHead(200, {
        'content-type': IMMERSIVE_UPS_PLAYBACK_TYPE, 'content-encoding': 'br',
        'content-disposition': 'attachment', etag: 'W/"ups-fixture"',
      });
      return res.end(playback);
    }
    const file = pathname.startsWith('/immersive-sandbox') ? 'index.html' : pathname.slice(1);
    const location = path.resolve(target, file);
    if (!location.startsWith(target + path.sep)) { res.writeHead(404); return res.end(); }
    try {
      const bytes = await fs.readFile(location);
      const ext = path.extname(location);
      res.setHeader('content-type', { '.js': 'text/javascript', '.css': 'text/css', '.html': 'text/html' }[ext] || 'application/octet-stream');
      res.end(bytes);
    } catch { res.writeHead(404); res.end(); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = 'http://127.0.0.1:' + server.address().port;
  const launch = args => chromium.launch({ executablePath: process.env.CHROME_EXECUTABLE ||
    'C:/Program Files/Google/Chrome/Application/chrome.exe', headless: true, args });
  let browser;
  try {
    browser = await launch(['--disable-webgl']);
    const phone = await browser.newPage({ viewport: { width: 390, height: 790 }, hasTouch: true, isMobile: true });
    await phone.goto(origin + '/immersive-sandbox/ups-maintenance-bypass');
    await exerciseFallback(phone);
    await phone.goto(origin + '/immersive-sandbox/' + sceneId);
    await exerciseFallback(phone);
    await browser.close();

    browser = await launch(['--use-angle=swiftshader', '--enable-unsafe-swiftshader']);
    const page = await browser.newPage({ viewport: { width: 1366, height: 850 } });
    await page.goto(origin + '/immersive-sandbox/ups-maintenance-bypass');
    const frame = page.frameLocator('iframe').first();
    await page.getByRole('navigation', { name: '仿真工具' }).waitFor();
    assert.equal(await frame.locator('#stage').getAttribute('data-ready'), '1');
    assert.equal(await frame.locator('.ups-compatibility').count(), 0);
    await frame.getByLabel('场景').selectOption('toInverter');
    await frame.locator('#ups-canvas').evaluate(canvas => {
      canvas.dispatchEvent(new CustomEvent('ups-part', { detail: { type: 'toggle', id: 'S1' } }));
      canvas.getContext('webgl2')?.getExtension('WEBGL_lose_context')?.loseContext();
      canvas.dispatchEvent(new Event('webglcontextlost'));
    });
    await frame.getByRole('heading', { name: 'UPS 兼容模式' }).waitFor();
    assert.equal(await frame.getByLabel('场景').inputValue(), 'toInverter');
    assert.equal(await frame.getByRole('button', { name: /电池组 S1/ }).getAttribute('aria-pressed'), 'true');
    assert.equal(await frame.getByRole('button', { name: /电池组 S2/ }).getAttribute('aria-pressed'), 'false');
    console.log('Embedded and uploaded UPS load without WebGL, interactive practice and assessment pass, and 3D context loss retains state.');
  } finally {
    if (browser) await browser.close();
    await new Promise(resolve => server.close(resolve));
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
