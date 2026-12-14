import { filteredBatchRecords, validateBatchReceipt } from '../../client/src/pages/ThresholdManagement/batch-model';
import type { MatrixRow } from '../../client/src/pages/ThresholdManagement/matrix-model';
import type { ThresholdBatchInput, ThresholdBatchResult } from '../../shared/threshold-adjustment.interface';
import type { ThresholdRecord } from '../../shared/threshold-management.interface';

const a = { id: 'a', building: 'A楼', parameter: '电压', value: '220', version: 1 } as ThresholdRecord;
const b = { ...a, id: 'b', building: 'B楼', value: '221' };
const row = { section: '输出', parameter: '电压', unit: 'V', kind: '设定', origin: '', different: true, emphasizedIds: [] };
const rows: MatrixRow[] = [
  { ...row, key: '1', cells: { a, b } },
  { ...row, key: '2', cells: { b: { ...b, id: 'c' } } },
];

test('全选只包含命中筛选的单元格，不带上同排其他楼栋和手机隐藏列', () => {
  expect(filteredBatchRecords(rows, '221').map(r => r.id)).toEqual(['b', 'c']);
  expect(filteredBatchRecords(rows, '电压').map(r => r.id)).toEqual(['a', 'b', 'c']);
  expect(filteredBatchRecords(rows, '电压', 'a')).toEqual([a]);
  expect(filteredBatchRecords(rows, '221', 'a')).toEqual([]);
});

const input: ThresholdBatchInput = {
  clientMutationId: 'threshold-test-batch', plannedAt: '2030-01-01T10:00:00Z', reason: '测试',
  items: [a, b].map(r => ({ thresholdId: r.id, value: '225', expectedVersion: 1, expectedContent: '', engineerOpenId: r.id })),
};
function receipt() {
  return {
    batchId: 'tb-test',
    items: [b, a].map(r => ({
      id: 'ta-' + r.id, before: { ...r }, value: '225', batch: { id: 'tb-test' }, engineer: { openId: r.id },
    })),
  } as ThresholdBatchResult;
}
test('按原阈值 ID 核对回执，允许不同楼栋分组改变返回顺序', () => {
  expect(() => validateBatchReceipt(receipt(), input)).not.toThrow();
});
test.each<[string, (data: ThresholdBatchResult) => void]>([
  ['缺少一条', data => { data.items.pop(); }],
  ['重复申请编号', data => { data.items[0].id = data.items[1].id; }],
  ['错误批次', data => { data.items[0].batch!.id = 'other'; }],
  ['错误版本', data => { data.items[0].before.version++; }],
  ['错误设定值', data => { data.items[0].value = '999'; }],
  ['错误工程师', data => { data.items[0].engineer.openId = 'other'; }],
  ['重复阈值', data => { data.items[0].before = data.items[1].before; }],
])('批量回执%s时不能提示成功', (_, change) => {
  const data = receipt();
  change(data);
  expect(() => validateBatchReceipt(data, input)).toThrow(/原批次/);
});
