import type { MonthlyPatrolProgress, MonthlyPatrolProgressSection } from '../../../shared/monthly-patrol-progress';
import { escapeMarkdown, patrolPanel, type PatrolCardElement } from './daily-operations-patrol.card';
import type { AttendanceMorningBriefInput } from './attendance-morning-brief.card';

type Project = Exclude<keyof MonthlyPatrolProgress, 'unplanned'>;
type Links = AttendanceMorningBriefInput['monthlyProgressLinks'];

const projects = [
  { key: 'maintenance', label: '计划性维护', topic: 'assurance', kind: 'planned' },
  { key: 'drill', label: '演练', topic: 'assessment', kind: 'drill' },
  { key: 'training', label: '培训' },
  { key: 'risk', label: '风险排查', topic: 'assessment', kind: 'risk' },
  { key: 'stocktake', label: '库房盘点' },
] as const;

export function buildMonthlyProgress(
  month: string,
  progress: MonthlyPatrolProgress,
  links?: Links,
  maxDetailsPerProject = Infinity,
): PatrolCardElement[] {
  const maintenance = progress.maintenance.counts;
  const stocktake = progress.stocktake?.counts;
  const attention = [
    ['维护逾期', maintenance?.overdue],
    ['楼栋待核对', maintenance?.missingBuilding],
    ['盘点差异', stocktake?.differences],
  ] as const;
  const items = attention.flatMap(([label, count]) => {
    if (count === undefined) return [];
    const text = `${label} ${count} 项`;
    return [count ? `<font color="red">${text}</font>` : text];
  });
  const elements: PatrolCardElement[] = [];
  if (items.length) {
    elements.push({ tag: 'markdown', content: ['**本月关注**', ...items].join('　') });
  }
  elements.push({ tag: 'hr' }, { tag: 'markdown', content: `**本月任务进展 · ${month}**` });
  for (const project of projects) {
    const section = progress[project.key];
    if (!section) continue;
    const link = (label: string, building?: string) => {
      if (project.key === 'stocktake') return label;
      const base = project.key === 'training' ? links?.training : links?.monthlyOperations;
      if (!base || !URL.canParse(base)) return label;
      const url = new URL(base);
      if (url.protocol !== 'https:' || url.username || url.password) return label;
      url.searchParams.set('month', month);
      if ('topic' in project) {
        url.searchParams.set('topic', project.topic);
        url.searchParams.set('kind', project.kind);
      }
      if (building) url.searchParams.set('building', building);
      return `[${label}](${url.toString().replace(/\(/g, '%28').replace(/\)/g, '%29')})`;
    };
    const label = project.key === 'drill' ? '演练（A–E 楼按实施楼栋计）' : project.label;
    const summary = project.key === 'maintenance'
      ? section.summary.replace(/，逾期未完成 0 项(?!（)/u, '') : section.summary;
    const drill = project.key === 'drill' ? section.drillDetails : undefined;
    const details = [`**${link(label)}**　${plain(summary)}`];
    let remaining = maxDetailsPerProject;
    let omitted = 0;
    for (const row of section.rows) {
      const prefix = row.building ? `**${link(plain(row.building), row.building)}**　`
        : project.key === 'maintenance' ? '<font color="orange">**楼栋待核对**</font>　' : '';
      details.push(prefix + detail(row.text));
      if (!row.exceptions?.length) continue;
      const shown = row.exceptions.slice(0, remaining);
      remaining -= shown.length;
      omitted += row.exceptions.length - shown.length;
      const kind = project.key === 'stocktake' ? '差异' : '逾期';
      details.push(`<font color="red">**${kind}${shown.length ? '明细' : ''} · ${row.exceptions.length} 项**</font>`);
      for (const [index, item] of shown.entries()) {
        const name = plain(item.title, true);
        const meta = [plain(item.code, true), plain(item.detail, true)].filter(Boolean).join(' · ');
        details.push(`${index + 1}．${name}\n<font color="grey">${meta}</font>`);
      }
    }
    if (omitted) details.push(`另有 ${omitted} 项明细，请查看${link(project.label)}台账`);
    const title = `**${project.label}**　${headline(project.key, section)}`;
    const content: PatrolCardElement[] = [
      { tag: 'markdown', content: details.join('\n') },
    ];
    if (drill) content.push(...drillPanels(drill, remaining, link(project.label)));
    elements.push(patrolPanel(`month_${project.key}`, title, content));
  }
  return elements;
}

function drillPanels(
  drill: NonNullable<MonthlyPatrolProgressSection['drillDetails']>,
  limit: number,
  link: string,
): PatrolCardElement[] {
  const groups = [
    { id: 'month_drill_review', label: '待评估', color: 'orange', items: drill.pendingReview },
    { id: 'month_drill_pending', label: '待演练', color: 'red', items: drill.pendingDrill },
  ].filter(group => group.items.length);
  return groups.map(({ id, label, color, items }, index) => {
    const shown = items.slice(0, Math.ceil(limit / (groups.length - index)));
    limit -= shown.length;
    const lines = shown.map(item => {
      const time = item.actualTime ? `实际 ${item.actualTime}`
        : item.plannedTime ? `计划 ${item.plannedTime} · 未登记实际时间` : '未登记演练时间';
      return `**${item.building}**　${escapeMarkdown(item.title, 160)}\n` +
        `<font color="grey">计划 ID ${escapeMarkdown(item.planId, 80)} · ${time}</font>`;
    });
    if (shown.length < items.length) {
      lines.push(`另有 ${items.length - shown.length} 项明细，请查看${link}台账`);
    }
    const title = `<font color="${color}">**${label} ${items.length} 项**</font>`;
    return patrolPanel(id, title, [{ tag: 'markdown', content: lines.join('\n') }]);
  });
}

function headline(key: Project, section: MonthlyPatrolProgressSection): string {
  const { counts, summary } = section;
  if (key === 'training') {
    // Older attendance snapshots have the two published rates but no raw counts.
    const rates = /^签到 ([<>]?\d+(?:\.\d+)?%)，考核通过 ([<>]?\d+(?:\.\d+)?%)$/u.exec(summary);
    if (!rates) return detail(summary);
    const [, signedIn, passed] = rates;
    const ratio = (rate: string) => Number.parseFloat(rate.replace(/[<>]/g, '')) / 100;
    return [
      `签到 <font color="blue">**${signedIn}**</font>　考核通过 <font color="blue">**${passed}**</font>`,
      `${progressLine(ratio(signedIn), 8)}　${progressLine(ratio(passed), 8)}`,
    ].join('\n');
  }
  if (!counts || !counts.total) {
    return summary.includes('待核对') ? `<font color="orange">${plain(summary)}</font>` : detail(summary);
  }
  const { completed, total } = counts;
  if (key === 'risk') {
    return `${detail(summary)}${completed === total ? '　<font color="green">已完成</font>' : ''}`;
  }
  const label = key === 'stocktake' ? '已确认' : '已完成';
  const percent = (100 * completed / total).toFixed(1);
  const row = [`${label} ${completed}/${total} 项`, `<font color="blue">**${percent}%**</font>`];
  if (key === 'drill' && section.drillDetails) {
    const { registered, pendingReview, pendingDrill } = section.drillDetails;
    const other = total - completed - pendingReview.length - pendingDrill.length;
    const pending = [
      `<font color="orange">待评估 ${pendingReview.length} 项</font>`,
      `<font color="red">待演练 ${pendingDrill.length} 项</font>`,
    ];
    if (other > 0) pending.push(`其他未完成 ${other} 项`);
    return [
      row.join('　'),
      `已登记实际演练时间 ${registered}/${total} 项（${(100 * registered / total).toFixed(1)}%）`,
      pending.join('　'),
    ].join('\n');
  }
  if (key === 'maintenance' && counts.overdue) {
    row.push(`<text_tag color="red">逾期 ${counts.overdue} 项</text_tag>`);
  } else if (key === 'stocktake' && counts.differences) {
    row.push(`<text_tag color="red">差异 ${counts.differences} 项</text_tag>`);
  } else if (completed === total) {
    row.push('<font color="green">已完成</font>');
  } else {
    row.push(`剩余 ${total - completed} 项`);
  }
  return `${row.join('　')}\n${progressLine(completed / total, 16)}`;
}

// Feishu panel titles accept Markdown. Keep the exact percentage next to the
// short line so the total is readable even on clients that wrap the title.
function progressLine(fraction: number, length: number): string {
  const filled = Math.max(0, Math.min(length, Math.round(fraction * length)));
  const active = filled ? `<font color="blue-400">${'━'.repeat(filled)}</font>` : '';
  const rest = filled < length ? `<font color="grey-200">${'━'.repeat(length - filled)}</font>` : '';
  return active + rest;
}

function detail(value: string): string {
  return plain(value)
    .replace(/(逾期未完成|账实差异|待审核|未排查) ([1-9]\d*) 项/g, '<font color="red">$&</font>')
    .replace(/(\d+ 项楼栋待核对|数据待核对)/g, '<font color="orange">$&</font>');
}

function plain(value: string, keepUnderscores = false): string {
  const text = value.replace(/[<>*`\[\]\\]/g, '').replace(/[\r\n]+/g, ' ').slice(0, 300);
  return keepUnderscores ? text : text.replace(/_/g, '');
}
