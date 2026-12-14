import { projectAssistantPeople } from '../../server/modules/bitable-sync/nantong-assistant-people';

describe('assistant personnel projections from authorized page snapshots', () => {
  const shift = { scheduleDate: '2026-12-31', building: 'building_h', shift: 'night', team: 'shift_a',
    dutyStaffActual: ['值班甲'], actualDutyStaff: '旧名单', leaveStaff: ['请假乙'], substituteStaff: ['替班丙', '替班丁'], travelStaff: ['出差戊'] };

  it('preserves shift-level assignments and never pairs unrelated parallel lists', () => {
    const snapshot = { schedules: [{ ...shift, leaveAssignments: [
      { requestRecordId: 'private-id', leaveStaffName: '请假乙', substituteStaff: ['替班丙', '替班丁'],
        leaveHours: 15, startAt: '2026-12-31T10:00:00Z', endAt: '2027-01-01T01:00:00Z', reason: 'private-reason' },
      { leaveStaffName: '出差戊', substituteStaff: [], leaveHours: 8, isBusinessTravel: true },
    ] }, { ...shift, building: 'station_110', shift: 'white', leaveAssignments: [] }] };
    const result = projectAssistantPeople(snapshot, 'shift-leave-assignments');
    expect(result).toMatchObject({ dataIncomplete: true, assistantLeaveAssignments: [
      { scheduleDate: '2026-12-31', building: 'H楼', shift: '夜班', team: 'A班', shiftLeaveHours: 15,
        leaveStaff: '请假乙', substituteStaff: ['替班丙', '替班丁'], leaveStart: '2026-12-31 18:00', leaveEnd: '2027-01-01 09:00' },
      { travelStaff: '出差戊', shiftTravelHours: 8, substituteStaff: [] },
    ] });
    expect(JSON.stringify(result)).not.toMatch(/private-|值班甲|110站/);
    expect(projectAssistantPeople(snapshot, 'schedule-month')?.schedules).toMatchObject([
      { building: 'H楼', actualDutyStaff: ['值班甲'], leaveStaff: ['请假乙'] }, { building: '110站', shift: '白班' },
    ]);
    expect(snapshot.schedules[0].building).toBe('building_h');
  });

  it('uses the same approved change fields for the register and execution status', () => {
    const source = { changes: [{ title: '测试变更', buildings: ['南通D楼', 'building_b'], type: '维护',
      startDate: '2026-12-12 09:00:00', endDate: '2026-12-12T10:00:00+08:00', actualStartDate: '2026-12-12 09:30',
      plannedDelayStartDate: '2026-12-12 09:20', scheduleStatus: 'in-progress', workflowStatus: '已通过', hasSummaryReport: false,
      planDocuments: [{ fileToken: 'private-token' }], delayReason: 'private-reason', delayEvidence: ['private-evidence'],
      executor: 'ou_private', bitableRecordId: 'private-id', recordUrl: 'https://example.invalid' }] };
    const result = projectAssistantPeople(source, 'change-execution')?.assistantChanges;
    expect(result).toMatchObject([{ title: '测试变更', buildings: ['D楼', 'B楼'], statusLabel: '实施中', changeType: '维护',
      endTime: '2026-12-12 10:00', actualStart: '2026-12-12 09:30', delayedStart: '2026-12-12 09:20',
      changeWorkflow: '已通过', reportState: '未见报告' }]);
    expect(projectAssistantPeople(source, 'change-drill-register')?.changes).toEqual(result);
    expect(JSON.stringify(result)).not.toMatch(/private|https|planDocuments|delayEvidence/);
  });

  it('never narrows an ambiguous multi-building record to the first known building', () => {
    const result = projectAssistantPeople({ changes: [{ title: '跨楼', buildings: ['D楼', '未识别'] }] }, 'change-execution');
    expect(result).toMatchObject({ dataIncomplete: true, assistantChanges: [{ buildings: undefined }] });
  });

  it('uses the original progress when the lifecycle is null and never guesses from past dates', () => {
    const result = projectAssistantPeople({ changes: [
      { title: '测试甲', scheduleStatus: null, progress: '进行中', endDate: '2020-01-01' },
      { title: '测试乙', scheduleStatus: null, endDate: '2020-01-01' },
    ] }, 'change-execution');
    expect(result?.assistantChanges).toMatchObject([{ statusLabel: '进行中' }, { statusLabel: undefined }]);
  });

  it('uses attendance categories, distinguishes both dates overnight and carries freshness flags', () => {
    const result = projectAssistantPeople({ stale: true, sourceStatus: 'partial', sourceSync: { state: 'refreshing', token: 'private-token' },
      startDate: '2026-12-11', endDate: '2026-12-12', items: ['late', 'early', 'missing', 'corrected', 'other'].map(category => ({
        date: '2026-12-12', businessDate: '2026-12-11', building: '110站', direction: 'OffDuty', expectedAt: '2026-12-12 09:00:00',
        category, categoryLabel: 'private-label', key: 'private-key', reason: 'private-reason',
      })) }, 'attendance-history');
    expect(result).toMatchObject({ stale: true, sourceStatus: 'partial', sourceSync: { state: 'refreshing' },
      range: { from: '2026-12-11', through: '2026-12-12' }, items: ['迟到', '早退', '未打卡且未补卡', '补卡后正常', '其他异常']
        .map(statusLabel => ({ statusLabel, businessDate: '2026-12-11', date: '2026-12-12', pointLabel: '下班', expectedAt: '2026-12-12 09:00' })) });
    expect(JSON.stringify(result)).not.toContain('private');
  });

  it('separates leave from travel and pending from confirmed overtime, excluding the original sensitive records', () => {
    const source = { range: { startDate: '2026-12-01', endDate: '2026-12-31' }, people: [
      { name: '员工甲', building: 'E楼', openId: 'private-id', details: {
        leave: [{ leaveType: '年假', hours: 4, legacyStartDateFallback: true, reason: 'private-reason' },
          { travel: true, hours: 6 }, { leaveType: '差旅', hours: 2 }],
        overtime: [{ hours: 3, disposition: '调休', legacyDefaultedDisposition: true, recordId: 'private-id' }],
        pendingOvertime: [{ hours: 1, disposition: 'private-disposition' }],
      } },
    ] };
    const leave = projectAssistantPeople(source, 'leave-hour-details');
    const travel = projectAssistantPeople(source, 'travel-hour-details');
    const overtime = projectAssistantPeople(source, 'overtime-hour-details');
    expect(leave).toMatchObject({ range: { from: '2026-12-01', through: '2026-12-31' },
      assistantLeaveDetails: [{ name: '员工甲', building: 'E楼', leaveType: '年假', hours: 4, hourBasis: '历史记录按开始日计' }] });
    expect(travel?.assistantTravelDetails).toMatchObject([{ hours: 6 }, { hours: 2 }]);
    expect(overtime?.assistantOvertimeDetails).toMatchObject([
      { hours: 3, statusLabel: '已确认加班', disposition: '调休', hourBasis: '历史记录默认调休' },
      { hours: 1, statusLabel: '待确认加班', hourBasis: '计划工时' },
    ]);
    expect(JSON.stringify([leave, travel, overtime])).not.toContain('private');
  });

  it('flags malformed snapshots and skips unrelated sources', () => {
    expect(projectAssistantPeople({ people: [null, { details: {} }] }, 'travel-hour-details')).toMatchObject({ dataIncomplete: true });
    expect(projectAssistantPeople({ items: [] }, 'attendance-history')).toMatchObject({ items: [] });
    expect(projectAssistantPeople({ issues: [] }, 'cross-inspection')).toBeUndefined();
    expect(projectAssistantPeople(null, 'schedule-month')).toBeUndefined();
  });
});
