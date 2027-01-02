jest.mock('../../server/common/feishu/bitable-direct-read', () => ({
  ...jest.requireActual('../../server/common/feishu/bitable-direct-read'),
  fetchBitableRecords: jest.fn(),
  readLatestPersistedBitableRecordSnapshot: jest.fn(),
}));
import {
  fetchBitableRecords,
  readLatestPersistedBitableRecordSnapshot,
} from '../../server/common/feishu/bitable-direct-read';
import {
  MonthlyOperationsAssessmentService,
  ASSESSMENT_SOURCES,
} from '../../server/modules/bitable-sync/monthly-operations-assessment.service';
import { HttpService } from '@nestjs/axios';
import { assessmentScope } from '../../client/src/pages/MonthlyOperations/assessment-model';
describe('智航四源只读边界', () => {
  beforeEach(() => {
    jest.useFakeTimers().setSystemTime(new Date('2026-09-14'));
    jest.mocked(fetchBitableRecords).mockReset().mockResolvedValue([]);
    jest
      .mocked(readLatestPersistedBitableRecordSnapshot)
      .mockReset()
      .mockResolvedValue(null);
  });
  afterEach(() => jest.useRealTimers());
  it('从月初按简报业务日期读取同一智航多维表的三项必要来源', async () => {
    const service = new MonthlyOperationsAssessmentService(new HttpService());
    jest.mocked(fetchBitableRecords).mockImplementation(async (_http, options) => {
      if (options.tableId !== ASSESSMENT_SOURCES.drill.tableId) throw Error('risk offline');
      return [{
        record_id: 'dec', fields: {
          计划ID: 'd', 计划演练时间: '2026-11-28', 演练年份: '2026', 演练月份: 'Dec',
          实施区域: 'C楼', 演练状态: '待评估', 演练场景: '市政断水',
        },
      }];
    });
    const result = await service.getMonthlyPatrolProgress('2026-12-01');
    expect(result.drill).toMatchObject({
      summary: '完成 0/1 项，剩余 1 项',
      rows: [{ building: 'C楼' }],
      drillDetails: { registered: 0, pendingReview: [{ building: 'C楼', title: '市政断水', planId: 'd' }] },
    });
    expect(result.risk).toEqual({ summary: '数据待核对', rows: [] });
    const sources = jest.mocked(fetchBitableRecords).mock.calls.map(([, options]) => options);
    expect(sources.map(s => s.tableId).sort()).toEqual([
      ASSESSMENT_SOURCES.risk.tableId, 'tblNddknaoXp2ASG', ASSESSMENT_SOURCES.drill.tableId,
    ].sort());
    for (const source of sources) expect(source).toMatchObject({
      appToken: 'IrIibPkUOa6udGsMhu2cbOqhnWg', strict: true, allowStale: false,
    });
    expect(sources.find(s => s.tableId === 'tblNddknaoXp2ASG')?.fieldNames)
      .toEqual(expect.arrayContaining(['楼栋', '排查时间', '审核时间']));
    expect(sources.find(s => s.tableId === ASSESSMENT_SOURCES.drill.tableId)?.fieldNames)
      .toEqual(expect.arrayContaining(['实施区域', '演练场景', '演练月份', '演练年份', '计划演练时间', '实际演练时间', '创建时间']));
    expect(readLatestPersistedBitableRecordSnapshot).not.toHaveBeenCalled();
  });
  it('演练读取超时仍返回本期风险核对结果，并且清理两项定时器', async () => {
    const service = new MonthlyOperationsAssessmentService(new HttpService());
    jest.mocked(fetchBitableRecords).mockImplementation(async (_http, source) => {
      if (source.tableId === ASSESSMENT_SOURCES.drill.tableId) return new Promise(() => {});
      if (source.tableId === ASSESSMENT_SOURCES.risk.tableId) {
        await new Promise<void>(resolve => setTimeout(resolve, 34_999));
        return ['A楼', 'B楼', 'C楼', 'D楼', 'E楼'].map(楼栋 => ({
          record_id: 楼栋,
          fields: { 楼栋, 审核截止时间: '2026-11-30', 应完成条目: 2, 排查完成数量: 0, 审核完成数量: 0 },
        }));
      }
      return ['A楼', 'B楼', 'C楼', 'D楼', 'E楼'].flatMap(楼栋 =>
        [1, 2].map(i => ({ record_id: 楼栋 + i, fields: { 楼栋, 风险编号: String(i) } })));
    });
    const task = service.getMonthlyPatrolProgress('2026-11-30');
    await jest.advanceTimersByTimeAsync(35_001);
    const result = await task;
    expect(result.drill).toEqual({ summary: '数据待核对', rows: [] });
    expect(result.risk.rows).toHaveLength(5);
    expect(result.risk.summary).toBe('未排查 10 项，待审核 0 项');
    expect(jest.getTimerCount()).toBe(0);
  });
  it('月度演练下钻按演练年月筛选，联合计划可在每个实施楼栋查看', async () => {
    jest.setSystemTime(new Date('2026-12-25T01:30:00Z'));
    const service = new MonthlyOperationsAssessmentService(new HttpService());
    jest.mocked(fetchBitableRecords).mockResolvedValue([
      { record_id: 'joint', fields: {
        计划ID: 'joint', 演练年份: '2026年', 演练月份: 'Dec', 计划演练时间: '2026-11-28',
        实施区域: 'A楼、Ｂ楼', 演练状态: '待评估',
      } },
      { record_id: 'other-month', fields: {
        计划ID: 'other-month', 演练年份: '2027', 演练月份: '01', 计划演练时间: '2026-12-12',
        实施区域: 'B楼', 演练状态: '未开始',
      } },
      { record_id: 'future', fields: {
        计划ID: 'future', 演练年份: '2026', 演练月份: '12', 计划演练时间: '2026-12-31',
        实施区域: 'B楼', 演练状态: '未开始',
      } },
      { record_id: 'stopped', fields: {
        计划ID: 'stopped', 演练年份: '2026', 演练月份: '12', 计划演练时间: '2026-12-18',
        实施区域: 'B楼', 演练状态: '未开始', 执行状态: '已终止',
      } },
      ...['已完成', '待评估'].map((演练状态, index) => ({
        record_id: 'ambiguous-' + index, fields: {
          计划ID: 'ambiguous', 演练年份: '2026', 演练月份: '12', 计划演练时间: '2026-12-25',
          实施区域: 'B楼', 演练状态, 最后更新: '2026-12-25',
        },
      })),
    ]);
    const data = await service.get('drill', '2026-12-01', '2026-12-31');
    expect(data.range.asOf).toBe('2026-12-25');
    expect(data.dataIncomplete).toBe(true);
    expect(data.records.map(row => row.id).sort()).toEqual(['future', 'joint']);
    expect(assessmentScope(data.records, 'A楼').map(row => row.id)).toEqual(['joint']);
    expect(assessmentScope(data.records, 'B楼').map(row => row.id).sort()).toEqual(['future', 'joint']);
    expect(assessmentScope(data.records, 'C楼')).toHaveLength(0);
    const shorter = await service.get('drill', '2026-12-01', '2026-12-25');
    expect(shorter.records.some(row => row.id === 'stopped')).toBe(true);
    expect(shorter.records.some(row => row.id === 'future')).toBe(false);
  });
  it('仅整月保留未排期的计划，按日筛选不沿用整张源表的日期问题数', async () => {
    jest.setSystemTime(new Date('2026-12-25T01:30:00Z'));
    const service = new MonthlyOperationsAssessmentService(new HttpService());
    const row = (id: string, month: string, time?: string) => ({ record_id: id, fields: {
      计划ID: id, 演练年份: '2026', 演练月份: month, 计划演练时间: time, 实施区域: 'B楼', 演练状态: '待演练',
    } });
    jest.mocked(fetchBitableRecords).mockResolvedValue([
      row('unscheduled', 'Dec'), row('bad-current', 'Dec', '2026-12-32'),
      row('scheduled', 'Dec', '2026-12-15'), row('bad-other', 'Nov', '2026-11-31'),
    ]);
    const data = await service.get('drill', '2026-12-01', '2026-12-31');
    expect(data.invalid).toBe(1);
    expect(data.dataIncomplete).toBeUndefined();
    expect(data.records.map(row => [row.id, row.drillDateIssue])).toEqual([
      ['unscheduled', 'unscheduled'], ['bad-current', 'invalid'], ['scheduled', undefined],
    ]);
    const shorter = await service.get('drill', '2026-12-01', '2026-12-25');
    expect(shorter.invalid).toBe(0);
    expect(shorter.records.map(row => row.id)).toEqual(['scheduled']);
  });
  it('其他三表固定投影，巡检全字段只映射业务明细；人员账号附件不会进入响应', async () => {
    const service = new MonthlyOperationsAssessmentService(new HttpService());
    for (const kind of Object.keys(ASSESSMENT_SOURCES)) {
      expect(await service.get(kind, '2026-09-01', '2026-09-30')).toMatchObject(
        { kind, status: 'empty', records: [] },
      );
      const options = jest.mocked(fetchBitableRecords).mock.calls.at(-1)![1];
      if (kind === 'inspection') expect(options.fieldNames).toBeUndefined();
      expect(options.fieldNames?.join() ?? '').not.toMatch(
        /账号|人员|负责人|主管|附件|创建人/,
      );
      expect(options).toMatchObject({ allowStale: true, strict: true });
    }
    jest.mocked(fetchBitableRecords).mockResolvedValue([
      {
        record_id: '1',
        fields: {
          事件ID: 'x',
          发生时间: '2026-08-31',
          创建人: 'private',
          事件标题: 'out',
        },
      },
      {
        record_id: '2',
        fields: {
          事件ID: 'y',
          发生时间: '2026-09-01',
          事件标题: 'in',
          创建人: 'private',
        },
      },
    ]);
    const data = await service.get('event', '2026-09-01', '2026-09-30');
    expect(data.records.map((r) => r.id)).toEqual(['2']);
    expect(JSON.stringify(data)).not.toContain('private');
    jest.mocked(fetchBitableRecords).mockResolvedValue([
      {
        record_id: 'inspection',
        fields: {
          自动编码: 'I-1',
          工单名称: 'C楼巡检',
          楼栋: 'C楼',
          计划区间: '2026/09/02 08:00-2026/09/02 20:00',
          异常标: '异常',
          异常描述: '冷机压力偏高',
          创建人: 'private',
          附件: 'private',
        },
      },
    ]);
    const inspection = await service.get(
      'inspection',
      '2026-09-01',
      '2026-09-30',
    );
    expect(inspection.records[0].detail).toContainEqual({
      label: '异常原因',
      value: '异常描述：冷机压力偏高',
    });
    expect(JSON.stringify(inspection)).not.toContain('private');
  });
  it('越权种类和无效周期联网前拒绝', async () => {
    const service = new MonthlyOperationsAssessmentService(new HttpService());
    await expect(
      service.get('__proto__', '2026-09-01', '2026-09-30'),
    ).rejects.toThrow();
    await expect(service.get('event', 'bad', '2026-09-30')).rejects.toThrow();
    expect(fetchBitableRecords).not.toHaveBeenCalled();
  });
  it('汇总为空或排查明细失败时仍保留 OPEN 风险清单', async () => {
    jest.mocked(fetchBitableRecords).mockImplementation(async (_http, options) => {
      if (options.tableId === 'tblviRG8ZDfY7AnF')
        return [{ record_id: 'open-1', fields: {
          楼栋名称: '南通A楼', 风险项编号: 'JS-JZ-FS-3', 风险等级: '低',
          检查项_描述: '检查消防通道',
        } }];
      if (options.tableId === 'tblNddknaoXp2ASG') throw Error('inspection unavailable');
      return [];
    });
    const data = await new MonthlyOperationsAssessmentService(new HttpService()).get(
      'risk', '2026-09-01', '2026-09-30',
    );
    expect(data.records).toEqual([]);
    expect(data.openRisks).toMatchObject([{
      building: 'A楼', code: 'JS-JZ-FS-3', inspectionStatus: '排查记录暂不可用',
    }]);
    expect(data.openRiskStatus).toMatchObject({ status: 'stale' });
  });
  it('旧快照立即返回，手动刷新等待真实读取，失败保留快照', async () => {
    jest.mocked(readLatestPersistedBitableRecordSnapshot).mockResolvedValue({
      fetchedAt: Date.now() - 3600000,
      records: [],
    } as never);
    const service = new MonthlyOperationsAssessmentService(new HttpService());
    expect(await service.get('risk', '2026-09-01', '2026-09-30')).toMatchObject(
      { status: 'stale', message: '后台更新中' },
    );
    await service.get('risk', '2026-09-01', '2026-09-30', true);
    expect(
      jest.mocked(fetchBitableRecords).mock.calls.at(-1)![1],
    ).toMatchObject({ allowStale: false, forceRefresh: true });
    jest.mocked(fetchBitableRecords).mockRejectedValue(Error('network'));
    expect(
      await service.get('risk', '2026-09-01', '2026-09-30', true),
    ).toMatchObject({ status: 'stale', message: '更新失败，显示上次成功数据' });
  });
  it('超时明确错误并清理定时器，不伪造成功', async () => {
    jest
      .mocked(fetchBitableRecords)
      .mockImplementation(() => new Promise(() => {}));
    const task = new MonthlyOperationsAssessmentService(new HttpService()).get(
      'inspection',
      '2026-09-01',
      '2026-09-30',
    );
    await jest.advanceTimersByTimeAsync(35001);
    expect(await task).toMatchObject({ status: 'error', records: [] });
    expect(jest.getTimerCount()).toBe(0);
  });
});
