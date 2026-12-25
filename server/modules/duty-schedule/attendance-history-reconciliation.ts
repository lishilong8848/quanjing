import { extractDisplayText, getRecordId, type BitableRecordItem } from '@server/common/feishu/bitable-direct-read';
import {
  attendanceTimestamp, classifyAttendanceExpectations, isOnDutyLate,
  type AttendanceAnomaly, type AttendanceExpectation,
} from './attendance-automation.rules';
import { buildApprovedOvertimeExpectations } from './attendance-overtime';
import type { DingTalkAttendanceQuery, DingTalkAttendanceRawResult } from './dingtalk-attendance.client';

export interface HistoryResult {
  businessDate: string;
  userId: string;
  expectation: AttendanceExpectation;
  reason: AttendanceAnomaly['reason'] | null;
  syncTime: number;
  corrected: boolean;
  fromLeaveSubstitution: boolean;
  verifiedNormalPunch: boolean;
  approval?: { instanceId: string; actualAt: number | null; normal: boolean };
}

interface ApprovedCorrection {
  instanceId: string;
  userId: string;
  direction: AttendanceExpectation['direction'];
  actualAt: number;
  syncTime: number;
  status: string;
}

type ReadResults = (query: DingTalkAttendanceQuery) => Promise<DingTalkAttendanceRawResult[]>;

export async function reconcileHistoryResults<T extends HistoryResult>(input: {
  latest: readonly T[];
  records: readonly BitableRecordItem[];
  startDate: string;
  endDate: string;
  readOvertime: () => Promise<BitableRecordItem[]>;
  readResults?: ReadResults;
}): Promise<T[]> {
  const inPeriod = (row: T) => row.businessDate >= input.startDate && row.businessDate <= input.endDate;
  const current = input.latest.filter(inPeriod);
  const stale = await inactiveSubstitutions(current, input.readOvertime);
  const results = input.latest.filter(row => !stale.has(row.expectation.key));
  await reconcileCorrections(results.filter(inPeriod), input.records, input.readResults);
  return results;
}

// A leave substitution can be replaced after its two punch points have already been archived.
async function inactiveSubstitutions(rows: readonly HistoryResult[], readOvertime: () => Promise<BitableRecordItem[]>) {
  const inactive = new Set<string>();
  const candidates = rows.filter(row => row.fromLeaveSubstitution && row.userId &&
    ['未打卡', '未查询到有效打卡'].includes(row.reason || '') &&
    /:rec[A-Za-z0-9_-]+$/u.test(row.expectation.key));
  if (!candidates.length) return inactive;
  const overtime = new Map((await readOvertime()).map(row => [getRecordId(row), row]));
  for (const { expectation } of candidates) {
    const source = overtime.get(expectation.key.split(':').pop()!);
    if (!source) {
      inactive.add(expectation.key);
      continue;
    }
    const active = buildApprovedOvertimeExpectations([source], expectation.expectedAt.slice(0, 10));
    if (!active.some(event => event.direction === expectation.direction && event.expectedAt === expectation.expectedAt &&
      event.name.replace(/\s/g, '') === expectation.name.replace(/\s/g, ''))) {
      inactive.add(expectation.key);
    }
  }
  return inactive;
}

function approvedCorrections(records: readonly BitableRecordItem[]): ApprovedCorrection[] {
  const approvals = new Map<string, ApprovedCorrection>();
  const ambiguous = new Set<string>();
  for (const { fields = {} } of records) {
    const text = (key: string) => extractDisplayText(fields[key]).trim();
    if (text('记录类型') !== '补卡审批') continue;
    const userId = text('钉钉员工ID');
    const instanceId = text('补卡审批实例ID');
    const direction = text('打卡类型');
    const actualAt = attendanceTimestamp(text('应打卡时间'));
    if (!userId || !instanceId || !['上班', '下班'].includes(direction) || !(actualAt > 0)) continue;
    const status = text('补卡状态');
    const syncTime = attendanceTimestamp(text('同步时间')) || 0;
    const previous = approvals.get(instanceId);
    if (previous) {
      if (previous.userId !== userId || previous.actualAt !== actualAt ||
        previous.direction !== (direction === '上班' ? 'OnDuty' : 'OffDuty') ||
        (previous.syncTime === syncTime && previous.status !== status)) ambiguous.add(instanceId);
      if (previous.syncTime >= syncTime) continue;
    }
    approvals.set(instanceId, {
      instanceId, userId, actualAt,
      direction: direction === '上班' ? 'OnDuty' : 'OffDuty',
      syncTime, status,
    });
  }
  return [...approvals.values()].filter(approval => approval.status === '已通过' && !ambiguous.has(approval.instanceId));
}

function markCorrected(row: HistoryResult, approval: ApprovedCorrection) {
  row.reason = null;
  row.corrected = true;
  row.verifiedNormalPunch = true;
  row.syncTime = Math.max(row.syncTime, approval.syncTime);
}

async function reconcileCorrections(
  rows: readonly HistoryResult[], records: readonly BitableRecordItem[], readResults?: ReadResults,
) {
  const approvals = approvedCorrections(records);
  if (!approvals.length) return;
  const checks = new Map<string, Array<{ row: HistoryResult; approval: ApprovedCorrection }>>();
  const claims = new Map<string, number>();
  for (const row of rows) {
    if (!row.userId || (!row.reason && !row.approval)) continue;
    const expected = attendanceTimestamp(row.expectation.expectedAt);
    const matches = approvals.filter(approval => approval.userId === row.userId &&
      approval.direction === row.expectation.direction && Math.abs(approval.actualAt - expected) <= 90 * 60_000 &&
      new Date(approval.actualAt + 8 * 3600_000).toISOString().slice(0, 10) === row.expectation.expectedAt.slice(0, 10));
    if (matches.length !== 1) continue;
    const [approval] = matches;
    const direct = row.approval?.normal && row.approval.instanceId === approval.instanceId &&
      row.approval.actualAt === approval.actualAt;
    const couldBeLate = row.expectation.direction === 'OnDuty'
      ? isOnDutyLate(approval.actualAt, expected) : approval.actualAt < expected;
    if (direct && !couldBeLate) {
      // A later approval for the very same punch supersedes a pending snapshot.
      markCorrected(row, approval);
      continue;
    }
    // A replacement application, or a correction outside the scheduled minute, needs the actual DingTalk result.
    if (!readResults || (row.reason && !['补卡审批未通过', '未打卡', '未查询到有效打卡'].includes(row.reason))) continue;
    if (!row.reason && row.approval?.actualAt === approval.actualAt && !couldBeLate) continue;
    const day = row.expectation.expectedAt.slice(0, 10);
    const entries = checks.get(day) || [];
    entries.push({ row, approval });
    checks.set(day, entries);
    claims.set(approval.instanceId, (claims.get(approval.instanceId) || 0) + 1);
  }
  if (!readResults) return;
  for (const [day, entries] of checks) {
    const candidates = entries.filter(({ approval }) => claims.get(approval.instanceId) === 1);
    if (!candidates.length) continue;
    const userIds = [...new Set(candidates.map(({ row }) => row.userId))];
    const results = await readResults({ start: day + ' 00:00:00', end: day + ' 23:59:59', userIds });
    for (const { row, approval } of candidates) {
      const matches = results.filter(result => result.userId === row.userId &&
        result.checkType === row.expectation.direction && result.sourceType === 'APPROVE' &&
        attendanceTimestamp(result.baseCheckTime) === attendanceTimestamp(row.expectation.expectedAt) &&
        attendanceTimestamp(result.userCheckTime) === approval.actualAt &&
        (!result.procInstId || result.procInstId === approval.instanceId) &&
        !result.original?.invalidRecordMsg && result.locationResult !== 'NotSigned');
      if (matches.length !== 1) continue;
      const [actual] = matches;
      const classified = classifyAttendanceExpectations([row.expectation], [{
        expectationKey: row.expectation.key, timeResult: actual.timeResult,
        userCheckTime: String(actual.userCheckTime), sourceType: actual.sourceType,
      }]);
      if (classified.normal.length) {
        markCorrected(row, approval);
      } else if (classified.anomalies.length) {
        row.corrected = false;
        row.verifiedNormalPunch = false;
        row.reason = classified.anomalies[0].reason;
        row.syncTime = Math.max(row.syncTime, approval.syncTime);
      }
    }
  }
}
