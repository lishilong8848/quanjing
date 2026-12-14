import { aliDrillSceneKey, hasAliDrillContent, normalizeAliDrillPeople, resolveAliDrillScene, type AliDrillIssue } from '../../../../shared/ali-drill-review.interface';

export const FACETS = [
  { key: 'specialty', label: '专业' },
  { key: 'risk', label: '风险等级' },
  { key: 'building', label: '机楼' },
  { key: 'scene', label: '演练场景' },
] as const;

export type DrillFacet = (typeof FACETS)[number]['key'];
export type DrillSort = 'newest' | 'oldest' | 'risk';
export type DrillDateFilter =
  | { kind: 'all' | 'week' | 'recent' | 'thisMonth' }
  | { kind: 'month'; month: string }
  | { kind: 'custom'; start: string; end: string };

const shanghaiDay = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
});
const compareLabel = new Intl.Collator('zh-CN', { numeric: true }).compare;
const riskOrder = ['高', '中', '低'];
const riskPriority = (risk: string) => riskOrder.includes(risk) ? riskOrder.indexOf(risk) : riskOrder.length;

export function drillDateRange(filter: DrillDateFilter, now = new Date()) {
  if (filter.kind === 'all') return { start: '', end: '' };
  if (filter.kind === 'custom') return { start: filter.start, end: filter.end };
  const parts = shanghaiDay.formatToParts(now);
  const today = ['year', 'month', 'day'].map(type => parts.find(part => part.type === type)?.value).join('-');
  if (filter.kind === 'month' || filter.kind === 'thisMonth') {
    const month = filter.kind === 'month' ? filter.month : today.slice(0, 7);
    const start = month + '-01';
    const last = new Date(start + 'T00:00:00Z');
    last.setUTCMonth(last.getUTCMonth() + 1, 0);
    return { start, end: last.toISOString().slice(0, 10) };
  }
  const start = new Date(today + 'T00:00:00Z');
  start.setUTCDate(start.getUTCDate() - (filter.kind === 'week' ? 6 : 29));
  return { start: start.toISOString().slice(0, 10), end: today };
}

export function drillIssueMonths(issues: readonly AliDrillIssue[]) {
  return [...new Set(issues.flatMap(issue => issue.date ? [issue.date.slice(0, 7)] : []))].sort().reverse();
}

export function sortDrillIssues(issues: readonly AliDrillIssue[], sort: DrillSort) {
  return [...issues].sort((a, b) => {
    if (sort === 'risk') {
      const byRisk = riskPriority(a.risk) - riskPriority(b.risk);
      if (byRisk) return byRisk;
    }
    const withoutDate = Number(!a.date) - Number(!b.date);
    if (withoutDate) return withoutDate;
    const byDate = (a.date ?? '').localeCompare(b.date ?? '');
    return (sort === 'oldest' ? byDate : -byDate) ||
      compareLabel(a.code, b.code) || a.recordId.localeCompare(b.recordId);
  });
}

export function drillIssueGroupKey(issue: AliDrillIssue) {
  const scene = drillFacetValue(issue, 'scene');
  return scene ? `scene:${scene}` : 'other';
}

export function groupDrillIssues(issues: readonly AliDrillIssue[]) {
  const groups = new Map<string, AliDrillIssue[]>();
  for (const issue of issues) {
    const key = drillIssueGroupKey(issue);
    const group = groups.get(key);
    if (group) group.push(issue);
    else groups.set(key, [issue]);
  }
  let number = 0;
  return [...groups].map(([key, group]) => ({
    key, number: key === 'other' ? null : ++number, scene: drillSceneName(group[0]),
    rows: group.map((issue, index) => ({ issue, number: index + 1 })),
  }));
}

export function prepareAliDrillIssues(issues: readonly AliDrillIssue[]) {
  return issues.flatMap(issue => {
    const scene = hasAliDrillContent(issue.scene) ? issue.scene : '';
    if (!scene && ![issue.aliIssue, issue.vnetIssue].some(hasAliDrillContent)) return [];
    const people = normalizeAliDrillPeople(issue.people);
    const names = issue.groupScene || (issue.originalScene && scene) ? {} : resolveAliDrillScene(scene, issue.aliIssue);
    return [{ ...issue, ...names, people, peopleSource: people.length ? issue.peopleSource : 'missing' as const }];
  });
}

export function parseIssueNotes(value: string, knownPeople: readonly string[]) {
  const parts: { number?: string; text: string }[] = [];
  for (const raw of value.trim().split(/\r?\n/u)) {
    const line = raw.trim();
    const numbered = line.match(/^([0-9０-９]{1,3})(?:[、)）]|[.．](?![0-9０-９]))\s*(\S.*)$/u);
    const previous = parts.at(-1);
    if (numbered) parts.push({ number: numbered[1].normalize('NFKC'), text: numbered[2] });
    else if (previous?.number) previous.text += `\n${line}`;
    else if (line) parts.push({ text: line });
  }
  const known = normalizeAliDrillPeople(knownPeople).sort((a, b) => b.length - a.length);
  const pattern = known.map(name => name.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')).join('|');
  const mention = pattern ? new RegExp(`[@＠](${pattern})(?![\\p{L}\\p{N}·])`, 'gu') : null;
  return parts.map(part => {
    const people = new Set<string>();
    const text = mention ? part.text.replace(mention, (match: string, name: string, offset: number) => {
      if (/^[A-Za-z]/u.test(name) && /[A-Za-z0-9._%+-]$/u.test(part.text.slice(0, offset))) return match;
      people.add(name);
      return '';
    }) : part.text;
    const clean = text.replace(/[ \t]*[@＠](?=\p{Script=Han})/gu, ' ')
      .replace(/(?<![A-Za-z0-9._%+-])[@＠](?=[A-Za-z][\w-]*(?:[ \t]|$|[、，。；;]))/gmu, '')
      .replace(/[ \t]+(?=[、，。；;！？!?])/gu, '').trim();
    const content = people.size ? clean.replace(/^[、,，]+|[、,，]+$|[、,，]+(?=[，。；;！？!?])/gu, '').trim() : clean;
    return { ...part, text: content, people: [...people] };
  });
}

export function filterDrillIssues(
  issues: AliDrillIssue[],
  filters: { start: string; end: string; search: string },
) {
  const query = filters.search.trim().toLocaleLowerCase('zh-CN');
  if (!query && !filters.start && !filters.end) return issues;
  return issues.filter(issue => {
    if ((filters.start || filters.end) && !issue.date) return false;
    if (filters.start && issue.date! < filters.start) return false;
    if (filters.end && issue.date! > filters.end) return false;
    return !query || [
      issue.code, issue.scene, issue.originalScene ?? '', issue.groupScene ?? '', issue.aliIssue, issue.vnetIssue, ...issue.people,
    ].some(value => value.toLocaleLowerCase('zh-CN').includes(query));
  });
}

function drillSceneName(issue: AliDrillIssue) {
  return issue.groupScene || issue.scene;
}

export function drillFacetValue(issue: AliDrillIssue, facet: DrillFacet) {
  return facet === 'scene' ? aliDrillSceneKey(drillSceneName(issue)) : issue[facet];
}

export function drillFacetOptions(issues: AliDrillIssue[], facet: DrillFacet) {
  const counts = new Map<string, { value: string; count: number; label?: string }>(
    facet === 'risk' ? riskOrder.map(value => [value, { value, count: 0 }]) : [],
  );
  for (const issue of issues) {
    const value = drillFacetValue(issue, facet);
    const existing = counts.get(value);
    if (existing) existing.count++;
    else counts.set(value, facet === 'scene'
      ? { value, count: 1, label: value ? drillSceneName(issue) : '其他问题' }
      : { value, count: 1 });
  }
  return [...counts.values()]
    .sort((a, b) => Number(!a.value) - Number(!b.value) ||
      (facet === 'risk' ? riskPriority(a.value) - riskPriority(b.value) : 0) ||
      b.count - a.count || compareLabel(a.label ?? a.value, b.label ?? b.value));
}

export function drillMetrics(issues: AliDrillIssue[]) {
  return {
    total: issues.length,
    scenes: new Set(issues.map(issue => drillFacetValue(issue, 'scene')).filter(Boolean)).size,
    highRisk: issues.filter(issue => issue.risk === '高').length,
    buildings: new Set(issues.map(issue => issue.building).filter(value => value && value !== '园区')).size,
  };
}

export function drillIssueExcerpt(value: string) {
  const text = value.trim();
  const excerpt = Array.from(text.split(/\r?\n/u).slice(0, 4).join('\n')).slice(0, 130).join('').trimEnd();
  return { text: excerpt === text ? text : excerpt + '…', trimmed: excerpt !== text };
}

export function drillRiskLabel(value: string) {
  return ['高', '中', '低'].includes(value) ? `${value}风险` : hasAliDrillContent(value) ? value : '—';
}
