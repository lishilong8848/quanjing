import { getImmersiveSandboxCatalog, getImmersiveSandboxDocument, getImmersiveSandboxUpsDocument, removeImmersiveSandboxScene, uploadImmersiveSandboxScene } from '../../client/src/api/immersive-sandbox';
import { dispatchAccessInvalidated } from '../../client/src/access/access-events';
import { IMMERSIVE_SANDBOX_API, IMMERSIVE_SCENE_CSP, IMMERSIVE_SCENE_DOCUMENT_PREFIX, IMMERSIVE_UPS_PLAYBACK_TYPE, UPS_BYPASS_PACKED_SCENE, UPS_BYPASS_SCENE, UPS_BYPASS_SCENE_ID } from '../../shared/immersive-sandbox';
import { gunzipSync } from 'node:zlib';
import { createSandboxPlaybackCache } from '../../client/src/pages/ImmersiveSandbox/playback-cache';
import { runInNewContext } from 'node:vm';

jest.mock('../../client/src/access/access-events', () => ({ dispatchAccessInvalidated: jest.fn() }));

describe('实境沙盘场景删除请求', () => {
  const sceneId = 'ec583c2a-763e-4d78-8fbc-d2c6b81eacff';
  const csrfToken = 'a'.repeat(43);
  let fetchMock: jest.SpyInstance;
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const signal = () => new AbortController().signal;

  beforeEach(() => {
    jest.clearAllMocks();
    Object.defineProperty(globalThis, 'window', { configurable: true, value: { setTimeout, clearTimeout, csrfToken } });
    fetchMock = jest.spyOn(globalThis, 'fetch');
  });

  afterEach(() => {
    fetchMock.mockRestore();
    if (originalWindow) Object.defineProperty(globalThis, 'window', originalWindow);
    else Reflect.deleteProperty(globalThis, 'window');
  });

  it.each([
    ['https://site.invalid', '', 'https://site.invalid/e-training/access', true],
    ['https://site.invalid', '/app/', 'https://site.invalid/app/e-training/access', true],
    ['http://127.0.0.1:18861', '', 'http://127.0.0.1:18861/e-training/access', true],
    ['https://site.invalid', '', 'http://127.0.0.1:18761/access', false],
    ['https://site.invalid', '', 'https://elsewhere.invalid/e-training/access', false],
    ['https://site.invalid', '', 'https://site.invalid/e-training/access?next=external', false],
    ['https://site.invalid', 'app', 'https://site.invalid/e-training/access', false],
    ['https://site.invalid', '', 'invalid', false],
  ] as const)('受管训练仅接受本站入口 %s %s %s', async (site, prefix, value, accepted) => {
    const saved = process.env.CLIENT_BASE_PATH;
    try {
      process.env.CLIENT_BASE_PATH = prefix;
      Object.defineProperty(window, 'location', { configurable: true, value: new URL(site) });
      fetchMock.mockResolvedValueOnce(new Response('<p>fixture</p>', { headers: {
        'content-type': 'text/html', 'content-disposition': 'attachment',
        'x-training-version': 'a'.repeat(64), 'x-training-access': value,
      }}));
      await jest.isolateModulesAsync(async () => {
        const { getTrainingDocument } = require('../../client/src/api/immersive-sandbox');
        const { blob } = await getTrainingDocument(signal());
        expect(await blob.text()).toContain('window.TRAINING_ACCESS_URL=' + JSON.stringify(accepted ? value : '') + ';');
        const mount = prefix.replace(/^\/+|\/+$/g, '');
        expect(fetchMock.mock.calls[0][0]).toBe((mount ? '/' + mount : '') + IMMERSIVE_SANDBOX_API + '/e-building-training/document');
      });
    } finally {
      if (saved === undefined) delete process.env.CLIENT_BASE_PATH;
      else process.env.CLIENT_BASE_PATH = saved;
    }
  });

  it.each([sceneId, UPS_BYPASS_SCENE_ID])('对 %s 仅发送同源带令牌的删除请求', async id => {
    fetchMock.mockResolvedValue(new Response(null, { status: 204 }));
    await expect(removeImmersiveSandboxScene(id, signal())).resolves.toBeUndefined();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith(expect.stringMatching(`${IMMERSIVE_SANDBOX_API}/${id}$`), expect.objectContaining({
      method: 'DELETE', credentials: 'same-origin', redirect: 'error', cache: 'no-store', headers: { 'X-Suda-Csrf-Token': csrfToken },
    }));
    expect(fetchMock.mock.calls[0][1]).not.toHaveProperty('body');
  });

  it('不把成功页、权限错误或非法编号当成已删除', async () => {
    fetchMock.mockResolvedValueOnce(new Response('<html>登录</html>', { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ message: '请使用管理员账号' }), { status: 403, headers: { 'content-type': 'application/json' } }));
    await expect(removeImmersiveSandboxScene('../unrelated', signal())).rejects.toThrow('编号无效');
    expect(fetchMock).not.toHaveBeenCalled();
    await expect(removeImmersiveSandboxScene(sceneId, signal())).rejects.toThrow('删除结果未确认');
    await expect(removeImmersiveSandboxScene(sceneId, signal())).rejects.toMatchObject({ status: 403, message: '请使用管理员账号' });
    expect(dispatchAccessInvalidated).toHaveBeenCalledTimes(1);
  });

  it('接受旧版目录和新版内置撤下标记，拒绝不确定类型', async () => {
    const base = { scenes: [{ id: sceneId, title: '测试场景', category: '', description: '' }], canUpload: true };
    fetchMock.mockImplementationOnce(async () => Response.json(base))
      .mockImplementationOnce(async () => Response.json({ ...base, builtInRemoved: true }))
      .mockImplementationOnce(async () => Response.json({ ...base, builtInRemoved: 'false' }));
    await expect(getImmersiveSandboxCatalog(signal())).resolves.toEqual(base);
    await expect(getImmersiveSandboxCatalog(signal())).resolves.toMatchObject({ builtInRemoved: true });
    await expect(getImmersiveSandboxCatalog(signal())).rejects.toThrow('目录响应无效');
  });

  it('大网页压缩后提交一次，服务端拒绝后不自动再发原文', async () => {
    const contents = '<!doctype html><body>' + '内'.repeat(600_000) + '</body>';
    const file = new File([contents], 'fixture.html', { type: 'text/html' });
    fetchMock.mockResolvedValue(new Response(null, { status: 413 }));
    await expect(uploadImmersiveSandboxScene({title:'测试',category:'',description:'',file},signal())).rejects.toMatchObject({status:413});
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const posted = (fetchMock.mock.calls[0][1].body as FormData).get('file') as File;
    expect(posted.name).toBe('fixture.html.gz');
    expect(posted.type).toBe('application/gzip');
    expect(posted.size).toBeLessThan(file.size / 100);
    expect(gunzipSync(Buffer.from(await posted.arrayBuffer())).toString()).toBe(contents);
  });

  it('仿真文档须核对安全前缀，重开也要以会话向服务器确认', async () => {
    const label = { title: '暖通仿真 %', category: '暖通' };
    const headers = { 'content-type': 'text/html; charset=utf-8', 'content-disposition': 'attachment', etag: 'W/"fixture"',
      'x-immersive-scene-label': encodeURIComponent(JSON.stringify(label)) };
    fetchMock.mockResolvedValueOnce(new Response('<html>无隔离设置</html>', { headers }))
      .mockResolvedValueOnce(new Response(IMMERSIVE_SCENE_DOCUMENT_PREFIX + '<body>测试</body>', { headers }))
      .mockResolvedValueOnce(new Response(null, { status: 304 }))
      .mockResolvedValueOnce(new Response(null, { status: 403 }));
    await expect(getImmersiveSandboxDocument(sceneId, signal())).rejects.toThrow('缺少安全隔离');
    const doc = await getImmersiveSandboxDocument(sceneId, signal());
    expect(doc.blob.type).toMatch(/^text\/html/);
    expect(doc.label).toEqual(label);
    expect(fetchMock.mock.calls[1][1]).toMatchObject({ cache: 'no-cache', credentials: 'same-origin' });
    expect(fetchMock.mock.calls[1][1].headers).not.toHaveProperty('If-None-Match');
    await expect(getImmersiveSandboxDocument(sceneId, signal(), doc)).resolves.toBe(doc);
    expect(fetchMock.mock.calls[2][1]).toMatchObject({ cache: 'no-store', credentials:'same-origin',
      priority: 'high', headers:{'If-None-Match':headers.etag} });
    await expect(getImmersiveSandboxDocument(sceneId, signal(), doc)).rejects.toMatchObject({ status: 403 });
  });

  it('仅对固定内置文件使用普通缓存，拒绝替代页面，保留原文并加上沙盘隔离和模型就绪确认', async () => {
    const original = '<!doctype html><html><body>内置 UPS 文件</body></html>';
    fetchMock.mockResolvedValueOnce(new Response('<html>其他页面</html>', { headers: { 'Content-Type': 'text/html' } }))
      .mockResolvedValueOnce(new Response(original, { headers: { 'Content-Type': 'text/html', 'Content-Security-Policy': IMMERSIVE_SCENE_CSP } }));
    await expect(getImmersiveSandboxUpsDocument(signal())).rejects.toThrow('内置仿真网页无效');
    const document = await getImmersiveSandboxUpsDocument(signal());
    const body = await document.blob.text();
    expect(body.startsWith(IMMERSIVE_SCENE_DOCUMENT_PREFIX)).toBe(true);
    expect(body.endsWith(original)).toBe(true);
    expect(body).toContain('height:100dvh');
    expect(body).toMatch(/\.workbench>\.stage\{[^}]*flex:1[^}]*height:auto/);
    expect(body).toContain("viewport.dataset.ready!=='1'");
    expect(fetchMock).toHaveBeenLastCalledWith('/' + UPS_BYPASS_SCENE, expect.objectContaining({cache:'default',redirect:'error',priority:'high'}));
    fetchMock.mockResolvedValueOnce(Response.json({scenes:[],canUpload:true}));
    await getImmersiveSandboxCatalog(signal(), true);
    expect(fetchMock).toHaveBeenLastCalledWith(IMMERSIVE_SANDBOX_API + '?builtInOnly=1', expect.objectContaining({cache:'no-store'}));
  });

  it.each([304, 200, 403, 404])('预取响应未读完即打开时以本次权限与版本 %d 为准', async status => {
    const cache = createSandboxPlaybackCache();
    const headers = { 'content-type': 'text/html', 'content-disposition': 'attachment', etag: '"old"' };
    const response = new Response(null, { headers });
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    jest.spyOn(response, 'blob').mockImplementation(async () => {
      await pending;
      return new Blob([IMMERSIVE_SCENE_DOCUMENT_PREFIX + 'original']);
    });
    let revalidated!: () => void;
    const reading = new Promise<void>(resolve => { revalidated = resolve; });
    fetchMock.mockResolvedValueOnce(response).mockImplementationOnce(async () => {
      revalidated();
      return new Response(status === 200 ? IMMERSIVE_SCENE_DOCUMENT_PREFIX + 'latest' : null, {
        status, headers: status === 200 ? { ...headers, etag: '"new"' } : headers,
      });
    });
    cache.prepare(sceneId, 1024, false, (s, prefetch) =>
      getImmersiveSandboxDocument(sceneId, s, undefined, undefined, { prefetch }));
    const c = new AbortController();
    const opening = cache.take(sceneId, c.signal);
    const entered = getImmersiveSandboxDocument(sceneId, c.signal, undefined, undefined, { opening });
    await reading;
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[0][1].priority).toBe('low');
    expect(fetchMock.mock.calls[1][1].priority).toBe('high');
    expect(fetchMock.mock.calls[1][1].headers['If-None-Match']).toBe(headers.etag);
    if (status === 304) release();
    if (status >= 400) await expect(entered).rejects.toMatchObject({status});
    else expect(await (await entered).blob.text()).toBe(IMMERSIVE_SCENE_DOCUMENT_PREFIX + (status === 304 ? 'original' : 'latest'));
    c.abort();
    release();
    await opening?.document;
    expect(cache.peek(sceneId)).toBeUndefined();
  });

  it('分开读取已授权的 UPS 布局和模型，拒绝错误长度与缺少隔离头的包', async () => {
    const html = Buffer.from(IMMERSIVE_SCENE_DOCUMENT_PREFIX + '<main>覆盖测试</main>');
    const header = Buffer.alloc(12);
    header.write('NTSIM001');
    header.writeUInt32LE(html.length, 8);
    const model = Buffer.alloc(16);
    model.write('glTF');
    model.writeUInt32LE(2, 4);
    model.writeUInt32LE(model.length, 8);
    const headers = { 'content-type': IMMERSIVE_UPS_PLAYBACK_TYPE, 'content-disposition': 'attachment' };
    fetchMock.mockResolvedValueOnce(new Response(Buffer.concat([header, html, model]), { headers }))
      .mockResolvedValueOnce(new Response(Buffer.concat([header, html, model.subarray(0, 12)]), { headers }))
      .mockResolvedValueOnce(new Response(Buffer.concat([header, Buffer.alloc(html.length, 0x20), model]), { headers }));
    const preferred = await getImmersiveSandboxDocument(sceneId, signal());
    expect(await preferred.blob.text()).toContain('vnet-ups-stage');
    expect(Buffer.from(await preferred.model!.arrayBuffer())).toEqual(model);
    await expect(getImmersiveSandboxDocument(sceneId, signal())).rejects.toThrow('内置模型数据不完整');
    await expect(getImmersiveSandboxDocument(sceneId, signal())).rejects.toThrow('缺少安全隔离设置');
  });

  it('仅在已知压缩大小受限时低优先级预热，不让推测请求误触发会话失效', async () => {
    const headers = { 'Content-Type': 'text/html', 'Content-Security-Policy': IMMERSIVE_SCENE_CSP };
    const large = new Response('不应读取', { headers: { ...headers, 'Content-Encoding': 'br', 'Content-Length': '6000000' } });
    const cancel = jest.spyOn(large.body!, 'cancel');
    fetchMock.mockResolvedValueOnce(large)
      .mockResolvedValueOnce(new Response('无压缩', { headers }))
      .mockResolvedValueOnce(new Response('受限', { status: 403 }))
      .mockResolvedValueOnce(new Response('离线文件', { headers: { ...headers, 'Content-Encoding': 'br', 'Content-Length': '3000000' } }));
    await expect(getImmersiveSandboxUpsDocument(signal(), true)).rejects.toThrow('不适合预加载');
    expect(cancel).toHaveBeenCalledTimes(1);
    await expect(getImmersiveSandboxUpsDocument(signal(), true)).rejects.toThrow('不适合预加载');
    await expect(getImmersiveSandboxUpsDocument(signal(), true)).rejects.toMatchObject({ status: 403 });
    expect(dispatchAccessInvalidated).not.toHaveBeenCalled();
    const document = await getImmersiveSandboxUpsDocument(signal(), true);
    expect(await document.blob.text()).toContain('离线文件');
    expect(fetchMock).toHaveBeenLastCalledWith('/' + UPS_BYPASS_SCENE, expect.objectContaining({ priority: 'low', cache: 'default' }));
  });

  it('只有内置场景补齐不支持原生 fromBase64 的浏览器，逐字节解出原模型', async () => {
    fetchMock.mockResolvedValueOnce(new Response('<html>内置离线模型</html>', {
      headers: { 'content-type': 'text/html', 'content-security-policy': IMMERSIVE_SCENE_CSP },
    }));
    const { blob } = await getImmersiveSandboxUpsDocument(signal());
    const script = (await blob.text()).match(/<script>([\s\S]*?)<\/script>/)?.[1];
    expect(script).toBeDefined();
    const expected = Buffer.from([0, 3, 8, 50, 128, 254, 255]);
    const got = runInNewContext('Object.defineProperty(Uint8Array,"fromBase64",{value:undefined,configurable:true});' +
      script + ';Array.from(Uint8Array.fromBase64(encoded))', {
        atob, window: { addEventListener: jest.fn() }, document: { addEventListener: jest.fn() }, encoded: expected.toString('base64'),
      }) as number[];
    expect(got).toEqual(Array.from(expected));
  });

  it('生产优先走无损压缩文件，旧版本或不支持 Brotli 时仅在 404 后回退一次', async () => {
    const oldEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    try {
      const header = { 'content-type': 'text/html', 'content-security-policy': IMMERSIVE_SCENE_CSP };
      fetchMock.mockResolvedValueOnce(new Response('高压缩模型', { headers: header }))
        .mockResolvedValueOnce(new Response(null, { status: 404 }))
        .mockResolvedValueOnce(new Response('原离线模型', { headers: header }))
        .mockResolvedValueOnce(new Response(null, { status: 403 }));
      const loaded = await getImmersiveSandboxUpsDocument(signal());
      expect(await loaded.blob.text()).toContain('高压缩模型');
      const fallback = await getImmersiveSandboxUpsDocument(signal());
      expect(await fallback.blob.text()).toContain('原离线模型');
      await expect(getImmersiveSandboxUpsDocument(signal())).rejects.toMatchObject({ status: 403 });
      expect(fetchMock.mock.calls.map(call => call[0])).toEqual([
        '/' + UPS_BYPASS_PACKED_SCENE, '/' + UPS_BYPASS_PACKED_SCENE, '/' + UPS_BYPASS_SCENE, '/' + UPS_BYPASS_PACKED_SCENE,
      ]);
    } finally {
      if (oldEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = oldEnv;
    }
  });
});
