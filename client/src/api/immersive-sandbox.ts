import {
  IMMERSIVE_SCENE_DOCUMENT_PREFIX,
  IMMERSIVE_SCENE_MAX_BYTES,
  IMMERSIVE_SCENE_MAX_MB,
  IMMERSIVE_SANDBOX_API,
  UPS_BYPASS_SCENE_ID,
  type ImmersiveSandboxCatalog,
  type ImmersiveSandboxScene,
} from '@shared/immersive-sandbox';
import { dispatchAccessInvalidated } from '../access/access-events';
import { getCurrentCsrfToken } from './csrf-token';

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
  body?: FormData,
  method: 'GET' | 'POST' | 'DELETE' = body ? 'POST' : 'GET',
): Promise<T> {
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
      cache: 'no-store',
      redirect: 'error',
      signal: controller.signal,
      headers: csrfToken ? { 'X-Suda-Csrf-Token': csrfToken } : undefined,
    });
    if (!response.ok) {
      if (response.status === 401 || response.status === 403) dispatchAccessInvalidated();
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

export function getImmersiveSandboxCatalog(signal: AbortSignal): Promise<ImmersiveSandboxCatalog> {
  return request(collection, signal, 20_000, async response => {
    const data = await response.json() as ImmersiveSandboxCatalog | null;
    if (!data || typeof data.canUpload !== 'boolean' || !Array.isArray(data.scenes) || !data.scenes.every(isScene) ||
        (data.builtInRemoved !== undefined && typeof data.builtInRemoved !== 'boolean')) {
      throw new Error('场景目录响应无效。');
    }
    return data;
  });
}

type SceneUpload = Pick<ImmersiveSandboxScene, 'title' | 'category' | 'description'> & { file: File };

export function uploadImmersiveSandboxScene(input: SceneUpload, signal: AbortSignal): Promise<ImmersiveSandboxScene> {
  const form = new FormData();
  form.append('file', input.file);
  form.append('title', input.title);
  if (input.category) form.append('category', input.category);
  if (input.description) form.append('description', input.description);
  return request(collection, signal, 300_000, async response => {
    const result = await response.json() as { scene?: unknown } | null;
    if (!isScene(result?.scene)) throw new Error('上传结果未确认。');
    return result.scene;
  }, form);
}

export function removeImmersiveSandboxScene(id: string, signal: AbortSignal): Promise<void> {
  if (id !== UPS_BYPASS_SCENE_ID && !isUploadedSceneId(id)) return Promise.reject(new Error('仿真场景编号无效。'));
  return request(collection + '/' + id, signal, 20_000, async response => {
    if (response.status !== 204) throw new Error('删除结果未确认。');
  }, undefined, 'DELETE');
}

export function getImmersiveSandboxDocument(id: string, signal: AbortSignal): Promise<string> {
  if (!isUploadedSceneId(id)) return Promise.reject(new Error('仿真场景编号无效。'));
  return request(collection + '/' + id + '/document', signal, 180_000, async response => {
    if (!/^text\/html(?:\s*;|$)/i.test(response.headers.get('content-type')?.trim() || '') ||
        !/^attachment(?:\s*;|$)/i.test(response.headers.get('content-disposition')?.trim() || '')) {
      throw new Error('响应不是有效的仿真网页。');
    }
    const blob = await response.blob();
    // The isolated document carries a CSP prefix in addition to the uploaded file.
    if (!blob.size || blob.size > IMMERSIVE_SCENE_MAX_BYTES + IMMERSIVE_SCENE_DOCUMENT_PREFIX.length) {
      throw new Error('仿真网页大小无效。');
    }
    const html = await blob.text();
    if (!html.startsWith(IMMERSIVE_SCENE_DOCUMENT_PREFIX)) throw new Error('仿真网页缺少安全隔离设置。');
    return html;
  });
}
