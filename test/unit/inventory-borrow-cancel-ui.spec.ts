jest.mock('@lark-apaas/client-toolkit/logger', () => ({ logger: { error: jest.fn() } }), { virtual: true });
jest.mock('@lark-apaas/client-toolkit/utils/getAxiosForBackend', () => ({ axiosForBackend: jest.fn() }), { virtual: true });
import { axiosForBackend } from '@lark-apaas/client-toolkit/utils/getAxiosForBackend';
import { inventoryBorrowCancel } from '../../client/src/api';

const http = jest.mocked(axiosForBackend);
const recordId = 'recBorrow01';
const preview = { recordId, revision: 'v1', status: 'ready', stockWillReverse: true, building: 'A楼', destinationBuilding: 'B楼', quantity: 3 };
const request = { clientMutationId: 'test-borrow-cancel', revision: 'v1' };
const receipt = { recordId, status: 'cancelled', stockReversed: true };

describe('借调撤销前端接口', () => {
  afterEach(() => http.mockReset());

  it('进入确认框只读核对指定记录，明确确认后才提交原请求', async () => {
    http.mockResolvedValueOnce({ data: preview }).mockResolvedValueOnce({ data: receipt });
    await expect(inventoryBorrowCancel(recordId)).resolves.toEqual(preview);
    expect(http).toHaveBeenCalledTimes(1);
    expect(http).toHaveBeenCalledWith(expect.objectContaining({ url: '/api/inventory-management/borrows/recBorrow01/cancel', method: 'GET' }));
    await expect(inventoryBorrowCancel(recordId, request)).resolves.toEqual(receipt);
    expect(http).toHaveBeenLastCalledWith(expect.objectContaining({ method: 'POST', data: request }));
  });

  it.each([
    { revision: '' }, { recordId: 'recOther' }, { status: 'unknown' }, { building: '未配置' },
    { destinationBuilding: undefined }, { destinationBuilding: 'A楼' }, { quantity: 0 }, { stockWillReverse: null },
    { resumeRequired: true }, { resumeRequired: true, clientMutationId: 'xx' }, { resumeRequired: 'yes' },
  ])('核对数据不完整时拒绝确认 %o', async difference => {
    http.mockResolvedValueOnce({ data: { ...preview, ...difference } });
    await expect(inventoryBorrowCancel(recordId)).rejects.toThrow('信息不完整');
  });

  it('恢复申请需绑定服务端核对到的原编号，再单独确认提交', async () => {
    const resume = { ...preview, resumeRequired: true, clientMutationId: request.clientMutationId };
    http.mockResolvedValueOnce({ data: resume }).mockResolvedValueOnce({ data: receipt });
    await expect(inventoryBorrowCancel(recordId)).resolves.toEqual(resume);
    expect(http.mock.calls.every(([config]) => config.method === 'GET')).toBe(true);
    await inventoryBorrowCancel(recordId, { ...request, resume: true });
    expect(http).toHaveBeenLastCalledWith(expect.objectContaining({ method: 'POST', data: { ...request, resume: true } }));
  });

  it('已归还及已撤销均可确认，缺失或错行回执保持待核对', async () => {
    http.mockResolvedValueOnce({ data: { ...preview, stockWillReverse: false } })
      .mockResolvedValueOnce({ data: { ...preview, status: 'cancelled' } })
      .mockResolvedValueOnce({ data: { ...receipt, recordId: 'recOther' } })
      .mockResolvedValueOnce({ data: { recordId, status: 'cancelled' } });
    await expect(inventoryBorrowCancel(recordId)).resolves.toHaveProperty('stockWillReverse', false);
    await expect(inventoryBorrowCancel(recordId)).resolves.toHaveProperty('status', 'cancelled');
    await expect(inventoryBorrowCancel(recordId, request)).rejects.toThrow('回执未确认');
    await expect(inventoryBorrowCancel(recordId, request)).rejects.toThrow('回执未确认');
  });

  it('无效的记录编号不会访问接口', async () => {
    await expect(inventoryBorrowCancel('../borrow', request)).rejects.toThrow('编号无效');
    expect(http).not.toHaveBeenCalled();
  });
});
