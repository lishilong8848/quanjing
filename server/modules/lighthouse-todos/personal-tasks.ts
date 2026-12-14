import type { MeetingSnapshot } from '../../../shared/meeting-management.interface';
import type { SystemMonthlyReportDashboard } from '../../../shared/system-monthly-report.interface';
import { buildSystemMonthlyReportPersonalTodos } from '../../../shared/system-monthly-report-todos';
import {
  buildSystemMonthlyReportScope,
  projectSystemMonthlyReportDashboard,
} from '../system-monthly-report/system-monthly-report-access';

export type Task = {
  kind: 'monthly_report' | 'meeting' | 'attendance' | 'purchase' | 'inbound' | 'outbound' | 'leave' | 'overtime';
  id: string;
  scope: string;
  title: string;
  status: string;
  dueAt?: string;
};

export function building(value: string) {
  return /^(?:南通\s*[-－]?\s*)?([A-EH]|110)(?:楼|站)?$/u.exec(value.trim())?.[1];
}

function deadline(day?: string | null) {
  if (!day || !/^\d{4}-\d{2}-\d{2}$/.test(day)) return {};
  const date = new Date(day + 'T00:00:00Z');
  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== day) return {};
  return { dueAt: day + 'T23:59:59+08:00' };
}

export function reportTasks(
  data: SystemMonthlyReportDashboard, openId: string, scopes: string[],
  allowed: (action: 'approve' | 'create') => boolean,
): Task[] {
  if (data.stale) throw new Error('月报待更新');
  if (!data.period.editable) return [];
  // Never use the broad administrator projection or fall back to same-name people.
  const mine = buildSystemMonthlyReportScope({
    kind: 'person', principalFingerprint: 'read-only',
    person: { id: openId, openId, name: '' },
  }, data);
  const view = projectSystemMonthlyReportDashboard(data, mine);
  const { year, month, milestones } = data.period;
  const result: Task[] = [];
  for (const { room, action } of buildSystemMonthlyReportPersonalTodos(view.rooms)) {
    const scope = building(room.room);
    if (!scope || !scopes.includes(scope)) continue;
    const original = data.rooms.find(entry => entry.recordId === room.recordId);
    if (action.kind === 'review') {
      if (!allowed('approve') || !data.schedule.some(row =>
        row.room === room.room && row.round === action.round && row.reviewer.openId === openId &&
        row.year === year && row.month === month)) continue;
    } else if (!allowed('create') || !original ||
               ![...original.submitters, ...original.leaders].some(person => person.openId === openId)) continue;
    const step = action.kind === 'submit' ? action.stage + '_submit' : action.round + '_review';
    const due = milestones.find(item => item.key === step && item.calendarSupported)?.date;
    result.push({
      id: [year, month, room.recordId, step].join(':'), kind: 'monthly_report', scope,
      title: year + '年' + month + '月 ' + room.room + ' ' + action.label,
      status: action.kind === 'review' ? '待审核' : '待提交',
      ...deadline(due),
    });
  }
  return result;
}

export function meetingTasks(snapshot: MeetingSnapshot, openId: string, scopes: string[]): Task[] {
  if (snapshot.syncState !== 'ready') throw new Error('会议待更新');
  const result: Task[] = [];
  for (const item of snapshot.latestActions?.items ?? []) {
    if (item.assignee?.kind !== 'employee' || item.assignee.openId !== openId || !item.id) continue;
    const buildings = [...new Set(item.buildings.map(building))];
    const scope = buildings[0];
    if (buildings.length !== 1 || !scope || !scopes.includes(scope) || !item.content.trim()) continue;
    result.push({
      id: item.id, kind: 'meeting', scope, title: item.content.trim().slice(0, 260), status: '待跟进',
      ...deadline(item.dueText),
    });
  }
  return result;
}
