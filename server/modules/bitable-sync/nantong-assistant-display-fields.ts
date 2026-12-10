import type { TrainingParticipantDetail } from '../../../shared/campus-training-dashboard.interface';
import { formatTrainingPercent, summarizeTrainingParticipation, trainingParticipationRate } from '../../../shared/training-participation-progress';

// User-facing fields from the existing page responses. Attachment objects, workflow
// envelopes, employee identifiers and configuration fields are not presentation fields.
export const assistantBusinessFieldLabels: Record<string, string> = {
  trainingCompletionRate: '培训完成率', assessmentPassRate: '考核通过率', assignments: '应训人次',
  signedIn: '已签到', passed: '已通过', failed: '未通过', absent: '未签到', course: '课程',
  totalCourses: '课程数', passedCourses: '通过课程数', pendingCourses: '待考核课程数', instructor: '讲师',
  annualCompletedCourses: '年内已完成课程', monthlyPlannedCourses: '本月计划课程', monthlyParticipants: '本月参训人数',
  actualDutyStaff: '实际值班', shiftLabel: '班次', staff: '人员', dutyDate: '值班日期', leaveStaff: '请假人员',
  substituteStaffNames: '替班人员', travelStaff: '差旅人员', team: '班组', position: '岗位',
  hours: '工时', overtimeHours: '加班工时', leaveHours: '请假工时', travelHours: '差旅工时',
  compensatoryAvailableHours: '可用调休工时', peopleCount: '人数', pendingOvertimeCount: '待确认加班',
  availableQuantity: '可用库存', minimumQuantity: '最小库存量', location: '位置', brand: '品牌', model: '型号',
  sourceCode: '原编号', warranty: '质保状态', warrantyUntil: '保修到期', installedAt: '安装日期', inWarranty: '在保',
  borrowed: '借出数', place: '存放地点', inspectionDue: '送检到期', maintenanceDue: '维护到期', conclusion: '结论',
  expectedReturnAt: '预计归还', actualReturnAt: '实际归还', requiresReturn: '需归还', overdue: '逾期',
  device: '设备', profession: '专业', section: '分类', parameter: '参数', range: '范围', value: '数值',
  description: '描述', alarmCategory: '告警分类', monitorObject: '监控对象', confirmationStatus: '确认状态',
  handlingStatus: '处理状态', recoveryStatus: '恢复状态', acceptedAt: '受理时间', tagAnomalyTotal: '标签异常',
  sevenDayTotal: '七日告警数', expectedTotal: '预期告警', unexpectedTotal: '非预期告警', pendingTotal: '待处理',
  safeOperationDays: '全维运行天数', onDutyPeople: '在岗人数', averagePue: '平均 PUE',
  itLoadRate: 'IT 负载率', electricityKwh: '用电量', waterTons: '耗水量',
  contractType: '合同类型', contractName: '合同名称', contractCode: '合同编号', supplier: '供应商', owner: '负责人',
  amount: '金额', plannedAmount: '计划金额', actualAmount: '实际金额', estimatedAmount: '申请金额', dueDate: '到期日期',
  frameworkName: '框架合同', frameworkCode: '框架协议号', daysRemaining: '剩余天数',
  expectedArrival: '计划到货', orderedAt: '下单时间', receivedAt: '签收时间', actualQuantity: '实际数量',
  primaryCategory: '一级分类', secondaryCategory: '二级分类', projectName: '项目名称', topic: '主题',
  completedAt: '完成时间', startAt: '开始时间', endAt: '结束时间', issue: '问题', rectification: '整改',
  label: '项目', summaryText: '摘要', priority: '优先级', recordType: '记录类型',
  repairNumber: '维修编号', faultAt: '故障时间', startedAt: '开始时间', endedAt: '结束时间',
  fault: '故障', cause: '原因', result: '结果', parts: '配件', latestFault: '最近故障',
  supervisorText: '主管', buildingsSpecialties: '楼栋及专业', systemPosition: '系统岗位',
  leaveType: '假别', disposition: '结算方式', travel: '差旅', participantCount: '参加人数', excerpt: '摘要',
  previousValue: '上期数值',
  applicantName: '申请人', workDate: '排班日期', pointLabel: '打卡点', expectedAt: '计划打卡时间', actualAt: '实际打卡时间',
  needsClosure: '待结案', distinctSkus: '物品种类', lowStockItems: '低库存项', negativeStockItems: '负库存项',
  idleItems: '闲置项', expired: '已过保', categories: '类别数', models: '型号数', collections: '集合数',
  modules: '模块数', attachments: '附件数', latestUpdatedAt: '最近更新时间',
};

const kpiUnits: Record<string, string> = {
  safeOperationDays: ' 天', onDutyPeople: ' 人', averagePue: '', itLoadRate: '%', electricityKwh: ' kWh', waterTons: ' t',
};
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

const statusNames: Record<string, readonly string[]> = {
  待审批: ['未开始（待审批）', 'approval'], 待下单: ['审批通过（待下单）', 'executing'],
  待签收: ['下单完成（待签收）', 'receiving'], 待入库: ['到货已签收（待入库）', 'inbound'],
  已入库: ['采购完成（已入库）', 'stocked'], 已归还: [], 未归还: [], 无需归还: [], 逾期未归还: [],
  未开始: [], 实施中: ['进行中'], 未整改: ['未解决'], 待整改: ['未整改', '未解决'],
  已整改: ['已解决'], 待维修: [], 未恢复: [], 待考核: ['pending'], 未签到: ['absent'],
};
export function explicitAssistantStatus(question: string): string | undefined {
  if (/是否|了吗|了没|通过率|完成率|达标率/u.test(question)) return;
  return Object.keys(statusNames).sort((a, b) => b.length - a.length).find(s => question.includes(s));
}

// undefined means the row has no reliable field for this filter.
export function matchesAssistantStatus(sourceId: string, status: string, row: Record<string, unknown>): boolean | undefined {
  if (sourceId === 'purchase-inbounds' && status === '待入库') return true;
  if (status === '逾期未归还' && typeof row.overdue === 'boolean') return row.overdue;
  if (['待考核', '未签到'].includes(status) && sourceId.startsWith('training-')) {
    if (row.trainingExempt === true) return false;
    if (Array.isArray(row.assessments)) return row.assessments.some(a => object(a) && a.plannedOnly !== true &&
      (status === '待考核' ? a.status === 'pending' : a.signedIn === false));
    const count = row[status === '待考核' ? 'pending' : 'absent'];
    if (typeof count === 'number') return count > 0;
  }
  const values = [row.status, row.statusLabel, row.stage, row.handlingStatus, row.recoveryStatus,
    row.rectificationStatus, row.currentStatus, row.workflowStatus, row.整改情况, row.状态].filter(v => typeof v === 'string' && v.length);
  if (!values.length) return;
  return values.some(value => value === status || statusNames[status]?.includes(String(value)));
}

export function prioritizeAssistantFields(pairs: [string, string][], question: string, labels: Record<string,string>): [string,string][] {
  const q = question.toLowerCase();
  const named = (key: string) => q.includes((labels[key] || key).toLowerCase());
  const identifiers = ['requestCode', 'code', 'sku', 'name', 'title', 'building'];
  const rank = (key: string) => named(key) ? 0 : identifiers.includes(key) ? 1 : 2;
  return pairs.slice().sort(([a], [b]) => rank(a) - rank(b));
}

export function formatAssistantBusinessMetric(key: string, value: unknown): string | undefined {
  if (key === 'trainingCompletionRate' || key === 'assessmentPassRate') {
    return formatTrainingPercent(typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 100 ? value : null);
  }
  if (Object.hasOwn(kpiUnits, key) && object(value)) {
    if (typeof value.value !== 'number' || !Number.isFinite(value.value)) return '—';
    const date = typeof value.date === 'string' && /^\d{4}-\d{2}-\d{2}$/u.test(value.date) ? '（' + value.date + '）' : '';
    return String(value.value) + kpiUnits[key] + date;
  }
  if (typeof value === 'boolean') return value ? '是' : '否';
}

export function projectAssistantTrainingProgress(data: unknown, sourceId: string): Record<string, unknown> | undefined {
  if (!['training-progress', 'training-assessment'].includes(sourceId) || !object(data)) return;
  const details = object(data.details) ? data.details : {};
  const participants = details.participants;
  const available = details.participationRolesUnavailable !== true && Array.isArray(participants) && participants.every(row =>
    object(row) && typeof row.building === 'string' && Array.isArray(row.assessments) && row.assessments.every(a =>
      object(a) && ['passed', 'failed', 'pending', 'absent'].includes(String(a.status)) &&
      (typeof a.signedIn === 'boolean' || a.signedIn === null)));
  const counts = available ? summarizeTrainingParticipation(participants as TrainingParticipantDetail[]) : new Map();
  const buildings = new Set<string>(counts.keys());
  if (Array.isArray(data.participation)) for (const row of data.participation) {
    if (object(row) && typeof row.building === 'string') buildings.add(row.building);
  }
  return {
    ...data,
    ...(!available && { dataIncomplete: true }),
    assistantParticipation: [...buildings].map(building => {
      const row = counts.get(building);
      return {
        building, trainingCompletionRate: trainingParticipationRate(row?.signedIn ?? 0, row?.total ?? 0),
        assessmentPassRate: trainingParticipationRate(row?.passed ?? 0, row?.total ?? 0),
        ...(available && { assignments: row?.total ?? 0, signedIn: row?.signedIn ?? 0, passed: row?.passed ?? 0,
          pending: row?.pending ?? 0, absent: row?.absent ?? 0 }),
      };
    }),
  };
}

export function projectAssistantBusinessDetails(data: unknown, sourceId: string): Record<string, unknown> | undefined {
  if (!object(data)) return;
  if (sourceId === 'daily-kpis') {
    const details = object(data.details) ? data.details.buildingMetrics : undefined;
    if (!object(details)) return;
    const rows: Record<string, unknown>[] = [];
    for (const metric of ['averagePue', 'electricityKwh', 'waterTons']) {
      const group = details[metric];
      if (!object(group) || !Array.isArray(group.rows)) continue;
      for (const row of group.rows) if (object(row)) rows.push({
        building: row.building, date: group.date, [metric]: { value: row.value, date: group.date },
      });
    }
    return { ...data, assistantKpiBuildings: rows };
  }
  if (!['leave-hour-details', 'overtime-hour-details'].includes(sourceId)) return projectAssistantTrainingProgress(data, sourceId);
  if (!Array.isArray(data.people)) return { ...data, dataIncomplete: true };
  const leave = sourceId === 'leave-hour-details';
  const rows: Record<string, unknown>[] = [];
  let incomplete = false;
  for (const person of data.people) {
    if (!object(person) || !object(person.details)) { incomplete = true; continue; }
    for (const key of leave ? ['leave'] : ['overtime', 'pendingOvertime']) {
      const list = person.details[key];
      if (key === 'pendingOvertime' && list === undefined) continue;
      if (!Array.isArray(list)) { incomplete = true; continue; }
      for (const row of list) {
        if (!object(row)) { incomplete = true; continue; }
        rows.push({ name: person.name, building: person.building, date: row.date, startAt: row.startAt,
          endAt: row.endAt, hours: row.hours, leaveType: row.leaveType, disposition: row.disposition,
          travel: row.travel, ...(key === 'pendingOvertime' && { statusLabel: '待确认加班' }) });
      }
    }
  }
  return { ...data, ...(incomplete && { dataIncomplete: true }), [leave ? 'assistantLeaveDetails' : 'assistantOvertimeDetails']: rows };
}
