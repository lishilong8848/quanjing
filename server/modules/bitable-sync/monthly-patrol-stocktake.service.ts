import { HttpService } from '@nestjs/axios';
import { Injectable } from '@nestjs/common';
import { WAREHOUSE_BUILDINGS } from '../../../shared/inventory-management.interface';
import {
  unavailableMonthlyPatrolProgress,
  type MonthlyPatrolException,
  type MonthlyPatrolProgressSection,
} from '../../../shared/monthly-patrol-progress';
import { readEnv } from '../../common/config/external-services.config';
import { fetchBitableRecords } from '../../common/feishu/bitable-direct-read';
import {
  STOCKTAKE_RESULTS_BASE,
  STOCKTAKE_RESULTS_TABLE,
  stocktakeCellText,
} from '../inventory-management/inventory-stocktake-results.model';

@Injectable()
export class MonthlyPatrolStocktakeService {
  constructor(private readonly http: HttpService) {}

  async getMonthlyPatrolProgress(month: string): Promise<MonthlyPatrolProgressSection> {
    // The results table has one current row per inventory item. Read only the
    // monthly result fields, without starting stocktake generation or sync.
    const records = await fetchBitableRecords(this.http, {
      appToken: readEnv('FEISHU_STOCKTAKE_RESULTS_BASE') || STOCKTAKE_RESULTS_BASE,
      tableId: readEnv('FEISHU_STOCKTAKE_RESULTS_TABLE') || STOCKTAKE_RESULTS_TABLE,
      tableName: '库存盘点记录',
      fieldNames: ['库存条目ID', '楼栋', '盘点月份', '盘点状态', '盘点结果', '物品名称', '物品类别号', '差异数量', '单位'],
      filter: { conjunction: 'and', conditions: [{ field_name: '盘点月份', operator: 'is', value: [month] }] },
      forceRefresh: true,
      allowStale: false,
      strict: true,
    });
    const seen = new Set<string>();
    const counts = { total: 0, completed: 0, differences: 0 };
    type BuildingResult = typeof counts & { exceptions: MonthlyPatrolException[] };
    const buildings = new Map<string, BuildingResult>();
    for (const { fields = {} } of records) {
      if (stocktakeCellText(fields['盘点月份']) !== month) continue;
      const id = stocktakeCellText(fields['库存条目ID']).trim();
      const building = stocktakeCellText(fields['楼栋']).trim();
      const status = stocktakeCellText(fields['盘点状态']);
      const result = stocktakeCellText(fields['盘点结果']);
      const confirmed = status === '已确认';
      const difference = result === '盘盈' || result === '盘亏';
      if (!id || seen.has(id) || !WAREHOUSE_BUILDINGS.some(name => name === building) ||
          (confirmed ? !difference && result !== '账实一致' : status !== '待盘' || result !== '未确认')) {
        return unavailableMonthlyPatrolProgress();
      }
      seen.add(id);
      const row: BuildingResult = buildings.get(building) ?? { total: 0, completed: 0, differences: 0, exceptions: [] };
      buildings.set(building, row);
      if (difference) {
        const delta = stocktakeCellText(fields['差异数量']).trim();
        row.exceptions.push({
          title: stocktakeCellText(fields['物品名称']).trim() || '物品名称待核对',
          code: stocktakeCellText(fields['物品类别号']).trim(),
          detail: delta && Number.isFinite(Number(delta))
            ? `${result} ${Math.abs(Number(delta))}${stocktakeCellText(fields['单位'])}` : result,
        });
      }
      for (const target of [row, counts]) {
        target.total++;
        if (confirmed) target.completed++;
        if (difference) target.differences++;
      }
    }
    if (!counts.total) return { summary: '本月暂无盘点记录', rows: [] };
    const describe = ({ total, completed, differences }: typeof counts) =>
      `已确认 ${completed}/${total} 项，待盘点 ${total - completed} 项，账实差异 ${differences} 项`;
    return {
      summary: describe(counts),
      counts,
      rows: WAREHOUSE_BUILDINGS.flatMap(building => {
        const row = buildings.get(building);
        return row ? [{ building, text: describe(row), ...(row.exceptions.length ? { exceptions: row.exceptions } : {}) }] : [];
      }),
    };
  }
}
