import { NANTONG_ASSISTANT_BUSINESS_SOURCES as sources } from '../../shared/nantong-assistant-business-sources';
import { planAssistantBusinessQuery } from '../../server/modules/bitable-sync/nantong-assistant-query';
import { matchesAssistantStatus } from '../../server/modules/bitable-sync/nantong-assistant-display-fields';
const now = new Date('2026-12-12T12:00:00Z');

function ask(...turns: string[]) {
  let ids: string[] = [];
  const history: Array<{ role: 'user'; content: string }> = [];
  const results = turns.map(content => {
    history.push({role:'user', content});
    const plan = planAssistantBusinessQuery(history, sources, ids, undefined, now);
    ids = plan.kind === 'read' ? plan.sources.map(s => s.id) : [];
    return plan.kind === 'read' ? {ids, ...plan.query, coverage:plan.coverage} : plan;
  });
  return results[results.length - 1];
}

it.each([
  ['D楼本月有几项互查还没整改？','cross-inspection','未整改'],
  ['查交叉互查待整改问题','cross-inspection','待整改'],
  ['互查已销项的有哪些？','cross-inspection','已整改'],
  ['本月现场风险检查已整改','site-risk','已整改'],
  ['交叉互查标准指引','cross-guides',undefined],
  ['逾期未归还的借调记录','inventory-borrow','逾期未归还'],
  ['采购待入库','purchase-inbounds','待入库'],
  ['今日运行指标','daily-kpis',undefined],
  ['今天有哪些人请假？','leave-staff',undefined],
  ['本月培训完成率和考核通过率','training-progress',undefined],
  ['设备维修进度','equipment-repair-status',undefined],
  ['待结案的维修单有哪些','equipment-repair-status',undefined],
])('识别单一来源且不产生伪关键词 %s', (question, source, status) => {
  const answer = ask(question!);
  expect(answer).toMatchObject({ ids: [source] });
  expect(answer).not.toHaveProperty('keyword');
  if (status) expect(answer).toHaveProperty('status', status);
});

it('keeps a scoped search across follow-ups without confusing the topic or scope', () => {
  const q = ['H楼上月互查销项率', '那D楼呢', '只看待验收', '下一页'];
  expect(ask(...q)).toMatchObject({ids:['cross-inspection'], building:'D楼', month:'2026-11',status:'待验收',page:2});
  const all = ask(...q, '全部楼栋');
  expect(all).toMatchObject({status:'待验收',month:'2026-11'});
  expect(all).not.toHaveProperty('building');
  const stock = ask(...q, '查下库存里的签字笔还有多少支');
  expect(stock).toMatchObject({ids:['inventory-ledger'],keyword:'签字笔'});
  expect(stock).not.toHaveProperty('building');
  expect(ask('互查历史遗留未解决问题有哪些？')).toMatchObject({legacy:true});
  expect(ask('互查历史遗留未解决问题有哪些？')).not.toHaveProperty('status');
  expect(ask('互查历史遗留','只看待整改')).toMatchObject({legacy:true, status:'待整改'});
});

it('keeps training scope when switching from metrics to people and course exceptions', () => {
  const q = ['D楼上月培训完成率和考核通过率','还有谁没签到？'];
  expect(ask(...q)).toMatchObject({ids:['training-participants'],building:'D楼',month:'2026-11',status:'未签到'});
  expect(ask(...q, '只看待考核')).toMatchObject({ids:['training-participants'],building:'D楼',month:'2026-11',status:'待考核'});
  expect(ask(...q, '那本月的考核通过率呢')).not.toHaveProperty('status');
});

it('supports weekday, literal keyword, scoped replacement, and explicit grouped searches', () => {
  expect(ask('上周三谁在值班')).toMatchObject({ids:['schedule-month'],date:'2026-12-02'});
  expect(ask('最近两天D楼考勤')).toMatchObject({ids:['attendance-history'],start:'2026-12-11',end:'2026-12-12'});
  expect(ask('查H楼库存“培训”')).toMatchObject({ids:['inventory-ledger'],keyword:'培训',building:'H楼'});
  expect(ask('查H楼库存“纸杯”','换成矿泉水')).toMatchObject({ids:['inventory-ledger'],keyword:'矿泉水',building:'H楼'});
  expect(ask('全项目搜索“矿泉水”','下一组','下一组')).toMatchObject({coverage:expect.stringContaining('第 3/'),keyword:'矿泉水'});
  expect(ask('全项目查矿泉水','查本月培训','下一组')).toMatchObject({kind:'clarify'});
  expect(ask('查本月和上月培训')).toMatchObject({kind:'clarify'});
  expect(ask('查库存第0页')).toMatchObject({kind:'clarify'});
});
it('does not silently broaden a detached page request', () => {
  const result = planAssistantBusinessQuery([{role:'user',content:'下一页'}],sources,['inventory-ledger'],undefined,now);
  expect(result.kind).toBe('clarify');
});
it('distinguishes pending verification from closed and unrelated status enums', () => {
  expect(matchesAssistantStatus('cross-inspection','待验收',{status:'verification'})).toBe(true);
  expect(matchesAssistantStatus('cross-inspection','已整改',{status:'verification'})).toBe(false);
  expect(matchesAssistantStatus('cross-inspection','未解决',{status:'unresolved'})).toBe(true);
  expect(matchesAssistantStatus('cross-inspection','待核对',{status:'unknown'})).toBe(true);
  expect(matchesAssistantStatus('site-risk','已整改',{status:'completed'})).toBe(true);
  expect(matchesAssistantStatus('site-risk','待整改',{status:'rectifying'})).toBe(true);
  expect(matchesAssistantStatus('site-risk','挂起',{status:'suspended'})).toBe(true);
});
