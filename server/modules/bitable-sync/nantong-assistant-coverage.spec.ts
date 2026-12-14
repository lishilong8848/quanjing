import { planAssistantBusinessQuery } from './nantong-assistant-query';
import { BUSINESS_PERMISSION_CATALOG } from '../../../shared/business-permissions';
import { NANTONG_ASSISTANT_BUSINESS_SOURCES as sources } from '../../../shared/nantong-assistant-business-sources';
import { PERMISSION_ROUTE_CLASSIFICATIONS as routes } from '../../../shared/permission-route-classification';

// Keys must be literal route templates. A new GET must be reviewed even if its siblings are page-only.
const pageOnly: Record<string, string> = {
  '/api/immersive-sandbox/scenes/:id/document': '仿真网页可执行脚本，只提供场景目录。',
  '/api/self-service-schedules/:year/:month': '本人申请专用排班，必须校验当前人员身份与申请权限。',
  '/api/file-publication/batches/:id': '单批详情含投递与附件资料，助手仅查发布历史。',
  '/api/bitable/alarm-human-reviews/people': '告警复核选人目录，包含人员绑定信息。',
  '/api/bitable/alarm-human-reviews/mutation/:clientMutationId': '复核写入的原请求回执。',
  '/api/bitable/alarm-human-reviews/:id': '单条人工复核详情，未提供公开编号到授权记录的解析。',
  '/api/bitable/schedule-snapshot-revision': '排班缓存版本检查，排班内容从月度排班读取。',
  '/api/bitable/campus-certificate-dashboard/expiry-notification-preview': '证书通知预览包含接收人，证书数据从持证看板读取。',
  '/api/bitable/records': '原始多维表记录，不公开任意字段，排班使用结构化来源。',
  '/api/bitable/last-sync-time': '多维表同步时间，属于页面缓存状态。',
  '/api/bitable/person-profiles': '依赖业务权限的辅助人员目录，人员档案另有授权入口。',
  '/api/bitable/duty-staff': '排班辅助人员目录，按原页面依赖权限使用。',
  '/api/bitable/employee-photo/:recordId': '员工个人照片。',
  '/api/bitable/person-chat/:recordId': '发起个人会话所需的联系信息。',
  '/api/bitable/mbti-assessment/me': '本人性格测评结果仅供本人在原页面查看。',
  '/api/bitable/mbti-assessment/people': '测评对象选择涉及人员身份。',
  '/api/bitable/mbti-assessment/onboarding': '入职测评身份核验资料。',
  '/api/bitable/mbti-assessment/submissions/:mutationId': '个人测评提交回执。',
  '/api/bitable/monthly-operations-event-report': '单个事件复盘报告内容，依赖事件 ID 和附件序号。',
  '/api/duty-schedules/daily-operations-follow-ups': '异常跟进需核验原办理凭据与当前会话。',
  '/api/contract-management/workflows': '合同自动任务运行状态，不代表合同履约数据。',
  '/api/contract-management/attachments/storage': '合同附件存储状态，属于运维配置。',
  '/api/contract-management/contracts/expiry-disposition-tasks/:taskId': '单次合同到期处置任务回执。',
  '/api/contract-management/contracts/:recordId/payment-follow-up-options': '付款跟进表单按实际办理动作授权的候选项。',
  '/api/contract-management/contracts/:recordId/edit-options': '合同编辑表单候选项，存在更新权限分支。',
  '/api/contract-management/attachments/:accessId/manifest': '合同附件预览清单，需专门访问凭据。',
  '/api/contract-management/attachments/:accessId/pages/:page': '合同附件页面内容。',
  '/api/buildings': '楼栋下拉目录，不代表当前用户有权访问的业务范围。',
  '/api/duty-schedules/change-records/:recordId/attachments/:fileToken': '变更附件，使用文件访问凭据。',
  '/api/duty-schedules/construction-management/onsite-followers': '施工现场跟进选人信息。',
  '/api/duty-schedules/construction-management/change-orders': '施工关联变更的表单候选，不代表已绑定的变更。',
  '/api/duty-schedules/construction-management/attachments/:fileToken': '施工附件，使用文件访问凭据。',
  '/api/typhoon-path-screenshot/preview': '台风路径截图预览。',
  '/api/sync-task/:taskId': '单次施工同步任务回执。',
  '/api/last-sync-time': '业务同步时间，属于页面缓存状态。',
  '/api/duty-schedules/emergency-duty/options': '应急值班安排表单候选人和办理选项。',
  '/api/attendance/corrections/points': '本人补卡可选打卡点，限补卡申请表单使用。',
  '/api/attendance/corrections/:id': '单笔补卡的办理详情，助手仅查询本人参与记录。',
  '/api/attendance/corrections/:id/evidence/:index': '个人补卡举证图片。',
  '/api/equipment-ledger/lifecycle': '设备台账附带的生命周期摘要，现从独立生命周期看板读取，权限不可替代。',
  '/api/inventory-management/items/:recordId/images/:imageIndex': '库存物品图片。',
  '/api/inventory-management/borrows/:recordId/return': '借调归还表单按业务动作授权，非借调清单。',
  '/api/inventory-management/outbounds/tasks/:taskId': '原出库办理任务的回执。',
  '/api/inventory-management/ledger-deletions/:clientMutationId': '库存台账删除请求的回执。',
  '/api/inventory-management/movements/deletions/tasks/:taskId': '库存流水删除任务的回执。',
  '/api/inventory-management/inbounds/tasks/:taskId': '原入库办理任务的回执。',
  '/api/inventory-management/purchase-inbounds/category-tasks/:taskId': '采购入库类别号生成任务的回执。',
  '/api/inventory-management/workflows': '库存自动任务状态，不代表库存流水。',
  '/api/meeting-management/records/:id': '单次会议正文和附件，仅提供授权会议列表。',
  '/api/meeting-management/weekly/records/:id': '单份周报正文和关联资料，仅提供周会工作台摘要。',
  '/api/meeting-management/weekly/jobs/:id': '周报生成任务的回执。',
  '/api/operations-kb/documents/:id': '单篇知识库正文和附件，助手仅查检索结果和统计。',
  '/api/purchase-inventory/approval/tasks/:taskId': '采购审批动作的回执。',
  '/api/purchase-inventory/catalog-search': '采购选品候选，尚未接入单独的物料目录查询。',
  '/api/purchase-inventory/applicant-search': '采购申请人身份搜索。',
  '/api/purchase-inventory/applications/tasks/:taskId': '采购申请提交回执。',
  '/api/purchase-inventory/workflows/status': '采购自动任务状态，不代表采购执行进度。',
  '/api/purchase-inventory/workflows/:recordId': '单笔采购办理上下文，进度使用采购看板。',
  '/api/purchase-inventory/workflows/receipt-tasks/:taskId': '签收办理任务的回执。',
  '/api/risk-inspection/monthly-alarm-overview/evidence/:recordId/:index': '告警举证附件。',
  '/api/risk-inspection/ali-monthly-quality/supplemental-tasks/:taskId': '月度质量补充资料提交回执。',
  '/api/risk-inspection/ali-monthly-quality/evidence/:recordId/:kind/:index': '月度质量举证附件。',
  '/api/system-monthly-report/identity-directory': '体系月报审批身份目录。',
  '/api/system-monthly-report/tasks/:taskId': '体系月报单次处理任务回执。',
  '/api/system-monthly-report/archives/:archiveId/preview': '体系月报归档文件预览。',
  '/api/system-monthly-report/packages/:taskId': '月报打包任务状态和交付信息。',
  '/api/threshold-management/adjustments/context': '阈值办理人身份及表单上下文。',
  '/api/threshold-management/sync': '阈值同步任务运行状态，业务查询使用快照。',
  '/api/threshold-management/sync/source': '阈值同步来源诊断，不向助手公开配置。',
  '/api/weather/warning': '辅助天气预警查询，尚未接入单独的天气查询。',
  '/api/weather-warning/snapshot': '气象预警快照，未提供助手可用的预警摘要。',
  '/api/weather-warning/registration/options': '天气预警登记的表单选项。',
};

describe('全景助手业务覆盖范围', () => {
  it('每个已开放的查询名称都能独立命中对应接口，不被误提取为关键词', () => {
    for (const entry of sources.filter(s => s.read)) {
      const plan = planAssistantBusinessQuery([{role:'user',content:entry.title}],sources,[]);
      expect({name:entry.title,ids:plan.kind === 'read' && plan.sources.map(s => s.id),
        keyword:plan.kind === 'read' && plan.query.keyword}).toEqual({name:entry.title,ids:[entry.id],keyword:undefined});
    }
  });
  it('每个权限模块都有来源，未开放的来源必须说明原因', () => {
    const modules = new Set(sources.map(source => source.module));
    expect(BUSINESS_PERMISSION_CATALOG.filter(entry => !modules.has(entry.id))).toEqual([]);
    expect(sources.filter(source => !source.read && !source.reason?.trim())).toEqual([]);
  });

  it('每个已分类的只读 GET 或辅助 GET 都明确接入或按精确路径列明例外', () => {
    const classified = routes.filter(route => route.method === 'GET' && (
      route.kind === 'auxiliary' || route.kind === 'business' && route.permission?.action === 'read'
    )).map(route => route.path);
    // Unbound repairs is the sole GET requiring update in addition to the assistant's read check.
    const repairs = '/api/equipment-ledger/unbound-repairs';
    expect(routes.find(route => route.method === 'GET' && route.path === repairs)).toMatchObject({
      kind: 'business', permission: { module: 'equipment_ledger', action: 'update' },
    });
    const connected = new Set(sources.flatMap(source => source.read ? [source.read.path] : []));
    expect(Object.entries(pageOnly).filter(([, reason]) => !reason.trim())).toEqual([]);
    // A duplicate, stale exception, or a newly registered endpoint fails this comparison.
    expect([...connected, ...Object.keys(pageOnly)].sort()).toEqual([...classified, repairs].sort());
  });
});
