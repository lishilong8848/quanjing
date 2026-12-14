import { THRESHOLD_ADJUSTMENT_LABELS, THRESHOLD_BATCH_LIMIT, type ThresholdAdjustment, type ThresholdApprovalRole } from '../../../shared/threshold-adjustment.interface';

export const THRESHOLD_BATCH_PAGE_SIZE = 5;
export type ThresholdBatchRole = ThresholdApprovalRole | 'engineer' | 'viewer';
export interface ThresholdBatchView {
  page?: number;
  select?: boolean;
  readonly?: boolean;
  rejectIds?: string[];
  rejectAll?: boolean;
  detailId?: string;
  detailPage?: number;
  inactiveIds?: string[];
}
export interface ThresholdBatchAction {
  groupId: string;
  role: ThresholdBatchRole;
  actorOpenId: string;
  messageId: string;
  action: 'approve' | 'reject' | 'complete' | 'not_completed' | 'page' | 'open_reject' | 'return' | 'select' | 'detail';
  /** Undefined on a decision means all applicable items bound to this exact message. */
  ids?: string[];
  reason?: string;
  page: number;
  select?: boolean;
  detailPage?: number;
}
type Action = ThresholdBatchAction['action'];
const uuid = '[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}';
const groupPattern = new RegExp('^tg-' + uuid + '$');
const itemPattern = new RegExp('^ta-' + uuid + '$');
const plain = (content: string) => ({ tag: 'plain_text', content });
const md = (content: string) => ({ tag: 'markdown', content });
const columns = (...buttons: { tag: string }[]) => ({
  tag: 'column_set', horizontal_spacing: '8px',
  columns: buttons.map(button => ({ tag: 'column', width: 'weighted', weight: button.tag === 'markdown' ? 4 : 1, elements: [button] })),
});
const short = (value: string, n = 32) => {
  const chars = Array.from(value.replace(/\s+/gu, ' ').trim());
  return chars.length > n ? chars.slice(0, n - 1).join('') + '…' : chars.join('') || '空白';
};
const safe = (value: string, n?: number) => short(value, n)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/([*_\x60[\]\\])/g, '\\$1');
const roleNames = { building: '楼长审批', professional: '专业主管审批', engineer: '工程师确认', viewer: '调整进度' };
const dateTime = new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', year: 'numeric',
  month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });

function canAct(a: ThresholdAdjustment, role: ThresholdBatchRole) {
  if (role === 'viewer') return false;
  if (role === 'engineer') return a.state === 'awaiting_completion' && !!a.execution &&
    Date.parse(a.execution.nextReminderAt) <= Date.now();
  return ['pending', 'routing'].includes(a.state) && a.stages.some(stage => stage.role === role && !stage.decision);
}

function stageText(a: ThresholdAdjustment, role: ThresholdBatchRole) {
  if (a.syncState === 'error' && a.state !== 'conflict') return '同步异常';
  if (a.state !== 'pending' && a.state !== 'routing') return THRESHOLD_ADJUSTMENT_LABELS[a.state];
  const approved = a.stages.find(stage => stage.decision?.action === 'approve');
  if (!approved) return '待审批';
  return approved.role === role ? '本人已通过' : (approved.role === 'building' ? '楼长已通过' : '专业主管已通过');
}

/** The service supplies the complete message-bound group in stable batch order, including decided rows. */
export function thresholdBatchCard(items: readonly ThresholdAdjustment[], role: ThresholdBatchRole, view: ThresholdBatchView = {}): Record<string, unknown> {
  const first = items[0];
  const groupId = first?.batch?.groupId;
  if (!groupId || !groupPattern.test(groupId) || items.length > THRESHOLD_BATCH_LIMIT ||
    items.some(a => a.batch?.groupId !== groupId)) throw new Error('阈值批次分组无效');
  const pages = Math.ceil(items.length / THRESHOLD_BATCH_PAGE_SIZE);
  const page = Math.min(Math.max(view.page || 0, 0), pages - 1);
  const start = page * THRESHOLD_BATCH_PAGE_SIZE;
  const rows = items.slice(start, start + THRESHOLD_BATCH_PAGE_SIZE);
  const engineer = role === 'engineer';
  const inactive = new Set(view.inactiveIds);
  const status = (item: ThresholdAdjustment) => inactive.has(item.id) && item.state === 'awaiting_completion'
    ? '本轮已反馈' : stageText(item, role);
  const eligible = new Set(items.filter(a => !view.readonly && !inactive.has(a.id) && canAct(a, role)).map(a => a.id));
  const pending = eligible.size;
  const rejected = items.filter(a => a.state === 'rejected').length;
  const completed = items.filter(a => a.state === 'completed').length;
  const conflict = items.filter(a => a.state === 'conflict').length;
  const waiting = items.filter(a => a.state === 'pending' || a.state === 'routing').length;
  const awaiting = items.filter(a => a.state === 'approved' || a.state === 'awaiting_completion').length;
  const applying = items.filter(a => a.state === 'applying' || a.state === 'confirmed').length;
  const errors = items.filter(a => a.syncState === 'error' && a.state !== 'conflict').length;
  const selected = view.select && pending > 0;
  const button = (action: Action, label: string, target: Record<string, unknown> = {}, type = 'default') => ({
    tag: 'button', type, text: plain(label), width: 'fill', behaviors: [{ type: 'callback',
      value: { workflowType: 'threshold_adjustment', batchId: groupId, groupId, role, action, page, ...(selected ? { select: true } : {}), ...target } }],
  });
  const back = () => button('return', '返回明细');
  const actionButtons = (id?: string) => {
    const scope = id ? { ids: [id] } : { scope: 'all' };
    const primary = engineer ? (id ? '确认本项完成' : '全部已完成') : (id ? '同意本项' : '全部同意');
    const secondary = engineer ? (id ? '本项未完成' : '全部未完成') : (id ? '驳回本项' : '全部驳回');
    return columns(
      button(engineer ? 'complete' : 'approve', primary, scope, 'primary_filled'),
      button(engineer ? 'not_completed' : 'open_reject', secondary, scope, engineer ? 'default' : 'danger'),
    );
  };
  const counts = [
    '本组共 ' + items.length + ' 项',
    ...(role === 'viewer' || view.readonly ? ['待审批 ' + waiting + ' 项'] : ['本人待' + (engineer ? '确认' : '审') + ' ' + pending + ' 项']),
    ...(awaiting && !engineer ? ['待确认 ' + awaiting + ' 项'] : []),
    ...(applying ? ['待生效 ' + applying + ' 项'] : []),
    '已生效 ' + completed + ' 项',
    ...(rejected ? ['已驳回 ' + rejected + ' 项'] : []),
    ...(conflict ? ['冲突 ' + conflict + ' 项'] : []),
    ...(errors ? ['同步异常 ' + errors + ' 项'] : []),
  ];
  const elements: object[] = [
    md('**' + safe(first.before.building) + ' · ' + safe(first.before.profession) + '**　' + counts.join(' · ') +
      '\n申请人 ' + safe(first.applicant.name) + '　调整人 ' + safe(first.engineer.name) +
      '\n预计调整 ' + dateTime.format(new Date(first.plannedAt)) + '\n原因 ' + safe(first.reason, 100)),
  ];
  const rejectId = view.rejectIds?.[0];
  const rejectItem = rows.find(a => a.id === rejectId);
  const detail = rows.find(a => a.id === view.detailId);
  if ((view.rejectAll || view.rejectIds) && !engineer && pending &&
      (view.rejectAll ? !view.rejectIds : view.rejectIds?.length === 1 && rejectItem && eligible.has(rejectItem.id))) {
    const scope = rejectItem ? '仅驳回第 ' + (items.indexOf(rejectItem) + 1) + ' 项 · ' + safe(rejectItem.before.device) + ' / ' +
      safe(rejectItem.before.parameter) + '\n' + safe(rejectItem.before.value) + ' → ' + safe(rejectItem.value) :
      '驳回本组所有页面的 ' + pending + ' 项待审调整';
    elements.push(md('**驳回范围**　' + scope), {
      tag: 'form', name: 'threshold_batch_rejection', elements: [
        { tag: 'input', name: 'threshold_rejection_reason', input_type: 'multiline_text', rows: 3,
          required: true, max_length: 500, width: 'fill', label: plain('驳回原因') },
        { tag: 'button', name: ['threshold_batch_reject', groupId, role, page, rejectId || 'all'].join(':'),
          type: 'danger', width: 'fill', form_action_type: 'submit', text: plain('确认驳回') },
      ],
    }, back());
  } else if (detail) {
    const record = detail.before;
    const rejection = detail.stages.find(stage => stage.decision?.action === 'reject')?.decision;
    const text = ['设备　' + record.device, '参数　' + record.parameter, '位置　' + (record.location || '未填写'),
      '单位　' + (record.unit || '无'), '原阈值　' + (record.value || '空白'), '新阈值　' + (detail.value || '空白'),
      '调整原因　' + detail.reason, ...detail.stages.map(stage => roleNames[stage.role] + '　' + stage.approver.name +
        (stage.decision ? stage.decision.action === 'approve' ? ' 已通过' : ' 已驳回' : ' 待审批')),
      ...(rejection ? ['驳回原因　' + rejection.reason] : []), ...(detail.error ? ['处理提示　' + detail.error] : [])].join('\n');
    const chars = Array.from(text);
    const parts = Math.ceil(chars.length / 1600);
    const part = Math.min(Math.max(view.detailPage || 0, 0), parts - 1);
    const partButton = (n: number, label: string) => button('detail', label, { ids: [detail.id], detailPage: n });
    elements.push(md('**第 ' + (items.indexOf(detail) + 1) + ' 项 · ' + status(detail) + '**' +
      (parts > 1 ? '　内容 ' + (part + 1) + '/' + parts : '')),
      { tag: 'div', text: plain(chars.slice(part * 1600, (part + 1) * 1600).join('')) });
    if (parts > 1) elements.push(columns(...(part ? [partButton(part - 1, '上一段')] : []),
      ...(part + 1 < parts ? [partButton(part + 1, '下一段')] : [])));
    if (eligible.has(detail.id)) elements.push(actionButtons(detail.id));
    elements.push(back());
  } else {
    elements.push(md('**参数明细**　' + (page + 1) + '/' + pages + ' 页'));
    rows.forEach((item, index) => {
      const n = start + index + 1;
      const before = item.before;
      elements.push(columns(md('**' + n + '. ' + safe(before.device) + ' · ' + safe(before.parameter) + '**' +
        (before.location ? '　' + safe(before.location, 25) : '') + '\n' + safe(before.value, 42) + ' → **' +
        safe(item.value, 42) + '**' + (before.unit ? ' ' + safe(before.unit, 8) : '') + '　' + status(item)),
        button('detail', '详情', { ids: [item.id] })));
      if (selected && eligible.has(item.id)) elements.push(actionButtons(item.id));
    });
    if (pages > 1) elements.push(columns(
      ...(page ? [button('page', '上一页', { page: page - 1 })] : []),
      ...(page + 1 < pages ? [button('page', '下一页', { page: page + 1 })] : [])));
    if (selected) {
      const options = rows.flatMap((a, i) => eligible.has(a.id) ? [{
        value: a.id, text: plain((start + i + 1) + '. ' + short(a.before.device, 13) + ' · ' + short(a.before.parameter, 13)),
      }] : []);
      if (options.length) elements.push({
        tag: 'form', name: 'threshold_batch_selection', elements: [
          { tag: 'multi_select_static', name: 'threshold_item_ids', required: true, width: 'fill',
            placeholder: plain('选择本页待办，可多选，翻页前请提交'), options },
          { tag: 'button', name: ['threshold_batch_pick', groupId, role, page].join(':'), type: 'primary_filled',
            width: 'fill', form_action_type: 'submit', text: plain(engineer ? '确认勾选项已完成' : '同意勾选项') },
        ],
      });
      elements.push(button('return', '返回批量操作', { select: false }));
    } else if (pending) {
      elements.push(md('以下批量操作包含**本组所有页面**中本人待' + (engineer ? '确认' : '审') + '的 **' + pending + ' 项**。'),
        actionButtons(), button('select', engineer ? '选择确认' : '选择审批'));
    }
  }
  return {
    schema: '2.0', config: { update_multi: true, wide_screen_mode: true },
    header: { template: errors || conflict ? 'orange' : completed === items.length ? 'green' : rejected === items.length ? 'red' : 'blue',
      title: plain('阈值批量调整 · ' + roleNames[role]) },
    body: { direction: 'vertical', padding: '12px', vertical_spacing: '8px', elements },
  };
}

function invalid(): never { throw new Error('阈值批次卡片回调无效'); }
function itemIds(value: unknown, max = 1): string[] {
  if (!Array.isArray(value) || !value.length || value.length > max || new Set(value).size !== value.length ||
    value.some(id => typeof id !== 'string' || !itemPattern.test(id))) invalid();
  return value;
}

/** Parse structure only. Always check group, receipt, actor, role and item membership again in the transaction. */
export function parseThresholdBatchAction(payload: unknown): ThresholdBatchAction | undefined {
  const raw = payload as { event_type?: unknown; operator?: { open_id?: unknown }; context?: { open_message_id?: unknown };
    action?: { tag?: unknown; name?: unknown; value?: Record<string, unknown>; form_value?: Record<string, unknown> } };
  const action = raw?.action;
  const value = action?.value;
  const name = typeof action?.name === 'string' ? action.name : '';
  const form = name.startsWith('threshold_batch_');
  if (!form && value?.groupId === undefined) return undefined;
  const actorOpenId = raw?.operator?.open_id, messageId = raw?.context?.open_message_id;
  if ((raw?.event_type !== undefined && raw.event_type !== 'card.action.trigger') || action?.tag !== 'button' ||
      typeof actorOpenId !== 'string' || !/^ou_[\w-]+$/.test(actorOpenId) ||
      typeof messageId !== 'string' || !/^om_[\w-]+$/.test(messageId)) invalid();
  const fields = form ? name.split(':') : [];
  const groupId = form ? fields[1] : value?.groupId;
  const role = form ? fields[2] : value?.role;
  const page = form && /^(?:0|[1-9]\d?)$/.test(fields[3]) ? Number(fields[3]) : form ? NaN : value?.page;
  if (typeof groupId !== 'string' || !groupPattern.test(groupId) ||
      (role !== 'building' && role !== 'professional' && role !== 'engineer' && role !== 'viewer') ||
      typeof page !== 'number' || !Number.isInteger(page) || page < 0 || page >= Math.ceil(THRESHOLD_BATCH_LIMIT / THRESHOLD_BATCH_PAGE_SIZE)) invalid();
  const base = { groupId, role: role as ThresholdBatchRole, actorOpenId, messageId, page };
  if (form) {
    if (role === 'viewer' || value?.groupId !== undefined || value?.requestId !== undefined || !action.form_value ||
      typeof action.form_value !== 'object' || Array.isArray(action.form_value) || Object.keys(action.form_value).length !== 1) invalid();
    if (fields[0] === 'threshold_batch_pick' && fields.length === 4) {
      const ids = itemIds(action.form_value?.threshold_item_ids, THRESHOLD_BATCH_PAGE_SIZE);
      return { ...base, action: role === 'engineer' ? 'complete' : 'approve', ids, select: true };
    }
    if (fields[0] !== 'threshold_batch_reject' || fields.length !== 5 || role === 'engineer') invalid();
    const reason = action.form_value?.threshold_rejection_reason;
    if (typeof reason !== 'string' || !reason.trim() || reason.trim().length > 500 || /[\x00-\x08\x0B\x0C\x0E-\x1F]/.test(reason))
      throw new Error('请填写1–500字驳回原因');
    return { ...base, action: 'reject', reason: reason.trim(), ...(fields[4] === 'all' ? {} : { ids: itemIds([fields[4]]) }) };
  }
  if (!value || value.workflowType !== 'threshold_adjustment' || value.requestId !== undefined ||
      (value.select !== undefined && typeof value.select !== 'boolean')) invalid();
  const kind = value.action;
  const select = value.select === true;
  if (kind === 'detail') {
    const detailPage = value.detailPage ?? 0;
    if (typeof detailPage !== 'number' || !Number.isInteger(detailPage) || detailPage < 0 || detailPage > 100 || value.scope !== undefined) invalid();
    return { ...base, action: kind, ids: itemIds(value.ids), detailPage, select };
  }
  if (kind === 'page' || kind === 'return' || (kind === 'select' && role !== 'viewer')) {
    if (value.scope !== undefined || value.ids !== undefined) invalid();
    return { ...base, action: kind, select: kind === 'select' || select };
  }
  if (role === 'viewer' || (role === 'engineer' ? kind !== 'complete' && kind !== 'not_completed' :
    kind !== 'approve' && kind !== 'open_reject')) invalid();
  if (value.scope === 'all' && value.ids === undefined) return { ...base, action: kind as Action };
  if (value.scope !== undefined) invalid();
  return { ...base, action: kind as Action, ids: itemIds(value.ids), select };
}
