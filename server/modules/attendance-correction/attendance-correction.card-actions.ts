import { BadRequestException, ConflictException, ForbiddenException, Injectable, Logger } from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';
import { deferFeishuCardWork } from '../../common/feishu-card-action-execution';
import { readEnv } from '../../common/config/external-services.config';
import { parsePurchaseReceiptImageMessage } from '../purchase-inventory/purchase-receipt-image-message';
import { toFeishuRawCardUpdate, type FeishuCardActionResponse } from '../overtime-workflow/overtime-workflow.card-action.consumer';
import { AttendanceCorrectionService, CorrectionMemberUnboundError, shanghaiDate } from './attendance-correction.service';
import { AttendanceCorrectionFeishu } from './attendance-correction.feishu';
import {
  attendanceCorrectionReminderFingerprint, buildAttendanceCorrectionDraftCard, buildAttendanceCorrectionEntryCard,
  parseAttendanceCorrectionCardAction, resolveCardActualAt,
  type AttendanceCorrectionReminderHint,
} from './attendance-correction.cards';
import type { CorrectionDraft, CorrectionMember, CorrectionPoint } from './attendance-correction.store';

const DRAFT_TTL = 90 * 60_000;
const DAY_MS = 86_400_000;
const REMINDER_DRAFT_PREFIX = 'reminder-';
const CORRECTION_CHAT_COMMANDS = new Set(['补卡', '申请补卡', '补卡申请', '考勤补卡']);
const digest = (text: string) => createHash('sha256').update(text).digest('hex');
const object = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;

@Injectable()
export class AttendanceCorrectionCardActions {
  private readonly log = new Logger(AttendanceCorrectionCardActions.name);
  private readonly draftPatches = new Map<string, Promise<void>>();
  private readonly draftDeliveries = new Map<string, Promise<void>>();
  private readonly reminderOpens = new Map<string, Promise<void>>();
  constructor(private readonly service: AttendanceCorrectionService, private readonly feishu: AttendanceCorrectionFeishu) {}
  isEnabled() { return this.service.isFeishuEnabled(); }

  async handle(payload: unknown): Promise<FeishuCardActionResponse> {
    const action = parseAttendanceCorrectionCardAction(payload);
    if (!action) throw new ForbiddenException('无法识别补卡操作');
    const member = this.service.feishuMember(action.operatorOpenId);
    const token = digest(`feishu-correction:${action.eventId}`);
    if (action.kind === 'reminder_open') {
      const hint = action.hint;
      this.verifyReminderRecipient(member, hint);
      const { now, today, floor } = correctionDateRange();
      if (hint.workDate < floor || hint.workDate > today || Date.parse(hint.expectedAt) > now) {
        return { toast: { type: 'warning', content: '这条补卡提醒已过期或尚未到办理时间' } };
      }
      const id = REMINDER_DRAFT_PREFIX + digest(JSON.stringify(hint)).slice(0, 32);
      const existing = this.service.ledger.draft(id);
      if (existing && sameDraftOwner(existing, member)) {
        if (existing.submittedId) return { toast: { type: 'info', content: '该补卡草稿已提交，请查看原卡' } };
        if (existing.messageId) return { toast: { type: 'info', content: '请在私聊的原补卡申请卡继续填写' } };
      }
      this.later(() => this.openReminderDraft(member.openId, hint, id));
      return { toast: { type: 'info', content: '正在核对该卡点，结果将发到本人私聊' } };
    }
    if (action.kind === 'open') {
      this.later(() => this.openDraft(member.openId, token));
      return { toast: { type: 'info', content: '正在私聊打开补卡申请' } };
    }
    if (action.kind === 'approve' || action.kind === 'reject') {
      const row = this.service.decide(member, action.draftId, {
        clientMutationId: token, revision: action.version, decision: action.kind, reason: action.kind === 'reject' ? action.reason : undefined,
      }, action.messageId);
      const decision = row.decision;
      const ownDecision = decision?.value === action.kind && decision.actor.accountId === member.accountId &&
        decision.actor.openId === member.openId && decision.actor.dingId === member.dingId;
      return {
        toast: { type: 'info', content: !ownDecision ? '此待办已处理' : row.status === 'rejected' ? '已驳回' :
          row.status === 'approved_sync' || row.status === 'processing' ? '审批已受理，无需再次点击' : '此待办已处理' },
        card: toFeishuRawCardUpdate(this.service.cardFor(row, member, 'approval')),
      };
    }
    const draft = this.service.ledger.draft(action.draftId);
    if (!draft || draft.owner.accountId !== member.accountId || draft.owner.openId !== member.openId || draft.owner.dingId !== member.dingId || draft.messageId !== action.messageId) {
      throw new ForbiddenException('请在本人补卡草稿上办理');
    }
    if (draft.submittedId) {
      const row = this.service.visible(draft.submittedId, member);
      const toast = { type: 'info' as const, content: '此草稿已提交' };
      if (row.cards[member.openId]?.messageId === action.messageId && this.service.view(row, member).canApprove) return { toast };
      return { toast, card: toFeishuRawCardUpdate(this.service.cardFor(row, member, 'submit')) };
    }
    if (draft.version !== action.version) {
      this.later(() => this.patchDraft(draft), draft);
      return { toast: { type: 'warning', content: '正在刷新原卡，请稍后在原卡重试' } };
    }
    if (draft.id.startsWith(REMINDER_DRAFT_PREFIX) && (action.kind === 'pick_date' || action.kind === 'pick_point')) {
      throw new ConflictException('请办理原提醒卡点，改选卡点请另开补卡申请');
    }
    if (action.kind === 'submit') {
      const pointId = draft.pointId || '';
      const point = draft.points.find(item => item.id === pointId);
      if (!point) throw new ConflictException('请先查询并选择卡点');
      const actualAt = resolveCardActualAt(action.actualAt, point.expectedAt);
      if (!actualAt) throw new BadRequestException('请填写完整的实际打卡日期和时间');
      const row = this.service.submit(member, {
        clientMutationId: token, pointId, workDate: draft.workDate, actualAt, reason: action.reason,
        evidenceIds: draft.evidenceIds, dingTalkTodo: action.dingTalkTodo,
        ...(action.dingTalkNative ? { dingTalkNative: true } : {}),
        ...(action.approverAccountId ? { approverAccountId: action.approverAccountId } : {}),
      }, draft.id);
      return { toast: { type: 'info', content: '补卡申请已受理' }, card: toFeishuRawCardUpdate(this.service.cardFor(row, member, 'submit')) };
    }
    if (action.kind === 'pick_date') {
      this.later(async () => {
        const points = await this.service.points(member, action.date);
        const saved = this.service.ledger.transaction(() => {
          const latest = this.service.ledger.draft(draft.id);
          if (!latest || latest.version !== draft.version || latest.submittedId) return;
          const next = { ...latest, workDate: action.date, pointId: points.length === 1 ? points[0].id : undefined,
            points, version: latest.version + 1 };
          this.service.ledger.saveDraft(next);
          return next;
        });
        if (saved) await this.patchDraft(saved, points.length ? undefined : '该工作日没有可补的卡点');
      }, draft);
    } else {
      const pointId = action.point;
      if (!draft.points.some(point => point.id === pointId)) throw new ConflictException('请选择本工作日有效卡点');
      const next = { ...draft, pointId, version: draft.version + 1 };
      this.service.ledger.transaction(() => {
        const latest = this.service.ledger.draft(draft.id);
        if (!latest || latest.version !== draft.version || latest.submittedId) throw new ConflictException('草稿已变化，请刷新原卡');
        this.service.ledger.saveDraft({ ...next, evidenceIds: latest.evidenceIds });
      });
      this.later(() => this.patchDraft(next), next);
    }
    return { toast: { type: 'info', content: '正在刷新补卡卡点' } };
  }
  async handleMessage(payload: unknown) {
    const root = object(payload);
    const event = object(root?.event) ?? root;
    const msg = object(event?.message);
    const sender = object(object(event?.sender)?.sender_id);
    const openId = sender?.open_id;
    if (typeof openId !== 'string' || !/^ou_[A-Za-z0-9_-]{3,120}$/u.test(openId) ||
        msg?.chat_type !== 'p2p' || object(event?.sender)?.sender_type !== 'user') return false;
    if (this.isEnabled() && msg.message_type === 'text' && typeof msg.content === 'string' && msg.content.length < 1000) {
      let text: unknown;
      try { text = JSON.parse(msg.content).text; } catch { return false; }
      if (typeof text !== 'string' || !CORRECTION_CHAT_COMMANDS.has(text.trim())) return false;
      if (typeof msg.message_id !== 'string' || !/^om_[\w-]+$/u.test(msg.message_id)) return false;
      const token = digest('chat:' + msg.message_id);
      try {
        await this.openDraft(openId, token, true);
      } catch (error) {
        if (!(error instanceof CorrectionMemberUnboundError)) throw error;
        await this.feishu.sendText(openId, '当前飞书账号未完成钉钉考勤绑定。请联系管理员核对本人账号，绑定后再发送「补卡」。本次未提交申请。', digest('correction-binding:' + token).slice(0, 40));
      }
      return true;
    }
    const parent = typeof msg.parent_id === 'string' ? msg.parent_id : undefined;
    // Explicit reply prevents consuming an image meant for a different workflow.
    if (!parent || msg.message_type !== 'image') return false;
    const current = this.service.ledger.draftByMessage(parent);
    if (!current) return false;
    if (!this.isEnabled() || current.owner.openId !== openId) return true;
    let person;
    try { person = this.service.feishuMember(openId); } catch { return true; }
    if (current.owner.accountId !== person.accountId || current.owner.dingId !== person.dingId) return true;
    const image = parsePurchaseReceiptImageMessage(payload);
    if (!image) return true;
    if (current.submittedId || current.expiresAt <= Date.now()) return true;
    if (current.evidenceIds.length >= 3) {
      await this.feishu.sendText(openId, '此补卡草稿最多三张举证图片，新图片未加入。', digest(`correction-image-limit:${image.messageId}`).slice(0, 40));
      return true;
    }
    const picture = await this.feishu.downloadImage(image.messageId, image.imageKey);
    const id = digest(`correction-image:${readEnv('FEISHU_APP_ID')}:${image.messageId}`);
    const saved = this.service.ledger.transaction(() => {
      const again = this.service.ledger.draft(current.id);
      if (!again || again.submittedId || again.messageId !== parent || again.evidenceIds.length >= 3) return again;
      this.service.ledger.stagePicture({ id, accountId: person.accountId, ...picture });
      if (!again.evidenceIds.includes(id)) again.evidenceIds.push(id);
      this.service.ledger.saveDraft(again);
      return again;
    });
    if (saved && !saved.submittedId) {
      // Updating a card with a form can clear text that the user is still typing.
      await this.feishu.sendText(openId, `补卡举证已收到 ${saved.evidenceIds.length} 张，请回原卡提交。`, digest(`correction-image-ack:${image.messageId}`).slice(0, 40));
    }
    return true;
  }
  private async openDraft(openId: string, token: string, fromPrivateMessage = false) {
    const member = this.service.feishuMember(openId);
    const requestedId = token.slice(0, 32) || randomUUID();
    const draft = this.service.ledger.transaction(() => {
      const active = this.service.ledger.activeDraft(member.accountId, REMINDER_DRAFT_PREFIX);
      if (active) return active;
      const id = requestedId;
      const existing = this.service.ledger.draft(id);
      if (existing) return existing;
      const row: CorrectionDraft = { id, owner: member, version: 1, expiresAt: Date.now() + DRAFT_TTL,
        workDate: '', points: [], evidenceIds: [] };
      this.service.ledger.saveDraft(row);
      return row;
    });
    if (draft.submittedId) return;
    if (draft.messageId) {
      if (!fromPrivateMessage) await this.patchDraft(draft);
      else if (draft.id !== requestedId) {
        await this.feishu.sendText(openId, '已有一张待填写的补卡申请卡，请在原卡继续填写。', digest('correction-draft-resume:' + token).slice(0, 40));
      }
      return;
    }
    return this.deliverDraft(draft);
  }
  private verifyReminderRecipient(member: CorrectionMember, hint: AttendanceCorrectionReminderHint) {
    if (attendanceCorrectionReminderFingerprint(member.openId, member.dingId) !== hint.recipientFingerprint) {
      throw new ForbiddenException('请由本人办理，原账号绑定变化时请重新打开补卡');
    }
  }
  private async openReminderDraft(openId: string, hint: AttendanceCorrectionReminderHint, id: string) {
    const inFlight = this.reminderOpens.get(id);
    if (inFlight) return inFlight;
    const pending = this.prepareReminderDraft(openId, hint, id);
    this.reminderOpens.set(id, pending);
    try { await pending; } finally { this.reminderOpens.delete(id); }
  }
  private async prepareReminderDraft(openId: string, hint: AttendanceCorrectionReminderHint, id: string) {
    const member = this.service.feishuMember(openId);
    this.verifyReminderRecipient(member, hint);
    const existing = this.service.ledger.draft(id);
    if (existing) {
      if (!sameDraftOwner(existing, member) || existing.submittedId || existing.messageId) return;
      const point = existing.points.find(candidate => candidate.id === existing.pointId);
      if (point && this.service.isReminderPointAlreadyInProgress(member, point)) {
        await this.reminderNotice(openId, id, 'covered', '该卡点已有补卡申请，请查看原单进度。');
        return;
      }
      return this.deliverDraft(existing);
    }
    let points: CorrectionPoint[];
    const punchDay = hint.expectedAt.slice(0, 10);
    const expectedEpoch = Date.parse(hint.expectedAt);
    const label = hint.direction === 'OnDuty' ? '上班卡' : '下班卡';
    const matchesPoint = (point: CorrectionPoint, workDate: string) => point.workDate === workDate &&
      point.label === label && punchEpoch(point.expectedAt) === expectedEpoch;
    let date = hint.workDate;
    try {
      points = await this.service.points(member, date, false, true);
      // A cross-midnight checkout may be keyed to either date in DingTalk.
      // An existing exact point, even ineligible, prevents a second lookup.
      if (punchDay !== date && !points.some(point => matchesPoint(point, date))) {
        date = punchDay;
        points = await this.service.points(member, date, false, true);
      }
    } catch {
      const current = this.service.feishuMember(openId);
      this.verifyReminderRecipient(current, hint);
      await this.reminderNotice(openId, id, 'read-failed', '暂时无法核对该卡点，请稍后重试，未提交补卡申请。');
      return;
    }
    const current = this.service.feishuMember(openId);
    this.verifyReminderRecipient(current, hint);
    const candidates = points.filter(point => matchesPoint(point, date));
    if (candidates.length !== 1 || candidates[0].eligibleForCorrection !== true) {
      await this.reminderNotice(openId, id, 'unavailable', '当前未找到唯一可补的对应卡点，请核对考勤或联系管理员，未提交补卡申请。');
      return;
    }
    const [point] = candidates;
    if (this.service.isReminderPointAlreadyInProgress(current, point)) {
      await this.reminderNotice(openId, id, 'covered', '该卡点已有补卡申请，请查看原单进度。');
      return;
    }
    const draft = this.service.ledger.transaction(() => {
      const previous = this.service.ledger.draft(id);
      if (previous) return previous;
      const row: CorrectionDraft = { id, owner: current, version: 1, expiresAt: Date.now() + DRAFT_TTL,
        workDate: point.workDate, pointId: point.id, points: [point], evidenceIds: [] };
      this.service.ledger.saveDraft(row);
      return row;
    });
    if (sameDraftOwner(draft, current) && !draft.messageId && !draft.submittedId) await this.deliverDraft(draft);
  }
  private async reminderNotice(openId: string, id: string, status: string, text: string) {
    await this.feishu.sendText(openId, text, digest('correction-reminder-notice:' + id + ':' + status).slice(0, 40));
  }
  private async deliverDraft(draft: CorrectionDraft) {
    const inFlight = this.draftDeliveries.get(draft.id);
    if (inFlight) return inFlight;
    const delivery = (async () => {
      // Include expiry for a reopened targeted draft, but keep prior IDs for
      // regular drafts and retries of an existing reminder card.
      const deliveryKey = 'correction-draft:' + draft.id + (draft.id.startsWith(REMINDER_DRAFT_PREFIX) ? ':' + draft.expiresAt : '');
      const messageId = await this.feishu.send(draft.owner.openId, this.draftCard(draft), digest(deliveryKey).slice(0, 40));
      this.service.ledger.transaction(() => {
        const stored = this.service.ledger.draft(draft.id);
        if (stored && stored.expiresAt === draft.expiresAt && !stored.messageId) this.service.ledger.saveDraft({ ...stored, messageId });
      });
    })();
    this.draftDeliveries.set(draft.id, delivery);
    try { await delivery; } finally { this.draftDeliveries.delete(draft.id); }
  }
  private draftCard(draft: CorrectionDraft, detail?: string) {
    const { now, days } = correctionDateRange();
    const dateOptions = Array.from({ length: draft.id.startsWith(REMINDER_DRAFT_PREFIX) ? 0 : days + 1 }, (_, index) => {
      const value = shanghaiDate(now - index * DAY_MS);
      return { value, label: value };
    });
    const selected = draft.points.find(point => point.id === draft.pointId);
    return buildAttendanceCorrectionDraftCard({
      draftId: draft.id, version: draft.version, date: draft.workDate || undefined, point: draft.pointId,
      pointLabel: selected?.label, expectedAt: selected?.expectedAt, dateOptions,
      quickDates: dateOptions.slice(0, 2).map((option, index) => ({ ...option, label: index ? '昨天' : '今天' })),
      pointOptions: draft.points.map(point => ({ value: point.id, label: `${point.label} · ${point.expectedAt}` })),
      evidenceCount: draft.evidenceIds.length, dingTalkTodoEnabled: this.service.isTodoEnabled(),
      dingTalkNativeEnabled: this.service.isOaEnabled?.(),
      approverChoices: selected ? this.service.approverChoices(draft.owner) : undefined,
      detail,
    });
  }
  private async patchDraft(draft: CorrectionDraft, detail?: string) {
    const previous = this.draftPatches.get(draft.id);
    const pending = (async () => {
      await previous?.catch(() => undefined);
      const current = this.service.ledger.draft(draft.id);
      if (current?.messageId && !current.submittedId && current.version === draft.version) {
        await this.feishu.patch(current.messageId, this.draftCard(current, detail));
        const submitted = this.service.ledger.draft(draft.id)?.submittedId;
        if (submitted) {
          const row = this.service.visible(submitted, current.owner);
          const activeApproval = row.cards[current.owner.openId]?.messageId === current.messageId && this.service.view(row, current.owner).canApprove;
          await this.feishu.patch(current.messageId, this.service.cardFor(row, current.owner, activeApproval ? undefined : 'submit'));
        }
      }
    })();
    this.draftPatches.set(draft.id, pending);
    try { await pending; }
    finally { if (this.draftPatches.get(draft.id) === pending) this.draftPatches.delete(draft.id); }
  }
  private later(action: () => Promise<void>, draft?: CorrectionDraft) {
    deferFeishuCardWork(action, () => {
      this.log.warn('补卡视图未更新，可在原私聊重新打开');
      const latest = draft ? this.service.ledger.draft(draft.id) : undefined;
      if (latest && !latest.submittedId) {
        void this.patchDraft(latest, '刚才未能刷新卡片，请在本卡重试。').catch(() => undefined);
      }
    });
  }
}

function sameDraftOwner(draft: CorrectionDraft, member: CorrectionMember) {
  return draft.owner.accountId === member.accountId && draft.owner.openId === member.openId && draft.owner.dingId === member.dingId;
}

function correctionDateRange() {
  const now = Date.now();
  const raw = Number(readEnv('ATTENDANCE_CORRECTION_LOOKBACK_DAYS') || 30);
  const days = Number.isSafeInteger(raw) && raw >= 1 && raw <= 31 ? raw : 30;
  return { now, days, today: shanghaiDate(now), floor: shanghaiDate(now - days * DAY_MS) };
}

function punchEpoch(value: string) {
  return Date.parse(/(?:Z|[+-]\d{2}:\d{2})$/u.test(value) ? value : value.replace(' ', 'T') + '+08:00');
}

export { buildAttendanceCorrectionEntryCard };
