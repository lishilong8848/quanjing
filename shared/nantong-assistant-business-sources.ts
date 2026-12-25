import { businessModuleDefinition, type BusinessModule } from './business-permissions';

/** Semantic inputs are mapped to the names accepted by the existing page API. */
export type NantongAssistantBusinessParam =
  | 'year' | 'monthNumber' | 'month' | 'date' | 'start' | 'end'
  | 'building' | 'keyword' | 'page' | 'pageSize';
type ReadParams = Readonly<Partial<Record<NantongAssistantBusinessParam, string>>>;
interface BusinessRead {
  path: string;
  params: ReadParams;
  defaults?: Readonly<Record<string, string>>;
  result: { rows: readonly string[]; total?: string; more?: string; summary?: string };
}
export interface NantongAssistantBusinessSource {
  id: string;
  title: string;
  pagePath: string;
  keywords: readonly string[];
  module: BusinessModule;
  read: BusinessRead | null;
  reason?: string;
}

const pagination = { page: 'page', pageSize: 'pageSize' };
const month = { month: 'month' };
const day = { date: 'date' };
const range = { start: 'start', end: 'end' };
const dutyRange = { start: 'startDate', end: 'endDate' };
const inventoryPage = { ...pagination, keyword: 'search', building: 'building' };

function get(
  path: string, rows: readonly string[], params: ReadParams = {},
  options: { total?: string; more?: string; summary?: string; defaults?: Readonly<Record<string, string>> } = {},
): BusinessRead {
  const { defaults, ...result } = options;
  return { path, params, ...(defaults && { defaults }), result: { rows, ...result } };
}

function source(
  module: BusinessModule, id: string, title: string, keywords: readonly string[],
  data: BusinessRead | string, pagePath: string = businessModuleDefinition(module).page,
): NantongAssistantBusinessSource {
  return typeof data === 'string'
    ? { id, title, module, pagePath, keywords, read: null, reason: data }
    : { id, title, module, pagePath, keywords, read: data };
}

const monthly = '/api/bitable/monthly-operations-';
const contracts = '/api/contract-management/dashboard';
const training = '/api/bitable/campus-training-dashboard';
const trainingPage = '/campus-training-dashboard';
const crossPage = '/risk-inspection-dashboard/cross';
const movements = '/api/inventory-management/movements';

/** Only page-owned GETs. Null documents pages without a queryable record collection. */
export const NANTONG_ASSISTANT_BUSINESS_SOURCES: readonly NantongAssistantBusinessSource[] = [
  source('today_focus', 'today-focus', '重点事项与日历', ['重点事项', '日历', '封网', '重大事件'],
    get('/api/today-focus-checklist', ['sealings', 'keyChanges', 'majorIncidents', 'others'], day)),
  source('today_operations', 'daily-operations', '今日航图运行概况', ['今日航图', '今日全景', '今日事件', '今日变更', '检修', '机柜'],
    get('/api/bitable/today-operations-overview', ['details.events', 'details.changes', 'details.inspections', 'details.maintenance', 'rackSummary.buildingUsages'], {}, { summary: 'operations' })),
  source('today_operations', 'daily-kpis', '今日运行指标', ['运行天数', '今日在岗', '用电量', '耗水量', '负载率', 'PUE'],
    get('/api/bitable/today-operations-kpis', ['assistantKpiBuildings'], {}, { summary: 'metrics' })),
  source('today_operations', 'daily-alarms', '今日告警分析', ['告警', '告警分析', '告警处理', '告警恢复', '告警标签', '今日告警'],
    get('/api/bitable/today-operations-alarms', ['page.items'], { ...pagination, ...day, keyword: 'q', building: 'building' }, { total: 'page.total', summary: 'summary' })),
  source('alarms', 'monthly-alarms', '月度告警总览', ['月度告警', '告警月报', '历史告警'], get('/api/risk-inspection/monthly-alarm-overview', ['records'])),
  source('campus_operations', 'transformer-operations', '主变运行', ['主变', '变压器', '主变负载', '电力负荷'],
    get('/api/bitable/campus-operations-dashboard', ['transformerRows', 'buildingMetrics'])),
  source('monthly_operations', 'monthly-alarm-details', '智舱告警明细', ['智舱告警', '告警明细'], get(monthly + 'alarms', ['records'], range)),
  source('monthly_operations', 'monthly-events', '智舱运维事件', ['运维事件', '当月事件', '事件分级'], get(monthly + 'events', ['records'], range)),
  source('monthly_operations', 'monthly-changes', '智舱变更记录', ['变更工单', '计划变更', '实施中'], get(monthly + 'changes', ['records'], range)),
  source('monthly_operations', 'monthly-progress', '智航变更进展', ['智航', '变更进展', '变更进度'], get(monthly + 'progress', ['records'], range)),
  source('monthly_operations', 'maintenance-planned', '计划性维护进展', ['计划性维护', '计划维护', '保养计划'],
    get(monthly + 'maintenance', ['records'], range, { defaults: { kind: 'planned' } })),
  source('monthly_operations', 'maintenance-unplanned', '非计划性维护进展', ['非计划性维护', '非计划检修', '临时维护'],
    get(monthly + 'maintenance', ['records'], range, { defaults: { kind: 'unplanned' } })),
  source('monthly_operations', 'assessment-risk', '智航风险排查', ['智航风险排查', '排查进度', '待审核'],
    get(monthly + 'assessment', ['records', 'openRisks'], range, { defaults: { kind: 'risk' } })),
  source('monthly_operations', 'assessment-drill', '演练计划与实施', ['演练计划', '演练进展', '演练实施'],
    get(monthly + 'assessment', ['records'], range, { defaults: { kind: 'drill' } })),
  source('monthly_operations', 'assessment-event', '事件考核', ['事件考核', '事件评估'],
    get(monthly + 'assessment', ['records'], range, { defaults: { kind: 'event' } })),
  source('monthly_operations', 'assessment-inspection', '巡检考核', ['巡检考核', '巡视考核'],
    get(monthly + 'assessment', ['records'], range, { defaults: { kind: 'inspection' } })),
  source('monthly_operations', 'monthly-resources', '资源与能耗', ['资源', '能耗', '电量', '水耗', '机柜上下电'],
    get(monthly + 'resources', ['energy.days', 'water.days', 'load.rows', 'racks.rows', 'rackMovements.rows', 'weather.days'], range)),
  source('monthly_schedule', 'work-calendar', '法定节假日与调休上班', ['法定节假日', '节假日历', '节假日', '调休上班', '调休工作日'],
    get('/api/duty-schedules/work-calendar', ['assistantOperations'])),
  source('monthly_schedule', 'weather-now', '南通天气实况', ['实时天气', '天气实况', '南通天气', '天气'],
    get('/api/bitable/weather/now', ['assistantOperations'])),
  source('monthly_schedule', 'weather-hourly', '南通逐小时天气', ['逐小时天气', '逐时预报', '小时天气', '天气预报'],
    get('/api/bitable/weather/hourly', ['assistantOperations'])),
  source('monthly_schedule', 'weather-warning', '南通天气预警', ['天气预警', '气象预警'],
    get('/api/bitable/weather/warning', ['assistantOperations'])),
  source('monthly_schedule', 'schedule-month', '月度排班与值班', ['排班', '值班', '班次', '替班', '排班中心'],
    get('/api/monthly-schedules/:year/:month', ['schedules'], { year: 'year', monthNumber: 'month' })),
  source('personnel_schedule', 'duty-personnel', '人员排班明细', ['人员排班', '排班明细', '当班人员'], get('/api/duty-schedules', ['$'], dutyRange)),
  source('non_duty_schedule', 'non-duty-schedule', '非值班人员排班', ['非值班', '非值班人员'],
    get('/api/bitable/non-duty-schedules', ['schedules'], { ...dutyRange, building: 'building' })),
  source('schedule_diagnostics', 'schedule-discrepancies', '排班人员字段差异', ['排班核查', '排班差异', '实际值班异常'],
    get('/api/duty-program-modified/scan', ['candidates'], {}, { total: 'totalCandidates', defaults: { limit: '30' } })),
  source('personnel_schedule', 'day-shift-staff', '长白班值班人员', ['长白', '白班人员'], get('/api/duty-schedules/long-white-duty-staff', ['buildings'], day)),
  source('monthly_schedule', 'holiday-duty', '假期值守排班', ['假期值守', '假日排班'], get('/api/bitable/holiday-schedules', ['schedules'], dutyRange)),
  source('monthly_schedule', 'festival-duty', '节日值班排班', ['节日值班', '节日排班'], get('/api/bitable/festival-schedules', ['schedules'], dutyRange)),
  source('monthly_schedule', 'emergency-duty', '应急值班', ['应急值班', '应急值守'], get('/api/duty-schedules/emergency-duty', ['schedules'], dutyRange)),
  source('monthly_schedule', 'leave-staff', '排班中的请假人员', ['请休假', '请假人员', '人员变动', '谁请假'], get('/api/bitable/today-leave-staff', ['buildings'], day)),
  source('monthly_schedule', 'travel-staff', '差旅排班明细', ['差旅', '出差', '差旅人员'], get('/api/duty-schedules/travel-staff', ['details'], dutyRange)),
  source('monthly_schedule', 'network-freezes', '封网信息', ['封网', '管控窗口', '全年封网'], get('/api/sealing-info/:year', ['sealings'], { year: 'year' })),
  source('change_management', 'change-drill-register', '排班中心变更与演练记录', ['变更登记', '演练登记', '年度变更'], get('/api/change-info/:year', ['changes'], { year: 'year' })),
  source('exception_followup', 'exception-followups', '异常事项跟进', ['异常事项', '异常跟进'], get('/api/duty-schedules/exception-follow-ups', ['items'], { start: 'date', end: 'endDate' })),
  source('attendance', 'attendance-today', '今日签到与考勤', ['今日签到', '未签到', '今日考勤'], get('/api/attendance/today', ['entries'])),
  source('attendance', 'attendance-history', '历史考勤明细', ['签到记录', '历史考勤', '缺勤'], get('/api/attendance/history', ['items'], { start: 'from', end: 'through' })),
  source('attendance', 'attendance-corrections', '本人参与的补卡记录', ['考勤补卡', '补卡记录', '补卡进度', '补卡审批', '补卡申请', '我的补卡', '补卡'],
    get('/api/attendance/corrections', ['records']), '/attendance-corrections'),
  source('personnel_time_insights', 'personnel-hours', '人员工时与休假分析', ['工时', '休假分析', '工时结余'],
    get('/api/personnel-time-insights', ['people', 'monthly', 'buildings'], { start: 'from', end: 'through' })),
  source('personnel_time_insights', 'leave-hour-details', '请休假工时明细', ['请假工时', '请休假工时', '请假明细', '休假工时', '请假时数'],
    get('/api/personnel-time-insights', ['assistantLeaveDetails'], { start: 'from', end: 'through' })),
  source('personnel_time_insights', 'overtime-hour-details', '加班工时明细', ['加班工时', '加班明细', '加班时数', '待确认加班', '已确认加班'],
    get('/api/personnel-time-insights', ['assistantOvertimeDetails'], { start: 'from', end: 'through' })),
  source('organization', 'organization', '组织与人员', ['组织', '人员名册', '岗位', '班组'], get('/api/bitable/organizations', ['organizations'])),
  source('emergency_contacts', 'emergency-contacts', '应急通讯录', ['应急通讯录', '应急联系人', '应急联系电话'], '联系人及联系电话可由获授权的用户在应急通讯录页面查看。'),
  source('personnel_profile', 'staff-profiles', '人员岗位资料', ['员工资料', '人员资料', '人员岗位'], get('/api/bitable/person-profile-details', ['organizations'])),
  source('training', 'training-progress', '培训签到完成情况', ['培训', '签到率', '培训完成率', '培训完成情况'],
    get(training, ['assistantParticipation'], month), trainingPage),
  source('training', 'training-assessment', '培训考核进度', ['考核通过率', '待考核', '考核达标率', '考试'],
    get(training, ['assistantParticipation'], month), trainingPage),
  source('training', 'training-participants', '参训人员明细', ['参训人次', '培训人员明细', '参训名单', '学员明细'],
    get(training, ['details.participants'], month), trainingPage),
  source('training', 'training-courses', '课程计划明细', ['课程', '培训计划', '课程安排', '课程列表'],
    get(training, ['details.activeCoursePlans'], month), trainingPage),
  source('certification', 'certifications', '持证与到期情况', ['持证', '证书', '到期证书', '持证合规'],
    get('/api/bitable/campus-certificate-dashboard', ['certificateMetrics', 'buildingCompliance', 'expiryEvents', 'people'], {}, { summary: 'summary' }), '/campus-certificate-dashboard'),
  source('risk', 'site-risk', '现场风险检查', ['现场风险', '风险检查', '待整改', '阿里风险'],
    get('/api/risk-inspection/ali', ['issues'], month, { summary: 'summary' })),
  source('risk', 'cross-inspection', '交叉互查互纠问题与整改', ['互查互纠', '交叉互查互纠', '交叉互查', '互查', '互检', '互纠', '整改', '销项率', '历史遗留问题'],
    get('/api/risk-inspection/cross', ['issues'], month, { summary: 'summary', defaults: {includeDetails:'1'} }), crossPage),
  source('risk', 'cross-guides', '交叉互查标准指引', ['标准指引', '互查标准'],
    get('/api/risk-inspection/cross/guides', ['items'], { ...pagination, keyword: 'query' }, { total: 'total' }), crossPage),
  source('quality', 'monthly-quality', '月度质量评估', ['质量评估', '质量评分', '质量问题'], get('/api/risk-inspection/ali-monthly-quality', ['issues', 'ratings'])),
  source('equipment_ledger', 'equipment-ledger-overview', '设备总览与维保统计', ['设备总览', '设备数量', '在保设备', '过保设备', '设备维保统计'],
    get('/api/equipment-ledger/dashboard', ['buildings'], {}, { summary: 'overview.metrics' })),
  source('equipment_ledger', 'equipment-ledger', '设备台账', ['设备台账', '设备清单', '设备编号', '设备型号'],
    get('/api/equipment-ledger/items', ['items'], inventoryPage, { total: 'total' })),
  source('equipment_ledger', 'equipment-collections', '设备集合台账', ['设备集合', '集合设备', '设备集合台账'],
    get('/api/equipment-ledger/items', ['items'], inventoryPage, { defaults: { kind: 'collection' }, total: 'total' })),
  source('equipment_ledger', 'equipment-history-directory', '有维修履历的设备', ['维修设备清单', '检修设备清单'],
    get('/api/equipment-ledger/history-devices', ['devices'])),
  source('equipment_ledger', 'equipment-repair-status', '设备待维修与待结案', ['待维修', '待结案', '未结案', '维修进度', '维修统计', '维修状态', '设备维修'],
    get('/api/equipment-ledger/history-devices', ['devices'], {}, { summary: 'repairCounts.all' })),
  source('equipment_ledger', 'equipment-history', '设备维修履历', ['设备维修履历', '设备故障履历', '设备维修历史'],
    get('/api/equipment-ledger/history', ['items'])),
  source('equipment_ledger', 'ledger-lifecycle', '设备台账生命周期', ['台账生命周期', '设备台账寿命', '设备台账到期', '台账设备到期'],
    get('/api/equipment-ledger/lifecycle-dashboard', ['assets'], { building:'building' })),
  source('equipment_lifecycle', 'equipment-lifecycle', '设备生命周期与检修', ['设备生命周期', '长期检修', '关键部件', '维保合同'],
    get('/api/equipment-lifecycle/dashboard', ['assets', 'longTermMaintenance', 'keyPartWarnings', 'maintenanceContracts'])),
  source('patrol', 'equipment-patrol', '设备巡检执行', ['设备巡检', '巡检执行', '巡检记录'], get('/api/equipment-patrol/executions', ['records'], month)),
  source('thresholds', 'threshold-records', '告警阈值设置', ['阈值', '告警上下限', '阈值设置'], get('/api/threshold-management/records', ['records'], {}, { defaults: { view: 'snapshot' } })),
  source('thresholds', 'threshold-adjustments', '阈值调整申请', ['阈值变更', '阈值调整', '阈值审批'], get('/api/threshold-management/adjustments', ['$'])),
  source('construction', 'construction', '施工项目与现场跟进', ['施工', '现场跟进', '施工方', '施工进展'],
    get('/api/duty-schedules/construction-management', ['items', 'followups'], {}, { summary: 'summary' })),
  source('purchase', 'purchase-orders', '采购申请与执行', ['采购', '采购单', '待下单', '签收', '收货'],
    get('/api/purchase-inventory/dashboard', ['requests'], {}, { defaults: { view: 'orders' }, total: 'summary.totalRequests', summary: 'summary' })),
  source('inventory', 'inventory-overview', '库房库存总览', ['库存总览', '库存统计', '库房总览', '库存品种数量', '低库存数量', '负库存数量', '闲置库存数量'],
    get('/api/inventory-management/dashboard', ['buildings'], {}, { defaults: { view: 'overview' }, summary: 'summary' })),
  source('inventory', 'inventory-ledger', '库房库存台账', ['库存', '库存台账', '余量', '库房', '库位'], get('/api/inventory-management/items', ['items'], inventoryPage, { total: 'total' })),
  source('inventory', 'inventory-inbound', '库存入库记录', ['入库', '入库记录'], get(movements, ['items'], inventoryPage, { defaults: { type: 'inbound' }, total: 'total' })),
  source('inventory', 'inventory-outbound', '库存出库记录', ['出库', '领用', '出库记录'], get(movements, ['items'], inventoryPage, { defaults: { type: 'outbound' }, total: 'total' })),
  source('inventory', 'inventory-borrow', '借调与归还记录', ['借调', '归还', '借出', '借入'], get(movements, ['items'], inventoryPage, { defaults: { type: 'borrow' }, total: 'total' })),
  source('inventory', 'purchase-inbounds', '采购待入库物品', ['采购待入库', '待入库'], get('/api/inventory-management/purchase-inbounds/pending', ['items'])),
  source('tools', 'tool-ledger', '运维工具与送检维护', ['运维工具', '工具台账', '送检', '工具检验'], get('/api/operations-tools/snapshot', ['tools', 'flows'])),
  source('contracts', 'contract-ledger', '合同台账', ['合同', '未签合同', '履约'], get(contracts, ['contracts', 'unsignedContracts'], {}, { summary: 'summary' })),
  source('contracts', 'contract-payments', '合同付款与风险', ['付款', '回款', '付款跟进', '合同风险'], get(contracts, ['payments', 'paymentFollowUps', 'contractRisks', 'paymentRisks'])),
  source('contracts', 'contract-suppliers', '合同供应商', ['供应商', '合作厂商'], get(contracts, ['supplierDirectory.items'])),
  source('contracts', 'framework-contracts', '框架合同', ['框架合同', '框架协议'], get(contracts, ['frameworkRelations.items']), '/contract-management/frameworks'),
  source('knowledge', 'knowledge-stats', '运维知识库统计', ['知识库统计', '知识库文档数量', '知识库文档总数', '知识库附件数量'],
    get('/api/operations-kb/stats', [], {}, { summary: '$' })),
  source('knowledge', 'knowledge-search', '运维知识库', ['知识库', '知识文档', '操作规程', '作业指导'],
    get('/api/operations-kb/search', ['results'], { ...pagination, keyword: 'q' }, { total: 'total' })),
  source('file_publication', 'published-batches', '文件发布历史', ['文件发布', '发布批次', '资料发布'],
    get('/api/file-publication/batches', ['batches'], { ...pagination, keyword: 'q', start: 'from', end: 'to' }, { total: 'total' })),
  source('meetings', 'meeting-records', '会议记录', ['会议', '议事航迹', '会议纪要'], get('/api/meeting-management/snapshot', ['records'])),
  source('meetings', 'weekly-meetings', '周例会', ['周例会', '周会'], get('/api/meeting-management/weekly/workspace', ['meetings'])),
  source('system_reports', 'system-monthly-report', '体系月报', ['体系月报', '月报归档', '月报进度'],
    get('/api/system-monthly-report/dashboard', ['history', 'schedule', 'monthlySnapshots', 'reviewOpinions'])),

  source('monthly_schedule', 'shift-leave-assignments', '请假与替班安排', ['请假替班安排', '替班安排', '请假替班', '替班人员', '谁替班', '代班安排'],
    get('/api/monthly-schedules/:year/:month', ['assistantLeaveAssignments'], { year: 'year', monthNumber: 'month' })),
  source('change_management', 'change-execution', '变更执行进度', ['变更执行', '变更延期', '变更总结', '变更记录'],
    get('/api/change-info/:year', ['assistantChanges'], { year: 'year' })),
  source('personnel_time_insights', 'travel-hour-details', '差旅工时明细', ['差旅工时', '出差工时', '差旅时数'],
    get('/api/personnel-time-insights', ['assistantTravelDetails'], { start: 'from', end: 'through' })),
  source('risk', 'ali-drill-review', '演练复盘', ['阿里演练问题归集', '演练复盘', '演练扣分', '复盘问题'],
    get('/api/risk-inspection/ali-drill-review', ['issues']), '/ali-drill-review'),
  source('equipment_ledger', 'equipment-unbound-repairs', '未关联维修单', ['未关联维修单', '未关联检修单', '未绑定维修单', '台账关联记录ID为空'],
    get('/api/equipment-ledger/unbound-repairs', ['assistantOperations'], {page: 'page', keyword: 'search'}, {total:'total'})),
  source('inventory', 'inventory-storage-locations', '库位目录', ['库位目录', '库位清单', '存放位置目录', '库位列表'],
    get('/api/inventory-management/storage-locations', ['assistantOperations'], { building: 'building', keyword: 'query' }, {defaults:{limit:'100'}, more:'hasMore'})),
  source('today_operations', 'operations-anomaly-followup', '日报考勤异常跟进', ['日报异常跟进', '考勤异常跟进', '昨日异常核查'], '该流程需使用原办理入口核验任务凭据，不能从助手读取工作流清单。'),
  source('file_publication', 'publication-presets', '文件发布预存台账', ['预存台账', '共享预存台账', '文件发布预存'],
    get('/api/file-publication/options', ['assistantOperations'])),
  source('file_publication_table', 'publication-table', '文件发布的目标多维表', ['发布目标表', '多维表记录', '发布台账目录', '发布台账记录'],
    get('/api/file-publication/records/assistant', ['items'], {keyword:'table'}, {more:'hasMore'})),
  source('monthly_reports', 'ali-report', '阿里月度报告目录', ['阿里月报', '月度报告生成', '月度报告目录', '阿里月度报告'],
    get('/api/ali-monthly-report/config', ['assistantOperations'])),
  source('base_portal', 'base-navigation', '南通基地门户', ['基地门户', '应用导航'], '基地门户展示应用入口。'),
  source('architecture', 'operation-architecture', '业务架构', ['业务架构', '运维架构'], '该页面展示静态业务架构。'),
  source('external_twin', 'twin-portal', '孪生图谱', ['孪生图谱', '数字孪生'], '孪生图谱由独立系统提供业务数据。', '/nantong-base'),
  source('exhaust_valves', 'valve-map', '排气阀定位', ['排气阀定位'], '该定位页面已从全景停用。', '/nantong-base'),
  source('stocktake', 'lighthouse-stocktake', '重点抽盘与库存核盘', ['重点抽盘', '库存核盘', '盘点清单'], '盘点清单已移交灯塔，需在灯塔按该系统权限查询。', '/inventory-management'),
  source('leave_requests', 'leave-applications', '请休假申请单', ['请假原单', '请假审批', '请假申请单', '休假原单'], '请休假申请原单需在本人办理页面或审批卡片查看；排班人员可查相应班次的请假情况。'),
  source('overtime_requests', 'overtime-applications', '加班申请单', ['加班审批', '加班申请单', '加班原单'], '加班申请原单需在办理页面或审批卡片查看；可在工时分析中查询加班工时。'),
  source('change_requests', 'new-change-application', '新建变更申请', ['新建变更'], '该权限用于发起申请。已登记的变更可在变更记录中查询。'),
  source('change_documents', 'change-files', '变更记录附件', ['变更文件', '变更附件'], '附件须由用户在具体变更记录中查看。'),
  source('organization_profile', 'organization-profile-detail', '人员档案', ['组织个人档案', '人员档案', '岗位档案'],
    get('/api/bitable/organization-person-profile/:source/:recordId', ['profile.certificates'], {}, { summary: 'profile' })),
  source('alarm_review', 'alarm-review-detail', '单条告警人工核对', ['告警人工核对', '人工复核明细'], '核对任务使用办理页面保存的任务编号，可从原告警核对窗口查看。'),
  source('schedule_assignments', 'schedule-edit', '人员排班调整', ['排班调整', '调班申请'], '该页面的查询提供编辑候选，已有班次可在月度排班中查询。'),
  source('personality', 'personality-assessment', '性格测评', ['性格测评', 'MBTI'], '测评结果需由本人在测评流程中查看。'),
  source('knowledge', 'immersive-sandbox', '实境沙盘场景目录', ['实境沙盘', '仿真场景', '虚拟培训场景', '沙盘场景'],
    get('/api/immersive-sandbox/scenes', ['scenes']), '/immersive-sandbox'),
];
