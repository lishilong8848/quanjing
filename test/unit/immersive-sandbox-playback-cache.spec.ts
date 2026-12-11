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
