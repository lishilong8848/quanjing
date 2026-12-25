jest.mock('@server/common/feishu/bitable-direct-read', () => ({
  ...jest.requireActual('@server/common/feishu/bitable-direct-read'),
  fetchBitableRecords: jest.fn(),
}));
import { fetchBitableRecords } from '../../server/common/feishu/bitable-direct-read';
import { AttendanceAutomationFeishuGateway } from '../../server/modules/duty-schedule/attendance-automation-feishu.gateway';
import { AttendanceHistoryService } from '../../server/modules/duty-schedule/attendance-history.service';
import { buildAttendanceHistoryResponse } from '../../server/modules/duty-schedule/attendance-history.model';
import { filterAttendanceHistoryItems } from '../../client/src/components/attendance/attendance-history-presentation';
import type {
  AttendanceExpectation,
  DingTalkAttendanceResult,
} from '../../server/modules/duty-schedule/attendance-automation.rules';

const expectation: AttendanceExpectation = {
  key: '2026-10-01:A:night:OffDuty:甲',
  name: '甲',
  building: 'A楼',
  shiftLabel: '夜班',
  direction: 'OffDuty',
  expectedAt: '2026-10-02 09:00:00',
  status: 'on_duty',
};
const records = [
  {
    record_id: 'result',
    fields: {
      记录类型: '考勤结果',
      工作日期: Date.parse('2026-10-01T00:00:00+08:00'),
      时间状态: '正常',
      原始记录JSON: JSON.stringify({
        attendanceChecks: [
          {
            expectation,
            timeResult: 'Normal',
            userCheckTime: '2026-10-02 09:00:00',
            processInstanceId: 'approval',
            sourceType: 'APPROVE',
            correctionEvidenceStatus: 'present',
          },
        ],
      }),
    },
  },
  {
    record_id: 'approval-record',
    fields: {
      记录类型: '补卡审批',
      工作日期: Date.parse('2026-10-01T00:00:00+08:00'),
      姓名: '甲',
      打卡类型: '下班',
      补卡状态: '已通过',
      补卡审批实例ID: 'approval',
      补卡举证材料: [{ file_token: 'photo' }],
    },
  },
];
const query = { businessDate: '2026-10-01', entryKey: expectation.key };

const substitutionOvertime = {
  ...expectation,
  key: '2026-10-02:building_c:overtime_night:OffDuty:甲:application',
  building: 'C楼',
  shiftLabel: '夜班加班',
  status: 'overtime',
  fromLeaveSubstitution: true,
} as const;

function archiveResult(
  point: AttendanceExpectation & { fromLeaveSubstitution?: boolean },
  employeeId: string,
  workDate: string,
  result: Partial<DingTalkAttendanceResult> & { processInstanceId?: string } = {},
) {
  return {
    record_id: point.key,
    fields: {
      记录类型: '考勤结果',
      工作日期: Date.parse(`${workDate}T00:00:00+08:00`),
      钉钉员工ID: employeeId,
      原始记录JSON: JSON.stringify({
        attendanceChecks: [
          { expectation: point, timeResult: 'NotSigned', userCheckTime: null, ...result },
        ],
      }),
    },
  };
}

function correction(employeeId: string, instanceId: string, when: string, status = '已通过') {
  return {
    record_id: instanceId,
    fields: {
      记录类型: '补卡审批', 钉钉员工ID: employeeId, 补卡审批实例ID: instanceId, 补卡状态: status,
      工作日期: Date.parse(when + '+08:00'), 应打卡时间: Date.parse(when + '+08:00'), 打卡类型: '上班',
    },
  };
}

describe('attendance history interaction regressions', () => {
  beforeEach(() => jest.clearAllMocks());
  it('limits photo metadata reads while preserving legacy approvals without a work date', async () => {
    jest.mocked(fetchBitableRecords).mockResolvedValue(records);
    const gateway = new AttendanceAutomationFeishuGateway({} as never);
    await gateway.readCorrectionEvidence(query);
    expect(fetchBitableRecords).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({
        forceRefresh: false,
        filter: {
          conjunction: 'or',
          conditions: [
            {
              field_name: '工作日期',
              operator: 'is',
              value: [
                'ExactDate',
                String(Date.parse('2026-10-01T00:00:00+08:00')),
              ],
            },
            { field_name: '记录类型', operator: 'is', value: ['补卡审批'] },
          ],
        },
      }),
    );
  });
  it('serves fresh history without waiting for an in-flight explicit refresh', async () => {
    const source = {
      startDate: '2026-10-01',
      endDate: '2026-10-10',
      fetchedAt: '2026-10-10 10:00',
      checkedCount: 1,
      anomalies: [],
      corrected: [],
      normal: [],
    };
    let resolve!: (value: typeof source) => void;
    const read = jest
      .fn()
      .mockResolvedValueOnce(source)
      .mockImplementationOnce(
        () =>
          new Promise((r) => {
            resolve = r;
          }),
      );
    const service = new AttendanceHistoryService({
      readArchivedAttendancePeriod: read,
    } as never);
    const cached = await service.getHistory(source.startDate, source.endDate);
    const refresh = service.getHistory(source.startDate, source.endDate, true);
    let returned = false;
    const normal = service
      .getHistory(source.startDate, source.endDate)
      .then((value) => {
        returned = true;
        return value;
      });
    await Promise.resolve();
    const immediate = returned;
    resolve(source);
    await refresh;
    expect(await normal).toBe(cached);
    expect(immediate).toBe(true);
  });
  it('keeps the business date separate from next-morning display date', () => {
    const result = buildAttendanceHistoryResponse({
      startDate: query.businessDate,
      endDate: query.businessDate,
      fetchedAt: '',
      checkedCount: 1,
      anomalies: [],
      corrected: [{ ...expectation, businessDate: query.businessDate }],
    } as never);
    expect(result.items[0]).toMatchObject({
      businessDate: '2026-10-01',
      date: '2026-10-02',
    });
  });
  it('passes the actual archive work date through the gateway into the history response', async () => {
    jest.mocked(fetchBitableRecords).mockResolvedValue(records);
    const gateway = new AttendanceAutomationFeishuGateway({} as never);
    const source = await gateway.readArchivedAttendancePeriod(
      query.businessDate,
      query.businessDate,
    );
    expect(buildAttendanceHistoryResponse(source).items[0]).toMatchObject({
      businessDate: '2026-10-01',
      date: '2026-10-02',
      category: 'corrected',
    });
  });

  it('去除已有正常跨日打卡的替班加班缺卡，保留独立加班、其他人或其他点位的缺卡', async () => {
    const date = '2026-10-02';
    jest.mocked(fetchBitableRecords).mockResolvedValue([
      archiveResult({ ...expectation, status: 'substitute' }, 'employee-a', query.businessDate, {
        timeResult: 'Normal', userCheckTime: '2026-10-02 09:07:28', sourceType: 'USER',
      }),
      archiveResult(substitutionOvertime, 'employee-a', date),
      archiveResult({ ...substitutionOvertime, key: 'independent', fromLeaveSubstitution: false }, 'employee-a', date),
      archiveResult({ ...substitutionOvertime, key: 'other-employee' }, 'employee-b', date),
      archiveResult({ ...substitutionOvertime, key: 'other-direction', direction: 'OnDuty' }, 'employee-a', date),
      archiveResult({ ...substitutionOvertime, key: 'other-time', expectedAt: '2026-10-02 09:30:00' }, 'employee-a', date),
      archiveResult({ ...substitutionOvertime, key: 'unknown-employee' }, '', date),
    ]);
    const gateway = new AttendanceAutomationFeishuGateway({} as never);
    const history = await new AttendanceHistoryService(gateway).getHistory(date, date);
    expect(history.checkedCount).toBe(5);
    expect(history.anomalyCount).toBe(5);
    expect(history.items.map((item) => item.key).sort()).toEqual([
      'independent', 'other-direction', 'other-employee', 'other-time', 'unknown-employee',
    ]);
    expect(fetchBitableRecords).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({
        fieldNames: expect.arrayContaining(['钉钉员工ID']),
        filter: expect.objectContaining({
          conditions: expect.arrayContaining([
            expect.objectContaining({
              operator: 'isGreater',
              value: ['ExactDate', String(Date.parse('2026-09-30T00:00:00+08:00'))],
            }),
          ]),
        }),
      }),
    );
    const unchangedPeriod = await gateway.readArchivedAttendancePeriod(date, date);
    expect(unchangedPeriod.anomalies).toContainEqual(expect.objectContaining({ key: substitutionOvertime.key }));
  });

  it.each<Partial<DingTalkAttendanceResult>>([
    { timeResult: 'Normal', userCheckTime: null },
    { timeResult: 'Normal', userCheckTime: expectation.expectedAt, sourceType: 'SYSTEM' },
    { timeResult: 'Normal', userCheckTime: expectation.expectedAt, invalidRecordMsg: '无效打卡' },
    { timeResult: 'Normal', userCheckTime: expectation.expectedAt, sourceType: 'APPROVE', correctionEvidenceStatus: 'pending' },
  ])('没有有效正常打卡时保留替班加班缺卡 %j', async (check) => {
    const date = '2026-10-02';
    jest.mocked(fetchBitableRecords).mockResolvedValue([
      archiveResult(expectation, 'employee-a', date, check),
      archiveResult(substitutionOvertime, 'employee-a', date),
    ]);
    const gateway = new AttendanceAutomationFeishuGateway({} as never);
    const history = await new AttendanceHistoryService(gateway).getHistory(date, date);
    expect(history.items).toContainEqual(expect.objectContaining({ key: substitutionOvertime.key, category: 'missing' }));
  });

  it('相同点位已有正常补卡时保留补卡明细，去除另一个替班加班缺卡', async () => {
    const date = '2026-10-02';
    const approved = { ...substitutionOvertime, key: 'approved-overtime', fromLeaveSubstitution: false };
    jest.mocked(fetchBitableRecords).mockResolvedValue([
      archiveResult(approved, 'employee-a', date, {
        timeResult: 'Normal', sourceType: 'APPROVE', correctionEvidenceStatus: 'present',
        userCheckTime: approved.expectedAt,
      }),
      archiveResult(substitutionOvertime, 'employee-a', date),
    ]);
    const gateway = new AttendanceAutomationFeishuGateway({} as never);
    const history = await new AttendanceHistoryService(gateway).getHistory(date, date);
    expect(history.items).toMatchObject([{ key: approved.key, category: 'corrected' }]);
    expect(history.anomalyCount).toBe(0);
    expect(history.personRanking).toEqual([]);
    expect(history.buildingRanking).toEqual([]);
  });
  it('按加班原单核对跨日替班，去掉已撤销的两个点位，保留仍有效的加班', async () => {
    const start = '2026-10-01', end = '2026-10-02';
    const night = { ...substitutionOvertime, expectedAt: start + ' 18:00:00', direction: 'OnDuty' as const };
    const removed = [
      { ...night, key: '2026-10-01:building_c:overtime_night:OnDuty:甲:recRemoved' },
      { ...substitutionOvertime, key: '2026-10-02:building_c:overtime_night:OffDuty:甲:recRemoved' },
    ];
    const active = { ...night, key: '2026-10-01:building_c:overtime_night:OnDuty:甲:recActive' };
    jest.mocked(fetchBitableRecords).mockResolvedValue([
      archiveResult(removed[0], 'employee-a', start), archiveResult(removed[1], 'employee-a', end),
      archiveResult(active, 'employee-a', start),
    ]);
    const gateway = new AttendanceAutomationFeishuGateway({} as never);
    jest.spyOn(gateway, 'readAttendanceOvertimeRecords').mockResolvedValue([{
      record_id: 'recActive',
      fields: {
        加班审批: '同意', 加班工作流状态: '已审批', 加班流程进展: '已审批', 加班人员姓名: '甲', 机楼: 'C楼',
        加班开始时间: Date.parse(night.expectedAt + '+08:00'), 加班结束时间: Date.parse(substitutionOvertime.expectedAt + '+08:00'),
        请求唯一ID: 'overtime-request-leave-active',
      },
    }]);
    const result = await new AttendanceHistoryService(gateway).getHistory(start, end);
    expect(result.checkedCount).toBe(1);
    expect(result.items).toMatchObject([{ key: active.key, category: 'missing' }]);
    expect(result.personRanking[0].count).toBe(1);
    expect(result.buildingRanking[0].count).toBe(1);
  });
  it('同一补卡实例已通过且打卡正常时更新旧审批状态，其他员工或已拒绝的记录不受影响', async () => {
    const day = '2026-10-02';
    const event = { ...expectation, direction: 'OnDuty' as const, shiftLabel: '长白班' };
    const check = (processInstanceId: string) => ({
      timeResult: 'Normal', userCheckTime: event.expectedAt, sourceType: 'APPROVE',
      correctionEvidenceStatus: 'pending' as const, processInstanceId,
    });
    jest.mocked(fetchBitableRecords).mockResolvedValue([
      archiveResult(event, 'employee-a', day, check('first')),
      archiveResult({ ...event, key: 'second', name: '乙' }, 'employee-b', day, check('second')),
      correction('employee-a', 'first', event.expectedAt),
      correction('employee-b', 'second', event.expectedAt, '已拒绝'),
    ]);
    const result = await new AttendanceHistoryService(new AttendanceAutomationFeishuGateway({} as never)).getHistory(day, day);
    expect(result.items).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: '甲', category: 'corrected' }),
      expect.objectContaining({ name: '乙', category: 'other' }),
    ]));
    expect(result.personRanking).toMatchObject([{ name: '乙', count: 1 }]);
    expect(result.buildingRanking[0].count).toBe(1);
  });
  it.each(['Normal', 'Late'])('重新补卡通过后按钉钉最终结果 %s 归类，避免旧审批覆盖新结果', async timeResult => {
    const day = '2026-10-02';
    const event = { ...expectation, direction: 'OnDuty' as const, shiftLabel: '长白班' };
    const correctedAt = day + ' 10:05:00';
    jest.mocked(fetchBitableRecords).mockResolvedValue([
      archiveResult(event, 'employee-a', day, {
        sourceType: 'APPROVE', timeResult: 'Normal', correctionEvidenceStatus: 'rejected', userCheckTime: event.expectedAt,
        processInstanceId: 'old',
      }),
      correction('employee-a', 'old', day + ' 09:37:00', '已拒绝'),
      correction('employee-a', 'new', correctedAt),
    ]);
    const listAttendanceResults = jest.fn().mockResolvedValue([{
      userId: 'employee-a', checkType: 'OnDuty', sourceType: 'APPROVE', timeResult,
      baseCheckTime: Date.parse(event.expectedAt + '+08:00'), userCheckTime: Date.parse(correctedAt + '+08:00'),
    }]);
    const gateway = new AttendanceAutomationFeishuGateway({} as never, undefined, { listAttendanceResults } as never);
    const result = await new AttendanceHistoryService(gateway).getHistory(day, day);
    expect(listAttendanceResults).toHaveBeenCalledWith(expect.objectContaining({ userIds: ['employee-a'] }));
    expect(result.items).toMatchObject([{ category: timeResult === 'Late' ? 'late' : 'corrected' }]);
    expect(result.anomalyCount).toBe(timeResult === 'Late' ? 1 : 0);
  });
  it('bounds slow COS metadata reads instead of waiting sixty seconds', async () => {
    jest.useFakeTimers();
    try {
      jest.mocked(fetchBitableRecords).mockResolvedValue(records);
      const gateway = new AttendanceAutomationFeishuGateway(
        {} as never,
        { getStored: () => new Promise(() => {}) } as never,
      );
      const result = gateway.readCorrectionEvidence(query);
      await jest.advanceTimersByTimeAsync(1_001);
      await expect(result).resolves.toMatchObject({
        syncState: 'ready',
        images: [{ transport: 'proxy' }],
      });
    } finally {
      jest.useRealTimers();
    }
  });
  it('combines person/building drilldown with category without fetching', () => {
    const items = [
      { name: '甲', building: 'A楼', category: 'late' },
      { name: '甲', building: 'A楼', category: 'early' },
      { name: '乙', building: 'B楼', category: 'late' },
    ];
    expect(
      (filterAttendanceHistoryItems as any)(items, 'late', {
        kind: 'person',
        value: '甲',
      }),
    ).toEqual([items[0]]);
    expect(
      (filterAttendanceHistoryItems as any)(items, 'all', {
        kind: 'building',
        value: 'B楼',
      }),
    ).toEqual([items[2]]);
  });
  it.each(['missing', 'failed'])(
    'uses authenticated photo proxy when COS is %s',
    async (mode) => {
      jest.mocked(fetchBitableRecords).mockResolvedValue(records);
      const storage =
        mode === 'missing'
          ? undefined
          : {
              getStored: jest
                .fn()
                .mockRejectedValue(new Error('COS unavailable')),
            };
      const gateway = new AttendanceAutomationFeishuGateway(
        { axiosRef: { get: jest.fn() } } as never,
        storage as never,
      );
      await expect(
        gateway.readCorrectionEvidence(query),
      ).resolves.toMatchObject({
        syncState: 'ready',
        imageCount: 1,
        images: [{ transport: 'proxy', url: '' }],
      });
    },
  );
  it('filters history remotely by work dates instead of reading the whole table', async () => {
    jest.mocked(fetchBitableRecords).mockResolvedValue([]);
    const gateway = new AttendanceAutomationFeishuGateway({} as never);
    await gateway.readArchivedAttendancePeriod('2026-10-01', '2026-10-10');
    expect(fetchBitableRecords).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({
        filter: {
          conjunction: 'and',
          conditions: expect.arrayContaining([
            expect.objectContaining({
              field_name: '工作日期',
              operator: 'isGreater',
            }),
            expect.objectContaining({
              field_name: '工作日期',
              operator: 'isLess',
            }),
          ]),
        },
      }),
    );
  });
});
