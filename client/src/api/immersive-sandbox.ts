import {
  E_TRAINING_SCENE_ID,
  IMMERSIVE_SCENE_DOCUMENT_PREFIX,
  IMMERSIVE_SCENE_MAX_BYTES,
  IMMERSIVE_SCENE_MAX_MB,
  IMMERSIVE_SANDBOX_API,
  IMMERSIVE_UPS_PLAYBACK_TYPE,
  UPS_BYPASS_PACKED_SCENE,
  UPS_BYPASS_SCENE,
  UPS_BYPASS_SCENE_ID,
  type ImmersiveSandboxCatalog,
  type ImmersiveSandboxScene,
} from '@shared/immersive-sandbox';
import { dispatchAccessInvalidated } from '../access/access-events';
import { getCurrentCsrfToken } from './csrf-token';
import { canCacheSceneOnDevice, forgetEncryptedScene, readEncryptedScene, storeEncryptedScene, unlockEncryptedScene } from './immersive-sandbox-device-cache';
import { UPS_COMPATIBILITY_SCRIPT, UPS_COMPATIBILITY_STYLE } from './ups-compatibility-panel';

const base = (process.env.CLIENT_BASE_PATH || '').trim().replace(/^\/+|\/+$/g, '');
const collection = (base ? '/' + base : '') + IMMERSIVE_SANDBOX_API;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export function isUploadedSceneId(id: string): boolean {
  return UUID.test(id);
}

function isScene(value: unknown): value is ImmersiveSandboxScene {
  if (!value || typeof value !== 'object') return false;
  const scene = value as Partial<ImmersiveSandboxScene>;
  return typeof scene.id === 'string' && isUploadedSceneId(scene.id) &&
    typeof scene.title === 'string' && typeof scene.category === 'string' && typeof scene.description === 'string';
}

export class ImmersiveSandboxRequestError extends Error {
  constructor(message: string, readonly status: number) { super(message); }
}

async function request<T>(
  url: string,
  signal: AbortSignal,
  timeout: number,
  read: (response: Response) => Promise<T>,
  options: { body?: FormData; method?: 'GET' | 'POST' | 'DELETE'; etag?: string; accept?: string; cache?: RequestCache; priority?: RequestPriority; privateCache?: boolean } = {},
): Promise<T> {
  const { body, method = body ? 'POST' : 'GET', etag, accept, cache = 'no-store', priority, privateCache } = options;
  const controller = new AbortController();
  const cancel = () => controller.abort();
  signal.addEventListener('abort', cancel, { once: true });
  if (signal.aborted) cancel();
  const timeoutId = window.setTimeout(cancel, timeout);
  try {
    const csrfToken = getCurrentCsrfToken();
    const response = await fetch(url, {
      method,
      ...(body ? { body } : {}),
      credentials: 'same-origin',
      cache,
      redirect: 'error',
      signal: controller.signal,
      ...(priority && { priority }),
      headers: csrfToken || etag || accept || privateCache ? {
        ...(csrfToken && { 'X-Suda-Csrf-Token': csrfToken }), ...(etag && { 'If-None-Match': etag }), ...(accept && { Accept: accept }),
        ...(privateCache && { 'X-Immersive-Private-Cache': 'aes-gcm-v1' }),
      } : undefined,
    });
    if (!response.ok && !(etag && response.status === 304)) {
      if (priority !== 'low' && (response.status === 401 || response.status === 403)) dispatchAccessInvalidated(response.status);
      const payload = response.headers.get('content-type')?.includes('application/json')
        ? await response.json().catch(() => null) as { message?: unknown } | null : null;
      const message = response.status === 413 ? `文件不可超过 ${IMMERSIVE_SCENE_MAX_MB} MB。`
        : typeof payload?.message === 'string' && payload.message.length <= 160
          ? payload.message : '请求未完成，请检查权限或稍后重试。';
      throw new ImmersiveSandboxRequestError(message, response.status);
    }
    return await read(response);
  } finally {
    window.clearTimeout(timeoutId);
    signal.removeEventListener('abort', cancel);
  }
}

export function getImmersiveSandboxCatalog(signal: AbortSignal, builtInOnly = false): Promise<ImmersiveSandboxCatalog> {
  return request(collection + (builtInOnly ? '?builtInOnly=1' : ''), signal, 20_000, async response => {
    const data = await response.json() as ImmersiveSandboxCatalog | null;
    if (!data || typeof data.canUpload !== 'boolean' || !Array.isArray(data.scenes) || !data.scenes.every(isScene) ||
        (data.trainingAvailable !== undefined && typeof data.trainingAvailable !== 'boolean') ||
        (data.builtInRemoved !== undefined && typeof data.builtInRemoved !== 'boolean')) {
      throw new Error('场景目录响应无效。');
    }
    return data;
  });
}

type SceneUpload = Pick<ImmersiveSandboxScene, 'title' | 'category' | 'description'> & { file: File };

export async function uploadImmersiveSandboxScene(input: SceneUpload, signal: AbortSignal, onSending?: () => void): Promise<ImmersiveSandboxScene> {
  const form = new FormData();
  let compressed: Blob | undefined;
  if (input.file.size >= 1024 * 1024 && typeof CompressionStream === 'function') {
    try {
      const gzip = new Blob([await new Response(input.file.stream().pipeThrough(new CompressionStream('gzip'), { signal })).blob()], { type: 'application/gzip' });
      if (gzip.size < input.file.size * 0.9) compressed = gzip;
    } catch {
      // Browsers unable to compress use the same original HTML upload before sending any request.
    }
  }
  signal.throwIfAborted();
  if (compressed) form.append('file', compressed, input.file.name + '.gz');
  else form.append('file', input.file);
  form.append('title', input.title);
  if (input.category) form.append('category', input.category);
  if (input.description) form.append('description', input.description);
  onSending?.();
  return request(collection, signal, 300_000, async response => {
    const result = await response.json() as { scene?: unknown } | null;
    if (!isScene(result?.scene)) throw new Error('上传结果未确认。');
    return result.scene;
  }, { body: form });
}

export function removeImmersiveSandboxScene(id: string, signal: AbortSignal): Promise<void> {
  if (id !== UPS_BYPASS_SCENE_ID && !isUploadedSceneId(id)) return Promise.reject(new Error('仿真场景编号无效。'));
  return request(collection + '/' + id, signal, 20_000, async response => {
    if (response.status !== 204) throw new Error('删除结果未确认。');
  }, { method: 'DELETE' });
}

export type ImmersiveSandboxSceneLabel = Pick<ImmersiveSandboxScene, 'title' | 'category'>;
export type ImmersiveSandboxDocument = { blob: Blob; etag: string | null; label?: ImmersiveSandboxSceneLabel; model?: Blob; trainingVersion?: string };
export type ImmersiveSandboxPrefetch = {
  version: Promise<string | null>;
  document: Promise<ImmersiveSandboxDocument | null>;
};

const trainingDocumentUrl = collection + '/' + E_TRAINING_SCENE_ID + '/document';
const trainingRevision = /^[a-f0-9]{64}$/;

function trainingAccess(value: string | null): string {
  if (!value) return '';
  const { origin, protocol, hostname } = window.location;
  if (protocol !== 'https:' && !(protocol === 'http:' && hostname === '127.0.0.1')) return '';
  const expected = origin + (base ? '/' + base : '') + '/e-training/access';
  return value === expected ? expected : '';
}

export function getTrainingDocument(signal: AbortSignal): Promise<ImmersiveSandboxDocument> {
  return request(trainingDocumentUrl, signal, 90_000, async response => {
    const version = response.headers.get('x-training-version') ?? '';
    if (!trainingRevision.test(version) || !response.headers.get('content-type')?.startsWith('text/html') ||
      !response.headers.get('content-disposition')?.startsWith('attachment')) throw new Error('训练入口无效');
    const page = await response.blob();
    if (!page.size || page.size > IMMERSIVE_SCENE_MAX_BYTES) throw new Error('训练网页大小无效');
    const download = trainingAccess(response.headers.get('x-training-access'));
    // Allow the embedded UPS srcdoc here only. Uploaded documents keep their original policy.
    const prefix = IMMERSIVE_SCENE_DOCUMENT_PREFIX.replace("default-src 'none'", "default-src 'none'; frame-src 'self' blob: data:");
    const settings = '<script>window.trainingVersion=' + JSON.stringify(version) +
      ';window.TRAINING_ACCESS_URL=' + JSON.stringify(download).replace(/</g, '\\u003c') + ';</script>';
    return { blob: new Blob([prefix, settings, page], { type: 'text/html;charset=utf-8' }), etag: null, trainingVersion: version };
  });
}

export function getTrainingModel(version: string, key: string, signal: AbortSignal): Promise<ArrayBuffer> {
  if (!trainingRevision.test(version) || !/^(?:(?:E|FAST|LOD)-[0-9]{3}|E-base|UPS同屏|冷机操作)$/.test(key)) {
    return Promise.reject(new Error('训练资源编号无效'));
  }
  return request(trainingDocumentUrl + '?' + new URLSearchParams({ version, key }), signal, 120_000, async response => {
    if (response.headers.get('x-training-version') !== version ||
        response.headers.get('content-type') !== 'application/gzip') throw new Error('训练资源不匹配');
    return response.arrayBuffer();
  });
}

// Only used with the bundled UPS HTML. Leave the original downloadable offline file byte-identical.
const UPS_STAGE_OBSERVER = `<style>
  html body{height:100vh;height:100dvh;min-height:0;min-width:0}
  body>.top,.workbench>.session-status{flex:none}
  body>.workbench{flex:1 0 auto;min-height:0}
  .workbench>.stage{flex:1 0 180px;min-height:180px;height:auto}
  @media(max-height:540px){
    body>.top{padding:4px 8px;gap:4px 8px}
    body>.workbench{gap:4px;padding:4px}
    .top .scene-controls{gap:4px}
    .workbench>.session-status{padding:4px 8px}
    .workbench>.stage{flex-basis:140px;min-height:140px}
  }
  ${UPS_COMPATIBILITY_STYLE}
</style><script>(()=>{
  // Safari without fromBase64 must not allocate a 15M-element JS array to decode the GLB.
  if(typeof Uint8Array.fromBase64!=='function')Object.defineProperty(Uint8Array,'fromBase64',{
    value:asset=>{
      const source=atob(asset);
      const bytes=new Uint8Array(source.length);
      for(let i=0;i<source.length;i++)bytes[i]=source.charCodeAt(i);
      return bytes;
    }
  });
  if(typeof Object.hasOwn!=='function')Object.defineProperty(Object,'hasOwn',{
    value:(object,key)=>Object.prototype.hasOwnProperty.call(object,key),configurable:true,writable:true
  });
  ${UPS_COMPATIBILITY_SCRIPT}
  let finished=false, scheduled=false, compatible=false, initializationError=false, lastState;
  // Pause the trusted model's animation loop while the catalog is on screen.
  // Never inject this handler into arbitrary uploaded HTML.
  let paused=false,shown=false;
  const waiting=[];
  const raf=window.requestAnimationFrame?.bind(window);
  if(raf)window.requestAnimationFrame=callback=>raf(t=>{
    if(compatible)return;
    if(paused)waiting.push(callback);
    else callback(t);
  });
  window.addEventListener('message',event=>{
    if(event.source!==parent||event.data?.type!=='vnet-ups-visible'||!event.data.nonce||
        event.data.nonce!==location.hash.slice(1)||!finished)return;
    if(event.data.visible){
      paused=false;
      shown=true;
      for(const callback of waiting.splice(0))window.requestAnimationFrame(callback);
    }else{
      if(shown){
        const scenario=document.getElementById('scenario-choice');
        const practice=document.querySelector('input[name="exercise-mode"][value="practice"]');
        if(scenario&&practice){
          practice.checked=true;
          scenario.selectedIndex=0;
          scenario.dispatchEvent(new Event('change'));
          window.upsStage?.showOverview();
          window.scrollTo(0,0);
        }
        shown=false;
      }
      paused=true;
    }
  });
  const report=state=>{
    if(finished)return;
    finished=true;
    parent.postMessage({type:'vnet-ups-stage',state,nonce:location.hash.slice(1)},'*');
  };
  let recover;
  const onInitializationError=()=>{
    if(finished)return;
    initializationError=true;
    recover?.();
  };
  window.addEventListener('error',e=>{if(e instanceof ErrorEvent)onInitializationError()});
  window.addEventListener('unhandledrejection',onInitializationError);
  document.addEventListener('DOMContentLoaded',()=>{
    const canvas=document.getElementById('ups-canvas');
    const viewport=canvas?.parentElement;
    if(!viewport){report('error');return}
    const stage=window.upsStage;
    if(stage?.syncPower){
      const sync=stage.syncPower;
      stage.syncPower=function(state,restarted){
        lastState=state;
        sync.call(this,state,restarted);
      };
    }
    const switchMode=document.createElement('button');
    switchMode.type='button';
    switchMode.textContent='切换兼容模式';
    document.querySelector('.scene-controls')?.appendChild(switchMode);
    const timeout=window.setTimeout(()=>{if(!finished)recover()},12_000);
    const observer=new MutationObserver(observe);
    recover=()=>{
      if(compatible)return;
      try {
        compatible=openCompatibilityPanel(viewport,canvas,lastState);
        if(compatible){
          waiting.length=0;
          observer.disconnect();
          switchMode.hidden=true;
          window.clearTimeout(timeout);
          report('ready');
          return;
        }
      } catch(error) { console.error(error); }
      report('error');
    };
    switchMode.addEventListener('click',recover);
    canvas.addEventListener('webglcontextlost',recover);
    function observe(){
      if(viewport.dataset.ready==='error'){recover();return}
      if(viewport.dataset.ready!=='1'||scheduled)return;
      scheduled=true;
      requestAnimationFrame(()=>requestAnimationFrame(()=>{
        window.clearTimeout(timeout);
        report('ready');
      }));
    }
    observer.observe(viewport,{attributes:true,attributeFilter:['data-ready']});
    if(initializationError)recover();
    else observe();
  },{once:true});
})()</script>\n`;

function readUpsDocument(path: string, signal: AbortSignal, speculative: boolean): Promise<ImmersiveSandboxDocument> {
  return request('/' + path, signal, speculative ? 12_000 : 90_000, async response => {
    if (speculative) {
      const size = Number(response.headers.get('content-length'));
      // Never speculate on the uncompressed file or an unbounded response.
      if ((response.headers.get('content-encoding') !== 'br' && response.headers.get('content-encoding') !== 'gzip') ||
          !Number.isSafeInteger(size) || size < 1 || size > 5 * 1024 * 1024) {
        await response.body?.cancel();
        throw new Error('内置仿真网页暂不适合预加载。');
      }
    }
    if (!/^text\/html(?:\s*;|$)/i.test(response.headers.get('content-type')?.trim() || '') ||
        !response.headers.get('content-security-policy')?.startsWith('sandbox allow-scripts;')) {
      throw new Error('内置仿真网页无效。');
    }
    const source = await response.blob();
    if (!source.size || source.size > IMMERSIVE_SCENE_MAX_BYTES) throw new Error('内置仿真网页大小无效。');
    return { blob: new Blob([IMMERSIVE_SCENE_DOCUMENT_PREFIX, UPS_STAGE_OBSERVER, source], { type: 'text/html; charset=utf-8' }), etag: null };
  }, { cache: 'default', priority: speculative ? 'low' : 'high' });
}

export async function getImmersiveSandboxUpsDocument(signal: AbortSignal, speculative = false): Promise<ImmersiveSandboxDocument> {
  if (process.env.NODE_ENV === 'production') {
    try {
      return await readUpsDocument(UPS_BYPASS_PACKED_SCENE, signal, speculative);
    } catch (failure) {
      if (!(failure instanceof ImmersiveSandboxRequestError) || failure.status !== 404) throw failure;
      signal.throwIfAborted();
    }
  }
  return readUpsDocument(UPS_BYPASS_SCENE, signal, speculative);
}

function sceneLabel(response: Response): ImmersiveSandboxSceneLabel | undefined {
  const raw = response.headers.get('x-immersive-scene-label');
  if (!raw || raw.length > 2800) return;
  try {
    const value = JSON.parse(decodeURIComponent(raw)) as Partial<ImmersiveSandboxSceneLabel> | null;
    if (typeof value?.title === 'string' && value.title.length > 0 && value.title.length <= 100 &&
        typeof value.category === 'string' && value.category.length <= 40) {
      return { title: value.title, category: value.category };
    }
  } catch { /* Older servers and malformed optional labels must not block playback. */ }
}

async function readPrivateUpsPlayback(packed: Blob) {
  if (packed.size < 24 || packed.size > IMMERSIVE_SCENE_MAX_BYTES) throw new Error('内置模型数据大小无效。');
  const header = packed.slice(0, 12);
  const length = new DataView(await header.arrayBuffer()).getUint32(8, true);
  if (await header.slice(0, 8).text() !== 'NTSIM001' || length <= IMMERSIVE_SCENE_DOCUMENT_PREFIX.length ||
      length > 2 * 1024 * 1024 || 12 + length + 12 > packed.size) throw new Error('内置模型数据格式无效。');
  const html = packed.slice(12, 12 + length);
  const model = packed.slice(12 + length);
  const modelHeader = new DataView(await model.slice(0, 12).arrayBuffer());
  if (modelHeader.getUint32(0, true) !== 0x46546c67 || modelHeader.getUint32(4, true) !== 2 ||
      modelHeader.getUint32(8, true) !== model.size) throw new Error('内置模型数据不完整。');
  return {
    blob: new Blob([IMMERSIVE_SCENE_DOCUMENT_PREFIX, UPS_STAGE_OBSERVER, html.slice(IMMERSIVE_SCENE_DOCUMENT_PREFIX.length)], { type: 'text/html; charset=utf-8' }),
    prefix: await html.slice(0, IMMERSIVE_SCENE_DOCUMENT_PREFIX.length).text(),
    model,
  };
}

async function readUploadDocument(blob: Blob, response: Response, type: string): Promise<ImmersiveSandboxDocument> {
  const isPacked = type.toLowerCase() === IMMERSIVE_UPS_PLAYBACK_TYPE;
  if (!isPacked && !/^text\/html(?:\s*;|$)/i.test(type)) throw new Error('响应不是有效的仿真网页。');
  if (!blob.size || blob.size > IMMERSIVE_SCENE_MAX_BYTES + IMMERSIVE_SCENE_DOCUMENT_PREFIX.length) {
    throw new Error('仿真网页大小无效。');
  }
  const playback = isPacked ? await readPrivateUpsPlayback(blob) : null;
  const prefix = playback?.prefix ?? await blob.slice(0, IMMERSIVE_SCENE_DOCUMENT_PREFIX.length).text();
  if (prefix !== IMMERSIVE_SCENE_DOCUMENT_PREFIX) throw new Error('仿真网页缺少安全隔离设置。');
  const label = sceneLabel(response);
  return { blob: playback?.blob ?? blob, etag: response.headers.get('etag'), ...(label && { label }),
    ...(playback && { model: playback.model }) };
}

export async function getImmersiveSandboxDocument(
  id: string, signal: AbortSignal, cached?: ImmersiveSandboxDocument, storageScope?: string,
  options: { prefetch?: (etag: string) => void; opening?: ImmersiveSandboxPrefetch } = {},
): Promise<ImmersiveSandboxDocument> {
  if (!isUploadedSceneId(id)) throw new Error('仿真场景编号无效。');
  const canPlayPacked = typeof globalThis.MessageChannel === 'function' && typeof globalThis.crypto?.randomUUID === 'function';
  const scope = canCacheSceneOnDevice(storageScope) ? storageScope : undefined;
  // Revalidate as soon as the speculative response headers arrive, in
  // parallel with receiving or decrypting the remaining model bytes.
  const warming = options.opening && !cached ? await options.opening.version : null;
  const device = !cached?.etag && !warming && scope ? await readEncryptedScene(scope, id) : undefined;
  signal.throwIfAborted();
  const load = (etag?: string) => request(collection + '/' + id + '/document', signal, 180_000, async response => {
    if (response.status === 304) {
      const verified = response.headers.get('etag');
      if (verified && verified !== etag) return undefined;
      if (etag === warming && options.opening) {
        const pending = await options.opening.document;
        signal.throwIfAborted();
        return pending?.etag === etag ? pending : undefined;
      }
      if (cached?.etag) return cached;
      if (scope && device && etag === device.etag) {
        options.prefetch?.(etag);
        // A stored file never reaches the iframe until this request verifies both permission and version.
        try {
          const blob = await unlockEncryptedScene(scope, id, device, response);
          if (blob) return await readUploadDocument(blob, response, device.type);
        } catch { /* Corrupt storage, wrong key, or a server restart will take the authorized network path. */ }
        await forgetEncryptedScene(scope, id);
      }
      return undefined;
    }
    const type = response.headers.get('content-type')?.trim() || '';
    if ((type.toLowerCase() !== IMMERSIVE_UPS_PLAYBACK_TYPE && !/^text\/html(?:\s*;|$)/i.test(type)) ||
        !/^attachment(?:\s*;|$)/i.test(response.headers.get('content-disposition')?.trim() || '')) {
      throw new Error('响应不是有效的仿真网页。');
    }
    const version = response.headers.get('etag');
    if (options.prefetch) {
      if (!version) {
        await response.body?.cancel();
        throw new Error('场景缺少版本，需在打开时加载。');
      }
      options.prefetch(version);
    }
    const blob = await response.blob();
    const document = await readUploadDocument(blob, response, type);
    if (scope && document.etag && !signal.aborted) storeEncryptedScene(scope, id, blob, response, document.etag, type);
    return document;
  }, {
    etag,
    cache: etag ? 'no-store' : 'no-cache',
    accept: canPlayPacked ? 'text/html, ' + IMMERSIVE_UPS_PLAYBACK_TYPE : 'text/html',
    priority: options.prefetch ? 'low' : 'high',
    privateCache: !!scope && !cached?.etag,
  });
  try {
    const document = await load(cached?.etag ?? warming ?? device?.etag) ?? await load();
    if (!document) throw new Error('仿真网页版本未确认。');
    return document;
  } catch (error) {
    if (scope && error instanceof ImmersiveSandboxRequestError && [401, 403, 404].includes(error.status)) {
      void forgetEncryptedScene(scope, id);
    }
    throw error;
  }
}
