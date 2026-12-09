import {
  cachedHistory,
  historyCacheKey,
  invalidateCachedHistory,
} from '../../client/src/pages/EquipmentLedgerManagement/history-cache';
import type { LedgerCache } from '../../client/src/pages/EquipmentLedgerManagement/use-ledger-query';

describe('device history cache isolation', () => {
  const value = {
    assetId: 'a',
    status: 'ready',
    refreshing: false,
    items: [],
    stale: false,
    updatedAt: null,
    error: '',
  };
  it('reuses a ready result only for the same device, ledger snapshot and principal cache', () => {
    const cache: LedgerCache = new Map([
      [historyCacheKey('a', 'v1'), { value, at: 1000 }],
    ]);
    expect(cachedHistory(cache, historyCacheKey('a', 'v1'), 'a', 1001)).toEqual(
      value,
    );
    expect(
      cachedHistory(cache, historyCacheKey('a', 'v2'), 'a', 1001),
    ).toBeNull();
    expect(
      cachedHistory(cache, historyCacheKey('a', 'v1'), 'b', 1001),
    ).toBeNull();
    expect(
      cachedHistory(new Map(), historyCacheKey('a', 'v1'), 'a', 1001),
    ).toBeNull();
  });
  it('does not reuse expired, in-flight or failed history as a ready result', () => {
    const key = historyCacheKey('a', 'v1');
    const cache: LedgerCache = new Map([[key, { value, at: 1000 }]]);
    expect(cachedHistory(cache, key, 'a', 301000)).toBeNull();
    for (const changes of [
      { refreshing: true },
      { status: 'error' },
      { status: 'loading' },
    ]) {
      cache.set(key, { value: { ...value, ...changes }, at: 1000 });
      expect(cachedHistory(cache, key, 'a', 1001)).toBeNull();
    }
  });
  it('invalidates only the edited device history across all ledger snapshots', () => {
    const other = historyCacheKey('b', 'v1');
    const key = historyCacheKey('a', 'v1');
    const older = historyCacheKey('a', 'older');
    const cache: LedgerCache = new Map([
      [key, { value, at: 1000 }],
      [older, { value, at: 1000 }],
      [other, { value: { ...value, assetId: 'b' }, at: 1000 }],
      ['other-cache', { value, at: 1000 }],
    ]);
    invalidateCachedHistory(cache, 'a');
    expect([...cache.keys()]).toEqual([other, 'other-cache']);
  });
  it('invalidates each bound device history and retains other cache entries', () => {
    const keys = ['a', 'b', 'c'].map(assetId => historyCacheKey(assetId, 'v1'));
    const cache: LedgerCache = new Map(keys.map((key, i) => [key, { value: { ...value, assetId: 'abc'[i] }, at: 1000 }]));
    cache.set('other-cache', { value, at: 1000 });
    invalidateCachedHistory(cache, ['a', 'b']);
    expect([...cache.keys()]).toEqual([keys[2], 'other-cache']);
    invalidateCachedHistory(cache);
    expect([...cache.keys()]).toEqual(['other-cache']);
  });
});
