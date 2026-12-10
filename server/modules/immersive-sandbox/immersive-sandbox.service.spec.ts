import { mkdtemp, mkdir, readFile, readdir, rm, stat, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { IMMERSIVE_SCENE_CONTENT_CSP } from '../../../shared/immersive-sandbox';
import { ImmersiveSandboxService } from './immersive-sandbox.service';

describe('immersive sandbox shared scene store', () => {
  let temp: string;
  let root: string;
  const isolate = () => {
    const store = new ImmersiveSandboxService();
    jest.spyOn(store as unknown as { root: () => string }, 'root').mockReturnValue(root);
    return store;
  };
  const fixture = async (bytes: Buffer, originalname = '演练.html') => {
    const path = join(temp, 'incoming');
    await writeFile(path, bytes);
    return { path, originalname, size: bytes.length };
  };

  beforeEach(async () => {
    temp = await mkdtemp(join(tmpdir(), 'immersive-sandbox-test-'));
    root = join(temp, 'scenes');
  });

  afterEach(async () => {
    await rm(temp, { recursive: true, force: true });
  });

  it('does not create anything on an empty read', async () => {
    expect(await isolate().list()).toEqual([]);
    await expect(stat(root)).rejects.toHaveProperty('code', 'ENOENT');
  });

  it('publishes atomic metadata and keeps the upload unchanged across restart', async () => {
    const bytes = Buffer.from('\uFEFF<!doctype html><html lang="zh"><head><title>测试</title></head><body></body></html>');
    const scene = await isolate().create({ title: '  桌面练习  ', description: '操作步骤' }, await fixture(bytes));
    expect(scene).toMatchObject({ title: '桌面练习', category: '网页仿真', description: '操作步骤' });
    expect(scene.id).toMatch(/^[a-f0-9-]{36}$/);
    expect(await readdir(root)).toEqual([scene.id]);
    expect(await readFile(join(root, scene.id, 'document.htm'))).toEqual(bytes);

    const restarted = isolate();
    expect(await restarted.list()).toEqual([scene]);
    const chunks: Buffer[] = [];
    for await (const chunk of await restarted.document(scene.id)) chunks.push(chunk);
    const html = Buffer.concat(chunks).toString();
    expect(html.startsWith('<!doctype html><meta charset="utf-8"><meta name="referrer" content="no-referrer"><meta http-equiv="Content-Security-Policy"')).toBe(true);
    expect(html).toContain(IMMERSIVE_SCENE_CONTENT_CSP);
    expect(html).not.toContain('\uFEFF');
    expect(html.endsWith(bytes.toString().slice(1))).toBe(true);
  });

  it('rejects non-page, non-UTF-8, empty upload and unrecognized paths', async () => {
    const store = isolate();
    await expect(store.create({ title: 'A' }, await fixture(Buffer.from('PK\u0003\u0004'))))
      .rejects.toThrow('完整的 HTML');
    await expect(store.create({ title: 'B' }, await fixture(Buffer.from([0xff, 0xfe, 0x48]))))
      .rejects.toThrow('UTF-8');
    const zip = await fixture(Buffer.from('<html></html>'), 'other.zip');
    expect(() => store.create({ title: 'C' }, zip)).toThrow('.html 或 .htm');
    expect(() => store.create({ title: '\n ' })).toThrow('场景名称');
    expect(() => store.create({ title: 'D' })).toThrow('.html 或 .htm');
    await expect(store.document('../incoming')).rejects.toThrow('未找到');
    await expect(store.document('00000000-0000-4000-8000-000000000000')).rejects.toThrow('未找到');
    expect(await store.list()).toEqual([]);
  });

  it('rejects linked build output but does not mistake comments or inline script text for HTML tags', async () => {
    const store = isolate();
    for (const dependency of [
      '<script type="module" src=/assets/index.js></script>',
      "<link href='styles.css' rel='alternate stylesheet'>",
      '<link rel="modulepreload" href="https://example.invalid/main.js">',
      '<script src></script>',
    ]) {
      await expect(store.create({ title: '外链' }, await fixture(Buffer.from('<!doctype html><head>' + dependency))))
        .rejects.toThrow('单文件离线 HTML');
    }
    const bytes = Buffer.from(
      '<!doctype html><!-- <script src="/fake.js"> --><script>' +
      'const example = `<script src="/fake.js"> <link rel="stylesheet" href="/fake.css">`;' +
      '</script><link rel="stylesheet" href="data:text/css,body%7B%7D"><body>OK</body>',
    );
    await expect(store.create({ title: '离线仿真' }, await fixture(bytes))).resolves.toMatchObject({ title: '离线仿真' });
  });

  it('does not list staged or malformed rows and does not mask storage failure', async () => {
    const store = isolate();
    await mkdir(join(root, 'pending-crash'), { recursive: true });
    const malformed = join(root, '00000000-0000-4000-8000-000000000000');
    await mkdir(malformed);
    await writeFile(join(malformed, 'scene.json'), '{bad');
    await writeFile(join(malformed, 'document.htm'), '<html></html>');
    expect(await store.list()).toEqual([]);
    root = join(temp, 'unavailable-as-directory');
    await writeFile(root, 'not a directory');
    await expect(isolate().list()).rejects.toHaveProperty('code', 'ENOTDIR');
  });

  it('does not return a successful prefix-only document when the stored file disappears', async () => {
    const store = isolate();
    const scene = await store.create({ title: '待删除' }, await fixture(Buffer.from('<html><body>OK</body></html>')));
    const internals = store as unknown as { record: (root: string, id: string) => Promise<{ documentPath: string } | undefined> };
    const inspect = internals.record.bind(store);
    jest.spyOn(internals, 'record').mockImplementationOnce(async (folder, id) => {
      const result = await inspect(folder, id);
      if (result) await unlink(result.documentPath);
      return result;
    });
    await expect(store.document(scene.id)).rejects.toThrow('未找到该仿真场景');
  });

  it('does not expose a retired document if cleanup is delayed and retries cleanup before a later upload', async () => {
    const store = isolate();
    const scene = await store.create({ title: '待清理' }, await fixture(Buffer.from('<html><body>retired</body></html>')));
    // Model a temporarily busy Windows file without affecting the user's real filesystem.
    jest.spyOn(store as unknown as { reclaim: (root: string, id: string) => Promise<void> }, 'reclaim')
      .mockResolvedValueOnce(undefined);
    await store.remove(scene.id);
    expect(await readFile(join(root, scene.id, 'document.htm'), 'utf8')).toContain('retired');
    expect(await isolate().list()).toEqual([]);
    await expect(isolate().document(scene.id)).rejects.toThrow('未找到该仿真场景');
    const kept = await isolate().create({ title: '新场景' }, await fixture(Buffer.from('<html><body>new</body></html>')));
    await expect(stat(join(root, scene.id))).rejects.toHaveProperty('code','ENOENT');
    expect(await isolate().list()).toEqual([kept]);
  });
});
