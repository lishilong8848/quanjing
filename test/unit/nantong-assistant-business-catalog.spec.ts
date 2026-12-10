import { BUSINESS_PERMISSION_CATALOG } from '../../shared/business-permissions';
import { NANTONG_ASSISTANT_BUSINESS_SOURCES as sources } from '../../shared/nantong-assistant-business-sources';
import { PERMISSION_ROUTE_CLASSIFICATIONS } from '../../shared/permission-route-classification';
import { assistantDetailDirectory, resolveAssistantDetailTarget } from '../../server/modules/bitable-sync/nantong-assistant-detail-lookup';
import { planAssistantBusinessQuery } from '../../server/modules/bitable-sync/nantong-assistant-query';

describe('assistant business sources', () => {
  test('every business permission has an explicit source or unavailability reason', () => {
    const modules = new Set(sources.map(source => source.module));
    expect(BUSINESS_PERMISSION_CATALOG.filter(entry => !modules.has(entry.id))).toEqual([]);
    expect(new Set(sources.map(source => source.id)).size).toBe(sources.length);
    for (const source of sources) {
      expect(source.pagePath).toMatch(/^\/[a-z0-9-]+(?:\/[a-z0-9-]+)*$/u);
      expect(source.keywords.length).toBeGreaterThan(0);
      if (!source.read) expect(source.reason).toBeTruthy();
    }
  });

  test('each lookup uses an explicitly classified read GET in its original permission module', () => {
    for (const source of sources) {
      const read = source.read;
      if (!read) continue;
      const route = PERMISSION_ROUTE_CLASSIFICATIONS.find(route => route.method === 'GET' && route.path === read.path);
      expect({ source: source.id, kind: route?.kind, permission: route?.permission }).toEqual({
        source: source.id, kind: 'business', permission: { module: source.module, action: 'read' },
      });
      expect(read.path).toMatch(/^\/api\/(?:[a-z0-9-]+\/?|:[a-zA-Z]+\/?)+$/u);
      expect([...Object.values(read.params), ...Object.keys(read.defaults || {})]).not.toContainEqual(
        expect.stringMatching(/force|refresh|retry|notify|recheck|url|token|file/i),
      );
      expect(read.result.rows.length || read.result.summary).toBeTruthy();
    }
    const read = (id: string) => sources.find(source => source.id === id)?.read;
    expect(['inbound', 'outbound', 'borrow'].map(kind => read('inventory-' + kind)?.defaults?.type)).toEqual(['inbound', 'outbound', 'borrow']);
    expect(read('maintenance-planned')?.defaults).toEqual({ kind: 'planned' });
    expect(read('maintenance-unplanned')?.defaults).toEqual({ kind: 'unplanned' });
    expect(read('threshold-records')?.defaults).toEqual({ view: 'snapshot' });
    expect(read('training-progress')?.result.rows).toEqual(['assistantParticipation']);
    expect(read('training-assessment')?.result.rows).toEqual(['assistantParticipation']);
    expect(read('training-participants')?.result.rows).toEqual(['details.participants']);
    expect(read('daily-kpis')?.result).toEqual({ rows: ['assistantKpiBuildings'], summary: 'metrics' });
    expect(read('leave-hour-details')?.result.rows).toEqual(['assistantLeaveDetails']);
    expect(read('overtime-hour-details')?.result.rows).toEqual(['assistantOvertimeDetails']);
    expect(read('schedule-month')?.params).toEqual({ year: 'year', monthNumber: 'month' });
    expect(read('purchase-orders')?.defaults).toEqual({ view: 'orders' });
  });

  test('新增的补卡、设备、库存、知识库查询复用业务页的只读数据', () => {
    const findSource = (id: string) => sources.find(source => source.id === id);
    expect(findSource('attendance-corrections')).toMatchObject({
      module: 'attendance', pagePath: '/attendance-corrections',
      read: { path: '/api/attendance/corrections', result: { rows: ['records'] } },
    });
    expect(findSource('equipment-repair-status')).toMatchObject({
      module: 'equipment_ledger', keywords: expect.arrayContaining(['待维修', '待结案']),
      read: { path: '/api/equipment-ledger/history-devices', result: { rows: ['devices'], summary: 'repairCounts.all' } },
    });
    expect(findSource('equipment-lifecycle')?.keywords).not.toContain('待维修');
    expect(findSource('equipment-ledger-overview')?.read).toMatchObject({
      path: '/api/equipment-ledger/dashboard', result: { rows: ['buildings'], summary: 'overview.metrics' },
    });
    expect(findSource('equipment-collections')?.read).toMatchObject({
      path: '/api/equipment-ledger/items', defaults: { kind: 'collection' }, result: { rows: ['items'], total: 'total' },
    });
    expect(findSource('inventory-overview')?.read).toMatchObject({
      path: '/api/inventory-management/dashboard', defaults: { view: 'overview' }, result: { rows: ['buildings'], summary: 'summary' },
    });
    expect(findSource('knowledge-stats')?.read).toMatchObject({
      path: '/api/operations-kb/stats', result: { rows: [], summary: '$' },
    });
    for (const id of ['equipment-unbound-repairs', 'inventory-storage-locations', 'operations-anomaly-followup', 'publication-table', 'lighthouse-stocktake']) {
      expect(findSource(id)).toMatchObject({ read: null, reason: expect.any(String) });
    }
  });

  test.each([
    ['本月我的补卡进度', 'attendance-corrections'],
    ['B楼待维修和待结案分别有多少张', 'equipment-repair-status'],
    ['设备集合台账', 'equipment-collections'],
    ['库存总览', 'inventory-overview'],
    ['知识库文档总数', 'knowledge-stats'],
    ['未关联维修单', 'equipment-unbound-repairs'],
    ['库位目录', 'inventory-storage-locations'],
  ])('将 %s 匹配到专用来源 %s', (question, id) => {
    const plan = planAssistantBusinessQuery([{ role: 'user', content: question }], sources, []);
    expect(plan.kind === 'read' && plan.sources.map(source => source.id)).toEqual([id]);
  });
});

describe('assistant record detail selection', () => {
  const person = { recordId: 'recP01', supervisorText: '测试甲', code: 'E101', buildingsSpecialties: ['南通E楼/电气'] };
  const another = { ...person, recordId: 'recP02', code: 'D101', buildingsSpecialties: ['D楼'] };
  const asset = { id: 'recA01', name: '测试泵', code: 'PUMP-01', sourceCode: 'P.01', building: 'A楼' };
  const operators = { organizations: [person, another] };
  const devices = { devices: [{ asset }], status: 'ready', stale: false };

  test('only fixed directory and detail routes are reachable', () => {
    expect(assistantDetailDirectory('organization-profile-detail')?.id).toBe('organization');
    expect(assistantDetailDirectory('equipment-history')?.read?.path).toBe('/api/equipment-ledger/history-devices');
    expect(assistantDetailDirectory('/api/access/anything')).toBeUndefined();
    expect(resolveAssistantDetailTarget('organization-profile-detail', operators, { keyword: '测试甲', building: 'E楼' })).toEqual({
      path: '/api/bitable/organization-person-profile/organization/recP01',
    });
    expect(resolveAssistantDetailTarget('organization-profile-detail', operators, { keyword: 'd101' })).toEqual({
      path: '/api/bitable/organization-person-profile/organization/recP02',
    });
    expect(resolveAssistantDetailTarget('equipment-history', devices, { keyword: 'pump-01' })).toEqual({
      path: '/api/equipment-ledger/history?assetId=recA01',
    });
    expect(resolveAssistantDetailTarget('equipment-history', devices, { keyword: '测试泵', building: 'B楼' })).toHaveProperty('note');
  });

  test('exact public values only; ambiguous, unsafe, stale, or incomplete input never produces a request', () => {
    for (const keyword of ['', '测试', 'recP01', '测试甲', '../recP01']) {
      expect(resolveAssistantDetailTarget('organization-profile-detail', operators, { keyword })).toHaveProperty('note');
    }
    for (const badId of ['../secret', 'abc?copy=1', 'recA/extra', 'recA%2fnext', '\r\n']) {
      const bad = { organizations: [{ ...person, recordId: badId }] };
      expect(resolveAssistantDetailTarget('organization-profile-detail', bad, { keyword: '测试甲' })).toHaveProperty('note');
    }
    for (const directory of [null, { organizations: [] }, { ...devices, stale: true },
      { ...devices, status: 'loading' }, { ...devices, total: 2 }, { ...devices, totalPages: 2 },
      { ...devices, hasMore: true }, { ...devices, dataIncomplete: true }, { ...devices, devices: [null] },
      { ...devices, devices: Array(10_001).fill({ asset }) }]) {
      expect(resolveAssistantDetailTarget('equipment-history', directory, { keyword: 'PUMP-01' })).toHaveProperty('note');
    }
  });
});
