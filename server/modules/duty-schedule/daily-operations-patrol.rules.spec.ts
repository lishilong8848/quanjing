import type {
  ChangeInfo,
  MonthlySchedule,
  SealingInfo,
} from '../../../shared/api.interface';
import type { QWeatherWarningItem } from '../bitable-sync/bitable-sync.service';
import {
  detectFacilityMetricIssues,
  detectPlanConflicts,
  detectScheduleRisks,
  detectWeatherAlerts,
  unavailablePatrolCheck,
} from './daily-operations-patrol.rules';

describe('daily operations patrol rules', () => {
  it('keeps the exact 50 percent alert for electricity, without correcting it', () => {
    const result = detectFacilityMetricIssues({
      businessDate: '2026-09-07',
      thresholdPercent: 50,
      compareDays: 2,
      metrics: [
        {
          key: 'electricityKwh',
          label: '用电',
          unit: 'kWh',
          history: [
            period('2026-09-06', { A楼: 1.5, B楼: 1 }),
            period('2026-09-05', { A楼: 1, B楼: 1 }),
            period('2026-09-04', { A楼: 1, B楼: 1 }),
          ],
        },
      ],
    });

    expect(result.status).toBe('alert');
    expect(result.count).toBe(1);
    expect(result.evaluatedDate).toBe('2026-09-06');
    expect(result.issues[0]).toMatchObject({
      check: 'facility',
      title: 'A楼 用电 上升 50%',
      date: '2026-09-06',
      severity: 'warning',
    });
    expect(result.issues[0].detail).toContain('前2日均值 1');
  });

  it.each([
    ['A楼', 1, false], ['B楼', 1.5, false], ['C楼', 0.99999, true], ['D楼', 1.50001, true],
    ['D楼', 1.05, false], ['D楼', 1.6, true], ['E楼', 1.05, true], ['E楼', 1.6, false],
    ['E楼', 1.1, false], ['E楼', 1.7, false], ['E楼', 1.09999, true], ['E楼', 1.70001, true],
    ['A楼', 0, true], ['E楼', -1, true],
  ] as const)('checks %s PUE %p without rounding or a percentage baseline', (building, value, expected) => {
    const result = detectFacilityMetricIssues({ businessDate: '2026-11-20', thresholdPercent: 0, metrics: [{
      key: 'averagePue', label: 'PUE', unit: '', history: [
        period('2026-11-19', { [building]: value }),
        period('2026-11-18', { [building]: 1.2 }),
      ],
    }] });
    expect(result.count).toBe(expected ? 1 : 0);
    if (expected) {
      expect(result.issues[0].pueCorrection).toEqual({ building, rawValue: value });
      expect(result.issues[0].detail).toContain(building === 'E楼' ? '1.1～1.7' : '1～1.5');
      expect(JSON.stringify(result.issues)).not.toMatch(/均值|%|上升|下降/u);
    }
  });

  it('checks PUE with no historical readings and never suppresses alerts for lack of a baseline', () => {
    const check = (value: number) => detectFacilityMetricIssues({ businessDate: '2026-12-13', metrics: [{
      key: 'averagePue', label: 'PUE', unit: '', history: [period('2026-12-12', { E楼: value })],
    }] });
    expect(check(1.7)).toMatchObject({ status: 'normal', count: 0 });
    const high = check(1.70001);
    expect(high).toMatchObject({ status: 'alert', count: 1 });
    expect(high.issues[0].pueCorrection).toBeUndefined();
  });

  it('never borrows older readings or another building', () => {
    const result = detectFacilityMetricIssues({ businessDate: '2027-01-01', metrics: [{
      key: 'averagePue', label: 'PUE', unit: '', history: [
        period('2026-12-31', { A楼: 1.2, B楼: 1.6, C楼: 0.8, D楼: 1.6, E楼: 1.8 }),
        period('2026-12-30', { A楼: 1.2, C楼: 1.6, D楼: 1.5, E楼: 1.05 }),
        period('2026-12-29', { B楼: 1.2, C楼: 1.2, E楼: 1.2 }),
      ],
    }] });
    expect(result.count).toBe(4);
    expect(result.issues.flatMap((row) => row.pueCorrection ?? [])).toEqual([{ building: 'D楼', rawValue: 1.6 }]);
    expect(result.issues.filter((row) => row.detail.includes('未自动修正'))).toHaveLength(3);
  });

  it('allows an in-range corrected previous day but alerts on the current raw reading', () => {
    const result = detectFacilityMetricIssues({ businessDate: '2026-11-20', metrics: [{
      key: 'averagePue', label: 'PUE', unit: '', history: [
        { date: '2026-11-19', rows: [{ building: 'E楼', value: 0.056, comparisonValue: 1.2 }] },
        { date: '2026-11-18', rows: [{ building: 'E楼', value: 0.073, comparisonValue: 1.7 }] },
      ],
    }] });
    expect(result.issues[0].pueCorrection).toEqual({ building: 'E楼', rawValue: 0.056 });
  });

  it('reports unavailable facility data instead of silently treating it as normal', () => {
    const result = detectFacilityMetricIssues({
      businessDate: '2026-09-07',
      metrics: [
        {
          key: 'water',
          label: '水耗',
          unit: '吨',
          history: [period('2026-09-06', { A楼: 10 })],
        },
      ],
    });

    expect(result.status).toBe('unavailable');
    expect(result.count).toBe(1);
    expect(result.issues[0].title).toBe('2026-09-05、2026-09-04 水耗日数据缺失或不完整');
    expect(result.issues[0].detail).toContain('2026-09-05 水耗未取得完整有效日数据');
    expect(result.issues[0].detail).toContain('2026-09-04 水耗未取得完整有效日数据');
  });

  it('evaluates only the previous calendar day for PUE', () => {
    const result = detectFacilityMetricIssues({
      businessDate: '2026-09-17',
      metrics: [{
          key: 'averagePue', label: 'PUE', unit: '',
        history: [
          period('2026-09-17', { A楼: 9 }),
          period('2026-09-16', { A楼: 1.6 }),
          period('2026-09-15', { A楼: 1 }),
          period('2026-09-14', { A楼: 1 }),
        ],
      }],
    });

    expect(result.status).toBe('alert');
    expect(result.count).toBe(1);
    expect(result.issues[0]).toMatchObject({ date: '2026-09-16', severity: 'warning' });
    expect(result.issues[0].title).toBe('A楼 PUE 高于 1.5');
  });

  it('does not replace a missing calendar day with an older complete day', () => {
    const result = detectFacilityMetricIssues({
      businessDate: '2026-09-17',
      metrics: [{
        key: 'waterTons', label: '水耗', unit: '吨',
        history: [
          period('2026-09-16', { A楼: 1 }),
          period('2026-09-15', { A楼: 1 }),
          period('2026-09-13', { A楼: 1 }),
        ],
      }],
    });

    expect(result.status).toBe('unavailable');
    expect(result.issues[0].detail).toContain('2026-09-14 水耗未取得完整有效日数据');
  });

  it('reports an empty metric day even if another metric can be compared', () => {
    const result = detectFacilityMetricIssues({
      businessDate: '2026-09-17',
      metrics: [
        {
          key: 'pue',
          label: 'PUE',
          unit: '',
          history: [
            period('2026-09-16', {}),
            period('2026-09-15', { A楼: 1 }),
            period('2026-09-14', { A楼: 1 }),
          ],
        },
        {
          key: 'water',
          label: '水耗',
          unit: '吨',
          history: ['2026-09-16', '2026-09-15', '2026-09-14'].map(
            (date) => period(date, { A楼: 10 }),
          ),
        },
      ],
    });

    expect(result.status).toBe('unavailable');
    expect(result.count).toBe(1);
    expect(result.issues[0]).toMatchObject({
      check: 'facility',
      severity: 'unavailable',
      date: '2026-09-16',
      title: '2026-09-16 PUE日数据缺失或不完整',
    });
  });

  it('reports a missing building on the evaluated day when baseline dates have that building', () => {
    const result = detectFacilityMetricIssues({
      businessDate: '2026-11-01',
      metrics: [{
        key: 'pue',
        label: 'PUE',
        unit: '',
        history: [
          period('2026-11-01', { A楼: 5, B楼: 5 }),
          period('2026-10-31', { A楼: 1 }),
          period('2026-10-30', { A楼: 1, B楼: 1 }),
          period('2026-10-29', { A楼: 1, B楼: 1 }),
        ],
      }],
    });

    expect(result.status).toBe('unavailable');
    expect(result.evaluatedDate).toBe('2026-10-31');
    expect(result.issues).toHaveLength(1);
    expect(result.issues[0]).toMatchObject({
      title: 'B楼 PUE日数据缺失',
      date: '2026-10-31',
      severity: 'unavailable',
    });
  });

  it('finds same-day white-to-night and previous-night-to-white risks', () => {
    const schedules = [
      schedule('2026-09-06', 'night', '乙', 'C楼'),
      schedule('2026-09-07', 'white', '甲、乙', 'A楼'),
      schedule('2026-09-07', 'night', '甲', 'B楼'),
      schedule('2026-09-07', 'long_white', '丙', 'D楼'),
    ];

    const result = detectScheduleRisks(
      schedules,
      '2026-09-07',
      '2026-09-14',
    );

    expect(result.status).toBe('alert');
    expect(result.count).toBe(2);
    expect(result.issues.map((issue) => issue.title)).toEqual([
      '甲：白班后接夜班',
      '乙：夜班后接白班',
    ]);
  });

  it('uses the same effective roster as the calendar when a raw roster is different', () => {
    const previousNight = schedule('2026-10-20', 'night', '原排甲', 'C楼');
    previousNight.dutyStaffActual = ['实际甲', '实际乙'];
    const nextWhite = schedule('2026-10-21', 'white', '原排甲', 'E楼');
    const result = detectScheduleRisks([previousNight, nextWhite], '2026-10-21', '2026-10-21');
    expect(result.issues).toEqual([]);
  });

  it('finds a future change overlapping the sealing work window', () => {
    const changes = [
      {
        id: 'change-1',
        bitableRecordId: 'rec-change-1',
        title: '核心交换机变更',
        startDate: '2026-09-08T10:00:00+08:00',
        endDate: '2026-09-08T11:00:00+08:00',
        actualStartDate: null,
        actualEndDate: null,
      } as ChangeInfo,
    ];
    const sealings = [
      {
        id: 'sealing-1',
        bitableRecordId: 'rec-sealing-1',
        sealingCode: 'FW-1',
        sealingName: '重大活动封网',
        startDate: '2026-09-08T09:00:00+08:00',
        endDate: '2026-09-08T18:00:00+08:00',
      } as SealingInfo,
    ];

    const result = detectPlanConflicts(
      changes,
      sealings,
      '2026-09-07',
      '2026-09-14',
    );

    expect(result.status).toBe('alert');
    expect(result.count).toBe(1);
    expect(result.issues[0]).toMatchObject({
      title: '核心交换机变更 与封网冲突',
      date: '2026-09-08',
    });
    expect(result.issues[0].detail).toContain('重大活动封网');
  });

  it('keeps active weather warnings and filters released warnings', () => {
    const warnings: QWeatherWarningItem[] = [
      {
        id: 'active',
        title: '南通市雷电黄色预警',
        level: '黄色',
        status: '预警中',
        text: '预计未来六小时有雷电。',
      },
      {
        id: 'released',
        title: '南通市大风蓝色预警',
        status: '解除',
      },
    ];

    const result = detectWeatherAlerts(warnings);

    expect(result.status).toBe('alert');
    expect(result.count).toBe(1);
    expect(result.issues[0].title).toBe('南通市雷电黄色预警');
  });

  it('represents a failed source as an unavailable check', () => {
    const result = unavailablePatrolCheck(
      'weather',
      '天气告警',
      '天气接口超时',
    );

    expect(result).toMatchObject({
      key: 'weather',
      label: '天气告警',
      status: 'unavailable',
      count: 1,
    });
    expect(result.issues[0].detail).toBe('天气接口超时');
  });
});

function period(date: string, values: Record<string, number>) {
  return {
    date,
    rows: Object.entries(values).map(([building, value]) => ({
      building: building as 'A楼' | 'B楼' | 'C楼' | 'D楼' | 'E楼',
      value,
    })),
  };
}

function schedule(
  scheduleDate: string,
  shift: string,
  staff: string,
  building: string,
): MonthlySchedule {
  return {
    id: `${scheduleDate}-${shift}-${staff}-${building}`,
    recordId: `${scheduleDate}-${shift}-${building}`,
    dutyCode: null,
    scheduleDate,
    code: null,
    building,
    team: '',
    shift,
    personText: staff,
    dutyStaffReference: [],
    dutyStaffActual: staff.split('、'),
    remark: '',
    emergencyDuty: '',
    emergencyDutySchedule: '',
    leaveStaff: [],
    substituteStaff: [],
    actualDutyStaff: staff,
    buildingText: building,
    teamText: '',
    shiftText: shift,
    createdAt: '',
    updatedAt: '',
  };
}
