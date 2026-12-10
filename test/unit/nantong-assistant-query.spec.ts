import type { NantongAssistantMessage } from '../../shared/nantong-assistant.interface';
import { NANTONG_ASSISTANT_BUSINESS_SOURCES as sources } from '../../shared/nantong-assistant-business-sources';
import { planAssistantBusinessQuery } from '../../server/modules/bitable-sync/nantong-assistant-query';
import { formatAssistantBusinessMetric, matchesAssistantStatus, projectAssistantBusinessDetails, projectAssistantTrainingProgress } from '../../server/modules/bitable-sync/nantong-assistant-display-fields';

const midnight = new Date('2026-11-30T16:05:00Z');
const ask = (questions: string[], ids: string[] = []) => planAssistantBusinessQuery(
  questions.map(content => ({ role: 'user', content } satisfies NantongAssistantMessage)), sources, ids, undefined, midnight);

describe('小助手业务问句', () => {
  it.each([
    ['H楼 C4019 还有多少箱？', 'inventory-ledger', { building: 'H楼', keyword: 'C4019' }],
    ['查 H楼娃哈哈矿泉水库存还有多少箱', 'inventory-ledger', { building: 'H楼', keyword: '娃哈哈矿泉水' }],
    ['CG261120-601 签收到哪一步了', 'purchase-orders', { keyword: 'CG261120-601' }],
    ['查D楼上个月培训完成率和考核通过率', 'training-progress', { building: 'D楼', month: '2026-11' }],
    ['D楼2026-11的培训情况', 'training-progress', { building: 'D楼', month: '2026-11' }],
    ['查11月29日至12月5日排班', 'schedule-month', { start: '2026-11-29', end: '2026-12-05' }],
    ['查昨天的排班', 'schedule-month', { date: '2026-11-30' }],
    ['12月29日至1月5日排班', 'schedule-month', { start: '2026-12-29', end: '2027-01-05' }],
    ['最近七天排班', 'schedule-month', { start: '2026-11-25', end:'2026-12-01' }],
    ['查陈凯的人员档案', 'organization-profile-detail', { keyword: '陈凯' }],
    ['查看E楼 UPS-02 的设备维修履历', 'equipment-history', { keyword: 'UPS-02', building: 'E楼' }],
  ] as const)('%s', (text, id, filters) => {
    const plan = ask([text]);
    expect(plan).toMatchObject({ kind: 'read', sources: expect.arrayContaining([expect.objectContaining({ id })]), query: filters });
  });

  it('keeps the last filters while paging twice, replaces the building, and clears them on a topic change', () => {
    const first = '查H楼库存“矿泉水”';
    const pages = [first, '下一页', '下一页'];
    const ids = ['inventory-ledger'];
    expect(ask(pages, ids)).toMatchObject({ query: { building: 'H楼', keyword: '矿泉水', page: 3 } });
    expect(ask([...pages, '那D楼呢'], ids)).toMatchObject({ query: { building: 'D楼', keyword: '矿泉水' } });
    expect(ask([first, '查本月培训'], ids)).toMatchObject({ query: { month: '2026-12' } });
    expect(ask([first, '查本月培训'], ids)).not.toMatchObject({ query: { building: 'H楼' } });
  });
  it('clarifies invalid dates and recognizes directory and write requests', () => {
    const combined = ask(['查D楼11月培训完成率和考核通过率']);
    expect(combined.kind === 'read' && combined.sources.map(s => s.id)).toEqual(['training-progress']);
    expect(ask(['查2026-02-30排班']).kind).toBe('clarify');
    expect(ask(['可以查询哪些业务数据']).kind).toBe('directory');
    expect(ask(['帮我删除采购单']).kind).toBe('clarify');
    const search = ask(['全项目搜索“矿泉水”']);
    expect(search).toMatchObject({ kind: 'read', coverage: expect.stringContaining('不代表全量'), query: { keyword: '矿泉水' } });
    expect(search.kind === 'read' && search.sources.every(s => s.read?.params.keyword)).toBe(true);
    const later = ask(['全项目查矿泉水 第 15 组']);
    expect(later).toMatchObject({kind:'read', coverage:expect.stringContaining('第 15/'), query:{keyword:'矿泉水'}});
    expect(later.kind === 'read' && later.sources.some(source => !source.read?.params.keyword)).toBe(true);
    expect(planAssistantBusinessQuery([{ role:'user',content:'本页数据' }], sources, [], '/not-a-page').kind).toBe('clarify');
  });
  it('filters actual statuses and keeps a people-list question separate from a name search', () => {
    const plan = ask(['D楼11月培训还有哪些人待考核？']);
    expect(plan).toMatchObject({ kind:'read', sources: [expect.objectContaining({id:'training-participants'})], query: {status:'待考核', building:'D楼'} });
    expect(plan.kind === 'read' && plan.query.keyword).toBeUndefined();
    expect(matchesAssistantStatus('training-participants','待考核',{assessments:[{status:'pending',plannedOnly:true}]})).toBe(false);
    expect(matchesAssistantStatus('inventory-borrow','逾期未归还',{overdue:true})).toBe(true);
    expect(matchesAssistantStatus('purchase-orders','待签收',{statusLabel:'下单完成（待签收）'})).toBe(true);
    expect(matchesAssistantStatus('purchase-orders','待签收',{})).toBeUndefined();
  });
});

describe('小助手采用培训明细口径', () => {
  it('uses person-course counts and excludes engineers and unregistered planned places', () => {
    const assessments = Array.from({ length: 10 }, (_, i) => ({ status: i < 7 ? 'passed' : 'pending', signedIn: i < 7 }));
    const data = { details: { participants: [
      ...Array.from({ length: 4 }, () => ({ building: 'D楼', assessments })),
      { building: 'D楼', assessments: assessments.map(() => ({ signedIn: true, status: 'passed' })) },
      { building: 'D楼', trainingExempt: true, assessments },
      { building: 'D楼', assessments: [{ plannedOnly: true, signedIn: false, status: 'absent' }] },
    ] }, participation: [{ building: 'D楼', trainingCompletionRate: 100 }] };
    expect(projectAssistantTrainingProgress(data, 'training-progress')).toMatchObject({
      assistantParticipation: [{ building: 'D楼', assignments: 50, signedIn: 38, trainingCompletionRate: 76, assessmentPassRate: 76 }],
    });
    expect(formatAssistantBusinessMetric('assessmentPassRate', null)).toBe('—');
    expect(formatAssistantBusinessMetric('assessmentPassRate', 0)).toBe('0%');
    expect(formatAssistantBusinessMetric('trainingCompletionRate', 99.99)).toBe('>99.9%');
    expect(projectAssistantTrainingProgress({ ...data, details: { participationRolesUnavailable: true } }, 'training-assessment'))
      .toMatchObject({ dataIncomplete: true, assistantParticipation: [{ assessmentPassRate: null }] });
  });
});

it('projects authorized person-hour details and per-building electricity without exposing the source records', () => {
  const people = [{ name:'测试员工', building:'A楼', openId:'private-id', details:{
    leave:[{hours:4, date:'2026-11-30',leaveType:'年假',reason:'private-reason'}],
    overtime:[], pendingOvertime:[{hours:2,startAt:'2026-11-30T10:00:00Z'}],
  } }];
  const leave = projectAssistantBusinessDetails({people}, 'leave-hour-details')?.assistantLeaveDetails;
  expect(leave).toMatchObject([{name:'测试员工', building:'A楼', hours:4, leaveType:'年假'}]);
  expect(JSON.stringify(leave)).not.toContain('private-');
  expect(projectAssistantBusinessDetails({people}, 'overtime-hour-details')?.assistantOvertimeDetails).toMatchObject([{hours:2,statusLabel:'待确认加班'}]);
  const project = projectAssistantBusinessDetails({details:{buildingMetrics:{electricityKwh:{date:'2026-11-30',rows:[{building:'E楼',value:200}]}}}},'daily-kpis');
  expect(project?.assistantKpiBuildings).toEqual([{building:'E楼',date:'2026-11-30',electricityKwh:{value:200,date:'2026-11-30'}}]);
  expect(formatAssistantBusinessMetric('electricityKwh',{value:200,date:'2026-11-30'})).toContain('200 kWh');
});
