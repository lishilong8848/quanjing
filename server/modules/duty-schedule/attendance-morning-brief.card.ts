import type { AttendanceSummarySection } from './attendance-automation.card';
import type { DailyOperationsPatrolReport } from './daily-operations-patrol.types';
import { buildPatrolPueSection, patrolPanel, type PatrolCardElement } from './daily-operations-patrol.card';
import type { MonthlyPatrolProgress } from '../../../shared/monthly-patrol-progress';
import { buildFollowUpEntryButton } from '../bitable-sync/today-operations-follow-up-card';
import { buildMonthlyProgress } from './attendance-morning-progress.card';

const MAX_CARD_BYTES = 30 * 1024;

export interface AttendanceMorningBriefInput {
  reportDate: string;
  fetchedAt: string;
  sections: AttendanceSummarySection[];
  patrol: DailyOperationsPatrolReport | null;
  monthlyProgress?: MonthlyPatrolProgress;
  monthlyProgressLinks?: { monthlyOperations: string; training: string };
  archiveRecordCount?: number;
  scheduleUrl: string;
  dashboardUrl: string;
  followUpCardId?: string;
  attendanceUnavailableReason?: string;
  archiveRecheckUnresolved?: number;
  alarmTagAnomalies?: { date: string; count: number; detailsUrl: string };
  alarmTagsUnavailable?: boolean;
}

export function buildAttendanceMorningBrief(input: AttendanceMorningBriefInput) {
  const sections = input.sections.map((section) => ({
    ...section,
    anomalies: [...new Map(section.anomalies.map((item) => [item.key, item])).values()],
  }));
  const anomalyCount = input.attendanceUnavailableReason ? 0
    : sections.reduce((total, section) => total + section.anomalies.length, 0);
  const pue = buildPatrolPueSection(input.patrol);
  const patrolCount = input.patrol?.totalIssues ?? 0;
  const alarmCount = input.alarmTagAnomalies?.count ?? 0;
  const total = anomalyCount + patrolCount + alarmCount;
  const pending = total - pue.correctedCount;
  const capacityWarning =
    typeof input.archiveRecordCount === 'number' &&
    input.archiveRecordCount >= 40_000;
  const unavailable =
    Boolean(input.alarmTagsUnavailable) ||
    Boolean(input.attendanceUnavailableReason || input.archiveRecheckUnresolved) ||
    !input.patrol ||
    input.patrol.checks.some((check) => check.status === 'unavailable');
  const headline = [
    `**异常汇总**　<text_tag color="${pending ? 'red' : 'neutral'}">待处理 ${pending} 项</text_tag>　<text_tag color="green">已修正 ${pue.correctedCount} 项</text_tag>`,
    [
      `**${unavailable ? '已发现异常' : '日报异常'} ${total} 项**`,
      input.attendanceUnavailableReason ? '考勤数据暂不可用' : issueCount('考勤异常', anomalyCount),
      input.patrol ? issueCount('巡视关注', patrolCount) : '巡视待核验',
      input.alarmTagsUnavailable ? '昨日告警待核验' : issueCount('昨日告警', alarmCount),
    ].join('　'),
  ].join('\n');
  const details: PatrolCardElement[] = [
    {
      tag: 'markdown',
      content: `<font color="grey">09:35 简报 · ${input.attendanceUnavailableReason ? `考勤：${plain(input.attendanceUnavailableReason)}` : `考勤截至 ${plain(input.fetchedAt)}`}</font>`,
    },
    ...attendanceDetails(input, sections),
    ...patrolDetails(input.patrol, pue.issueIds),
    ...alarmDetails(input),
  ];
  const elements: PatrolCardElement[] = [patrolPanel('daily_alerts', headline, details)];
  if (capacityWarning) {
    elements.push({
      tag: 'markdown',
      content: `**<font color="orange">考勤表已达 ${input.archiveRecordCount!.toLocaleString('en-US')} 条，请备份</font>**\n导出核验后再清理，不自动删除历史。`,
    });
  }
  if (pue.elements.length) {
    elements.push({
      tag: 'column_set',
      flex_mode: 'none',
      columns: [{
        tag: 'column', width: 'weighted', weight: 1, padding: '8px',
        background_style: 'grey-50', vertical_spacing: '4px', elements: pue.elements,
      }],
    });
  }
  const card = {
    schema: '2.0' as const,
    config: { update_multi: true, width_mode: 'default', enable_forward: false },
    header: {
      template: unavailable || capacityWarning ? 'orange' : total ? 'blue' : 'green',
      title: { tag: 'plain_text', content: `南通每日运维巡视同步 · ${input.reportDate}` },
      icon: { tag: 'standard_icon', token: 'view-task_outlined' },
    },
    body: { direction: 'vertical', padding: '12px', vertical_spacing: '8px', elements },
  };
  const actions = actionButtons(input);
  elements.push(actions);
  const overBudget = () => Buffer.byteLength(JSON.stringify(card), 'utf8') > MAX_CARD_BYTES;
  if (overBudget()) throw new Error('每日简报超过消息大小限制，未发送截断数据');
  if (input.monthlyProgress) {
    const index = elements.length - 1;
    const month = input.reportDate.slice(0, 7);
    let monthly = buildMonthlyProgress(month, input.monthlyProgress, input.monthlyProgressLinks);
    elements.splice(index, 0, ...monthly);
    if (overBudget()) {
      // Drop optional links first, then shorten long lists without losing counts or actions.
      const replace = (next: PatrolCardElement[]) => {
        elements.splice(index, monthly.length, ...next);
        monthly = next;
      };
      replace(buildMonthlyProgress(month, input.monthlyProgress));
      let limit = Math.max(...Object.entries(input.monthlyProgress)
        .filter(([key]) => key !== 'unplanned')
        .map(([, section]) => section?.rows.reduce((n, row) => n + (row.exceptions?.length ?? 0), 0) ?? 0),
        (input.monthlyProgress.drill.drillDetails?.pendingReview.length ?? 0) +
          (input.monthlyProgress.drill.drillDetails?.pendingDrill.length ?? 0));
      while (limit > 0 && overBudget()) {
        limit = Math.floor(limit / 2);
        replace(buildMonthlyProgress(month, input.monthlyProgress, undefined, limit));
      }
      if (overBudget()) {
        replace([{ tag: 'markdown', content: `本月任务进展 · ${month}　请在全景平台查看` }]);
        if (overBudget()) elements.splice(index, 1);
      }
    }
  }
  return card;
}

function issueCount(label: string, count: number): string {
  const text = `${label} ${count} 项`;
  return count ? `<font color="red">${text}</font>` : text;
}

function attendanceDetails(input: AttendanceMorningBriefInput, sections: AttendanceSummarySection[]): PatrolCardElement[] {
  const attendance: PatrolCardElement[] = [];
  if (input.attendanceUnavailableReason) {
    attendance.push({
      tag: 'markdown',
      content: `**考勤数据暂不可用**\n<font color="orange">${plain(input.attendanceUnavailableReason)}</font>，请在排班页核查；系统仍会按有限次数自动重试。`,
    });
  }
  if (!input.attendanceUnavailableReason && input.archiveRecheckUnresolved) {
    attendance.push({ tag: 'markdown', content: `<font color="orange">昨日考勤有 ${input.archiveRecheckUnresolved} 项数据未核齐，本卡仅统计已核对的记录</font>` });
  }
  for (const section of input.attendanceUnavailableReason
    ? []
    : sections) {
    const displayed = section.anomalies.filter((item) => item.reason !== '迟到' && item.reason !== '早退');
    const signedCounts = (['迟到', '早退'] as const).flatMap((reason) => {
      const count = section.anomalies.filter((item) => item.reason === reason).length;
      return count ? [`${reason} ${count} 项`] : [];
    });
    const groups = new Map<string, Map<string, string[]>>();
    for (const item of displayed.slice(0, 60)) {
      if (!groups.has(item.building)) groups.set(item.building, new Map());
      const people = groups.get(item.building)!;
      if (!people.has(item.name)) people.set(item.name, []);
      people
        .get(item.name)!
        .push(
          `${/加班/.test(item.shiftLabel) ? `加班 ${plain(item.expectedAt.slice(11, 16))} ` : ''}<text_tag color="${item.direction === 'OnDuty' ? 'blue' : 'neutral'}">${item.direction === 'OnDuty' ? '上班' : '下班'}</text_tag> ${plain(item.reason)}`,
        );
    }
    const status = section.anomalies.length ? `<font color="red">异常 ${section.anomalies.length} 项</font>` : section.normalCount
      ? `<font color="green">${input.archiveRecheckUnresolved && section.title !== '今日白班' ? '已确认正常' : '无异常 · 正常'} ${section.normalCount} 项</font>`
      : '<font color="grey">暂无核验记录</font>';
    attendance.push({
      tag: 'markdown',
      content: [
        `**${section.title} · ${plain(section.date)}**　${status}`,
        ...(signedCounts.length ? [`<font color="grey">已打卡 · ${signedCounts.join(' · ')}</font>`] : []),
        ...[...groups]
          .sort(([a], [b]) => a.localeCompare(b, 'zh-CN'))
          .map(
            ([building, people]) =>
              `**${plain(building)}**　${[...people].map(([name, items]) => `${plain(name)} ${[...new Set(items)].join(' / ')}`).join('；')}`,
          ),
        ...(displayed.length > 60
          ? [`另 ${displayed.length - 60} 项，请查看排班页面`]
          : []),
      ].join('\n'),
    });
  }
  if (!input.attendanceUnavailableReason && !input.sections.length)
    attendance.push({ tag: 'markdown', content: '考勤：暂无核验记录' });
  return attendance;
}

function patrolDetails(report: DailyOperationsPatrolReport | null, pueIds: Set<string>): PatrolCardElement[] {
  if (!report) {
    return [{ tag: 'markdown', content: '<font color="orange">巡视数据暂不可用，请稍后在全景看板核查</font>' }];
  }
  const normal = report.checks.filter(check => check.status === 'normal').map(check => plain(check.label));
  const details: PatrolCardElement[] = [{
    tag: 'markdown',
    content: [
      `**运维巡视 · ${plain(report.startDate)} 至 ${plain(report.endDate)}**`,
      ...(normal.length ? [`<font color="green">${normal.join(' / ')}：正常</font>`] : []),
    ].join('\n'),
  }];
  for (const check of report.checks) {
    const issues = check.issues.filter(issue => !pueIds.has(issue.id));
    if (!issues.length) continue;
    details.push({
      tag: 'markdown',
      content: [
        `**${plain(check.label)}**　${check.status === 'unavailable' ? '<font color="orange">数据待核验</font>' : issueCount('关注', issues.length)}`,
        ...issues.slice(0, 4).map(issue =>
          `${plain(issue.date)} · <font color="red">${plain(issue.title)}</font>　${plain(issue.detail).slice(0, 240)}`),
        ...(issues.length > 4 ? [`另 ${issues.length - 4} 项，请查看全景看板`] : []),
      ].join('\n'),
    });
  }
  return details;
}

function alarmDetails(input: AttendanceMorningBriefInput): PatrolCardElement[] {
  const alarmTags = input.alarmTagAnomalies;
  if (alarmTags && alarmTags.count > 0) {
    if (!Number.isSafeInteger(alarmTags.count) || !/^https?:\/\//i.test(alarmTags.detailsUrl))
      throw new Error('昨日告警异常统计或链接无效');
    return [
      {
        tag: 'markdown',
        content: `**告警异常 · ${plain(alarmTags.date)}**\n<font color="red">昨日告警异常打标 ${alarmTags.count} 项，需要跟踪处理</font>`,
      },
      {
        tag: 'button', type: 'default', width: 'fill',
        text: { tag: 'plain_text', content: '查看告警异常' },
        behaviors: [{ type: 'open_url', default_url: alarmTags.detailsUrl }],
      },
    ];
  }
  return input.alarmTagsUnavailable
    ? [{ tag: 'markdown', content: '<font color="orange">昨日告警打标数据暂不可用，请稍后核查</font>' }]
    : [];
}

function actionButtons(input: AttendanceMorningBriefInput): PatrolCardElement {
  const actions: PatrolCardElement[] = [];
  if (input.followUpCardId) actions.push(buildFollowUpEntryButton(input.followUpCardId));
  for (const [label, url] of [
    ['查看实际排班', input.scheduleUrl],
    ['查看全景看板', input.dashboardUrl],
  ]) {
    if (!/^https?:\/\//i.test(url)) throw new Error('每日简报链接无效');
    actions.push({
      tag: 'button',
      type: 'default',
      width: 'fill',
      text: { tag: 'plain_text', content: label },
      behaviors: [{ type: 'open_url', default_url: url }],
    });
  }
  return {
    tag: 'column_set',
    flex_mode: 'none',
    horizontal_spacing: '6px',
    columns: actions.map(action => ({ tag: 'column', width: 'weighted', weight: 1, elements: [action] })),
  };
}

function plain(value: string): string {
  return String(value || '')
    .replace(/[<>*_`\[\]\\]/g, '')
    .replace(/[\r\n]+/g, ' ')
    .slice(0, 300);
}
