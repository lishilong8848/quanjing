import type { NantongAssistantBusinessSource as Source } from '../../../shared/nantong-assistant-business-sources';
import type { NantongAssistantBusinessQuery as Query, NantongAssistantChatResponse } from '../../../shared/nantong-assistant.interface';
import { matchesAssistantStatus } from './nantong-assistant-display-fields';
import { summarizeCrossClosure, summarizeSiteRectification } from '../../../shared/cross-inspection-closure';
import { formatTrainingPercent, trainingParticipationRate } from '../../../shared/training-participation-progress';
import {
  assistantComparisonRows, crossStatus, crossStatusCounts, resolvedBuildings, safeValue, type AuthorizedAssistantData,
} from './nantong-assistant-business-reader';

type Row = Record<string, unknown>;
type Read = (id:string, query:Query) => Promise<AuthorizedAssistantData | {note:string} | null>;
type Metric = { text:string; value:number | null; unit:string };

// Only historical, additive record sets. A dashboard of current balances cannot be
// used to reconstruct last month's stock, nor may page counts stand for totals.
const ledger = new Set(['cross-inspection', 'site-risk', 'ali-drill-review', 'purchase-orders']);
const periods = new Set(['training-progress', 'training-assessment', 'attendance-history',
  'monthly-alarm-details', 'monthly-events', 'monthly-changes', 'maintenance-planned', 'maintenance-unplanned',
  'assessment-drill', 'assessment-event', 'assessment-inspection', 'leave-hour-details', 'overtime-hour-details', 'travel-hour-details']);

function distribution(rows:Row[], key:string) {
  const groups = new Map<string,number>();
  for (const row of rows) {
    const label = safeValue(row[key]);
    if (label) groups.set(label, (groups.get(label) || 0) + 1);
  }
  return [...groups].sort((a,b) => b[1] - a[1]).slice(0,3).map(([k,n]) => k.slice(0,18) + ' ' + n).join('、');
}

function summarize(id:string, q:Query, rows:Row[]):Metric {
  const count = (n:number, unit:string, text = '') => ({text:n + unit + text, value:n, unit});
  if (id.startsWith('training-')) {
    const total = (key:string) => rows.reduce((n,r) => n + Number(r[key]),0);
    const denominator = total('assignments');
    if (!denominator) return {text:'无有效应训人次', value:null, unit:''};
    if (q.status === '待考核' || q.status === '未签到') return count(total(q.status === '待考核' ? 'pending' : 'absent'),'人次');
    const signed = trainingParticipationRate(total('signedIn'),denominator);
    const passed = trainingParticipationRate(total('passed'),denominator);
    return { text:'应训 ' + denominator + ' 人次，培训完成率 ' + formatTrainingPercent(signed) + '，考核通过率 ' +
      formatTrainingPercent(passed) + (q.analysis?.explain ? '，未签到 ' + total('absent') + '，待考核 ' + total('pending') : ''),
      value: id === 'training-assessment' || /考核通过率|达标率/u.test(q.question) ? passed : signed, unit:'个百分点' };
  }
  if (id === 'site-risk') {
    if (q.status) return count(rows.length,'项');
    const {rate,completed,eligible} = summarizeSiteRectification(rows);
    const types = q.analysis?.explain ? distribution(rows.filter(row => row.status === 'rectifying'), 'specialty') : '';
    return { text:'已整改 ' + completed + '/' + eligible + '，整改率 ' + (eligible ? rate + '%' : '—') +
        (types ? '，待整改专业分布 ' + types : ''), value:eligible ? rate : null, unit:'个百分点' };
  }
  if (id === 'cross-inspection') {
    const states = rows.map(r => ({status:crossStatus(r)}));
    const {rate,completedCount,unknownCount} = summarizeCrossClosure(states);
    const open = rows.filter((_,i) => ['unresolved','pending','verification'].includes(states[i].status));
    const breakdown = q.analysis?.explain ? distribution(open, 'inspectionTag') : '';
    const note = (unknownCount ? '，待核对 ' + unknownCount : '') + (q.analysis?.explain && !q.status ?
      '，未销项 ' + open.length + '（' + crossStatusCounts(rows) + '）' : '') +
      (breakdown ? '，未销项分布 ' + breakdown : '');
    if (q.crossStatuses) return count(rows.length,'项','，' + q.crossStatuses.map(state =>
      state + ' ' + rows.filter(row => matchesAssistantStatus(id,state,row)).length).join('，'));
    if (q.status || q.legacy) return count(rows.length, '项',note);
    return {text:'已销项 ' + completedCount + '/' + rows.length + '，销项率 ' + formatTrainingPercent(rate) + note,
      value:rate, unit:'个百分点'};
  }
  if (['leave-hour-details','travel-hour-details','overtime-hour-details'].includes(id)) {
    if (id === 'overtime-hour-details' && !q.status) {
      const confirmed = rows.filter(row => row.statusLabel === '已确认加班');
      const hours = confirmed.reduce((sum,row) => sum + Number(row.hours),0);
      if (!Number.isFinite(hours)) return {text:'已确认工时不完整',value:null,unit:''};
      return {text:'已确认 ' + hours + ' 小时，待确认 ' + (rows.length - confirmed.length) + ' 条',value:hours,unit:'小时'};
    }
    const hours = rows.reduce((sum,row) => sum + Number(row.hours),0);
    if (!Number.isFinite(hours)) return {text:'工时不完整',value:null,unit:''};
    return count(Math.round(hours*100)/100,'小时');
  }
  const byStatus = q.analysis?.explain && distribution(rows, id === 'ali-drill-review' ? 'riskLevel' : 'statusLabel');
  return count(rows.length, '条', byStatus ? '，分布 ' + byStatus : '');
}

function delta(current:Metric, prior?:Metric) {
  if (current.value === null || prior?.value == null || current.unit !== prior.unit) return '';
  const diff = Math.round((current.value - prior.value) * 10) / 10;
  return diff === 0 ? '，持平' : '，' + (diff > 0 ? '+' : '') + diff + current.unit;
}

export async function analyzeAssistantData(source:Source, query:Query, read:Read):Promise<NantongAssistantChatResponse> {
  const plan = query.analysis!;
  const currentInventory = source.id === 'inventory-ledger' && plan.byBuilding &&
    !/月份|年|本月|上月|上个月|月度|月末|月初|[0-9]月|20\d\d[-/.]\d|季度|趋势|走势|去年|去年同期|环比|同比|近.+月/u.test(query.question);
  if (currentInventory && !/^[A-Z]\d{4,}$/iu.test(query.keyword || '')) {
    return {answer:'跨楼对比当前库存请提供准确物品类别号，例如“对比 A、B 楼 C4019 的库存”。'};
  }
  if (!plan.months.length || plan.months.length > 12 || !currentInventory && !ledger.has(source.id) && !periods.has(source.id)) {
    return { answer:'这个来源不能可靠地还原分月明细。可查询它的当前记录，或比较互查销项率、培训完成率等。' };
  }
  const data = new Map<string,Row[]>();
  const problems = new Map<string,string>();
  // Reuse the same authorized snapshot across months, except for the month-specific backlog.
  const one = ledger.has(source.id) && !query.legacy;
  let snapshot:ReturnType<Read> | undefined;
  async function loadMonth(month:string) {
    const q:Query = {...query, month:currentInventory ? undefined : month,
      year:currentInventory ? undefined : +month.slice(0,4), page:undefined};
    try {
      const result = await (one ? snapshot ??= read(source.id,q) : read(source.id,q));
      if (!result) { problems.set(month,'当前账号无法核对此范围'); return; }
      if ('note' in result) { problems.set(month,'缺少可核对的明细'); return; }
      const selection = assistantComparisonRows(source,q,result);
      if (!selection.rows) { problems.set(month,selection.notice || '明细未核实'); return; }
      if (plan.byBuilding && selection.rows.some(row => resolvedBuildings(row).length !== 1)) {
        problems.set(month,'存在未标明楼栋或跨楼明细，不能按楼栋拆分'); return;
      }
      data.set(month,selection.rows);
    } catch { problems.set(month,'来源暂时不可用'); }
  }
  for (let i=0; i<plan.months.length; i+=2) await Promise.all(plan.months.slice(i,i+2).map(loadMonth));
  const groups = plan.byBuilding ? plan.buildings.length ? plan.buildings :
    [...new Set([...data.values()].flatMap(rows => rows.flatMap(resolvedBuildings)))].sort() : [query.building || '授权范围'];
  const current = new Date(Date.now()+8*3600000).toISOString().slice(0,7);
  const lines = [[source.title,safeValue(query.proposer),query.inspectionType,query.crossStatuses?.join('、'),query.legacy && '该月之前的当前遗留',query.status,query.keyword && safeValue(query.keyword)]
    .filter(Boolean).join(' · '), '仅统计当前账号有权查看的明细' + (!currentInventory && plan.months.includes(current) ? '，本月尚未结束。' : '。')];
  if (currentInventory) lines.push('当前库存快照，仅列同一物品类别号的实际台账。');
  if (source.id === 'site-risk') lines.push('按发现月份统计当前整改状态，挂起和待核对不计入整改率。');
  if (plan.months.length > 1) lines.push((/同比/u.test(query.question) ? '同比' : '与上一个列出的月份相比') +
    (source.id.startsWith('training-') && !query.status ? '，比较' +
      (source.id === 'training-assessment' || /考核通过率|达标率/u.test(query.question) ? '考核通过率' : '培训完成率') : '') + '，缺数不计算变化。');
  for (const month of plan.months) if (problems.has(month)) lines.push(month + ' 暂不统计，' + problems.get(month));
  if (!groups.length && data.size) lines.push('没有可核对的楼栋明细。');
  for (const group of groups) {
    let previous:Metric | undefined;
    const entries:string[] = [];
    for (const month of plan.months) {
      const rows = data.get(month);
      if (!rows) { previous=undefined; continue; }
      const selected = plan.byBuilding ? rows.filter(row => resolvedBuildings(row).includes(group)) : rows;
      if (!selected.length) { entries.push(month+' 无可核对明细'); previous=undefined; continue; }
      if (currentInventory) {
        const [item] = selected;
        if (selected.length !== 1 || item.pendingConfirmation || !Number.isFinite(item.quantity) ||
            String(item.sku).toUpperCase() !== query.keyword?.toUpperCase()) entries.push('无法核实唯一台账');
        else entries.push(String(item.quantity) + safeValue(item.unit));
        continue;
      }
      const stat = summarize(source.id,query,selected);
      entries.push(month + ' ' + stat.text + delta(stat,previous));
      previous = stat;
    }
    if (entries.length) lines.push(group + '\n' + entries.join('\n'));
  }
  if (plan.explain) lines.push('以上按实际明细拆分，具体原因需结合原记录核实。');
  return { answer:lines.join('\n'), sources:[{id:source.id,title:source.title,pagePath:source.pagePath,
    status:problems.size ? data.size ? 'partial' : 'unavailable' : 'ok',readAt:new Date().toISOString()}] };
}
