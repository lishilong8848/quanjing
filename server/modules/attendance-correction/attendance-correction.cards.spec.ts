import {
  buildAttendanceCorrectionApprovalCard, buildAttendanceCorrectionDraftCard,
  buildAttendanceCorrectionEntryCard, buildAttendanceCorrectionReceiptCard,
  buildAttendanceCorrectionStatusCard, parseAttendanceCorrectionCardAction, resolveCardActualAt,
  attendanceCorrectionReminderFingerprint, buildAttendanceCorrectionReminderValue,
} from './attendance-correction.cards';

type Element = { tag: string; name?: string; elements?: Element[]; disabled?: boolean;
  behaviors?: { value?: unknown; type: string }[]; form_action_type?: string; text?: { content: string }; options?: unknown[] };
type Card = { schema: string; header: { title: { content: string } }; body: { elements: Element[] } };
function elements(card: Record<string, unknown>): Element[] {
  const value = card as Card;
  expect(value.schema).toBe('2.0');
  const flatten = (items: Element[]): Element[] => items.flatMap(item => [item, ...flatten(item.elements ?? [])]);
  return flatten(value.body.elements);
}

function callback<T>(eventAction: T, eventId?: string) {
  return { event_type: 'card.action.trigger', event_id: eventId, operator: { open_id: 'ou_staff_a1' },
    context: { open_message_id: 'om_abc01' }, action: eventAction };
}

function formAction(card: Record<string, unknown>, actionName: string, fields: Record<string, unknown>) {
  const button = elements(card).find(item => item.name?.startsWith(`attendance_correction_${actionName}:`));
  expect(button?.form_action_type).toBe('submit');
  expect(button?.behaviors).toBeUndefined();
  return { tag: 'button', name: button?.name, form_value: fields };
}

const binding = { draftId: 'correction-draft-test-1', version: 3 };
const date = '2026-12-03';
const point = '2026-12-03:night:off_duty';
const actualAt = '2026-12-04T09:00';
const dateOptions = [{ value: date, label: date }, { value: '2026-12-04', label: '2026-12-04' }];
const pointOptions = [{ value: point, label: '夜班下班 · 次日 09:00' }];

describe('attendance correction Card 2.0', () => {
  it('round-trips the private reminder hint without raw recipient IDs and rejects invalid callback values', () => {
    const recipientFingerprint = attendanceCorrectionReminderFingerprint('ou_staff_a1', 'ding_fixture');
    const hint = { workDate: '2026-12-31', expectedAt: '2027-01-01T09:00:00+08:00', direction: 'OffDuty' as const,
      recipientFingerprint };
    const value = buildAttendanceCorrectionReminderValue(hint);
    expect(JSON.stringify(value)).not.toMatch(/ou_staff_a1|ding_fixture/u);
    expect(parseAttendanceCorrectionCardAction(callback({ tag: 'button', value })))
      .toMatchObject({ kind: 'reminder_open', hint, operatorOpenId: 'ou_staff_a1' });
    for (const invalid of [
      { direction: 'OnDuty' },
      { expectedAt: '2027-01-02T09:00:00+08:00' }, { expectedAt: '2027-01-01T09:00:00Z' },
      { workDate: '2026-02-29' }, { recipientFingerprint: 'ou_staff_a1' },
    ]) {
      expect(parseAttendanceCorrectionCardAction(callback({ tag: 'button', value: { ...value, hint: { ...hint, ...invalid } } }))).toBeNull();
    }
    expect(parseAttendanceCorrectionCardAction(callback({ tag: 'button', value, form_value: {} }))).toBeNull();
  });

  it('round-trips entry, date and overnight shift point using flattened and v2 event envelopes', () => {
    const entry = elements(buildAttendanceCorrectionEntryCard()).find(item => item.tag === 'button');
    const event = callback({ tag: 'button', value: entry?.behaviors?.[0]?.value }, 'evt_open');
    expect(parseAttendanceCorrectionCardAction(event)).toMatchObject({
      kind: 'open', operatorOpenId: 'ou_staff_a1', messageId: 'om_abc01',
    });
    const dateAction = formAction(buildAttendanceCorrectionDraftCard({ ...binding, dateOptions }), 'pick_date',
      { correction_date: date, operatorOpenId: 'ou_forged', draftId: 'forged' });
    const wrapped = { schema: '2.0', header: { event_type: 'card.action.trigger', event_id: 'evt_date' }, event: callback(dateAction) };
    const parsed = parseAttendanceCorrectionCardAction(wrapped);
    expect(parsed).toMatchObject({ ...binding, kind: 'pick_date', date, operatorOpenId: 'ou_staff_a1' });
    expect(parsed?.eventId).toBe(parseAttendanceCorrectionCardAction(callback(dateAction, 'evt_date'))?.eventId);

    const nextCard = buildAttendanceCorrectionDraftCard({ ...binding, workDate: date, dateOptions, pointOptions });
    const pointAction = formAction(nextCard, 'pick_point', { correction_point: point });
    expect(parseAttendanceCorrectionCardAction(callback(pointAction))).toMatchObject({ ...binding, kind: 'pick_point', point });
    expect(elements(nextCard).find(item => item.name === 'correction_point')?.options).toHaveLength(1);
  });

  it('requires actual local minutes and reason, supports cross-midnight, and reports server-provided photo state', () => {
    const card = buildAttendanceCorrectionDraftCard({ ...binding, date, point, pointLabel: '夜班下班', actualAt: '2026-12-04T01:00:00Z', evidenceCount: 2 });
    expect(JSON.stringify(card)).toContain('已收到 2 张举证照片');
    expect(JSON.stringify(card)).toContain('填写日期和时间');
    expect(elements(card).find(item => item.name === 'correction_actual_at')).toMatchObject({ default_value: actualAt });
    expect(elements(card).length).toBeLessThan(12);
    const action = formAction(card, 'submit', { correction_actual_at: actualAt, correction_reason: '　正常交接\r\n忘记打卡  ' });
    const parsed = parseAttendanceCorrectionCardAction(callback(action, 'evt_submit'));
    expect(parsed).toMatchObject({ ...binding, kind: 'submit', actualAt, reason: '正常交接\n忘记打卡' });
    expect(parseAttendanceCorrectionCardAction(callback(action, 'evt_submit'))).toEqual(parsed);
    expect(parseAttendanceCorrectionCardAction(callback(action, 'evt_new'))?.eventId).not.toBe(parsed?.eventId);
    for (const invalid of ['', '2026-02-29T09:00', '2026-12-04T24:00', '2026-12-04T09:60', '2026-12-04T09:00Z']) {
      expect(parseAttendanceCorrectionCardAction(callback({ ...action,
        form_value: { correction_actual_at: invalid, correction_reason: '忘记打卡' },
      }))).toBeNull();
    }
    expect(parseAttendanceCorrectionCardAction(callback({ ...action, form_value: { correction_actual_at: actualAt } }))).toBeNull();
  });

  it('keeps the work date and next-day planned punch together and distinguishes approval from DingTalk sync', () => {
    const expectedAt = '2026-12-04T01:00:00.000Z';
    const card = buildAttendanceCorrectionDraftCard({ ...binding, workDate: date, point, expectedAt, pointLabel: '夜班下班',
      dingTalkTodoEnabled: true });
    expect((card as Card).header.title.content).toContain('3/3 填写申请');
    expect(elements(card)[0].text?.content).toBe('排班日期 2026-12-03\n打卡点 夜班下班\n计划打卡 2026-12-04 09:00（北京时间）');
    expect(JSON.stringify(card)).toContain('提交后先走审批，审批通过后才同步钉钉考勤');
    expect(JSON.stringify(card)).not.toContain('correction_dingtalk_todo');
    const approval = buildAttendanceCorrectionApprovalCard({ ...binding, workDate: date, pointLabel: '夜班下班',
      expectedAt, actualAt, reason: '交接后漏打卡', evidenceCount: 1, evidenceUrl: 'https://example.com/evidence' });
    expect(elements(approval).some(item => item.text?.content === '补卡原因\n交接后漏打卡')).toBe(true);
    expect(JSON.stringify(approval)).toContain('同意后进入钉钉考勤同步，核对成功后才显示补卡生效');
    expect(elements(approval).find(item => item.text?.content === '查看补卡举证')?.behaviors)
      .toEqual([{ type: 'open_url', default_url: 'https://example.com/evidence' }]);
  });

  it('offers one-click recent dates and resolves short times against the selected overnight punch day', () => {
    const first = buildAttendanceCorrectionDraftCard({ ...binding, dateOptions, quickDates: [{ value: date, label: '昨天' }] });
    const button = elements(first).find(item => item.text?.content === '昨天');
    expect(parseAttendanceCorrectionCardAction(callback({ tag: 'button', value: button?.behaviors?.[0]?.value })))
      .toMatchObject({ ...binding, kind: 'pick_date', date });
    const form = buildAttendanceCorrectionDraftCard({ ...binding, date, point, expectedAt: '2026-12-04T01:00:00Z' });
    expect(JSON.stringify(form)).toContain('只填时分时按 2026-12-04');
    expect(JSON.stringify(form)).not.toContain('T01:00:00Z');
    const submit = formAction(form, 'submit', { correction_actual_at: '09:06', correction_reason: '忘记打卡' });
    expect(parseAttendanceCorrectionCardAction(callback(submit))).toMatchObject({ kind: 'submit', actualAt: '09:06' });
    expect(resolveCardActualAt('09:06', '2026-12-04T01:00:00Z')).toBe('2026-12-04T09:06');
    expect(resolveCardActualAt('09:06', '2026-12-04 09:00:00')).toBe('2026-12-04T09:06');
    expect(resolveCardActualAt('09:06', '')).toBeUndefined();
  });

  it('uses server routing without a channel selector and still parses previously sent drafts', () => {
    const card = buildAttendanceCorrectionDraftCard({ ...binding, date, point, dingTalkTodoEnabled: true, dingTalkNativeEnabled: true });
    expect(JSON.stringify(card)).toContain('钉钉、飞书或全景处理同一张单');
    expect(JSON.stringify(card)).not.toMatch(/correction_dingtalk_todo|审批渠道|钉钉待办/u);
    const submit = (legacyFields = {}) => parseAttendanceCorrectionCardAction(callback(formAction(card, 'submit', {
      correction_actual_at: '09:06', correction_reason: '交接', ...legacyFields,
    })));
    const action = submit();
    expect(action).toMatchObject({ kind: 'submit', actualAt: '09:06', reason: '交接' });
    expect(action).not.toHaveProperty('dingTalkNative');
    expect(action).not.toHaveProperty('dingTalkTodo');
    expect(submit({ correction_dingtalk_todo: 'native' })).toMatchObject({ kind: 'submit', dingTalkNative: true });
    expect(submit({ correction_dingtalk_todo: 'yes' })).toMatchObject({ kind: 'submit', dingTalkTodo: true });
    expect(submit({ correction_dingtalk_todo: 'no' })).toEqual(action);
    expect(submit({ correction_dingtalk_todo: 'forged' })).toBeNull();
  });

  it('shows actual default or-sign approvers and submits only an explicitly selected single account', () => {
    const defaults = [{ accountId: 'staff-a', name: '测试楼长甲' }, { accountId: 'staff-b', name: '测试楼长乙' }];
    const card = buildAttendanceCorrectionDraftCard({ ...binding, date, point, approverChoices: {
      defaults, options: [...defaults, { accountId: 'admin-c', name: '测试管理员丙' }],
    } });
    expect(JSON.stringify(card)).toContain('默认审批：测试楼长甲 或 测试楼长乙（任一人审批）');
    const select = elements(card).find(item => item.name === 'correction_approver');
    expect(select).toMatchObject({ tag: 'select_static', initial_option: '@default', required: false,
      options: ['@default', 'staff-a', 'staff-b', 'admin-c'].map(value => expect.objectContaining({ value })) });
    const submit = (correction_approver?: unknown) => parseAttendanceCorrectionCardAction(callback(formAction(card, 'submit', {
      correction_actual_at: actualAt, correction_reason: '测试补卡', correction_approver,
    })));
    expect(submit('admin-c')).toMatchObject({ kind: 'submit', approverAccountId: 'admin-c' });
    expect(submit('@default')).toEqual(submit());
    expect(submit('@default')).not.toHaveProperty('approverAccountId');
    expect(submit(['staff-a', 'staff-b'])).toBeNull();
    expect(submit('测试楼长甲')).toBeNull();
  });

  it('accepts only bound approval and reasoned reject, and preserves noninteractive terminal buttons', () => {
    const approval = buildAttendanceCorrectionApprovalCard({ ...binding, workDate: date, point, pointLabel: '夜班下班',
      expectedAt: '2026-12-04T01:00:00.000Z', actualAt: '2026-12-04T01:10:00.000Z', reason: '交接后漏打卡',
      evidenceImageKeys: ['img_first', 'img_first', 'https://example.com/not-an-image-key'] });
    expect(JSON.stringify(approval)).toContain('计划打卡 2026-12-04 09:00（北京时间）');
    expect(JSON.stringify(approval)).toContain('实际打卡 2026-12-04 09:10（北京时间）');
    expect(elements(approval).filter(item => item.tag === 'img')).toEqual([expect.objectContaining({ img_key: 'img_first' })]);
    const approveValue = elements(approval).find(item => item.tag === 'button')?.behaviors?.[0]?.value;
    expect(parseAttendanceCorrectionCardAction(callback({ tag: 'button', value: approveValue }))).toMatchObject({ ...binding, kind: 'approve' });
    expect(parseAttendanceCorrectionCardAction(callback({ tag: 'button', value: approveValue, form_value: { correction_rejection_reason: '伪造' } }))).toBeNull();
    for (const reason of ['', '  ', '错\u0000误', '字'.repeat(501)]) {
      expect(parseAttendanceCorrectionCardAction(callback(formAction(approval, 'reject', { correction_rejection_reason: reason })))).toBeNull();
    }
    const reject = formAction(approval, 'reject', { correction_rejection_reason: '证据时间不一致' });
    expect(parseAttendanceCorrectionCardAction(callback(reject))).toMatchObject({ ...binding, kind: 'reject', reason: '证据时间不一致' });
    expect(parseAttendanceCorrectionCardAction(callback({ ...reject, value: approveValue }))).toBeNull();
    const locked = elements(buildAttendanceCorrectionReceiptCard({ status: '审批处理中', lockedAction: 'approval' }));
    expect(locked.map(item => item.tag)).toEqual(['div', 'button', 'button']);
    expect(locked.filter(item => item.tag === 'button').map(item => item.text?.content)).toEqual(['同意补卡', '确认驳回']);
    for (const button of locked.filter(item => item.tag === 'button')) {
      expect(button.disabled).toBe(true);
      expect(button.behaviors).toBeUndefined();
      expect(button.form_action_type).toBeUndefined();
    }
    const accepted = elements(buildAttendanceCorrectionReceiptCard({ status: '已受理，待同步', lockedAction: 'submit' }));
    expect(accepted.at(-1)).toMatchObject({ tag: 'button', disabled: true, text: { content: '提交补卡申请' } });
  });

  it('rejects other namespaces, wrong event types, forged or missing identity and malformed bindings', () => {
    const correct = callback({ tag: 'button', value: { ...binding, module: 'attendance_correction', action: 'attendance_correction_approve' } });
    for (const invalid of [
      { ...correct, event_type: 'im.message.receive_v1' }, { ...correct, operator: { open_id: 'u_bad' } },
      { ...correct, context: {} }, { ...correct, action: { ...correct.action, value: { ...correct.action.value, module: 'leave' } } },
      { ...correct, action: { ...correct.action, value: { ...correct.action.value, version: '3' } } },
      { ...correct, action: { ...correct.action, value: { ...correct.action.value, draftId: 'invalid:draft' } } },
    ]) expect(parseAttendanceCorrectionCardAction(invalid)).toBeNull();
  });

  it('uses plain text for read-only native data and only safe navigation, never an approval callback', () => {
    const info = { status: '钉钉补卡已通过', records: Array.from({ length: 10 }, (_, index) => ({ date, status: `已通过 ${index}`, pointLabel: '<at id="all">所有人</at>' })) };
    const readOnly = buildAttendanceCorrectionStatusCard({ ...info, originalUrl: 'https://example.com/approved/123' });
    expect(elements(readOnly).filter(item => item.tag === 'hr')).toHaveLength(8);
    expect(elements(readOnly).filter(item => item.tag === 'button')).toEqual([
      expect.objectContaining({ behaviors: [{ type: 'open_url', default_url: 'https://example.com/approved/123' }] }),
    ]);
    expect(elements(readOnly).filter(item => item.tag === 'markdown')).toHaveLength(0);
    for (const invalid of ['javascript:alert(1)', 'https://trusted.example@other.example/', 'https://example.com\\@other.example/']) {
      expect(elements(buildAttendanceCorrectionStatusCard({ ...info, originalUrl: invalid })).filter(item => item.tag === 'button')).toHaveLength(0);
    }
  });

  it('keeps the original link alongside direct actions for an authorized native reviewer', () => {
    const card = buildAttendanceCorrectionApprovalCard({ ...binding, nativeOriginal: true,
      originalUrl: 'https://aflow.dingtalk.com/example' });
    expect(JSON.stringify(card)).toContain('钉钉补卡原单 · 待审批');
    expect(elements(card).find(e => e.text?.content === '打开钉钉原单')?.behaviors)
      .toEqual([{ type: 'open_url', default_url: 'https://aflow.dingtalk.com/example' }]);
    expect(elements(card).some(e => e.text?.content === '同意补卡')).toBe(true);
  });

  it('binds direct approval and rejection of a Panorama-originated OA to the same record', () => {
    const card = buildAttendanceCorrectionApprovalCard({ ...binding, dingTalkNative: true,
      originalUrl: 'https://aflow.dingtalk.com/example' });
    expect(JSON.stringify(card)).toContain('以钉钉原单为准');
    expect(elements(card).find(e => e.text?.content === '打开钉钉原单')?.behaviors)
      .toEqual([{ type: 'open_url', default_url: 'https://aflow.dingtalk.com/example' }]);
    const value = elements(card).find(e => e.text?.content === '同意补卡')?.behaviors?.[0]?.value;
    expect(parseAttendanceCorrectionCardAction(callback({ tag: 'button', value }))).toMatchObject({ ...binding, kind: 'approve' });
    const reject = formAction(card, 'reject', { correction_rejection_reason: '时间有误' });
    expect(parseAttendanceCorrectionCardAction(callback(reject))).toMatchObject({ ...binding, kind: 'reject', reason: '时间有误' });
  });
});
