jest.mock('../../common/feishu/bitable-direct-read', () => ({
  ...jest.requireActual('../../common/feishu/bitable-direct-read'),
  fetchBitableRecords: jest.fn(),
  getTenantAccessToken: jest.fn().mockResolvedValue('fixture-token'),
  invalidateBitableRecordCache: jest.fn(),
  readLatestPersistedBitableRecordSnapshot: jest.fn(),
  resolveBitableAppToken: jest.fn(),
}));

jest.mock('../../common/feishu/leave-approval-source', () => ({
  ...jest.requireActual('../../common/feishu/leave-approval-source'),
  fetchLeaveApprovalSnapshot: jest.fn(),
  enrichScheduleRecordsWithLeaveApproval: jest.fn(),
}));

import type { HttpService } from '@nestjs/axios';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BitableRecordItem } from '../../common/feishu/bitable-direct-read';
import {
  fetchBitableRecords,
  readLatestPersistedBitableRecordSnapshot,
  resolveBitableAppToken,
} from '../../common/feishu/bitable-direct-read';
import {
  enrichScheduleRecordsWithLeaveApproval,
  fetchLeaveApprovalSnapshot,
  SYSTEM_APPROVED_LEAVE_STAFF_FIELD,
  SYSTEM_APPROVED_SUBSTITUTE_STAFF_FIELD,
  SYSTEM_LEAVE_APPROVAL_VERIFIED_FIELD,
} from '../../common/feishu/leave-approval-source';
import { TodayOperationsKpiService } from './today-operations-kpi.service';
import { applyPatrolFacilityCorrection, DAILY_ENERGY_CATEGORIES, readPatrolFacilityCorrections } from './patrol-facility-corrections';
import { mapMonthlyEnergy, mapMonthlyWater } from './monthly-operations-resources.model';

const mockedFetch = jest.mocked(fetchBitableRecords);
const mockedPersistedSnapshot = jest.mocked(
  readLatestPersistedBitableRecordSnapshot,
);
const mockedResolve = jest.mocked(resolveBitableAppToken);
const mockedFetchLeaveApprovalSnapshot = jest.mocked(
  fetchLeaveApprovalSnapshot,
);
const mockedEnrichScheduleRecordsWithLeaveApproval = jest.mocked(
  enrichScheduleRecordsWithLeaveApproval,
);
const httpService = {} as HttpService;
const buildings = ['A楼', 'B楼', 'C楼', 'D楼', 'E楼'] as const;

function record(
  recordId: string,
  fields: Record<string, unknown>,
): BitableRecordItem {
  return { record_id: recordId, fields };
}

function formulaNumber(value: number): Record<string, unknown> {
  return { type: 2, value: [value] };
}

function staffNames(value: unknown): string[] {
  return String(value ?? '')
    .split(/[\s、,，;；/]+/)
    .map((name) => name.trim())
    .filter(Boolean);
}

function datedBuildingRows(
  prefix: string,
  fieldName: string,
  currentValues: number[],
  previousValues: number[],
  dateField = '日期',
  baselineValues?: number[],
): BitableRecordItem[] {
  return [
    ...buildings.map((building, index) =>
      record(`${prefix}-current-${building}`, {
        楼栋: building,
        [dateField]: Date.parse('2026-07-19T00:00:00+08:00'),
        [fieldName]: formulaNumber(currentValues[index]),
      }),
    ),
    ...buildings.map((building, index) =>
      record(`${prefix}-previous-${building}`, {
        楼栋: building,
        [dateField]: Date.parse('2026-07-18T00:00:00+08:00'),
        [fieldName]: formulaNumber(previousValues[index]),
      }),
    ),
    ...(baselineValues || []).map((value, index) =>
      record(`${prefix}-baseline-${buildings[index]}`, {
        楼栋: buildings[index],
        [dateField]: Date.parse('2026-07-17T00:00:00+08:00'),
        [fieldName]: formulaNumber(value),
      }),
    ),
  ];
}

const sourceRecords: Record<string, BitableRecordItem[]> = {
  tblQUF2CepuzSeAl: [
    record('safety', {
      起始日期: Date.parse('2018-10-26T00:00:00+08:00'),
      安全运行天数: formulaNumber(2824),
    }),
  ],
  tblRV9KeWFh9xCkm: [
    record('today-long-white-a', {
      排班日期: Date.parse('2026-07-20T00:00:00+08:00'),
      机楼: 'A楼',
      班组: '长白',
      班次: '白班',
      '值班人员（实际）程序修改': '张三、李四、周九、重复人、替班甲、缺岗甲',
      请假人员: '李四',
      '请假人员(辅助)': '李四',
      替班人员: '替班乙',
      缺岗替班人员: '缺岗乙',
      差旅人员: '张三',
      员工工号: '1001',
      联系电话: '13800000000',
    }),
    record('today-long-white-b', {
      排班日期: Date.parse('2026-07-20T00:00:00+08:00'),
      机楼: 'B楼',
      班组: '长白',
      班次: '白班',
      '值班人员（实际）程序修改': '重复人、孙七、替班乙、缺岗乙',
    }),
    ...['H楼', 'C楼', 'D楼', 'E楼'].map((building) =>
      record(`today-long-white-coverage-${building}`, {
        排班日期: Date.parse('2026-07-20T00:00:00+08:00'),
        机楼: building,
        班组: '长白',
        班次: '白班',
        请假人员: `仅覆盖-${building}`,
        '请假人员(辅助)': `仅覆盖-${building}`,
      }),
    ),
    record('yesterday-long-white', {
      排班日期: Date.parse('2026-07-19T00:00:00+08:00'),
      机楼: 'C楼',
      班组: '长白',
      班次: '白班',
      '值班人员（实际）程序修改': '昨日人员',
    }),
    record('today-shift-team', {
      排班日期: Date.parse('2026-07-20T00:00:00+08:00'),
      机楼: 'D楼',
      班组: 'A班',
      班次: '白班',
      '值班人员（实际）程序修改': '倒班人员',
    }),
    record('today-night-shift', {
      排班日期: Date.parse('2026-07-20T00:00:00+08:00'),
      机楼: 'E楼',
      班组: '长白',
      班次: '夜班',
      '值班人员（实际）程序修改': '夜班人员',
    }),
    ...['H楼', 'A楼', 'B楼', 'C楼', 'D楼'].map((building) =>
      record(`today-night-coverage-${building}`, {
        排班日期: Date.parse('2026-07-20T00:00:00+08:00'),
        机楼: building,
        班组: 'B班',
        班次: '夜班',
        请假人员: `夜班仅覆盖-${building}`,
        '请假人员(辅助)': `夜班仅覆盖-${building}`,
      }),
    ),
  ],
  tblqSskJvBnx9UJj: datedBuildingRows(
    'pue',
    'PUE',
    [1.2, 1.3, 1.4, 9.9, 19.9],
    [1.1, 1.2, 1.3, 8.8, 18.8],
    '日期',
    [1.0, 1.1, 1.2, 7.7, 17.7],
  ).map((item) => ({
    ...item,
    fields: { ...item.fields, 汇总分类: 'PUE' },
  })),
  tblBgaPzuVj7V9Q6: datedBuildingRows(
    'it-load',
    'IT负载率',
    [0.6, 0.62, 0.64, 0.4, 0.3],
    [0.58, 0.6, 0.62, 0.38, 0.28],
  ).map((item) => ({
    ...item,
    fields: {
      ...item.fields,
      园区IT负载率: formulaNumber(
        String(item.record_id).includes('current') ? 0.512 : 0.5,
      ),
    },
  })),
  tblf1YG2l2BDqcjV: datedBuildingRows(
    'electricity',
    '用电量',
    [200_000, 200_000, 200_000, 200_000, 200_000],
    [190_000, 190_000, 190_000, 190_000, 190_000],
    '日期',
    [180_000, 180_000, 180_000, 180_000, 180_000],
  ).map((item) => ({
    ...item,
    fields: { ...item.fields, 项目: '变压器总进线' },
  })),
  tblz4TkZqrUJB90y: datedBuildingRows(
    'water',
    '当日耗水总量（实际）',
    [300, 300, 300, 300, 300],
    [280, 280, 280, 280, 280],
    '执行日期',
    [260, 260, 260, 260, 260],
  ).map((item) => ({
    ...item,
    fields: { ...item.fields, 类型: '水耗', 频次: '日' },
  })),
};

describe('TodayOperationsKpiService', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest.useFakeTimers().setSystemTime(new Date('2026-07-20T04:00:00.000Z'));
    mockedResolve.mockImplementation(
      async (_httpService, options) => options.appToken || 'resolved-wiki-app',
    );
    mockedPersistedSnapshot.mockResolvedValue(null);
    mockedFetchLeaveApprovalSnapshot.mockResolvedValue({
      verified: true,
      requests: [],
    });
    mockedEnrichScheduleRecordsWithLeaveApproval.mockImplementation(
      (records, snapshot) =>
        records.map((item) => {
          const fields = item.fields ?? {};
          const rawLeaveStaff = staffNames(fields['请假人员']);
          const helperStaff = new Set(staffNames(fields['请假人员(辅助)']));
          const approvedLeaveStaff = snapshot.verified
            ? rawLeaveStaff.filter((name) => helperStaff.has(name))
            : [];
          const approvedSubstituteStaff =
            approvedLeaveStaff.length > 0 &&
            approvedLeaveStaff.length === rawLeaveStaff.length
              ? staffNames(fields['替班人员'])
              : [];
          return {
            ...item,
            fields: {
              ...fields,
              [SYSTEM_LEAVE_APPROVAL_VERIFIED_FIELD]: snapshot.verified,
              [SYSTEM_APPROVED_LEAVE_STAFF_FIELD]: approvedLeaveStaff,
              [SYSTEM_APPROVED_SUBSTITUTE_STAFF_FIELD]: approvedSubstituteStaff,
            },
          };
        }),
    );
    mockedFetch.mockImplementation(async (_httpService, options) => {
      const rows = sourceRecords[options.tableId];
      if (!rows) throw new Error(`Unexpected source ${options.tableId}`);
      return rows;
    });
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it.each([
    ['already-corrected', 'A楼', 1.125], ['lost-write-receipt', 'D楼', 1.5],
    ['partial-retry', 'E楼', 1.7], ['lower-bound', 'E楼', 1.1], ['lower-bound', 'A楼', 1],
    ['duplicate', 'A楼', 1.125], ['missing-category', 'A楼', 1.125],
    ['invalid-prior', 'E楼', 1.05], ['invalid-prior', 'D楼', 1.6],
    ['invalid-prior', 'E楼', 1.70001], ['invalid-prior', 'D楼', 0],
    ['missing-prior', 'E楼', 1.3], ['changed-raw', 'E楼', 1.3],
  ] as const)('handles %s for the whole building day in %s with prior PUE %p', async (caseName, building, priorPue) => {
    const directory = await mkdtemp(join(tmpdir(), 'nt-facility-test-'));
    const original = process.env.DUTY_DAILY_REPORT_STATE_DIR;
    process.env.DUTY_DAILY_REPORT_STATE_DIR = directory;
    const date = '2026-11-19', prior = '2026-11-18';
    const timestamp = (day: string) => Date.parse(`${day}T00:00:00+08:00`);
    const pueField = 'PUE（数值）', numberField = '数值（3位小数点）-可编辑';
    const summary = (id: string, day: string, category: string, raw: number, metric: number, pue: number) => record(id, {
      日期: timestamp(day), 楼栋: building, 类型: '总览指标', 汇总分类: category, PUE: formulaNumber(raw),
      [pueField]: pue, [numberField]: metric,
      ...(category === '总用电量' ? { 总用电量数值: metric } : {}),
    });
    const same = caseName === 'already-corrected';
    const table = [
      summary('today-pue', date, 'PUE', 0.056, same ? priorPue : 0.056, same ? priorPue : 0.056),
      summary('today-power', date, '总用电量', 0.056, same ? 250933.6 : 249300, same ? priorPue : 0.056),
      summary('prior-pue', prior, 'PUE', priorPue === 0 ? 1.2 : 0.073, priorPue, priorPue),
      summary('prior-power', prior, '总用电量', 0.073, 250933.6, priorPue),
      ...(caseName === 'duplicate' ? [summary('duplicate', date, 'PUE', 0.056, 0.056, 0.056)] : []),
      ...DAILY_ENERGY_CATEGORIES.slice(2).flatMap((category, index) => [
        summary(`prior-extra-${index}`, prior, category, 0.073, 100, priorPue),
        ...(caseName === 'missing-category' && index === 0 ? [] : [summary(`today-extra-${index}`, date, category, 0.056, 100, priorPue)]),
      ]),
    ];
    if (caseName === 'missing-prior') {
      table[2].fields!['日期'] = timestamp('2026-11-17');
    }
    if (caseName === 'changed-raw') table[0].fields!.PUE = formulaNumber(1.4);
    const power = [record('power-current', { 日期: timestamp(date), 楼栋: building, 项目: '变压器总进线', 用电量: 248512 }),
      record('power-prior', { 日期: timestamp(prior), 楼栋: building, 项目: '变压器总进线', 用电量: 250688 })];
    const water = [record('water-current', { 执行日期: timestamp(date), 楼栋: building, 类型: '水耗', 频次: '日', 当日耗水总量: 310, '当日耗水总量（实际）': 310 }),
      record('water-prior', { 执行日期: timestamp(prior), 楼栋: building, 类型: '水耗', 频次: '日', 当日耗水总量: 334, '当日耗水总量（实际）': 334, 东区耗水量: 100, 西区耗水量: 234, WUE: 1.25 })];
    const outside = record('outside', { ...table[0].fields, 楼栋: 'B楼' });
    mockedFetch.mockImplementation(async (_http, { tableId }) => tableId === 'tblf1YG2l2BDqcjV' ? power : tableId === 'tblz4TkZqrUJB90y' ? water : [...table, outside]);
    const post = jest.fn(async (_url: string, { records }: { records: Array<{ record_id: string; fields: Record<string, unknown> }> }) => {
      const writes = caseName === 'partial-retry' && post.mock.calls.length === 1 ? records.slice(0, 1) : records;
      for (const update of writes) Object.assign(table.find((row) => row.record_id === update.record_id)!.fields!, update.fields);
      throw new Error('lost response');
    });
    const service = new TodayOperationsKpiService({ axiosRef: { post } } as unknown as HttpService);
    const correct = () => service.correctPatrolFacility(date, building, 0.056);
    try {
      if (['duplicate', 'missing-category', 'invalid-prior', 'missing-prior', 'changed-raw'].includes(caseName)) {
        await expect(correct()).rejects.toThrow();
        expect(post).not.toHaveBeenCalled();
        expect((await readPatrolFacilityCorrections(date, date)).size).toBe(0);
        return;
      }
      if (caseName === 'partial-retry') {
        await expect(correct()).rejects.toThrow('未全部核实');
        expect((await readPatrolFacilityCorrections(date, date)).size).toBe(0);
      }
      await expect(correct()).resolves.toBe(priorPue);
      await expect(correct()).resolves.toBe(priorPue);
      expect(post).toHaveBeenCalledTimes(same ? 0 : caseName === 'partial-retry' ? 2 : 1);
      if (!same) {
        const [url, data] = post.mock.calls[0];
        expect(url).toMatch(/\/records\/batch_update$/);
        expect(data.records.map((row) => row.record_id)).toEqual(['today-pue', 'today-power']);
        expect(data.records[1].fields).toEqual({ [numberField]: 250933.6, [pueField]: priorPue, 总用电量数值: 250933.6 });
      }
      const saved = await readPatrolFacilityCorrections(date, date);
      expect(saved.get(`${date}:${building}`)).toMatchObject({ pue: priorPue, electricity: 250688, water: { 当日耗水总量: 334, 东区耗水量: 100, 西区耗水量: 234, WUE: 1.25 } });
      expect(Object.keys(saved.get(`${date}:${building}`)!.energy)).toHaveLength(8);
      expect(applyPatrolFacilityCorrection(power, 'electricity', saved)[0].fields?.['用电量']).toBe(250688);
      const correctedWater = applyPatrolFacilityCorrection(water, 'water', saved);
      expect(correctedWater[0].fields?.['当日耗水总量（实际）']).toBe(334);
      expect(mapMonthlyWater(correctedWater, date, date).find((row) => row.building === building))
        .toMatchObject({ water: 334, waterEast: 100, waterWest: 234, wue: 1.25 });
      const correctedEnergy = applyPatrolFacilityCorrection(table, 'energy', saved);
      expect(mapMonthlyEnergy(correctedEnergy, date, date).find((row) => row.building === building))
        .toMatchObject({ pue: priorPue, total: 250933.6, it: 100, cooling: 100, terminal: 100, auxiliary: 100 });
      const laterRecord = record('later-record', { ...table[1].fields, '数值（3位小数点）': 42 });
      expect(applyPatrolFacilityCorrection([laterRecord], 'energy', saved)[0]).toBe(laterRecord);
      expect(table[0].fields?.['PUE']).toEqual(formulaNumber(0.056));
      expect(outside.fields?.[pueField]).toBe(same ? priorPue : 0.056);
      table[1].fields![numberField] = 7;
      await expect(correct()).rejects.toThrow('已修正的整栋日报发生变化');
      expect(post).toHaveBeenCalledTimes(same ? 0 : caseName === 'partial-retry' ? 2 : 1);
    } finally {
      if (original === undefined) delete process.env.DUTY_DAILY_REPORT_STATE_DIR;
      else process.env.DUTY_DAILY_REPORT_STATE_DIR = original;
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('blocks correction requests for normal readings before fetching or writing data', async () => {
    const service = new TodayOperationsKpiService(httpService);
    for (const [building, raw] of [['A楼', 1], ['D楼', 1.5], ['E楼', 1.1], ['E楼', 1.6], ['E楼', 1.7]] as const) {
      await expect(service.correctPatrolFacility('2026-11-19', building, raw)).rejects.toThrow('PUE 修正条件无效');
    }
    expect(mockedFetch).not.toHaveBeenCalled();
  });

  it('retains partial PUE days and sub-mill precision without requiring A-C coverage in the scan', async () => {
    mockedFetch.mockImplementation(async (_http, options) => {
      if (options.tableId !== 'tblqSskJvBnx9UJj') return sourceRecords[options.tableId];
      expect(options.viewId).toBeUndefined();
      return [record('e-only', { 日期: Date.parse('2026-07-19T00:00:00+08:00'), 楼栋: 'E楼',
        汇总分类: 'PUE', PUE: formulaNumber(1.70001), 'PUE（数值）': 1.2 })];
    });
    const scan = await new TodayOperationsKpiService(httpService).getKpisForAnomalyScan('2026-07-20');
    expect(scan.details.buildingMetrics?.averagePue).toMatchObject({
      includedBuildings: [...buildings], date: '2026-07-19',
      history: [{ date: '2026-07-19', rows: [{ building: 'E楼', value: 1.70001, comparisonValue: 1.2 }] }],
    });
    expect(scan.details.buildingMetrics?.averagePue.rows[3].value).toBeNull();
  });

  it('returns no invented PUE readings when the table has none and keeps the rest of the scan', async () => {
    mockedFetch.mockImplementation(async (_http, options) =>
      options.tableId === 'tblqSskJvBnx9UJj' ? [] : sourceRecords[options.tableId]);
    const scan = await new TodayOperationsKpiService(httpService).getKpisForAnomalyScan('2026-07-20');
    expect(scan.details.buildingMetrics?.averagePue.history).toEqual([]);
    expect(scan.details.buildingMetrics?.averagePue.rows.every((row) => row.value === null)).toBe(true);
    expect(scan.details.buildingMetrics?.waterTons.history?.length).toBeGreaterThan(0);
    expect(scan.details.buildingMetrics?.electricityKwh.history?.length).toBeGreaterThan(0);
  });

  it('keeps four complete periods for anomaly scans when today already has data', async () => {
    const dateFields: Record<string, string> = {
      tblqSskJvBnx9UJj: '日期',
      tblf1YG2l2BDqcjV: '日期',
      tblz4TkZqrUJB90y: '执行日期',
    };
    mockedFetch.mockImplementation(async (_httpService, options) => {
      const rows = sourceRecords[options.tableId];
      if (!rows) throw new Error(`Unexpected source ${options.tableId}`);
      const dateField = dateFields[options.tableId];
      if (!dateField) return rows;
      return [
        ...rows
          .filter((item) => item.record_id?.includes('-current-'))
          .map((item) => record(`today-${item.record_id}`, {
            ...item.fields,
            [dateField]: Date.parse('2026-07-20T00:00:00+08:00'),
          })),
        ...rows,
      ];
    });
    const service = new TodayOperationsKpiService(httpService);

    const scan = await service.getKpisForAnomalyScan();
    const page = await service.getKpis();

    for (const metric of ['averagePue', 'electricityKwh', 'waterTons'] as const) {
      expect(scan.details.buildingMetrics[metric].history.map(({ date }) => date)).toEqual([
        '2026-07-20', '2026-07-19', '2026-07-18', '2026-07-17',
      ]);
      expect(page.details.buildingMetrics[metric].history).toHaveLength(3);
    }
  });

  it('anchors a backfilled anomaly scan to its patrol business date', async () => {
    const service = new TodayOperationsKpiService(httpService);

    const result = await service.getKpisForAnomalyScan('2026-07-19');

    expect(result.metrics.safeOperationDays.date).toBe('2026-07-19');
  });

  it('displays the corrected PUE while retaining the measured value for the patrol scan', async () => {
    mockedFetch.mockImplementation(async (_http, { tableId }) => sourceRecords[tableId].map((item) =>
      tableId === 'tblqSskJvBnx9UJj' && item.fields?.['楼栋'] === 'A楼'
        ? { ...item, fields: { ...item.fields, PUE: formulaNumber(0.056), 'PUE（数值）': 1.125 } }
        : item,
    ));
    const service = new TodayOperationsKpiService(httpService);
    const page = await service.getKpis();
    const scan = await service.getKpisForAnomalyScan('2026-07-20');
    expect(page.details.buildingMetrics.averagePue.history[0].rows[0]).toEqual({ building: 'A楼', value: 1.125 });
    expect(scan.details.buildingMetrics.averagePue.history[0].rows[0]).toEqual({ building: 'A楼', value: 0.056, comparisonValue: 1.125 });
  });

  it('maps all six registered sources using the latest two complete business dates', async () => {
    const service = new TodayOperationsKpiService(httpService);

    const result = await service.getKpis();

    expect(result).toMatchObject({
      sourceStatus: 'fresh',
      syncedAt: '2026-07-20T04:00:00.000Z',
      metrics: {
        safeOperationDays: {
          value: 2824,
          previousValue: null,
          date: '2026-07-20',
        },
        onDutyPeople: {
          value: 8,
          previousValue: null,
          date: '2026-07-20',
        },
        averagePue: {
          value: 1.3,
          previousValue: 1.2,
          date: '2026-07-19',
        },
        itLoadRate: {
          value: 51.2,
          previousValue: 50,
          date: '2026-07-19',
        },
        electricityKwh: {
          value: 1_000_000,
          previousValue: 950_000,
          date: '2026-07-19',
        },
        waterTons: {
          value: 1500,
          previousValue: 1400,
          date: '2026-07-19',
        },
      },
      details: {
        onDutyPeople: {
          scope: 'daily_shifts',
          date: '2026-07-20',
          total: 8,
          whiteShiftTotal: 8,
          nightShiftTotal: 1,
        },
        buildingMetrics: {
          averagePue: {
            date: '2026-07-19',
            previousDate: '2026-07-18',
            includedBuildings: ['A楼', 'B楼', 'C楼'],
            rows: [
              { building: 'A楼', value: 1.2, previousValue: 1.1 },
              { building: 'B楼', value: 1.3, previousValue: 1.2 },
              { building: 'C楼', value: 1.4, previousValue: 1.3 },
              { building: 'D楼', value: 9.9, previousValue: 8.8 },
              { building: 'E楼', value: 19.9, previousValue: 18.8 },
            ],
          },
          electricityKwh: {
            date: '2026-07-19',
            previousDate: '2026-07-18',
            includedBuildings: ['A楼', 'B楼', 'C楼', 'D楼', 'E楼'],
            rows: buildings.map((building) => ({
              building,
              value: 200_000,
              previousValue: 190_000,
            })),
          },
          waterTons: {
            date: '2026-07-19',
            previousDate: '2026-07-18',
            includedBuildings: ['A楼', 'B楼', 'C楼', 'D楼', 'E楼'],
            rows: buildings.map((building) => ({
              building,
              value: 300,
              previousValue: 280,
            })),
          },
        },
      },
    });
    expect(result.details.onDutyPeople.buildings).toBe(
      result.details.onDutyPeople.shifts.white.buildings,
    );
    expect(
      (result.details.buildingMetrics?.averagePue as any).history,
    ).toEqual([
      {
        date: '2026-07-19',
        rows: [
          { building: 'A楼', value: 1.2 },
          { building: 'B楼', value: 1.3 },
          { building: 'C楼', value: 1.4 },
        ],
      },
      {
        date: '2026-07-18',
        rows: [
          { building: 'A楼', value: 1.1 },
          { building: 'B楼', value: 1.2 },
          { building: 'C楼', value: 1.3 },
        ],
      },
      {
        date: '2026-07-17',
        rows: [
          { building: 'A楼', value: 1 },
          { building: 'B楼', value: 1.1 },
          { building: 'C楼', value: 1.2 },
        ],
      },
    ]);

    expect(mockedFetch).toHaveBeenCalledTimes(6);
    expect(mockedFetchLeaveApprovalSnapshot).toHaveBeenCalledWith(httpService, {
      forceRefresh: false,
    });
    expect(mockedEnrichScheduleRecordsWithLeaveApproval).toHaveBeenCalledWith(
      sourceRecords.tblRV9KeWFh9xCkm,
      expect.objectContaining({ verified: true }),
    );
    expect(
      mockedFetch.mock.calls.every(
        ([, options]) => options.forceRefresh === false,
      ),
    ).toBe(true);
    expect(mockedFetch).toHaveBeenCalledWith(
      httpService,
      expect.objectContaining({
        tableId: 'tblRV9KeWFh9xCkm',
        viewId: 'vew6jLlGzq',
        fieldNames: undefined,
      }),
    );
    expect(mockedFetch).toHaveBeenCalledWith(
      httpService,
      expect.objectContaining({
        tableId: 'tblf1YG2l2BDqcjV',
        filter: expect.objectContaining({
          conditions: expect.arrayContaining([
            expect.objectContaining({
              field_name: '项目',
              value: ['变压器总进线'],
            }),
          ]),
        }),
      }),
    );
  });

  it('computes average PUE from A-C without requiring D or E rows', async () => {
    mockedFetch.mockImplementation(async (_httpService, options) => {
      const rows = sourceRecords[options.tableId];
      if (!rows) throw new Error(`Unexpected source ${options.tableId}`);
      if (options.tableId !== 'tblqSskJvBnx9UJj') return rows;
      return rows.filter((item) =>
        ['A楼', 'B楼', 'C楼'].includes(String(item.fields?.['楼栋'] ?? '')),
      );
    });
    const service = new TodayOperationsKpiService(httpService);

    const result = await service.getKpis();

    expect(result.metrics.averagePue).toEqual({
      value: 1.3,
      previousValue: 1.2,
      date: '2026-07-19',
    });
    expect(result.details.buildingMetrics.averagePue).toMatchObject({
      date: '2026-07-19',
      previousDate: '2026-07-18',
      includedBuildings: ['A楼', 'B楼', 'C楼'],
      rows: [
        { building: 'A楼', value: 1.2, previousValue: 1.1 },
        { building: 'B楼', value: 1.3, previousValue: 1.2 },
        { building: 'C楼', value: 1.4, previousValue: 1.3 },
        { building: 'D楼', value: null, previousValue: null },
        { building: 'E楼', value: null, previousValue: null },
      ],
    });
    expect(mockedFetch).toHaveBeenCalledWith(
      httpService,
      expect.objectContaining({
        tableId: 'tblqSskJvBnx9UJj',
        tableName: '机楼每日用电汇总',
      }),
    );
  });

  it('falls back when the latest PUE period has a building row without a numeric value', async () => {
    mockedFetch.mockImplementation(async (_httpService, options) => {
      const rows = sourceRecords[options.tableId];
      if (!rows) throw new Error(`Unexpected source ${options.tableId}`);
      if (options.tableId !== 'tblqSskJvBnx9UJj') return rows;
      return rows.map((item) =>
        item.record_id === 'pue-current-A楼'
          ? {
              ...item,
              fields: {
                ...item.fields,
                PUE: null,
              },
            }
          : item,
      );
    });
    const service = new TodayOperationsKpiService(httpService);

    const result = await service.getKpis();

    expect(result.metrics.averagePue).toEqual({
      value: 1.2,
      previousValue: 1.1,
      date: '2026-07-18',
    });
    expect(result.details.buildingMetrics.averagePue).toEqual({
      date: '2026-07-18',
      previousDate: '2026-07-17',
      includedBuildings: ['A楼', 'B楼', 'C楼'],
      rows: [
        { building: 'A楼', value: 1.1, previousValue: 1 },
        { building: 'B楼', value: 1.2, previousValue: 1.1 },
        { building: 'C楼', value: 1.3, previousValue: 1.2 },
        { building: 'D楼', value: 8.8, previousValue: 7.7 },
        { building: 'E楼', value: 18.8, previousValue: 17.7 },
      ],
      history: [
        {
          date: '2026-07-18',
          rows: [
            { building: 'A楼', value: 1.1 },
            { building: 'B楼', value: 1.2 },
            { building: 'C楼', value: 1.3 },
          ],
        },
        {
          date: '2026-07-17',
          rows: [
            { building: 'A楼', value: 1 },
            { building: 'B楼', value: 1.1 },
            { building: 'C楼', value: 1.2 },
          ],
        },
      ],
    });
  });

  it('serves its memory snapshot on normal reads and only forces Feishu on explicit refresh', async () => {
    const service = new TodayOperationsKpiService(httpService);

    await service.getKpis();
    await service.getKpis();
    expect(mockedFetch).toHaveBeenCalledTimes(6);

    await service.getKpis(true);
    expect(mockedFetch).toHaveBeenCalledTimes(12);
    expect(
      mockedFetch.mock.calls
        .slice(6)
        .every(([, options]) => options.forceRefresh === true),
    ).toBe(true);
  });

  it('shares the aggregate work across concurrent cold requests', async () => {
    const service = new TodayOperationsKpiService(httpService);

    const [first, second] = await Promise.all([service.getKpis(), service.getKpis()]);

    expect(first).toBe(second);
    expect(mockedFetch).toHaveBeenCalledTimes(6);
    expect(mockedFetchLeaveApprovalSnapshot).toHaveBeenCalledTimes(1);
  });

  it('runs a shared forced refresh without letting an earlier normal read replace it', async () => {
    const service = new TodayOperationsKpiService(httpService);
    const readRecords = mockedFetch.getMockImplementation()!;
    let releaseNormalRead!: () => void;
    const normalRead = new Promise<void>((resolve) => { releaseNormalRead = resolve; });
    mockedFetch.mockImplementation(async (http, options) => {
      if (!options.forceRefresh) await normalRead;
      return readRecords(http, options);
    });

    const normal = service.getKpis();
    try {
      const [forced, duplicate] = await Promise.all([
        service.getKpis(true),
        service.getKpis(true),
      ]);
      expect(forced).toBe(duplicate);
      releaseNormalRead();
      expect(await normal).not.toBe(forced);
      expect(await service.getKpis()).toBe(forced);
      expect(mockedFetch).toHaveBeenCalledTimes(12);
    } finally {
      releaseNormalRead();
      await normal;
    }
  });

  it('keeps the new business date snapshot when the previous date read finishes later', async () => {
    const service = new TodayOperationsKpiService(httpService);
    const readRecords = mockedFetch.getMockImplementation()!;
    let releasePreviousRead!: () => void;
    const previousRead = new Promise<void>((resolve) => { releasePreviousRead = resolve; });
    mockedFetch.mockImplementationOnce(async (http, options) => {
      await previousRead;
      return readRecords(http, options);
    });
    jest.setSystemTime(new Date('2026-07-20T15:59:58.000Z'));
    const previousDay = service.getKpis();

    try {
      jest.setSystemTime(new Date('2026-07-20T16:00:03.000Z'));
      const nextDay = await service.getKpis();
      expect(nextDay.details.onDutyPeople.date).toBe('2026-07-21');
      releasePreviousRead();
      expect((await previousDay).details.onDutyPeople.date).toBe('2026-07-20');
      expect(await service.getKpis()).toBe(nextDay);
    } finally {
      releasePreviousRead();
      await previousDay;
    }
  });

  it('uses the deduplicated white-shift list for the metric and keeps night separate', async () => {
    const service = new TodayOperationsKpiService(httpService);

    const result = await service.getKpis();
    const whiteStaff =
      result.details.onDutyPeople.shifts.white.buildings.flatMap(
        (building) => building.staff,
      );
    const nightStaff =
      result.details.onDutyPeople.shifts.night.buildings.flatMap(
        (building) => building.staff,
      );

    expect(result.metrics.onDutyPeople.value).toBe(
      result.details.onDutyPeople.whiteShiftTotal,
    );
    expect(new Set([...whiteStaff, ...nightStaff]).size).toBe(
      whiteStaff.length + nightStaff.length,
    );
    expect(whiteStaff).toContain('倒班人员');
    expect(nightStaff).toContain('夜班人员');
    expect(whiteStaff).not.toEqual(
      expect.arrayContaining(['张三', '李四', '昨日人员', '夜班人员']),
    );
  });

  it('maps white and night shifts with deduplicated people and attendance statuses', async () => {
    const personnelRows = [
      record('white-shift-a', {
        排班日期: Date.parse('2026-07-20T00:00:00+08:00'),
        机楼: 'A楼',
        班组: 'A班',
        班次: '白',
        '值班人员（实际）程序修改':
          '白一、请假甲、调休甲、替班甲、补位甲、跨班重复、跨状态人、差旅甲',
        请假人员: '请假甲',
        '请假人员(辅助)': '请假甲',
        调休人员: '调休甲',
        替班人员: '替班甲',
        缺岗替班人员: '补位甲',
        差旅人员: '差旅甲',
        员工工号: '1001',
        联系电话: '13800000000',
      }),
      record('long-white-b', {
        排班日期: Date.parse('2026-07-20T00:00:00+08:00'),
        机楼: 'B楼',
        班组: '长白',
        班次: '长白',
        '值班人员（实际）程序修改': '长白一、跨楼重复',
      }),
      record('white-shift-c', {
        排班日期: Date.parse('2026-07-20T00:00:00+08:00'),
        机楼: 'C楼',
        班组: 'A班',
        班次: '白',
        '值班人员（实际）程序修改': '跨楼重复',
      }),
      record('night-shift-a', {
        排班日期: Date.parse('2026-07-20T00:00:00+08:00'),
        机楼: 'A楼',
        班组: 'B班',
        班次: '夜',
        '值班人员（实际）程序修改': '夜一、跨班重复、夜请假、跨状态人',
        请假人员: '夜请假、跨状态人',
        '请假人员(辅助)': '夜请假、跨状态人',
        替班人员: '夜替班',
      }),
      record('night-shift-b', {
        排班日期: Date.parse('2026-07-20T00:00:00+08:00'),
        机楼: 'B楼',
        班组: 'C班',
        班次: '夜',
        '值班人员（实际）程序修改': '夜二',
      }),
      ...['H楼', 'D楼', 'E楼'].flatMap((building) => [
        record(`white-coverage-${building}`, {
          排班日期: Date.parse('2026-07-20T00:00:00+08:00'),
          机楼: building,
          班组: 'A班',
          班次: '白',
          请假人员: `白班覆盖-${building}`,
          '请假人员(辅助)': `白班覆盖-${building}`,
        }),
        record(`night-coverage-${building}`, {
          排班日期: Date.parse('2026-07-20T00:00:00+08:00'),
          机楼: building,
          班组: 'B班',
          班次: '夜',
          请假人员: `夜班覆盖-${building}`,
          '请假人员(辅助)': `夜班覆盖-${building}`,
        }),
      ]),
      record('night-coverage-c', {
        排班日期: Date.parse('2026-07-20T00:00:00+08:00'),
        机楼: 'C楼',
        班组: 'B班',
        班次: '夜',
        请假人员: '夜班覆盖-C楼',
        '请假人员(辅助)': '夜班覆盖-C楼',
      }),
    ];
    mockedFetch.mockImplementation(async (_httpService, options) => {
      if (options.tableId === 'tblRV9KeWFh9xCkm') return personnelRows;
      const rows = sourceRecords[options.tableId];
      if (!rows) throw new Error(`Unexpected source ${options.tableId}`);
      return rows;
    });
    const service = new TodayOperationsKpiService(httpService);

    const result = await service.getKpis();
    const details = result.details.onDutyPeople as unknown as {
      scope: string;
      total: number;
      whiteShiftTotal: number;
      nightShiftTotal: number;
      shifts: {
        white: {
          total: number;
          buildings: Array<{
            building: string;
            staff: string[];
            people: Array<{
              name: string;
              status: string;
              onDuty: boolean;
              relatedStaff: string[];
            }>;
          }>;
        };
        night: {
          total: number;
          buildings: Array<{ building: string; staff: string[] }>;
        };
      };
    };

    expect(result.metrics.onDutyPeople.value).toBe(7);
    expect(details).toMatchObject({
      scope: 'daily_shifts',
      total: 7,
      whiteShiftTotal: 7,
      nightShiftTotal: 4,
    });
    expect(details.shifts.white.total).toBe(7);
    expect(details.shifts.night.total).toBe(4);
    const nightStaff = details.shifts.night.buildings.flatMap(
      (building) => building.staff,
    );
    expect(nightStaff).toContain('跨班重复');
    expect(nightStaff).not.toContain('跨状态人');
    const whitePeople = details.shifts.white.buildings.flatMap(
      (building) => building.people,
    );
    expect(whitePeople).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: '请假甲',
          status: 'leave',
          onDuty: false,
          relatedStaff: ['替班甲'],
        }),
        expect.objectContaining({
          name: '调休甲',
          status: 'time_off',
          onDuty: false,
          relatedStaff: ['替班甲'],
        }),
        expect.objectContaining({
          name: '替班甲',
          status: 'substitute',
          onDuty: true,
          relatedStaff: ['请假甲', '调休甲'],
        }),
        expect.objectContaining({
          name: '补位甲',
          status: 'vacancy_substitute',
          onDuty: true,
        }),
        expect.objectContaining({
          name: '差旅甲',
          status: 'travel',
          onDuty: false,
        }),
      ]),
    );
    const nightPeople = details.shifts.night.buildings.flatMap((building) =>
      'people' in building
        ? (building as { people: Array<{ name: string; status: string }> })
            .people
        : [],
    );
    expect(nightPeople).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: '跨班重复', status: 'on_duty' }),
        expect.objectContaining({ name: '跨状态人', status: 'leave' }),
      ]),
    );
    expect(JSON.stringify(result)).not.toContain('1001');
    expect(JSON.stringify(result)).not.toContain('13800000000');
  });

  it('does not expose pending leave or substitute staff in on-duty details', async () => {
    const personnelRows = ['H楼', 'A楼', 'B楼', 'C楼', 'D楼', 'E楼'].flatMap(
      (building, index) => [
        record(`pending-white-${building}`, {
          排班日期: Date.parse('2026-07-20T00:00:00+08:00'),
          机楼: building,
          班组: '长白',
          班次: '白班',
          '人员（文本）':
            building === 'A楼' ? '待审批请假人 同班人员' : `白班人员${index}`,
          '值班人员（实际）程序修改':
            building === 'A楼' ? '待审批替班人 同班人员' : `白班人员${index}`,
          ...(building === 'A楼'
            ? {
                请假人员: '待审批请假人',
                替班人员: '待审批替班人',
                '请假人员(辅助)': '',
              }
            : {}),
        }),
        record(`pending-night-${building}`, {
          排班日期: Date.parse('2026-07-20T00:00:00+08:00'),
          机楼: building,
          班组: 'B班',
          班次: '夜班',
          '值班人员（实际）程序修改': `夜班人员${index}`,
        }),
      ],
    );
    mockedFetch.mockImplementation(async (_httpService, options) => {
      if (options.tableId === 'tblRV9KeWFh9xCkm') return personnelRows;
      const rows = sourceRecords[options.tableId];
      if (!rows) throw new Error(`Unexpected source ${options.tableId}`);
      return rows;
    });
    const service = new TodayOperationsKpiService(httpService);

    const result = await service.getKpis();
    const serialized = JSON.stringify(result.details.onDutyPeople);
    const people = result.details.onDutyPeople.shifts.white.buildings.flatMap(
      (building) => building.people,
    );

    expect(serialized).not.toContain('待审批替班人');
    expect(people).toContainEqual(
      expect.objectContaining({
        name: '待审批请假人',
        status: 'on_duty',
        onDuty: true,
      }),
    );
  });

  it('falls back to the full personnel table when the configured view misses today buildings', async () => {
    const personnelViewRows = [
      record('view-today-long-white-a', {
        排班日期: Date.parse('2026-07-20T00:00:00+08:00'),
        机楼: 'A楼',
        班组: '长白',
        班次: '白班',
        '值班人员（实际）程序修改': '甲',
      }),
    ];
    const fullTableRows = ['H楼', 'A楼', 'B楼', 'C楼', 'D楼', 'E楼'].flatMap(
      (building, index) => [
        record(`full-today-white-${building}`, {
          排班日期: Date.parse('2026-07-20T00:00:00+08:00'),
          机楼: building,
          班组: '长白',
          班次: index === 0 ? '' : '白班',
          '值班人员（实际）程序修改': `白班人员${index + 1}`,
        }),
        record(`full-today-night-${building}`, {
          排班日期: Date.parse('2026-07-20T00:00:00+08:00'),
          机楼: building,
          班组: 'B班',
          班次: '夜班',
          '值班人员（实际）程序修改': `夜班人员${index + 1}`,
        }),
      ],
    );
    mockedFetch.mockImplementation(async (_httpService, options) => {
      if (options.tableId === 'tblRV9KeWFh9xCkm') {
        return options.viewId ? personnelViewRows : fullTableRows;
      }
      const rows = sourceRecords[options.tableId];
      if (!rows) throw new Error(`Unexpected source ${options.tableId}`);
      return rows;
    });
    const service = new TodayOperationsKpiService(httpService);

    const result = await service.getKpis();

    expect(result.metrics.onDutyPeople.value).toBe(6);
    expect(result.details.onDutyPeople.buildings).toHaveLength(6);
    expect(result.details.onDutyPeople.nightShiftTotal).toBe(6);
    expect(
      mockedFetch.mock.calls
        .filter(([, options]) => options.tableId === 'tblRV9KeWFh9xCkm')
        .map(([, options]) => options.viewId),
    ).toEqual(['vew6jLlGzq', undefined]);
    expect(
      mockedEnrichScheduleRecordsWithLeaveApproval,
    ).toHaveBeenNthCalledWith(
      1,
      personnelViewRows,
      expect.objectContaining({ verified: true }),
    );
    expect(
      mockedEnrichScheduleRecordsWithLeaveApproval,
    ).toHaveBeenNthCalledWith(
      2,
      fullTableRows,
      expect.objectContaining({ verified: true }),
    );
  });

  it('fails closed when the leave approval source cannot be verified', async () => {
    const personnelRows = ['H楼', 'A楼', 'B楼', 'C楼', 'D楼', 'E楼'].flatMap(
      (building, index) => [
        record(`unverified-white-${building}`, {
          排班日期: Date.parse('2026-07-20T00:00:00+08:00'),
          机楼: building,
          班组: '长白',
          班次: '白班',
          '人员（文本）':
            building === 'A楼' ? '待审批请假人 同班人员' : `白班人员${index}`,
          '值班人员（实际）程序修改':
            building === 'A楼' ? '待审批替班人 同班人员' : `白班人员${index}`,
          ...(building === 'A楼'
            ? {
                请假人员: '待审批请假人',
                '请假人员(辅助)': '待审批请假人',
                替班人员: '待审批替班人',
              }
            : {}),
        }),
        record(`unverified-night-${building}`, {
          排班日期: Date.parse('2026-07-20T00:00:00+08:00'),
          机楼: building,
          班组: 'B班',
          班次: '夜班',
          '值班人员（实际）程序修改': `夜班人员${index}`,
        }),
      ],
    );
    mockedFetchLeaveApprovalSnapshot.mockResolvedValue({
      verified: false,
      requests: [],
    });
    mockedFetch.mockImplementation(async (_httpService, options) => {
      if (options.tableId === 'tblRV9KeWFh9xCkm') return personnelRows;
      const rows = sourceRecords[options.tableId];
      if (!rows) throw new Error(`Unexpected source ${options.tableId}`);
      return rows;
    });
    const service = new TodayOperationsKpiService(httpService);

    const result = await service.getKpis();
    const serialized = JSON.stringify(result.details.onDutyPeople);

    expect(mockedEnrichScheduleRecordsWithLeaveApproval).toHaveBeenCalledWith(
      personnelRows,
      { verified: false, requests: [] },
    );
    expect(serialized).not.toContain('待审批替班人');
    expect(serialized).not.toContain('statusLabel":"请假');
    expect(serialized).toContain('待审批请假人');
  });

  it('does not reuse an unversioned live KPI snapshot from before approval filtering', async () => {
    const service = new TodayOperationsKpiService(httpService);
    const response = await service.getKpis();
    Object.assign(service, {
      snapshot: {
        businessDate: '2026-07-20',
        expiresAt: Date.now() + 60_000,
        retryAt: 0,
        response,
      },
    });
    mockedFetch.mockRejectedValue(new Error('Feishu unavailable'));

    await expect(service.getKpis()).rejects.toThrow();
  });

  it('does not serve a still-live memory snapshot after the Shanghai business date changes', async () => {
    jest.setSystemTime(new Date('2026-07-20T15:59:58.000Z'));
    const service = new TodayOperationsKpiService(httpService);
    const first = await service.getKpis();
    expect(first.sourceStatus).toBe('fresh');

    jest.setSystemTime(new Date('2026-07-20T16:00:03.000Z'));
    mockedFetch.mockRejectedValue(new Error('Feishu unavailable'));

    await expect(service.getKpis()).rejects.toThrow();
    expect(mockedFetch).toHaveBeenCalledTimes(12);
  });

  it('does not reuse an unversioned legacy snapshot as a stale fallback', async () => {
    const service = new TodayOperationsKpiService(httpService);
    const first = await service.getKpis();
    const legacyResponse = { ...first } as Partial<typeof first>;
    delete legacyResponse.details;
    Object.assign(service, {
      snapshot: {
        businessDate: '2026-07-20',
        expiresAt: Date.now() + 60_000,
        retryAt: 0,
        response: legacyResponse,
      },
    });
    mockedFetch.mockRejectedValue(new Error('Feishu unavailable'));

    await expect(service.getKpis()).rejects.toThrow(
      '今日全景顶部指标暂时不可用，请稍后重试。',
    );
    expect(mockedFetch).toHaveBeenCalledTimes(12);
  });

  it('rejects persisted KPI snapshots fetched on a previous Shanghai business date', async () => {
    jest.setSystemTime(new Date('2026-07-20T16:00:03.000Z'));
    mockedFetch.mockRejectedValue(new Error('Feishu unavailable'));
    mockedPersistedSnapshot.mockImplementation(async (options) => {
      const rows = sourceRecords[options.tableId];
      return rows
        ? {
            records: rows,
            fetchedAt: Date.parse('2026-07-20T15:59:58.000Z'),
            expiresAt: Date.parse('2026-07-20T16:04:58.000Z'),
          }
        : null;
    });
    const service = new TodayOperationsKpiService(httpService);

    await expect(service.getKpis()).rejects.toThrow();
  });

  it('falls back to matching persisted snapshots with the same on-duty details', async () => {
    mockedFetch.mockRejectedValue(new Error('Feishu unavailable'));
    mockedPersistedSnapshot.mockImplementation(async (options) => {
      const rows = sourceRecords[options.tableId];
      return rows
        ? {
            records: rows,
            fetchedAt: Date.parse('2026-07-20T03:55:00.000Z'),
            expiresAt: Date.parse('2026-07-20T04:00:00.000Z'),
          }
        : null;
    });
    const service = new TodayOperationsKpiService(httpService);

    const result = await service.getKpis();

    expect(result.sourceStatus).toBe('stale');
    expect(result.syncedAt).toBe('2026-07-20T03:55:00.000Z');
    expect(result.metrics.onDutyPeople.value).toBe(8);
    expect(result.details.onDutyPeople).toMatchObject({
      scope: 'daily_shifts',
      date: '2026-07-20',
      total: 8,
      whiteShiftTotal: 8,
      nightShiftTotal: 1,
    });
    expect(
      result.details.onDutyPeople.shifts.white.buildings.flatMap(
        (building) => building.staff,
      ),
    ).toEqual(
      expect.arrayContaining([
        '周九',
        '重复人',
        '替班甲',
        '缺岗甲',
        '替班乙',
        '缺岗乙',
        '孙七',
        '倒班人员',
      ]),
    );
    expect(JSON.stringify(result)).not.toContain('1001');
    expect(JSON.stringify(result)).not.toContain('13800000000');
    expect(mockedPersistedSnapshot).toHaveBeenCalledTimes(6);
  });
});
