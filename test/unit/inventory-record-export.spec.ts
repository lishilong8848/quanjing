import * as XLSX from 'xlsx-js-style';
import { strFromU8, unzipSync } from 'fflate';
import type { InventoryManagementItem, InventoryMovementItem } from '../../shared/inventory-management.interface';
import { prepareInventoryRecordExport, type InventoryRecordExportQuery } from '../../client/src/pages/InventoryManagement/inventory-record.export';

const mockRequest = jest.fn();
jest.mock('@lark-apaas/client-toolkit/utils/getAxiosForBackend', () => ({
  axiosForBackend: (...args: unknown[]) => mockRequest(...args),
}));
const updatedAt = '2026-11-30T18:22:33.000Z';
const common = { sku: '0005', name: '=SUM(1,2)', specification: 'S', building: 'D楼', location: '1F', unit: '箱', quantity: 0 } as const;
const ledger: InventoryManagementItem = { ...common, recordId: 'ledger', brand: '', primaryCategory: '', secondaryCategory: '',
  storageType: '', minimumQuantity: 1, difference: -1, annualUsage: 2, value: 0, owners: ['经办人员'],
  lowStock: true, negativeStock: false, idle: false, pendingConfirmation: false };
const movement: InventoryMovementItem = { ...common, recordId: 'move', type: 'borrow', destinationBuilding: 'C楼',
  operator: '经办人员', applicant: '申请人员', reason: '更换', status: '待借出方确认', occurredAt: updatedAt,
  expectedReturnAt: updatedAt, requiresReturn: true, overdue: false };

async function roundtrip(query: InventoryRecordExportQuery, items: (InventoryManagementItem | InventoryMovementItem)[]) {
  mockRequest.mockResolvedValueOnce({ data: { updatedAt, items } });
  const file = await prepareInventoryRecordExport(query, new AbortController().signal);
  const book = XLSX.read(file.bytes, { type: 'array', cellNF: true, cellStyles: true });
  const sheet = book.Sheets[book.SheetNames[0]];
  const rows = XLSX.utils.sheet_to_json<(string | number)[]>(sheet, { header: 1, defval: '' });
  return { file, sheet, rows };
}

beforeEach(() => mockRequest.mockReset());

it('exports every server-sorted ledger row and omits list pagination, including when invoked from a later page', async () => {
  const query = { type: 'ledger' as const, building: 'D楼' as const, sort: 'quantityAsc' as const, risk: 'low' as const,
    category: '耗材', search: '000', page: 3, pageSize: 20 };
  const items = Array.from({ length: 49 }, (_, index) => ({ ...ledger, sku: `000${index}`, quantity: index - 2,
    equipment: 'UPS 输入柜', specialty: '电气' }));
  const { sheet, file, rows } = await roundtrip(query, items);
  expect(mockRequest).toHaveBeenCalledTimes(1);
  expect(mockRequest).toHaveBeenCalledWith(expect.objectContaining({
    method: 'GET', url: '/api/inventory-management/items/export',
    params: { building: 'D楼', sort: 'quantityAsc', risk: 'low', category: '耗材', search: '000' },
  }));
  expect(file.count).toBe(49);
  expect(rows.slice(5).map(row => row[1])).toEqual(items.map(item => item.sku));
  expect(rows[2][0]).toContain('库存从少到多');
  expect(sheet.B6.t).toBe('s');
  expect(sheet.C6).toMatchObject({ t: 's', v: '=SUM(1,2)' });
  expect(sheet.C6.f).toBeUndefined();
  expect(sheet.H5.v).toBe('所属设备');
  expect(sheet.H6.v).toBe('UPS 输入柜');
  expect(sheet.K6).toMatchObject({ t: 'n', v: -2 });
  expect(sheet['!autofilter']?.ref).toBe('A5:S54');
  const xml = strFromU8(unzipSync(file.bytes)['xl/worksheets/sheet1.xml']);
  expect(xml).toContain('<pane ySplit="5" topLeftCell="A6" activePane="bottomLeft" state="frozen"/>');
});

it('preserves borrowing stages, return requirement and numeric Beijing dates across midnight', async () => {
  const items = [movement, { ...movement, status: '无需归还', requiresReturn: false, expectedReturnAt: null },
    { ...movement, status: '归还待核对', requiresReturn: false }];
  const { sheet, rows } = await roundtrip({ type: 'borrow', building: 'D楼', status: 'all', search: '' }, items);
  expect(mockRequest.mock.calls[0][0]).toMatchObject({ url: '/api/inventory-management/movements/export',
    params: { type: 'borrow', building: 'D楼', status: 'all', search: '' } });
  expect(rows.slice(5).map(row => row[9])).toEqual(['待借出方确认', '无需归还', '归还待核对']);
  expect(rows[5][14]).toBe('C楼');
  expect(rows[6].slice(15)).toEqual(['否', '', '否']);
  expect(sheet.Q6).toMatchObject({ t: 'n', z: 'yyyy-mm-dd hh:mm:ss' });
  expect(sheet.A6.w).toBe('2026-12-01 02:22:33');
  expect(sheet.G6).toMatchObject({ t: 'n', v: 0 });
});

it.each([
  ['inbound', '已有', '已有物品入库', '采购入库'],
  ['outbound', '已驳回', '已驳回', '审批意见'],
] as const)('uses the full %s record endpoint and its business columns', async (type, status, label, detail) => {
  const { rows } = await roundtrip({ type, status }, [{ ...movement, type, status, sourceKind: 'purchase', approvalRejectionReason: '审批意见' }]);
  expect(mockRequest.mock.calls[0][0].params).toEqual({ type, status, building: undefined, search: undefined });
  expect(rows[5][9]).toBe(label);
  expect(rows[5][14]).toBe(detail);
  if (type === 'inbound') expect(rows[1][0]).toContain('全部入库流水');
});

it('propagates permission denial and skips an empty or mismatched response', async () => {
  const query = { type: 'inbound' } as const;
  const denied = { response: { status: 403 } };
  mockRequest.mockRejectedValueOnce(denied);
  await expect(prepareInventoryRecordExport(query, new AbortController().signal)).rejects.toBe(denied);
  await expect(roundtrip(query, [])).rejects.toThrow('没有可导出');
  await expect(roundtrip(query, [movement])).rejects.toThrow('记录类型不一致');
});
