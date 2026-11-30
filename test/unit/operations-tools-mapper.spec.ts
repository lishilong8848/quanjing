import {
  mapTool,
  mapFlow,
  mapToolServiceRecord,
  scopeToolsSnapshot,
} from '../../server/modules/operations-tools/operations-tools.mapper';
import type { AccessPrincipal } from '../../shared/access-control.interface';
import type { OperationsToolsSnapshot, ToolSourceStatus } from '../../shared/operations-tools.interface';
import { deriveToolsMonth } from '../../client/src/pages/OperationsToolsManagement/model';

describe('operations tools typed mapping and access', () => {
  it('maps both service types with the verified shared dates and ledger relation', () => {
    const fields = {
      维护工具: { link_record_ids: ['recA', 'recB'] },
      计划维护日期: '2026-10-30',
      实际维护日期: '2026-11-02',
      维护记录单: [{ name: '维护记录' }],
      送检报告: [{ name: '送检报告' }],
      检测结论: '合格',
    };
    expect(
      mapToolServiceRecord({
        record_id: 'recS',
        fields: { ...fields, 办理类型: '工具送检' },
      }),
    ).toMatchObject({
      kind: 'inspection',
      recordType: '工具送检',
      toolIds: ['recA', 'recB'],
      date: '2026-10-30',
      actualDate: '2026-11-02',
      status: '已登记实际日期',
      reason: '合格',
      attachments: ['维护记录', '送检报告'],
    });
    expect(
      mapToolServiceRecord({
        record_id: 'recM',
        fields: { ...fields, 办理类型: '自检维护' },
      })?.kind,
    ).toBe('maintenance');
  });
  it.each([
    [
      { 审批进度: [{ text: '审批中' }], 实际维护日期: '2026-11-02', 检测结论: '合格' },
      '审批中',
    ],
    [{ 检测结论: { select: { name: '不合格' } } }, '已登记检测结论'],
    [{ 工具检测是否合格: '合格' }, '已登记检测结论'],
    [{ 计划维护日期: '2026-11-03', 检测结论: '待检测' }, '已有办理计划'],
    [{ 工具检测是否合格: false, 维护记录单: [{ name: '空白模板' }] }, '未登记进度'],
    [{ 处理方式: '转检修' }, '未登记进度'],
    [{}, '未登记进度'],
  ])('displays the recorded progress for %j', (fields, status) => {
    expect(mapToolServiceRecord({ record_id: 'recS', fields })?.status).toBe(status);
  });
  it('preserves missing quantities and computes monthly maintenance without the erroneous formula', () => {
    const tool = mapTool({
      record_id: 'recA',
      fields: {
        工具名称: [{ text: '验电器' }],
        楼栋: '南通A楼',
        维护周期: '每月',
        当前维护日期: '2026-08-31',
        维护过期时间: '2030-08-31',
      },
    });
    expect(tool).toMatchObject({
      id: 'recA',
      building: 'A楼',
      quantity: null,
      maintenanceDue: '2026-09-30',
      inspectionDue: null,
    });
  });
  it('counts active tools with a negative scrap flag and excludes tools actually scrapped', () => {
    const tools = [false, '否', '未报废', true, '已报废'].map((flag, index) => mapTool({
      record_id: `recTool${index}`,
      fields: { 工具名称: `测试工具${index}`, 楼栋: 'A楼', 是否报废: flag, 当前维护日期: '2026-10-20', 维护周期: '每月' },
    })!);
    expect(tools.map(tool => tool.scrapStatus)).toEqual(['', '', '', '已报废', '已报废']);
    const month = deriveToolsMonth({ tools, flows: [] }, '', '', '2026-11-10', '2026-11');
    expect(month.groups.maintenance.map(tool => tool.id)).toEqual(['recTool0', 'recTool1', 'recTool2']);
  });
  it('does not turn unnamed or ID-less placeholder rows into assets', () => {
    expect(
      mapTool({ record_id: 'empty', fields: { 楼栋: '南通A楼' } }),
    ).toBeNull();
    expect(mapTool({ fields: { 工具名称: '名称' } })).toBeNull();
  });
  it('keeps linked stable ids without treating display names as ids', () => {
    const flow = mapFlow('borrow', {
      record_id: 'flow1',
      fields: {
        借用工具: { link_record_ids: ['recA', 'recB'] },
        审批结果: '工具已出库',
        借用数量: 3,
      },
    });
    expect(flow).toMatchObject({
      toolIds: ['recA', 'recB'],
      status: '工具已出库',
      quantity: 3,
    });
    expect(
      mapFlow('repair', {
        record_id: 'repair1',
        fields: { 检修工具名称: '重名工具', 楼栋: 'A楼' },
      })?.toolIds,
    ).toEqual([]);
  });
  it('fails closed and never leaks a mixed-building flow to a building account', () => {
    const a = mapTool({
      record_id: 'recA',
      fields: { 工具名称: 'A工具', 楼栋: '南通A楼' },
    })!;
    const b = mapTool({
      record_id: 'recB',
      fields: { 工具名称: 'B工具', 楼栋: '南通B楼' },
    })!;
    const mixed = mapFlow('borrow', {
      record_id: 'flow1',
      fields: { 借用工具: ['recA', 'recB'], 审批结果: '工具已出库' },
    })!;
    const snapshot: any = {
      tools: [a, b],
      flows: [mixed],
      sources: {},
      generatedAt: '2026-09-30T00:00:00Z',
      refreshing: false,
    };
    expect(
      scopeToolsSnapshot(
        { role: 'inventory_admin', purchaseBuilding: 'A楼' },
        snapshot,
      ).tools,
    ).toEqual([a]);
    expect(
      scopeToolsSnapshot(
        { role: 'inventory_admin', purchaseBuilding: 'A楼' },
        snapshot,
      ).flows,
    ).toEqual([]);
    expect(() =>
      scopeToolsSnapshot(
        { role: 'inventory_admin', purchaseBuilding: null },
        snapshot,
      ),
    ).toThrow();
    expect(() =>
      scopeToolsSnapshot({ role: 'guest', purchaseBuilding: null }, snapshot),
    ).toThrow();
    expect(() =>
      scopeToolsSnapshot(
        { role: 'purchase_admin', purchaseBuilding: 'A楼' },
        snapshot,
      ),
    ).toThrow();
  });

  const ready: ToolSourceStatus = { state: 'ready', updatedAt: '2026-11-01T00:00:00Z', message: null, sourceUrl: '', formUrl: null };
  const scopedSnapshot: OperationsToolsSnapshot = {
    tools: ['A楼', 'B楼'].map((building, index) => mapTool({
      record_id: `recScope${index}`, fields: { 工具名称: `测试工具${index}`, 专业: '电气', 楼栋: building },
    })!),
    flows: ['A楼', 'B楼', ''].map((building, index) => mapToolServiceRecord({
      record_id: `recService${index}`, fields: { 维护工具: { link_record_ids: ['recScope0'] }, 楼栋: building },
    })!),
    sources: { ledger: ready, maintenance: ready },
    generatedAt: '2026-11-01T00:00:00Z', refreshing: false, scopedBuilding: null,
  };
  const engineer: AccessPrincipal = {
    role: 'professional_engineer', purchaseBuilding: 'A楼', specialties: ['电气'],
    permissionContext: { module: 'tools', action: 'read' },
  };

  it('checks the explicit service building as well as professional scope of the linked tools', () => {
    const result = scopeToolsSnapshot(engineer, scopedSnapshot);
    expect(result.tools.map(tool => tool.id)).toEqual(['recScope0']);
    expect(result.flows.map(flow => flow.id)).toEqual(['recService0', 'recService2']);
  });

  it('returns the same read scope after an authorized refresh with different scoped permissions', () => {
    const principal: AccessPrincipal = {
      ...engineer,
      buildings: ['A楼', 'B楼'],
      personalRules: [
        { id: 'read-deny-b', module: 'tools', actions: ['read'], effect: 'deny', buildings: ['B楼'], specialties: null },
        { id: 'refresh-deny-a', module: 'tools', actions: ['refresh'], effect: 'deny', buildings: ['A楼'], specialties: null },
      ],
    };
    const refreshed = scopeToolsSnapshot({
      ...principal,
      permissionContext: { module: 'tools', action: 'refresh' },
      permissionRequirements: [{ module: 'tools', action: 'read' }, { module: 'tools', action: 'refresh' }],
    }, scopedSnapshot);
    expect(refreshed.tools.map(tool => tool.id)).toEqual(['recScope0']);
    expect(refreshed).toEqual(scopeToolsSnapshot(principal, scopedSnapshot));
  });

  it.each(['loading', 'error', 'stale'] as const)('marks scoped service records %s when their ledger is %s', (state) => {
    const snapshot = { ...scopedSnapshot, sources: { ledger: { ...ready, state }, maintenance: ready } };
    expect(scopeToolsSnapshot(engineer, snapshot).sources.maintenance.state).toBe(state);
    expect(scopeToolsSnapshot({ role: 'inventory_admin', purchaseBuilding: 'A楼' }, snapshot).sources.maintenance.state).toBe(state);
    expect(scopeToolsSnapshot({ role: 'admin', purchaseBuilding: null }, snapshot).sources.maintenance.state).toBe('ready');
  });
});
