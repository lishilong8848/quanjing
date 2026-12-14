import type { ImmersiveSandboxDocument } from '../../client/src/api/immersive-sandbox';
import { createSandboxPlaybackCache } from '../../client/src/pages/ImmersiveSandbox/playback-cache';

function fixture(mb = 1, modelMb = 0): ImmersiveSandboxDocument {
  // Bounding the decoded cache does not need allocating multiple 100 MB blobs.
  return { blob: { size: mb * 1024 * 1024 } as Blob, etag: 'W/"fixture"',
    ...(modelMb ? { model: { size: modelMb * 1024 * 1024 } as Blob } : {}) };
}

it('keeps other scenes when moving A → B → A and evicts the oldest confirmed playback', () => {
  const cache = createSandboxPlaybackCache();
  const a = fixture();
  cache.remember('A', a);
  for (const id of ['B', 'C', 'D']) cache.remember(id, fixture());
  expect(cache.peek('A')).toBe(a);
  cache.remember('A', a); // Successful server revalidation makes A newest.
  cache.remember('E', fixture());
  expect(cache.peek('A')).toBe(a);
  expect(cache.peek('B')).toBeUndefined();
  expect(cache.peek('C')).toBeDefined();
});

it('can keep eight small scenes on larger devices without raising the shared byte budget', async () => {
  const cache = createSandboxPlaybackCache(4);
  for (let i = 0; i < 8; i++) await cache.prepare(String(i), 1024 * 1024, false, async () => fixture());
  expect(cache.peek('0')).toBeDefined();
  expect(cache.peek('7')).toBeDefined();
  expect(cache.prepare('9', 1024, false, async () => fixture())).toBeUndefined();
  cache.remember('large', fixture(127));
  expect(cache.peek('0')).toBeUndefined();
  expect(cache.peek('7')).toBeDefined();
  expect(cache.prepare('10', 1, false, async () => fixture())).toBeUndefined();
});

it('accounts for separate model bytes and leaves a different login with no reusable buffers', () => {
  const cache = createSandboxPlaybackCache();
  cache.remember('A', fixture(45, 28));
  const b = fixture(53, 12);
  cache.remember('B', b);
  expect(cache.peek('A')).toBeUndefined();
  expect(cache.peek('B')).toBe(b);
  cache.remember('oversize', fixture(130));
  expect(cache.peek('oversize')).toBeUndefined();
  expect(createSandboxPlaybackCache().peek('B')).toBeUndefined();
  cache.remove('B');
  expect(cache.peek('B')).toBeUndefined();
  cache.remember('C', fixture());
  cache.clear();
  expect(cache.peek('C')).toBeUndefined();
});

it('bounds speculative transfers, prioritizes intent and keeps visited entries', async () => {
  const cache = createSandboxPlaybackCache();
  const mb = 1024 * 1024;
  const first = fixture(32);
  cache.remember('opened', first);
  const controllers: AbortSignal[] = [];
  const load = jest.fn(async (signal: AbortSignal) => {
    controllers.push(signal);
    return fixture(32);
  });
  const a = cache.prepare('a', 32 * mb, false, load);
  const b = cache.prepare('b', 32 * mb, false, load);
  expect(cache.prepare('b', 32 * mb, true, load)).toBeUndefined();
  expect(cache.prepare('c', 32 * mb, false, load)).toBeUndefined();
  const c = cache.prepare('c', 32 * mb, true, load);
  expect(controllers[0].aborted).toBe(true);
  await Promise.all([a, b, c]);
  expect(cache.peek('a')).toBeUndefined();
  expect(cache.peek('b')).toBeDefined();
  expect(cache.peek('c')).toBeDefined();
  expect(cache.prepare('huge', 110 * mb, false, load)).toBeUndefined();
  await cache.prepare('preferred', 64 * mb, true, load);
  expect(cache.peek('opened')).toBe(first);
  expect(cache.peek('preferred')).toBeDefined();
});

it('never resurrects deleted, hidden or logged-out preloads, even after an ignored abort', async () => {
  const cache = createSandboxPlaybackCache();
  const load = async () => fixture();
  const a = cache.prepare('removed', 1, false, load);
  const b = cache.prepare('hidden', 1, false, load);
  cache.remove('removed');
  cache.cancelExcept(new Set());
  const c = cache.prepare('logged-out', 1, false, load);
  cache.clear();
  await Promise.all([a,b,c]);
  for (const id of ['removed', 'hidden', 'logged-out']) expect(cache.has(id)).toBe(false);
});
