import { createHash } from 'node:crypto';

const MODULE = 'attendance_correction';
const ACTION = {
  open: `${MODULE}_open`,
  reminder_open: `${MODULE}_reminder_open`,
  pick_date: `${MODULE}_pick_date`,
  pick_point: `${MODULE}_pick_point`,
  submit: `${MODULE}_submit`,
  approve: `${MODULE}_approve`,
  reject: `${MODULE}_reject`,
} as const;
const FIELD = {
  date: 'correction_date', point: 'correction_point', actualAt: 'correction_actual_at',
  reason: 'correction_reason', rejectionReason: 'correction_rejection_reason', todo: 'correction_dingtalk_todo',
  approver: 'correction_approver',
} as const;
const DEFAULT_APPROVAL = '@default';
const LABEL = { submit: '提交补卡申请', approve: '同意补卡', reject: '确认驳回' } as const;
const REASON_LIMIT = 500;
const MAX_OPTIONS = 50;
const MAX_STATUS_RECORDS = 8;
const SHANGHAI_TIME = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit',
  day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
type Card = Record<string, unknown>;
type Option = { value: string; label: string };
type Binding = { draftId: string; version: number };

type CallbackIdentity = { eventId: string; operatorOpenId: string; messageId: string };
export interface AttendanceCorrectionReminderHint {
  workDate: string;
  expectedAt: string;
  direction: 'OnDuty' | 'OffDuty';
  recipientFingerprint: string;
}
type CorrectionDecision = { kind: 'open' }
  | { kind: 'reminder_open'; hint: AttendanceCorrectionReminderHint }
  | (Binding & ({ kind: 'pick_date'; date: string }
    | { kind: 'pick_point'; point: string }
    | { kind: 'submit'; actualAt: string; reason: string; dingTalkTodo?: boolean; dingTalkNative?: boolean; approverAccountId?: string }
    | { kind: 'approve' }
    | { kind: 'reject'; reason: string }));
export type AttendanceCorrectionCardAction = CallbackIdentity & CorrectionDecision;

type CorrectionSummary = {
  date?: string;
  workDate?: string;
  point?: string;
  pointLabel?: string;
  expectedAt?: string;
  actualAt?: string;
  reason?: string;
  evidenceCount?: number;
  nativeEvidenceCount?: number | null;
  applicantName?: string;
  building?: string;
};
export type AttendanceCorrectionCardContext = Binding & CorrectionSummary & {
  dateOptions?: readonly Option[];
  quickDates?: readonly Option[];
  pointOptions?: readonly Option[];
  approverChoices?: { defaults: readonly { accountId: string; name: string }[]; options: readonly { accountId: string; name: string }[] };
  detail?: string;
  dingTalkTodoEnabled?: boolean;
  dingTalkNativeEnabled?: boolean;
  /** Only keys already approved for viewing by the intended recipient. */
  evidenceImageKeys?: readonly string[];
  evidenceUrl?: string;
  nativeOriginal?: boolean;
  dingTalkNative?: boolean;
  originalUrl?: string;
};
export type AttendanceCorrectionReceiptCardContext = CorrectionSummary & {
  title?: string;
  status: string;
  detail?: string;
  lockedAction?: 'submit' | 'approval';
};
export type AttendanceCorrectionStatusCardContext = Omit<AttendanceCorrectionReceiptCardContext, 'lockedAction'> & {
  records?: readonly (CorrectionSummary & { status: string })[];
  /** The caller supplies the server-validated, access-controlled original URL only. */
  originalUrl?: string;
};

export function buildAttendanceCorrectionOpenButton(): Card {
  return actionButton('办理补卡', 'primary_filled', { module: MODULE, action: ACTION.open });
}

export function attendanceCorrectionReminderFingerprint(openId: string, dingId: string): string {
  return createHash('sha256').update(JSON.stringify([openId, dingId])).digest('hex');
}

export function buildAttendanceCorrectionReminderValue(hint: AttendanceCorrectionReminderHint): Record<string, unknown> {
  return { module: MODULE, action: ACTION.reminder_open, hint };
}

export function buildAttendanceCorrectionEntryCard(): Card {
  return card('考勤补卡', [text('选择排班日期和打卡点，再填写实际打卡时间和补卡原因。'), buildAttendanceCorrectionOpenButton()]);
}

export function buildAttendanceCorrectionDraftCard(context: AttendanceCorrectionCardContext): Card {
  const items: Card[] = [];
  const date = context.workDate ?? context.date;
  const dateOptions = options(context.dateOptions, isDate);
  const pointOptions = options(context.pointOptions, isPoint);
  const punchTime = localDisplayTime(context.expectedAt);
  const selected = [date && `排班日期 ${date}`, context.point && `打卡点 ${clip(context.pointLabel || '已选择', 120)}`,
    context.point && punchTime && `计划打卡 ${punchTime}（北京时间）`].filter(Boolean);
  if (selected.length) items.push(text(selected.join('\n')));
  if (context.detail) items.push(text(clip(context.detail, REASON_LIMIT)));

  if (!date) {
    items.push(...options(context.quickDates, isDate).slice(0, 2).map(option =>
      actionButton(option.label, 'default', {
        module: MODULE, action: ACTION.pick_date, draftId: context.draftId, version: context.version, date: option.value,
      })));
    items.push(dateOptions.length ? form('correction_date_form', [
      selector(FIELD.date, '选择其他排班日期', dateOptions), formButton(context, 'pick_date', '查找卡点'),
    ]) : text('没有查到可申请补卡的日期。可以重试打开，或到平台核对排班。'));
    if (!dateOptions.length) items.push(buildAttendanceCorrectionOpenButton());
    return card('考勤补卡 · 1/3 选择日期', items);
  }
  if (!context.point) {
    items.push(pointOptions.length ? form('correction_point_form', [
      selector(FIELD.point, '请选择要补卡的打卡点', pointOptions), formButton(context, 'pick_point', '选定打卡点'),
    ]) : text('当前日期没有可补卡的打卡点。请在平台核对排班。'));
    if (dateOptions.length > 1) items.push(form('correction_change_date_form', [
      selector(FIELD.date, '改选排班日期', dateOptions), formButton(context, 'pick_date', '更改日期'),
    ]));
    return card('考勤补卡 · 2/3 选择打卡点', items);
  }

  const count = countEvidence(context.evidenceCount);
  const approvers = options(context.approverChoices?.options.map(person => ({ value: person.accountId, label: person.name })), isAccountId);
  const defaultApprovers = context.approverChoices?.defaults.map(person => person.name) ?? [];
  const defaultLabel = defaultApprovers.length ? `默认审批：${defaultApprovers.join(' 或 ')}` : '默认审批人未配置';
  items.push(text([
    count ? `已收到 ${count} 张举证照片，最多可添加 3 张。` : '需举证时，长按此卡片回复照片（最多 3 张）。',
    context.approverChoices && (defaultApprovers.length > 1 ? `${defaultLabel}（任一人审批）` : defaultLabel),
    context.dingTalkNativeEnabled ? '审批人可在钉钉、飞书或全景处理同一张单。审批通过后才同步钉钉考勤。'
      : '提交后先走审批，审批通过后才同步钉钉考勤。',
  ].filter(Boolean).join('\n')));
  items.push(form('correction_submit_form', [
    input(FIELD.actualAt, '实际打卡时间（北京时间）', punchTime ? `只填时分时按 ${punchTime.slice(0, 10)}；也可填完整日期和时间` : '填写日期和时间，例如 2026-12-09 09:00', 16,
      localDisplayTime(context.actualAt)?.replace(' ', 'T'), false),
    input(FIELD.reason, '补卡原因', '请说明实际出勤情况和补卡原因', REASON_LIMIT, context.reason),
    ...(approvers.length ? [{ ...selector(FIELD.approver, '审批人（可改选一人）', [
      { value: DEFAULT_APPROVAL, label: '使用默认审批人' }, ...approvers.slice(0, MAX_OPTIONS - 1),
    ]), initial_option: DEFAULT_APPROVAL, required: false }] : []),
    formButton(context, 'submit', LABEL.submit),
  ]));
  if (pointOptions.length > 1 || dateOptions.length > 1) items.push(text('改选日期或卡点后，请重新填写实际时间和原因。'));
  if (pointOptions.length > 1) items.push(form('correction_change_point_form', [
    selector(FIELD.point, '改选打卡点', pointOptions), formButton(context, 'pick_point', '更改打卡点'),
  ]));
  if (dateOptions.length > 1) items.push(form('correction_change_date_form', [
    selector(FIELD.date, '改选排班日期', dateOptions), formButton(context, 'pick_date', '更改日期'),
  ]));
  return card('考勤补卡 · 3/3 填写申请', items);
}

export function buildAttendanceCorrectionApprovalCard(context: AttendanceCorrectionCardContext): Card {
  const imageKeys = [...new Set((context.evidenceImageKeys ?? []).filter(key => /^img_[A-Za-z0-9_-]{1,300}$/u.test(key)))].slice(0, 5);
  const evidenceUrl = safeOriginalUrl(context.evidenceUrl);
  const dingTalkApproval = context.nativeOriginal || context.dingTalkNative;
  const original = dingTalkApproval && safeOriginalUrl(context.originalUrl);
  return card(context.nativeOriginal ? '钉钉补卡原单 · 待审批' : '考勤补卡 · 待审批', [
    ...summary(context, false),
    ...(context.reason ? [text(`补卡原因\n${clip(context.reason, REASON_LIMIT)}`)] : []),
    ...imageKeys.map((key, index) => ({ tag: 'img', img_key: key, alt: plain(`补卡凭证 ${index + 1}`) })),
    ...(evidenceUrl ? [{ tag: 'button', type: 'default', text: plain('查看补卡举证'),
      behaviors: [{ type: 'open_url', default_url: evidenceUrl }] }] : []),
    { tag: 'hr' },
    text(dingTalkApproval ? '在钉钉、飞书或全景任选一处审批即可。结果以钉钉原单为准，三端同步。'
      : '同意后进入钉钉考勤同步，核对成功后才显示补卡生效。'),
    actionButton(LABEL.approve, 'primary_filled', {
      module: MODULE, action: ACTION.approve, draftId: context.draftId, version: context.version,
    }),
    form('correction_rejection_form', [
      input(FIELD.rejectionReason, '驳回原因', '仅驳回时填写', REASON_LIMIT),
      formButton(context, 'reject', LABEL.reject),
    ]),
    ...(original ? [{ tag: 'button', type: 'default', text: plain('打开钉钉原单'),
      behaviors: [{ type: 'open_url', default_url: original }] }] : []),
  ]);
}

/** Suitable for synchronous acceptance and terminal updates. Never includes form or navigation. */
export function buildAttendanceCorrectionReceiptCard(context: AttendanceCorrectionReceiptCardContext): Card {
  const items = [...summary(context), text(clip(context.status, 100))];
  if (context.detail) items.push(text(clip(context.detail, REASON_LIMIT)));
  if (context.lockedAction === 'submit') items.push(disabledButton(LABEL.submit));
  if (context.lockedAction === 'approval') items.push(disabledButton(LABEL.approve), disabledButton(LABEL.reject));
  return card(context.title || '考勤补卡 · 处理结果', items);
}

/** Native approval/status queries are informational and cannot trigger a second workflow. */
export function buildAttendanceCorrectionStatusCard(context: AttendanceCorrectionStatusCardContext): Card {
  const items = [...summary(context), text(clip(context.status, 100))];
  if (context.detail) items.push(text(clip(context.detail, REASON_LIMIT)));
  const records = context.records ?? [];
  for (const row of records.slice(0, MAX_STATUS_RECORDS)) {
    items.push({ tag: 'hr' }, ...summary(row), text(clip(row.status, 100)));
  }
  if (records.length > MAX_STATUS_RECORDS) items.push(text(`本卡显示 ${MAX_STATUS_RECORDS} 条，其余请在平台查询。`));
  const originalUrl = safeOriginalUrl(context.originalUrl);
  if (originalUrl) items.push({ tag: 'button', type: 'default', text: plain('打开钉钉原单'),
    behaviors: [{ type: 'open_url', default_url: originalUrl }] });
  return card(context.title || '考勤补卡 · 查询结果', items);
}

/** Receives an authenticated WS event or the standard envelope; no identity comes from form values. */
export function parseAttendanceCorrectionCardAction(payload: unknown): AttendanceCorrectionCardAction | null {
  const envelope = object(payload);
  const event = object(envelope?.event) ?? envelope;
  const header = object(envelope?.header);
  if (!event || [event.event_type, envelope?.event_type, header?.event_type]
    .some(type => type !== undefined && type !== 'card.action.trigger')) return null;
  const action = object(event.action);
  if (!action) return null;
  const operatorOpenId = object(event.operator)?.open_id;
  const messageId = object(event.context)?.open_message_id;
  if (!isIdentity(operatorOpenId, /^ou_[A-Za-z0-9_-]{1,124}$/u)
    || !isIdentity(messageId, /^om_[A-Za-z0-9_-]{1,252}$/u)) return null;

  const parsed = parseDecision(action);
  if (!parsed) return null;
  const transportId = [header?.event_id, event.event_id, envelope?.event_id, event.token].find(isTransportId);
  const identity = { operatorOpenId, messageId };
  const eventId = `${MODULE}_${createHash('sha256').update(transportId || JSON.stringify({ ...identity, ...parsed })).digest('hex')}`;
  return { ...identity, ...parsed, eventId };
}

function parseDecision(action: Card): CorrectionDecision | null {
  const value = object(action.value);
  const kindByValue = value?.module === MODULE
    ? (Object.keys(ACTION) as (keyof typeof ACTION)[]).find(key => ACTION[key] === value.action)
    : undefined;
  const hasFormName = typeof action.name === 'string' && action.name.startsWith(`${MODULE}_`);
  const name = hasFormName ? String(action.name).split(':') : [];
  const formKinds = ['pick_date', 'pick_point', 'submit', 'reject'] as const;
  const formKind = name.length === 3 ? formKinds.find(key => ACTION[key] === name[0]) : undefined;
  if (hasFormName && !formKind) return null;
  if (formKind && action.value !== undefined && !(value && (!Object.keys(value).length
    || (kindByValue === formKind && value.draftId === name[1] && value.version === parseVersion(name[2]))))) return null;
  const kind = formKind ?? kindByValue;
  const fields = object(action.form_value);
  if (kind === 'open') return action.tag === 'button' && action.form_value === undefined ? { kind } : null;
  if (kind === 'reminder_open') {
    const hint = parseReminderHint(value?.hint);
    return hint && action.tag === 'button' && action.form_value === undefined ? { kind, hint } : null;
  }
  if (!kind) return null;
  const draftId = formKind ? name[1] : value?.draftId;
  const version = formKind ? parseVersion(name[2]) : value?.version;
  if (!isIdentity(draftId, /^[A-Za-z0-9_.-]{1,128}$/u) || !isVersion(version)) return null;
  const binding = { draftId, version };
  if (kind === 'approve') return action.tag === 'button' && action.form_value === undefined ? { ...binding, kind } : null;
  if (kind === 'pick_date') {
    const date = action.tag === 'button' ? (formKind ? fields?.[FIELD.date] : value?.date)
      : action.tag === 'select_static' || action.tag === 'date_picker' ? action.option ?? action.date : undefined;
    return isDate(date) ? { ...binding, kind, date } : null;
  }
  if (kind === 'pick_point') {
    const point = action.tag === 'button' ? fields?.[FIELD.point] : action.tag === 'select_static' ? action.option : undefined;
    return isPoint(point) ? { ...binding, kind, point } : null;
  }
  if (action.tag !== 'button' || !fields) return null;
  const reason = normalizeReason(fields[kind === 'reject' ? FIELD.rejectionReason : FIELD.reason]);
  if (reason === null) return null;
  if (kind === 'reject') return { ...binding, kind, reason };
  const actualAt = typeof fields[FIELD.actualAt] === 'string' ? String(fields[FIELD.actualAt]).trim().replace(' ', 'T') : undefined;
  // Old drafts can still include a channel. New submissions rely on server routing.
  const todo = fields[FIELD.todo];
  if (todo !== undefined && todo !== '' && todo !== 'yes' && todo !== 'no' && todo !== 'native') return null;
  const approver = fields[FIELD.approver];
  const approverAccountId = isAccountId(approver) ? approver : undefined;
  if (!approverAccountId && approver !== undefined && approver !== '' && approver !== DEFAULT_APPROVAL) return null;
  return typeof actualAt === 'string' && (isActualAt(actualAt) || isClock(actualAt))
    ? { ...binding, kind, actualAt, reason, ...(todo === 'yes' ? { dingTalkTodo: true } : {}),
      ...(todo === 'native' ? { dingTalkNative: true } : {}),
      ...(approverAccountId ? { approverAccountId } : {}) } : null;
}

function parseReminderHint(raw: unknown): AttendanceCorrectionReminderHint | null {
  const hint = object(raw);
  if (!hint || !isDate(hint.workDate) ||
    !isIdentity(hint.expectedAt, /^[1-9]\d{3}-\d{2}-\d{2}[ T](?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\+08:00)?$/u) ||
    (hint.direction !== 'OnDuty' && hint.direction !== 'OffDuty') ||
    !isIdentity(hint.recipientFingerprint, /^[a-f0-9]{64}$/u)) return null;
  const expectedDate = hint.expectedAt.slice(0, 10);
  const nextDate = new Date(Date.parse(hint.workDate + 'T00:00:00Z') + 86_400_000).toISOString().slice(0, 10);
  if (!isDate(expectedDate) || (expectedDate !== hint.workDate &&
    (hint.direction !== 'OffDuty' || expectedDate !== nextDate))) return null;
  return { workDate: hint.workDate, expectedAt: hint.expectedAt.slice(0, 19).replace(' ', 'T') + '+08:00',
    direction: hint.direction, recipientFingerprint: hint.recipientFingerprint };
}

function isAccountId(input: unknown): input is string { return isIdentity(input, /^[A-Za-z0-9._:-]{1,180}$/u); }

function options(source: readonly Option[] | undefined, validate: (input: unknown) => boolean): Option[] {
  const unique = new Map<string, Option>();
  for (const option of source ?? []) {
    if (validate(option.value) && option.label.trim() && !unique.has(option.value)) unique.set(option.value, option);
    if (unique.size === MAX_OPTIONS) break;
  }
  return [...unique.values()];
}

function actionButton(label: string, type: string, value: Card): Card {
  return { tag: 'button', type, width: 'fill', text: plain(label), behaviors: [{ type: 'callback', value }] };
}

function disabledButton(label: string): Card {
  return { tag: 'button', type: 'default', width: 'fill', disabled: true, text: plain(label) };
}

function formButton(binding: Binding, kind: 'pick_date' | 'pick_point' | 'submit' | 'reject', label: string): Card {
  return { tag: 'button', type: kind === 'reject' ? 'danger' : kind === 'submit' ? 'primary_filled' : 'default',
    name: `${ACTION[kind]}:${binding.draftId}:${binding.version}`, width: 'fill', form_action_type: 'submit', text: plain(label) };
}

function selector(name: string, hint: string, items: readonly Option[]): Card {
  return { tag: 'select_static', name, required: true, width: 'fill', placeholder: plain(hint),
    options: items.map(item => ({ value: item.value, text: plain(clip(item.label, 120)) })) };
}

function input(name: string, label: string, hint: string, max: number, value?: string, multiline = true): Card {
  return { tag: 'input', name, width: 'fill', required: true, max_length: max, label: plain(label), placeholder: plain(hint),
    input_type: multiline ? 'multiline_text' : 'text', ...(multiline ? { rows: 2 } : {}),
    ...(value ? { default_value: clip(value, max) } : {}) };
}

function form(name: string, elements: Card[]): Card {
  return { tag: 'form', name, direction: 'vertical', vertical_spacing: '8px', elements };
}

function card(title: string, elements: Card[]): Card {
  return { schema: '2.0', config: { update_multi: true, wide_screen_mode: true },
    header: { template: 'blue', title: plain(clip(title, 100)) },
    body: { direction: 'vertical', padding: '12px', vertical_spacing: '8px', elements } };
}

function summary(context: CorrectionSummary, includeReason = true): Card[] {
  const date = context.workDate ?? context.date;
  const applicant = [context.applicantName, context.building].filter(Boolean).join(' · ');
  const expectedAt = localDisplayTime(context.expectedAt);
  const actualAt = localDisplayTime(context.actualAt);
  const lines = [applicant && `申请人 ${clip(applicant, 120)}`, date && `排班日期 ${clip(date, 40)}`,
    context.pointLabel && `打卡点 ${clip(context.pointLabel, 120)}`,
    expectedAt && `计划打卡 ${expectedAt}（北京时间）`, actualAt && `实际打卡 ${actualAt}（北京时间）`,
    includeReason && context.reason && `补卡原因 ${clip(context.reason, REASON_LIMIT)}`,
    context.nativeEvidenceCount !== undefined
      ? context.nativeEvidenceCount === null ? '照片凭证 请打开钉钉原单查看'
        : `照片凭证 ${countEvidence(context.nativeEvidenceCount)} 张（打开钉钉原单查看）`
      : context.evidenceCount !== undefined && `照片凭证 ${countEvidence(context.evidenceCount)} 张`,
  ].filter(line => typeof line === 'string' && line.length > 0);
  return lines.length ? [text(lines.join('\n'))] : [];
}

function plain(content: string): Card { return { tag: 'plain_text', content }; }
function text(content: string): Card { return { tag: 'div', text: plain(content) }; }
function clip(value: string, limit: number): string { return Array.from(value).slice(0, limit).join(''); }
function countEvidence(value: number | undefined): number { return isVersion(value) ? value : 0; }
function object(value: unknown): Card | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) && [Object.prototype, null].includes(Object.getPrototypeOf(value))
    ? value as Card : undefined;
}
function isIdentity(value: unknown, pattern: RegExp): value is string { return typeof value === 'string' && pattern.test(value); }
function isTransportId(value: unknown): value is string { return isIdentity(value, /^[^\s\u0000-\u001f\u007f]{1,256}$/u); }
function isVersion(value: unknown): value is number { return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0; }
function parseVersion(value: string): number | null {
  return /^(?:0|[1-9]\d{0,15})$/u.test(value) && isVersion(Number(value)) ? Number(value) : null;
}
function isPoint(value: unknown): value is string {
  return isIdentity(value, /^[^\u0000-\u001f\u007f-\u009f]{1,256}$/u) && value === value.trim();
}
function isDate(value: unknown): value is string {
  if (!isIdentity(value, /^[1-9]\d{3}-\d{2}-\d{2}$/u)) return false;
  const time = Date.parse(`${value}T00:00:00Z`);
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === value;
}
function isActualAt(value: unknown): value is string {
  return typeof value === 'string' && isDate(value.slice(0, 10)) && /^T(?:[01]\d|2[0-3]):[0-5]\d$/u.test(value.slice(10));
}
const isClock = (value: string) => /^(?:[01]\d|2[0-3]):[0-5]\d$/u.test(value);

export function resolveCardActualAt(entered: string, expectedAt: string): string | undefined {
  if (!isClock(entered)) return isActualAt(entered) ? entered : undefined;
  const display = localDisplayTime(expectedAt);
  return display ? `${display.slice(0, 10)}T${entered}` : undefined;
}
function localDisplayTime(value?: string): string | undefined {
  if (!value) return undefined;
  const local = value.replace(' ', 'T');
  if ((local.length === 19 && /^:[0-5]\d$/u.test(local.slice(16)) && isActualAt(local.slice(0, 16))) || isActualAt(local)) {
    return local.slice(0, 16).replace('T', ' ');
  }
  const iso = /(?:Z|[+-]\d{2}:\d{2})$/u.test(value) ? Date.parse(value) : NaN;
  return Number.isFinite(iso) ? SHANGHAI_TIME.format(iso) : undefined;
}
function normalizeReason(value: unknown): string | null {
  if (typeof value !== 'string' || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/u.test(value)) return null;
  const normalized = value.normalize('NFC').replace(/\r\n?/gu, '\n').trim();
  return normalized && clip(normalized, REASON_LIMIT) === normalized ? normalized : null;
}
function safeOriginalUrl(value?: string): string | undefined {
  if (!value || !/^https:\/\//u.test(value) || /[\s\\\u0000-\u001f\u007f]/u.test(value)) return undefined;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password ? url.href : undefined;
  } catch { return undefined; }
}
