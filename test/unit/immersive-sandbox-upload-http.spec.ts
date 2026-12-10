import type { INestApplication } from '@nestjs/common';
import { APP_GUARD, Reflector } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AccessPrincipal } from '../../shared/access-control.interface';
import { IMMERSIVE_SANDBOX_API, IMMERSIVE_SANDBOX_PAGE, IMMERSIVE_SCENE_DOCUMENT_PREFIX, IMMERSIVE_SCENE_MAX_BYTES, UPS_BYPASS_SCENE, UPS_BYPASS_SCENE_ID } from '../../shared/immersive-sandbox';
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
  canViewButNotUpload:{role:'editor',purchaseBuilding:null,accountId:'fixture-editor'},
  revoked:{...siteMember,accountId:'fixture-revoked'},
  customDenied:{...custom,effectiveAuthorization:{...custom.effectiveAuthorization!,overrides:{allowPages:[],denyPages:[page],rules:[]}}},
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
    for (const key of ['CLIENT_BASE_PATH','PUBLIC_BASE_URL']) {
      if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key];
    }
    if (directory) rmSync(directory,{recursive:true,force:true});
  });

  const get = (actor?:string, suffix = '') => fetch(origin+IMMERSIVE_SANDBOX_API+suffix, {
    headers:actor ? {Cookie:'sandbox_fixture='+actor} : {},
  });
  function upload(actor?:string, opts: {filename?:string;body?:string | Uint8Array;origin?:string;site?:string;title?:string} = {}) {
    const form = new FormData();
    form.set('title',opts.title ?? '隔离 UPS 仿真');
    form.set('category','电气');
    form.set('description','隔离数据，不连接任何设备');
    form.set('file',new Blob([opts.body ?? html],{type:'text/html'}),opts.filename ?? '模拟.htm');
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

  it('only lets signed accounts with the actual page grant see the catalog, and grants upload to native admins only', async()=>{
    for (const actor of [undefined,'revoked','customDenied','firstLogin']) expect((await get(actor)).status).toBe(403);
    for (const actor of ['admin','siteMember','custom','canViewButNotUpload']) {
      const response = await get(actor);
      expect(response.status).toBe(200);
      expect(response.headers.get('cache-control')).toContain('no-store');
      expect(await response.json()).toEqual({scenes:[],canUpload:actor === 'admin'});
    }
    for (const actor of [undefined,'siteMember','custom','canViewButNotUpload','impersonated']) expect((await upload(actor)).status).toBe(403);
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
    expect(scene).toEqual({id:expect.any(String),title:'隔离 UPS 仿真',category:'电气',description:'隔离数据，不连接任何设备'});
    expect(scene.id).not.toContain('模拟');
    expect(await (await get('siteMember')).json()).toEqual({scenes:[scene],canUpload:false});
    const suffix = '/' + scene.id + '/document';
    expect((await get()).status).toBe(403);
    expect((await get(undefined,suffix)).status).toBe(403);
    expect((await get('revoked',suffix)).status).toBe(403);
    const doc = await get('custom',suffix);
    expect(doc.status).toBe(200);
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
    expect((await get('siteMember',priorDocument)).status).toBe(404);
    expect((await get('siteMember','/' + kept.id + '/document')).status).toBe(200);
    expect((await remove(scene.id,'admin')).status).toBe(204);
    expect((await remove(UPS_BYPASS_SCENE_ID,'admin')).status).toBe(204);
  });
});
