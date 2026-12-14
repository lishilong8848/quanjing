import { createEntryReads } from '../../client/src/navigation/entry-reads';
import {
  confirmationDelay,
  syncTaskDelay,
} from '../../client/src/api/confirmation-delay';
import {
  bindPageActions,
  canUsePageAction,
} from '../../client/src/pages/business-action-access';
import { monitorOptimisticConfirmation } from '../../client/src/pages/ConstructionManagement/optimistic-confirmation';
import { OperationsKbService } from '../../server/modules/operations-kb/operations-kb.service';
import type { AccessPrincipal } from '../../shared/access-control.interface';

describe('first data hand-off', () => {
  it('shares a single read across chunk loading, never across a second entry or a later refresh', async () => {
    const read = jest.fn(async () => ({ rows: [42] }));
    const entry = createEntryReads(),
      other = createEntryReads();
    entry.start(read);
    entry.start(read);
    expect(other.take(read)).toBeUndefined();
    expect(await entry.take(read)).toEqual({ rows: [42] });
    entry.start(read);
    expect(entry.take(read)).toBeUndefined();
    expect(read).toHaveBeenCalledTimes(1);
    const next = createEntryReads();
    next.start(read);
    next.clear();
    expect(next.take(read)).toBeUndefined();
  });
  it('does not double-fetch a mounted page, and a failed first read remains retryable', async () => {
    const entry = createEntryReads();
    const read = jest.fn(async () => 9);
    expect(await (entry.take(read) ?? read())).toBe(9);
    entry.start(read);
    await Promise.resolve();
    expect(read).toHaveBeenCalledTimes(1);
    const fail = jest
      .fn()
      .mockRejectedValueOnce(new Error('failed'))
      .mockResolvedValueOnce(17);
    entry.start(fail);
    await expect(entry.take(fail)).rejects.toThrow('failed');
    expect(await (entry.take(fail) ?? fail())).toBe(17);
  });
  it('cancels a pending read on exit and gives cancellation to the consumer after mount', async () => {
    const entry = createEntryReads(),
      consumer = new AbortController();
    const source = jest.fn(async (signal?: AbortSignal) => signal);
    entry.start(source, source);
    await Promise.resolve();
    const request = entry.take(source, consumer.signal);
    entry.clear();
    expect((await request)?.aborted).toBe(false);
    consumer.abort();
    // Verify the owner change with a request still waiting for the server.
    const next = createEntryReads();
    let remote: AbortSignal | undefined;
    const hold = (signal?: AbortSignal) =>
      new Promise<string>((resolve) => {
        remote = signal;
        signal?.addEventListener('abort', () => resolve('cancelled'));
      });
    const page = new AbortController();
    next.start(hold, hold);
    await Promise.resolve();
    const reading = next.take(hold, page.signal);
    next.clear();
    expect(remote?.aborted).toBe(false);
    page.abort();
    expect(await reading).toBe('cancelled');
    const unmounted = createEntryReads();
    unmounted.start(hold, hold);
    await Promise.resolve();
    unmounted.clear();
    expect(remote?.aborted).toBe(true);
  });
  it('invalidates UI decisions on a new policy or account snapshot, including explicit denies', () => {
    const user: AccessPrincipal = {
      role: 'inventory_admin',
      accountId: 'first',
      purchaseBuilding: 'A楼',
      effectiveAuthorization: {
        mode: 'independent',
        baseline: {
          nativeRole: 'inventory_admin',
          pages: ['/inventory-management'],
          rules: [],
        },
        overrides: { allowPages: [], denyPages: [], rules: [] },
      },
    };
    const initial = bindPageActions(user);
    expect(canUsePageAction(initial, 'inventory', 'read', false)).toBe(true);
    const revoked = structuredClone(user);
    revoked.effectiveAuthorization!.overrides.rules.push({
      id: 'deny',
      module: 'inventory',
      actions: ['read'],
      effect: 'deny',
      buildings: null,
      specialties: null,
    });
    expect(
      canUsePageAction(bindPageActions(revoked), 'inventory', 'read', true),
    ).toBe(false);
    expect(canUsePageAction(initial, 'inventory', 'read', false)).toBe(true);
    expect(
      canUsePageAction(
        { role: 'guest', purchaseBuilding: null },
        'inventory',
        'read',
        false,
      ),
    ).toBe(false);
  });
});

describe('accepted local task completion', () => {
  it.each([
    [1500, 79, 1500],
    [2500, 72, 2500],
    [1000, 29, 1000],
    [2000, 120, 500],
    [1500, 20, 1500],
  ])(
    'front-loads status checks without increasing their number or reducing the original time budget',
    (ms, n, first) => {
      const intervals = Array.from({ length: n }, (_, i) =>
        confirmationDelay(i, ms, n, first),
      );
      expect(intervals[0] + intervals[1]).toBeLessThan(750);
      expect(intervals.reduce((a, b) => a + b, 0)).toBe((n - 1) * ms + first);
    },
  );
  it('keeps the original time and attempt budget even for local status lookups', () => {
    const waits = Array.from({ length: 79 }, (_, i) =>
      syncTaskDelay(i, 1500, 79),
    );
    expect(waits.every((wait) => wait > 0)).toBe(true);
    expect(waits.reduce((a, b) => a + b, 0)).toBe(79 * 1500);
  });
  it.each([
    [600, 685],
    [850, 995],
    [1200, 1505],
  ])(
    'checks a %i ms local task through final receipt and authoritative refresh',
    async (readyAt, expected) => {
      let elapsed = 0,
        applied = false;
      const result = await monitorOptimisticConfirmation({
        taskId: 'synthetic',
        maxPolls: 80,
        shouldStop: () => false,
        isPending: () => !applied,
        readTask: async () => {
          elapsed += 60;
          return { status: elapsed >= readyAt ? 'completed' : 'running' };
        },
        refresh: async () => {
          elapsed += 80;
          applied = true;
        },
        wait: async (i) => {
          elapsed += syncTaskDelay(i, 1500, 79);
        },
      });
      expect(result.status).toBe('confirmed');
      expect(applied).toBe(true);
      expect(elapsed).toBeGreaterThanOrEqual(readyAt + 80);
      expect(elapsed).toBe(expected);
    },
  );
});

it('joins simultaneous knowledge reads, retries after a disk error, and keeps search scores stable', async () => {
  const kb = new OperationsKbService();
  const entry = {
    id: 'fake',
    title: '值班表',
    module: '培训',
    tags: [],
    summary: '值班清单',
    updatedAt: '2026-12-12',
    attachments: [],
    rawFields: {},
    content: '',
    specialty: '',
    documentType: '',
    equipmentType: '',
    scenario: '',
    level: '',
  };
  const read = jest
    .spyOn(kb as any, 'readDocuments')
    .mockRejectedValueOnce(new Error('disk'))
    .mockResolvedValue([entry]);
  await expect(kb.stats()).rejects.toThrow('disk');
  const [stats, first, again] = await Promise.all([
    kb.stats(),
    kb.search({ query: '值班' }),
    kb.search({ query: '值班' }),
  ]);
  expect(read).toHaveBeenCalledTimes(2);
  expect(stats).toEqual({
    total: 1,
    modules: 1,
    attachments: 0,
    latestUpdatedAt: '2026-12-12',
  });
  expect(first.total).toBe(1);
  expect(first).toEqual(again);
  expect(await kb.document('fake')).toBe(entry);
});
