import type { AttendanceAnomaly, DingTalkAttendanceResult } from './attendance-automation.rules';
import type { DingTalkCorrectionApproval } from './dingtalk-attendance.client';
import { selectAttendanceCorrectionReminderTargets as select } from './attendance-correction-reminder-targets';

const missing: AttendanceAnomaly = {
  key: '2026-12-01:building_a:white:OnDuty:测试甲',
  name: '测试甲',
  building: 'A楼',
  shiftLabel: '白班',
  direction: 'OnDuty',
  expectedAt: '2026-12-01 09:00:00',
  status: 'on_duty',
  reason: '未打卡',
};

const person = { userId: 'fixture-a', name: '测试 甲' };
const firstRun = '2026-12-01T01:30:00Z';
function match(anomaly = missing, overrides: Partial<DingTalkAttendanceResult> = {}): DingTalkAttendanceResult {
  return {
    expectationKey: anomaly.key,
    userId: person.userId,
    baseCheckTime: anomaly.expectedAt,
    sourceType: 'SCHEDULE_COMPARISON',
    timeResult: 'NotSigned',
    userCheckTime: null,
    ...overrides,
  };
}

function inputs(anomaly = missing, overrides: Partial<Parameters<typeof select>[0]> = {}) {
  return { anomalies: [anomaly], matched: [match(anomaly)], users: [person], capturedAt: firstRun, ...overrides };
}

describe('private attendance correction reminder targets', () => {
  it('uses the exact DingTalk identity and emits a canonical missed card point after the morning check', () => {
    expect([...select(inputs()).entries()]).toEqual([[missing.key, {
      dingId: person.userId, name: '测试甲', workDate: '2026-12-01',
      expectedAt: '2026-12-01T09:00:00+08:00', direction: 'OnDuty',
    }]]);
  });

  it('uses the previous work date for the night off-duty point across month boundaries', () => {
    const night: AttendanceAnomaly = {
      ...missing, shiftLabel: '夜班', direction: 'OffDuty',
      key: '2026-12-01:building_a:night:OffDuty:测试甲',
    };
    expect(select(inputs(night)).get(night.key)).toMatchObject({
      workDate: '2026-11-30', expectedAt: '2026-12-01T09:00:00+08:00', direction: 'OffDuty',
    });
    const onDuty = { ...night, direction: 'OnDuty' as const, key: '2026-12-01:building_a:night:OnDuty:测试甲', expectedAt: '2026-12-01 18:00:00' };
    expect(select(inputs(onDuty, { capturedAt: '2026-12-01T10:35:00Z' })).get(onDuty.key)?.workDate).toBe('2026-12-01');
  });

  it('skips points not yet due, stale snapshots, malformed dates and inconsistent schedule keys', () => {
    expect(select(inputs(missing, { capturedAt: '2026-12-01T01:00:00Z' })).size).toBe(0);
    expect(select(inputs(missing, { capturedAt: '2026-11-30T23:59:59Z' })).size).toBe(0);
    expect(select(inputs(missing, { capturedAt: '2026-12-02T01:00:00Z' })).size).toBe(0);
    expect(select(inputs({ ...missing, expectedAt: '2026-02-30 09:00:00', key: '2026-02-30:building_a:white:OnDuty:测试甲' })).size).toBe(0);
    expect(select(inputs({ ...missing, key: '2026-11-30:building_a:white:OnDuty:测试甲' })).size).toBe(0);
    expect(select(inputs({ ...missing, key: '2026-12-01:building_a:white:OffDuty:测试甲' })).size).toBe(0);
  });

  it('rejects homonyms, ambiguous source identities and a different matched DingTalk ID', () => {
    expect(select(inputs(missing, { users: [person, { userId: 'fixture-other', name: '测试甲' }] })).size).toBe(0);
    expect(select(inputs(missing, { users: [person, { userId: person.userId, name: '测试乙' }] })).size).toBe(0);
    expect(select(inputs(missing, { matched: [match(missing, { userId: 'fixture-other' })] })).size).toBe(0);
    expect(select(inputs(missing, { users: [person, { userId: 'fixture-other', name: '测试乙' }] })).size).toBe(1);
  });

  it('refuses missing, conflicting or unidentified match evidence and uncertain reasons', () => {
    expect(select(inputs(missing, { matched: [] })).size).toBe(0);
    expect(select(inputs(missing, { matched: [match(), match()] })).size).toBe(0);
    expect(select(inputs(missing, { matched: [match(missing, { baseCheckTime: '2026-12-01 08:00:00' })] })).size).toBe(0);
    expect(select(inputs(missing, { matched: [match(missing, { sourceType: null })] })).size).toBe(0);
    expect(select(inputs(missing, { matched: [match(missing, { userCheckTime: '2026-12-01 08:00:00' })] })).size).toBe(0);
    expect(select(inputs({ ...missing, reason: '未查询到有效打卡' })).size).toBe(0);
    expect(select(inputs({ ...missing, reason: '考勤结果异常' })).size).toBe(0);
  });

  it('does not open reminders for exclusions, uncertain overtime, 110 stations or shared accounts', () => {
    for (const status of ['leave', 'time_off', 'travel', 'overtime'] as const) {
      expect(select(inputs({ ...missing, status })).size).toBe(0);
    }
    expect(select(inputs({ ...missing, building: '110站', key: '2026-12-01:station_110:white:OnDuty:测试甲' })).size).toBe(0);
    const shared = { ...missing, name: '某楼值班账号', key: '2026-12-01:building_a:white:OnDuty:某楼值班账号' };
    expect(select(inputs(shared, { users: [{ ...person, name: shared.name }] })).size).toBe(0);
  });

  it('permits elapsed and direction-consistent late or early punches, not a normal or future punch', () => {
    const late = { ...missing, reason: '迟到' as const };
    expect(select(inputs(late, { matched: [match(late, { timeResult: 'SeriousLate', userCheckTime: '2026-12-01 09:15:00' })] })).size).toBe(1);
    expect(select(inputs(late, { matched: [match(late, { timeResult: 'Late', userCheckTime: '2026-12-01 09:45:00' })] })).size).toBe(0);
    expect(select(inputs(late, { matched: [match(late, { timeResult: 'Normal', userCheckTime: '2026-12-01 09:15:00' })] })).size).toBe(0);
    const early: AttendanceAnomaly = {
      ...missing, direction: 'OffDuty', reason: '早退', expectedAt: '2026-12-01 18:00:00',
      key: '2026-12-01:building_a:white:OffDuty:测试甲',
    };
    expect(select(inputs(early, { capturedAt: '2026-12-01T10:35:00Z',
      matched: [match(early, { timeResult: 'EarlyLeave', userCheckTime: '2026-12-01 17:45:00' })] })).size).toBe(1);
  });

  it('suppresses pending, applied or already approval-sourced points without suppressing a different point', () => {
    const approval: DingTalkCorrectionApproval = {
      processInstanceId: 'fixture-process', userId: person.userId, status: 'RUNNING', result: '',
      correctionTime: Date.parse('2026-12-01T09:06:00+08:00'),
      workDate: Date.parse('2026-12-01T00:00:00+08:00'),
      planText: '上班', reason: '', photoUrls: [], original: {},
    };
    expect(select(inputs(missing, { correctionApprovals: [approval] })).size).toBe(0);
    expect(select(inputs(missing, { correctionApprovals: [{ ...approval, status: 'COMPLETED', result: 'agree' }] })).size).toBe(0);
    expect(select(inputs(missing, { correctionApprovals: [{ ...approval, planText: '下班' }] })).size).toBe(1);
    expect(select(inputs(missing, { correctionApprovals: [{ ...approval, status: 'COMPLETED', result: 'refuse' }] })).size).toBe(1);
    expect(select(inputs(missing, { matched: [match(missing, { sourceType: 'APPROVE', correctionEvidenceStatus: 'pending' })] })).size).toBe(0);
  });

  it('deduplicates one verified punch across same-time schedule expectations', () => {
    const alternative = { ...missing, building: 'B楼', key: '2026-12-01:building_b:white:OnDuty:测试甲' };
    expect([...select(inputs(missing, {
      anomalies: [missing, alternative], matched: [match(), match(alternative)],
    })).keys()]).toEqual([missing.key]);
  });
});
