import type { NantongAssistantBusinessSource } from '../../../shared/nantong-assistant-business-sources';
import type { NantongAssistantBusinessQuery, NantongAssistantMessage } from '../../../shared/nantong-assistant.interface';
import { explicitAssistantStatus } from './nantong-assistant-display-fields';

type Source = NantongAssistantBusinessSource;
type Plan =
  | { kind: 'general' | 'directory' | 'unmatched' }
  | { kind: 'clarify'; text: string }
  | { kind: 'read'; sources: Source[]; query: NantongAssistantBusinessQuery; coverage?: string };

const followUp = /^(?:那|再看|再查|换成|换到|改成|改看|只看|仅看|其中|继续|上一页|下一页|第\s*\d+\s*页)|呢[?？]?$|上一笔|刚才|上面的/u;
const weekPattern = /(本|这|上|下)(?:个)?(?:周|星期|礼拜)([一二三四五六日天])?/u;
const crossTopic = /互查|互纠|互检|销项率|历史遗留/u;
const legacyTopic = /历史遗留|往月遗留|遗留问题/u;
const trainingPeople = /(?:谁|哪些人|人员名单|名单).*(?:待考核|未签到)|(?:待考核|未签到).*(?:谁|哪些人|名单)/u;
const GLOBAL_SOURCE_LIMIT = 5;
const buildingPattern = /(?:南通)?([A-Ha-hＡ-Ｈａ-ｈ])\s*[楼栋]|110\s*(?:[kK][vV])?\s*(?:变电)?站/gu;
const recordNumber = /\b(?:CG\d{6}-\d+|[A-Z]{2,8}[-一][A-Z\d]+(?:[-一][A-Z\d]+)*|[A-Z]\d{3,})\b/iu;
const timePattern = /(?<![A-Za-z\d-])(?:(20\d{2})\s*[-/.年]\s*(\d{1,2})\s*[-/.月]\s*(\d{1,2})|(\d{1,2})\s*[月/]\s*(\d{1,2}))(?!\d)(?:日|号)?/gu;
const chinaDay = (date: Date) => new Date(date.getTime() + 8 * 3600000).toISOString().slice(0, 10);
const isoDay = (year: number, month: number, day: number) => {
  const result = new Date(Date.UTC(year, month - 1, day));
  return result.getUTCMonth() + 1 === month && result.getUTCDate() === day ? result.toISOString().slice(0, 10) : null;
};

function period(question: string, now: Date): Partial<NantongAssistantBusinessQuery> | string {
  const today = chinaDay(now);
  const [currentYear, currentMonth] = today.split('-').map(Number);
  const year = /去年/u.test(question) ? currentYear - 1 : /明年/u.test(question) ? currentYear + 1 :
    Number(question.match(/(20\d{2})\s*年/u)?.[1] || currentYear);
  const dates: string[] = [];
  for (const match of question.matchAll(timePattern)) {
    const previous = dates.at(-1);
    const month = Number(match[2] || match[4]);
    const inferredYear = previous ? Number(previous.slice(0, 4)) + (month < Number(previous.slice(5, 7)) ? 1 : 0) : year;
    const date = isoDay(match[1] ? Number(match[1]) : inferredYear, month, Number(match[3] || match[5]));
    if (!date) return '这个日期无效，请写明实际的起止日期。';
    dates.push(date);
  }
  if (dates.length === 2 && /(?:至|到|~|～|—)/u.test(question)) {
    if (dates[0] > dates[1]) return '结束日期早于开始日期，请核对起止日期。';
    return { start: dates[0], end: dates[1] };
  }
  if (dates.length > 1) return '请分别查询每个日期，或用“开始日期至结束日期”指定范围。';
  if (dates.length === 1) return { date: dates[0], month: dates[0].slice(0, 7), year: +dates[0].slice(0, 4) };
  const rolling = question.match(/(?:最近|过去|近)\s*(\d{1,3}|[一两二三四五六七八九十])\s*(?:个)?(天|月)/u);
  if (rolling) {
    const number = rolling[1] === '两' ? 2 : Number(rolling[1]) || '一二三四五六七八九十'.indexOf(rolling[1]) + 1;
    if (!number) return '请指定大于零的查询时长。';
    const start = rolling[2] === '天'
      ? chinaDay(new Date(now.getTime() - (number - 1) * 86400000))
      : new Date(Date.UTC(currentYear, currentMonth - number, 1)).toISOString().slice(0, 10);
    return { start, end: today };
  }
  const relative = question.match(/前天|昨天|昨日|今天|今日|明天|后天/u)?.[0];
  if (relative) {
    const offset = ({ 前天: -2, 昨天: -1, 昨日: -1, 今天: 0, 今日: 0, 明天: 1, 后天: 2 })[relative]!;
    const date = chinaDay(new Date(now.getTime() + offset * 86400000));
    return { date, month: date.slice(0, 7), year: +date.slice(0, 4) };
  }
  const explicit = [...question.matchAll(/(?:(?<![A-Za-z\d])(20\d{2})\s*[-/.年]\s*(\d{1,2})(?!\d)|(?<!\d)(\d{1,2})\s*月)/gu)];
  if (explicit.length > 1) return '请分别查询每个月，或写明跨月查询的起止日期。';
  const named = question.match(/上(?:个)?月|本月|这个月|当月|下(?:个)?月/gu) || [];
  if (new Set(named).size > 1) return '请分别指定一个月份查询，避免混合不同月份的结果。';
  const namedMonth = named[0];
  if (explicit.length || namedMonth) {
    const match = explicit[0];
    const n = match ? Number(match[2] || match[3]) : currentMonth;
    if (n < 1 || n > 12) return '月份应在 1 月至 12 月之间。';
    const shift = namedMonth?.startsWith('上') ? -1 : namedMonth?.startsWith('下') ? 1 : 0;
    const month = new Date(Date.UTC(Number(match?.[1] || year), n - 1 + shift, 1)).toISOString().slice(0, 7);
    return { month, year: Number(month.slice(0, 4)) };
  }
  const week = question.match(weekPattern);
  if (week) {
    const day = new Date(today + 'T00:00:00Z');
    const shift = week[1] === '上' ? -7 : week[1] === '下' ? 7 : 0;
    day.setUTCDate(day.getUTCDate() - (day.getUTCDay() + 6) % 7 + shift);
    if (week[2]) {
      day.setUTCDate(day.getUTCDate() + '一二三四五六日'.indexOf(week[2] === '天' ? '日' : week[2]));
      const date = day.toISOString().slice(0, 10);
      return { date, month: date.slice(0, 7), year: Number(date.slice(0, 4)) };
    }
    const start = day.toISOString().slice(0, 10);
    day.setUTCDate(day.getUTCDate() + 6);
    return { start, end: day.toISOString().slice(0, 10) };
  }
  if (/本季度|这个季度|上(?:个)?季度/u.test(question)) {
    const startMonth = Math.floor((currentMonth - 1) / 3) * 3 - (/上(?:个)?季度/u.test(question) ? 3 : 0);
    return { start: new Date(Date.UTC(currentYear, startMonth, 1)).toISOString().slice(0, 10),
      end: new Date(Date.UTC(currentYear, startMonth + 3, 0)).toISOString().slice(0, 10) };
  }
  return /今年|去年|明年|20\d{2}年/u.test(question) ? { year } : {};
}

const compareWords = /对比|比较|环比|同比|趋势|走势|比上个?月|哪(?:个|栋)楼|各(?:个)?楼|按楼栋|分楼栋|异常分析|原因分析|分析原因|为什么|为何|异常原因/u;
const offsetMonth = (month: string, offset: number) =>
  new Date(Date.UTC(+month.slice(0, 4), +month.slice(5) - 1 + offset, 1)).toISOString().slice(0, 7);

function comparisonTime(question: string, now: Date): string[] | string {
  const current = chinaDay(now).slice(0, 7);
  if (/环比/u.test(question) && /同比/u.test(question)) return '一次请选择环比或同比。';
  const cleaned = question.replace(/(?:相?比上个?月|比去年同期)/gu, ' ');
  if (cleaned.match(timePattern) || /今日|今天|明天|昨天|昨日|前天|周|星期|\d+天/u.test(cleaned))
    return '月度对比请指定月份。按天或按周的明细可单独查询。';
  const rolling = cleaned.match(/(?:最近|过去|近)\s*(\d+|[一两二三四五六七八九十])\s*个?月/u);
  if (rolling) {
    const n = rolling[1] === '两' ? 2 : Number(rolling[1]) || '一二三四五六七八九十'.indexOf(rolling[1]) + 1;
    if (n < 1 || n > 12) return '月度趋势一次可核对 1 到 12 个月。';
    return Array.from({length:n}, (_, i) => offsetMonth(current, i + 1 - n));
  }
  const months: string[] = [];
  for (const hit of cleaned.matchAll(/(?:(20\d\d)\s*[-/.年]\s*(\d{1,2})(?!\d)|(?<!\d)(\d{1,2})\s*月|上个?月|本月|当月|下个?月)/gu)) {
    if (!hit[2] && !hit[3]) {
      months.push(offsetMonth(current, hit[0][0] === '上' ? -1 : hit[0][0] === '下' ? 1 : 0));
      continue;
    }
    const month = Number(hit[2] || hit[3]);
    if (month < 1 || month > 12) return '月份应在 1 月至 12 月之间。';
    const prev = months.at(-1);
    const year = hit[1] || (prev ? +prev.slice(0,4) + (month === 1 && prev.endsWith('-12') ? 1 : 0) :
      +current.slice(0,4) - Number(/去年/u.test(cleaned)));
    months.push(year + '-' + String(month).padStart(2, '0'));
  }
  const unique = [...new Set(months)].sort();
  if (unique.length > 12) return '每次最多比较 12 个月。';
  if (unique.length === 2 && /(?:月|\d)\s*(?:至|到|~|～|—)\s*\d/u.test(cleaned)) {
    const range = [unique[0]];
    while (range.at(-1)! < unique[1] && range.length < 13) range.push(offsetMonth(range.at(-1)!,1));
    return range.length <= 12 ? range : '每次最多比较 12 个月。';
  }
  if (unique.length > 1) return unique;
  if (!unique.length && /今年|去年|20\d{2}年|季度/u.test(cleaned)) return '请明确统计月份或月份范围，例如“2026年1月至6月互查趋势”。';
  const target = unique[0] || current;
  if (/同比|比去年同期/u.test(question)) return [offsetMonth(target,-12),target];
  if (/环比|比上个?月/u.test(question)) return [offsetMonth(target,-1),target];
  return /趋势|走势/u.test(question) ? [offsetMonth(target,-2),offsetMonth(target,-1),target] : [target];
}

function matchSources(question: string, sources: readonly Source[]): Source[] {
  const text = question.normalize('NFKC').toLowerCase();
  const matches = sources.map(source => {
    const terms = [source.title, ...source.keywords].map(term => term.toLowerCase()).filter(term => term.length >= 2 && text.includes(term));
    return { source, terms, score: Math.max(0, ...terms.map(term => term.length)) };
  }).filter(m => m.score > 0);
  // “借调管理” and “库存” can describe the same action. Prefer the specific source within each module.
  return matches.filter(m => !matches.some(other => other !== m && other.score > m.score &&
    m.terms.every(term => other.terms.some(t => t.includes(term)))))
    .sort((a, b) => b.score - a.score).map(m => m.source);
}

function extractKeyword(text: string, sources: readonly Source[]): string | undefined {
  if (sources.length === 1 && text.trim() === sources[0].title) return;
  const quoted = text.match(/[“「"]([^”」"]{1,80})[”」"]/u)?.[1]?.trim();
  const code = text.match(recordNumber)?.[0];
  if (quoted || code) return quoted || code;
  const explicit = text.match(/(?:关键词|关键字|名称为|员工姓名|物品名称|包含|搜索)[\s:：]*([^，。？！?]{1,80})/u)?.[1]
    ?.replace(/\s*第\s*\d+\s*[组页]\s*$/u, '');
  if (explicit) return explicit.trim();
  if (!sources.length || followUp.test(text) && !/^(?:换成|改成|只看|再查|换到)/u.test(text)) return;
  // Free text immediately next to a business noun, e.g. “娃哈哈矿泉水库存还有多少”.
  const status = explicitAssistantStatus(text);
  const terms = [...new Set(sources.flatMap(source => [source.title, ...source.keywords]).concat(status || []))]
    .sort((a, b) => b.length - a.length);
  let candidate = text.replace(timePattern, ' ').replace(weekPattern, ' ')
    .replace(/^(?:换成|改成|只看|再查|换到)/u, '')
    .replace(/(?:全部|所有|不限)(?:时间|日期|楼栋|状态|关键词)|历史遗留(?:未解决)?问题|历史遗留|往月遗留|遗留问题|第\s*\d+\s*页|上一页|下一页/gu, ' ')
    .replace(/(?:最近|过去|近)\s*(?:\d{1,3}|[一两二三四五六七八九十])\s*个?(?:天|月)|本季度|这个季度|上个?季度/gu, ' ')
    .replace(/(?:20\d{2}\s*[-/.年]\s*\d{1,2}月?|\d{1,2}月|20\d{2}年|上个?月|本月|这个月|当月|下个?月|今天|今日|昨天|前天|上周|本周|这周|今年|去年)/gu, ' ');
  if (sources.some(s => s.id === 'cross-inspection')) candidate = candidate
    .replace(/(?:演练|变更|其他)类?|检查项|问题等级|整改措施|整改内容|问题提出人|提出人|复核情况|整改情况|标签|风险台账|台账|整改人|已销项/gu, ' ');
  for (const term of terms) candidate = candidate.split(term).join(' ');
  candidate = candidate.replace(buildingPattern, ' ')
    .replace(/本页|当前页面|这个页面|请帮我|帮我|帮忙|我想知道|我想|麻烦|请问|能否|查询|查一下|查下|查找|查查|看看|查看|查|看一下|看下|我的?|想看|中的|里的|的|里|当前|现有|现在/gu, '')
    .replace(/逐小时天气|南通天气|天气|谁|员工|人员名单|还有哪些人?|的人|考勤异常|考勤记录|未关联维修单|未绑定维修单|库位清单|场景列表|场景目录|明天|后天|昨日|明年|下周|设备维修|维修单|运行指标|待处理|谁在|谁请假|有哪些人请假|请假名单|请假人员|未签到|待考核|考核通过率|整改率|销项率|完成率|通过率|考核达标率/gu, '')
    .replace(/(?:还有|有|剩余|是)?(?:多少|几)(?:箱|个|件|人|笔|条|项|套|台|支|包|张|只|瓶|根)?|问题(?:清单|数)?|情况|明细|详情|清单|记录|是什么|怎么样|分别|以及|还有谁|还有|有哪几|有哪些人?|正常吗|[？?。，：:\s]/gu, '').trim();
  if (sources.some(s => s.id === 'training-participants') && /^(?:培训|参训|考核|课程)(?:人|人员)?$/u.test(candidate)) return;
  if (/^(?:所有|全部|相关|这些|那些)?(?:数据|信息|名称|查询|列表|情况|内容|全部|所有|问题|记录|项目)$/u.test(candidate)) return;
  if (/^(设备|采购|考勤|状态|所有|查看|现在|人数|当前|进展|未处理|明细|名单|人员|日期|查询|剩余|在库|数量|总共)$/u.test(candidate)) return;
  if (/^[\p{L}\d-]{2,28}$/u.test(candidate) &&
      !/本月|月度|上月|当月|今日|今天|今年|月|日期|状态|总数|总计|统计|数量|汇总|进展|进度|完成率|通过率|全部|所有|最近|这笔|下一页|怎么|为什么|有几|哪些|谁|是否|有没有|列出|名单/u.test(candidate)) return candidate;
}

export function planAssistantBusinessQuery(
  messages: NantongAssistantMessage[], sources: readonly Source[], previousIds: readonly string[], pagePath?: string, now = new Date(),
  suggestedIds?: readonly string[], suggestedKeyword?: string,
): Plan {
  const rawQuestion = messages.at(-1)!.content.trim().normalize('NFKC');
  // Quoted product names and record text must not change the source, period or status.
  const question = rawQuestion.replace(/[“「"][^”」"]{1,80}[”」"]/gu, ' ')
    .replace(/([A-H])\s*(?=[、,和与及]\s*[A-H](?:[、,和与及]|\s*[楼栋]))/giu, '$1楼')
    .replace(/(?<!近|过|第|十)(十一|十二|[一二三四五六七八九十])月/gu, (_,m:string) =>
      (m === '十二' ? 12 : m === '十一' ? 11 : '一二三四五六七八九十'.indexOf(m) + 1)+'月')
    .replace(/(?:尚未|未)完成的?整改/gu,'未整改').replace(/全楼栋/gu,'全部楼栋')
    .replace(/还?没(?:有)?解决/gu,'未解决')
    .replace(/还?没(?:有)?销项/gu, '未销项').replace(/(?:和|跟|与)上个?月(?:相?比|对比)/gu, '环比')
    .replace(/还?没(?:有)?签到/gu, '未签到').replace(/还?没(?:有)?考核/gu, '待考核')
    .replace(/还?没(?:有)?整改/gu, '未整改').replace(/已销项|已经整改/gu, '已整改')
    .replace(/待复核/gu, '待验收').replace(/历史遗留未解决问题/gu, '历史遗留问题')
    .replace(/(?:这|本)个?月/gu, '本月');
  if (/^(?:查看|查)?(?:基地门户|应用导航|业务查询目录)$/u.test(question)) return { kind:'directory' };
  if (/(?:能查|可以查|支持|可查|有哪些|能看).{0,8}(?:什么|哪些|业务模块|业务数据|数据源|查询范围)|(?:全部|所有|全项目|整个项目).{0,5}(?:业务数据|业务模块|数据源|查询范围)$|业务查询目录/u.test(question)) return { kind: 'directory' };
  if (/^(?:请)?(?:帮我|替我|直接|给我)?(?:删除|审批通过|驳回|提交|办理出库|修改|新增|发起借调|确认签收)/u.test(question)) {
    return { kind: 'clarify', text: '小帮手支持查询。需要办理业务时，请进入对应页面操作。' };
  }
  if (/^(?:什么是|如何理解|解释一下|介绍一下)/u.test(question) && !/本月|本楼|本项目|我们|当前|记录|数量/u.test(question)) return { kind: 'general' };
  const previous = sources.filter(s => previousIds.includes(s.id));
  const groupStep = question.match(/^(下一组|上一组|第\s*(\d{1,4})\s*组)[?？。]?$/u);
  if (groupStep) {
    const earlier = messages.slice(0, -1).filter(message => message.role === 'user');
    let group = 1;
    let search = '';
    for (const turn of earlier) {
      const text = turn.content.trim().normalize('NFKC');
      if (/^(?:下一组|上一组|第\s*\d+\s*组)[?？。]?$/u.test(text) && search) {
        group = text.startsWith('下一') ? group + 1 : text.startsWith('上一') ? Math.max(1, group - 1) : Number(text.match(/\d+/u)?.[0]);
      } else {
        search = /(?:全项目|全平台|全局|跨模块).{0,8}(?:搜|查)/u.test(text) ? text : '';
        group = Number(text.match(/第\s*(\d{1,4})\s*组/u)?.[1] || 1);
      }
    }
    if (!search || !previous.length) return { kind: 'clarify', text: '请先写明全项目搜索的关键词，再选择检索分组。' };
    const next = groupStep[2] ? Number(groupStep[2]) : group + (question.startsWith('下一') ? 1 : -1);
    if (next < 1) return { kind: 'clarify', text: '已在第一组，请查询下一组或更换关键词。' };
    const content = search.replace(/\s*第\s*\d+\s*组[?？。]?$/u, '') + ' 第 ' + next + ' 组';
    return planAssistantBusinessQuery([{ role: 'user', content }], sources, [], pagePath, now);
  }
  let matches = matchSources(question, sources);
  const previousIs = (id: string) => previous.length === 1 && previous[0].id === id;
  const pick = (id: string) => sources.filter(source => source.id === id);
  const states = [...new Set(question.match(/已整改|待验收|待整改|未整改|未解决|待核对|未销项/gu))];
  const breakdown = crossTopic.test(question) && states.length > 1 ||
    question.includes('未签到') && question.includes('待考核');
  const statusWord = breakdown ? undefined : explicitAssistantStatus(question);
  const subjectChange = /培训|采购|告警|排班|考勤|库存|借调|合同|巡检|维修|变更|现场风险|风险检查/u.test(question);
  const crossContext = !subjectChange && (previousIs('cross-inspection') ||
    pagePath?.split(/[?#]/u)[0] === '/risk-inspection-dashboard/cross');
  if (/互查标准|互查指引|标准指引/u.test(question)) {
    matches = pick('cross-guides');
  } else if ((crossTopic.test(question) && !/现场风险|风险检查/u.test(question)) ||
      (crossContext && /整改|待验收|未解决|待核对|遗留|销项/u.test(question))) {
    matches = pick('cross-inspection');
  } else if (/现场风险|风险检查/u.test(question) && !/互查|互纠|互检/u.test(question)) {
    matches = pick('site-risk');
  }
  if (/天气预警|气象预警/u.test(question)) matches=pick('weather-warning');
  else if (/逐小时天气|天气预报|逐时预报|小时天气|明天.{0,4}天气|天气.{0,4}明天/u.test(question)) matches=pick('weather-hourly');
  else if (/节假日|调休工作日|调休上班/u.test(question)) matches=pick('work-calendar');
  if (/考勤/u.test(question) && !/补卡|考勤组/u.test(question) && !matches.length) {
    matches = pick(/今天|今日/u.test(question) ? 'attendance-today' : 'attendance-history');
  }
  if (/谁请假|哪些人请假|请假的人|请假名单/u.test(question) && !/申请单|工时/u.test(question)) {
    matches = pick('leave-staff');
  }
  if (/采购/u.test(question) && /待入库/u.test(question) && !/入库记录/u.test(question)) {
    matches = pick('purchase-inbounds');
  }
  if (matches.some(s => s.id === 'training-progress') && matches.some(s => s.id === 'training-assessment')) {
    matches = matches.filter(s => s.id !== 'training-assessment');
  }
  const trainingContext = /培训|待考核|课程|参训/u.test(question) ||
    (previous.some(s => s.module === 'training') && !/考勤|打卡|签到记录/u.test(question));
  if (breakdown && /待考核/u.test(question)) {
    matches = pick('training-progress');
  } else if (trainingContext && trainingPeople.test(question)) {
    matches = pick('training-participants');
  } else if (trainingContext && matches.some(s => s.module === 'training')) {
    matches = matches.filter(s => s.id !== 'attendance-today');
  } else if (trainingContext && statusWord === '未签到') {
    matches = pick('training-participants');
  }
  const purchaseCode = /(?:^|[^A-Z0-9])CG\d{6}-\d{3}(?![A-Z0-9-])/iu.test(rawQuestion);
  const purchaseTrace = purchaseCode && /追踪|追溯|进度|流程|流转|去向|入库|库存|出库|下单|签收|到货|全链路/u.test(question);
  if (purchaseTrace) matches = pick('purchase-orders');
  else if (!crossTopic.test(question)) {
    if (/请休?假(?:原单|申请单|审批)|休假原单/u.test(question)) matches = pick('leave-applications');
    else if (/加班(?:审批|原单|申请单)/u.test(question)) matches = pick('overtime-applications');
    else if (/已补卡|未打卡|迟到|早退/u.test(question) && !/申请|审批/u.test(question)) matches = pick('attendance-history');
    else if (/已确认加班|待确认加班|加班(?:明细|工时|时数)/u.test(question)) matches = pick('overtime-hour-details');
    else if (/(?:请假|休假)(?:明细|工时|时数)/u.test(question)) matches = pick('leave-hour-details');
    else if (/(?:差旅|出差)(?:工时|时数)/u.test(question)) matches = pick('travel-hour-details');
    else if (/替班安排|谁替班|代班安排|请假替班|替班人员/u.test(question)) matches = pick('shift-leave-assignments');
    else if (/演练复盘|演练扣分|阿里演练问题归集/u.test(question)) matches = pick('ali-drill-review');
    else if (/文件发布预存|预存台账/u.test(question)) matches = pick('publication-presets');
    else if (/发布台账|发布目标表|多维表记录/u.test(question)) matches = pick('publication-table');
    else if (/现场风险|风险检查/u.test(question)) matches = pick('site-risk');
    else if (/台账生命周期|设备台账寿命|设备台账到期|台账设备到期/u.test(question)) matches = pick('ledger-lifecycle');
    else if (/未关联维修单|未绑定维修单/u.test(question)) matches = pick('equipment-unbound-repairs');
    else if (/库位目录|库位清单|存放位置目录/u.test(question)) matches = pick('inventory-storage-locations');
    else if (/实境沙盘|仿真场景/u.test(question)) matches = pick('immersive-sandbox');
  }
  if (!matches.length && recordNumber.test(question)) {
    const code = question.match(recordNumber)![0].toUpperCase();
    const inferred = /^CG\d/u.test(code) ? '采购' : /^XJ-/u.test(code) ? '请假申请单' : /^[A-D]\d{4}$/u.test(code) ? '库存台账' : '';
    if (inferred) matches = matchSources(inferred, sources);
  }
  const filtersOnly = !question.replace(buildingPattern, '').replace(weekPattern, '')
    .replace(/^(?:仅|只|再)?(?:看|查)?/u, '')
    .replace(/(?:上|下|本)个?月|今天|昨天|明天|\d{1,2}月|(?:所有|全部|不限)(?:时间|日期|楼栋|状态|关键词)|明细|详情|名单|历史遗留|待整改|已整改|待核对|未整改|未解决|待验收|待考核|未签到|待下单|待签收|待审批|未归还|已归还|[?？。\s]/gu, '');
  const isFollowUp = followUp.test(question) || previous.length > 0 &&
    (filtersOnly || compareWords.test(question) || trainingContext && trainingPeople.test(question) || crossContext && !!statusWord);
  if (previousIs('training-participants') && isFollowUp && /待考核|未签到/u.test(question)) matches = previous;
  if (!matches.length && (isFollowUp || compareWords.test(question))) matches = previous;
  if (!matches.length && /待验收|历史遗留|未解决的?互查/u.test(question)) matches = pick('cross-inspection');
  if (!matches.length && /本页|这个页面|当前页面|这里的/u.test(question)) {
    matches = sources.filter(s => s.pagePath.split('?')[0] === pagePath?.split('?')[0]);
    if (!matches.length) return { kind: 'clarify', text: '当前页面没有可直接查询的数据源。请写明要查询的业务或单号。' };
  }
  const globalKeyword = /(?:全项目|全平台|全局|跨模块).{0,8}(?:搜|查)/u.test(question) ||
    !matches.length && /(?:搜索|查找)[“「"]/u.test(rawQuestion);
  const globalTerm = globalKeyword ? extractKeyword(rawQuestion, []) ||
    rawQuestion.match(/(?:全项目|全平台|全局|跨模块)\s*(?:搜索|查找|查询|查)\s*([^？?。，]{1,80})/u)?.[1]
      ?.replace(/\s*第\s*\d{1,4}\s*组.*$/u, '').trim() : undefined;
  let coverage: string | undefined;
  if (globalTerm) {
    const candidates = sources.filter(s => s.read && s.read.result.rows.length && !s.id.startsWith('weather-') && !['publication-table','inventory-storage-locations'].includes(s.id));
    const prioritized = [...candidates.filter(s => s.read!.params.keyword), ...candidates.filter(s => !s.read!.params.keyword)];
    const group = Number(question.match(/第\s*(\d{1,4})\s*组/u)?.[1] || 1);
    const groups = Math.ceil(prioritized.length / GLOBAL_SOURCE_LIMIT);
    if (groups && (group < 1 || group > groups)) {
      return { kind: 'clarify', text: `检索分组范围是第 1 至 ${groups} 组。` };
    }
    matches = prioritized.slice((group - 1) * GLOBAL_SOURCE_LIMIT, group * GLOBAL_SOURCE_LIMIT);
    if (matches.length) coverage = `跨业务检索第 ${group}/${groups} 组，本组核对 ${matches.length} 个授权数据源的当前返回范围，不代表全量。查询其他组时，在原问题后加“第 ${group < groups ? group + 1 : 1} 组”。`;
  }
  if (!matches.length && suggestedIds) matches = sources.filter(s => suggestedIds.includes(s.id));
  if (!matches.length) {
    if (/业务数据|业务记录|帮我查|查询|查一下|全项目|全平台|[A-H]楼|当班|有多少|有几[条项笔个]|哪些人|待处理|有没有|到货|逾期|还没|近期/u.test(question)) return { kind: 'unmatched' };
    return { kind: 'general' };
  }
  if (!globalKeyword && matches.length > 5) {
    return { kind: 'clarify', text: '这个问题匹配到多个数据源。请指定要看的业务，例如' + matches.slice(0, 7).map(s => s.title).join('、') + '。' };
  }
  const buildings = [...new Set([...question.matchAll(buildingPattern)].map(m => m[1] ? m[1].toUpperCase() + '楼' : '110站'))];
  const analysisRequested = !globalTerm && !purchaseTrace && (buildings.length > 1 || compareWords.test(question));
  if (buildings.length > 1 && !analysisRequested) return {kind:'clarify',text:'请指定一个楼栋，或按单个业务比较各楼栋。'};
  if (analysisRequested && matches.length !== 1) return { kind:'clarify', text:'请指定一个对比业务，例如“对比 A、B 楼本月互查销项率”。' };
  let previousQuery: NantongAssistantBusinessQuery | undefined;
  const sameTopic = (left: Source[], right: Source[]) => left.some(s => right.includes(s) ||
    s.module === 'training' && right.some(item => item.module === 'training'));
  if (isFollowUp && sameTopic(matches, previous)) {
    const history = messages.slice(0, -1);
    while (history.length && history.at(-1)?.role !== 'user') history.pop();
    if (history.length) {
      const prior = planAssistantBusinessQuery(history, sources, previousIds, pagePath, now);
      if (prior.kind === 'read' && sameTopic(matches, prior.sources)) previousQuery = prior.query;
    }
  }
  // A short follow-up like “环比呢” is relative to the month the user just selected.
  const inheritMonth = previousQuery?.month && !/月|年|季度|20\d{2}[-/.]|今|昨|最近|过去/u.test(question) &&
    /^(?:(?:再|那|看|查|一下|分析|进行|按楼栋|分楼栋|对比|比较|环比|同比|趋势|走势|原因|呢|为什么|[?？。\s]))+$/u.test(question);
  const months = analysisRequested ? comparisonTime(inheritMonth ? previousQuery!.month + ' ' + question : question, now) : [];
  if (typeof months === 'string') return { kind:'clarify', text:months };
  const time = months.length ? { month:months.at(-1), year:Number(months.at(-1)!.slice(0,4)) } : period(question, now);
  if (typeof time === 'string') return { kind: 'clarify', text: time };
  if (isFollowUp && !previousQuery && /^(上一页|下一页|第\s*\d+\s*页)[?？。]?$/u.test(question)) {
    return { kind: 'clarify', text: '没有可继续翻页的查询，请重新写明业务和筛选条件。' };
  }
  const building = buildings.length > 1 ? undefined : buildings[0] || (!/全部楼栋|所有楼栋|不限楼栋|各楼|按楼栋|分楼栋|哪个楼/u.test(question) ? previousQuery?.building : undefined);
  const reset = /^(?:全部|所有|不限)[?？。]?$/u.test(question);
  if (matches.some(source => source.id === 'cross-inspection') && legacyTopic.test(question) && statusWord && ['已整改', '待验收', '待核对'].includes(statusWord)) {
    return { kind: 'clarify', text: '历史遗留只包括之前月份的待整改和未解决问题。可直接查询互查台账里的' + statusWord + '问题。' };
  }
  const proposer = matches.length === 1 && matches[0].id === 'cross-inspection' ?
    rawQuestion.match(/(?:问题)?(?:提出人|提交人)\s*(?:是|为|[:：])?\s*[“「"]?([\p{Script=Han}·]{2,12}?)(?=的|提交|提出|登记|[，。？?」”"\s]|$)/u)?.[1] ||
      (!reset && !/所有人|全部人员|不限提出人/u.test(question) ? previousQuery?.proposer : undefined) : undefined;
  const keyword = proposer || breakdown ? undefined : globalTerm || (suggestedKeyword && rawQuestion.includes(suggestedKeyword) ? suggestedKeyword : undefined) ||
    (analysisRequested && !/[“「"]|关键词|名称为/u.test(rawQuestion) ? rawQuestion.match(recordNumber)?.[0] :
      extractKeyword(/[“「"]/u.test(rawQuestion) ? rawQuestion : question, matches)) ||
    (!reset && !/(?:全部|所有|不限)关键词/u.test(question) ? previousQuery?.keyword : undefined);
  const crossStatuses = matches.length === 1 && matches[0].id === 'cross-inspection' ?
    (states.length > 1 ? states : !statusWord && !reset && !/全部状态|不限状态|销项率/u.test(question) ? previousQuery?.crossStatuses : undefined) : undefined;
  const status = crossStatuses || breakdown ? undefined : statusWord || (!reset && !/(?:全部|所有|不限)状态|销项率|完成率|通过率/u.test(question) ? previousQuery?.status : undefined);
  const legacy = matches.some(source => source.id === 'cross-inspection') &&
    (legacyTopic.test(question) || previousQuery?.legacy && !/全部问题|全部时间|所有问题|不限时间|已整改|待验收|待核对|销项率/u.test(question));
  const pageNumber = question.match(/第\s*(\d{1,4})\s*页/u)?.[1];
  const priorPage = previousQuery?.page || 1;
  const page = pageNumber ? Number(pageNumber) : /下一页/u.test(question) ? priorPage + 1 : /上一页/u.test(question) ? Math.max(1, priorPage - 1) : undefined;
  if (pageNumber && !page) return { kind: 'clarify', text: '页码从第 1 页开始。' };
  const { date, month, year, start, end } = previousQuery || {};
  const inheritedTime = Object.keys(time).length || /(?:所有|全部|不限)(?:时间|日期)/u.test(question) ? {} : { date, month, year, start, end };
  const kinds = new Set(question.match(/演练|变更|其他/gu));
  if (matches.length === 1 && matches[0].id === 'cross-inspection' && kinds.size === 2)
    return { kind:'clarify', text:'互查可查看全部类型，或单独筛选演练、变更、其他中的一种。' };
  const inspectionType = matches.length === 1 && matches[0].id === 'cross-inspection' && kinds.size < 3 ?
    (question.match(/演练|变更|其他/u)?.[0] as NantongAssistantBusinessQuery['inspectionType']) ||
      (!reset && !/所有类型|全部类型/u.test(question) ? previousQuery?.inspectionType : undefined) : undefined;
  const analysis = analysisRequested ? {
    months, buildings: building ? [building] : buildings,
    byBuilding: buildings.length > 1 || /各(?:个)?楼|按楼栋|分楼栋|哪(?:个|栋)楼/u.test(question),
    explain: breakdown || /为什么|为何|原因|异常|分析/u.test(question),
  } : undefined;
  return { kind: 'read', sources: matches,
    ...(coverage && { coverage }),
    query: {
    ...(crossStatuses && {crossStatuses}), ...(proposer && { proposer }), ...(inspectionType && { inspectionType }), ...(analysis && { analysis }),
    ...((!globalTerm && purchaseTrace || page && previousQuery?.purchaseTrace) && { purchaseTrace:true }),
    question: rawQuestion, ...inheritedTime, ...time, ...(legacy && { legacy: true }),
    ...(building ? { building } : {}), ...(keyword ? { keyword } : {}), ...(status ? { status } : {}), ...(page ? { page } : {}),
  } };
}
