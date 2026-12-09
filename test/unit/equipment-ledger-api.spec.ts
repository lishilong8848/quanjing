jest.mock(
  '@lark-apaas/client-toolkit/utils/getAxiosForBackend',
  () => ({ axiosForBackend: jest.fn() }),
  { virtual: true },
);
import { axiosForBackend } from '@lark-apaas/client-toolkit/utils/getAxiosForBackend';
import {
  bindRepairAsset,
  getLedgerLifecycleDashboard,
  getEquipmentHistoryDevices,
  getEquipmentHistoryState,
  getRepairAssetCandidates,
  getUnboundRepairs,
  linkRepairInspection,
} from '../../client/src/pages/EquipmentLedgerManagement/api';

describe('equipment workspace API failures', () => {
  beforeEach(() => jest.clearAllMocks());
  it.each([
    [{ response: { status: 403 } }, '无生命周期查看权限'],
    [{ response: { status: 401 } }, '登录已失效，请重新登录'],
    [{ code: 'ECONNABORTED' }, '生命周期读取超时，请重试'],
    [
      new Error('Request failed with status code 503'),
      '生命周期读取失败，请重试',
    ],
  ])(
    'returns actionable business errors for lifecycle failures',
    async (failure, message) => {
      (axiosForBackend as jest.Mock).mockRejectedValueOnce(failure);
      await expect(
        getLedgerLifecycleDashboard({ building: 'A楼' }),
      ).rejects.toThrow(message as string);
    },
  );
  it('rejects malformed lifecycle and repair summaries without presenting success', async () => {
    (axiosForBackend as jest.Mock).mockResolvedValue({ data: {} });
    await expect(getLedgerLifecycleDashboard()).rejects.toThrow(
      '生命周期数据返回异常',
    );
    await expect(
      getEquipmentHistoryDevices(false, new AbortController().signal),
    ).rejects.toThrow('维修设备读取失败');
  });
  it('preserves separate closure and association counts and rejects invalid values', async () => {
    const counts = { completed: 2, pending: 1, needsClosure: 3 };
    const devices = [{ ...counts, count: 6 }];
    const associationIssues = { total: 1, byReason: { 关联对象不存在: 1 } };
    const data = { status: 'ready', refreshing: false, devices, associationIssues,
      repairCounts: { all: counts, byBuilding: { A楼: counts } } };
    const signal = new AbortController().signal;
    (axiosForBackend as jest.Mock).mockResolvedValueOnce({ data });
    await expect(getEquipmentHistoryDevices(false, signal)).resolves.toEqual(data);
    for (const bad of [
      { ...data, devices: [{ ...devices[0], needsClosure: -1 }] },
      { ...data, associationIssues: { ...associationIssues, byReason: [] } },
      { ...data, repairCounts: { ...data.repairCounts, all: { ...counts, needsClosure: '3' } } },
    ]) {
      (axiosForBackend as jest.Mock).mockResolvedValueOnce({ data: bad });
      await expect(getEquipmentHistoryDevices(false, signal)).rejects.toThrow('维修设备读取失败');
    }
  });
  it('keeps the unclosed marker in both history and unbound rows without converting the workflow status', async () => {
    const row = { id: 'recClosure', repairNumber: '测试待结案', status: '维修中', fault: '故障',
      needsClosure: true, faultAt: null, deviceName: 'UPS', deviceCode: 'A-UPS', building: 'A楼' };
    const signal = new AbortController().signal;
    (axiosForBackend as jest.Mock).mockResolvedValueOnce({ data: {
      assetId: 'recAsset', status: 'ready', refreshing: false, items: [row],
    } });
    await expect(getEquipmentHistoryState('recAsset', false, signal)).resolves.toMatchObject({ items: [row] });
    const unbound = { items: [row], page: 1, total: 1, totalPages: 1 };
    (axiosForBackend as jest.Mock).mockResolvedValueOnce({ data: unbound });
    await expect(getUnboundRepairs({ search: '', page: 1 }, signal)).resolves.toEqual(unbound);
    (axiosForBackend as jest.Mock).mockResolvedValueOnce({ data: { ...unbound, items: [{ ...row, needsClosure: 'false' }] } });
    await expect(getUnboundRepairs({ search: '', page: 1 }, signal)).rejects.toThrow('待关联维修单返回异常');
  });
  it('preserves multiple distinct completed notices and their own times on the repair receipt and history read', async () => {
    const repair = {
      id: 'repair-1', status: '维修完成', fault: '故障', inspectionIds: ['notice-1', 'notice-2'],
      inspections: [
        { id: 'notice-1', title: '第一次检修', startedAt: '2026-11-18T01:00:00Z', endedAt: '2026-11-18T02:00:00Z' },
        { id: 'notice-2', title: '再次检修', startedAt: '2026-12-08T02:00:00Z', endedAt: '2026-12-08T04:00:00Z' },
      ],
    };
    (axiosForBackend as jest.Mock).mockResolvedValueOnce({ data: { repair, repairUrl: '', alreadyLinked: false, fieldsWritten: ['设备检修关联'] } });
    await expect(linkRepairInspection({ assetId: 'asset-1', repairId: repair.id, inspectionId: 'notice-2' }))
      .resolves.toMatchObject({ repair });
    (axiosForBackend as jest.Mock).mockResolvedValueOnce({ data: { assetId: 'asset-1', status: 'ready', refreshing: false, items: [repair] } });
    await expect(getEquipmentHistoryState('asset-1', false, new AbortController().signal))
      .resolves.toMatchObject({ items: [repair] });
  });
  it('does not present an invalid notice payload as a verified history result', async () => {
    const repair = { id: 'repair-1', status: '维修完成', fault: '故障', inspectionIds: ['notice-1'], inspections: [{ id: 'notice-1' }] };
    (axiosForBackend as jest.Mock).mockResolvedValueOnce({ data: { repair, repairUrl: '', alreadyLinked: false, fieldsWritten: [] } });
    await expect(linkRepairInspection({ assetId: 'asset-1', repairId: repair.id, inspectionId: 'notice-1' }))
      .rejects.toThrow('关联回执未核对');
    (axiosForBackend as jest.Mock).mockResolvedValueOnce({ data: { assetId: 'asset-1', status: 'ready', refreshing: false, items: [repair] } });
    await expect(getEquipmentHistoryState('asset-1', false, new AbortController().signal)).rejects.toThrow('机历信息返回异常');
  });
  it('binds only the selected existing repair and rejects a different returned identity', async () => {
    const item = { id: 'repair-1', repairNumber: '历史维修001', status: '维修完成', faultAt: null,
      deviceName: 'UPS', deviceCode: 'UPS001', building: 'A楼', fault: '故障' };
    (axiosForBackend as jest.Mock).mockResolvedValueOnce({ data: { items: [item], page: 1, total: 1, totalPages: 1 } });
    await expect(getUnboundRepairs({ assetId: 'asset-1', search: '', page: 1 }, new AbortController().signal))
      .resolves.toMatchObject({ items: [item] });
    (axiosForBackend as jest.Mock).mockResolvedValueOnce({ data: { repair: item, alreadyLinked: false } });
    await expect(bindRepairAsset({ assetId: 'asset-1', repairId: item.id })).resolves.toMatchObject({ repair: item });
    expect(axiosForBackend).toHaveBeenLastCalledWith(expect.objectContaining({ method: 'POST',
      url: '/api/equipment-ledger/repair-asset', data: { assetId: 'asset-1', repairId: item.id } }));
    (axiosForBackend as jest.Mock).mockResolvedValueOnce({ data: { repair: item, alreadyLinked: false } });
    await expect(bindRepairAsset({ assetId: 'asset-1', repairId: 'different' })).rejects.toThrow('维修单关联回执未核对');
  });
  it('lists unbound repairs without a chosen device and only queries candidates for the selected repair', async () => {
    const signal = new AbortController().signal;
    const emptyPage = { items: [], page: 1, total: 0, totalPages: 1 };
    (axiosForBackend as jest.Mock).mockResolvedValueOnce({ data: emptyPage });
    await expect(getUnboundRepairs({ search: '维修单1', page: 1 }, signal)).resolves.toEqual(emptyPage);
    expect(axiosForBackend).toHaveBeenLastCalledWith(expect.objectContaining({
      method: 'GET', url: '/api/equipment-ledger/unbound-repairs', params: { search: '维修单1', page: 1 }, signal,
    }));
    const candidate = { id: 'recAsset', building: 'A楼', name: 'UPS', code: 'A-UPS', model: '', suggested: false };
    const candidatePage = { ...emptyPage, items: [candidate], total: 1 };
    (axiosForBackend as jest.Mock).mockResolvedValueOnce({ data: candidatePage });
    await expect(getRepairAssetCandidates({ repairId: 'recRepair', page: 1, search: 'A-UPS' }, signal)).resolves.toEqual(candidatePage);
    expect(axiosForBackend).toHaveBeenLastCalledWith(expect.objectContaining({
      method: 'GET', url: '/api/equipment-ledger/repair-asset-candidates', params: { repairId: 'recRepair', page: 1, search: 'A-UPS' }, signal,
    }));
    (axiosForBackend as jest.Mock).mockResolvedValueOnce({ data: { ...candidatePage, items: [{ ...candidate, suggested: 'yes' }] } });
    await expect(getRepairAssetCandidates({ repairId: 'recRepair', page: 1, search: '' }, signal)).rejects.toThrow('可关联设备返回异常');
  });
  it('accepts only an exact multi-device binding receipt, regardless of device order', async () => {
    const repair = { id: 'recRepair', status: '维修中', fault: '故障' };
    const request = { repairId: repair.id, assetIds: ['recAssetZ', 'recAssetA'] };
    const receipt = { repair, alreadyLinked: false, assetIds: ['recAssetA', 'recAssetZ'] };
    (axiosForBackend as jest.Mock).mockResolvedValueOnce({ data: receipt });
    await expect(bindRepairAsset(request)).resolves.toEqual(receipt);
    expect(axiosForBackend).toHaveBeenLastCalledWith(expect.objectContaining({ data: request }));
    for (const ids of [undefined, ['recAssetA'], ['recAssetA', 'recAssetA'], ['recAssetA', 'recWrong']]) {
      (axiosForBackend as jest.Mock).mockResolvedValueOnce({ data: { ...receipt, assetIds: ids } });
      await expect(bindRepairAsset(request)).rejects.toThrow('关联回执未核对');
    }
  });
});
