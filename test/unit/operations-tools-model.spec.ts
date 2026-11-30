import {
  deriveTools,
  deriveToolsMonth,
  chinaToday,
  daysRemaining,
} from '../../client/src/pages/OperationsToolsManagement/model';

const tool = (id: string, building: string | null, extra = {}) => ({
  id,
  name: id,
  building,
  model: '',
  place: '',
  code: '',
  conclusion: '',
  scrapStatus: '',
  maintenanceDue: null,
  inspectionDue: null,
  issues: [],
  checks: {},
  ...extra,
});
describe('tools unified chart and drilldown model', () => {
  it('uses Shanghai month boundaries, preferring actual dates while leaving the ledger unfiltered by month', () => {
    const today = chinaToday(Date.parse('2026-10-31T16:00:00Z'));
    expect(today).toBe('2026-11-01');
    const snapshot: any = {
      tools: [
        tool('recA', 'A楼'),
        tool('recB', 'A楼', { inspectionDue: '2026-11-30' }),
        tool('recC', 'B楼'),
      ],
      flows: [
        {
          id: 'actual',
          kind: 'inspection',
          toolIds: ['recA'],
          date: '2026-10-31',
          actualDate: '2026-11-01',
        },
        {
          id: 'planned',
          kind: 'maintenance',
          toolIds: ['recA'],
          date: '2026-11-03',
          actualDate: null,
        },
        {
          id: 'old',
          kind: 'maintenance',
          toolIds: ['recC'],
          date: '2026-10-31',
          actualDate: null,
        },
        {
          id: 'disabled',
          kind: 'borrow',
          toolIds: ['recC'],
          date: '2026-11-03',
          actualDate: null,
        },
      ],
    };
    const month = deriveToolsMonth(
      snapshot,
      'A楼',
      '',
      today,
      today.slice(0, 7),
    );
    expect(month.flows.map((flow) => flow.id)).toEqual(['planned', 'actual']);
    expect(month.groups.total.map((item) => item.id).sort()).toEqual([
      'recA',
      'recB',
    ]);
    expect(month.groups.inspection.map((item) => item.id)).toEqual(['recB']);
    expect(month.byBuilding.get('A楼')).toEqual(month.groups);
    expect(month.byBuilding.has('B楼')).toBe(false);
    expect(deriveTools(snapshot, '', '', today).tools).toHaveLength(3);
  });
  it('does not count unapproved borrowing and uses stable ids instead of names', () => {
    const snapshot: any = {
      tools: [tool('recA', 'A楼'), tool('recB', 'B楼')],
      flows: [
        { id: 'f1', kind: 'borrow', status: '主管审批', toolIds: ['recA'] },
        { id: 'f2', kind: 'borrow', status: '工具已出库', toolIds: ['recB'] },
      ],
    };
    const result = deriveTools(snapshot, '', '', '2026-09-30');
    expect(result.groups.borrow.map((t) => t.id)).toEqual(['recB']);
    expect(result.buildings.reduce((sum, b) => sum + b.tools.length, 0)).toBe(
      result.tools.length,
    );
    expect(
      deriveTools(snapshot, 'A楼', '', '2026-09-30').groups.borrow,
    ).toEqual([]);
  });
  it('retains unassigned tools in the month total and their own drilldown', () => {
    const snapshot: any = {
      tools: [tool('recUnassigned', null, { inspectionDue: '2026-11-30' })],
      flows: [],
    };
    const month = deriveToolsMonth(snapshot, '', '', '2026-11-15', '2026-11');
    expect(month.groups.total.map(item => item.id)).toEqual(['recUnassigned']);
    expect(month.byBuilding.get(null)).toEqual(month.groups);
  });
  it('uses the stated service building before the linked tool building', () => {
    const snapshot: any = {
      tools: [tool('recA', 'A楼')],
      flows: ['B楼', null].map((building, index) => ({
        id: `recFlow${index}`, kind: 'maintenance', building, toolIds: ['recA'], date: '2026-11-08',
      })),
    };
    const month = deriveToolsMonth(snapshot, 'A楼', '', '2026-11-10', '2026-11');
    expect(month.flows.map(flow => flow.id)).toEqual(['recFlow1']);
    expect(month.byBuilding.get('A楼')?.total.map(tool => tool.id)).toEqual(['recA']);
  });
  it('finds service progress and counts linked tools only for the selected month and building', () => {
    const snapshot: any = {
      tools: [tool('recA', 'A楼'), tool('recB', 'B楼'), tool('recOld', 'A楼')],
      flows: [
        {
          id: 'current',
          kind: 'maintenance',
          toolIds: ['recA', 'recB'],
          status: '已登记实际日期',
          actualDate: '2026-11-03',
        },
        {
          id: 'old',
          kind: 'maintenance',
          toolIds: ['recOld'],
          status: '已登记实际日期',
          actualDate: '2026-10-31',
        },
      ],
    };
    const { flows, groups, byBuilding } = deriveToolsMonth(
      snapshot, 'A楼', '已登记实际日期', '2026-11-15', '2026-11',
    );
    expect(flows.map((flow) => flow.id)).toEqual(['current']);
    expect(groups.total.map((item) => item.id)).toEqual(['recA']);
    expect(byBuilding.get('A楼')?.total.map((item) => item.id)).toEqual(['recA']);
    expect(byBuilding.has('B楼')).toBe(false);
  });
  it('zero and missing dates remain distinct and search applies to all drilldowns', () => {
    expect(daysRemaining(null, '2026-09-30')).toBeNull();
    expect(daysRemaining('2026-09-30', '2026-09-30')).toBe(0);
    const snapshot: any = {
      tools: [
        tool('recA', 'A楼', { maintenanceDue: '2026-09-30' }),
        tool('recB', 'B楼'),
      ],
      flows: [],
    };
    expect(
      deriveTools(snapshot, '', 'recA', '2026-09-30').groups.maintenance,
    ).toHaveLength(1);
    expect(
      deriveTools(snapshot, '', 'recB', '2026-09-30').groups.maintenance,
    ).toHaveLength(0);
  });
  it('keeps chart totals and deduplicated problems consistent for ten thousand tools', () => {
    const snapshot: any = {
      tools: Array.from({ length: 10000 }, (_, i) =>
        tool(`rec${i}`, i % 2 ? 'A楼' : 'B楼'),
      ),
      flows: Array.from({ length: 10000 }, (_, i) => ({
        id: `flow${i}`,
        kind: 'quality',
        status: '检修中',
        toolIds: [`rec${i}`, `rec${i}`],
        checks: { 功能正常: false },
      })),
    };
    const result = deriveTools(snapshot, 'A楼', '', '2026-09-30');
    expect(result.groups.quality).toHaveLength(5000);
    expect(result.buildings[0].tools).toHaveLength(5000);
    expect(result.problems[0].tools).toHaveLength(5000);
    expect(new Set(result.problems[0].tools.map((t) => t.id)).size).toBe(5000);
  });
});
