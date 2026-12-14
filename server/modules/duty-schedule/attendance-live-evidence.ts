import {
  punchSubject,
  type AttendancePunchJournal,
} from '../attendance-correction/attendance-punch-journal';
import type {
  AttendanceAnomaly,
  AttendanceExpectation,
} from './attendance-automation.rules';
import type {
  DingTalkAttendanceRawDetail as Detail,
  DingTalkDirectoryUser,
} from './dingtalk-attendance.client';
import type { AttendanceMorningBriefInput } from './attendance-morning-brief.card';
import type { PersonalAttendanceAnomalyCardInput } from './attendance-automation.card';

export type Feed = { org: string; journal: AttendancePunchJournal };
export type FinalTask = 'morning-off-duty-check' | 'evening-off-duty-check';
export type WatchPoint = { item: AttendanceAnomaly; userId: string };
export type Resolution = WatchPoint & {
  actual: number;
  result: 'Normal' | 'Late' | 'EarlyLeave';
  source: string;
};
export interface AttendanceDelivery {
  date: string;
  task: FinalTask;
  executionId?: string;
  from: number;
  points: WatchPoint[];
  personal: {
    messageId: string;
    input: PersonalAttendanceAnomalyCardInput;
    actionKeys: string[];
  }[];
  brief?: { messageId: string; input: AttendanceMorningBriefInput };
  pending?: {
    changes: Resolution[];
    applied?: boolean;
    archived?: boolean;
    patched?: string[];
    followUp?: boolean;
  };
}
export const time = (value: string | number | null) =>
  typeof value === 'number'
    ? value
    : !value
      ? NaN
      : /^\d+$/.test(value)
        ? Number(value)
        : Date.parse(
            /(Z|[+-]\d\d:?\d\d)$/i.test(value)
              ? value
              : value.replace(' ', 'T') + '+08:00',
          );
export const localTime = (ms: number) =>
  new Date(ms + 28800000).toISOString().slice(0, 19).replace('T', ' ');
const HOUR = 3600_000;
export const targetFor = (org: string, point: WatchPoint) => {
  const at = time(point.item.expectedAt);
  return {
    subject: punchSubject(org, point.userId),
    start: at - 3 * HOUR,
    end: at + 3 * HOUR,
  };
};
export const canRepair = (e: AttendanceAnomaly) =>
  ['未打卡', '未查询到有效打卡', '旷工', '迟到', '早退'].includes(e.reason);
export function uniqueDirectory(users: readonly DingTalkDirectoryUser[]) {
  const ids = new Map<string, Set<string>>();
  const key = (str: string) => str.replace(/\s+/g, '');
  for (const u of users) {
    const n = key(u.name || '');
    if (!n || !u.userId) continue;
    if (!ids.has(n)) ids.set(n, new Set());
    ids.get(n)!.add(u.userId);
  }
  return (name: string) => {
    const matches = ids.get(key(name));
    return matches?.size === 1 ? [...matches][0] : undefined;
  };
}

// An untyped Stream event is a reason to verify, never proof of direction.
export function selectLiveSources(
  plan: readonly AttendanceExpectation[],
  users: DingTalkDirectoryUser[],
  feed?: Feed,
) {
  const find = uniqueDirectory(users);
  const byUser = new Map<string, AttendanceExpectation[]>();
  for (const e of plan) {
    const id = find(e.name);
    if (!id) continue;
    if (!byUser.has(id)) byUser.set(id, []);
    byUser.get(id)!.push(e);
  }
  const confirmed: Detail[] = [];
  const userIds: string[] = [];
  for (const [userId, points] of byUser) {
    const rows: Detail[] = [];
    for (const e of points) {
      const base = time(e.expectedAt);
      if (
        !feed ||
        e.status === 'overtime' ||
        points.filter(
          (x) => x.direction === e.direction && x.expectedAt === e.expectedAt,
        ).length > 1
      )
        break;
      const punches = feed.journal.punches({
        subject: punchSubject(feed.org, userId),
        start: base - 3 * HOUR,
        end: base + 3 * HOUR,
      });
      if (
        !punches.length ||
        punches.some((p) => p.replay || !p.direction || !p.base)
      )
        break;
      const matches = punches.filter(
        (p) => p.direction === e.direction && Number(p.base) === base,
      );
      if (!matches.length) break;
      const actual = Number(
        matches[e.direction === 'OnDuty' ? 0 : matches.length - 1].at,
      );
      rows.push({
        userId,
        checkType: e.direction,
        baseCheckTime: base,
        userCheckTime: actual,
        id: null,
        sourceType: 'USER',
        workDate: e.expectedAt.slice(0, 10) + ' 00:00:00',
        timeResult: null,
        invalidRecordMsg: null,
        locationResult: null,
        userAddress: null,
        userLongitude: null,
        userLatitude: null,
        outsideRemark: null,
        deviceId: null,
        original: { stream: true },
      });
    }
    if (rows.length === points.length) confirmed.push(...rows);
    else userIds.push(userId);
  }
  return { userIds, confirmed };
}

// Late corrections require an exact scheduled point. Do not use nearest punches
// from a neighbouring shift, system comparisons or in-flight approvals.
export function verifyPoint(
  point: WatchPoint,
  details: readonly Detail[],
): Resolution | undefined {
  const { item, userId } = point;
  const base = time(item.expectedAt);
  const rows = details
    .filter(
      (d) =>
        d.userId === userId &&
        d.checkType === item.direction &&
        time(d.baseCheckTime) === base &&
        !d.invalidRecordMsg &&
        Number.isFinite(time(d.userCheckTime)) &&
        time(d.userCheckTime) > 0 &&
        !/SYSTEM|APPROVE|SCHEDULE_COMPARISON/i.test(d.sourceType || '') &&
        !d.original?.procInstId &&
        !d.original?.derived &&
        (!d.timeResult ||
          !['NotSigned', 'Absenteeism'].includes(d.timeResult) ||
          (time(d.userCheckTime) === base && !!d.sourceType)),
    )
    .sort((a, b) => time(a.userCheckTime) - time(b.userCheckTime));
  const chosen = rows[item.direction === 'OnDuty' ? 0 : rows.length - 1];
  if (!chosen) return;
  const actual = time(chosen.userCheckTime);
  const result =
    item.direction === 'OnDuty'
      ? actual > base
        ? 'Late'
        : 'Normal'
      : actual < base
        ? 'EarlyLeave'
        : 'Normal';
  if ((item.reason === '迟到' || item.reason === '早退') && result !== 'Normal')
    return;
  return { item, userId, actual, result, source: chosen.sourceType || 'USER' };
}
export function updateAnomalies(
  items: AttendanceAnomaly[],
  changes: Resolution[],
) {
  return items.flatMap((item) => {
    const change = changes.find(
      (c) =>
        c.item.key === item.key &&
        c.item.expectedAt === item.expectedAt &&
        c.item.direction === item.direction &&
        c.item.name === item.name,
    );
    if (!change) return [item];
    if (change.result === 'Normal') return [];
    const reason: AttendanceAnomaly['reason'] =
      change.result === 'Late' ? '迟到' : '早退';
    return [{ ...item, reason }];
  });
}
export function updatedSections(
  sections: AttendanceMorningBriefInput['sections'],
  changes: Resolution[],
) {
  return sections.map((s) => {
    const anomalies = updateAnomalies(s.anomalies, changes);
    return {
      ...s,
      anomalies,
      normalCount: s.normalCount + s.anomalies.length - anomalies.length,
    };
  });
}
