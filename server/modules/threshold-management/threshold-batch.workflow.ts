import { BadRequestException, ConflictException, ForbiddenException, Logger } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { thresholdContentFingerprint } from '../../../shared/threshold-bitable';
import type { ThresholdAdjustment } from '../../../shared/threshold-adjustment.interface';
import type { InventoryOutboundApprovalGateway } from '../inventory-outbound-approval/inventory-outbound-approval.gateway';
import type { ThresholdStore } from './threshold.store';
import type { ThresholdSyncService } from './threshold-sync.service';
import type { ThresholdAdjustmentGateway } from './threshold-adjustment.gateway';
import { adjustmentFingerprint, type ThresholdAdjustmentEntry as Entry, type ThresholdAdjustmentStore, type ThresholdMessageReceipt as Receipt } from './threshold-adjustment.store';
import { THRESHOLD_BATCH_PAGE_SIZE, thresholdBatchCard, type ThresholdBatchAction as Action, type ThresholdBatchRole as Role, type ThresholdBatchView as View } from './threshold-batch.card';

const due = (a: ThresholdAdjustment) => a.state === 'awaiting_completion' && a.execution &&
  Date.parse(a.execution.nextReminderAt) <= Date.now();
const waiting = (a: ThresholdAdjustment) => a.state === 'routing' || a.state === 'pending';
const currentRound = (a: ThresholdAdjustment, r: Receipt) =>
  !!a.execution && r.round === a.execution.round && !a.execution.replies.some(reply => reply.messageId === r.messageId);

function resultManagers(a: ThresholdAdjustment) {
  const participants = new Set([a.applicant.openId, a.engineer.openId, ...a.stages.map(s => s.approver.openId)]);
  return a.managers.filter(m => !participants.has(m.openId));
}

// A decision can arrive while another recipient's message is being sent.
// A current cloud revision alone doesn't prove all recipients got their cards.
function missingReceipt(e: Entry) {
  const a = e.adjustment;
  if (waiting(a)) return a.stages.some(s => !s.decision && !e.messages.some(m =>
    m.kind === 'approval' && m.batchRole === s.role && m.openId === s.approver.openId));
  if (!e.messages.some(m => m.kind === 'approval_result' && m.openId === a.applicant.openId)) return true;
  if (due(a)) return !e.messages.some(m => m.kind === 'confirmation' && currentRound(a, m));
  return a.state === 'completed' && resultManagers(a).some(manager =>
    !e.messages.some(m => m.kind === 'result' && m.openId === manager.openId));
}

export function batchWorkDue(e: Entry): boolean {
  if (e.attempts >= 6 || (e.nextAttemptAt && e.nextAttemptAt > Date.now())) return false;
  const a = e.adjustment;
  return !!e.pendingBatchCard || a.syncState !== 'success' || a.revision !== e.cloudRevision ||
    ['routing', 'approved', 'confirmed', 'applying'].includes(a.state) ||
    missingReceipt(e);
}

function changed(e: Entry) {
  e.attempts = 0;
  e.nextAttemptAt = undefined;
  e.adjustment.revision++;
  e.adjustment.syncState = 'pending';
  if (e.adjustment.state !== 'conflict') e.adjustment.error = undefined;
}

// Receipts and routing → pending do not change what the approver sees.
// Preserve any older revisions still awaiting a real business update.
function advanceUnchangedCards(e: Entry) {
  for (const receipt of e.messages)
    if (receipt.patchedRevision === e.adjustment.revision - 1) receipt.patchedRevision++;
}

function messageScope(rows: Entry[], input: Pick<Action, 'role' | 'messageId' | 'actorOpenId'>) {
  const scoped = rows.flatMap(e => {
    const receipt = e.messages.find(m => m.messageId === input.messageId);
    if (!receipt) return [];
    const a = e.adjustment;
    const authorized = input.role === 'engineer'
      ? receipt.kind === 'confirmation' && a.engineer.openId === input.actorOpenId
      : input.role === 'viewer'
        ? (receipt.kind === 'result' || receipt.kind === 'approval_result')
        : receipt.kind === 'approval' && a.stages.some(s => s.role === input.role && s.approver.openId === input.actorOpenId);
    if (!authorized || receipt.batchRole !== input.role || receipt.openId !== input.actorOpenId)
      throw new ForbiddenException('人员、批次或原卡片不匹配');
    return [{ e, receipt }];
  });
  if (!scoped.length) throw new ForbiddenException('批次消息不存在或不属于本人');
  return scoped;
}
type Scope = ReturnType<typeof messageScope>;
function card(scope: Scope, role: Role, view: View = {}) {
  return thresholdBatchCard(scope.map(({e}) => e.adjustment), role, {
    ...view, inactiveIds: role === 'engineer' ? scope.filter(({e, receipt}) =>
      !currentRound(e.adjustment, receipt)).map(({e}) => e.adjustment.id) : [],
  });
}

function selected(scope: Scope, input: Action) {
  const start = input.page * THRESHOLD_BATCH_PAGE_SIZE;
  if (start >= scope.length) throw new BadRequestException('当前批次页码无效');
  if (!input.ids) return scope;
  const ids = new Set(input.ids);
  const rows = scope.slice(start, start + THRESHOLD_BATCH_PAGE_SIZE).filter(({e}) => ids.has(e.adjustment.id));
  if (!rows.length || rows.length !== input.ids.length) throw new ForbiddenException('选择项超出当前卡片明细范围');
  return rows;
}

/** One queued transaction covers exactly one recipient, original message, group and role. */
export class ThresholdBatchWorkflow {
  private readonly logger = new Logger(ThresholdBatchWorkflow.name);
  private readonly navigation = new Map<string, Promise<void>>();
  constructor(private readonly store: ThresholdAdjustmentStore, private readonly records: ThresholdStore,
    private readonly sync: ThresholdSyncService, private readonly gateway: ThresholdAdjustmentGateway,
    private readonly messages: InventoryOutboundApprovalGateway, private readonly stopped: () => boolean,
    private readonly kick: () => void) {}

  async stop() { await Promise.allSettled(this.navigation.values()); }

  async handle(input: Action) {
    const { groupId, messageId, role, action, actorOpenId, page } = input;
    if (['page', 'return', 'open_reject', 'detail', 'select'].includes(action)) {
      const scope = messageScope(this.store.group(groupId), input);
      selected(scope, input);
      const view: View = { page, select: input.select };
      if (action === 'detail') { view.detailId = input.ids![0]; view.detailPage = input.detailPage; }
      if (action === 'open_reject') {
        if (input.ids) view.rejectIds = input.ids;
        else view.rejectAll = true;
      }
      if (action === 'open_reject' || (view.select && action !== 'detail') || this.navigation.has(messageId)) {
        this.patchView(input, view);
        return { claimed: false, toast: '正在更新卡片' };
      }
      return { claimed: false, card: card(scope, role, view), toast: action === 'detail' ? '查看参数' : '已更新明细' };
    }
    if (role === 'viewer') throw new ForbiddenException('进度卡片不可操作');
    const eventId = 'ws_threshold_' + adjustmentFingerprint(input);
    const result = await this.store.changeGroup(groupId, rows => {
      const scope = messageScope(rows, input);
      const targets = selected(scope, input);
      const at = new Date().toISOString();
      let count = 0;
      for (const { e, receipt } of targets) {
        const a = e.adjustment;
        if (role === 'engineer') {
          if (action !== 'complete' && action !== 'not_completed') throw new ForbiddenException('无确认权限');
          if (!currentRound(a, receipt) || a.state !== 'awaiting_completion') continue;
          if (!due(a) || Date.parse(a.plannedAt) > Date.now()) throw new ConflictException('尚未到预计确认时间');
          const completed = action === 'complete';
          a.execution!.replies.push({ eventId, messageId, actor: { ...a.engineer }, completed, at });
          if (completed) a.state = 'confirmed';
          else {
            a.execution!.round++;
            a.execution!.nextReminderAt = new Date(Date.parse(at) + 86_400_000).toISOString();
          }
        } else {
          if (action !== 'approve' && action !== 'reject') throw new ForbiddenException('无审批权限');
          const stage = a.stages.find(s => s.role === role)!;
          if (stage.decision || !waiting(a)) continue;
          if (a.applicant.openId === actorOpenId) throw new ForbiddenException('申请人不能审批本人申请');
          const reason = input.reason?.trim() || '';
          if (action === 'reject' && (!reason || reason.length > 500)) throw new BadRequestException('请填写1–500字驳回原因');
          stage.decision = { actor: { ...stage.approver }, action, at, eventId, messageId, reason };
          a.state = action === 'reject' ? 'rejected' : a.stages.every(s => s.decision?.action === 'approve') ? 'approved' : 'pending';
        }
        changed(e);
        count++;
      }
      return { count, scope };
    }, true);
    if (result.count) setImmediate(this.kick);
    if (this.navigation.has(messageId)) this.patchView(input, { page });
    const verb = action === 'reject' ? '已驳回' : action === 'complete' ? '已确认完成' :
      action === 'not_completed' ? '已登记未完成' : '已同意';
    return { claimed: result.count > 0, card: card(result.scope, role, { page }),
      toast: result.count ? verb + ' ' + result.count + ' 项' : '本次选择已处理' };
  }

  /** Feishu forms are delivered through PATCH, never as a synchronous form callback. */
  private patchView(input: Action, view: View) {
    const { messageId, groupId, role } = input;
    const previous = this.navigation.get(messageId);
    const next = (previous || Promise.resolve()).then(() => new Promise<void>(resolve => setImmediate(resolve)))
      .then(async () => {
        if (this.navigation.get(messageId) !== next || this.stopped()) return;
        const scope = messageScope(this.store.group(groupId), input);
        await this.messages.patchInteractiveCard(messageId, card(scope, role, view));
      }).catch(() => this.logger.warn('阈值批次表单切换失败，原卡片可以重试'))
      .finally(() => { if (this.navigation.get(messageId) === next) this.navigation.delete(messageId); });
    this.navigation.set(messageId, next);
  }

  async process(groupId: string, owner: string) {
    const claimed = await this.store.changeGroup(groupId, rows => {
      if (!rows.some(batchWorkDue) || rows.some(e => e.lease && e.lease.until >= Date.now())) return false;
      for (const e of rows) {
        e.lease = { owner, until: Date.now() + 180000 };
        const a = e.adjustment;
        if (a.state === 'approved') {
          a.state = 'awaiting_completion';
          a.execution = { round: 1, nextReminderAt: a.plannedAt, replies: [] };
          changed(e);
        } else if (a.state === 'confirmed') {
          a.state = 'applying';
          changed(e);
        }
      }
      return true;
    });
    if (!claimed) return;
    let error: unknown;
    try {
      const rows = this.store.group(groupId);
      const applying = rows.filter(e => e.adjustment.state === 'applying' && batchWorkDue(e));
      if (applying.length) await this.apply(groupId, owner, applying);
      if (rows.some(e => !e.cloudRecordId)) await this.persist(groupId, owner);
      await this.deliver(groupId, owner);
      await this.refresh(groupId, owner);
      await this.persist(groupId, owner);
    } catch (cause) {
      error = cause;
      this.logger.warn('阈值批次同步未完成，保留当前申请和原卡片回执');
    } finally {
      await this.store.changeGroup(groupId, rows => {
        for (const e of rows) {
          if (e.lease?.owner !== owner) continue;
          e.lease = undefined;
          if (!error && e.adjustment.syncState === 'success' && e.cloudRevision === e.adjustment.revision) {
            e.attempts = 0;
            e.nextAttemptAt = undefined;
          } else if (error && batchWorkDue(e)) {
            e.attempts++;
            e.nextAttemptAt = Date.now() + Math.min(60000, 2000 * 2 ** e.attempts);
            e.adjustment.error = '批次同步失败，已保留办理结果，请核对同步状态';
            e.adjustment.syncState = 'error';
            e.adjustment.revision++;
          }
        }
      });
    }
  }

  private update<T>(groupId: string, owner: string, change: (rows: Entry[]) => T) {
    return this.store.changeGroup(groupId, rows => {
      if (this.stopped() || !rows.every(e => e.lease?.owner === owner && e.lease.until >= Date.now()))
        throw new ConflictException('批次同步已暂停或已由其他进程接管');
      return change(rows);
    });
  }

  private async apply(groupId: string, owner: string, entries: Entry[]) {
    const results = this.records.mutateApprovedBatch(entries.map(({ adjustment: a }) => {
      if (!a.stages.every(s => s.decision?.action === 'approve') || !a.execution?.replies.some(r => r.completed))
        throw new ConflictException('缺少审批或工程师确认凭据');
      return { operation: 'update', id: a.before.id, clientMutationId: 'approved-' + a.id,
        expectedVersion: a.before.version, expectedContent: thresholdContentFingerprint(a.before),
        record: { ...a.before, value: a.value } };
    }));
    // Existing commands return their current receipt from the same locked read.
    if (results.some(row => 'result' in row && row.result.sync?.state === 'pending')) this.sync.kick();
    await this.update(groupId, owner, rows => {
      for (const [i, entry] of entries.entries()) {
        const e = rows[entry.adjustment.batch!.index];
        const a = e.adjustment, result = results[i];
        const sync = 'result' in result ? result.result.sync : undefined;
        if (('error' in result && result.error instanceof ConflictException) || sync?.state === 'cancelled') {
          a.state = 'conflict';
          a.error = '原阈值已变化，本项未生效，请重新申请';
          changed(e);
        } else if ('error' in result || sync?.state === 'error') {
          a.error = 'error' in result ? result.error.message : sync!.error || '设备参数同步失败';
          a.syncState = 'error';
          a.revision++;
          e.attempts = 6;
        } else if (!result.result.sync || sync?.state === 'success') {
          a.appliedRecord = result.result.record!;
          a.state = 'completed';
          changed(e);
        }
      }
    });
  }

  private async persist(groupId: string, owner: string) {
    const dirty = this.store.group(groupId).filter(e => !e.cloudRecordId || e.cloudRevision !== e.adjustment.revision);
    if (!dirty.length) return;
    const ids = await this.gateway.syncBatch(dirty);
    await this.update(groupId, owner, rows => {
      dirty.forEach((row, i) => {
        const current = rows[row.adjustment.batch!.index];
        current.cloudRecordId = ids[i];
        current.cloudRevision = row.adjustment.revision;
      });
    });
  }

  private async deliver(groupId: string, owner: string) {
    let rows = this.store.group(groupId);
    // Resume exactly the pre-crash selection, even if more items became due meanwhile.
    const pending = rows.find(e => e.pendingBatchCard)?.pendingBatchCard;
    if (pending) {
      const original = rows.filter(e => e.pendingBatchCard?.uuid === pending.uuid);
      await this.send(original, owner, pending.kind, pending.kind === 'confirmation' ? 'engineer' : 'viewer', pending.openId);
      rows = this.store.group(groupId);
    }
    const first = rows[0].adjustment;
    for (const stage of first.stages) {
      if (rows.some(e => waiting(e.adjustment) && !e.adjustment.stages.find(s => s.role === stage.role)?.decision &&
        !e.messages.some(m => m.kind === 'approval' && m.batchRole === stage.role))) {
        await this.send(rows, owner, 'approval', stage.role, stage.approver.openId);
        rows = this.store.group(groupId);
      }
    }
    if (rows.some(e => e.adjustment.state === 'routing')) {
      await this.update(groupId, owner, current => {
        for (const e of current) if (e.adjustment.state === 'routing') {
          const recovered = e.adjustment.syncState === 'error';
          e.adjustment.state = 'pending';
          changed(e);
          if (!recovered) advanceUnchangedCards(e);
        }
      });
    }
    rows = this.store.group(groupId);
    if (rows.some(e => !waiting(e.adjustment)) && rows.some(e => !e.messages.some(m => m.kind === 'approval_result'))) {
      await this.send(rows, owner, 'approval_result', 'viewer', first.applicant.openId);
      rows = this.store.group(groupId);
    }
    const confirmations = rows.filter(e => due(e.adjustment) && !e.messages.some(m => m.kind === 'confirmation' && currentRound(e.adjustment, m)));
    if (confirmations.length) await this.send(confirmations, owner, 'confirmation', 'engineer', first.engineer.openId);
    // Sync finishes per item. Send one manager result for the completed subset
    // once its siblings settle, not one notification per individual write.
    if (rows.some(e => e.adjustment.state === 'applying' && e.attempts < 6)) return;
    for (const manager of resultManagers(first)) {
      const finished = rows.filter(e => e.adjustment.state === 'completed' &&
        !e.messages.some(m => m.kind === 'result' && m.openId === manager.openId));
      if (finished.length) await this.send(finished, owner, 'result', 'viewer', manager.openId);
    }
  }

  private async send(rows: Entry[], owner: string, kind: Receipt['kind'], role: Role, openId: string) {
    if (this.stopped()) throw new ConflictException('服务正在关闭');
    if (rows.every(e => e.messages.some(m => m.kind === kind && m.openId === openId && m.batchRole === role &&
      (role !== 'engineer' || m.round === e.adjustment.execution?.round)))) return;
    const groupId = rows[0].adjustment.batch!.groupId;
    const key = JSON.stringify([groupId, kind, role, openId, rows.map(e => [e.adjustment.id, role === 'engineer' ? e.adjustment.execution!.round : 0])]);
    const hash = createHash('sha256').update(key).digest('hex');
    const uuid = [hash.slice(0,8), hash.slice(8,12), '4' + hash.slice(13,16), '8' + hash.slice(17,20), hash.slice(20,32)].join('-');
    if (kind === 'confirmation' || kind === 'result') {
      await this.update(groupId, owner, current => {
        if (current.some(e => e.pendingBatchCard && e.pendingBatchCard.uuid !== uuid))
          throw new ConflictException('已保留待发卡片，不能改变本次发送范围');
        for (const sent of rows)
          current[sent.adjustment.batch!.index].pendingBatchCard = { kind, openId, uuid };
      });
    }
    const messageId = await this.messages.sendInteractiveCard(openId, thresholdBatchCard(rows.map(e => e.adjustment), role), uuid);
    await this.update(groupId, owner, current => {
      for (const sent of rows) {
        const e = current[sent.adjustment.batch!.index];
        if (e.pendingBatchCard?.uuid === uuid) delete e.pendingBatchCard;
        if (e.messages.some(m => m.uuid === uuid)) continue;
        if (e.messages.some(m => m.messageId === messageId)) throw new ConflictException('批次消息回执重复');
        e.messages.push({ kind, openId, batchRole: role, uuid, messageId, patchedRevision: sent.adjustment.revision,
          ...(role === 'engineer' ? { round: sent.adjustment.execution!.round } : {}) });
        e.adjustment.revision++;
        if (e.adjustment.syncState !== 'error') advanceUnchangedCards(e);
        e.adjustment.syncState = 'pending';
      }
    });
  }

  private async refresh(groupId: string, owner: string) {
    const rows = this.store.group(groupId);
    const patches = new Map(rows.flatMap(e => e.messages.filter(m => m.patchedRevision < e.adjustment.revision)
      .map(m => [m.messageId, m] as const)));
    for (const receipt of patches.values()) {
      const { messageId, openId: actorOpenId, batchRole } = receipt;
      const role = batchRole!;
      await this.navigation.get(messageId);
      const scope = messageScope(this.store.group(groupId), { role, actorOpenId, messageId });
      // Render the recovered state on this PATCH, without committing it on failure.
      for (const {e} of scope) if (e.attempts < 6 && e.adjustment.state !== 'applying' && !missingReceipt(e))
        e.adjustment.syncState = 'success';
      await this.messages.patchInteractiveCard(messageId, card(scope, role));
    }
    await this.update(groupId, owner, current => {
      for (const e of current) {
        const processed = rows[e.adjustment.batch!.index];
        if (e.adjustment.revision !== processed.adjustment.revision) continue;
        if (missingReceipt(e)) continue;
        if (e.adjustment.syncState !== 'success' && e.adjustment.state !== 'applying' && e.attempts < 6) {
          if (e.adjustment.state !== 'conflict') e.adjustment.error = undefined;
          e.adjustment.syncState = 'success';
          e.adjustment.revision++;
          advanceUnchangedCards(e);
        }
        for (const m of e.messages) if (patches.has(m.messageId)) m.patchedRevision = e.adjustment.revision;
      }
    });
  }
}
