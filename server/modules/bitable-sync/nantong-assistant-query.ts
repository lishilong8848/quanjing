import type { NantongAssistantBusinessSource } from '../../../shared/nantong-assistant-business-sources';
import type { NantongAssistantBusinessQuery, NantongAssistantMessage } from '../../../shared/nantong-assistant.interface';
import { explicitAssistantStatus } from './nantong-assistant-display-fields';

type Source = NantongAssistantBusinessSource;
type Plan =
  | { kind: 'general' | 'directory' | 'unmatched' }
  | { kind: 'clarify'; text: string }
  | { kind: 'read'; sources: Source[]; query: NantongAssistantBusinessQuery; coverage?: string };

const followUp = /^(?:那|再看|再查|换成|换到|改看|只看|其中|继续|上一页|下一页|第\s*\d+\s*页)|呢[?？]?$|上一笔|刚才|上面的/u;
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
  const namedMonth = question.match(/上(?:个)?月|本月|这个月|当月|下(?:个)?月/u)?.[0];
  if (explicit.length || namedMonth) {
    const match = explicit[0];
    const n = match ? Number(match[2] || match[3]) : currentMonth;
    if (n < 1 || n > 12) return '月份应在 1 月至 12 月之间。';
    const shift = namedMonth?.startsWith('上') ? -1 : namedMonth?.startsWith('下') ? 1 : 0;
    const month = new Date(Date.UTC(Number(match?.[1] || year), n - 1 + shift, 1)).toISOString().slice(0, 7);
    return { month, year: Number(month.slice(0, 4)) };
  }
  if (/本周|这周|上周|下周/u.test(question)) {
    const day = new Date(today + 'T00:00:00Z');
    const shift = /上周/u.test(question) ? -7 : /下周/u.test(question) ? 7 : 0;
    day.setUTCDate(day.getUTCDate() - (day.getUTCDay() + 6) % 7 + shift);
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
  const quoted = text.match(/[“「"]([^”」"]{1,80})[”」"]/u)?.[1]?.trim();
  const code = text.match(recordNumber)?.[0];
  if (quoted || code) return quoted || code;
  const explicit = text.match(/(?:关键词|关键字|名称为|员工姓名|物品名称|包含|搜索)[\s:：]*([^，。？！?]{1,80})/u)?.[1];
  if (explicit) return explicit.trim();
  if (!sources.length || followUp.test(text)) return;
  // Free text immediately next to a business noun, e.g. “娃哈哈矿泉水库存还有多少”.
  const terms = [...new Set(sources.flatMap(source => [source.title, ...source.keywords]))].sort((a, b) => b.length - a.length);
  let candidate = text.replace(timePattern, ' ')
    .replace(/(?:最近|过去|近)\s*(?:\d{1,3}|[一两二三四五六七八九十])\s*个?(?:天|月)|本季度|这个季度|上个?季度/gu, ' ')
    .replace(/(?:20\d{2}\s*[-/.年]\s*\d{1,2}月?|\d{1,2}月|20\d{2}年|上个?月|本月|这个月|当月|下个?月|今天|今日|昨天|前天|上周|本周|这周|今年|去年)/gu, ' ');
  const status = explicitAssistantStatus(text);
  if (status) candidate = candidate.replace(status, ' ');
  for (const term of terms) candidate = candidate.split(term).join(' ');
  candidate = candidate.replace(buildingPattern, '').replace(/(?:请帮我|帮我|麻烦|请问|查询|查一下|查查|查看|查|看一下|想看|中的|里的|的|里|当前|现有|现在|(?:还有|有|剩余|是)?多少(?:箱|个|件|人|笔|条|项|套|台)?|有几(?:个|笔|条|项|人)|情况|明细|记录|是什么|怎么样|分别|以及|[？?。，：:\s])/gu, '').trim();
  if (/^[\p{L}\d-]{2,28}$/u.test(candidate) &&
      !/本月|月度|上月|当月|今日|今天|今年|月|日期|状态|总数|总计|统计|数量|汇总|进展|进度|完成率|通过率|全部|所有|最近|这笔|下一页|怎么|为什么|有几|哪些|谁|是否|有没有|列出|名单/u.test(candidate)) return candidate;
}

export function planAssistantBusinessQuery(
  messages: NantongAssistantMessage[], sources: readonly Source[], previousIds: readonly string[], pagePath?: string, now = new Date(),
  suggestedIds?: readonly string[], suggestedKeyword?: string,
): Plan {
  const question = messages.at(-1)!.content.trim().normalize('NFKC');
  if (/(?:能查|可以查|支持|可查|有哪些|能看).{0,8}(?:什么|哪些|业务模块|业务数据|数据源|查询范围)|(?:全部|所有|全项目|整个项目).{0,5}(?:业务数据|业务模块|数据源|查询范围)$|业务查询目录/u.test(question)) return { kind: 'directory' };
  if (/^(?:请)?(?:帮我|替我|直接|给我)?(?:删除|审批通过|驳回|提交|办理出库|修改|新增|发起借调|确认签收)/u.test(question)) {
    return { kind: 'clarify', text: '小帮手支持查询。需要办理业务时，请进入对应页面操作。' };
  }
  if (/^(?:什么是|如何理解|解释一下|介绍一下)/u.test(question) && !/本月|本楼|本项目|我们|当前|记录|数量/u.test(question)) return { kind: 'general' };
  const previous = sources.filter(s => previousIds.includes(s.id));
  let matches = matchSources(question, sources);
  if (matches.some(s => s.id === 'training-progress') && matches.some(s => s.id === 'training-assessment')) {
    matches = matches.filter(s => s.id !== 'training-assessment');
  }
  if (matches.some(s => s.module === 'training') && /(?:谁|哪些人|人员名单).*(?:待考核|未签到)|(?:待考核|未签到).*(?:谁|哪些人|名单)/u.test(question)) {
    const participants = sources.find(s => s.id === 'training-participants');
    if (participants) matches = [participants];
  }
  if (!matches.length && recordNumber.test(question)) {
    const code = question.match(recordNumber)![0].toUpperCase();
    const inferred = /^CG\d/u.test(code) ? '采购' : /^XJ-/u.test(code) ? '请假申请单' : /^[A-D]\d{4}$/u.test(code) ? '库存台账' : '';
    if (inferred) matches = matchSources(inferred, sources);
  }
  const isFollowUp = followUp.test(question) || (!matches.length && previous.length > 0 &&
    /^(?:[A-H]楼|110站|(?:上|下|本)个?月|今天|昨天|\d{1,2}月)[?？。]?$/iu.test(question));
  if (!matches.length && isFollowUp) matches = previous;
  if (!matches.length && /本页|这个页面|当前页面|这里的/u.test(question)) {
    matches = sources.filter(s => s.pagePath.split('?')[0] === pagePath?.split('?')[0]);
    if (!matches.length) return { kind: 'clarify', text: '当前页面没有可直接查询的数据源。请写明要查询的业务或单号。' };
  }
  const globalKeyword = /(?:全项目|全平台|全局|跨模块).{0,8}(?:搜|查)|(?:搜索|查找)[“「"]/u.test(question);
  const globalTerm = globalKeyword ? extractKeyword(question, []) ||
    question.match(/(?:全项目|全平台|全局|跨模块)\s*(?:搜索|查找|查询|查)\s*([^？?。，]{1,80})/u)?.[1]
      ?.replace(/\s*第\s*\d{1,4}\s*组.*$/u, '').trim() : undefined;
  let coverage: string | undefined;
  if (globalTerm) {
    const candidates = sources.filter(s => s.read && s.read.result.rows.length);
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
  if (buildings.length > 1) return { kind: 'clarify', text: '这次提到了多个楼栋。请指定一个楼栋，或查询全部楼栋后按来源页对比。' };
  const time = period(question, now);
  if (typeof time === 'string') return { kind: 'clarify', text: time };
  let previousQuery: NantongAssistantBusinessQuery | undefined;
  if (isFollowUp && matches.some(s => previous.includes(s))) {
    const history = messages.slice(0, -1);
    while (history.length && history.at(-1)?.role !== 'user') history.pop();
    if (history.length) {
      const prior = planAssistantBusinessQuery(history, sources, previousIds, pagePath, now, previousIds);
      if (prior.kind === 'read' && prior.sources.some(s => matches.includes(s))) previousQuery = prior.query;
    }
  }
  const building = buildings[0] || (!/全部楼栋|所有楼栋|不限楼栋/u.test(question) ? previousQuery?.building : undefined);
  const keyword = globalTerm || (suggestedKeyword && question.includes(suggestedKeyword) ? suggestedKeyword : undefined) ||
    extractKeyword(question, matches) || (!/全部|不限/u.test(question) ? previousQuery?.keyword : undefined);
  const status = explicitAssistantStatus(question) || (!/全部|不限/u.test(question) ? previousQuery?.status : undefined);
  const pageNumber = question.match(/第\s*(\d{1,4})\s*页/u)?.[1];
  const priorPage = previousQuery?.page || 1;
  const page = pageNumber ? Number(pageNumber) : /下一页/u.test(question) ? priorPage + 1 : /上一页/u.test(question) ? Math.max(1, priorPage - 1) : undefined;
  const { date, month, year, start, end } = previousQuery || {};
  const inheritedTime = Object.keys(time).length || /所有时间|全部时间|不限时间/u.test(question) ? {} : { date, month, year, start, end };
  return { kind: 'read', sources: matches,
    ...(coverage && { coverage }),
    query: {
    question, ...inheritedTime, ...time,
    ...(building ? { building } : {}), ...(keyword ? { keyword } : {}), ...(status ? { status } : {}), ...(page ? { page } : {}),
  } };
}
