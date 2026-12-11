const CACHE_NAME = 'vnet-sandbox-encrypted-v1';
const AUTH_PROOF = 'X-Immersive-Cache-Key';
const MAX_ITEM = 64 * 1024 * 1024;
const MAX_TOTAL = 128 * 1024 * 1024;
const MAX_ENTRIES = 4;
const MAX_AGE = 7 * 24 * 60 * 60 * 1000;

type Stored = { etag: string; type: string; iv: string; response: Response };
const cacheUrl = (scope: string, id: string) =>
  new URL('/__local/immersive-sandbox/' + encodeURIComponent(scope) + '/' + id, window.location.origin).href;
const aad = (scope: string, id: string, etag: string, type: string) =>
  new TextEncoder().encode(JSON.stringify([scope, id, etag, type]));
let writes = Promise.resolve();

export function canCacheSceneOnDevice(scope?: string): scope is string {
  return Boolean(scope && globalThis.crypto?.subtle && typeof globalThis.caches?.open === 'function');
}

export async function readEncryptedScene(scope: string, id: string): Promise<Stored | undefined> {
  try {
    const response = await (await caches.open(CACHE_NAME)).match(cacheUrl(scope, id));
    const etag = response?.headers.get('x-scene-etag');
    const type = response?.headers.get('x-scene-type');
    const iv = response?.headers.get('x-scene-iv');
    const time = Number(response?.headers.get('x-scene-saved-at'));
    const size = Number(response?.headers.get('x-scene-size'));
    if (!response || !etag || !type || !iv || !time || Date.now() - time > MAX_AGE ||
        !Number.isSafeInteger(size) || size <= 16 || size > MAX_ITEM + 16) return;
    return { etag, type, iv, response };
  } catch { /* Restricted browsers and unavailable private storage use the normal download. */ }
}

const decode = (value: string) => Uint8Array.from(atob(value.replace(/-/g, '+').replace(/_/g, '/')), char => char.charCodeAt(0));
async function authorizationKey(response: Response) {
  const proof = response.headers.get(AUTH_PROOF);
  if (!proof || !/^[A-Za-z0-9_-]{43}$/u.test(proof)) return;
  return crypto.subtle.importKey('raw', decode(proof), 'AES-GCM', false, ['encrypt', 'decrypt']);
}

export async function unlockEncryptedScene(scope: string, id: string, stored: Stored, authorization: Response) {
  const key = await authorizationKey(authorization);
  if (!key || authorization.status !== 304 || authorization.headers.get('etag') !== stored.etag) return;
  const iv = decode(stored.iv);
  if (iv.length !== 12) return;
  const bytes = await stored.response.arrayBuffer();
  if (bytes.byteLength > MAX_ITEM + 16) return;
  const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv, additionalData: aad(scope, id, stored.etag, stored.type) }, key, bytes);
  return new Blob([plain], { type: stored.type });
}

export function storeEncryptedScene(scope: string, id: string, blob: Blob, response: Response, etag: string, type: string) {
  if (blob.size > MAX_ITEM || response.status !== 200 || !response.headers.has(AUTH_PROOF)) return;
  writes = writes.then(async () => {
    const key = await authorizationKey(response);
    if (!key) return;
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const bytes = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: aad(scope, id, etag, type) }, key, await blob.arrayBuffer());
    const cache = await caches.open(CACHE_NAME);
    const url = cacheUrl(scope, id);
    const current = await Promise.all((await cache.keys()).filter(request => request.url !== url).map(async request => {
      const old = await cache.match(request);
      return { request, time: Number(old?.headers.get('x-scene-saved-at')), size: Number(old?.headers.get('x-scene-size')) };
    }));
    let remaining = MAX_TOTAL - bytes.byteLength;
    let slots = MAX_ENTRIES - 1;
    for (const entry of current.reverse().sort((a, b) => b.time - a.time)) {
      if (slots > 0 && entry.time > Date.now() - MAX_AGE && Number.isSafeInteger(entry.size) && entry.size > 16 && entry.size <= remaining) {
        remaining -= entry.size;
        slots--;
      } else await cache.delete(entry.request);
    }
    await cache.put(url, new Response(bytes, { headers: {
      'content-type': 'application/octet-stream',
      'x-scene-iv': btoa(String.fromCharCode(...iv)),
      'x-scene-etag': etag, 'x-scene-type': type, 'x-scene-saved-at': String(Date.now()), 'x-scene-size': String(bytes.byteLength),
    } }));
  }).catch(() => undefined);
  return writes;
}

export async function forgetEncryptedScene(scope: string, id: string) {
  try { await (await caches.open(CACHE_NAME)).delete(cacheUrl(scope, id)); } catch { /* Caches may be inaccessible or already evicted. */ }
}
