jest.mock('@lark-apaas/client-toolkit/utils/getAxiosForBackend', () => ({
  axiosForBackend: jest.fn(),
}));
import { axiosForBackend } from '@lark-apaas/client-toolkit/utils/getAxiosForBackend';
import {
  searchStocktakePeople,
  getStocktakeSheet,
  bulkConfirmStocktake,
  undoBulkStocktake,
  getStocktakeSync,
  retryStocktakeSync,
  waitStocktakeBulkTask,
  writeStocktakeLine,
  stocktakePhotoUrl,
  uploadStocktakePhoto,
} from '../../client/src/pages/InventoryManagement/inventory-stocktake.api';

describe('stocktake sheet HTTP response', () => {
  const request = axiosForBackend as jest.MockedFunction<
    typeof axiosForBackend
  >;
  beforeEach(() => jest.clearAllMocks());
  it('uploads the original file and reuses the same row and request ID on retry after a lost receipt', async () => {
    const target = { month: '2026-11', building: 'C楼', recordId: 'rec1' };
    const file = new File(['photo'], 'sample.jpg', { type: 'image/jpeg' });
    const photo = { id: 'p1', uploadedBy: '核验人', uploadedAt: '2026-11-25T00:30:00Z', source: 'paste' };
    request.mockRejectedValueOnce(new Error('timeout')).mockResolvedValueOnce({ data: photo } as any);
    await expect(uploadStocktakePhoto(target, file, 'paste', 'same-id')).rejects.toThrow('timeout');
    await expect(uploadStocktakePhoto(target, file, 'paste', 'same-id')).resolves.toEqual(photo);
    for (const [config] of request.mock.calls) {
      expect(config).toMatchObject({ method: 'POST', url: '/api/inventory-management/stocktake/photo' });
      expect(Object.fromEntries((config.data as FormData).entries())).toEqual({
        ...target, file, source: 'paste', clientMutationId: 'same-id',
      });
    }
  });
  it('encodes the exact row and requested size under the platform base path', () => {
    const previous = process.env.CLIENT_BASE_PATH;
    try {
      process.env.CLIENT_BASE_PATH = '/platform/';
      const target = { month: '2026-11', building: 'C楼', recordId: 'rec&1' };
      for (const variant of ['thumbnail', 'original'] as const) {
        const url = new URL(stocktakePhotoUrl(target, 'p1', variant), 'https://example.test');
        expect(url.pathname).toBe('/platform/api/inventory-management/stocktake/photo');
        expect(Object.fromEntries(url.searchParams)).toEqual({ ...target, id: 'p1', variant });
      }
    } finally {
      if (previous === undefined) delete process.env.CLIENT_BASE_PATH;
      else process.env.CLIENT_BASE_PATH = previous;
    }
  });
  it('checks a lost save response against the same mutation without posting again', async () => {
    const input = {
      month: '2026-11', building: 'D楼', scope: 'sample', recordId: 'rec1',
      clientMutationId: 'test-line-confirm', expectedVersion: 1,
    } as const;
    const line = {
      inventory: { recordId: input.recordId }, version: 2,
      sync: { clientMutationId: input.clientMutationId, version: 2 },
    };
    const timeout = Object.assign(new Error('timeout'), { code: 'ECONNABORTED' });
    request.mockRejectedValueOnce(timeout)
      .mockResolvedValueOnce({ data: { version: 4, lines: [line] } } as any);
    await expect(writeStocktakeLine('confirm', input as any))
      .resolves.toEqual({ line, sheetVersion: 4 });
    expect(request.mock.calls.map(([config]) => config.method)).toEqual(['POST', 'GET']);

    request.mockRejectedValueOnce(timeout).mockResolvedValueOnce({
      data: { version: 5, lines: [{ ...line, sync: { ...line.sync, clientMutationId: 'another-user' } }] },
    } as any);
    await expect(writeStocktakeLine('confirm', input as any)).rejects.toBe(timeout);
  });
  it('polls a durable task and reads the sheet only once on success', async () => {
    jest.useFakeTimers();
    try {
      const task = {
        id: 'bulk-stable-001',
        month: '2026-10',
        building: 'H楼',
        status: 'queued',
        count: 859,
      } as any;
      const sheet = {
        month: task.month,
        building: task.building,
        scope: 'review',
        lines: [],
      };
      request
        .mockResolvedValueOnce({ data: task } as any)
        .mockResolvedValueOnce({ data: { ...task, status: 'running' } } as any)
        .mockResolvedValueOnce({ data: { ...task, status: 'success' } } as any)
        .mockResolvedValueOnce({ data: sheet } as any);
      const progress = jest.fn();
      const pending = bulkConfirmStocktake(
        {
          month: task.month,
          building: task.building,
          clientMutationId: task.id,
        } as any,
        progress,
      );
      await jest.advanceTimersByTimeAsync(4000);
      expect(await pending).toEqual(sheet);
      expect(
        request.mock.calls.filter(([config]) => config.method === 'POST'),
      ).toHaveLength(1);
      expect(
        request.mock.calls.filter(([config]) => config.url.endsWith('/sheet')),
      ).toHaveLength(1);
      expect(progress.mock.calls.map(([t]) => t.status)).toEqual([
        'queued',
        'running',
        'success',
      ]);
    } finally {
      jest.useRealTimers();
    }
  });
  it('recovers a lost acceptance response by querying the same mutation, without a second write', async () => {
    const task = {
      id: 'bulk-stable-002',
      month: '2026-10',
      building: 'H楼',
      status: 'success',
    } as any;
    request
      .mockRejectedValueOnce(
        Object.assign(new Error('timeout'), { code: 'ECONNABORTED' }),
      )
      .mockResolvedValueOnce({ data: task } as any)
      .mockResolvedValueOnce({ data: { lines: [] } } as any);
    await bulkConfirmStocktake({
      month: task.month,
      building: task.building,
      clientMutationId: task.id,
    } as any);
    expect(request.mock.calls[1][0]).toMatchObject({
      method: 'GET',
      params: { id: task.id, month: task.month, building: task.building },
    });
    expect(
      request.mock.calls.filter(([config]) => config.method === 'POST'),
    ).toHaveLength(1);
  });
  it('stops polling with a recoverable task message rather than spinning forever', async () => {
    jest.useFakeTimers();
    try {
      const task = {
        id: 'bulk-stable-003',
        month: '2026-10',
        building: 'H楼',
        status: 'running',
      } as any;
      request.mockResolvedValue({ data: task } as any);
      const result = waitStocktakeBulkTask(task).catch(
        (error) => error.message,
      );
      await jest.advanceTimersByTimeAsync(120000);
      expect(await result).toContain('后台处理');
    } finally {
      jest.useRealTimers();
    }
  });
  it('keeps undo and sync retry mutation IDs and reads compact scoped sync status', async () => {
    request.mockResolvedValue({ data: { pending: 1 } } as any);
    const undo = {
      month: '2026-10',
      building: 'A楼',
      scope: 'review',
      expectedVersion: 2,
      batchId: 'test-batch',
      clientMutationId: 'stable-undo-001',
    } as any;
    await undoBulkStocktake(undo);
    await undoBulkStocktake(undo);
    expect(request.mock.calls[0][0]).toEqual(request.mock.calls[1][0]);
    expect(request.mock.calls[0][0].url).toContain('/bulk-undo');
    await getStocktakeSync('2026-10', 'A楼', 'review');
    expect(request.mock.calls[2][0].params).toEqual({
      month: '2026-10',
      building: 'A楼',
      scope: 'review',
    });
    await retryStocktakeSync(undo);
    expect(request.mock.calls[3][0]).toMatchObject({
      url: '/api/inventory-management/stocktake/retry-sync',
      data: undo,
    });
  });

  it.each(['', null])(
    'treats an absent Nest HTTP sheet as null (%p)',
    async (data) => {
      request.mockResolvedValueOnce({ data } as any);
      expect(await getStocktakeSheet('2026-10', 'A楼')).toBeNull();
    },
  );

  it('keeps an existing sheet', async () => {
    const sheet = { month: '2026-10', building: 'A楼', lines: [] };
    request.mockResolvedValueOnce({ data: sheet } as any);
    expect(await getStocktakeSheet('2026-10', 'A楼')).toBe(sheet);
  });
  it('separates read scope and sends the same stable bulk mutation unchanged for a retry', async () => {
    request.mockResolvedValue({
      data: { month: '2026-10', building: 'A楼', scope: 'review', lines: [] },
    } as any);
    await getStocktakeSheet('2026-10', 'A楼', 'review');
    expect(request.mock.calls[0][0].params).toEqual({
      month: '2026-10',
      building: 'A楼',
      scope: 'review',
    });
    const body = {
      month: '2026-10',
      building: 'A楼',
      scope: 'review',
      expectedVersion: 1,
      confirmer: null,
      clientMutationId: 'retry-bulk-001',
      lines: [],
    } as any;
    await bulkConfirmStocktake(body);
    await bulkConfirmStocktake(body);
    expect(request.mock.calls[1][0]).toMatchObject({
      method: 'POST',
      url: '/api/inventory-management/stocktake/bulk-confirm',
      data: body,
      timeout: 20000,
    });
    expect(request.mock.calls[2][0]).toEqual(request.mock.calls[1][0]);
  });

  it.each([{}, { lines: null }, 'invalid'])(
    'rejects malformed nonempty sheets (%p)',
    async (data) => {
      request.mockResolvedValueOnce({ data } as any);
      await expect(getStocktakeSheet('2026-10', 'A楼')).rejects.toThrow(
        '盘点清单返回格式异常',
      );
    },
  );

  it('preserves HTTP failures for the page retry state', async () => {
    const error = new Error('network timeout');
    request.mockRejectedValueOnce(error);
    await expect(getStocktakeSheet('2026-10', 'A楼')).rejects.toBe(error);
  });
});

 describe('stocktake personnel lookup', () => {
  const request = axiosForBackend as jest.Mock;
  beforeEach(() => jest.resetAllMocks());
  it('uses stocktake authority without purchase or building filters', async () => {
    const people = [{ name: '朱春华', building: 'C楼' }];
    request.mockResolvedValueOnce({data: people});
    await expect(searchStocktakePeople('朱春华')).resolves.toEqual(people);
    expect(request).toHaveBeenCalledWith(expect.objectContaining({url: '/api/inventory-management/stocktake/people', params: {query:'朱春华',limit:30}}));
  });
  it('separates an empty result from malformed data and transport failure', async () => {
    request.mockResolvedValueOnce({data: []}).mockResolvedValueOnce({data:{success:false}}).mockRejectedValueOnce(new Error('timeout'));
    await expect(searchStocktakePeople('名字')).resolves.toEqual([]);
    await expect(searchStocktakePeople('名字')).rejects.toThrow('返回格式无效');
    await expect(searchStocktakePeople('名字')).rejects.toThrow('timeout');
  });
});
