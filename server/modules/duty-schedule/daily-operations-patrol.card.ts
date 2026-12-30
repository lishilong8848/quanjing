import { isNormalPue, pueRange } from '../bitable-sync/pue-range';
import type {
  DailyOperationsPatrolCheckResult,
  DailyOperationsPatrolIssue,
  DailyOperationsPatrolReport,
} from './daily-operations-patrol.types';
import { buildFollowUpEntryButton } from '../bitable-sync/today-operations-follow-up-card';

const MAX_EXPANDED_ISSUES = 8;

export type PatrolCardElement = { tag: string; [key: string]: unknown };

export function patrolPanel(id: string, title: string, elements: PatrolCardElement[]): PatrolCardElement {
  return {
    tag: 'collapsible_panel',
    element_id: id,
    expanded: false,
    vertical_spacing: '6px',
    header: {
      title: { tag: 'markdown', content: title },
      // Feishu rejects the two-value shorthand for collapsible panel headers.
      padding: '6px 0px 6px 0px',
      icon: { tag: 'standard_icon', token: 'down_outlined', color: 'grey', size: '16px 16px' },
      icon_position: 'right',
      icon_expanded_angle: 180,
    },
    elements,
  };
}

export function buildPatrolPueSection(report: DailyOperationsPatrolReport | null) {
  const check = report?.checks.find(item => item.key === 'facility');
  const issues = new Map(check?.issues.map(issue => [issue.id, issue]));
  // Saved attendance briefs from before per-building readings only have the correction.
  const readings = check?.pueReadings ?? [...issues.values()].flatMap(issue =>
    issue.pueCorrection ? [{ ...issue.pueCorrection, issueId: issue.id }] : [],
  );
  const issueIds = new Set<string>();
  const pending: PatrolCardElement[] = [];
  const corrected: PatrolCardElement[] = [];
  const normal: PatrolCardElement[] = [];
  const date = check?.evaluatedDate || check?.issues[0]?.date || '';
  for (const { building, rawValue, issueId } of readings) {
    const issue = issueId ? issues.get(issueId) : undefined;
    if (issue) issueIds.add(issue.id);
    const { min, max, label } = pueRange(building);
    const id = `pue_${building[0]}`;
    const limit = `<font color="grey">正常范围 ${label}</font>`;
    const value = issue?.pueCorrection?.correctedValue;
    if (issue && value !== undefined && isNormalPue(building, value)) {
      const title = `**${building}**　<font color="grey">${rawValue} → </font><font color="green">**${value}**</font>　${limit}　<text_tag color="green">已修正</text_tag>`;
      corrected.push(patrolPanel(id, title, [{
        tag: 'markdown',
        content: [patrolCorrectedLine(issue), escapeMarkdown(issue.pueCorrection?.resultNote)].filter(Boolean).join('\n'),
      }]));
    } else if (rawValue === null || !isNormalPue(building, rawValue)) {
      const delta = rawValue === null ? '' : rawValue < min
        ? `低于下限 ${Number((min - rawValue).toPrecision(10))}`
        : `超上限 ${Number((rawValue - max).toPrecision(10))}`;
      const reading = rawValue === null ? '数据缺失' : `${rawValue}　${delta}`;
      const title = `**${building}**　<font color="red">**${reading}**</font>　${limit}　<text_tag color="red">待核对</text_tag>`;
      const detail = issue
        ? [`${escapeMarkdown(issue.date)} · ${escapeMarkdown(issue.title)}`, escapeMarkdown(issue.detail), ...patrolCorrectionLines(issue.pueCorrection)]
        : [`${escapeMarkdown(date)} · ${building} PUE ${reading}，正常范围 ${label}`];
      pending.push(patrolPanel(id, title, [{ tag: 'markdown', content: detail.join('\n') }]));
    } else {
      const title = `**${building}**　<font color="green">${rawValue}</font>　${limit}`;
      normal.push(patrolPanel(id, title, [{
        tag: 'markdown',
        content: `${escapeMarkdown(date)} · ${building} PUE ${rawValue}，在正常范围 ${label} 内`,
      }]));
    }
  }
  const elements: PatrolCardElement[] = [];
  if (readings.length) {
    elements.push({ tag: 'markdown', content: `**昨日 PUE**　<font color="grey">${escapeMarkdown(date)}</font>` },
      ...pending, ...corrected);
    if (normal.length) {
      elements.push(patrolPanel('pue_normal', `<font color="green">正常楼栋 ${normal.length} 栋</font>`, normal));
    }
  }
  return { elements, issueIds, correctedCount: corrected.length };
}

export interface DailyOperationsPatrolCardOptions {
  dashboardUrl?: string;
  scheduleUrl?: string;
  followUpCardId?: string;
}

export function buildDailyOperationsPatrolCard(
  report: DailyOperationsPatrolReport,
  options: DailyOperationsPatrolCardOptions = {},
): Record<string, unknown> {
  const issueCount = report.checks.reduce((sum, check) => sum + check.count, 0);
  const hasAlerts = issueCount > 0;
  const pue = buildPatrolPueSection(report);
  const issues = report.checks.flatMap((check) => check.issues)
    .filter(item => !pue.issueIds.has(item.id));
  const visibleIssues = issues.slice(0, MAX_EXPANDED_ISSUES);
  const remaining = Math.max(0, issues.length - visibleIssues.length);
  const actionElements = buildActions(options);
  const elements: Array<Record<string, unknown>> = [
    {
      tag: 'markdown',
      content: [
        `**巡视日期**  ${escapeMarkdown(report.businessDate)}`,
        `**巡视范围**  ${escapeMarkdown(report.startDate)} 至 ${escapeMarkdown(report.endDate)}`,
        `**异常汇总**  ${hasAlerts ? `<font color="red">待处理 ${issueCount - pue.correctedCount} 项</font>　<font color="green">已修正 ${pue.correctedCount} 项</font>` : '<font color="green">未发现异常</font>'}`,
      ].join('\n'),
    },
    { tag: 'hr' },
    ...report.checks.map(check => buildCheckRow(check, check.key === 'facility' ? pue.correctedCount : 0)),
    ...pue.elements,
  ];

  if (issues.length) {
    elements.push(
      { tag: 'hr' },
      patrolPanel('patrol_details', `**其他巡视异常**　${issues.length} 项`, [{
        tag: 'markdown',
        content: [
          ...visibleIssues.map((item, index) => [
            `${index + 1}. <font color="red">**${escapeMarkdown(item.title)}**</font>${item.date ? ` · ${escapeMarkdown(item.date)}` : ''}`,
            escapeMarkdown(item.detail),
          ].join('\n   ')),
          ...(remaining > 0
            ? [`<font color="grey">另 ${remaining} 项请打开看板核对</font>`]
            : []),
        ].join('\n'),
      }]),
    );
  }

  elements.push(
    { tag: 'hr' },
    {
      tag: 'markdown',
      content: `<font color="grey">用电、水耗对比前 2 日均值。PUE 正常范围为 A–D 楼 ${pueRange('A楼').label}，E 楼 ${pueRange('E楼').label}。超限时仅在同楼前一日 PUE 正常且数据完整时沿用前一日能耗。生成时间 ${formatShanghaiDateTime(report.generatedAt)}</font>`,
    },
    ...actionElements,
  );

  return {
    schema: '2.0',
    config: { wide_screen_mode: true, update_multi: true },
    header: {
      template: hasAlerts ? 'red' : 'green',
      title: {
        tag: 'plain_text',
        content: hasAlerts
          ? `南通每日运维巡视同步 · 发现 ${issueCount} 项`
          : '南通每日运维巡视同步 · 正常',
      },
    },
    body: {
      direction: 'vertical',
      padding: '12px',
      vertical_spacing: '8px',
      elements,
    },
  };
}

function buildCheckRow(
  check: DailyOperationsPatrolCheckResult,
  correctedCount: number,
): Record<string, unknown> {
  const pendingCount = check.count - correctedCount;
  const status =
    check.status === 'normal'
      ? '<font color="green">✅ 未发现异常</font>'
      : check.status === 'unavailable'
        ? `<font color="orange">⚠️ ${check.count} 项数据异常</font>`
        : pendingCount
          ? `<font color="red">● ${pendingCount} 项需关注</font>`
          : `<font color="green">已修正 ${correctedCount} 项</font>`;
  return {
    tag: 'column_set',
    horizontal_spacing: '8px',
    columns: [
      {
        tag: 'column',
        width: 'weighted',
        weight: 3,
        elements: [
          {
            tag: 'markdown',
            content: check.evaluatedDate
              ? `**${escapeMarkdown(check.label)}**\n<font color="grey">核对日 ${escapeMarkdown(check.evaluatedDate)}（巡视日前一日）</font>`
              : `**${escapeMarkdown(check.label)}**`,
          },
        ],
      },
      {
        tag: 'column',
        width: 'weighted',
        weight: 2,
        elements: [{ tag: 'markdown', content: status }],
      },
    ],
  };
}

function buildActions(
  options: DailyOperationsPatrolCardOptions,
): Array<Record<string, unknown>> {
  const actions = [
    options.followUpCardId ? buildFollowUpEntryButton(options.followUpCardId) : null,
    button('打开南通全景看板', options.dashboardUrl, 'default'),
    button('打开南通排班', options.scheduleUrl, 'default'),
  ].filter((value): value is Record<string, unknown> => Boolean(value));
  if (!actions.length) return [];
  return [
    {
      tag: 'column_set',
      horizontal_spacing: '8px',
      columns: actions.map((action) => ({
        tag: 'column',
        width: 'weighted',
        weight: 1,
        elements: [action],
      })),
    },
  ];
}

function button(
  label: string,
  url: string | undefined,
  type: 'default' | 'primary_filled',
): Record<string, unknown> | null {
  const safeUrl = normalizeHttpUrl(url);
  if (!safeUrl) return null;
  return {
    tag: 'button',
    type,
    width: 'fill',
    text: { tag: 'plain_text', content: label },
    behaviors: [{ type: 'open_url', default_url: safeUrl }],
  };
}

function normalizeHttpUrl(value: string | undefined): string {
  try {
    const url = new URL(value || '');
    return url.protocol === 'https:' || url.protocol === 'http:'
      ? url.toString()
      : '';
  } catch {
    return '';
  }
}

export function patrolCorrectedLine(issue: DailyOperationsPatrolIssue): string | undefined {
  const correction = issue.pueCorrection;
  if (!correction || correction.correctedValue === undefined || !Number.isFinite(correction.correctedValue)) return;
  return `${escapeMarkdown(issue.date)} · ${escapeMarkdown(correction.building)} PUE 已修正为 ${correction.correctedValue}`;
}

export function patrolCorrectionLines(correction: DailyOperationsPatrolIssue['pueCorrection']): string[] {
  if (!correction) return [];
  const inspections = correction.inspectionNote?.split('\n')
    .map((line) => escapeMarkdown(line, 1_500)).join('\n').slice(0, 1_500);
  return [escapeMarkdown(correction.resultNote), ...(inspections?.split('\n') ?? [])].filter(Boolean);
}

export function escapeMarkdown(value: unknown, limit = 500): string {
  return String(value ?? '')
    .replace(/[\r\n\t]+/gu, ' ')
    .replace(/([\\`*_[\]()<>])/gu, '\\$1')
    .trim()
    .slice(0, limit);
}

function formatShanghaiDateTime(value: string): string {
  const timestamp = Date.parse(value);
  if (!Number.isFinite(timestamp)) return '—';
  return new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(new Date(timestamp));
}
