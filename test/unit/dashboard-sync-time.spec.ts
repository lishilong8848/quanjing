import { formatSuccessfulSyncTime } from '../../client/src/lib/sync-time';
import { getBitableSyncTime } from '../../server/common/feishu/bitable-direct-read';

describe('dashboard successful synchronization time', () => {
  it('uses the oldest confirmed source read for a composite view', () => {
    const earlier = Date.parse('2026-12-21T02:17:33Z');
    const later = Date.parse('2026-12-21T02:34:25Z');
    expect(getBitableSyncTime([later, earlier])).toBe('2026-12-21T02:17:33.000Z');
    expect(getBitableSyncTime([later, undefined])).toBeNull();
    expect(getBitableSyncTime([])).toBeNull();
  });

  it('displays confirmed times in Beijing time and never invents a timestamp', () => {
    expect(formatSuccessfulSyncTime('2026-12-20T18:17:33Z')).toContain('2026/12/21');
    expect(formatSuccessfulSyncTime('2026-12-20T18:17:33Z')).toContain('02:17');
    expect(formatSuccessfulSyncTime(null)).toBe('暂无记录');
    expect(formatSuccessfulSyncTime('invalid')).toBe('暂无记录');
  });
});
