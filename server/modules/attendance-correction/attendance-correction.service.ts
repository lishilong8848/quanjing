import { BadRequestException, ConflictException, ForbiddenException, Injectable, Logger, NotFoundException, OnModuleDestroy, OnModuleInit, Optional, ServiceUnavailableException } from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';
import type { AccessPrincipal } from '@shared/access-control.interface';
import { readEnv } from '../../common/config/external-services.config';
import { currentHotfixActivation, runHotfixInitialization, cancelHotfixInitialization } from '../../common/hotfix-runtime-activation';
import { AttendanceCorrectionStore, type AttendanceVerificationPhase, type CorrectionMember, type CorrectionPoint, type CorrectionRecord, type CorrectionStatus, type DeferredNativeProbe, type NativeScanSlice } from './attendance-correction.store';
import { parseCorrectionRouting, routingAccounts } from './attendance-correction-routing';
import { DingTalkCorrectionGateway, DingTalkCorrectionGatewayError, NativeApprovalListOverflow, type DingTalkNativeApproval } from './dingtalk-correction.gateway';
import { AttendanceCorrectionFeishu } from './attendance-correction.feishu';
import { buildAttendanceCorrectionApprovalCard, buildAttendanceCorrectionReceiptCard, buildAttendanceCorrectionStatusCard } from './attendance-correction.cards';
import { AccessConfigurationService } from '../../common/access/access-configuration.service';
import { assertFeishuBusinessIdentity } from '../../common/access/feishu-business-identity';
import { canUseOwnAttendanceCorrection } from '../../../shared/staff-self-service-access';
import { DingTalkApiBudgetError } from '../duty-schedule/dingtalk-api-budget';
import { CorrectionStream, type CorrectionEvent, type AttendancePunch } from './attendance-correction.stream';

const DAY = 86_400_000;
const MINUTE = 60_000;
const MANUAL_NATIVE_SYNC_INTERVAL = 20 * MINUTE;
const NATIVE_CURSOR_OVERLAP = 15 * MINUTE;
const NATIVE_PENDING_RECHECK = 6 * 60 * MINUTE;
const VERIFICATION_RETRY = [15_000, MINUTE, 3 * MINUTE, 5 * MINUTE] as const;
const NATIVE_VERIFICATION_LIMIT = VERIFICATION_RETRY.length + 1;
const ATTENDANCE_VERIFICATION_LIMIT = VERIFICATION_RETRY.length + 1;
const ATTENDANCE_REVIEW_DETAIL: Record<AttendanceVerificationPhase, string> = {
  validate: '无法核对钉钉卡点，未进入审批或写入考勤，请核对后重新申请',
  prewrite: '审批已通过，但写入前无法核对钉钉卡点，未提交补卡，请核对后重新申请',
  write: '钉钉补卡未回读确认，保留原申请核对，不会重复提交',
  prewithdraw: '撤销前无法核对本单考勤，未提交撤销，请核对原单',
  withdraw: '撤销结果待复核，不重复调用钉钉',
};
const KEY = /^[A-Za-z0-9._:-]{1,180}$/u;
const states = new Set(['completed', 'rejected', 'cancelled', 'invalid']);
const flag = (name: string) => /^(1|true|yes|on)$/iu.test(readEnv(name));
const prefix = 'ATTENDANCE_CORRECTION_';
const templateCode = () => readEnv(prefix + 'NATIVE_PROCESS_CODE');
const todoCode = () => readEnv(prefix + 'DINGTALK_TODO_PROCESS_CODE');
const oaCode = () => readEnv(prefix + 'OA_PROCESS_CODE');
const corp = () => readEnv(prefix + 'DINGTALK_CORP_ID');
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
export type CorrectionDecision = 'approve' | 'reject';
export class CorrectionMemberUnboundError extends ForbiddenException {
  constructor(channel: 'web' | 'feishu') {
    super(channel === 'web' ? '当前账号未开通补卡' : '当前飞书账号未开通补卡');
  }
}
export interface CorrectionSubmitBody {
  clientMutationId?: unknown; workDate?: unknown; pointId?: unknown; actualAt?: unknown;
  reason?: unknown; evidenceIds?: unknown; dingTalkTodo?: unknown; dingTalkNative?: unknown; approverAccountId?: unknown;
}
interface DecisionInput { clientMutationId?: unknown; revision?: unknown; decision?: unknown; reason?: unknown }
type Job = NonNullable<ReturnType<AttendanceCorrectionStore['claimNext']>>;

@Injectable()
export class AttendanceCorrectionService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(AttendanceCorrectionService.name);
  private timer?: ReturnType<typeof setInterval>;
  private running?: Promise<void>;
  private discovery?: Promise<void>;
  private stream?: CorrectionStream;
  private rerun = false;
  private wakeScheduled = false;
  private nativeDeadline = 0;
  private stopping = false;
  private directorySource?: string;
  private directoryCache: CorrectionMember[] = [];
  private routingCache?: { raw: string; members: CorrectionMember[]; policy: ReturnType<typeof parseCorrectionRouting>; accounts: Set<string> };

  constructor(
    readonly ledger: AttendanceCorrectionStore,
    private readonly ding: DingTalkCorrectionGateway,
    private readonly feishu: AttendanceCorrectionFeishu,
    @Optional() private readonly accessConfiguration?: AccessConfigurationService,
  ) {}
  isEnabled() { return flag(prefix + 'ENABLED'); }
  isFeishuEnabled() { return this.isEnabled() && flag(prefix + 'FEISHU_CARDS'); }
  isTodoEnabled() { return this.isEnabled() && flag(prefix + 'DINGTALK_TODO') && Boolean(todoCode() && this.portalBase()); }
  isNativeReadEnabled() { return this.isEnabled() && flag(prefix + 'NATIVE_READ') && Boolean(templateCode() && this.nativeSince()); }
  isNativeWriteEnabled() { return this.isNativeReadEnabled() && flag(prefix + 'NATIVE_APPROVAL'); }
  private streamEnabled() {
    return this.isEnabled() && flag(prefix + 'NATIVE_STREAM') && /^ding[\w-]{3,120}$/.test(corp());
  }
  isOaEnabled() {
    if (!this.streamEnabled() || !flag(prefix + 'OA_START') || !flag(prefix + 'WRITE_ATTENDANCE') ||
        !this.portalBase() || !/^PROC-[\w-]{4,150}$/.test(oaCode()) ||
        oaCode() === templateCode() || oaCode() === todoCode()) return false;
    try { return Boolean(this.ding.nativeApprovalListFingerprint(oaCode())); }
    catch { return false; }
  }
  onModuleInit() {
    if (!this.isEnabled()) return;
    void runHotfixInitialization(this, () => {
      if (this.stopping) return;
      this.timer = setInterval(() => this.wake(), 2_500);
      this.timer.unref?.();
      if (this.streamEnabled() && (this.isNativeReadEnabled() || this.isOaEnabled())) {
        this.stream = new CorrectionStream(this.ding, event => this.acceptEvent(event),
          (org,fp,entries) => this.acceptPunches(org,fp,entries),
          online => { this.ledger.journal.connected(online); if(online) this.onAttendanceEvent?.(); });
        this.stream.start();
      }
      this.wake();
    }).catch(() => this.logger.warn('补卡后台未启动'));
  }
  async onModuleDestroy() {
    this.stopping = true;
    this.stream?.stop();
    clearInterval(this.timer);
    await cancelHotfixInitialization(this);
    await Promise.all([this.running, this.discovery]);
  }
  wake() {
    if (!this.isEnabled() || !this.timer || this.stopping || this.wakeScheduled) return;
    if (this.running) { this.rerun = true; return; }
    this.wakeScheduled = true;
    setImmediate(() => {
      this.wakeScheduled = false;
      if (this.stopping || this.running || !currentHotfixActivation().isAcceptingNewWork()) return;
      this.running = this.drain().catch(() => this.logger.warn('补卡后台未能读取任务，将按原记录恢复'))
        .finally(() => {
          this.running = undefined;
          if (this.rerun) { this.rerun = false; this.wake(); }
        });
    });
  }
  async drain() {
    let i = 0;
    for (; i < 8 && !this.stopping; i++) {
      const job = this.ledger.claimNext();
      if (!job) break;
      try {
        const delay = await this.process(job);
        this.ledger.finish(job, delay);
      } catch (error) {
        this.ledger.finish(job, error instanceof DingTalkApiBudgetError
          ? Math.max(15 * MINUTE, error.retryAfterMs ?? 0)
          : Math.min(120_000, 3_000 * 2 ** Math.min(job.attempts, 6)));
        this.logger.warn(`补卡后台步骤待复核 ${job.kind} ${job.recordId}`);
      }
    }
    if (i === 8) this.wake();
    if (this.isNativeReadEnabled() && Date.now() >= this.nativeDeadline) this.launchNativeDiscovery(false);
  }
  async waitForNativeDiscovery() { await this.discovery; }

  private directory(): CorrectionMember[] {
    const raw = readEnv(prefix + 'MEMBERS_JSON');
    if (raw === this.directorySource) return this.directoryCache;
    let items: unknown;
    try { items = raw ? JSON.parse(raw) : []; } catch { throw new ServiceUnavailableException('补卡人员对照配置无效'); }
    if (!Array.isArray(items) || items.length > 10_000) throw new ServiceUnavailableException('补卡人员对照配置无效');
    const rows = items as CorrectionMember[];
    function valid(value: unknown) { return typeof value === 'string' && KEY.test(value); }
    if (rows.some(row => !row || !valid(row.accountId) || !/^ou_[A-Za-z0-9_-]{3,120}$/u.test(row.openId) || !valid(row.dingId) ||
      typeof row.name !== 'string' || !row.name.trim() || row.name.length > 80 || !Array.isArray(row.approvers) ||
      row.approvers.length > 8 || row.approvers.some(id => !valid(id) || id === row.accountId) ||
      (row.building !== undefined && (typeof row.building !== 'string' || row.building.length > 64)) ||
      (row.requiresEvidence !== undefined && typeof row.requiresEvidence !== 'boolean')) ||
      (['accountId', 'openId', 'dingId'] as const).some(key => new Set(rows.map(row => row[key])).size !== rows.length) ||
      rows.some(row => row.approvers.some(id => !rows.some(candidate => candidate.accountId === id)))) {
      throw new ServiceUnavailableException('补卡人员对照存在重复、无效身份或审核人映射');
    }
    this.directorySource = raw;
    this.directoryCache = rows;
    return rows;
  }
  private routing() {
    const raw = readEnv(prefix + 'APPROVER_ROUTING_JSON');
    const members = this.directory();
    if (this.routingCache?.raw !== raw || this.routingCache.members !== members) {
      const policy = parseCorrectionRouting(raw, members);
      this.routingCache = { raw, members, policy, accounts: policy ? routingAccounts(policy) : new Set() };
    }
    return this.routingCache;
  }
  private approverPool(member: CorrectionMember) {
    const directory = this.directory();
    const owner = directory.find(person => this.sameMember(member, person));
    if (!owner) throw new ForbiddenException('补卡人员绑定已变化，请重新登录');
    const { policy: config, accounts } = this.routing();
    const eligible = config ? accounts : new Set(owner.approvers);
    const options = directory.filter(person => eligible.has(person.accountId) &&
      (person.accountId !== owner.accountId || owner.accountId === config?.selfApprovalAccountId));
    let defaults = owner.approvers;
    if (config) {
      defaults = owner.accountId === config.selfApprovalAccountId ? [owner.accountId] :
        (Object.hasOwn(config.buildings, owner.building ?? '') ? config.buildings[owner.building!] : []);
    }
    let assigned = options.filter(person => defaults.includes(person.accountId));
    if (!assigned.length && config) assigned = options.filter(person => person.accountId === config.fallbackAccountId);
    return { defaults: assigned, options };
  }
  approverChoices(member: CorrectionMember) {
    const pool = this.approverPool(member);
    const choice = ({ accountId, name }: CorrectionMember) => ({ accountId, name });
    return { defaults: pool.defaults.map(choice), options: pool.options.map(choice) };
  }
  private actorAllowed(ownerDingId: string, actor: CorrectionMember) {
    const { policy: config, accounts } = this.routing();
    if (ownerDingId === actor.dingId && (!config?.selfApprovalAccountId || actor.accountId !== config.selfApprovalAccountId)) return false;
    if (!config) return true;
    return accounts.has(actor.accountId) &&
      this.directory().some(person => this.sameMember(person, actor));
  }
  principal(principal?: AccessPrincipal): CorrectionMember {
    if (!this.isEnabled()) throw new NotFoundException('补卡功能未开放');
    if (!canUseOwnAttendanceCorrection(principal)) {
      throw new ForbiddenException('请使用已绑定的本人账号办理补卡');
    }
    const members = this.directory();
    let person = members.find(item => item.accountId === principal.accountId);
    if (!person && principal.accountId.startsWith('local-external-')) {
      const aliasId = this.accessConfiguration?.verifiedPersonnelFeishuAccountId?.(principal, { forAttendanceCorrection: true });
      if (aliasId) person = members.find(item => item.accountId === aliasId);
    }
    if (!person) throw new CorrectionMemberUnboundError('web');
    return person;
  }
  feishuMember(openId: string): CorrectionMember {
    if (!this.isFeishuEnabled()) throw new NotFoundException('飞书补卡卡片未开放');
    assertFeishuBusinessIdentity(this.accessConfiguration, openId);
    const member = this.directory().find(item => item.openId === openId);
    if (!member) throw new CorrectionMemberUnboundError('feishu');
    return member;
  }
  canOfferAttendanceReminder(openId: string, dingId: string): boolean {
    if (!this.isFeishuEnabled() || !currentHotfixActivation().isAcceptingNewWork()) return false;
    try {
      return this.feishuMember(openId).dingId === dingId;
    } catch {
      // An unavailable or unconfirmed binding must never become a personal action.
      return false;
    }
  }
  isReminderPointAlreadyInProgress(member: CorrectionMember, point: CorrectionPoint): boolean {
    return Boolean(this.ledger.claimed(this.claimKey(member, point.workDate, point.id))) ||
      this.hasNativeConflict(member, point.workDate, point.id);
  }
  personalApprovals(principal: AccessPrincipal, expectedOpenId: string) {
    if (!this.isEnabled()) return [];
    const member = this.principal(principal);
    if (member.openId !== expectedOpenId) throw new ForbiddenException('补卡身份不一致');
    return this.ledger.list(member.accountId)
      .filter(record => this.canRead(record, member) && this.canDecide(record, member))
      .map(({ id, workDate, owner }) => ({ id, workDate, ownerOpenId: owner.openId }));
  }
  list(principal: AccessPrincipal | undefined, id?: string) {
    if (!this.isEnabled()) return { enabled: false, dingTalkTodoEnabled: false, records: [] };
    const member = this.principal(principal);
    const records = id ? [this.visible(id, member)] : this.ledger.list(member.accountId).filter(record => this.canRead(record, member));
    return { enabled: true, dingTalkTodoEnabled: this.isTodoEnabled(), dingTalkNativeEnabled: this.isOaEnabled(), evidenceRequired: Boolean(member.requiresEvidence),
      ...(!id && this.streamEnabled() ? { recentPunches:this.ledger.recentPunches(this.punchKey(member),this.punchSince()) } : {}),
      ...this.nativeSyncInfo(member), approverChoices: this.approverChoices(member), records: records.map(record => this.view(record, member)) };
  }
  requestNativeSync(member: CorrectionMember) {
    this.assertAccepting();
    if (!this.maySyncNative(member)) throw new ForbiddenException('当前人员不能同步钉钉补卡');
    const queued = this.launchNativeDiscovery(true);
    return { queued, ...this.nativeSyncInfo(member) };
  }
  private maySyncNative(member: CorrectionMember) {
    if (!this.isNativeReadEnabled()) return false;
    const { policy, accounts } = this.routing();
    if (policy) return accounts.has(member.accountId);
    return (this.directory().some(person => person.approvers.includes(member.accountId)) ||
      this.ledger.list(member.accountId).some(record => record.source === 'dingtalk' &&
        record.approvers.some(approver => this.sameMember(approver, member))));
  }
  private nativeSyncInfo(member: CorrectionMember) {
    if (!this.maySyncNative(member)) return { nativeSyncAvailable: false };
    const { started } = this.ledger.nativeScan(this.nativeScope());
    return {
      nativeSyncAvailable: true,
      nativeLastAttemptAt: started ? new Date(started).toISOString() : undefined,
      nativeNextManualAt: started ? new Date(started + MANUAL_NATIVE_SYNC_INTERVAL).toISOString() : undefined,
    };
  }
  visible(id: string, member: CorrectionMember) {
    const record = KEY.test(id) ? this.ledger.get(id) : undefined;
    if (!record || !this.canRead(record, member)) throw new NotFoundException('补卡记录不存在或不可查看');
    return record;
  }
  private sameMember(a: CorrectionMember, b: CorrectionMember) {
    return a.accountId === b.accountId && a.openId === b.openId && a.dingId === b.dingId;
  }
  private canRead(record: CorrectionRecord, member: CorrectionMember) {
    return (!isUnboundNativeOwner(record) && this.sameMember(record.owner, member)) ||
      record.approvers.some(row => this.sameMember(row, member));
  }
  private verifiedNativeApprover(member: CorrectionMember, discovery = false) {
    try { assertFeishuBusinessIdentity(this.accessConfiguration, member.openId); return true; }
    catch (error) {
      if (discovery && !(error instanceof ForbiddenException)) throw error;
      return false;
    }
  }
  private canDecide(record: CorrectionRecord, member: CorrectionMember) {
    if (record.status !== 'pending' || !this.actorAllowed(record.owner.dingId, member) ||
        !record.approvers.some(row => this.sameMember(row, member))) return false;
    if (record.source === 'panorama' && !record.dingTalkNative) return true;
    if (!this.isNativeWriteEnabled() || !record.actualAt ||
        record.nativeTasks?.filter(task => task.userId === member.dingId).length !== 1) return false;
    if (record.dingTalkNative) return this.isOaEnabled() && record.oaScope === this.oaScope() &&
      !!record.nativeId && !!this.oaActor(record, member.dingId);
    return !isUnboundNativeOwner(record) || this.verifiedNativeApprover(member);
  }
  view(record: CorrectionRecord, member: CorrectionMember) {
    const isMine = !isUnboundNativeOwner(record) && this.sameMember(record.owner, member);
    return {
      id: record.id, source: record.source, applicantName: record.owner.name, workDate: record.workDate,
      pointLabel: record.pointLabel, expectedAt: record.expectedAt, actualAt: record.actualAt, reason: record.reason,
      status: record.status, detail: record.detail, revision: record.revision, isMine, canApprove: Boolean(this.canDecide(record, member)),
      ...(record.dingTalkNative ? {dingTalkNative: true} : {}),
      canCancel: isMine && record.source === 'panorama' && !record.dingTalkNative && (record.status === 'pending' ||
        (record.status === 'completed' && record.effect === 'applied' && flag(prefix + 'WRITE_ATTENDANCE'))),
      originalUrl: record.source === 'dingtalk' || record.dingTalkNative ? safeDingUrl(record.originalUrl) : undefined,
      evidenceCount: record.evidenceIds.length,
      ...(record.source === 'dingtalk' && { nativeEvidenceCount: record.nativeEvidenceCount ?? null }),
    };
  }
  async points(member: CorrectionMember, workDate: unknown, fresh = false, includeIneligible = false): Promise<CorrectionPoint[]> {
    const date = checkWorkDate(workDate);
    const points = fresh ? await this.ding.listPunchPoints(member.dingId, date, { fresh: true }) :
      await this.ding.listPunchPoints(member.dingId, date);
    return points.filter(point => (includeIneligible || point.eligibleForCorrection === true) && point.workDate === date).map(point => ({
      id: String(point.punchId), label: point.checkType === 'OnDuty' ? '上班卡' : '下班卡',
      expectedAt: point.punchCheckTime, workDate: point.workDate,
      ...(includeIneligible ? { eligibleForCorrection: point.eligibleForCorrection === true } : {}),
    }));
  }
  submit(member: CorrectionMember, input: CorrectionSubmitBody, draftId?: string) {
    this.assertAccepting();
    const key = mutationKey(input.clientMutationId);
    const workDate = plainWorkDate(input.workDate);
    const pointId = input.pointId;
    if (typeof pointId !== 'string' || !KEY.test(pointId)) throw new BadRequestException('请选择有效补卡卡点');
    const actualAt = normalizeWallTime(input.actualAt);
    const dayAfter = shanghaiDate(Date.parse(`${workDate}T12:00:00+08:00`) + DAY);
    if (![workDate, dayAfter].includes(actualAt.slice(0, 10)) || Date.parse(actualAt) > Date.now()) {
      throw new BadRequestException('实际补卡时间须为已发生的本工作日或跨夜次日时间');
    }
    const reason = businessText(input.reason, '请填写补卡原因');
    // An old form may still post a channel. The server binds all new requests
    // to one OA instance, including retries from clients upgraded mid-draft.
    const sharedOa = flag(prefix + 'OA_START') || !!oaCode();
    const dingTalkTodo = !sharedOa && input.dingTalkTodo === true;
    if (input.dingTalkNative !== undefined && typeof input.dingTalkNative !== 'boolean')
      throw new BadRequestException('无效的补卡审批渠道');
    const native = sharedOa || input.dingTalkNative === true;
    const evidence = input.evidenceIds ?? [];
    if (!Array.isArray(evidence) || evidence.length > 3 || evidence.some(id => typeof id !== 'string' || !KEY.test(id))) {
      throw new BadRequestException('举证图片格式无效，最多三张');
    }
    const evidenceIds = [...new Set(evidence as string[])];
    const selected = input.approverAccountId;
    if (selected !== undefined && (typeof selected !== 'string' || !KEY.test(selected))) throw new BadRequestException('请选择有效的补卡审批人');
    const fingerprint = hash(JSON.stringify([workDate, pointId, actualAt, reason, evidenceIds, dingTalkTodo, draftId,
      ...(selected === undefined ? [] : [selected]), ...(native ? [{ native }] : [])]));
    const record = this.ledger.transaction(() => {
      const previous = this.ledger.lookupMutation(member.accountId, key, fingerprint);
      if (previous) return previous;
      checkWorkDate(workDate);
      if (dingTalkTodo && !this.isTodoEnabled()) throw new ServiceUnavailableException('钉钉补卡待办未开放');
      if (native && (dingTalkTodo || !this.isOaEnabled() || !this.isNativeWriteEnabled()))
        throw new ServiceUnavailableException('钉钉补卡审批暂不可用，未发起申请，请稍后重试');
      if (member.requiresEvidence && !evidenceIds.length) throw new BadRequestException('请先补充举证图片');
      const pool = this.approverPool(member);
      const approvers = selected === undefined ? pool.defaults : pool.options.filter(person => person.accountId === selected);
      if (selected !== undefined && !approvers.length) throw new ForbiddenException('所选人员没有这笔补卡的审批权限');
      if (!approvers.length) throw new ForbiddenException('当前申请人未配置可审批人员');
      const claimKey = this.claimKey(member, workDate, pointId);
      if (this.ledger.claimed(claimKey)) throw new ConflictException('同一个卡点已有待审或有效补卡，请查看原单');
      if (this.hasNativeConflict(member, workDate, pointId)) {
        throw new ConflictException('这个班次已存在钉钉原生补卡，请先核对原单');
      }
      const submittedDraft = draftId ? this.ledger.draft(draftId) : undefined;
      if (draftId && (!submittedDraft || submittedDraft.submittedId || !this.sameMember(submittedDraft.owner, member))) {
        throw new ConflictException('补卡草稿已提交或失效');
      }
      const stamp = new Date().toISOString();
      const next: CorrectionRecord = {
        id: randomUUID(), source: 'panorama', owner: member, approvers, revision: 1, status: 'validating',
        workDate, pointId, pointLabel: '正在核对卡点', expectedAt: '', actualAt, reason, evidenceIds,
        claimKey, dingTalkTodo, cards: {}, flowTasks: {}, createdAt: stamp, updatedAt: stamp,
        ...(native ? { dingTalkNative: true, oaScope: this.oaScope() } : {}),
      };
      if (submittedDraft?.messageId && !approvers.some(person => this.sameMember(member, person))) {
        next.cards[member.openId] = { messageId: submittedDraft.messageId, revision: 1 };
      }
      this.ledger.save(next);
      this.ledger.bindPictures(next);
      if (submittedDraft) this.ledger.saveDraft({ ...submittedDraft, submittedId: next.id });
      this.ledger.remember(member.accountId, key, fingerprint, next.id);
      this.ledger.enqueue(next.id, 'validate');
      return next;
    });
    this.wake();
    return record;
  }
  decide(member: CorrectionMember, id: string, input: DecisionInput, messageId?: string) {
    this.assertAccepting();
    const key = mutationKey(input.clientMutationId);
    const value = input.decision;
    if (value !== 'approve' && value !== 'reject') throw new BadRequestException('无效的补卡审批动作');
    if (value === 'approve' && input.reason) throw new BadRequestException('同意动作不接受驳回原因');
    const reason = value === 'reject' ? businessText(input.reason, '请填写驳回原因') : undefined;
    const fingerprint = hash(JSON.stringify([id, input.revision, value, reason, messageId]));
    const record = this.ledger.transaction(() => {
      const row = this.visible(id, member);
      if (messageId && row.cards[member.openId]?.messageId !== messageId) throw new ForbiddenException('请在原审批卡办理');
      if (!row.approvers.some(item => this.sameMember(item, member)) || !this.actorAllowed(row.owner.dingId, member)) throw new ForbiddenException('当前人员不是此申请的审批人');
      const replay = this.ledger.lookupMutation(member.accountId, key, fingerprint);
      if (replay) return replay;
      if (row.status !== 'pending') return row;
      if (input.revision !== row.revision) throw new ConflictException('待办已经变化，请刷新后再操作');
      if (!this.canDecide(row, member)) throw new ForbiddenException('当前没有可处理的原单待办');
      if (row.source === 'dingtalk' && this.ledger.ownerConflicts(row.owner.dingId,'panorama').some(other =>
        Boolean(other.claimKey) && sameWorkWindow(row, other.workDate, other.pointId))) {
        throw new ConflictException('同一班次已有全景补卡，请先核对两边的原申请');
      }
      const taskId = row.nativeTasks?.find(task => task.userId === member.dingId)?.taskId;
      row.decision = { value, actor: member, at: new Date().toISOString(), reason, taskId };
      if (row.source === 'dingtalk' || row.dingTalkNative) {
        row.status = 'processing';
        row.detail = '正在向钉钉确认审批结果，请勿重复提交';
      }
      else if (value === 'approve') row.status = 'approved_sync';
      else { row.status = 'rejected'; row.claimKey = undefined; row.detail = reason; }
      row.revision++;
      this.ledger.save(row);
      this.ledger.remember(member.accountId, key, fingerprint, id);
      this.queueStatus(row);
      if (row.source === 'dingtalk' || row.dingTalkNative) this.ledger.enqueue(id, 'native', row.revision);
      else {
        if (value === 'approve') this.ledger.enqueue(id, 'write', row.revision);
        if (row.dingTalkTodo) this.ledger.enqueue(id, 'flow', row.revision);
      }
      return row;
    });
    this.wake();
    return record;
  }
  cancel(member: CorrectionMember, id: string, input: DecisionInput) {
    this.assertAccepting();
    const key = mutationKey(input.clientMutationId);
    const fingerprint = hash(JSON.stringify([id, input.revision, 'cancel']));
    const record = this.ledger.transaction(() => {
      const row = this.visible(id, member);
      if (!this.sameMember(row.owner, member) || row.source !== 'panorama') throw new ForbiddenException('只能撤销本人的全景补卡单');
      const replay = this.ledger.lookupMutation(member.accountId, key, fingerprint);
      if (replay) return replay;
      if (row.status === 'cancelled') return row;
      if (input.revision !== row.revision || !this.view(row, member).canCancel) throw new ConflictException('当前补卡状态不能撤销');
      row.decision = { value: 'cancel', actor: member, at: new Date().toISOString() };
      if (row.status === 'completed') {
        row.status = 'processing'; row.detail = '撤销已受理，正在核对本单考勤回转';
        this.ledger.enqueue(id, 'cancel', row.revision + 1);
      } else { row.status = 'cancelled'; row.claimKey = undefined; }
      row.revision++;
      this.ledger.save(row);
      this.ledger.remember(member.accountId, key, fingerprint, id);
      this.queueStatus(row);
      if (row.dingTalkTodo) this.ledger.enqueue(id, 'flow', row.revision);
      return row;
    });
    this.wake();
    return record;
  }
  private assertAccepting() {
    if (!this.isEnabled() || !currentHotfixActivation().isAcceptingNewWork()) throw new ServiceUnavailableException('补卡暂不接受新请求');
  }
  private claimKey(member: CorrectionMember, date: string, point: string) {
    return hash(JSON.stringify([member.dingId, date, point]));
  }
  private hasNativeConflict(member: CorrectionMember, date: string, point: string) {
    return this.ledger.ownerConflicts(member.dingId,'dingtalk').some(row => sameWorkWindow(row,date,point));
  }
  private change(id: string, fn: (record: CorrectionRecord) => void) {
    return this.ledger.transaction(() => {
      const row = this.ledger.get(id);
      if (!row) return;
      fn(row);
      this.ledger.save(row);
      return row;
    });
  }
  private queueStatus(record: CorrectionRecord) {
    if (!this.isFeishuEnabled()) return;
    const now = Date.now();
    for (const recipient of [...record.approvers, record.owner]) {
      if (!recipient.openId) continue;
      // A slow applicant receipt must not hold up the actionable card.
      const first = record.status === 'pending' && recipient !== record.owner;
      this.ledger.enqueue(record.id, 'card', `${record.revision}:${recipient.openId}`, first ? now - 1 : now);
    }
  }
  private status(row: CorrectionRecord, status: CorrectionStatus, detail?: string) {
    row.status = status;
    row.detail = detail;
    row.revision++;
    if (status === 'rejected' || status === 'cancelled' || status === 'invalid') row.claimKey = undefined;
    this.queueStatus(row);
    if (row.dingTalkTodo && states.has(status)) this.ledger.enqueue(row.id, 'flow', row.revision);
  }
  private async process(job: Job): Promise<number | undefined> {
    if (job.kind === 'event') return this.receiveEvent(job);
    const row = this.ledger.get(job.recordId);
    if (!row) return;
    if (job.kind === 'validate' && row.status === 'validating') {
      let matching: CorrectionPoint[];
      try {
        matching = (await this.points(row.owner, row.workDate)).filter(item => item.id === row.pointId);
      } catch (error) {
        return this.retryAttendanceVerification(row, 'validate', error);
      }
      this.change(row.id, next => {
        if (next.status !== 'validating') return;
        next.attendanceVerification = undefined;
        if (matching.length !== 1 || !matchesPunchDate(next, matching[0])) {
          this.status(next, 'invalid', '该卡点不再可补，或实际补卡日期与班次不符');
        }
        else {
          Object.assign(next, { pointLabel: matching[0].label, expectedAt: matching[0].expectedAt });
          if (next.dingTalkNative) {
            // Create the native task before sending notifications. The first
            // card must already point at the assigned DingTalk instance.
            next.status = 'processing';
            next.detail = '正在发起钉钉原生审批';
            next.revision++;
            this.ledger.enqueue(next.id, 'oa-create');
            return;
          }
          this.status(next, 'pending');
          if (next.dingTalkTodo) this.ledger.enqueue(next.id, 'flow');
        }
      });
    }
    if (job.kind === 'oa-create' && row.dingTalkNative && row.status === 'processing' && !row.nativeId) {
      await this.startOa(row);
      return;
    }
    if (job.kind === 'oa-check' && this.awaitingOa(row)) {
      // Read the task once on creation. Allow for delayed task materialization,
      // then use Stream for changes and only a sparse safety check.
      const first = !row.nativeTasks?.length && job.attempts <= 3;
      const next = job.attempts < 4 ? NATIVE_PENDING_RECHECK : DAY;
      if (job.attempts === 1 && row.nativeTasks?.length) return next;
      try {
        const result = await this.checkOa(row, first ? 'start' : 'fallback');
        if (!result) return;
        return first && result === 'waiting' ? 2000 * job.attempts : next;
      }
      catch (error) {
        if (error instanceof DingTalkApiBudgetError) throw error;
        return first ? 3000 * job.attempts : next;
      }
    }
    if (job.kind === 'card' && this.isFeishuEnabled()) return this.syncCard(row, job.key.split(':').at(-1)!, job.attempts);
    if (job.kind === 'write' && row.status === 'approved_sync') return this.write(row);
    if (job.kind === 'cancel' && row.status === 'processing' && row.decision?.value === 'cancel') return this.withdraw(row);
    if (job.kind === 'native' && (row.source === 'dingtalk' || row.dingTalkNative) && row.status === 'processing')
      return this.executeNative(row);
    if (job.kind === 'flow' && row.source === 'panorama' && row.dingTalkTodo && this.isTodoEnabled()) return this.syncFlow(row);
    return;
  }
  private attendanceInput(row: CorrectionRecord) {
    return {
      userId: row.owner.dingId, approveId: row.id, punchId: row.pointId, workDate: row.workDate,
      punchCheckTime: row.expectedAt, userCheckTime: row.actualAt, url: this.webUrl(row.id),
    };
  }
  private async write(row: CorrectionRecord) {
    if (!row.effect && (!flag(prefix + 'WRITE_ATTENDANCE') || !this.portalBase())) return 30_000;
    const input = this.attendanceInput(row);
    if (!row.effect) {
      if (this.hasNativeConflict(row.owner, row.workDate, row.pointId)) {
        this.change(row.id, next => this.status(next, 'review', '班次存在钉钉原生补卡，未重复写入考勤'));
        return;
      }
      let stillEligible: boolean;
      try {
        stillEligible = (await this.points(row.owner, row.workDate, true)).some(point =>
          point.id === row.pointId && sameTime(point.expectedAt, row.expectedAt));
      } catch (error) {
        return this.retryAttendanceVerification(row, 'prewrite', error);
      }
      if (!stillEligible) {
        this.change(row.id, next => this.status(next, 'review', '钉钉卡点已变化或已有结果，未写入补卡'));
        return;
      }
      const canDispatch = () => flag(prefix+'WRITE_ATTENDANCE') && this.portalBase() && row.decision?.value === 'approve' &&
        (!row.dingTalkNative || (this.isOaEnabled() && row.oaScope === this.oaScope() && !!row.nativeId)) &&
        !this.hasNativeConflict(row.owner,row.workDate,row.pointId);
      let reserved = false;
      this.change(row.id, next => {
        if (next.status !== 'approved_sync' || next.revision !== row.revision || next.effect) return;
        if (!canDispatch()) {
          this.status(next,'review','补卡来源或卡点已变化，未写入钉钉考勤');
          return;
        }
        next.effect = 'sending'; next.attendanceVerification = undefined;
        reserved = true;
      });
      if (!reserved) return;
      try { await this.ding.writeApprovedCorrection(input, () => !!canDispatch()); } catch (error) {
        if (error instanceof DingTalkCorrectionGatewayError && error.outcome === 'not-written') {
          this.change(row.id, next => {
            next.effect = undefined;
            this.status(next, 'review', '钉钉未受理补卡写入，请核对卡点或应用权限');
          });
          return;
        }
        this.change(row.id, next => { next.effect = error instanceof DingTalkApiBudgetError ? undefined : 'unknown'; });
        if (error instanceof DingTalkApiBudgetError) throw error;
      }
    }
    let observed: 'applied' | 'not-observed';
    try {
      observed = await this.ding.verifyApprovedCorrection(input);
    } catch (error) {
      return this.retryAttendanceVerification(row, 'write', error);
    }
    if (observed === 'applied') {
      this.change(row.id, next => {
        next.effect = 'applied';
        next.attendanceVerification = undefined;
        this.status(next, 'completed', '已核对钉钉考勤记录');
      });
      return;
    }
    return this.retryAttendanceVerification(row, 'write');
  }
  private async withdraw(row: CorrectionRecord) {
    if (row.effect === 'applied') {
      if (!flag(prefix + 'WRITE_ATTENDANCE')) return 30_000;
      let before: 'applied' | 'not-observed';
      try {
        before = await this.ding.verifyApprovedCorrection(this.attendanceInput(row));
      } catch (error) {
        return this.retryAttendanceVerification(row, 'prewithdraw', error);
      }
      if (before !== 'applied') {
        this.change(row.id, next => this.status(next, 'review', '未核对到本单原补卡效果，未执行撤销'));
        return;
      }
      this.change(row.id, next => { next.effect = 'cancel_sending'; next.attendanceVerification = undefined; });
      try {
        await this.ding.cancelApprovedCorrection({ userId: row.owner.dingId, approveId: row.id });
        this.change(row.id, next => { next.effect = 'cancelled'; });
      } catch (error) {
        if (error instanceof DingTalkCorrectionGatewayError && error.outcome === 'not-written') {
          this.change(row.id, next => { next.effect = 'applied'; this.status(next, 'review', '钉钉未受理补卡撤销，请核对原因'); });
          return;
        }
        this.change(row.id, next => { next.effect = error instanceof DingTalkApiBudgetError ? 'applied' : 'cancel_unknown'; });
        if (error instanceof DingTalkApiBudgetError) throw error;
      }
    }
    const latest = this.ledger.get(row.id);
    if (!latest || latest.status !== 'processing') return;
    if (latest.effect !== 'cancelled' && latest.effect !== 'cancel_sending' && latest.effect !== 'cancel_unknown') {
      this.change(row.id, next => this.status(next, 'review', '无法核对本单撤销状态，请核对原单'));
      return;
    }
    let observed: 'applied' | 'not-observed';
    try {
      observed = await this.ding.verifyApprovedCorrection(this.attendanceInput(row));
    } catch (error) {
      return this.retryAttendanceVerification(row, 'withdraw', error);
    }
    // Absence alone is not proof of a possibly unacknowledged cancellation.
    if (observed === 'not-observed') {
      this.change(row.id, next => {
        next.attendanceVerification = undefined;
        if (latest.effect === 'cancelled') this.status(next, 'cancelled', '已撤销本单补卡');
        else this.status(next, 'review', '暂未查到本单补卡，但撤销回执未确认，请核对原单');
      });
      return;
    }
    return this.retryAttendanceVerification(row, 'withdraw');
  }
  private retryAttendanceVerification(row: CorrectionRecord, phase: AttendanceVerificationPhase, error?: unknown) {
    if (error instanceof DingTalkApiBudgetError) throw error;
    const current = this.change(row.id, next => {
      if (next.status !== row.status || next.revision !== row.revision) return;
      const attempts = (next.attendanceVerification?.phase === phase ? next.attendanceVerification.attempts : 0) + 1;
      next.attendanceVerification = { phase, attempts };
      if (attempts >= ATTENDANCE_VERIFICATION_LIMIT) {
        // A failed admission or pre-write lookup did not touch DingTalk attendance.
        if (phase === 'validate' || phase === 'prewrite') next.claimKey = undefined;
        this.status(next, 'review', ATTENDANCE_REVIEW_DETAIL[phase]);
      }
    });
    if (current?.status === row.status && current.revision === row.revision) {
      return verificationDelay(current.attendanceVerification?.attempts ?? 0);
    }
  }

  private portalBase() {
    const raw = readEnv(prefix + 'PORTAL_ORIGIN');
    try { const url = new URL(raw); return url.protocol === 'https:' && !url.username && !url.password && url.pathname === '/' && !url.search && !url.hash ? url.origin : ''; }
    catch { return ''; }
  }
  webUrl(id: string) { return `${this.portalBase()}/attendance-corrections?requestId=${encodeURIComponent(id)}`; }
  private nativeSince() {
    const raw = readEnv(prefix + 'NATIVE_SINCE');
    if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:Z|[+-]\d\d:\d\d)$/u.test(raw)) return 0;
    return Date.parse(raw) || 0;
  }

  private async syncCard(row: CorrectionRecord, openId: string, attempts: number) {
    if (!openId) return;
    const member = [row.owner, ...row.approvers].find(person => person.openId === openId);
    if (!member || !this.directory().some(item => this.sameMember(item, member))) return;
    try { assertFeishuBusinessIdentity(this.accessConfiguration, openId); }
    catch (error) {
      if (error instanceof ForbiddenException) return;
      throw error;
    }
    const assigned = row.cards[openId];
    if (assigned && assigned.revision >= row.revision) return;
    if (row.source === 'dingtalk' && !this.sameMember(row.owner, member) && !assigned &&
      !row.nativeTasks?.some(task => task.userId === member.dingId)) return;
    const card = this.cardFor(row, member);
    try {
      const msgId = assigned?.messageId || await this.feishu.send(openId, card, hash(`correction:card:${row.id}:${openId}`).slice(0, 40));
      if (assigned) await this.feishu.patch(msgId, card);
      this.change(row.id, next => {
        const prior = next.cards[openId];
        if (!prior || prior.revision <= row.revision) next.cards[openId] = { messageId: msgId, revision: row.revision };
        if (next.revision !== row.revision) this.ledger.enqueue(next.id, 'card', `late-${next.revision}-${row.revision}:${openId}`);
      });
    } catch {
      if (attempts < 12) return Math.min(120_000, 3_000 * attempts);
      this.logger.warn(`补卡卡片结果未更新 ${row.id}`);
    }
    return;
  }
  cardFor(row: CorrectionRecord, person: CorrectionMember, forceLocked?: 'submit' | 'approval') {
    const view = this.view(row, person);
    const titles: Record<CorrectionStatus, string> = {
      validating: '补卡已受理，正在核对卡点', pending: '待审批', processing: '已受理，正在同步',
      approved_sync: '已审批 · 考勤同步中', completed: row.source === 'dingtalk' ? '钉钉原单审批通过' : '补卡已生效', rejected: '补卡已驳回',
      cancelled: '补卡已撤销', review: '补卡结果待核对', invalid: '补卡未提交',
    };
    const detail = view.detail;
    const summary = { applicantName: row.owner.name, date: row.workDate, pointLabel: row.pointLabel, expectedAt: row.expectedAt,
      actualAt: row.actualAt, reason: row.reason, ...(row.source === 'dingtalk'
        ? { nativeEvidenceCount: row.nativeEvidenceCount ?? null } : { evidenceCount: row.evidenceIds.length }) };
    if (!forceLocked && view.canApprove) return buildAttendanceCorrectionApprovalCard({
      ...summary, draftId: row.id, version: row.revision,
      evidenceUrl: row.evidenceIds.length && this.portalBase() ? this.webUrl(row.id) : undefined,
      nativeOriginal: row.source === 'dingtalk', dingTalkNative: row.dingTalkNative, originalUrl: view.originalUrl,
    });
    if (!forceLocked && (row.source === 'dingtalk' || row.dingTalkNative) && (row.status === 'pending' || row.status === 'review') && view.originalUrl) {
      return buildAttendanceCorrectionStatusCard({ ...summary, status: titles[row.status], detail, originalUrl: view.originalUrl });
    }
    return buildAttendanceCorrectionReceiptCard({ ...summary, status: titles[row.status], detail,
      lockedAction: forceLocked ?? (this.sameMember(row.owner, person) ? 'submit' : 'approval') });
  }

  private oaScope() {
    const attendance = readEnv('DINGTALK_ATTENDANCE_CLIENT_ID', ['DINGTALK_ATTENDANCE_APP_KEY']);
    return hash(JSON.stringify([corp(), oaCode(), readEnv('DINGTALK_CORRECTION_WORKFLOW_CLIENT_ID') || attendance, attendance]));
  }
  private oaFields(row: CorrectionRecord) {
    return { '全景补卡单号': row.id, '工作日': row.workDate, '打卡点': row.pointLabel,
      '实际补卡时间': row.actualAt, '补卡原因': row.reason, '全景核对链接': this.webUrl(row.id) };
  }
  private async startOa(row: CorrectionRecord) {
    if (row.oaStarted || !this.isOaEnabled() || row.oaScope !== this.oaScope()) {
      this.change(row.id, next => this.status(next, 'review', '钉钉审批发起状态待核对，未重复发起'));
      return;
    }
    const permitted = () => {
      const owner = this.directory().find(m => this.sameMember(row.owner,m));
      if (!owner || !this.isOaEnabled() || this.oaScope() !== row.oaScope) return false;
      const { options } = this.approverPool(owner);
      return row.approvers.length > 0 && row.approvers.every(p =>
        options.some(option => this.sameMember(p,option)) && this.actorAllowed(row.owner.dingId,p));
    };
    if (!permitted()) {
      this.change(row.id, next => this.status(next,'review','审批人权限已变化，未发起钉钉审批'));
      return;
    }
    const fingerprint = this.ding.nativeApprovalListFingerprint(oaCode())!;
    const code = oaCode();
    this.change(row.id,next => { next.oaStarted = true; });
    let id: string;
    try {
      id = await this.ding.startCorrectionApproval({ processCode:code, originator:row.owner.dingId,
        approvers:row.approvers.map(p => p.dingId), fields:this.oaFields(row), fingerprint, canDispatch:permitted });
    } catch (error) {
      if (error instanceof DingTalkApiBudgetError) {
        this.change(row.id,next => { next.oaStarted = undefined; });
        throw error;
      }
      const rejected = error instanceof DingTalkCorrectionGatewayError && error.outcome === 'not-written';
      this.change(row.id, next => {
        if (rejected) next.claimKey = undefined;
        this.status(next,'review',rejected ? '钉钉未受理，请核对模板和权限' : '钉钉发起回执待核对，请勿重复申请');
      });
      return;
    }
    this.change(row.id, next => {
      next.nativeId = id;
      next.nativeProof = {instanceId:id,processCode:code,credentialFingerprint:fingerprint};
      next.nativeScope = row.oaScope;
      next.originalUrl = dingOriginalUrl(id);
      next.status = 'pending';
      next.detail = '正在核对钉钉审批任务';
      next.revision++;
      this.ledger.enqueue(row.id, 'oa-check');
    });
  }
  private awaitingOa(row: CorrectionRecord) {
    return !!row.dingTalkNative && !!row.nativeId && !row.oaResolved &&
      (row.status === 'pending' || row.status === 'processing' ||
       (row.status === 'review' && !!row.nativeTasks?.length && !!row.decision &&
         (row.effect === 'unknown' || row.effect === 'sending')));
  }
  private oaActor(row: CorrectionRecord, userId: string) {
    const owner = this.directory().find(m => this.sameMember(m, row.owner));
    return owner && this.approverPool(owner).options.find(p => p.dingId === userId &&
      row.approvers.some(expected => this.sameMember(p, expected)) && this.actorAllowed(row.owner.dingId, p));
  }
  private matchesOa(row: CorrectionRecord, status: DingTalkNativeApproval) {
    return this.oaScope() === row.oaScope && status.instanceId === row.nativeId &&
      status.processCode === oaCode() && status.originatorUserId === row.owner.dingId &&
      Object.entries(this.oaFields(row)).every(([name, value]) => {
        const matches = status.formValues.filter(f => f.name === name);
        return matches.length === 1 && matches[0].value === value;
      });
  }
  private async checkOa(row: CorrectionRecord, origin: 'start' | 'event' | 'fallback') {
    if (!this.isOaEnabled()) return 'waiting';
    if (!row.nativeId || row.oaScope !== this.oaScope()) {
      this.change(row.id, next => this.status(next, 'review', '钉钉企业、应用或模板已变化，请核对原审批'));
      return;
    }
    const status = await this.ding.getNativeApproval(row.nativeId, {
      background: origin !== 'start', discovery: origin === 'fallback', expectedProcessCode: oaCode(), proof: row.nativeProof,
    });
    return this.mergeOa(row, status);
  }
  // Both Stream and a local approval converge here. A click is never sufficient
  // proof of completion, including when a different OR signer acted first.
  private mergeOa(row: CorrectionRecord, status: DingTalkNativeApproval): 'pending' | 'waiting' | undefined {
    if (!this.awaitingOa(row)) return;
    const result = nativeStatus(status);
    const matches = this.matchesOa(row, status);
    const running = status.tasks.filter(t => t.status === 'RUNNING' && (!t.result || t.result === 'none'));
    const completed = status.tasks.filter(t => t.status === 'COMPLETED' && ['agree','refuse'].includes(t.result));
    const task = completed[0];
    const retry = result === 'review' || (result === 'pending' ? !running.length || !!completed.length : result !== 'cancelled' && !task);
    if (matches && retry) return 'waiting';
    if (matches && result === 'pending') {
      if (row.status !== 'pending') return 'waiting';
      const tasks = running.filter(t => t.taskId && this.oaActor(row, t.userId) &&
        status.tasks.filter(other => other.taskId === t.taskId).length === 1 &&
        running.filter(other => other.userId === t.userId).length === 1)
        .map(({ taskId, userId }) => ({ taskId, userId })).sort((a,b) => a.taskId.localeCompare(b.taskId));
      if (JSON.stringify(row.nativeTasks) !== JSON.stringify(tasks)) {
        this.change(row.id, next => {
          if (next.revision !== row.revision || next.status !== 'pending') return;
          next.nativeTasks = tasks;
          this.status(next, 'pending', tasks.length ? '待审批，钉钉、飞书或全景任选一处办理' : '审批任务已变化，请在钉钉原单核对');
        });
      }
      return 'pending';
    }
    this.change(row.id, next => {
      if (next.revision !== row.revision || !this.awaitingOa(next)) return;
      next.nativeTasks = [];
      if (matches && result === 'cancelled') {
        next.oaResolved = true;
        next.decision = undefined;
        next.effect = undefined;
        return this.status(next, 'cancelled', '钉钉审批已撤销');
      }
      const actor = task && this.oaActor(next, task.userId);
      if (!matches || !actor || completed.length !== 1 || !task.taskId ||
          (row.nativeTasks?.length && !row.nativeTasks.some(t => t.taskId === task.taskId && t.userId === task.userId)) ||
          status.tasks.filter(t => t.taskId === task.taskId).length !== 1 ||
          !(result === 'completed' && task.result === 'agree' || result === 'rejected' && task.result === 'refuse')) {
        this.status(next, 'review', '钉钉原单与申请内容或审批权限不一致，未写入考勤');
        return;
      }
      const value = result === 'completed' ? 'approve' : 'reject';
      const prior = next.decision;
      if (!prior || prior.taskId !== task.taskId || prior.value !== value || !this.sameMember(prior.actor, actor)) {
        next.decision = { actor, taskId: task.taskId, at: new Date().toISOString(), value };
      }
      next.oaResolved = true;
      // A submitted task and the attendance write are distinct side effects.
      next.effect = undefined;
      next.nativeVerificationAttempts = undefined;
      if (result === 'rejected') return this.status(next, 'rejected', next.decision?.reason || '钉钉审批已驳回');
      this.status(next, 'approved_sync', '钉钉审批通过，正在核对考勤');
      this.ledger.enqueue(next.id, 'write', next.revision);
    });
  }

  private punchKey(member: CorrectionMember) {
    return hash(JSON.stringify([corp(),member.accountId,member.dingId,member.openId]));
  }
  private punchSince() { return Math.max(this.nativeSince(),Date.now()-3*DAY); }
  // Event timestamps are personal reference data, never an attendance verdict.
  // Keep only the verified member digest and punch time, never location/device data.
  onAttendanceEvent?: () => void;
  attendanceFeed() {
    if (!this.streamEnabled()) return;
    return {org:corp(), journal:this.ledger.journal};
  }
  acceptPunches(org: string, fingerprint: string, entries: AttendancePunch[]) {
    if (this.stopping) throw Error('Correction service stopping');
    if (!this.streamEnabled() || org !== corp() ||
        fingerprint !== this.ding.nativeApprovalListFingerprint(templateCode())) return;
    const members = new Map(this.directory().map(m => [m.dingId,m]));
    const since = this.punchSince(), latest = Date.now()+MINUTE;
    const items = entries.filter(row=>!row.replay).flatMap(({userId,at})=>{
      const person=members.get(userId);
      return person && Number.isSafeInteger(at) && at>=since && at<=latest ? [{member:this.punchKey(person), at}] : [];
    });
    if (this.ledger.savePunches(items,since,{org,rows:entries})) this.onAttendanceEvent?.();
  }
  /** Only invoked by our authenticated Stream connection. ACK after the SQLite commit. */
  acceptEvent(hint: CorrectionEvent) {
    if (this.stopping || !this.streamEnabled() || hint.corpId !== corp() ||
        !Number.isFinite(hint.born) || hint.born > Date.now()+MINUTE || hint.born < Date.now()-2*DAY) return;
    const outgoing = hint.processCode === oaCode() && this.isOaEnabled();
    if (!outgoing && (!this.isNativeReadEnabled() || hint.processCode !== templateCode() || hint.born < this.nativeSince())) return;
    if (hint.fingerprint !== this.ding.nativeApprovalListFingerprint(hint.processCode)) return;
    const scope = outgoing ? this.oaScope() : this.nativeScope();
    this.ledger.queueEvent(scope,hash(JSON.stringify([scope,hint.instance,hint.id])),hint);
    this.wake();
  }
  private async receiveEvent(job: Job): Promise<number | undefined> {
    const batch = this.ledger.eventBatch(job.recordId);
    if (!batch.length) return;
    const {hint,scope} = batch[0];
    const finish = (): undefined => { this.ledger.acknowledgeEvents(batch.map(e=>e.key)); return undefined; };
    const known = this.ledger.native(hint.instance);
    if (known && states.has(known.status)) return finish();
    if (!this.streamEnabled() || hint.corpId !== corp() ||
        hint.fingerprint !== this.ding.nativeApprovalListFingerprint(hint.processCode)) return finish();
    const terminal = batch.some(e => ['finish','terminate','cancel'].includes(e.hint.change));
    try {
      if (hint.processCode === oaCode() && this.isOaEnabled() && scope === this.oaScope()) {
        if (!known && job.attempts < 4) return 1500;
        if (!known || !this.awaitingOa(known)) return finish();
        if (!terminal && known.nativeTasks?.length && batch.every(e => e.hint.change === 'start' &&
            (!e.hint.taskId || known.nativeTasks?.some(t => t.taskId === e.hint.taskId)))) return finish();
        const result = await this.checkOa(known, 'event');
        if (result && (terminal || result === 'waiting') && job.attempts < 4) return 2000 * job.attempts;
        return finish();
      }
      if (!this.isNativeReadEnabled() || hint.processCode !== templateCode() || scope !== this.nativeScope() ||
          hint.born < this.nativeSince() || (known && (known.source !== 'dingtalk' || (known.status === 'processing' && !terminal)))) return finish();
      if (!terminal && known?.status === 'pending' && batch.every(e => e.hint.change === 'start' &&
          (!e.hint.taskId || known.nativeTasks?.some(t=>t.taskId === e.hint.taskId)))) return finish();
      const proof = { instanceId:hint.instance, processCode:hint.processCode, credentialFingerprint:hint.fingerprint };
      const approval = await this.ding.getNativeApproval(hint.instance, { background:true, expectedProcessCode:hint.processCode, proof });
      if (scope !== this.nativeScope() || this.ding.nativeApprovalListFingerprint(hint.processCode) !== hint.fingerprint ||
          approval.instanceId !== hint.instance || approval.processCode !== hint.processCode) return finish();
      if (nativeStatus(approval)==='pending' && !approval.tasks.some(t=>t.status==='RUNNING') && job.attempts < 4)
        return 1000 * job.attempts;
      const result = this.ingestNative(approval, this.nativeSince(), undefined, scope);
      if (result === 'mirrored') {
        this.ledger.recordNativeProbe(scope,hint.instance,Date.now()+NATIVE_PENDING_RECHECK);
        this.ledger.removeNativeDeferred(scope,hint.instance);
      }
      if (terminal && nativeStatus(approval)==='pending' && job.attempts < 3 &&
          batch.some(e => !e.hint.taskId || approval.tasks.some(t=>t.taskId===e.hint.taskId && t.status==='RUNNING')))
        return 2000 * job.attempts;
      finish();
    } catch(error) {
      if (error instanceof DingTalkApiBudgetError) throw error;
      if (job.attempts < 4) return job.attempts*3000;
      this.logger.warn('钉钉补卡事件详情未确认，保留低频核对');
      finish();
    }
  }
  private nativeScope() {
    return hash(JSON.stringify([templateCode(), this.nativeSince(), readEnv(prefix + 'DINGTALK_CORP_ID'),
      readEnv('DINGTALK_CORRECTION_WORKFLOW_CLIENT_ID') || readEnv('DINGTALK_ATTENDANCE_CLIENT_ID', ['DINGTALK_ATTENDANCE_APP_KEY'])]));
  }
  private launchNativeDiscovery(manual: boolean) {
    if (!this.isNativeReadEnabled() || this.stopping || this.discovery) return false;
    const scope = this.nativeScope();
    const now = Date.now();
    // With Stream, the default fallback is four discovery runs per day.
    const config = Number(readEnv(prefix + 'NATIVE_SYNC_MINUTES'));
    const autoInterval = (Number.isSafeInteger(config) && config >= 60 && config <= 1440 ? config : this.streamEnabled() ? 360 : 120) * MINUTE;
    const interval = manual ? MANUAL_NATIVE_SYNC_INTERVAL : autoInterval;
    const previous = this.ledger.nativeScan(scope).started;
    this.nativeDeadline = Math.max(now + MINUTE, previous + autoInterval);
    if (!this.ledger.reserveNativeScan(scope, interval, now)) return false;
    this.nativeDeadline = now + autoInterval;
    this.discovery = this.discoverNative(scope, now, manual).catch(error => {
      if (error instanceof DingTalkApiBudgetError) this.nativeDeadline = Math.max(this.nativeDeadline, now + (error.retryAfterMs ?? autoInterval));
      else this.logger.warn('钉钉原生补卡查询暂不可用，保留已同步状态');
    }).finally(() => { this.discovery = undefined; });
    return true;
  }
  private async discoverNative(scope: string, now: number, manual: boolean) {
    const activation = this.nativeSince();
    const processCode = templateCode();
    const cursor = this.ledger.nativeScan(scope).checkedThrough;
    const horizon = Math.max(activation, now - 48 * 3_600_000);
    const saved = this.ledger.nativeScanSlice(scope);
    const enrollment = saved?.enrollment ?? horizon;
    const since = Math.max(enrollment, cursor - NATIVE_CURSOR_OVERLAP);
    const slice: NativeScanSlice = saved ?? { from: since, through: now, target: now, enrollment };
    if (!saved && now <= since) return;
    const credentialFingerprint = this.ding.nativeApprovalListFingerprint?.(processCode);
    const cached = Boolean(slice.pending && slice.credentialFingerprint && slice.credentialFingerprint === credentialFingerprint);
    let ids = cached ? slice.pending : undefined;
    if (!ids && !(slice.retryAt && slice.retryAt > now)) {
      try { ids = await this.ding.listNativeApprovalIds(processCode, slice.from, slice.through); }
      catch (error) {
        if (error instanceof DingTalkApiBudgetError) throw error;
        if (scope !== this.nativeScope() || credentialFingerprint !== this.ding.nativeApprovalListFingerprint?.(processCode)) return;
        if (error instanceof NativeApprovalListOverflow) {
          const width = slice.through - slice.from;
          this.ledger.saveNativeScanSlice(scope, width > 0
            ? { ...slice, through: slice.from + Math.floor(width / 2), pending: undefined, credentialFingerprint: undefined, retryAt: undefined }
            : { ...slice, pending: undefined, credentialFingerprint: undefined, retryAt: now + DAY });
          this.logger.warn(width > 0 ? '钉钉补卡新单列表超限，下轮从原窗口缩小读取' : '同一毫秒的钉钉补卡原单超过分页上限，保留进度待核对');
        } else {
          // A broken new list must not strand already-proven originals.
          this.logger.warn('钉钉补卡新单列表暂不可用，继续核对已知原单');
        }
      }
    }
    if (scope !== this.nativeScope() || credentialFingerprint !== this.ding.nativeApprovalListFingerprint?.(processCode)) return;
    let complete = Boolean(ids);
    const unseen = (ids ?? []).filter(id => !this.ledger.native(id) && !this.ledger.hasNativeDeferred(scope, id) && this.ledger.nativeProbeDue(scope, id, now));
    const awaiting = new Set(unseen);
    const trackSlice = Boolean(ids && (saved || unseen.length > 12));
    const listFingerprint = cached ? slice.credentialFingerprint : trackSlice ? this.ding.nativeApprovalListFingerprint?.(processCode, unseen) : undefined;
    if (trackSlice && !cached) this.ledger.saveNativeScanSlice(scope, { ...slice, pending: listFingerprint ? unseen : undefined, credentialFingerprint: listFingerprint });
    const due = manual ? now + NATIVE_PENDING_RECHECK - MANUAL_NATIVE_SYNC_INTERVAL : now;
    const knownDue = this.ledger.pendingNativeIds(scope, 8, due, manual ? undefined : NATIVE_VERIFICATION_LIMIT);
    const deferredDue = this.ledger.dueNativeDeferred(scope, 8, due);
    // Share the existing recheck allotment, so a backlog in one class cannot starve the other.
    const pending = knownDue.slice(0, 8 - Math.min(4, deferredDue.length));
    const deferred = deferredDue.slice(0, 8 - pending.length);
    const work: { id: string; probe?: DeferredNativeProbe }[] = [
      ...unseen.slice(0, 12).map(id => ({ id })), ...pending.map(id => ({ id })), ...deferred.map(probe => ({ id: probe.id, probe })),
    ];
    const seen = new Set<string>();
    for (const { id, probe } of work) {
      if (this.stopping) { complete = false; break; }
      if (seen.has(id)) continue;
      seen.add(id);
      const known = this.ledger.native(id);
      if (known && (states.has(known.status) || known.status === 'processing')) {
        if (probe) this.ledger.removeNativeDeferred(scope, id);
        continue;
      }
      let anchored: DeferredNativeProbe | undefined;
      try {
        const listProof = listFingerprint && awaiting.has(id) ? { instanceId: id, processCode, credentialFingerprint: listFingerprint } : undefined;
        const observed = await this.ding.getNativeApproval(id, { background: true, discovery: true, expectedProcessCode: processCode, proof: known?.nativeProof ?? probe?.proof ?? listProof });
        if (scope !== this.nativeScope() || credentialFingerprint !== this.ding.nativeApprovalListFingerprint?.(processCode)) return;
        if (observed.instanceId !== id) throw new Error('钉钉原单编号未匹配');
        if (known && (observed.processCode !== processCode || observed.originatorUserId !== known.owner.dingId))
          throw new Error('钉钉已知原单来源未匹配');
        if (probe && (observed.processCode !== processCode || hash(observed.originatorUserId) !== probe.originatorFingerprint ||
          punchEpoch(observed.createTime) !== probe.createdAt)) throw new Error('钉钉待核原单来源未匹配');
        if (probe && nativeStatus(observed) === 'review') {
          this.ledger.saveNativeDeferred(scope, probe, now + NATIVE_PENDING_RECHECK);
          continue;
        }
        if (trackSlice && awaiting.has(id)) {
          const created = punchEpoch(observed.createTime);
          if (observed.processCode !== processCode || !Number.isFinite(created) || created < Math.floor(slice.from / 1000) * 1000 || created > slice.through) {
            throw new Error('钉钉补卡新单来源或创建时间不在已核验的查询片');
          }
        }
        if (!known && observed.processCode === processCode && nativeStatus(observed) === 'pending' && observed.originatorUserId &&
          observed.proof?.instanceId === id && observed.proof.processCode === processCode && /^[a-f0-9]{64}$/u.test(observed.proof.credentialFingerprint)) {
          const createdAt = punchEpoch(observed.createTime);
          if (createdAt >= (probe ? activation : enrollment) && createdAt <= now) {
            anchored = { id, createdAt, originatorFingerprint: hash(observed.originatorUserId), proof: observed.proof };
          }
        }
        const result = this.ingestNative(observed, probe ? activation : enrollment, undefined, scope);
        if (result === 'deferred') {
          const recoverable = anchored ?? probe;
          if (recoverable) this.ledger.saveNativeDeferred(scope, recoverable, now + NATIVE_PENDING_RECHECK);
          else this.ledger.recordNativeProbe(scope, id, now + DAY);
        } else {
          if (probe) this.ledger.removeNativeDeferred(scope, id);
          this.ledger.recordNativeProbe(scope, id, now + (result === 'mirrored' ? NATIVE_PENDING_RECHECK : DAY));
        }
        awaiting.delete(id);
      } catch (error) {
        if (error instanceof DingTalkApiBudgetError) throw error;
        const recoverable = anchored ?? probe;
        if (recoverable) this.ledger.saveNativeDeferred(scope, recoverable, now + NATIVE_PENDING_RECHECK);
        if (known) this.ledger.recordNativeProbe(scope, id, now + NATIVE_PENDING_RECHECK);
        if (!known && !probe) complete = false;
        this.logger.warn('一条原生补卡记录未通过详情校验');
      }
    }
    if (complete && !awaiting.size) {
      // Within a backlog, keep the fixed window and share its boundary only. A 15-minute replay here can defeat narrower slices.
      const from = Math.max(slice.from + 1, slice.through);
      const next = slice.through < slice.target
        ? { from, through: Math.min(slice.target, from + Math.max(1, slice.through - slice.from)), target: slice.target, enrollment }
        : horizon > slice.through ? { from, through: Math.min(now, from + 48 * 3_600_000), target: now, enrollment } : undefined;
      this.ledger.completeNativeScan(scope, slice.through, next);
    } else if (trackSlice) {
      // Failed details still fence the cursor, but must not starve the rest of this slice.
      const pending = [...awaiting].sort((left, right) => Number(seen.has(left)) - Number(seen.has(right)));
      this.ledger.saveNativeScanSlice(scope, { ...slice, pending: listFingerprint ? pending : undefined, credentialFingerprint: listFingerprint });
    }
    if (manual) this.wake();
  }
  private ingestNative(approval: DingTalkNativeApproval, discoverySince?: number, processedTaskId?: string,
    scope?: string): 'ignored' | 'deferred' | 'mirrored' {
    if (approval.processCode !== templateCode() || !approval.originatorUserId) return 'ignored';
    const result = nativeStatus(approval);
    return this.ledger.transaction(() => {
      const existing = this.ledger.native(approval.instanceId);
      if (!existing && result !== 'pending') return 'ignored';
      if (existing && states.has(existing.status)) return 'ignored';
      // Initial discovery is time bounded. Do not enroll old or already-finished originals.
      if (!existing && (discoverySince === undefined || !approval.createTime ||
        !(punchEpoch(approval.createTime) >= discoverySince))) return 'ignored';
      if (existing && (existing.owner.dingId !== approval.originatorUserId ||
        (scope && existing.nativeScope && existing.nativeScope !== scope))) return 'ignored';
      const directory = this.directory();
      const mappedOwner = directory.find(person => person.dingId === approval.originatorUserId);
      const unboundOwner = existing ? isUnboundNativeOwner(existing) : !mappedOwner;
      const selfAllowed = Boolean(mappedOwner && this.actorAllowed(approval.originatorUserId, mappedOwner));
      const tasks = approval.tasks.filter(task => task.status.toUpperCase() === 'RUNNING' &&
        (!task.result || task.result.toLowerCase() === 'none') && (task.userId !== approval.originatorUserId || selfAllowed));
      const approvers = directory.filter(person => tasks.some(task => task.userId === person.dingId) &&
        this.actorAllowed(approval.originatorUserId, person) && (!unboundOwner || this.verifiedNativeApprover(person, true)));
      if (!existing && unboundOwner && !approvers.length) return 'deferred';
      const form = nativeCardForm(approval);
      const pendingTasks = tasks.map(task => ({ taskId: task.taskId, userId: task.userId }));
      const currentApprovers = approvers.map(person => hash(JSON.stringify([person.accountId, person.openId, person.dingId]))).sort();
      const cardCapability = mappedOwner || approvers.length
        ? !this.isFeishuEnabled() ? 'off' : this.isNativeWriteEnabled() ? 'approve' : 'view'
        : existing?.nativeCardCapability;
      if (existing && result === 'pending' && JSON.stringify(existing.nativeTasks) === JSON.stringify(pendingTasks) &&
        existing.status === 'pending' && JSON.stringify(existing.nativeCurrentApprovers) === JSON.stringify(currentApprovers) &&
        existing.nativeCardCapability === cardCapability && sameNativeForm(existing, form) &&
        existing.nativeEvidenceCount === approval.nativeEvidenceCount) {
        if ((approval.proof && JSON.stringify(approval.proof) !== JSON.stringify(existing.nativeProof)) || (scope && !existing.nativeScope)) {
          existing.nativeProof = approval.proof ?? existing.nativeProof;
          existing.nativeScope ??= scope;
          this.ledger.save(existing);
        }
        return 'mirrored';
      }
      const unresolved = existing?.status === 'processing' ||
        (existing?.status === 'review' && (existing.effect === 'sending' || existing.effect === 'unknown'));
      let terminalWithoutProof = false;
      if (unresolved) {
        const decision = existing?.decision;
        const expected = decision?.value === 'approve' ? 'agree' : decision?.value === 'reject' ? 'refuse' : '';
        const original = decision?.taskId ? approval.tasks.filter(task => task.taskId === decision.taskId) : [];
        const confirmed = Boolean(expected && decision && original.length === 1 &&
          (!processedTaskId || processedTaskId === decision.taskId) && original[0].userId === decision.actor.dingId &&
          original[0].status === 'COMPLETED' && original[0].result === expected);
        if (result === 'pending' && (!confirmed || !pendingTasks.length || pendingTasks.some(task => task.taskId === decision?.taskId))) return 'mirrored';
        if (result === 'review' || (processedTaskId && !confirmed)) return 'mirrored';
        terminalWithoutProof = !confirmed;
      }
      const stamp = new Date().toISOString();
      const row: CorrectionRecord = existing ?? {
        id: randomUUID(), owner: mappedOwner ?? createUnboundNativeOwner(approval.originatorUserId),
        source: 'dingtalk', nativeId: approval.instanceId, approvers: [], status: 'pending', revision: 0,
        ...form, expectedAt: '', pointLabel: '钉钉原生补卡', evidenceIds: [], dingTalkTodo: false,
        flowTasks: {}, cards: {}, createdAt: stamp, updatedAt: stamp,
      };
      if (result === 'pending') Object.assign(row, form);
      if (result === 'pending' || approval.nativeEvidenceCount !== undefined) {
        row.nativeEvidenceCount = approval.nativeEvidenceCount;
      }
      const oldApprovers = row.approvers;
      row.approvers = [...oldApprovers, ...approvers.filter(person => !oldApprovers.some(old => this.sameMember(old, person)))];
      row.nativeTasks = pendingTasks;
      row.nativeProof = approval.proof ?? row.nativeProof;
      row.nativeScope ??= scope;
      row.nativeCurrentApprovers = currentApprovers;
      row.nativeCardCapability = cardCapability;
      row.originalUrl = safeDingUrl(approval.detailUrl) ?? row.originalUrl ?? dingOriginalUrl(approval.instanceId);
      if (unresolved && !terminalWithoutProof) { row.effect = undefined; row.nativeVerificationAttempts = undefined; }
      this.status(row, result, terminalWithoutProof ? '钉钉原单已结束，未确认是否由本次全景操作完成，请打开原单核对' :
        result === 'pending' && !row.actualAt ? '未识别到唯一补卡时间，请在钉钉原单核对并办理' :
        result === 'pending' && !this.isNativeWriteEnabled() ? '当前只同步钉钉原单，请在原单审批' :
        result === 'completed' ? '钉钉原单审批通过，补卡生效由钉钉考勤处理' : undefined);
      this.ledger.save(row);
      return 'mirrored';
    });
  }
  private async executeNative(row: CorrectionRecord) {
    const readbackOnly = Boolean(row.effect);
    if (!this.isNativeReadEnabled() || (!readbackOnly && !this.isNativeWriteEnabled())) return 30_000;
    const decision = row.decision;
    const nativeId = row.nativeId;
    const oa = row.dingTalkNative === true;
    const processCode = oa ? oaCode() : templateCode();
    const currentScope = () => oa ? this.oaScope() : this.nativeScope();
    const scope = currentScope();
    const actioner = decision?.actor?.dingId;
    if (!nativeId || !row.owner?.dingId || !decision?.taskId || !actioner ||
      (decision.value !== 'approve' && decision.value !== 'reject')) {
      this.nativeReview(row, '无法核对钉钉原单及当前审批任务，请打开原单核对');
      return;
    }
    if ((oa && (!this.isOaEnabled() || row.oaScope !== scope || !row.nativeProof)) ||
        (row.nativeScope && row.nativeScope !== scope) || (!readbackOnly && !row.nativeScope && !row.nativeProof)) {
      this.nativeReview(row, '钉钉应用或原单来源待核对，请打开原单处理');
      return;
    }
    const taskResult = decision.value === 'approve' ? 'agree' : 'refuse';
    if (!readbackOnly) this.change(row.id, next => {
      next.effect = 'sending';
      next.nativeVerificationAttempts = 0;
    });
    let observed: DingTalkNativeApproval;
    try {
      observed = readbackOnly
        ? await this.ding.getNativeApproval(nativeId, { proof: row.nativeProof, expectedProcessCode: processCode })
        : await this.ding.executeNativeTask({
          instanceId: nativeId, taskId: decision.taskId, actionerUserId: actioner,
          originatorUserId: row.owner.dingId, decision: taskResult, remark: decision.reason, processCode,
          matchesForm: current => oa ? this.matchesOa(row, current) : sameNativeForm(row, nativeCardForm(current)),
          canDispatch: () => {
            const active = this.ledger.get(row.id);
            return this.isNativeWriteEnabled() && currentScope() === scope && this.actorAllowed(row.owner.dingId, decision.actor) &&
              active?.revision === row.revision && active.status === 'processing' && active.effect === 'sending' &&
              (!oa || (this.isOaEnabled() && !!this.oaActor(row, actioner) && !this.hasNativeConflict(row.owner, row.workDate, row.pointId)));
          },
          ...(row.nativeProof ? { proof: row.nativeProof } : {}),
        });
    } catch (error) {
      // The gateway only propagates a raw budget refusal before the mutation is dispatched.
      // A budget refusal on the gateway's post-write readback is an uncertain mutation.
      if (error instanceof DingTalkApiBudgetError) {
        if (!readbackOnly) this.change(row.id, next => { next.effect = undefined; });
        throw error;
      }
      if (error instanceof DingTalkCorrectionGatewayError && error.verificationBudget) {
        this.change(row.id, next => { next.effect = 'unknown'; });
        throw error.verificationBudget;
      }
      if (!readbackOnly && error instanceof DingTalkCorrectionGatewayError && error.outcome === 'not-written') {
        // DingTalk may have accepted another signer's decision before this click.
        try {
          observed = await this.ding.getNativeApproval(nativeId, { proof: row.nativeProof, expectedProcessCode: processCode });
        } catch (readError) {
          if (readError instanceof DingTalkApiBudgetError) throw readError;
          return this.retryNativeVerification(row);
        }
        if (nativeStatus(observed) === 'pending') {
          this.nativeReview(row, '钉钉未受理当前审批，请打开原单核对');
          return;
        }
      } else {
        return this.retryNativeVerification(row);
      }
    }
    if (scope !== currentScope()) {
      this.nativeReview(row, '钉钉应用或原单来源已变更，请打开原单核对审批结果');
      return;
    }
    if (observed?.instanceId !== nativeId || observed.originatorUserId !== row.owner.dingId ||
      observed.processCode !== processCode || !Array.isArray(observed.tasks)) return this.retryNativeVerification(row);
    if (oa) {
      if (this.mergeOa(row, observed)) return this.retryNativeVerification(row);
      return;
    }
    const tasks = observed.tasks.filter(item => item.taskId === decision.taskId);
    if (tasks.length !== 1 || tasks[0].userId !== actioner || tasks[0].status !== 'COMPLETED' ||
      tasks[0].result !== taskResult) {
      const terminal = nativeStatus(observed);
      const signed = observed.tasks.filter(t => t.status === 'COMPLETED' && t.result === observed.result);
      const winner = signed[0];
      const verifiedSigner = (terminal === 'completed' || terminal === 'rejected') && signed.length === 1 &&
        observed.tasks.filter(t => t.taskId === winner.taskId).length === 1 &&
        row.nativeTasks?.some(t => t.taskId === winner.taskId && t.userId === winner.userId);
      if ((terminal === 'cancelled' || verifiedSigner) && this.ingestNative(observed, undefined, undefined, scope) === 'mirrored') return;
      return this.retryNativeVerification(row);
    }
    const result = nativeStatus(observed);
    if (result === 'review' || (result === 'pending' && !observed.tasks.some(item =>
      item.taskId !== decision.taskId && (item.userId !== row.owner.dingId || this.actorAllowed(row.owner.dingId, row.owner)) &&
      item.status === 'RUNNING' && (!item.result || item.result === 'none')))) return this.retryNativeVerification(row);
    try {
      this.ingestNative(observed, undefined, decision.taskId, scope);
      if (this.ledger.get(row.id)?.status !== 'processing') return;
    } catch {
      // An authoritative result could not yet be applied locally. Do not dispatch again.
    }
    return this.retryNativeVerification(row);
  }
  private nativeReview(row: CorrectionRecord, detail: string) {
    this.change(row.id, next => {
      if (next.status !== 'processing' || next.revision !== row.revision) return;
      next.originalUrl ||= next.nativeId && dingOriginalUrl(next.nativeId);
      this.status(next, 'review', detail);
    });
  }
  private retryNativeVerification(row: CorrectionRecord) {
    const current = this.change(row.id, next => {
      if (next.status !== 'processing' || next.revision !== row.revision) return;
      next.effect = 'unknown';
      next.nativeVerificationAttempts = (next.nativeVerificationAttempts ?? 0) + 1;
      if (next.nativeVerificationAttempts >= NATIVE_VERIFICATION_LIMIT) {
        next.originalUrl ||= next.nativeId && dingOriginalUrl(next.nativeId);
        this.status(next, 'review', '钉钉原审批尚未确认，请打开原单核对。系统不会重复提交');
      }
    });
    if (current?.status === 'processing' && current.revision === row.revision) {
      return verificationDelay(current.nativeVerificationAttempts ?? 0);
    }
  }
  private async syncFlow(initial: CorrectionRecord): Promise<number | undefined> {
    let row = this.ledger.get(initial.id) ?? initial;
    if ((row.status !== 'pending' && !row.flowId) || row.flowCreate === 'unknown' || row.flowCreate === 'sending') return;
    const url = this.webUrl(row.id);
    if (!row.flowId) {
      this.change(row.id, next => { next.flowCreate = 'sending'; });
      try {
        const flowId = await this.ding.createFlowInstance({ processCode: todoCode(), originatorUserId: row.owner.dingId, url,
          formValues: [{ name: '全景补卡单号', value: row.id }, { name: '卡点', value: `${row.workDate} ${row.pointLabel}` }, { name: '补卡原因', value: row.reason }] });
        this.change(row.id, next => { next.flowId = flowId; next.flowCreate = undefined; });
      } catch (error) {
        this.change(row.id, next => {
          next.flowCreate = error instanceof DingTalkApiBudgetError ? undefined : 'unknown';
          if (!(error instanceof DingTalkApiBudgetError)) next.detail = '钉钉待办创建待核对，可在全景继续办理';
        });
        if (error instanceof DingTalkApiBudgetError) throw error;
        return;
      }
    }
    row = this.ledger.get(row.id)!;
    if (!row.flowId) return;
    const flowId = row.flowId;
    const decision = row.decision;
    const close = row.status === 'cancelled' ? 'cancel' :
      decision?.value === 'approve' ? 'agree' : decision?.value === 'reject' ? 'refuse' : undefined;
    if (row.flowClosedAs === close && close) return;
    if (close) {
      for (const [accountId, taskId] of Object.entries(row.flowTasks)) {
        if (row.flowCompletedTasks?.includes(taskId)) continue;
        await this.ding.completeFlowTask({ instanceId: flowId, taskId, decision: decision?.actor.accountId === accountId ? close : 'cancel' });
        this.change(row.id, next => { next.flowCompletedTasks = [...(next.flowCompletedTasks ?? []), taskId]; });
      }
      await this.ding.completeFlowInstance({ instanceId: flowId, decision: close });
      this.change(row.id, next => { next.flowClosedAs = close; });
      return;
    }
    if (row.status !== 'pending') return;
    for (const person of row.approvers) {
      if (row.flowTasks[person.accountId] || row.flowTaskUnknown?.includes(person.accountId)) continue;
      const reserve = this.change(row.id, next => {
        if (next.status === 'pending' && !next.flowTasks[person.accountId] && !next.flowTaskUnknown?.includes(person.accountId)) {
          next.flowTaskUnknown = [...(next.flowTaskUnknown ?? []), person.accountId];
        }
      });
      if (!reserve || reserve.status !== 'pending') break;
      try {
        const taskId = await this.ding.createFlowTask({ instanceId: flowId, activityId: 'correction_approval', userId: person.dingId, url });
        this.change(row.id, next => {
          next.flowTasks[person.accountId] = taskId;
          next.flowTaskUnknown = next.flowTaskUnknown?.filter(account => account !== person.accountId);
          if (next.status !== 'pending') this.ledger.enqueue(row.id, 'flow', `late-task-${person.accountId}`);
        });
      } catch (error) {
        this.change(row.id, next => {
          if (error instanceof DingTalkApiBudgetError) next.flowTaskUnknown = next.flowTaskUnknown?.filter(account => account !== person.accountId);
          else next.detail = '部分钉钉待办未确认，可在全景继续办理';
        });
        if (error instanceof DingTalkApiBudgetError) throw error;
      }
    }
    return;
  }
}

export function shanghaiDate(epoch = Date.now()) { return new Date(epoch + 8 * 3_600_000).toISOString().slice(0, 10); }
// Slash deliberately falls outside the account IDs accepted by the member directory.
function unboundNativeAccountId(dingId: string) { return `native-only/${hash(dingId)}`; }
function createUnboundNativeOwner(dingId: string): CorrectionMember {
  return { accountId: unboundNativeAccountId(dingId), openId: '', dingId,
    name: '未绑定全景，请在钉钉原单查看申请人', approvers: [] };
}
function isUnboundNativeOwner(record: CorrectionRecord) {
  return record.source === 'dingtalk' && !record.owner.openId && record.owner.accountId.startsWith('native-only/');
}
function verificationDelay(attempts: number) {
  return VERIFICATION_RETRY[Math.min(Math.max(0, attempts - 1), VERIFICATION_RETRY.length - 1)];
}
function plainWorkDate(value: unknown): string {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\d$/u.test(value)) throw new BadRequestException('补卡工作日格式无效');
  const at = Date.parse(`${value}T12:00:00+08:00`);
  if (!Number.isFinite(at) || shanghaiDate(at) !== value) throw new BadRequestException('补卡工作日无效');
  return value;
}
function checkWorkDate(value: unknown) {
  const date = plainWorkDate(value);
  const n = Number(readEnv(prefix + 'LOOKBACK_DAYS') || 30);
  const days = Number.isSafeInteger(n) && n > 0 && n <= 31 ? n : 30;
  if (date > shanghaiDate() || date < shanghaiDate(Date.now() - days * DAY)) throw new BadRequestException('所选日期超出可办理的补卡范围');
  return date;
}
function normalizeWallTime(value: unknown) {
  if (typeof value !== 'string') throw new BadRequestException('请输入实际补卡日期和时间');
  const match = /^(\d{4}-\d\d-\d\d)[T ]([01]\d|2[0-3]):([0-5]\d)(?::([0-5]\d))?(?:\+08:00)?$/u.exec(value.trim());
  if (!match) throw new BadRequestException('补卡时间请使用北京时间，格式 YYYY-MM-DD HH:mm');
  plainWorkDate(match[1]);
  return `${match[1]}T${match[2]}:${match[3]}:${match[4] ?? '00'}+08:00`;
}
function sameTime(left: string, right: string) {
  return punchEpoch(left) === punchEpoch(right);
}
function punchEpoch(value: string) {
  return Date.parse(value.endsWith('Z') || /[+-]\d\d:\d\d$/u.test(value) ? value : value.replace(' ', 'T') + '+08:00');
}
function matchesPunchDate(record: CorrectionRecord, point: CorrectionPoint) {
  const time = punchEpoch(point.expectedAt);
  return Number.isFinite(time) &&
    [record.workDate, shanghaiDate(time)].includes(record.actualAt.slice(0, 10));
}
function sameWorkWindow(native: CorrectionRecord, date: string, pointId: string) {
  if (native.pointId) return native.pointId === pointId && (!native.workDate || native.workDate === date);
  // A correction can cover a past punch, never a shift after the original
  // was first observed. Keep a conservative conflict for undated older shifts.
  if (!native.workDate) {
    const seen = Date.parse(native.createdAt);
    return !Number.isFinite(seen) || date <= shanghaiDate(seen);
  }
  return native.workDate === date || native.workDate === shanghaiDate(punchEpoch(`${date}T12:00:00+08:00`) + DAY);
}
function mutationKey(value: unknown) {
  if (typeof value !== 'string' || value.length < 12 || !KEY.test(value)) throw new BadRequestException('补卡请求编号无效');
  return value;
}
function businessText(value: unknown, missing: string) {
  if (typeof value !== 'string' || !value.trim()) throw new BadRequestException(missing);
  const text = value.trim();
  if (text.length > 500 || /[\x00-\x08\x0b-\x1f\x7f]/u.test(text)) throw new BadRequestException('补卡说明最多 500 字，不得包含不可见字符');
  return text;
}
function safeDingUrl(value?: string) {
  try {
    const u = new URL(value || '');
    return u.protocol === 'https:' && !u.username && !u.password && !u.port &&
      ['aflow.dingtalk.com', 'oa.dingtalk.com', 'applink.dingtalk.com', 'h5.dingtalk.com'].includes(u.hostname) ? u.href : undefined;
  } catch { return undefined; }
}
function dingOriginalUrl(instanceId: string) {
  const corpId = readEnv(prefix + 'DINGTALK_CORP_ID');
  if (!/^ding[A-Za-z0-9_-]{3,120}$/u.test(corpId) || !KEY.test(instanceId)) return undefined;
  const url = new URL('https://aflow.dingtalk.com/dingtalk/mobile/homepage.htm');
  url.search = new URLSearchParams({
    corpid: corpId, procInstId: instanceId, dd_share: 'false', showmenu: 'true',
    dd_progress: 'false', back: 'native', dinghash: 'approval',
  }).toString();
  url.hash = 'approval';
  return url.href;
}
function nativeStatus(approval: DingTalkNativeApproval): CorrectionStatus {
  if (/^(TERMINATED|CANCELED|CANCELLED|CANCEL)$/iu.test(approval.status)) return 'cancelled';
  if (/^(COMPLETED|FINISHED|FINISH)$/iu.test(approval.status)) {
    if (/^(agree|approved|pass)$/iu.test(approval.result)) return 'completed';
    if (/^(refuse|reject|rejected|deny)$/iu.test(approval.result)) return 'rejected';
  }
  return /^(RUNNING|PENDING|NEW)$/iu.test(approval.status) ? 'pending' : 'review';
}
function nativeCardForm(approval: DingTalkNativeApproval) {
  const reason = approval.formValues.find(field => ['补卡理由', '补卡原因', '申请事由'].includes(field.name))?.value;
  return { ...readNativeCardPoint(approval), reason: typeof reason === 'string' ? reason.slice(0, 500) : '' };
}
function sameNativeForm(row: CorrectionRecord, form: ReturnType<typeof nativeCardForm>) {
  return row.workDate === form.workDate && row.pointId === form.pointId &&
    row.actualAt === form.actualAt && row.reason === form.reason;
}
function readNativeCardPoint(approval: DingTalkNativeApproval) {
  function clock(raw: unknown) {
    try {
      if (typeof raw !== 'string' && typeof raw !== 'number') return '';
      if (/^\d{13}$/u.test(String(raw))) return new Date(Number(raw) + 8 * 3_600_000).toISOString().slice(0, 19) + '+08:00';
      return normalizeWallTime(raw);
    } catch { return ''; }
  }
  const points = approval.formValues.flatMap(field => {
    if (!field.extValue || field.extValue.length > 4000) return [];
    try {
      const data = JSON.parse(field.extValue);
      const pointId = String(data.planId ?? '');
      const actualAt = clock(data.userCheckTime ?? field.value);
      const working = clock(data.workDate);
      const workDate = working ? working.slice(0, 10) : plainWorkDate(data.workDate);
      return /^\d{1,16}$/u.test(pointId) && actualAt ? [{ pointId, workDate, actualAt }] : [];
    } catch { return []; }
  });
  // DingTalk can return the same punch in both the visible field and the repairCheckTime alias.
  const [point, ...otherPoints] = points;
  if (point && otherPoints.every(other => other.pointId === point.pointId &&
    other.workDate === point.workDate && other.actualAt === point.actualAt)) return point;

  const times = approval.formValues
    .filter(field => ['补卡时间', 'repairCheckTime', 'userCheckTime'].includes(field.name))
    .map(field => clock(field.value));
  const [time] = times;
  const actualAt = !point && time && times.every(other => other === time) ? time : '';
  return { pointId: '', workDate: actualAt.slice(0, 10), actualAt };
}
