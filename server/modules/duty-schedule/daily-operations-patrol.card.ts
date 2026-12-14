import { pueRange } from '../bitable-sync/pue-range';
import type {
  DailyOperationsPatrolCheckResult,
  DailyOperationsPatrolIssue,
  DailyOperationsPatrolReport,
} from './daily-operations-patrol.types';
import { buildFollowUpEntryButton } from '../bitable-sync/today-operations-follow-up-card';

const MAX_EXPANDED_ISSUES = 8;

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
  const issues = report.checks.flatMap((check) => check.issues)
    .sort((left, right) => Number(Boolean(right.pueCorrection)) - Number(Boolean(left.pueCorrection)));
  const visibleIssues = issues.slice(0, MAX_EXPANDED_ISSUES);
  const remaining = Math.max(0, issues.length - visibleIssues.length);
  const actionElements = buildActions(options);
  const elements: Array<Record<string, unknown>> = [
    {
      tag: 'markdown',
      content: [
        `**巡视日期**  ${escapeMarkdown(report.businessDate)}`,
        `**巡视范围**  ${escapeMarkdown(report.startDate)} 至 ${escapeMarkdown(report.endDate)}`,
        `**总体结果**  ${hasAlerts ? `<font color="red">发现 ${issueCount} 项需关注</font>` : '<font color="green">未发现异常</font>'}`,
      ].join('\n'),
    },
    { tag: 'hr' },
    ...report.checks.map(buildCheckRow),
  ];

  if (hasAlerts) {
    elements.push(
      { tag: 'hr' },
      { tag: 'markdown', content: '**重点关注**' },
      {
        tag: 'markdown',
        content: [
          ...visibleIssues.map(
            (item, index) => {
              const corrected = patrolCorrectedLine(item);
              return corrected
                ? `${index + 1}. ${corrected}`
                : [`${index + 1}. **${escapeMarkdown(item.title)}**${item.date ? ` · ${escapeMarkdown(item.date)}` : ''}`,
                  escapeMarkdown(item.detail), ...patrolCorrectionLines(item.pueCorrection)].join('\n   ');
            },
          ),
          ...(remaining > 0
            ? [`<font color="grey">另 ${remaining} 项请打开看板核对</font>`]
            : []),
        ].join('\n'),
      },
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
): Record<string, unknown> {
  const status =
    check.status === 'normal'
      ? '<font color="green">✅ 未发现异常</font>'
      : check.status === 'unavailable'
        ? `<font color="orange">⚠️ ${check.count} 项数据异常</font>`
        : `<font color="red">● ${check.count} 项需关注</font>`;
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
