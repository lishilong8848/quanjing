import type { INestApplication } from '@nestjs/common';
import { APP_GUARD, Reflector } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { brotliDecompressSync, gzipSync } from 'node:zlib';
import type { AccessPrincipal } from '../../shared/access-control.interface';
import { E_TRAINING_SCENE_ID, IMMERSIVE_SANDBOX_API, IMMERSIVE_SANDBOX_PAGE, IMMERSIVE_SCENE_DOCUMENT_PREFIX, IMMERSIVE_SCENE_MAX_BYTES, UPS_BYPASS_SCENE, UPS_BYPASS_SCENE_ID } from '../../shared/immersive-sandbox';
import { effectivePagePaths } from '../../shared/page-access';
import { UnifiedAccessGuard } from '../../server/common/access/unified-access.guard';
import { UnifiedAccessService } from '../../server/common/access/unified-access.service';
import { ImmersiveSandboxModule } from '../../server/modules/immersive-sandbox/immersive-sandbox.module';
import { ImmersiveSandboxService } from '../../server/modules/immersive-sandbox/immersive-sandbox.service';

const page = IMMERSIVE_SANDBOX_PAGE;
const admin: AccessPrincipal = {role:'admin', purchaseBuilding:null, accountId:'fixture-admin'};
const siteMember: AccessPrincipal = {role:'site_member', purchaseBuilding:null, accountId:'fixture-site'};
const custom: AccessPrincipal = {
  role:'guest', purchaseBuilding:null, accountId:'fixture-custom', authorizationVersion:1,
  effectiveAuthorization:{mode:'independent', baseline:{nativeRole:null, pages:[page], rules:[]},
    overrides:{allowPages:[], denyPages:[], rules:[]}},
};
const actors: Record<string, AccessPrincipal> = {
  admin, siteMember, custom,
  historicalManaged:{role:'purchase_applicant',purchaseBuilding:'H楼',accountId:'feishu-' + 'a'.repeat(64),authorizationVersion:1},
  managedWithoutRole:{...custom,accountId:'local-external-' + 'b'.repeat(64),
    effectiveAuthorization:{...custom.effectiveAuthorization!,baseline:{nativeRole:null,pages:[],rules:[]}}},
  unmanagedFeishuVisitor:{role:'guest',purchaseBuilding:null,accountId:'feishu-' + 'd'.repeat(64)},
  canViewButNotUpload:{role:'editor',purchaseBuilding:null,accountId:'fixture-editor'},
  revoked:{...siteMember,accountId:'fixture-revoked'},
  customDenied:{...custom,effectiveAuthorization:{...custom.effectiveAuthorization!,overrides:{allowPages:[],denyPages:[page],rules:[]}}},
  managedDenied:{...custom,accountId:'feishu-' + 'e'.repeat(64),
    effectiveAuthorization:{...custom.effectiveAuthorization!,overrides:{allowPages:[],denyPages:[page],rules:[]}}},
  impersonated:{...admin,impersonation:{actorAccountId:'fixture-owner'} as AccessPrincipal['impersonation']},
  firstLogin:{...admin,requiresPasswordChange:true},
};
const html = '<!doctype html><html lang="zh"><head><title>模拟工况</title></head><body><main>隔离夹具</main><script>document.body.dataset.running="yes"</script></body></html>';

describe('immersive scene upload through the real controller, guard and persistent store', () => {
  let app: INestApplication | undefined;
  let origin: string, directory: string, storeDir: string;
  let enabled = true;
  const saved = {...process.env};
  const session = (token: string | undefined) => token && actors[token]
    ? {principal:actors[token],principalFingerprint:'fixture-fingerprint-' + token} : undefined;
  const access = {
    cookieName:'sandbox_fixture', isAccessControlEnabled:()=>enabled,
    getUnrestrictedPrincipalFingerprint:()=> 'fixture-disabled-auth',
    renew:session, readSessionIdentity:session,
    pagePermissions:(role: AccessPrincipal['role'], id: string) => ({
      paths:id === 'fixture-revoked' ? ['/operations-kb'] : role === 'site_member' ? [page] : effectivePagePaths(role),
      configured:true, revision:1,
    }),
  };

  async function start() {
    const module = await Test.createTestingModule({
      imports:[ImmersiveSandboxModule],
      providers:[
        {provide:UnifiedAccessService,useValue:access},
        {provide:APP_GUARD, useFactory:(reflector:Reflector)=>new UnifiedAccessGuard(reflector,access as never), inject:[Reflector]},
      ],
    }).compile();
    app = module.createNestApplication();
    jest.spyOn(app.get(ImmersiveSandboxService) as unknown as { root(): string }, 'root').mockReturnValue(storeDir);
    app.useLogger(false);
    await app.listen(0,'127.0.0.1');
    origin = 'http://127.0.0.1:' + (app.getHttpServer().address() as AddressInfo).port;
    process.env.PUBLIC_BASE_URL = origin;
  }

  beforeAll(async()=>{
    directory = mkdtempSync(join(tmpdir(),'nt-immersive-sandbox-http-'));
    storeDir = join(directory,'scenes');
    delete process.env.CLIENT_BASE_PATH;
    await start();
  });
  afterAll(async()=>{
    await app?.close();
    for (const key of ['CLIENT_BASE_PATH','PUBLIC_BASE_URL','ETRAINING_ORIGIN']) {
      if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key];
    }
    if (directory) rmSync(directory,{recursive:true,force:true});
  });

  const get = (actor?:string, suffix = '', etag?:string, encoding?:string, extra?:Record<string,string>) => fetch(origin+IMMERSIVE_SANDBOX_API+suffix, {
    headers:{...(actor && {Cookie:'sandbox_fixture='+actor}),...(etag && {'If-None-Match':etag}),
      ...(encoding && {'Accept-Encoding':encoding}), ...extra},
  });
  function upload(actor?:string, opts: {filename?:string;body?:string | Uint8Array;origin?:string;site?:string;title?:string;mimetype?:string} = {}) {
    const form = new FormData();
    form.set('title',opts.title ?? '隔离 UPS 仿真');
    form.set('category','电气');
    form.set('description','隔离数据，不连接任何设备');
    form.set('file',new Blob([opts.body ?? html],{type:opts.mimetype ?? 'text/html'}),opts.filename ?? '模拟.htm');
    return fetch(origin+IMMERSIVE_SANDBOX_API,{
      method:'POST', body:form,
      headers:{Origin:opts.origin ?? origin,...(actor && {Cookie:'sandbox_fixture='+actor}),
        ...(opts.site && {'Sec-Fetch-Site':opts.site})},
    });
  }
  function remove(id:string, actor?:string, opts: {origin?:string | null;site?:string} = {}) {
    return fetch(origin + IMMERSIVE_SANDBOX_API + '/' + encodeURIComponent(id), {
      method:'DELETE',
      headers:{...(opts.origin !== null && {Origin:opts.origin ?? origin}), ...(actor && {Cookie:'sandbox_fixture='+actor}),
        ...(opts.site && {'Sec-Fetch-Site':opts.site})},
    });
  }

  it('lets approved signed-in accounts read the catalog without template grants and limits management to native admins', async()=>{
    for (const actor of [undefined,'revoked','customDenied','managedDenied','unmanagedFeishuVisitor','firstLogin']) expect((await get(actor)).status).toBe(403);
    for (const actor of ['admin','siteMember','custom','canViewButNotUpload','historicalManaged','managedWithoutRole']) {
      const response = await get(actor);
      expect(response.status).toBe(200);
      expect(response.headers.get('cache-control')).toContain('no-store');
      expect(await response.json()).toEqual({scenes:[],canUpload:actor === 'admin'});
    }
    for (const actor of [undefined,'siteMember','custom','canViewButNotUpload','historicalManaged','managedWithoutRole','impersonated']) expect((await upload(actor)).status).toBe(403);
    expect((await upload('admin',{origin:'https://unrelated.example.invalid',site:'cross-site'})).status).toBe(403);
    expect((await upload('admin',{origin:'https://unrelated.example.invalid'})).status).toBe(403);
    expect((await upload('admin',{origin:'null'})).status).toBe(403);
    enabled = false;
    try {
      expect((await get('admin')).status).toBe(403);
      expect((await upload('admin')).status).toBe(403);
    } finally { enabled = true; }
    expect(readdirSync(directory)).toEqual([]);
  });

  it('rejects non-HTML, broken encoding and nonportable projects without leaving any visible records',async()=>{
    expect((await upload('admin',{filename:'archive.zip'})).status).toBe(400);
    expect((await upload('admin',{body:'not an html document'})).status).toBe(400);
    expect((await upload('admin',{body:Uint8Array.from([0xff,0xfe,0x3c])})).status).toBe(400);
    expect((await upload('admin',{body:'<!doctype html><html><head><script src="/assets/index.js"></script></head><body></body></html>'})).status).toBe(400);
    expect(await (await get('admin')).json()).toEqual({scenes:[],canUpload:true});
  });

  it('rejects oversized multipart uploads without leaving a temporary upload behind',async()=>{
    const staged = () => new Set(readdirSync(tmpdir()).filter(name => name.startsWith('vnet-simulation-upload-')));
    const before = staged();
    expect((await upload('admin',{body:new Uint8Array(IMMERSIVE_SCENE_MAX_BYTES + 1)})).status).toBe(413);
    expect([...staged()].filter(name => !before.has(name))).toEqual([]);
    expect(await (await get('admin')).json()).toEqual({scenes:[],canUpload:true});
  });

  it('creates a shared entry and reads it back after restart without exposing the raw source as a page',async()=>{
    const response = await upload('admin');
    expect(response.status).toBe(201);
    const {scene} = await response.json();
    expect(scene).toEqual({id:expect.any(String),title:'隔离 UPS 仿真',category:'电气',description:'隔离数据，不连接任何设备',bytes:expect.any(Number),transferBytes:expect.any(Number)});
    expect(scene.id).not.toContain('模拟');
    expect(await (await get('siteMember')).json()).toEqual({scenes:[scene],canUpload:false});
    expect(await (await get('siteMember','?builtInOnly=1')).json()).toEqual({scenes:[],canUpload:false});
    expect((await get('revoked','?builtInOnly=1')).status).toBe(403);
    const suffix = '/' + scene.id + '/document';
    expect((await get()).status).toBe(403);
    expect((await get(undefined,suffix)).status).toBe(403);
    expect((await get('revoked',suffix)).status).toBe(403);
    const doc = await get('custom',suffix);
    expect(doc.status).toBe(200);
    const staffDoc = await get('managedWithoutRole',suffix);
    expect(staffDoc.status).toBe(200);
    await staffDoc.body?.cancel();
    expect(doc.headers.get('content-type')).toMatch(/^text\/html/i);
    expect(doc.headers.get('content-disposition')).toMatch(/^attachment/i);
    expect(doc.headers.get('content-security-policy')).toContain('sandbox allow-scripts');
    expect(doc.headers.get('x-content-type-options')).toBe('nosniff');
    const source = await doc.text();
    expect(source.startsWith(IMMERSIVE_SCENE_DOCUMENT_PREFIX)).toBe(true);
    expect(source.indexOf('Content-Security-Policy')).toBeGreaterThanOrEqual(0);
    expect(source.indexOf('Content-Security-Policy')).toBeLessThan(source.indexOf('<script>'));
    expect(source).toContain('隔离夹具');
    await app!.close();
    app = undefined;
    await start();
    expect(await (await get('custom')).json()).toEqual({scenes:[scene],canUpload:false});
    expect(await (await get('custom',suffix)).text()).toBe(source);
    expect((await get('custom','/not-a-scene/document')).status).toBe(404);
  });

  it('accepts the existing full-size offline UPS file and leaves its original bytes intact',async()=>{
    const original = readFileSync(join(process.cwd(),'client','public',UPS_BYPASS_SCENE));
    expect(original.byteLength).toBeGreaterThan(20_000_000);
    const uploaded = await upload('admin',{body:Uint8Array.from(original),title:'模拟 UPS 离线整包'});
    expect(uploaded.status).toBe(201);
    const {scene} = await uploaded.json();
    const document = await get('siteMember','/' + scene.id + '/document');
    const playback = Buffer.from(await document.arrayBuffer());
    expect(playback.byteLength).toBeGreaterThan(original.byteLength);
    expect(playback.subarray(-original.byteLength).equals(original)).toBe(true);
    expect(readFileSync(join(storeDir,scene.id,'document.htm')).equals(original)).toBe(true);
  });

  it('accepts a valid document at exactly the advertised size limit',async()=>{
    const fixture = new Uint8Array(IMMERSIVE_SCENE_MAX_BYTES).fill(0x20);
    fixture.set(new TextEncoder().encode(html));
    const response = await upload('admin',{body:fixture,title:'文件大小边界'});
    expect(response.status).toBe(201);
    const {scene} = await response.json();
    const document = await get('siteMember','/' + scene.id + '/document');
    expect(document.status).toBe(200);
    const reader = document.body!.getReader();
    let bytes = 0;
    for (let read = await reader.read(); !read.done; read = await reader.read()) bytes += read.value.byteLength;
    expect(bytes).toBe(IMMERSIVE_SCENE_MAX_BYTES + Buffer.byteLength(IMMERSIVE_SCENE_DOCUMENT_PREFIX));
  });

  it('bounds gzip transport by the actual HTML size, validates its contents and publishes identical bytes', async () => {
    const compressed = (body:string | Uint8Array) => ({ filename:'fixture.htm.gz', mimetype:'application/gzip', body:Uint8Array.from(gzipSync(body)) });
    expect((await upload('admin',{ filename:'fixture.htm.gz', mimetype:'application/gzip', body:'broken gzip' })).status).toBe(400);
    expect((await upload('admin',compressed('<html><head><script src="main.js"></script></head></html>'))).status).toBe(400);
    expect((await upload('admin',compressed(new Uint8Array(IMMERSIVE_SCENE_MAX_BYTES + 1)))).status).toBe(413);
    const original = '<!doctype html><html><body><!--' + 'a'.repeat(4 * 1024 * 1024) + '-->隔离压缩样例</body></html>';
    const fixture = compressed(original);
    expect(fixture.body.length).toBeLessThan(original.length / 100);
    const uploaded = await upload('admin',fixture);
    expect(uploaded.status).toBe(201);
    const {scene} = await uploaded.json();
    const suffix = '/' + scene.id + '/document';
    const prepared = readFileSync(join(storeDir,scene.id,'playback.br'));
    expect(prepared.length).toBeLessThan(original.length / 100);
    expect(brotliDecompressSync(prepared).toString()).toBe(IMMERSIVE_SCENE_DOCUMENT_PREFIX + original);
    const first = await get('custom', suffix, undefined, 'br');
    const etag = first.headers.get('etag')!;
    expect(etag).toMatch(/^W\/"/);
    expect(first.headers.get('cache-control')).toBe('private, no-cache, must-revalidate');
    expect(first.headers.get('content-encoding')).toBe('br');
    expect(first.headers.get('content-length')).toBe(String(prepared.length));
    expect(first.headers.get('vary')?.toLowerCase().split(/\s*,\s*/)).toEqual(
      expect.arrayContaining(['cookie', 'authorization', 'accept', 'accept-encoding']),
    );
    expect(await first.text()).toBe(IMMERSIVE_SCENE_DOCUMENT_PREFIX + original);
    const identity = await get('custom', suffix, undefined, 'br;q=0, identity');
    expect(identity.headers.get('cache-control')).toBe('private, no-store');
    expect(identity.headers.get('etag')).toBe(etag);
    expect(identity.headers.get('content-encoding')).toBeNull();
    expect(await identity.text()).toBe(IMMERSIVE_SCENE_DOCUMENT_PREFIX + original);
    const unchanged = await get('custom', suffix, etag, 'br');
    expect(unchanged.status).toBe(304);
    expect(unchanged.headers.get('cache-control')).toBe('private, no-cache, must-revalidate');
    expect(unchanged.headers.get('etag')).toBe(etag);
    expect(await unchanged.text()).toBe('');
    for (const actor of ['revoked', 'firstLogin', undefined]) {
      const denied = await get(actor, suffix, actor === undefined ? '*' : etag, 'br');
      expect(denied.status).toBe(403);
      expect(denied.headers.get('cache-control')).toBe('private, no-store');
      expect(denied.headers.get('etag')).toBeNull();
      expect(denied.headers.get('content-encoding')).toBeNull();
      expect(denied.headers.get('content-disposition')).toBeNull();
    }
    expect((await remove(scene.id, 'admin')).status).toBe(204);
    const removed = await get('custom', suffix, etag, 'br');
    expect(removed.status).toBe(404);
    expect(removed.headers.get('cache-control')).toBe('private, no-store');
    expect(removed.headers.get('etag')).toBeNull();
    expect(existsSync(join(storeDir,scene.id,'playback.br'))).toBe(false);
    expect(readdirSync(storeDir).filter(name => name.startsWith('pending-'))).toEqual([]);
  });

  it('lets only a current, non-impersonated same-origin administrator remove scenes', async () => {
    const { scene } = await (await upload('admin', { title:'权限隔离场景' })).json();
    for (const actor of [undefined,'siteMember','custom','canViewButNotUpload','impersonated','firstLogin']) {
      expect((await remove(scene.id, actor)).status).toBe(403);
    }
    expect((await remove(scene.id,'admin',{origin:null})).status).toBe(403);
    expect((await remove(scene.id,'admin',{origin:'null'})).status).toBe(403);
    expect((await remove(scene.id,'admin',{origin:'https://unrelated.example.invalid'})).status).toBe(403);
    expect((await remove(scene.id,'admin',{site:'same-site'})).status).toBe(403);
    enabled = false;
    try { expect((await remove(scene.id,'admin')).status).toBe(403); }
    finally { enabled = true; }
    expect((await get('admin', '/' + scene.id + '/document')).status).toBe(200);
    expect((await remove('00000000-0000-4000-8000-000000000000','admin')).status).toBe(404);
    expect((await remove('not-a-scene','admin')).status).toBe(404);
    expect((await remove('../scene.json','admin')).status).toBe(403);
    expect((await remove(scene.id,'admin')).status).toBe(204);
  });

  it('serializes duplicate removal and upload, preserves other content and persists hiding across restart', async () => {
    const { scene } = await (await upload('admin', { title:'原样例待撤除' })).json();
    const [removed, retried, next] = await Promise.all([remove(scene.id,'admin'), remove(scene.id,'admin'), upload('admin',{title:'新建不受影响'})]);
    expect([removed.status,retried.status,next.status]).toEqual([204,204,201]);
    expect(await removed.text()).toBe('');
    const { scene: kept } = await next.json();
    expect(existsSync(join(storeDir,scene.id,'document.htm'))).toBe(false);
    const before = await (await get('siteMember')).json();
    expect(before.scenes).not.toContainEqual(scene);
    expect(before.scenes).toContainEqual(kept);
    const priorDocument = '/' + scene.id + '/document';
    expect((await get('siteMember',priorDocument)).status).toBe(404);
    const asset = join(process.cwd(),'client','public',UPS_BYPASS_SCENE);
    const original = readFileSync(asset);
    expect(before).not.toHaveProperty('builtInRemoved');
    expect((await remove(UPS_BYPASS_SCENE_ID,'admin')).status).toBe(204);
    expect(readFileSync(asset).equals(original)).toBe(true);
    await app!.close();
    app = undefined;
    await start();
    expect(await (await get('siteMember')).json()).toEqual({...before,builtInRemoved:true});
    expect(await (await get('siteMember','?builtInOnly=1')).json()).toEqual({scenes:[],canUpload:false,builtInRemoved:true});
    expect((await get('siteMember',priorDocument)).status).toBe(404);
    expect((await get('siteMember','/' + kept.id + '/document')).status).toBe(200);
    expect((await remove(scene.id,'admin')).status).toBe(204);
    expect((await remove(UPS_BYPASS_SCENE_ID,'admin')).status).toBe(204);
  });

  it('only releases an exact opt-in playback key to the authorized scope and version', async () => {
    const original = '<html><body>AAA</body></html>';
    const {scene} = await (await upload('admin',{title:'私有重开',body:original})).json();
    const {scene:other} = await (await upload('admin',{title:'其他场景',body:original})).json();
    const path = '/' + scene.id + '/document';
    const request = {'X-Immersive-Private-Cache':'aes-gcm-v1'};
    const keyHeader = 'x-immersive-cache-key';
    const first = await get('custom',path,undefined,'br',request);
    expect(first.status).toBe(200);
    expect(first.headers.get('cache-control')).toBe('private, no-store');
    expect(first.headers.get('vary')?.toLowerCase()).toContain('x-immersive-private-cache');
    expect(await first.text()).toBe(IMMERSIVE_SCENE_DOCUMENT_PREFIX + original);
    const etag = first.headers.get('etag')!;
    const key = first.headers.get(keyHeader)!;
    expect(key).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(Buffer.from(key,'base64url')).toHaveLength(32);
    const again = await get('custom',path,etag,'br',request);
    expect(again.status).toBe(304);
    expect(again.headers.get('cache-control')).toBe('private, no-store');
    expect(again.headers.get(keyHeader)).toBe(key);
    expect(again.headers.get('x-immersive-scene-label')).toBe(first.headers.get('x-immersive-scene-label'));
    expect(await again.text()).toBe('');
    const scope = await get('siteMember',path,etag,'br',request);
    expect(scope.status).toBe(304);
    expect(scope.headers.get(keyHeader)).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(scope.headers.get(keyHeader)).not.toBe(key);
    const alternate = await get('custom','/' + other.id + '/document',undefined,'br',request);
    expect(alternate.headers.get(keyHeader)).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(alternate.headers.get(keyHeader)).not.toBe(key);
    await alternate.text();
    const ordinary = await get('custom',path,etag,'br');
    expect(ordinary.status).toBe(304);
    expect(ordinary.headers.get(keyHeader)).toBeNull();
    expect(ordinary.headers.get('cache-control')).toBe('private, no-cache, must-revalidate');
    const crossSite = await get('custom',path,etag,'br',{...request,Origin:'https://unrelated.example.invalid','Sec-Fetch-Site':'cross-site'});
    expect(crossSite.headers.get(keyHeader)).toBeNull();
    for (const actor of [undefined,'revoked','firstLogin']) {
      const denied = await get(actor,path,etag,'br',request);
      expect(denied.status).toBe(403);
      expect(denied.headers.get(keyHeader)).toBeNull();
      expect(denied.headers.get('x-immersive-scene-label')).toBeNull();
      expect(denied.headers.get('etag')).toBeNull();
    }
    const documentPath = join(storeDir,scene.id,'document.htm');
    writeFileSync(documentPath, original.replace('AAA','BBB'));
    utimesSync(documentPath, 1, 1);
    const edited = await get('custom',path,etag,'br',request);
    expect(edited.status).toBe(200);
    expect(edited.headers.get('etag')).not.toBe(etag);
    expect(edited.headers.get(keyHeader)).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(edited.headers.get(keyHeader)).not.toBe(key);
    expect(await edited.text()).toBe(IMMERSIVE_SCENE_DOCUMENT_PREFIX + original.replace('AAA','BBB'));
    const broken = new Readable({ read() { this.destroy(new Error('synthetic stream failure')); } });
    const probe = jest.spyOn(app!.get(ImmersiveSandboxService), 'document')
      .mockResolvedValueOnce({ etag, scene, stream: broken, encodedBytes: 50 });
    try {
      const failed = await get('custom',path,undefined,'br',request);
      expect(failed.status).toBe(503);
      expect(failed.headers.get('cache-control')).toBe('private, no-store');
      for (const header of [keyHeader,'etag','content-encoding','content-disposition','x-immersive-scene-label']) {
        expect(failed.headers.get(header)).toBeNull();
      }
      expect(await failed.json()).toMatchObject({ statusCode: 503, message: '仿真文件暂时无法读取，请重试' });
    } finally { probe.mockRestore(); }
    expect((await remove(scene.id,'admin')).status).toBe(204);
    const deleted = await get('custom',path,etag,'br',request);
    expect(deleted.status).toBe(404);
    expect(deleted.headers.get(keyHeader)).toBeNull();
    expect(deleted.headers.get('etag')).toBeNull();
  });

  it('serves a managed training HTML and only its same-release models to authorized sandbox readers', async () => {
    const base=join(directory,'immersive-e-training');
    const version='b'.repeat(64);
    const path='/'+E_TRAINING_SCENE_ID+'/document';
    const room=path+'?key=E-127&version='+version;
    expect((await get('admin',path)).status).toBe(404);
    mkdirSync(join(base,version),{recursive:true});
    writeFileSync(join(base,'current'),version);
    writeFileSync(join(base,version,'index.htm.gz'),gzipSync(html));
    writeFileSync(join(base,version,'E-127.gz'),gzipSync('model'));
    process.env.ETRAINING_ORIGIN='https://training.example.invalid';
    expect((await (await get('siteMember')).json()).trainingAvailable).toBe(true);
    for (const actor of [undefined,'revoked','customDenied','firstLogin']) {
      expect((await get(actor,path)).status).toBe(403);
      expect((await get(actor,room)).status).toBe(403);
    }
    const page=await get('siteMember',path);
    expect(page.status).toBe(200);
    expect(page.headers.get('x-training-access')).toBe(origin+'/e-training/access');
    expect(page.headers.get('x-training-version')).toBe(version);
    expect(page.headers.get('content-disposition')).toMatch(/^attachment/);
    expect(await page.text()).toBe(html);
    const data=await get('siteMember',room);
    expect(data.status).toBe(200);
    expect(data.headers.get('x-training-access')).toBeNull();
    expect(Buffer.from(await data.arrayBuffer())).toEqual(gzipSync('model'));
    for(const key of ['ETraining.exe','../current','unknown','E-999','index.htm','E-127/..','']) {
      expect((await get('admin',path+'?key='+encodeURIComponent(key)+'&version='+version)).status).toBe(404);
    }
    expect((await get('admin',room.replace(version,'c'.repeat(64)))).status).toBe(404);
    expect((await get('admin',path+'?key=E-127')).status).toBe(404);
    expect((await remove(E_TRAINING_SCENE_ID,'admin')).status).toBe(404);
    process.env.CLIENT_BASE_PATH='/app/supply-chain/';
    expect((await get('siteMember',path)).headers.get('x-training-access')).toBe(origin+'/app/supply-chain/e-training/access');
    delete process.env.CLIENT_BASE_PATH;
    for (const invalid of ['https://example.invalid/access','javascript:alert(1)','http://example.invalid']) {
      process.env.PUBLIC_BASE_URL=invalid;
      expect((await get('siteMember',path)).headers.get('x-training-access')).toBeNull();
    }
    process.env.PUBLIC_BASE_URL=origin;
  });
});
