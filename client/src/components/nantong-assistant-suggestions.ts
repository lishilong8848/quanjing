import type { AccessPrincipal } from '@shared/access-control.interface';
import { canUseOwnAttendanceCorrection } from '@shared/staff-self-service-access';
import { businessModuleDefinition, createPagePermissionChecker, isSignedInBusinessPrincipal, type BusinessModule } from '@shared/business-permissions';
import { canReadPage, CROSS_INSPECTION_PAGE } from '@shared/page-access';
import type { NantongAssistantMessage, NantongAssistantSourceResult } from '@shared/nantong-assistant.interface';

export type AssistantMessage = NantongAssistantMessage & {
  sources?: NantongAssistantSourceResult[];
  questions?: NantongAssistantMessage[];
};
type Viewer = AccessPrincipal & { pagePaths?: string[] };

// Only offer direct, read-only questions. No business data is fetched until the user asks.
const questions: Partial<Record<BusinessModule, string[]>> = {
  monthly_schedule: ['今天的值班情况', '今天谁请假？'],
  monthly_operations: ['本月计划性维护进展', '本月演练计划'],
  today_operations: ['今日告警分析', 'PUE'],
  today_focus: ['今天的重点事项'],
  campus_operations: ['主变运行情况'],
  training: ['本月培训完成率、考核通过率', '本月培训还有哪些人待考核？'],
  certification: ['持证与到期情况'],
  risk: ['本月现场风险检查'],
  quality: ['月度质量评估'],
  alarms: ['月度告警总览'],
  equipment_ledger: ['维修进度', '设备台账'],
  equipment_lifecycle: ['设备生命周期与检修'],
  patrol: ['本月设备巡检执行'],
  thresholds: ['阈值调整申请', '阈值设置'],
  construction: ['施工进展'],
  purchase: ['待签收的采购单有哪些？', '待下单的采购单有哪些？'],
  inventory: ['库存总览', '逾期未归还的借调记录'],
  tools: ['工具台账'],
  contracts: ['合同台账', '付款跟进'],
  knowledge: ['知识库统计'],
  file_publication: ['文件发布历史'],
  meetings: ['会议记录', '周例会'],
  system_reports: ['本月体系月报'],
};

export function assistantSuggestions(viewer: Viewer, pagePath: string, scope?: 'today' | 'monthly') {
  const help = '可以查什么？';
  if (!isSignedInBusinessPrincipal(viewer)) return [];
  const path = pagePath.split(/[?#]/u)[0].toLowerCase().replace(/\/+$/, '');
  const canSee = (page: string) => canReadPage(viewer.role, page, viewer.pagePaths);
  const read = createPagePermissionChecker(viewer);
  const canRead = (module: BusinessModule) => read({ module, action: 'read' });
  const result: string[] = [];
  if (scope === 'monthly' && path === '/monthly-operations' && canSee(path) && canRead('monthly_operations')) {
    result.push('智舱告警明细');
  }
  if (path === '/attendance-corrections' && canSee(path) && canUseOwnAttendanceCorrection(viewer)) {
    result.push('我的补卡记录');
  }
  if (path === '/risk-inspection-dashboard' || path === CROSS_INSPECTION_PAGE) {
    if (!viewer.effectiveAuthorization?.overrides.denyPages.includes(CROSS_INSPECTION_PAGE) && canSee(CROSS_INSPECTION_PAGE) && (viewer.role === 'site_member' || canRead('risk'))) {
      result.push('本月交叉互查销项率是多少？');
      if (path === CROSS_INSPECTION_PAGE) result.push('交叉互查标准指引');
    }
  }
  for (const module of Object.keys(questions) as BusinessModule[]) {
    const owner = businessModuleDefinition(module).page;
    if (path !== owner && !(module === 'training' && path === '/campus-training-dashboard') &&
        !(module === 'certification' && path === '/campus-certificate-dashboard')) continue;
    if (canSee(owner) && canRead(module)) result.push(...questions[module]!);
  }
  if (!result.length && (path === '/nantong-base' || !path)) {
    for (const module of ['monthly_schedule', 'training', 'inventory', 'purchase'] as const) {
      if (canSee(businessModuleDefinition(module).page) && canRead(module)) result.push(questions[module]![0]);
      if (result.length === 2) break;
    }
  }
  return [...result.slice(0, 2), help];
}

function usableSources(message: AssistantMessage) {
  return message.sources?.filter(source => source.status === 'ok' || source.status === 'partial') ?? [];
}

const pageCommand = /^(上一页|下一页|第\s*(\d{1,4})\s*页)[?？。]?$/u;
const pageLine = /^(?:来源|筛选结果)第 (\d+) 页(?: \/ 共 \d+ 页)?(，可查询下一页)?。$/mu;

// The confirmed request contains only user questions. Keep its filters even after
// the corresponding messages have scrolled out of the displayed conversation.
export function assistantRequestHistory(previous: AssistantMessage | undefined, content: string) {
  const sources = previous?.role === 'assistant' ? usableSources(previous) : [];
  const prior = sources.length ? previous?.questions ?? [] : [];
  const history = prior.filter(turn => turn.role === 'user' && !pageCommand.test(turn.content));
  const step = content.normalize('NFKC').match(pageCommand);
  if (step) {
    if (!history.length || sources.length !== 1 || previous?.sources?.length !== 1) return null;
    const line = previous.content.match(pageLine);
    if (!step[2] && !line) return null;
    const page = step[2] ? Number(step[2]) : Number(line![1]) + (step[1] === '下一页' ? 1 : -1);
    if (page < 1 || page > 9999) return null;
    content = '第 ' + page + ' 页';
  }
  history.push({ role: 'user', content });
  let length = history.reduce((sum, item) => sum + item.content.length, 0);
  while (history.length > 12 || length > 8000) {
    if (step || history.length === 1) return null;
    length -= history.shift()!.content.length;
  }
  return { messages: history, previousSourceIds: sources.map(source => source.id) };
}

export function canAskNextPage(message: AssistantMessage | undefined) {
  return message?.role === 'assistant' && message.sources?.length === 1 && usableSources(message).length === 1 &&
    !!message.content.match(pageLine)?.[2];
}
