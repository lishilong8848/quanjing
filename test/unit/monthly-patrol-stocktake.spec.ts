import * as bitable from '../../server/common/feishu/bitable-direct-read';
import { MonthlyPatrolStocktakeService } from '../../server/modules/bitable-sync/monthly-patrol-stocktake.service';

const month = '2026-12';
const service = new MonthlyPatrolStocktakeService({} as never);

function row(id: string, building: string, result: string, period = month) {
  return {
    record_id: id,
    fields: {
      库存条目ID: id, 楼栋: building, 盘点月份: period, 物品名称: '滤网', 物品类别号: 'A2044',
      差异数量: result === '盘亏' ? -2 : 1, 单位: '片',
      盘点状态: result === '未确认' ? '待盘' : '已确认', 盘点结果: result,
    },
  };
}

afterEach(() => jest.restoreAllMocks());

it('counts the current month by unique item and building, including both types of discrepancy', async () => {
  const read = jest.spyOn(bitable, 'fetchBitableRecords').mockResolvedValue([
    row('1', 'A楼', '未确认'), row('2', 'A楼', '盘盈'), row('3', 'H楼', '盘亏'),
    row('4', 'H楼', '账实一致'), row('5', 'B楼', '盘亏', '2026-11'),
  ]);
  await expect(service.getMonthlyPatrolProgress(month)).resolves.toEqual({
    summary: '已确认 3/4 项，待盘点 1 项，账实差异 2 项',
    counts: { total: 4, completed: 3, differences: 2 },
    rows: [
      { building: 'A楼', text: '已确认 1/2 项，待盘点 1 项，账实差异 1 项',
        exceptions: [{ title: '滤网', code: 'A2044', detail: '盘盈 1片' }] },
      { building: 'H楼', text: '已确认 2/2 项，待盘点 0 项，账实差异 1 项',
        exceptions: [{ title: '滤网', code: 'A2044', detail: '盘亏 2片' }] },
    ],
  });
  expect(read).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
    strict: true, allowStale: false,
    filter: { conjunction: 'and', conditions: [{ field_name: '盘点月份', operator: 'is', value: [month] }] },
  }));
});

it('distinguishes no records from ambiguous inventory results', async () => {
  jest.spyOn(bitable, 'fetchBitableRecords')
    .mockResolvedValueOnce([])
    .mockResolvedValueOnce([row('1', 'B楼', '未确认'), row('1', 'B楼', '盘盈')]);
  await expect(service.getMonthlyPatrolProgress(month)).resolves.toEqual({ summary: '本月暂无盘点记录', rows: [] });
  await expect(service.getMonthlyPatrolProgress(month)).resolves.toEqual({ summary: '数据待核对', rows: [] });
});
