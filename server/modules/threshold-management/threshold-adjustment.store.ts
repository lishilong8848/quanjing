import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readFileSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { lockApprovalLedger, readApprovalLedger, writeApprovalLedger } from '../../common/approval-ledger-io';
import { FairOperationQueue } from '../../common/fair-operation-queue';
import { THRESHOLD_BATCH_LIMIT } from '../../../shared/threshold-adjustment.interface';
import type {
  ThresholdAdjustment,
  ThresholdApprovalRole,
} from '../../../shared/threshold-adjustment.interface';

export interface ThresholdMessageReceipt {
  openId: string;
  messageId: string;
  uuid: string;
  kind: 'approval' | 'approval_result' | 'confirmation' | 'result';
  patchedRevision: number;
  round?: number;
  batchRole?: ThresholdApprovalRole | 'engineer' | 'viewer';
}
export interface ThresholdAdjustmentEntry {
  adjustment: ThresholdAdjustment;
  fingerprint: string;
  actorId: string;
  cloudRecordId?: string;
  cloudRevision: number;
  messages: ThresholdMessageReceipt[];
  lease?: { owner: string; until: number };
  attempts: number;
  nextAttemptAt?: number;
  batchOrder?: number;
  batchTotal?: number;
  pendingBatchCard?: { kind: 'confirmation' | 'result'; openId: string; uuid: string };
}
interface Ledger {
  schema: 1;
  entries: Record<string, ThresholdAdjustmentEntry>;
}
const clone = <T>(value: T): T => structuredClone(value);
export const adjustmentFingerprint = (value: unknown) =>
  createHash('sha256').update(JSON.stringify(value)).digest('hex');
export class ThresholdAdjustmentStore {
  readonly path: string;
  private persisted = false;
  private verifiedRead?: { raw: string; ledger: Ledger };
  private readonly mutations = new FairOperationQueue();
  constructor(path: string) {
    this.path = resolve(path);
  }
  list() {
    return Object.values(this.read().entries).map(clone);
  }
  get(id: string) {
    return clone(this.read().entries[id]);
  }
  existingBatch(batchId: string, actorId: string, fingerprint: string) {
    return previousBatch(this.read(), batchId, actorId, fingerprint);
  }
  reserveBatch(entries: ThresholdAdjustmentEntry[]) {
    return this.transaction(ledger => {
      const first = entries[0];
      const batch = first?.adjustment.batch;
      if (!batch || !entries.length || entries.length > THRESHOLD_BATCH_LIMIT)
        throw new BadRequestException('阈值批次无效');
      const prior = previousBatch(ledger, batch.id, first.actorId, first.fingerprint);
      if (prior) return prior;
      const active = new Set(Object.values(ledger.entries)
        .filter(e => !['completed', 'rejected', 'conflict'].includes(e.adjustment.state))
        .map(e => e.adjustment.before.id));
      const keys = new Set(Object.values(ledger.entries).map(e => e.adjustment.clientMutationId));
      for (const entry of entries) {
        const a = entry.adjustment;
        if (keys.has(a.clientMutationId) || ledger.entries[a.id] || active.has(a.before.id))
          throw new ConflictException(`${a.before.building} ${a.before.parameter} 已有未完成申请或重复提交，本批未写入`);
        active.add(a.before.id);
        keys.add(a.clientMutationId);
        ledger.entries[a.id] = clone(entry);
      }
      return clone(entries);
    }, true);
  }
  group(groupId: string) {
    return clone(batchGroup(this.read(), groupId));
  }
  changeGroup<T>(groupId: string, change: (entries: ThresholdAdjustmentEntry[]) => T, interactive = false) {
    return this.transaction(ledger => change(batchGroup(ledger, groupId)), interactive);
  }
  reserve(entry: ThresholdAdjustmentEntry) {
    return this.transaction((ledger) => {
      const previous = Object.values(ledger.entries).find(
        (e) =>
          e.adjustment.clientMutationId === entry.adjustment.clientMutationId,
      );
      if (previous) {
        if (
          previous.fingerprint !== entry.fingerprint ||
          previous.actorId !== entry.actorId
        )
          throw new ConflictException('提交标识已用于其他申请');
        return clone(previous);
      }
      if (
        Object.values(ledger.entries).some(
          (e) =>
            e.adjustment.before.id === entry.adjustment.before.id &&
            !['completed', 'rejected', 'conflict'].includes(e.adjustment.state),
        )
      )
        throw new ConflictException('该阈值已有未完成申请');
      ledger.entries[entry.adjustment.id] = clone(entry);
      return clone(entry);
    });
  }
  change(id: string, change: (entry: ThresholdAdjustmentEntry) => void, cardAction = false) {
    return this.transaction((ledger) => {
      const entry = ledger.entries[id];
      if (!entry) {
        if (cardAction) throw new ForbiddenException('人员、审批阶段或消息不匹配');
        throw new BadRequestException('阈值调整申请不存在');
      }
      change(entry);
      return clone(entry);
    }, cardAction);
  }
  async decide(input: {
    id: string;
    role: ThresholdApprovalRole;
    actorOpenId: string;
    messageId: string;
    eventId: string;
    action: 'approve' | 'reject';
    reason?: string;
  }) {
    let claimed = false;
    const entry = await this.change(input.id, (entry) => {
      const a = entry.adjustment;
      const stage = a.stages.find((s) => s.role === input.role);
      if (
        a.batch ||
        !stage ||
        stage.approver.openId !== input.actorOpenId ||
        !entry.messages.some(
          (m) =>
            m.kind === 'approval' &&
            m.openId === input.actorOpenId &&
            m.messageId === input.messageId,
        )
      )
        throw new ForbiddenException('人员、审批阶段或消息不匹配');
      const reason = input.reason?.trim() || '';
      if (input.action === 'reject' && (!reason || reason.length > 500))
        throw new BadRequestException('请填写1–500字驳回原因');
      if (
        !['approve', 'reject'].includes(input.action) ||
        (input.action === 'approve' && reason)
      )
        throw new BadRequestException('审批动作无效');
      if (stage.decision || !['pending', 'routing'].includes(a.state)) return;
      if (!/^ws_threshold_[a-f0-9]{64}$/.test(input.eventId))
        throw new BadRequestException('审批事件无效');
      stage.decision = {
        action: input.action,
        actor: clone(stage.approver),
        at: new Date().toISOString(),
        eventId: input.eventId,
        messageId: input.messageId,
        reason,
      };
      a.state =
        input.action === 'reject'
          ? 'rejected'
          : a.stages.every((s) => s.decision?.action === 'approve')
            ? 'approved'
            : 'pending';
      a.revision++;
      a.syncState = 'pending';
      a.error = undefined;
      entry.nextAttemptAt = undefined;
      entry.attempts = 0;
      claimed = true;
    }, true);
    return { entry, claimed };
  }
  recover(entry: ThresholdAdjustmentEntry) {
    return this.recoverMany([entry]);
  }
  async recoverMany(entries: ThresholdAdjustmentEntry[]) {
    if (!entries.length) return;
    for (const entry of entries) assertEntry(entry.adjustment?.id, entry);
    return this.transaction((ledger) => {
      for (const entry of entries) {
        const previous = ledger.entries[entry.adjustment.id];
        if (previous && (
          previous.fingerprint !== entry.fingerprint ||
          previous.actorId !== entry.actorId ||
          (previous.adjustment.revision === entry.adjustment.revision &&
            adjustmentFingerprint(previous.adjustment) !== adjustmentFingerprint(entry.adjustment))
        )) throw new ConflictException('阈值审批恢复证据冲突');
        if (!previous || entry.adjustment.revision > previous.adjustment.revision)
          ledger.entries[entry.adjustment.id] = { ...clone(entry), lease: undefined };
      }
    });
  }
  async confirm(input: {
    id: string;
    actorOpenId: string;
    messageId: string;
    eventId: string;
    completed: boolean;
  }) {
    let claimed = false;
    const entry = await this.change(input.id, (e) => {
      const a = e.adjustment,
        execution = a.execution;
      const receipt = e.messages.find(
        (m) =>
          m.messageId === input.messageId &&
          m.kind === 'confirmation' &&
          m.openId === input.actorOpenId,
      );
      if (a.batch || a.engineer.openId !== input.actorOpenId || !receipt || !execution)
        throw new ForbiddenException('当前人员或消息无调整确认权限');
      if (
        execution.replies.some((r) => r.messageId === input.messageId) ||
        a.state !== 'awaiting_completion' ||
        receipt.round !== execution.round
      )
        return;
      if (Date.parse(a.plannedAt) > Date.now())
        throw new ConflictException('尚未到预计调整时间');
      if (
        !/^ws_threshold_[a-f0-9]{64}$/.test(input.eventId) ||
        typeof input.completed !== 'boolean'
      )
        throw new BadRequestException('工程师确认事件无效');
      execution.replies.push({
        eventId: input.eventId,
        messageId: input.messageId,
        actor: clone(a.engineer),
        at: new Date().toISOString(),
        completed: input.completed,
      });
      if (input.completed) a.state = 'confirmed';
      else {
        execution.round++;
        execution.nextReminderAt = new Date(
          Date.now() + 86400000,
        ).toISOString();
      }
      a.revision++;
      a.syncState = 'pending';
      a.error = undefined;
      e.nextAttemptAt = undefined;
      e.attempts = 0;
      claimed = true;
    }, true);
    return { entry, claimed };
  }
  async claim(id: string, owner: string) {
    let claimed = false;
    await this.change(id, (e) => {
      if (
        (!e.lease || e.lease.until < Date.now()) &&
        (!e.nextAttemptAt || e.nextAttemptAt <= Date.now())
      ) {
        e.lease = { owner, until: Date.now() + 180000 };
        claimed = true;
      }
    });
    return claimed;
  }
  private read(): Ledger {
    try {
      this.assertPath(this.path);
      if (!existsSync(this.path)) {
        if (this.persisted) throw new Error('missing');
        return { schema: 1, entries: Object.create(null) };
      }
      this.persisted = true;
      if (lstatSync(this.path).size > 24 * 1024 * 1024) throw new Error('size');
      return this.parse(readFileSync(this.path, 'utf8'));
    } catch {
      throw new ServiceUnavailableException('阈值审批台账无效，原数据已保留');
    }
  }
  private parse(raw: string, forMutation = false): Ledger {
    // Compare the full current file. Public reads clone their results; a writer
    // takes ownership before it can mutate or throw, including on a failed save.
    const cached = this.verifiedRead;
    if (forMutation || cached?.raw !== raw) this.verifiedRead = undefined;
    if (cached?.raw === raw) return cached.ledger;
    const value = JSON.parse(raw) as Ledger;
    if (value.schema !== 1 || !value.entries || Array.isArray(value.entries))
      throw new Error('schema');
    for (const [id, e] of Object.entries(value.entries)) assertEntry(id, e);
    value.entries = Object.assign(Object.create(null), value.entries);
    if (!forMutation) this.verifiedRead = { raw, ledger: value };
    return value;
  }
  private async readForMutation(interactive: boolean) {
    try {
      const raw = await readApprovalLedger(this.path, 24 * 1024 * 1024, false, interactive);
      if (raw === undefined && !this.persisted) return { raw, ledger: { schema: 1 as const, entries: Object.create(null) } as Ledger };
      if (raw === undefined) throw new Error('missing');
      this.persisted = true;
      return { raw, ledger: this.parse(raw, true) };
    } catch {
      throw new ServiceUnavailableException('阈值审批台账无效，原数据已保留');
    }
  }
  private transaction<T>(change: (ledger: Ledger) => T, interactive = false): Promise<T> {
    return this.mutations.enqueue(async () => {
      this.assertPath(this.path);
      if (!existsSync(dirname(this.path))) await mkdir(dirname(this.path), { recursive: true });
      const release = await lockApprovalLedger(this.path + '.lock', path => this.assertPath(path), interactive);
      if (!release) throw new ConflictException('审批台账正在处理，请重试');
      try {
        const { raw, ledger } = await this.readForMutation(interactive);
        const result = change(ledger);
        const serialized = JSON.stringify(ledger);
        if (serialized === raw) return result;
        for (const [id, entry] of Object.entries(ledger.entries)) assertEntry(id, entry);
        const bytes = Buffer.from(serialized);
        if (bytes.length > 24 * 1024 * 1024)
          throw new ServiceUnavailableException('审批台账容量已满');
        await writeApprovalLedger(this.path, bytes, interactive);
        this.persisted = true;
        return result;
      } finally {
        await release();
      }
    }, interactive);
  }
  private assertPath(path: string) {
    if (path.slice(2).includes(':'))
      throw new ServiceUnavailableException('审批台账路径无效');
    for (let current = path; ; current = dirname(current)) {
      if (existsSync(current) && lstatSync(current).isSymbolicLink())
        throw new ServiceUnavailableException('审批台账不能使用链接路径');
      if (dirname(current) === current) break;
    }
  }
}
function previousBatch(ledger: Ledger, id: string, actorId: string, fingerprint: string) {
  const entries = Object.values(ledger.entries).filter(e => e.adjustment.batch?.id === id)
    .sort((a, b) => a.batchOrder! - b.batchOrder!);
  if (!entries.length) return undefined;
  if (entries.some((e, i) => e.actorId !== actorId || e.fingerprint !== fingerprint ||
    e.batchTotal !== entries.length || e.batchOrder !== i))
    throw new ConflictException('批次内容不一致或恢复不完整，请核对原批次');
  return clone(entries);
}

function batchGroup(ledger: Ledger, id: string) {
  const rows = Object.values(ledger.entries).filter(e => e.adjustment.batch?.groupId === id)
    .sort((a, b) => a.adjustment.batch!.index - b.adjustment.batch!.index);
  if (!rows.length) throw new ForbiddenException('审批批次与消息不匹配');
  const first = rows[0].adjustment;
  if (rows.some(({ adjustment: a }, i) =>
    a.batch!.size !== rows.length || a.batch!.index !== i || a.batch!.id !== first.batch!.id ||
    a.before.building !== first.before.building || a.before.profession !== first.before.profession ||
    a.engineer.openId !== first.engineer.openId || a.applicant.openId !== first.applicant.openId ||
    a.managers.length !== first.managers.length || a.managers.some(m => !first.managers.some(f => f.openId === m.openId)) ||
    a.plannedAt !== first.plannedAt || a.reason !== first.reason ||
    a.stages.some(s => !first.stages.some(f => f.role === s.role && f.approver.openId === s.approver.openId))))
    throw new ConflictException('审批批次不完整，请核对原批次');
  return rows;
}
function assertEntry(id: string, e: ThresholdAdjustmentEntry) {
  const a = e?.adjustment,
    person = (p: unknown) =>
      !!p &&
      typeof p === 'object' &&
      /^ou_[A-Za-z0-9_-]+$/.test((p as { openId: string }).openId) &&
      typeof (p as { name: string }).name === 'string';
  if (
    !a ||
    a.id !== id ||
    !/^ta-[a-f0-9-]{36}$/.test(id) ||
    !Number.isSafeInteger(a.revision) ||
    a.revision < 1 ||
    a.policyVersion !== 'threshold-dual-approval-v1' ||
    ![
      'routing',
      'pending',
      'approved',
      'awaiting_completion',
      'confirmed',
      'applying',
      'completed',
      'rejected',
      'conflict',
    ].includes(a.state) ||
    !['pending', 'success', 'error'].includes(a.syncState) ||
    !person(a.applicant) ||
    !person(a.engineer) ||
    !Array.isArray(a.managers) ||
    !a.managers.every(person) ||
    !a.before?.id ||
    typeof a.before.value !== 'string' ||
    typeof a.value !== 'string' ||
    typeof a.reason !== 'string' ||
    !Number.isFinite(Date.parse(a.plannedAt)) ||
    !/^threshold-[A-Za-z0-9_-]{8,140}$/.test(a.clientMutationId) ||
    !/^[a-f0-9]{64}$/.test(e.fingerprint) ||
    typeof e.actorId !== 'string' ||
    !e.actorId ||
    !Array.isArray(a.stages) ||
    a.stages.length !== 2 ||
    !a.stages.some((s) => s.role === 'building') ||
    !a.stages.some((s) => s.role === 'professional') ||
    !Array.isArray(e.messages) ||
    !Number.isSafeInteger(e.cloudRevision) ||
    e.cloudRevision < 0 ||
    !Number.isSafeInteger(e.attempts) ||
    e.attempts < 0
  )
    throw new ServiceUnavailableException('阈值审批恢复数据无效');
  if (a.batch && (!/^tb-[a-f0-9]{64}$/.test(a.batch.id) || !/^tg-[a-f0-9-]{36}$/.test(a.batch.groupId) ||
    !Number.isInteger(a.batch.index) || !Number.isInteger(a.batch.size) || a.batch.index < 0 ||
    a.batch.size > THRESHOLD_BATCH_LIMIT || a.batch.index >= a.batch.size ||
    !Number.isInteger(e.batchOrder) || !Number.isInteger(e.batchTotal) || e.batchTotal! > THRESHOLD_BATCH_LIMIT ||
    e.batchOrder! < 0 || e.batchOrder! >= e.batchTotal! || e.batchTotal! < a.batch.size))
    throw new ServiceUnavailableException('阈值审批批次信息无效');
  if (e.pendingBatchCard && (!a.batch || !/^[a-f0-9-]{36}$/.test(e.pendingBatchCard.uuid) ||
    (e.pendingBatchCard.kind === 'confirmation' ? e.pendingBatchCard.openId !== a.engineer.openId || !a.execution :
      e.pendingBatchCard.kind !== 'result' || !a.managers.some(m => m.openId === e.pendingBatchCard!.openId))))
    throw new ServiceUnavailableException('阈值批次待发消息无效');
  for (const s of a.stages)
    if (
      !person(s.approver) ||
      (s.decision &&
        (s.decision.actor.openId !== s.approver.openId ||
          !['approve', 'reject'].includes(s.decision.action) ||
          !Number.isFinite(Date.parse(s.decision.at)) ||
          !/^ws_threshold_[a-f0-9]{64}$/.test(s.decision.eventId)))
    )
      throw new ServiceUnavailableException('阈值审批决议无效');
  if (
    [
      'approved',
      'awaiting_completion',
      'confirmed',
      'applying',
      'completed',
    ].includes(a.state) &&
    !a.stages.every((s) => s.decision?.action === 'approve')
  )
    throw new ServiceUnavailableException('阈值审批缺少双审批证据');
  if (
    a.execution &&
    (!Number.isSafeInteger(a.execution.round) ||
      a.execution.round < 1 ||
      !Number.isFinite(Date.parse(a.execution.nextReminderAt)) ||
      !Array.isArray(a.execution.replies) ||
      !a.execution.replies.every(
        (r) =>
          r.actor.openId === a.engineer.openId &&
          typeof r.completed === 'boolean' &&
          Number.isFinite(Date.parse(r.at)),
      ))
  )
    throw new ServiceUnavailableException('工程师确认回执无效');
  if (
    ['confirmed', 'applying', 'completed'].includes(a.state) &&
    !a.execution?.replies.some((r) => r.completed)
  )
    throw new ServiceUnavailableException('阈值调整缺少完成确认');
  if (
    e.messages.some(
      (m) =>
        !person({ openId: m.openId, name: '' }) ||
        !m.messageId ||
        (a.batch && (m.kind === 'approval' ? !a.stages.some(s => s.role === m.batchRole && s.approver.openId === m.openId)
          : m.kind === 'confirmation' ? m.batchRole !== 'engineer' || m.openId !== a.engineer.openId || !m.round
          : m.batchRole !== 'viewer' || (m.kind === 'approval_result' ? m.openId !== a.applicant.openId :
            !a.managers.some(manager => manager.openId === m.openId)))) ||
        !['approval', 'approval_result', 'confirmation', 'result'].includes(
          m.kind,
        ) ||
        !Number.isSafeInteger(m.patchedRevision) ||
        m.patchedRevision < 1,
    )
  )
    throw new ServiceUnavailableException('阈值审批消息回执无效');
}
