import {
  isOnDutyLate,
  type AttendanceAnomaly,
  type AttendanceDirection,
  type DingTalkAttendanceResult,
} from './attendance-automation.rules';
import type {
  DingTalkCorrectionApproval,
  DingTalkDirectoryUser,
} from './dingtalk-attendance.client';

export interface AttendanceCorrectionReminderTarget {
  dingId: string;
  name: string;
  workDate: string;
  expectedAt: string;
  direction: AttendanceDirection;
}

interface ReminderInput {
  anomalies: readonly AttendanceAnomaly[];
  matched: readonly DingTalkAttendanceResult[];
  users: readonly DingTalkDirectoryUser[];
  correctionApprovals?: readonly DingTalkCorrectionApproval[];
  capturedAt: string | number | Date;
}

const SHANGHAI_OFFSET = 8 * 60 * 60 * 1000;
const MATCH_WINDOW = 90 * 60 * 1000;
const CAMPUS_KEY = /^(\d{4}-\d{2}-\d{2}):building_([abcdeh]):(white|night|long_white):(OnDuty|OffDuty):([^:]+)$/u;
const SHARED_NAME = /值班|值守|共享账号|公共账号|共用账号|公用账号|测试账号|机器人|运维小帮手|班组账号/u;
const IN_SCOPE = new Set(['on_duty', 'substitute', 'vacancy_substitute']);

/**
 * Finds candidates in the completed final attendance snapshot. This is not
 * authorisation to create a correction: the authenticated click still checks
 * the exact DingTalk schedule point and pending approval before submission.
 */
export function selectAttendanceCorrectionReminderTargets(input: ReminderInput): ReadonlyMap<string, AttendanceCorrectionReminderTarget> {
  const output = new Map<string, AttendanceCorrectionReminderTarget>();
  const captured = captureEpoch(input.capturedAt);
  const captureDate = shanghaiDay(captured);
  if (!captureDate) return output;

  const idsByName = new Map<string, Set<string>>();
  const namesById = new Map<string, Set<string>>();
  for (const user of input.users) {
    const name = normalizedName(user.name);
    if (!name || typeof user.userId !== 'string' || !user.userId.trim() || user.userId !== user.userId.trim()) continue;
    add(idsByName, name, user.userId);
    add(namesById, user.userId, name);
  }
  const matches = group(input.matched, (row) => row.expectationKey);
  const approvals = group(input.correctionApprovals ?? [], (row) => row.userId);
  const inputKeys = group(input.anomalies, (row) => row.key);
  const seen = new Set<string>();

  for (const anomaly of input.anomalies) {
    if (!IN_SCOPE.has(anomaly.status) || inputKeys.get(anomaly.key)?.length !== 1) continue;
    const name = normalizedName(anomaly.name);
    if (!name || SHARED_NAME.test(name)) continue;
    const key = CAMPUS_KEY.exec(anomaly.key);
    const expected = wallTime(anomaly.expectedAt);
    if (!key || !expected || expected.epoch >= captured || expected.date !== captureDate) continue;
    const [, businessDate, campus, shift, direction, keyName] = key;
    if (name !== normalizedName(keyName) || direction !== anomaly.direction || anomaly.building !== campus.toUpperCase() + '楼') continue;
    if (businessDate !== expected.date) continue;
    // Schedule expectations encode the check date (not the shift start date).
    const businessStart = wallTime(businessDate + ' 00:00:00')!;
    const workDate = shift === 'night' && direction === 'OffDuty'
      ? shanghaiDay(businessStart.epoch - 24 * 60 * 60 * 1000)
      : businessDate;

    const possibleIds = idsByName.get(name);
    const matched = matches.get(anomaly.key);
    if (possibleIds?.size !== 1 || matched?.length !== 1) continue;
    const [dingId] = possibleIds;
    const [result] = matched;
    if (namesById.get(dingId)?.size !== 1 || result.userId !== dingId ||
      attendanceEpoch(result.baseCheckTime) !== expected.epoch ||
      !isCorrectableResult(anomaly, result, expected.epoch, captured)) continue;
    if (approvals.get(dingId)?.some((approval) => coversPoint(approval, workDate, expected, anomaly.direction))) continue;

    const pointKey = JSON.stringify([dingId, workDate, expected.text, anomaly.direction]);
    if (seen.has(pointKey)) continue;
    seen.add(pointKey);
    output.set(anomaly.key, {
      dingId,
      name: anomaly.name.trim(),
      workDate,
      expectedAt: expected.text,
      direction: anomaly.direction,
    });
  }
  return output;
}

function isCorrectableResult(anomaly: AttendanceAnomaly, result: DingTalkAttendanceResult, expected: number, captured: number): boolean {
  if (typeof result.sourceType !== 'string' || !result.sourceType.trim() ||
    /APPROVE/iu.test(result.sourceType) || result.correctionEvidenceStatus) return false;
  const code = result.timeResult;
  const actual = attendanceEpoch(result.userCheckTime);
  switch (anomaly.reason) {
    case '未打卡': return code === 'NotSigned' && result.userCheckTime === null;
    case '旷工': return code === 'Absenteeism' && result.userCheckTime === null;
    case '迟到': return anomaly.direction === 'OnDuty' && (code === 'Late' || code === 'SeriousLate') &&
      isOnDutyLate(actual, expected) && actual <= captured;
    case '早退': return anomaly.direction === 'OffDuty' && (code === 'Early' || code === 'EarlyLeave') &&
      Number.isFinite(actual) && actual < expected && actual <= captured;
    default: return false;
  }
}

function coversPoint(approval: DingTalkCorrectionApproval, workDate: string, expected: NonNullable<ReturnType<typeof wallTime>>, direction: AttendanceDirection): boolean {
  const status = typeof approval.status === 'string' ? approval.status.trim().toUpperCase() : '';
  const result = typeof approval.result === 'string' ? approval.result.trim().toUpperCase() : '';
  if (/^(?:REFUSE|REJECTED|DENY|CANCELLED|CANCELED|TERMINATED)$/u.test(result) ||
    /^(?:CANCELLED|CANCELED|TERMINATED)$/u.test(status)) return false;
  if (!/^(?:RUNNING|NEW|APPROVING|PENDING)$/u.test(status) &&
    !/^(?:AGREE|APPROVED|PASS)$/u.test(result)) return false;
  const onDuty = /上班/u.test(approval.planText);
  const offDuty = /下班/u.test(approval.planText);
  if (onDuty !== offDuty && (onDuty ? 'OnDuty' : 'OffDuty') !== direction) return false;
  const approvalDate = shanghaiDay(approval.workDate ?? NaN);
  if (approvalDate && approvalDate !== workDate && approvalDate !== expected.date) return false;
  const actual = approval.correctionTime;
  if (actual !== null && Number.isFinite(actual) && actual > 0) {
    return Math.abs(actual - expected.epoch) <= MATCH_WINDOW;
  }
  // A known active approval with a matching business date but no point time
  // is ambiguous enough that offering a second application would be unsafe.
  return Boolean(approvalDate);
}

function normalizedName(name: unknown): string {
  return typeof name === 'string' ? name.normalize('NFKC').replace(/\s+/gu, '') : '';
}

function wallTime(value: unknown): { text: string; date: string; epoch: number } | undefined {
  if (typeof value !== 'string') return undefined;
  const match = /^(\d{4}-\d{2}-\d{2})[ T]((?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d)(?:\+08:00)?$/u.exec(value);
  if (!match) return undefined;
  const text = match[1] + 'T' + match[2] + '+08:00';
  const epoch = Date.parse(text);
  if (shanghaiDay(epoch) !== match[1]) return undefined;
  return { text, date: match[1], epoch };
}

function attendanceEpoch(value: unknown): number {
  if (typeof value === 'number') return value;
  if (typeof value === 'string' && /^\d{13}$/u.test(value)) return Number(value);
  return wallTime(value)?.epoch ?? NaN;
}

function captureEpoch(value: ReminderInput['capturedAt']): number {
  if (value instanceof Date) return value.getTime();
  if (typeof value === 'number') return value;
  return typeof value === 'string' && /(?:Z|\+08:00)$/u.test(value) ? Date.parse(value) : NaN;
}

function shanghaiDay(epoch: number): string {
  const local = new Date(epoch + SHANGHAI_OFFSET);
  return Number.isFinite(local.getTime()) ? local.toISOString().slice(0, 10) : '';
}

function add(map: Map<string, Set<string>>, key: string, value: string) {
  const items = map.get(key) ?? new Set<string>();
  items.add(value);
  map.set(key, items);
}

function group<T>(items: readonly T[], key: (value: T) => string): Map<string, T[]> {
  const output = new Map<string, T[]>();
  for (const item of items) {
    const current = key(item);
    const group = output.get(current) ?? [];
    group.push(item);
    output.set(current, group);
  }
  return output;
}
