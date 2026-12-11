import { randomBytes } from 'node:crypto';
import { canCacheSceneOnDevice, forgetEncryptedScene, readEncryptedScene, storeEncryptedScene, unlockEncryptedScene } from '../../client/src/api/immersive-sandbox-device-cache';

const etag = 'W/"source-1"';
const type = 'text/html; charset=utf-8';
const proof = () => randomBytes(32).toString('base64url');
const response = (status: number, key = proof(), version = etag) =>
  new Response(null, { status, headers: { etag: version, 'X-Immersive-Cache-Key': key } });

function testStorage() {
  const entries = new Map<string, Response>();
  const name = (request: string | Request) => typeof request === 'string' ? request : request.url;
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'caches');
  const oldWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { location: { origin: 'https://sandbox.fixture' } } });
  Object.defineProperty(globalThis, 'caches', { configurable: true, value: {
    open: async () => ({
      keys: async () => Array.from(entries.keys(), key => new Request(key)),
      match: async (request: string | Request) => entries.get(name(request))?.clone(),
      put: async (request: string | Request, data: Response) => entries.set(name(request), data.clone()),
      delete: async (request: string | Request) => entries.delete(name(request)),
    }),
  } });
  return {
    entries,
    close() {
      if (descriptor) Object.defineProperty(globalThis, 'caches', descriptor); else Reflect.deleteProperty(globalThis, 'caches');
      if (oldWindow) Object.defineProperty(globalThis, 'window', oldWindow); else Reflect.deleteProperty(globalThis, 'window');
    },
  };
}

it('stores ciphertext without the authorization key and only unlocks it with a matching authorized 304', async () => {
  const disk = testStorage();
  try {
    expect(canCacheSceneOnDevice('principal-a')).toBe(true);
    const secret = proof();
    const original = '<html><body>私有仿真模型</body></html>';
    await storeEncryptedScene('principal-a', 'scene', new Blob([original], { type }), response(200, secret), etag, type);
    const state = await readEncryptedScene('principal-a', 'scene');
    expect(state?.etag).toBe(etag);
    expect(state?.response.headers.has('X-Immersive-Cache-Key')).toBe(false);
    expect(await state?.response.clone().text()).not.toContain(original);
    await expect(readEncryptedScene('principal-b', 'scene')).resolves.toBeUndefined();
    await expect(unlockEncryptedScene('principal-a', 'scene', state!, response(403, secret))).resolves.toBeUndefined();
    await expect(unlockEncryptedScene('principal-a', 'scene', state!, response(304, secret, 'W/"other"'))).resolves.toBeUndefined();
    await expect(unlockEncryptedScene('principal-a', 'scene', state!, response(304))).rejects.toBeDefined();
    const again = await readEncryptedScene('principal-a', 'scene');
    const verified = await unlockEncryptedScene('principal-a', 'scene', again!, response(304, secret));
    expect(await verified?.text()).toBe(original);
    await forgetEncryptedScene('principal-a', 'scene');
    expect(disk.entries.size).toBe(0);
  } finally { disk.close(); }
});

it('does not persist headers without proof and bounds the disk cache across scopes', async () => {
  const disk = testStorage();
  try {
    const blob = new Blob(['document body'], { type });
    await storeEncryptedScene('principal-a', 'denied', blob, new Response(null), etag, type);
    await storeEncryptedScene('principal-a', 'denied', blob, response(403), etag, type);
    expect(disk.entries.size).toBe(0);
    for (let i = 0; i < 6; i++) await storeEncryptedScene('principal-' + i, 'scene', blob, response(200), etag, type);
    expect(disk.entries.size).toBe(4);
    await expect(readEncryptedScene('principal-0', 'scene')).resolves.toBeUndefined();
    await expect(readEncryptedScene('principal-5', 'scene')).resolves.toBeDefined();
  } finally { disk.close(); }
});
