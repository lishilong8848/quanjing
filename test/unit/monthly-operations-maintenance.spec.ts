import {
  mapMaintenance, summarizeMonthlyMaintenance,
} from '../../server/modules/bitable-sync/monthly-operations-maintenance.model';
import { assessmentDate } from '../../server/modules/bitable-sync/monthly-operations-assessment.model';
import { MonthlyOperationsMaintenanceService } from '../../server/modules/bitable-sync/monthly-operations-maintenance.service';
import type { MaintenanceResponse } from '../../shared/monthly-operations-maintenance.interface';
import * as bitable from '../../server/common/feishu/bitable-direct-read';
const record = (id: string, fields: Record<string, unknown> = {}) => ({
  record_id: id,
  fields: {
    维护总项: 'UPS维护',
    楼栋: 'A楼',
    专业类别: '电气',
    计划开始维护时间: '2026-09-10',
    维护实施状态: '未开始',
    ...fields,
  },
});
describe('维护推进数据适配', () => {
  it('计划与非计划分开，查找引用时间、工作流与执行状态独立', () => {
    const stamp = Date.parse('2026-09-10T08:00:00+08:00');
    const r = mapMaintenance('planned', [
      record('a', {
        实际开始时间: { value: [String(stamp)] },
        实际结束时间: { value: [String(stamp + 3600000)] },
        维护实施状态: '正常结束',
        '维护实施状态（新）': '工程师确认中',
      }),
    ]).records[0];
    expect(r).toMatchObject({
      done: true,
      date: '2026-09-10',
      status: '工程师确认中',
      planType: 'planned',
    });
    expect(r.tags).toContain('工程师确认中');
    const u = mapMaintenance('unplanned', [
      record('u', {
        计划开始维护时间: null,
        实际开始时间: '2026-09-11',
        维护状态: '进行中',
      }),
    ]).records[0];
    expect(u).toMatchObject({
      date: '2026-09-11',
      running: true,
      done: false,
      planType: 'unplanned',
    });
  });
  it('异常明细包含延期、结束倒置；去重与未知日期不伪造', () => {
    const result = mapMaintenance('planned', [
      record('late', { 维护实施状态: '延期未开始' }),
      record('late'),
      record('reverse', {
        维护实施状态: '正常结束',
        实际开始时间: '2026-09-11',
        实际结束时间: '2026-09-10',
      }),
      record('undated', { 计划开始维护时间: null }),
    ]);
    expect(result.records).toHaveLength(3);
    expect(result.records.filter((r) => r.abnormal)).toHaveLength(2);
    expect(result.records[1].done).toBe(false);
    expect(result.invalid).toBe(1);
  });
  it('超范围日期不抛出，非法日期不修正成有效日期', () => {
    expect(assessmentDate(1e30)).toBeNull();
    expect(assessmentDate('2026-02-30')).toBeNull();
  });
  it('按维护计划归属月份，区分完成、进行中和截止已过；已完成楼栋不展开', () => {
    const range = { start: '2026-12-01', end: '2026-12-31', asOf: '2026-12-25' };
    const day = { 计划开始维护时间: '2026-12-11' };
    const data: MaintenanceResponse = {
      kind: 'planned', status: 'ready', range, syncedAt: '2026-12-25',
      ...mapMaintenance('planned', [
        record('done', { ...day, 楼栋: 'H楼', 维护实施状态: '正常结束' }),
        record('running', { ...day, 楼栋: '110站', 维护实施状态: '进行中', 计划结束维护时间: '2026-12-25 08:30' }),
        record('future', { 计划开始维护时间: '2026-12-31', 计划结束维护时间: '2026-12-31 10:00' }),
        record('old', { 计划开始维护时间: '2026-11-30', 维护实施状态: '' }),
        record('next', { 计划开始维护时间: '2027-01-01', 维护实施状态: '正常结束' }),
      ], range),
    };
    expect(summarizeMonthlyMaintenance(data, '2026-12-25')).toEqual({
      summary: '计划 3 项，已完成 1 项（33.3%），进行中 1 项，未开始 1 项，逾期未完成 1 项',
      rows: [
        { building: 'A楼', text: '计划 1 项，已完成 0 项（0.0%），进行中 0 项，未开始 1 项，逾期未完成 0 项' },
        { building: '110站', text: '计划 1 项，已完成 0 项（0.0%），进行中 1 项，逾期未完成 1 项' },
      ],
    });
  });
  it('无计划、旧快照和无日期记录互不等同，非计划性维护独立统计', () => {
    const range = { start: '2026-09-01', end: '2026-09-30', asOf: '2026-09-10' };
    const empty: MaintenanceResponse = { status: 'empty', range, syncedAt: null, records: [], invalid: 0, kind: 'planned' };
    expect(summarizeMonthlyMaintenance(empty, range.asOf).summary).toBe('本月无维护计划');
    expect(summarizeMonthlyMaintenance({ ...empty, status: 'stale' }, range.asOf)).toEqual({ summary: '数据待核对', rows: [] });
    const invalid = mapMaintenance('planned', [record('unknown', { 计划开始维护时间: null })], range);
    expect(summarizeMonthlyMaintenance({ ...empty, ...invalid }, range.asOf).summary)
      .toBe('另有 1 条记录未计入，归属日期或记录标识待核对');
    const unplanned = mapMaintenance('unplanned', [record('single', {
      计划开始维护时间: null, 实际开始时间: '2026-09-06', 维护状态: '进行中',
    })], range);
    expect(summarizeMonthlyMaintenance({ ...empty, kind: 'unplanned', ...unplanned }, range.asOf).summary)
      .toBe('共 1 项，已完成 0 项，进行中 1 项');
  });
  it('公式占位不算任务，缺楼栋保留总量，四项非计划性维护独立显示', async () => {
    const placeholder = { record_id: 'blank', fields: {
      维护编号: { value: ['自动编号'] }, 维护实施状态: '未开始',
      '维护实施状态（新）': '确认中', 更新时间: Date.parse('2026-12-02T00:00:00Z'),
    } };
    const range = { start: '2026-12-01', end: '2026-12-31', asOf: '2026-12-02' };
    expect(mapMaintenance('planned', [placeholder], range)).toMatchObject({ invalid: 0, records: [] });
    const planned = Array.from({ length: 255 }, (_, i) => record(`p${i}`, {
      楼栋: i < 3 ? '' : 'A楼', 计划开始维护时间: '2026-12-01', 计划结束维护时间: '2026-12-31',
      维护实施状态: i < 8 ? '正常结束' : i < 18 ? '进行中' : '未开始',
    }));
    const unplanned = ['A楼','C楼','D楼','E楼'].map((building, i) => record(`u${i}`, {
      楼栋: building, 计划开始维护时间: '', 实际开始时间: '2026-12-01', 维护状态: '进行中',
    }));
    const fetch = jest.spyOn(bitable, 'fetchBitableRecords').mockImplementation(async (_http, source) =>
      source.tableName === '非计划性维护推进' ? unplanned : [placeholder, ...planned]);
    const snapshot = jest.spyOn(bitable, 'readLatestPersistedBitableRecordSnapshot').mockResolvedValue(null);
    try {
      const service = new MonthlyOperationsMaintenanceService({} as never);
      const card = await service.getMonthlyPatrolProgress(range.asOf);
      expect(card.maintenance.summary).toBe('计划 255 项，已完成 8 项（3.1%），进行中 10 项，未开始 237 项，逾期未完成 0 项；已计入的 3 项楼栋待核对');
      expect(card.maintenance.rows).toEqual([
        { building: 'A楼', text: '计划 252 项，已完成 5 项（2.0%）' },
        { text: '计划 3 项，已完成 3 项（100.0%）' },
      ]);
      expect(card.unplanned.summary).toBe('共 4 项，已完成 0 项，进行中 4 项');
    } finally {
      fetch.mockRestore();
      snapshot.mockRestore();
    }
  });
  it('缺日期不计当月，缺执行状态即使有实际时间也不算完成，同时保留已知逾期数量', () => {
    const range = { start: '2026-12-01', end: '2026-12-31', asOf: '2026-12-25' };
    const result = mapMaintenance('planned', [
      record('undated', { 计划开始维护时间: null }),
      record('unknown', { 计划开始维护时间: '2026-12-01', 计划结束维护时间: '2026-12-10', 维护实施状态: '',
        实际开始时间: '2026-12-02', 实际结束时间: '2026-12-03' }),
      record('late', { 计划开始维护时间: '2026-12-10', 维护实施状态: '延期未开始' }),
      record('next', { 计划开始维护时间: '2027-01-01', 维护实施状态: '' }),
    ], range);
    expect(result.records).toHaveLength(2);
    expect(result.records[0]).toMatchObject({ done: false, running: false });
    const card = summarizeMonthlyMaintenance({ ...result, range, kind: 'planned', status: 'ready', syncedAt: null }, range.asOf);
    expect(card.summary).toBe('计划 2 项，已完成 0 项（0.0%），进行中 0 项，未开始 1 项，逾期未完成 1 项（另 1 项待核对），1 项执行状态待核对；另有 1 条记录未计入，归属日期或记录标识待核对');
    expect(card.rows[0].text).toContain('1 项执行状态待核对');
  });
  it.each(['planned', 'unplanned'] as const)('维护 %s 来源永久挂起时保留另一项，并清理限时计时器', async stalled => {
    jest.useFakeTimers();
    try {
      const service = new MonthlyOperationsMaintenanceService({} as never);
      const get = jest.spyOn(service, 'get').mockImplementation(async (kind) => {
        if (kind === stalled) return new Promise<MaintenanceResponse>(() => {});
        await new Promise<void>(resolve => setTimeout(resolve, 34_999));
        return {
          kind, status: 'empty', records: [], invalid: 0, syncedAt: null,
          range: { start: '2026-12-01', end: '2026-12-31', asOf: '2026-12-25' },
        };
      });
      const progress = service.getMonthlyPatrolProgress('2026-12-25');
      await jest.advanceTimersByTimeAsync(35_000);
      await expect(progress).resolves.toEqual({
        maintenance: { summary: stalled === 'planned' ? '数据待核对' : '本月无维护计划', rows: [] },
        unplanned: { summary: stalled === 'unplanned' ? '数据待核对' : '本月无非计划性维护', rows: [] },
      });
      expect(get.mock.calls).toEqual([
        ['planned', '2026-12-01', '2026-12-31', true],
        ['unplanned', '2026-12-01', '2026-12-31', true],
      ]);
      expect(jest.getTimerCount()).toBe(0);
    } finally {
      jest.useRealTimers();
    }
  });
  it('25 日简报与页面的整月计划均保留月底未开始项，按今日截止的较短区间只看当日之前', async () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-12-25T01:30:00Z'));
    const fetch = jest.spyOn(bitable, 'fetchBitableRecords').mockImplementation(async (_http, source) => {
      if (source.tableName === '非计划性维护推进') return [];
      return [
        record('early', { 计划开始维护时间: '2026-12-04', 维护实施状态: '正常结束' }),
        record('future', { 计划开始维护时间: '2026-12-31', 计划结束维护时间: '2026-12-31 12:00' }),
        record('next-month', { 计划开始维护时间: '2027-01-01', 计划结束维护时间: '2027-01-01 12:00' }),
      ];
    });
    const snapshot = jest.spyOn(bitable, 'readLatestPersistedBitableRecordSnapshot').mockResolvedValue(null);
    try {
      const service = new MonthlyOperationsMaintenanceService({} as never);
      const page = await service.get('planned', '2026-12-01', '2026-12-31');
      expect(page.range.asOf).toBe('2026-12-25');
      expect(page.records.map(item => item.id)).toEqual(['early', 'future']);
      expect(page.records.filter(item => !item.done).map(item => item.id)).toEqual(['future']);
      const card = await service.getMonthlyPatrolProgress('2026-12-25');
      expect(card.maintenance).toMatchObject({
        summary: expect.stringContaining('计划 2 项，已完成 1 项'),
        rows: [{ building: 'A楼', text: '计划 2 项，已完成 1 项（50.0%）' }],
      });
      const current = await service.get('planned', '2026-12-01', '2026-12-25');
      expect(current.records.map(item => item.id)).toEqual(['early']);
      expect(jest.getTimerCount()).toBe(0);
    } finally {
      fetch.mockRestore();
      snapshot.mockRestore();
      jest.useRealTimers();
    }
  });
});
