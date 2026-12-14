import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AttendanceCorrectionCardActions } from '../../server/modules/attendance-correction/attendance-correction.card-actions';
import { attendanceCorrectionReminderFingerprint, buildAttendanceCorrectionOpenButton,
  buildAttendanceCorrectionReminderValue } from '../../server/modules/attendance-correction/attendance-correction.cards';
import { AttendanceCorrectionController } from '../../server/modules/attendance-correction/attendance-correction.controller';
import { AttendanceCorrectionService, shanghaiDate } from '../../server/modules/attendance-correction/attendance-correction.service';
import { AttendanceCorrectionStore, type CorrectionMember } from '../../server/modules/attendance-correction/attendance-correction.store';
import type { DingTalkNativeApproval } from '../../server/modules/attendance-correction/dingtalk-correction.gateway';
import { FeishuCardActionRouter } from '../../server/modules/purchase-inventory/feishu-card-action.router';
import { currentHotfixActivation } from '../../server/common/hotfix-runtime-activation';

// The default Jest config compiles with client decorator settings. The
// controller test below calls handlers directly, not Nest's HTTP routing.
jest.mock('@nestjs/common', () => {
  const actual = jest.requireActual('@nestjs/common');
  const noop = () => () => undefined;
  return { ...actual, Controller: noop, Get: noop, Post: noop, Header: noop, HttpCode: noop,
    Body: noop, Param: noop, Query: noop, Req: noop };
});

const reviewer: CorrectionMember = { accountId: 'feishu-' + 'b'.repeat(64), name: '测试审核人', openId: 'ou_correction_reviewer', dingId: 'ding-reviewer', approvers: [] };
const owner: CorrectionMember = { accountId: 'feishu-' + 'a'.repeat(64), name: '测试申请人', openId: 'ou_correction_owner', dingId: 'ding-owner', approvers: [reviewer.accountId] };
const manager: CorrectionMember = { accountId: 'feishu-' + 'c'.repeat(64), name: '测试复审人', openId: 'ou_correction_manager', dingId: 'ding-manager', approvers: [] };
const personalCard = 'om_correction_draft';
const reviewerCard = 'om_fixture_reviewer';
const managerCard = 'om_fixture_manager';
const portal = 'https://panorama-fixture.invalid';
const day = 86_400_000;
const immediate = () => new Promise<void>(resolve => setImmediate(resolve));

function cardAction(eventId: string, action: object, person = owner, messageId = personalCard) {
  return { event_type: 'card.action.trigger', event_id: eventId, operator: { open_id: person.openId },
    context: { open_message_id: messageId }, action };
}

function imageMessage(id: string, parentId?: string, person = owner) {
  return { schema: '2.0', header: { event_type: 'im.message.receive_v1', event_id: `evt_${id}` }, event: {
    sender: { sender_type: 'user', sender_id: { open_id: person.openId } },
    message: { chat_type: 'p2p', message_type: 'image', message_id: `om_${id}`, chat_id: 'oc_fixture',
      parent_id: parentId, content: JSON.stringify({ image_key: 'img_fixture_photo' }) },
  } };
}

function textMessage(content: string, { person = owner, chatType = 'p2p', id = 'om_fixture_text_request' } = {}) {
  return { schema: '2.0', header: { event_type: 'im.message.receive_v1', event_id: 'evt_fixture_text' }, event: {
    sender: { sender_type: 'user', sender_id: { open_id: person.openId } },
    message: { chat_type: chatType, message_type: 'text', message_id: id, chat_id: 'oc_fixture',
      content: JSON.stringify({ text: content }) },
  } };
}

type CardNode = { tag: string; name?: string; text?: { content: string }; elements?: CardNode[];
  behaviors?: { type: string; value?: unknown }[]; form_action_type?: string; disabled?: boolean };
function flatten(card: { body: { elements: CardNode[] } }): CardNode[] {
  const nodes = (items: CardNode[]): CardNode[] => items.flatMap(item => [item, ...nodes(item.elements ?? [])]);
  return nodes(card.body.elements);
}
function renderedForm(card: Parameters<typeof flatten>[0], action: string, values: object) {
  const control = flatten(card).find(node => node.name?.startsWith(`attendance_correction_${action}:`));
  expect(control?.form_action_type).toBe('submit');
  return { tag: 'button', name: control?.name, form_value: values };
}
function renderedApprove(card: Parameters<typeof flatten>[0]) {
  const value = flatten(card).filter(node => node.tag === 'button' && !node.disabled)
    .flatMap(node => node.behaviors ?? []).find(behavior =>
      (behavior.value as { action?: string } | undefined)?.action === 'attendance_correction_approve')?.value;
  expect(value).toMatchObject({ module: 'attendance_correction', action: 'attendance_correction_approve' });
  return { tag: 'button', value };
}

function form(action: string, draft: { id: string; version: number }, formValue: object) {
  return { tag: 'button', name: `attendance_correction_${action}:${draft.id}:${draft.version}`, form_value: formValue };
}

describe('attendance correction Feishu callback integration (isolated SQLite)', () => {
  let directory: string;
  let oldEnv: NodeJS.ProcessEnv;
  let ledger: AttendanceCorrectionStore;
  let service: AttendanceCorrectionService;
  let router: FeishuCardActionRouter;
  const feishu = { send: jest.fn(), patch: jest.fn(), sendText: jest.fn(), downloadImage: jest.fn() };
  const ding = { listPunchPoints: jest.fn(), writeApprovedCorrection: jest.fn(), verifyApprovedCorrection: jest.fn(),
    listNativeApprovalIds: jest.fn(), getNativeApproval: jest.fn(), executeNativeTask: jest.fn(), createFlowInstance: jest.fn(),
    createFlowTask: jest.fn(), completeFlowTask: jest.fn(), completeFlowInstance: jest.fn() };
  const lifecycle = { accept: jest.fn() };
  const purchase = { handlePurchaseReceiptImageMessage: jest.fn(), isEnabled: () => true };
  const purchaseStore = { ownsLifecycleReceiptImageMessage: jest.fn() };
  const access = { canUseFeishuBusinessIdentity: jest.fn() };

  beforeEach(() => {
    jest.resetAllMocks();
    jest.spyOn(currentHotfixActivation(), 'isAcceptingNewWork').mockReturnValue(true);
    oldEnv = { ...process.env };
    directory = mkdtempSync(join(tmpdir(), 'nantong-correction-card-fixture-'));
    Object.assign(process.env, {
      ATTENDANCE_CORRECTION_ENABLED: '1', ATTENDANCE_CORRECTION_FEISHU_CARDS: '1', ATTENDANCE_CORRECTION_LOOKBACK_DAYS: '30',
      ATTENDANCE_CORRECTION_MEMBERS_JSON: JSON.stringify([owner, reviewer, manager]),
      ATTENDANCE_CORRECTION_DB_PATH: join(directory, 'fixture.sqlite'), ATTENDANCE_CORRECTION_DINGTALK_TODO: '0',
      ATTENDANCE_CORRECTION_NATIVE_READ: '0', ATTENDANCE_CORRECTION_WRITE_ATTENDANCE: '0',
      ATTENDANCE_CORRECTION_PORTAL_ORIGIN: portal,
      FEISHU_APP_ID: 'cli_correction_test_fixture',
    });
    ledger = new AttendanceCorrectionStore();
    feishu.send.mockResolvedValue(personalCard);
    feishu.patch.mockResolvedValue(undefined);
    feishu.sendText.mockResolvedValue('om_photo_acknowledgement');
    feishu.downloadImage.mockResolvedValue({ mime: 'image/png', bytes: Buffer.from('isolated image bytes') });
    lifecycle.accept.mockResolvedValue(undefined);
    // A pending lifecycle prepare can claim any incoming image by its actor, not just an exact original card reply.
    purchaseStore.ownsLifecycleReceiptImageMessage.mockImplementation(async (_appId, _actorId, _eventId, messageId) =>
      messageId === 'om_lifecycle' || messageId.startsWith('om_correction_'));
    purchase.handlePurchaseReceiptImageMessage.mockResolvedValue({ enqueued: false });
    access.canUseFeishuBusinessIdentity.mockReturnValue(true);
    service = new AttendanceCorrectionService(ledger, ding as never, feishu as never, access as never);
    // Drive effect iterations explicitly. No timers, real external clients, or live accounts are used.
    const actions = new AttendanceCorrectionCardActions(service, feishu as never);
    const off = { isEnabled: () => false, handleCardAction: jest.fn() };
    router = new FeishuCardActionRouter(off as never, off as never, off as never, purchaseStore as never, purchase as never,
      off as never, off as never, undefined, undefined, undefined, undefined, lifecycle as never, undefined, actions);
  });

  afterEach(async () => {
    await immediate();
    ledger.onModuleDestroy();
    process.env = oldEnv;
    jest.restoreAllMocks();
    rmSync(directory, { recursive: true, force: true });
  });

  async function startDraft() {
    const { behaviors } = buildAttendanceCorrectionOpenButton() as { behaviors: { value: unknown }[] };
    const first = cardAction('event_open_owner', { tag: 'button', value: behaviors[0].value }, owner, 'om_entry_anchor');
    const result = await router.handle(first);
    expect(result).toMatchObject({ toast: { type: 'info' } });
    expect(result.card).toBeUndefined();
    expect(feishu.send).not.toHaveBeenCalled();
    await immediate();
    expect(feishu.send).toHaveBeenCalledTimes(1);
    const draft = ledger.activeDraft(owner.accountId);
    expect(draft?.messageId).toBe(personalCard);
    return draft!;
  }

  function mockRecipientDelivery() {
    feishu.send.mockImplementation(async (openId: string) => {
      if (openId === owner.openId) return personalCard;
      if (openId === reviewer.openId) return reviewerCard;
      if (openId === manager.openId) return managerCard;
      throw new Error('unexpected fixture recipient');
    });
  }

  function sentTo(member: CorrectionMember) {
    const call = feishu.send.mock.calls.filter(([id]) => id === member.openId).at(-1);
    expect(call).toBeDefined();
    return call![1] as Parameters<typeof flatten>[0];
  }

  function fixturePunch(workDate: string, punchId: string, punchCheckTime: string, checkType: 'OnDuty' | 'OffDuty' = 'OnDuty') {
    return { eligibleForCorrection: true, workDate, punchId, punchCheckTime, checkType, checkStatus: 'NotSigned' };
  }

  function reminderAction(workDate: string, expectedAt: string, direction: 'OnDuty' | 'OffDuty' = 'OnDuty') {
    return { tag: 'button', value: buildAttendanceCorrectionReminderValue({
      workDate, expectedAt, direction, recipientFingerprint: attendanceCorrectionReminderFingerprint(owner.openId, owner.dingId),
    }) };
  }

  async function drain() {
    for (let pass = 0; pass < 3; pass += 1) { await service.drain(); await immediate(); }
  }

  it('acknowledges a private reminder immediately and opens only one exact draft without replacing a manual draft', async () => {
    const manual = await startDraft();
    const workDate = shanghaiDate(Date.now() - day);
    const expectedAt = workDate + 'T09:00:00+08:00';
    const action = reminderAction(workDate, expectedAt);
    const reminderMessage = 'om_correction_reminder_draft';
    feishu.send.mockResolvedValueOnce(reminderMessage);
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    ding.listPunchPoints.mockImplementation(async () => {
      await gate;
      return [fixturePunch(workDate, 'different-time', workDate + 'T18:00:00+08:00'),
        fixturePunch(workDate, 'different-direction', expectedAt, 'OffDuty'),
        fixturePunch(workDate, 'only-exact-point', workDate + 'T01:00:00.000Z')];
    });
    const click = (event: string, person = owner) => router.handle(cardAction(event, action, person, 'om_reminder'));
    await expect(click('evt_reminder_forwarded', reviewer)).resolves.toMatchObject({ toast: { type: 'error' } });
    await expect(click('evt_reminder_1')).resolves.toMatchObject({ toast: { type: 'info', content: expect.stringContaining('正在核对') } });
    await expect(click('evt_reminder_2')).resolves.toMatchObject({ toast: { type: 'info' } });
    expect(ding.listPunchPoints).not.toHaveBeenCalled();
    await immediate();
    expect(ding.listPunchPoints).toHaveBeenCalledTimes(1);
    release();
    await immediate();
    expect(ding.listPunchPoints).toHaveBeenCalledWith(owner.dingId, workDate);
    const draft = ledger.draftByMessage(reminderMessage)!;
    expect(draft).toMatchObject({ workDate, pointId: 'only-exact-point',
      points: [{ id: 'only-exact-point', label: '上班卡' }], messageId: reminderMessage });
    expect(draft.points).toHaveLength(1);
    expect(ledger.draft(manual.id)).toEqual(manual);
    expect(JSON.stringify(sentTo(owner))).toContain(workDate + ' 09:00');
    expect(flatten(sentTo(owner)).map(item => item.name)).not.toContain('correction_date');
    await expect(click('evt_reminder_3')).resolves.toMatchObject({ toast: { type: 'info', content: expect.stringContaining('原补卡申请卡') } });
    expect(ding.listPunchPoints).toHaveBeenCalledTimes(1);
    expect(feishu.send).toHaveBeenCalledTimes(2);
    expect(ding.writeApprovedCorrection).not.toHaveBeenCalled();
    expect(ledger.list(owner.accountId)).toEqual([]);

    await router.handleMessage(textMessage('补卡', { id: 'om_reminder_manual_resume' }));
    expect(feishu.sendText).toHaveBeenCalledWith(owner.openId, expect.stringContaining('已有一张待填写的补卡申请卡'), expect.any(String));
    expect(feishu.send).toHaveBeenCalledTimes(2);
    expect(ledger.draft(manual.id)).toEqual(manual);

    const submit = renderedForm(sentTo(owner), 'submit', { correction_actual_at: '09:05', correction_reason: '隔离测试补卡' });
    await expect(router.handle(cardAction('evt_reminder_confirm', submit, owner, reminderMessage)))
      .resolves.toMatchObject({ toast: { type: 'info', content: expect.stringContaining('已受理') } });
    await expect(click('evt_reminder_after_submit')).resolves.toMatchObject({
      toast: { type: 'info', content: expect.stringContaining('已提交') },
    });
    expect(ledger.list(owner.accountId)).toHaveLength(1);
    expect(feishu.send).toHaveBeenCalledTimes(2);
  });

  it.each([false, true])('looks up the actual checkout date if the work date lacks a matching checkout (same-time check-in: %s)', async (sameTimeCheckIn) => {
    const workDate = shanghaiDate(Date.now() - 2 * day);
    const checkoutDate = shanghaiDate(Date.now() - day);
    const expectedAt = checkoutDate + 'T09:00:00+08:00';
    ding.listPunchPoints.mockResolvedValueOnce([
      fixturePunch(workDate, 'prior-night-start', workDate + 'T18:00:00+08:00'),
      ...(sameTimeCheckIn ? [fixturePunch(workDate, 'same-time-check-in', expectedAt, 'OnDuty')] : []),
    ])
      .mockResolvedValueOnce([fixturePunch(checkoutDate, 'actual-night-end', expectedAt, 'OffDuty')]);
    await expect(router.handle(cardAction('evt_reminder_night', reminderAction(workDate, expectedAt, 'OffDuty'))))
      .resolves.toMatchObject({ toast: { type: 'info' } });
    await immediate();
    expect(ding.listPunchPoints.mock.calls).toEqual([[owner.dingId, workDate], [owner.dingId, checkoutDate]]);
    expect(ledger.draftByMessage(personalCard)).toMatchObject({
      workDate: checkoutDate, pointId: 'actual-night-end', points: [{ id: 'actual-night-end', label: '下班卡' }],
    });
    expect(ding.writeApprovedCorrection).not.toHaveBeenCalled();
    expect(JSON.stringify(sentTo(owner))).toContain(checkoutDate + ' 09:00');
  });

  it('does not fall back to another date if an exact overnight checkout is no longer eligible', async () => {
    const workDate = shanghaiDate(Date.now() - 2 * day);
    const checkoutDate = shanghaiDate(Date.now() - day);
    const expectedAt = checkoutDate + 'T09:00:00+08:00';
    ding.listPunchPoints.mockResolvedValueOnce([
      { ...fixturePunch(workDate, 'already-corrected-end', expectedAt, 'OffDuty'), eligibleForCorrection: false, checkStatus: 'Normal' },
    ]).mockResolvedValueOnce([fixturePunch(checkoutDate, 'unrelated-coinciding-point', expectedAt, 'OffDuty')]);
    await expect(router.handle(cardAction('evt_reminder_resolved_night', reminderAction(workDate, expectedAt, 'OffDuty'))))
      .resolves.toMatchObject({ toast: { type: 'info' } });
    await immediate();
    expect(ding.listPunchPoints.mock.calls).toEqual([[owner.dingId, workDate]]);
    expect(feishu.send).not.toHaveBeenCalled();
    expect(feishu.sendText).toHaveBeenCalledWith(owner.openId, expect.stringContaining('未提交补卡申请'), expect.any(String));
  });

  it('skips stale prompts and fails closed on ambiguous or already claimed exact points', async () => {
    const staleDate = shanghaiDate(Date.now() - 31 * day);
    await expect(router.handle(cardAction('evt_reminder_stale', reminderAction(staleDate, staleDate + 'T09:00:00+08:00'))))
      .resolves.toMatchObject({ toast: { type: 'warning' } });
    const workDate = shanghaiDate(Date.now() - day);
    const start = workDate + 'T09:00:00+08:00';
    const finish = workDate + 'T18:00:00+08:00';
    ding.listPunchPoints.mockResolvedValue([
      fixturePunch(workDate, 'ambiguous-1', start), fixturePunch(workDate, 'ambiguous-2', start),
      fixturePunch(workDate, 'existing-claim', finish, 'OffDuty'),
    ]);
    jest.spyOn(service, 'isReminderPointAlreadyInProgress').mockReturnValue(true);
    await expect(router.handle(cardAction('evt_reminder_ambiguous', reminderAction(workDate, start))))
      .resolves.toMatchObject({ toast: { type: 'info' } });
    await expect(router.handle(cardAction('evt_reminder_claim', reminderAction(workDate, finish, 'OffDuty'))))
      .resolves.toMatchObject({ toast: { type: 'info' } });
    await immediate();
    expect(ding.listPunchPoints).toHaveBeenCalledTimes(2);
    expect(feishu.send).not.toHaveBeenCalled();
    expect(feishu.sendText).toHaveBeenCalledWith(owner.openId, expect.stringContaining('未找到唯一可补'), expect.any(String));
    expect(feishu.sendText).toHaveBeenCalledWith(owner.openId, expect.stringContaining('已有补卡申请'), expect.any(String));
  });

  it('admits only a mapped clicking account and binds navigation and submission to its private original card', async () => {
    const { behaviors } = buildAttendanceCorrectionOpenButton() as { behaviors: { value: unknown }[] };
    const unmapped = { ...owner, openId: 'ou_correction_unmapped' };
    await expect(router.handle(cardAction('event_unmapped', { tag: 'button', value: behaviors[0].value }, unmapped)))
      .resolves.toMatchObject({ toast: { type: 'error' } });
    access.canUseFeishuBusinessIdentity.mockReturnValueOnce(false);
    await expect(router.handle(cardAction('event_mapped_but_revoked', { tag: 'button', value: behaviors[0].value })))
      .resolves.toMatchObject({ toast: { type: 'error' } });
    expect(feishu.send).not.toHaveBeenCalled();

    const draft = await startDraft();
    const workDate = shanghaiDate(Date.now() - day);
    const dateAction = form('pick_date', draft, { correction_date: workDate });
    await expect(router.handle(cardAction('event_wrong_message', dateAction, owner, 'om_other_original')))
      .resolves.toMatchObject({ toast: { type: 'error' } });
    await expect(router.handle(cardAction('event_wrong_person', dateAction, reviewer)))
      .resolves.toMatchObject({ toast: { type: 'error' } });
    expect(ding.listPunchPoints).not.toHaveBeenCalled();
    expect(ledger.draft(draft.id)?.version).toBe(draft.version);

    ding.listPunchPoints.mockResolvedValue([
      { eligibleForCorrection: true, workDate, punchId: 'point-fixture', punchCheckTime: `${workDate}T18:00:00+08:00`, checkType: 'OffDuty' },
      { eligibleForCorrection: false, workDate, punchId: 'point-ineligible', punchCheckTime: `${workDate}T09:00:00+08:00`, checkType: 'OnDuty' },
    ]);
    const yesterday = flatten(sentTo(owner)).find(node => node.tag === 'button' && node.text?.content === '昨天');
    const quickAction = yesterday?.behaviors?.[0]?.value;
    expect(quickAction).toMatchObject({ action: 'attendance_correction_pick_date', date: workDate });
    await expect(router.handle(cardAction('event_change_date', { tag: 'button', value: quickAction })))
      .resolves.toMatchObject({ toast: { type: 'info' } });
    expect(ding.listPunchPoints).not.toHaveBeenCalled();
    await immediate();
    expect(ding.listPunchPoints).toHaveBeenCalledWith(owner.dingId, workDate);
    expect(ledger.draft(draft.id)).toMatchObject({ pointId: 'point-fixture', points: [{ id: 'point-fixture' }] });
    const selectedCard = feishu.patch.mock.calls.at(-1)?.[1];
    expect(flatten(selectedCard).some(item => item.name?.startsWith('attendance_correction_submit:'))).toBe(true);
    expect(flatten(selectedCard).some(item => item.name?.startsWith('attendance_correction_pick_point:'))).toBe(false);
    await expect(router.handle(cardAction('event_stale_version', form('pick_point', draft, { correction_point: 'point-fixture' }))))
      .resolves.toMatchObject({ toast: { type: 'warning' } });
    expect(feishu.patch).toHaveBeenCalledWith(personalCard, expect.objectContaining({ schema: '2.0' }));
  });

  it('consumes parent-bound photos, preserves other workflows, and locks one durable submission on duplicate clicks', async () => {
    const draft = await startDraft();
    const workDate = shanghaiDate(Date.now() - 2 * day);
    const actualAt = `${shanghaiDate(Date.now() - day)}T09:00`;
    ledger.saveDraft({ ...draft, workDate, pointId: 'point-night-end', points: [{ workDate, id: 'point-night-end',
      label: '夜班下班', expectedAt: `${actualAt}:00+08:00` }] });

    await router.handleMessage(imageMessage('correction_evidence', personalCard));
    expect(feishu.downloadImage).toHaveBeenCalledWith('om_correction_evidence', 'img_fixture_photo');
    expect(feishu.sendText).toHaveBeenCalledWith(owner.openId, expect.stringContaining('已收到 1 张'), expect.any(String));
    expect(feishu.patch).not.toHaveBeenCalled();
    expect(purchase.handlePurchaseReceiptImageMessage).not.toHaveBeenCalled();
    expect(lifecycle.accept).not.toHaveBeenCalled();
    expect(ledger.draft(draft.id)?.evidenceIds).toHaveLength(1);

    access.canUseFeishuBusinessIdentity.mockReturnValueOnce(false);
    await router.handleMessage(imageMessage('correction_revoked', personalCard));
    await router.handleMessage(imageMessage('correction_wrong_sender', personalCard, reviewer));
    process.env.ATTENDANCE_CORRECTION_FEISHU_CARDS = '0';
    await router.handleMessage(imageMessage('correction_disabled', personalCard));
    process.env.ATTENDANCE_CORRECTION_FEISHU_CARDS = '1';
    expect(feishu.downloadImage).toHaveBeenCalledTimes(1);
    expect(purchase.handlePurchaseReceiptImageMessage).not.toHaveBeenCalled();
    expect(lifecycle.accept).not.toHaveBeenCalled();

    await router.handleMessage(imageMessage('legacy_purchase', 'om_unrelated_purchase_card'));
    await router.handleMessage(imageMessage('lifecycle', 'om_lifecycle_card'));
    expect(purchase.handlePurchaseReceiptImageMessage).toHaveBeenCalledTimes(1);
    expect(lifecycle.accept).toHaveBeenCalledTimes(1);
    expect(feishu.downloadImage).toHaveBeenCalledTimes(1);

    const submit = form('submit', draft, { correction_actual_at: actualAt, correction_reason: '跨夜班漏打卡' });
    const click = cardAction('event_submit_once', submit);
    const first = await router.handle(click);
    const retransmission = await router.handle(click);
    const repeat = await router.handle(cardAction('event_submit_new_click', submit));
    for (const result of [first, retransmission, repeat]) {
      expect(result.card).toMatchObject({ type: 'raw', data: { schema: '2.0', body: { elements: expect.arrayContaining([
        expect.objectContaining({ tag: 'button', disabled: true, text: { tag: 'plain_text', content: '提交补卡申请' } }),
      ]) } } });
      expect(JSON.stringify(result.card)).not.toMatch(/form_action_type|behaviors|"tag":"form"/u);
    }
    const [record] = ledger.list(owner.accountId);
    expect(ledger.list(owner.accountId)).toHaveLength(1);
    expect(record).toMatchObject({ status: 'validating', actualAt: `${actualAt}:00+08:00`, cards: { [owner.openId]: { messageId: personalCard } } });
    expect(ledger.draft(draft.id)?.submittedId).toBe(record.id);
    expect(ledger.picture(record.evidenceIds[0], record.id)?.mime).toBe('image/png');
    expect(ledger.claimNext()).toMatchObject({ kind: 'validate', recordId: record.id });
    expect(ledger.claimNext()).toBeUndefined();

    await router.handleMessage(imageMessage('correction_evidence', personalCard));
    await router.handleMessage(imageMessage('correction_late_new_photo', personalCard));
    expect(feishu.downloadImage).toHaveBeenCalledTimes(1);
    expect(purchase.handlePurchaseReceiptImageMessage).toHaveBeenCalledTimes(1);
    expect(lifecycle.accept).toHaveBeenCalledTimes(1);
  });

  it('locks the first authorized approval and never mutates a foreign or copied card', async () => {
    const workDate = shanghaiDate(Date.now() - day);
    const stamp = new Date().toISOString();
    const row = {
      id: 'fixture-approval', owner, approvers: [reviewer], source: 'panorama' as const, status: 'pending' as const, revision: 4,
      workDate, pointId: 'point-review', pointLabel: '上班卡', expectedAt: `${workDate}T09:00:00+08:00`,
      actualAt: `${workDate}T09:03:00+08:00`, reason: '门岗登记后漏打卡', evidenceIds: [], dingTalkTodo: false,
      cards: { [reviewer.openId]: { messageId: 'om_approval_card', revision: 4 } }, flowTasks: {}, createdAt: stamp, updatedAt: stamp,
    };
    ledger.save(row);
    const value = { module: 'attendance_correction', action: 'attendance_correction_approve', draftId: row.id, version: 4 };
    const approve = { tag: 'button', value };
    await expect(router.handle(cardAction('approve_wrong_message', approve, reviewer, 'om_copied_approval')))
      .resolves.toMatchObject({ toast: { type: 'error' } });
    await expect(router.handle(cardAction('approve_wrong_person', approve, owner, 'om_approval_card')))
      .resolves.toMatchObject({ toast: { type: 'error' } });
    expect(ledger.get(row.id)).toMatchObject({ status: 'pending', revision: 4 });
    const first = router.handle(cardAction('approve_once', approve, reviewer, 'om_approval_card'));
    const later = router.handle(cardAction('reject_after_approve', form('reject', { id: row.id, version: 4 }, {
      correction_rejection_reason: '不应重复决议',
    }), reviewer, 'om_approval_card'));
    const results = await Promise.all([first, later]);
    for (const result of results) {
      expect(result.card).toMatchObject({ type: 'raw', data: { schema: '2.0', body: { elements: expect.arrayContaining([
        expect.objectContaining({ tag: 'button', disabled: true, text: { tag: 'plain_text', content: '同意补卡' } }),
        expect.objectContaining({ tag: 'button', disabled: true, text: { tag: 'plain_text', content: '确认驳回' } }),
      ]) } } });
      expect(JSON.stringify(result.card)).not.toContain('"behaviors"');
    }
    expect(ledger.get(row.id)).toMatchObject({ status: 'approved_sync', revision: 5, decision: { value: 'approve', actor: { dingId: reviewer.dingId } } });
  });

  it('leaves an unrelated purchase image alone when correction is disabled and has no ledger yet', async () => {
    process.env.ATTENDANCE_CORRECTION_ENABLED = '0';
    await router.handleMessage(imageMessage('legacy_purchase_without_correction_ledger', 'om_purchase_original'));
    expect(purchase.handlePurchaseReceiptImageMessage).toHaveBeenCalledTimes(1);
    expect(feishu.downloadImage).not.toHaveBeenCalled();
    expect(existsSync(join(directory, 'fixture.sqlite'))).toBe(false);
  });

  it('takes a private text request through date and punch selection, the delivered manager card, and verified attendance', async () => {
    process.env.ATTENDANCE_CORRECTION_WRITE_ATTENDANCE = '1';
    process.env.ATTENDANCE_CORRECTION_APPROVER_ROUTING_JSON = JSON.stringify({ buildings: {}, fallbackAccountId: reviewer.accountId,
      additionalApprovers: [manager.accountId] });
    mockRecipientDelivery();
    const workDate = shanghaiDate(Date.now() - 2 * day);
    const nextDate = shanghaiDate(Date.now() - day);
    const expectedAt = `${nextDate}T09:00:00+08:00`, actualAt = `${nextDate}T09:05`;
    ding.listPunchPoints.mockResolvedValue([
      fixturePunch(workDate, '1111', `${workDate}T18:00:00+08:00`), fixturePunch(workDate, '2222', expectedAt, 'OffDuty'),
    ]);
    ding.verifyApprovedCorrection.mockResolvedValue('applied');

    await Promise.all([router.handleMessage(textMessage('补卡')), router.handleMessage(textMessage('补卡'))]);
    await router.handleMessage(textMessage('考勤补卡', { id: 'om_new_same_intent' }));
    expect(feishu.send).toHaveBeenCalledTimes(1);
    expect(feishu.sendText).toHaveBeenCalledWith(owner.openId, expect.stringContaining('原卡继续填写'), expect.any(String));
    expect(feishu.patch).not.toHaveBeenCalled();
    const dateAction = renderedForm(sentTo(owner), 'pick_date', { correction_date: workDate });
    const choseDate = await router.handle(cardAction('evt_full_date', dateAction));
    expect(choseDate).toMatchObject({ toast: { type: 'info' } });
    expect(choseDate.card).toBeUndefined();
    await immediate();
    const pointCard = feishu.patch.mock.calls.at(-1)?.[1];
    const pointAction = renderedForm(pointCard, 'pick_point', { correction_point: '2222' });
    const chosePoint = await router.handle(cardAction('evt_full_point', pointAction));
    expect(chosePoint.card).toBeUndefined();
    await immediate();
    const submissionCard = feishu.patch.mock.calls.at(-1)?.[1];
    expect(JSON.stringify(submissionCard)).toContain(`默认审批：${reviewer.name}`);
    const submission = renderedForm(submissionCard, 'submit', {
      correction_actual_at: '09:05', correction_reason: '模拟夜班下班漏卡', correction_approver: manager.accountId,
    });
    const received = await router.handle(cardAction('evt_full_submit', submission));
    expect(received.card).toMatchObject({ type: 'raw' });
    expect(JSON.stringify(received.card)).toContain('正在核对卡点');
    expect(ledger.list(owner.accountId)[0]).toMatchObject({ status: 'validating' });
    expect(ding.writeApprovedCorrection).not.toHaveBeenCalled();

    await drain();
    const [pending] = ledger.list(owner.accountId);
    expect(pending).toMatchObject({ source: 'panorama', status: 'pending', expectedAt, pointId: '2222' });
    expect(pending.approvers.map(person => person.accountId)).toEqual([manager.accountId]);
    expect(pending.cards[reviewer.openId]).toBeUndefined();
    expect(pending.cards[manager.openId]?.messageId).toBe(managerCard);
    expect(JSON.stringify(sentTo(manager))).toContain(`${nextDate} 09:00`);
    const approve = renderedApprove(sentTo(manager));
    const click = cardAction('evt_full_approve', approve, manager, managerCard);
    await expect(router.handle(click)).resolves.toMatchObject({ card: { type: 'raw' }, toast: { type: 'info' } });
    expect(ding.writeApprovedCorrection).not.toHaveBeenCalled();
    await drain();
    expect(ledger.get(pending.id)).toMatchObject({ status: 'completed', effect: 'applied' });
    expect(ding.writeApprovedCorrection).toHaveBeenCalledTimes(1);
    expect(ding.writeApprovedCorrection).toHaveBeenCalledWith({ userId: owner.dingId, approveId: pending.id,
      punchId: '2222', workDate, punchCheckTime: expectedAt, userCheckTime: `${actualAt}:00+08:00`, url: `${portal}/attendance-corrections?requestId=${pending.id}` }, expect.any(Function));
    expect(ding.verifyApprovedCorrection).toHaveBeenCalledTimes(1);
    const again = await router.handle(cardAction('evt_full_approve_repeat', approve, manager, managerCard));
    expect(JSON.stringify(again.card)).toContain('补卡已生效');
    expect(JSON.stringify(again.card)).not.toContain('"behaviors"');
    expect(feishu.send).toHaveBeenCalledTimes(2);
  });

  it('explains missing binding in private chat without admitting a draft or reading DingTalk', async () => {
    const person = { ...owner, openId: 'ou_isolated_unbound_employee' };
    await router.handleMessage(textMessage('补卡', { person, chatType: 'group' }));
    await router.handleMessage(textMessage('我想问补卡', { person }));
    expect(feishu.sendText).not.toHaveBeenCalled();
    const message = textMessage('申请补卡', { person });
    await router.handleMessage(message);
    await router.handleMessage(message);
    expect(feishu.sendText).toHaveBeenCalledTimes(2);
    expect(feishu.sendText.mock.calls[0]).toEqual(feishu.sendText.mock.calls[1]);
    expect(feishu.sendText).toHaveBeenCalledWith(person.openId, expect.stringContaining('本次未提交申请'), expect.any(String));
    expect(feishu.send).not.toHaveBeenCalled();
    expect(ding.listPunchPoints).not.toHaveBeenCalled();
    expect(existsSync(join(directory, 'fixture.sqlite'))).toBe(false);
  });

  it('does not overwrite an authorized self-approval card with a repeated submit or a late draft refresh', async () => {
    Object.assign(process.env, { ATTENDANCE_CORRECTION_WRITE_ATTENDANCE: '1',
      ATTENDANCE_CORRECTION_APPROVER_ROUTING_JSON: JSON.stringify({ buildings: {}, fallbackAccountId: owner.accountId,
        additionalApprovers: [reviewer.accountId], selfApprovalAccountId: owner.accountId }) });
    const approvalMessage = 'om_correction_self_approval';
    feishu.send.mockResolvedValueOnce(personalCard).mockResolvedValueOnce(approvalMessage);
    const workDate = shanghaiDate(Date.now() - day);
    const expectedAt = `${workDate}T09:00:00+08:00`;
    ding.listPunchPoints.mockResolvedValue([fixturePunch(workDate, 'self-punch', expectedAt)]);
    ding.verifyApprovedCorrection.mockResolvedValue('applied');
    let completeDraftRefresh!: () => void;
    feishu.patch.mockImplementationOnce(() => new Promise<void>(resolve => { completeDraftRefresh = resolve; }));
    await startDraft();
    const selectDate = renderedForm(sentTo(owner), 'pick_date', { correction_date: workDate });
    await router.handle(cardAction('evt_self_date', selectDate));
    await immediate();
    const draftCard = feishu.patch.mock.calls[0]?.[1];
    const submit = renderedForm(draftCard, 'submit', { correction_actual_at: '09:06', correction_reason: '模拟指定本人审批',
      correction_approver: owner.accountId });
    const click = cardAction('evt_self_submit', submit);
    try {
      const submitted = await router.handle(click);
      expect(submitted.card).toMatchObject({ type: 'raw' });
      expect(JSON.stringify(submitted.card)).not.toContain('attendance_correction_approve');
      await drain();
      const [pending] = ledger.list(owner.accountId);
      expect(pending).toMatchObject({ status: 'pending', cards: { [owner.openId]: { messageId: approvalMessage } } });
      const approve = renderedApprove(sentTo(owner));
      await router.handle(click);
      await router.handle(cardAction('evt_self_duplicate', submit));
      completeDraftRefresh();
      await immediate();
      expect(feishu.patch.mock.calls.map(call => call[0])).toEqual([personalCard, personalCard]);
      expect(ledger.list(owner.accountId)).toHaveLength(1);
      expect(ding.writeApprovedCorrection).not.toHaveBeenCalled();
      await expect(router.handle(cardAction('evt_self_approve', approve, owner, approvalMessage)))
        .resolves.toMatchObject({ card: { type: 'raw' } });
      await drain();
      expect(ledger.get(pending.id)).toMatchObject({ status: 'completed', effect: 'applied' });
      expect(ding.writeApprovedCorrection).toHaveBeenCalledTimes(1);
    } finally { completeDraftRefresh(); }
  });

  it('advances each active native DingTalk task on the exact original instance and does not write attendance again', async () => {
    const nativeProcess = 'PROC_NATIVE_CORRECTION_FIXTURE';
    Object.assign(process.env, { ATTENDANCE_CORRECTION_NATIVE_READ: '1', ATTENDANCE_CORRECTION_NATIVE_APPROVAL: '1',
      ATTENDANCE_CORRECTION_NATIVE_PROCESS_CODE: nativeProcess,
      ATTENDANCE_CORRECTION_NATIVE_SINCE: new Date(Date.now() - day).toISOString().replace(/\.\d{3}Z$/u, 'Z') });
    mockRecipientDelivery();
    const currentDate = shanghaiDate(Date.now() - day);
    const initial: DingTalkNativeApproval = {
      instanceId: 'native-fixture-original-1', originatorUserId: owner.dingId, processCode: nativeProcess, status: 'RUNNING',
      result: '', title: '模拟补卡原单', createTime: new Date(Date.now() - 60_000).toISOString(), detailUrl: '',
      tasks: [{ taskId: 'ding-task-reviewer', userId: reviewer.dingId, status: 'RUNNING', result: '' }],
      formValues: [{ id: 'fixture-punch', name: '补卡时间', value: `${currentDate}T09:03:00+08:00`,
        extValue: JSON.stringify({ planId: 343434, workDate: currentDate, userCheckTime: `${currentDate}T09:03:00+08:00` }) }],
    };
    const forwarded: DingTalkNativeApproval = { ...initial, tasks: [
      { ...initial.tasks[0], status: 'COMPLETED', result: 'agree' },
      { taskId: 'ding-task-manager', userId: manager.dingId, status: 'RUNNING', result: '' },
    ] };
    const completed: DingTalkNativeApproval = { ...forwarded, status: 'COMPLETED', result: 'agree', tasks: [forwarded.tasks[0],
      { ...forwarded.tasks[1], status: 'COMPLETED', result: 'agree' },
    ] };
    ding.listNativeApprovalIds.mockResolvedValue([initial.instanceId]);
    ding.getNativeApproval.mockResolvedValue(initial);
    ding.executeNativeTask.mockResolvedValueOnce(forwarded).mockResolvedValueOnce(completed);

    await drain();
    const original = ledger.native(initial.instanceId)!;
    expect(original).toMatchObject({ status: 'pending', source: 'dingtalk', pointId: '343434', workDate: currentDate,
      nativeTasks: [{ taskId: 'ding-task-reviewer', userId: reviewer.dingId }] });
    const reviewerAction = renderedApprove(sentTo(reviewer));
    await expect(router.handle(cardAction('evt_native_one', reviewerAction, reviewer, reviewerCard))).resolves.toMatchObject({ card: { type: 'raw' } });
    await expect(router.handle(cardAction('evt_native_one_repeat', reviewerAction, reviewer, reviewerCard))).resolves.toMatchObject({ card: { type: 'raw' } });
    expect(ding.executeNativeTask).not.toHaveBeenCalled();
    await drain();
    expect(ledger.native(initial.instanceId)).toMatchObject({ id: original.id, status: 'pending',
      nativeTasks: [{ taskId: 'ding-task-manager', userId: manager.dingId }], cards: { [manager.openId]: { messageId: managerCard } } });
    expect(ding.executeNativeTask).toHaveBeenCalledTimes(1);
    const managerAction = renderedApprove(sentTo(manager));
    await expect(router.handle(cardAction('evt_native_two', managerAction, manager, managerCard))).resolves.toMatchObject({ card: { type: 'raw' } });
    await drain();
    expect(ledger.native(initial.instanceId)).toMatchObject({ id: original.id, status: 'completed', decision: { taskId: 'ding-task-manager' } });
    expect(ding.executeNativeTask).toHaveBeenCalledTimes(2);
    for (const [index, actor, taskId] of [[1, reviewer, 'ding-task-reviewer'], [2, manager, 'ding-task-manager']] as const) {
      expect(ding.executeNativeTask).toHaveBeenNthCalledWith(index, { instanceId: initial.instanceId, taskId,
        actionerUserId: actor.dingId, originatorUserId: initial.originatorUserId, decision: 'agree', remark: undefined,
        processCode: nativeProcess, canDispatch: expect.any(Function), matchesForm: expect.any(Function) });
    }
    expect(ding.writeApprovedCorrection).not.toHaveBeenCalled();
    expect(ding.createFlowInstance).not.toHaveBeenCalled();
    expect(ledger.list(owner.accountId)).toHaveLength(1);
  });

  it('opens a custom DingTalk todo on the same web request, closes it, and ignores a late Feishu decision', async () => {
    Object.assign(process.env, { ATTENDANCE_CORRECTION_WRITE_ATTENDANCE: '1', ATTENDANCE_CORRECTION_DINGTALK_TODO: '1',
      ATTENDANCE_CORRECTION_DINGTALK_TODO_PROCESS_CODE: 'PROC_TODO_FIXTURE' });
    mockRecipientDelivery();
    const workDate = shanghaiDate(Date.now() - day);
    const expectedAt = `${workDate}T09:00:00+08:00`;
    ding.listPunchPoints.mockResolvedValue([fixturePunch(workDate, '3333', expectedAt)]);
    ding.verifyApprovedCorrection.mockResolvedValue('applied');
    ding.createFlowInstance.mockResolvedValue('flow-custom-fixture');
    ding.createFlowTask.mockResolvedValue('task-custom-reviewer-fixture');
    const controller = new AttendanceCorrectionController(service);
    const requestFor = (member: CorrectionMember) => ({ headers: { origin: portal, 'sec-fetch-site': 'same-origin' },
      accessPrincipal: { accountId: member.accountId, authorizationVersion: 1, role: 'guest', purchaseBuilding: null } }) as never;

    const applied = controller.submit(requestFor(owner), { clientMutationId: 'fixture-web-application-1',
      workDate, pointId: '3333', actualAt: `${workDate}T09:06`, reason: '模拟网页提交补卡并发待办', dingTalkTodo: true });
    await drain();
    const { id } = applied.record;
    const webLink = `${portal}/attendance-corrections?requestId=${id}`;
    expect(ding.createFlowInstance).toHaveBeenCalledWith(expect.objectContaining({ processCode: 'PROC_TODO_FIXTURE', url: webLink,
      formValues: expect.arrayContaining([{ name: '全景补卡单号', value: id }]) }));
    expect(ding.createFlowTask).toHaveBeenCalledWith({ instanceId: 'flow-custom-fixture', activityId: 'correction_approval', userId: reviewer.dingId, url: webLink });
    const target = new URL(ding.createFlowTask.mock.calls[0][0].url);
    expect(target.searchParams.get('requestId')).toBe(id);
    const viewed = controller.detail(requestFor(reviewer), target.searchParams.get('requestId')!);
    expect(viewed.record).toMatchObject({ id, canApprove: true, status: 'pending' });
    const resolved = controller.decision(requestFor(reviewer), id, { clientMutationId: 'fixture-web-approval-1',
      revision: viewed.record.revision, decision: 'approve' });
    expect(resolved.record.status).toBe('approved_sync');
    const late = await router.handle(cardAction('evt_delayed_feishu_click', renderedApprove(sentTo(reviewer)), reviewer, reviewerCard));
    expect(late.card).toMatchObject({ type: 'raw' });
    expect(JSON.stringify(late.card)).toContain('考勤同步中');
    await drain();
    expect(ledger.get(id)).toMatchObject({ status: 'completed', flowClosedAs: 'agree' });
    expect(ding.writeApprovedCorrection).toHaveBeenCalledTimes(1);
    expect(ding.completeFlowTask).toHaveBeenCalledTimes(1);
    expect(ding.completeFlowTask).toHaveBeenCalledWith({ instanceId: 'flow-custom-fixture', taskId: 'task-custom-reviewer-fixture', decision: 'agree' });
    expect(ding.completeFlowInstance).toHaveBeenCalledTimes(1);
    expect(ding.completeFlowInstance).toHaveBeenCalledWith({ instanceId: 'flow-custom-fixture', decision: 'agree' });
    expect(ding.executeNativeTask).not.toHaveBeenCalled();
  });

  it('shares web and card approval in both directions while DingTalk template routes are off', async () => {
    process.env.ATTENDANCE_CORRECTION_WRITE_ATTENDANCE = '1';
    process.env.ATTENDANCE_CORRECTION_APPROVER_ROUTING_JSON = JSON.stringify({ buildings: {},
      fallbackAccountId: reviewer.accountId, additionalApprovers: [manager.accountId] });
    mockRecipientDelivery();
    const yesterday = shanghaiDate(Date.now() - day);
    const dayBefore = shanghaiDate(Date.now() - 2 * day);
    ding.listPunchPoints.mockImplementation(async (_userId, workDate) => [
      fixturePunch(workDate, workDate === yesterday ? '8581' : '8582', `${workDate}T09:00:00+08:00`),
    ]);
    ding.verifyApprovedCorrection.mockResolvedValue('applied');
    const controller = new AttendanceCorrectionController(service);
    const requestFor = (member: CorrectionMember) => ({ headers: { origin: portal, 'sec-fetch-site': 'same-origin' },
      accessPrincipal: { accountId: member.accountId, authorizationVersion: 1, role: 'guest', purchaseBuilding: null } }) as never;
    const fromWeb = controller.submit(requestFor(owner), { clientMutationId: 'web-feishu-fixture', workDate: yesterday,
      pointId: '8581', actualAt: `${yesterday}T09:05`, reason: '网页发起飞书审批', approverAccountId: reviewer.accountId }).record;
    await drain();
    const webCard = cardAction('evt_web_card', renderedApprove(sentTo(reviewer)), reviewer, reviewerCard);
    await router.handle(webCard);
    await drain();
    expect(controller.detail(requestFor(owner), fromWeb.id).record).toMatchObject({ id: fromWeb.id, status: 'completed', isMine: true });

    await router.handleMessage(textMessage('申请补卡'));
    const draft = ledger.activeDraft(owner.accountId)!;
    await router.handle(cardAction('evt_card_web_date', form('pick_date', draft, { correction_date: dayBefore })));
    await immediate();
    const dated = ledger.activeDraft(owner.accountId)!;
    await expect(router.handle(cardAction('evt_card_web_submit', form('submit', dated, {
      correction_actual_at: '09:05', correction_reason: '飞书发起网页审批', correction_approver: manager.accountId,
    })))).resolves.toMatchObject({ toast: { type: 'info' } });
    await drain();
    const fromCard = ledger.draft(draft.id)!.submittedId!;
    expect(() => controller.detail(requestFor(reviewer), fromCard)).toThrow('不可查看');
    const waiting = controller.detail(requestFor(manager), fromCard).record;
    expect(waiting).toMatchObject({ id: fromCard, status: 'pending', canApprove: true });
    const oldButton = renderedApprove(sentTo(manager));
    expect(controller.decision(requestFor(manager), fromCard, {
      clientMutationId: 'card-web-fixture', revision: waiting.revision, decision: 'approve',
    }).record.status).toBe('approved_sync');
    await router.handle(cardAction('evt_card_web_late', oldButton, manager, managerCard));
    await drain();
    expect(controller.detail(requestFor(owner), fromCard).record.status).toBe('completed');
    expect(ding.writeApprovedCorrection.mock.calls.map(([input]) => input.approveId)).toEqual([fromWeb.id, fromCard]);
    expect(ding.createFlowInstance).not.toHaveBeenCalled();
    expect(ding.executeNativeTask).not.toHaveBeenCalled();
  });
});
