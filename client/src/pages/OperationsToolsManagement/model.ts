import {
  TOOL_BUILDINGS,
  type OperationsTool,
  type OperationsToolFlow,
  type OperationsToolsSnapshot,
  type ToolBuilding,
} from '@shared/operations-tools.interface';

export function chinaToday(now = Date.now()): string {
  return new Date(now + 8 * 3600_000).toISOString().slice(0, 10);
}
export function daysRemaining(
  date: string | null,
  today: string,
): number | null {
  if (!date) return null;
  const days = Math.round(
    (Date.parse(`${date}T00:00:00Z`) - Date.parse(`${today}T00:00:00Z`)) /
      86400000,
  );
  return Number.isFinite(days) ? days : null;
}
export function dueLabel(date: string | null, today: string): string {
  const days = daysRemaining(date, today);
  return days === null
    ? '待完善'
    : days < 0
      ? `逾期 ${-days} 天`
      : days === 0
        ? '今日到期'
        : `剩余 ${days} 天`;
}
const toolNameOrder = new Intl.Collator('zh-CN');

function visibleTools(
  snapshot: Pick<OperationsToolsSnapshot, 'tools' | 'flows'>,
  building: string,
  search: string,
) {
  const keyword = search.trim().toLocaleLowerCase();
  const scopedTools = building
    ? snapshot.tools.filter((tool) => tool.building === building)
    : snapshot.tools;
  const tools = scopedTools.filter(
    (t) =>
      (!keyword ||
        [t.name, t.model, t.code, t.place]
          .join(' ')
          .toLocaleLowerCase()
          .includes(keyword)),
  );
  const ids = new Set(tools.map((t) => t.id));
  const scopedIds = building ? new Set(scopedTools.map((tool) => tool.id)) : null;
  const flows = snapshot.flows.filter(
    (f) =>
      (!scopedIds || (f.building
        ? f.building === building
        : f.toolIds.some((id) => scopedIds.has(id)))) &&
      (!keyword ||
        f.toolIds.some((id) => ids.has(id)) ||
        [f.name, f.code, f.reason, f.recordType, f.status]
          .join(' ')
          .toLocaleLowerCase()
          .includes(keyword)),
  );
  const activeQuality = new Set(
    snapshot.flows
      .filter(
        (f) =>
          f.kind === 'quality' && !['检修完成', '报废完成'].includes(f.status),
      )
      .flatMap((f) => f.toolIds),
  );
  const quality = tools.filter(
    (tool) => !tool.scrapStatus && (tool.conclusion === '不合格' || activeQuality.has(tool.id)),
  );
  return { tools, flows, quality, qualityIds: new Set(quality.map(tool => tool.id)) };
}

function orderedConcerns(tools: OperationsTool[], qualityIds: Set<string>) {
  return [...tools].sort(
    (a, b) =>
      Number(qualityIds.has(b.id)) - Number(qualityIds.has(a.id)) ||
      b.issues.length - a.issues.length ||
      toolNameOrder.compare(a.name, b.name),
  );
}

export function deriveTools(
  snapshot: Pick<OperationsToolsSnapshot, 'tools' | 'flows'>,
  building: string,
  search: string,
  today: string,
) {
  const { tools, flows, quality, qualityIds } = visibleTools(snapshot, building, search);
  const borrowed = new Set(
    snapshot.flows
      .filter((f) => f.kind === 'borrow' && f.status === '工具已出库')
      .flatMap((f) => f.toolIds),
  );
  const near = (date: string | null): boolean => {
    const n = daysRemaining(date, today);
    return n !== null && n < 30;
  };
  const groups = {
    total: tools,
    quality,
    borrow: tools.filter((t) => borrowed.has(t.id)),
    maintenance: tools.filter((t) => !t.scrapStatus && near(t.maintenanceDue)),
    inspection: tools.filter((t) => !t.scrapStatus && near(t.inspectionDue)),
  };
  const buildings = TOOL_BUILDINGS.filter((b) => !building || b === building)
    .map((b) => ({
      building: b,
      tools: tools.filter((t) => t.building === b),
      quality: groups.quality.filter((t) => t.building === b),
    }))
    .sort((a, b) => b.tools.length - a.tools.length);
  const concerns = orderedConcerns(tools, qualityIds);
  const checkNames = ['外观完好无破损', '配件齐全', '功能正常', '清洁情况'];
  const problemIds = new Map(
    checkNames.map((check) => [check, new Set<string>()]),
  );
  for (const flow of snapshot.flows) {
    if (
      flow.kind !== 'quality' ||
      ['检修完成', '报废完成'].includes(flow.status)
    )
      continue;
    for (const check of checkNames) {
      if (flow.checks[check] === false)
        for (const id of flow.toolIds) problemIds.get(check)!.add(id);
    }
  }
  const problems = checkNames
    .map((check, index) => ({
      label: ['外观破损', '配件缺失', '功能异常', '清洁异常'][index],
      check,
      tools: groups.quality.filter(
        (t) => t.checks[check] === false || problemIds.get(check)!.has(t.id),
      ),
    }))
    .sort((a, b) => b.tools.length - a.tools.length);
  return { tools, flows, groups, buildings, concerns, problems };
}
export type ToolMetric = keyof ReturnType<typeof deriveTools>['groups'];
export type MonthlyToolMetric = 'total' | 'maintenance' | 'inspection';
export type MonthlyToolGroups = Record<MonthlyToolMetric, OperationsTool[]>;
export function deriveToolsMonth(
  snapshot: Pick<OperationsToolsSnapshot, 'tools' | 'flows'>,
  building: string,
  search: string,
  _today: string,
  month: string,
) {
  const visible = visibleTools(snapshot, building, search);
  const inMonth = (date: string | null) => date?.slice(0, 7) === month;
  const flows = visible.flows
    .filter(
      (flow) =>
        (flow.kind === 'maintenance' || flow.kind === 'inspection') &&
        inMonth(flow.actualDate ?? flow.date),
    )
    .sort(
      (a, b) =>
        (b.actualDate ?? b.date ?? '').localeCompare(
          a.actualDate ?? a.date ?? '',
        ) || a.id.localeCompare(b.id),
    );
  const relatedIds = new Set(flows.flatMap((flow) => flow.toolIds));
  const visibleIds = new Set(visible.tools.map((tool) => tool.id));
  const linkedMatches =
    search.trim() && relatedIds.size
      ? snapshot.tools.filter(
          (tool) =>
            relatedIds.has(tool.id) &&
            !visibleIds.has(tool.id) &&
            (!building || tool.building === building),
        )
      : [];
  const monthTools = [...visible.tools, ...linkedMatches];
  const maintenance = monthTools.filter(
    (tool) => !tool.scrapStatus && inMonth(tool.maintenanceDue),
  );
  const inspection = monthTools.filter(
    (tool) => !tool.scrapStatus && inMonth(tool.inspectionDue),
  );
  const dueIds = new Set(
    [...maintenance, ...inspection].map((tool) => tool.id),
  );
  const monthVisible = visible.tools.filter(
    (tool) =>
      relatedIds.has(tool.id) ||
      dueIds.has(tool.id) ||
      inMonth(tool.maintenanceDate) ||
      inMonth(tool.inspectionDate),
  );
  const total = [...orderedConcerns(monthVisible, visible.qualityIds), ...linkedMatches];
  const groups: MonthlyToolGroups = { total, maintenance, inspection };
  const byBuilding = new Map<ToolBuilding | null, MonthlyToolGroups>();
  for (const key of ['total', 'maintenance', 'inspection'] as const) {
    for (const tool of groups[key]) {
      let group = byBuilding.get(tool.building);
      if (!group) {
        group = { total: [], maintenance: [], inspection: [] };
        byBuilding.set(tool.building, group);
      }
      group[key].push(tool);
    }
  }
  return { flows, groups, byBuilding };
}
export function flowToolName(
  flow: OperationsToolFlow,
  toolNames: ReadonlyMap<string, string>,
): string {
  const names = flow.toolIds
    .map((id) => toolNames.get(id))
    .filter(Boolean);
  return names.length ? names.join('、') : flow.name || '关联工具待完善';
}
