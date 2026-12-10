import { BadRequestException, ConflictException, ForbiddenException, Injectable, Optional, UnauthorizedException } from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';
import { BUILDING_ADMIN_BUILDINGS, type AccessPrincipal } from '../../../shared/access-control.interface';
import type { ManagedAccount } from '../../../shared/access-configuration.interface';
import { businessModuleDefinition, createBusinessPermissionEvaluator, personalPermissionPagePaths } from '../../../shared/business-permissions';
import { PROFESSIONAL_SPECIALTIES } from '../../../shared/professional-access';
import { canonicalRequestedPermissions, permissionRequestEntryWarnings, validRequestedPermissions, type CreatePersonnelPermissionRequest, type PersonnelPermissionRequest, type RequestedPermission, type ReviewPersonnelPermissionRequest, type UpdatePersonnelPermissionRequest, type CancelPersonnelPermissionRequest, type PersonnelPermissionRequestSummary } from '../../../shared/personnel-permission-request.interface';
import { AccessConfigurationService } from './access-configuration.service';
import { getPersonnelPermissionRequestsStore, PersonnelPermissionRequestsStore, type PermissionRequestsState, type StoredPermissionRequest } from './personnel-permission-requests.store';
import type { VerifiedPermissionGrantReceipt } from './personnel-permission-grant';
import { PersonnelPermissionNotificationsService } from './personnel-permission-notifications.service';
import { permissionNoticeApplication, permissionNoticeFingerprint, readPermissionNotice, reservePermissionNotice, type PermissionNoticeIntent } from './personnel-permission-notice-intent';

const MUTATION_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{7,127}$/u;
type VerifiedAccount = { account: ManagedAccount; principal: AccessPrincipal; identity: string; revision: number };
type PermissionCounter = (permissions: RequestedPermission[]) => { allowed: number; total: number };
type EffectReader = { identity: string; revision: number; count: PermissionCounter | null; entryWarnings?: (permissions: RequestedPermission[], preview: boolean) => string[] };
type DeliveryStatuses = ReadonlyMap<string, NonNullable<PersonnelPermissionRequest['administratorNotice']>>;

@Injectable()
export class PersonnelPermissionRequestsService {
  private readonly store: PersonnelPermissionRequestsStore;
  constructor(private readonly configuration: AccessConfigurationService, @Optional() store?: PersonnelPermissionRequestsStore,
    @Optional() private readonly notifications?: PersonnelPermissionNotificationsService) {
    this.store = store || getPersonnelPermissionRequestsStore();
  }

  listOwn(principal: AccessPrincipal): PersonnelPermissionRequest[] {
    const owner = this.verify(principal, true);
    const state = this.store.read();
    return this.presentRows(Object.values(state.requests).filter(row => row.applicantIdentity === owner.identity), state);
  }

  listAdmin(actor: AccessPrincipal): PersonnelPermissionRequest[] {
    this.verifyAdministrator(actor);
    const state = this.store.read();
    return this.presentRows(Object.values(state.requests), state);
  }
  private presentRows(rows: StoredPermissionRequest[], state: PermissionRequestsState): PersonnelPermissionRequest[] {
    const readers = new Map<string, EffectReader | null>();
    const receipts = this.configuration.permissionRequestGrantReceipts(rows.filter(row => row.status === 'pending'));
    const deliveries = this.deliveryStatuses();
    const app = permissionNoticeApplication(), fingerprint = app ? permissionNoticeFingerprint(app) : undefined;
    return rows.map(row => this.present(row, readers, receipts, deliveries,
      row.status === 'pending' ? readPermissionNotice(state, row.id, fingerprint) : undefined)).sort(newestFirst);
  }

  summaryOwn(principal: AccessPrincipal): PersonnelPermissionRequestSummary {
    const owner = this.verify(principal, true);
    return this.summary(owner.identity);
  }
  summaryAdmin(principal: AccessPrincipal): PersonnelPermissionRequestSummary {
    this.verifyAdministrator(principal);
    return this.summary();
  }
  private summary(identity?: string): PersonnelPermissionRequestSummary {
    const state = this.store.read(), matching = Object.values(state.requests).filter(row => !identity || row.applicantIdentity === identity);
    const receipts = this.configuration.permissionRequestGrantReceipts(matching.filter(row => row.status === 'pending'));
    const rows = matching.map(row => this.committedView(row, receipts));
    return { total: rows.length, pending: rows.filter(row => row.status === 'pending').length, approved: rows.filter(row => row.status === 'approved').length,
      rejected: rows.filter(row => row.status === 'rejected').length, cancelled: rows.filter(row => row.status === 'cancelled').length, capacity: this.store.capacity(state) };
  }

  update(principal: AccessPrincipal, input: UpdatePersonnelPermissionRequest): Promise<PersonnelPermissionRequest> {
    return this.mutateOwn(principal, input, 'update');
  }
  cancel(principal: AccessPrincipal, input: CancelPersonnelPermissionRequest): Promise<PersonnelPermissionRequest> {
    return this.mutateOwn(principal, input, 'cancel');
  }
  private async mutateOwn(principal: AccessPrincipal, input: UpdatePersonnelPermissionRequest | CancelPersonnelPermissionRequest, action: 'update' | 'cancel'): Promise<PersonnelPermissionRequest> {
    if (!record(input) || !exactKeys(input, ['clientMutationId', 'requestId', 'expectedRequestVersion', ...(action === 'update' ? ['reason'] : [])]) ||
      !validMutationId(input.clientMutationId) || !validRequestIdentity(input)) throw new BadRequestException('权限申请变更内容无效');
    const reason = action === 'update' ? cleanText((input as UpdatePersonnelPermissionRequest).reason, true, '申请原因') : undefined;
    const app = permissionNoticeApplication();
    let notice: PermissionNoticeIntent;
    const result = await this.store.mutate(state => {
      const owner = this.verify(principal, true);
      const request = Object.hasOwn(state.requests, input.requestId) ? state.requests[input.requestId] : undefined;
      if (!request || request.applicantIdentity !== owner.identity) throw new ForbiddenException('只能变更本人的权限申请');
      notice = readPermissionNotice(state, request.id, app ? permissionNoticeFingerprint(app) : undefined);
      const key = hash([action, owner.account.id, input.clientMutationId]);
      const fingerprint = hash({ requestId: input.requestId, expectedRequestVersion: input.expectedRequestVersion, reason });
      const previous = replay(state, key, fingerprint);
      if (previous) return previous;
      if (this.recoverGrantedRequest(state, request)) {
        state.mutations[key] = { fingerprint, requestId: request.id };
        return request;
      }
      if (request.version !== input.expectedRequestVersion || request.status !== 'pending') throw new ConflictException('此申请已变化或已处理，请刷新后重试');
      if (action === 'update') request.reason = reason!;
      else request.status = 'cancelled';
      request.version++; request.updatedAt = new Date().toISOString();
      state.mutations[key] = { fingerprint, requestId: request.id };
      state.audit.push({ requestId: request.id, actorId: owner.account.id, action, at: request.updatedAt, version: request.version });
      return request;
    });
    this.wakeNotifications();
    return this.present(result, undefined, undefined, undefined, notice);
  }

  async create(principal: AccessPrincipal, input: CreatePersonnelPermissionRequest): Promise<PersonnelPermissionRequest> {
    if (!record(input) || !exactKeys(input, ['clientMutationId','permissions','reason']) || !validMutationId(input.clientMutationId) || !validRequestedPermissions(input.permissions)) {
      throw new BadRequestException('权限申请内容无效，请重新选择真实页面、功能及范围');
    }
    const reason = cleanText(input.reason, true, '申请原因');
    const permissions = canonicalRequestedPermissions(input.permissions);
    const appId = permissionNoticeApplication(), fingerprintApp = appId ? permissionNoticeFingerprint(appId) : undefined;
    let notice: PermissionNoticeIntent;
    const result = await this.store.mutate(state => {
      const owner = this.verify(principal, true);
      const key = hash(['create', owner.account.id, input.clientMutationId]);
      const fingerprint = hash({ permissions, reason });
      const previous = replay(state, key, fingerprint);
      if (previous) {
        this.recoverGrantedRequest(state, previous);
        notice = readPermissionNotice(state, previous.id, fingerprintApp);
        return previous;
      }
      if (this.satisfied(owner, permissions)) throw new BadRequestException('所申请的权限已经具备，无需重复申请');
      const pending = Object.values(state.requests).filter(row => row.applicantIdentity === owner.identity && this.committedView(row).status === 'pending');
      const duplicate = pending.find(row => JSON.stringify(row.permissions) === JSON.stringify(permissions));
      if (duplicate) {
        state.mutations[key] = { fingerprint, requestId: duplicate.id };
        notice = readPermissionNotice(state, duplicate.id, fingerprintApp);
        return duplicate;
      }
      if (pending.length >= 10) throw new BadRequestException('已有较多待处理申请，请等待管理员审核');
      const now = new Date().toISOString();
      const request: StoredPermissionRequest = {
        id: randomUUID(), version: 1, accountId: owner.account.id, applicantIdentity: owner.identity, applicantName: owner.account.name,
        permissions, reason, status: 'pending', createdAt: now, updatedAt: now,
      };
      state.requests[request.id] = request;
      state.mutations[key] = { fingerprint, requestId: request.id };
      if (this.notifications) {
        reservePermissionNotice(state, request.id, appId);
        notice = appId ? 'pending' : 'attention';
      }
      state.audit.push({ requestId: request.id, actorId: owner.account.id, action: 'create', at: now, version: 1 });
      return request;
    });
    // The intent is committed with the application. A failed enqueue is recoverable without a resubmission.
    if (notice === 'pending' && result.status === 'pending') {
      try { await this.notifications?.enqueue(result, appId); }
      catch { this.wakeNotifications(); }
    }
    return this.present(result, undefined, undefined, undefined, notice);
  }

  async review(actor: AccessPrincipal, input: ReviewPersonnelPermissionRequest): Promise<PersonnelPermissionRequest> {
    if (!record(input) || !allowedKeys(input, ['clientMutationId','requestId','expectedRequestVersion','decision','comment']) ||
      !validMutationId(input.clientMutationId) || typeof input.requestId !== 'string' || !/^[a-f0-9-]{36}$/u.test(input.requestId) ||
      !Number.isSafeInteger(input.expectedRequestVersion) || input.expectedRequestVersion < 1 || !['approve','reject'].includes(input.decision)) {
      throw new BadRequestException('权限审核内容无效');
    }
    const comment = cleanText(input.comment, input.decision === 'reject', '审核说明');
    const result = await this.store.mutate(async state => {
      const reviewer = this.verifyAdministrator(actor);
      const request = Object.hasOwn(state.requests, input.requestId) ? state.requests[input.requestId] : undefined;
      if (!request) throw new BadRequestException('权限申请不存在');
      const target = this.targetRecord(request.accountId);
      if (reviewer.account.id === target.account.id || reviewer.identity === target.identity || reviewer.identity === request.applicantIdentity) throw new ForbiddenException('不能审核本人或关联账号的权限申请');
      const key = hash(['review', reviewer.account.id, input.clientMutationId]);
      const fingerprint = hash({ requestId: input.requestId, expectedRequestVersion: input.expectedRequestVersion, decision: input.decision, comment });
      const previous = replay(state, key, fingerprint);
      if (previous) return previous;
      if (this.recoverGrantedRequest(state, request)) {
        state.mutations[key] = { fingerprint, requestId: request.id };
        return request;
      }
      if (request.version !== input.expectedRequestVersion || request.status !== 'pending') throw new ConflictException('此申请已被处理，请刷新后查看结果');
      if (input.decision === 'approve') {
        const eligible = this.verifyTarget(request.accountId);
        if (eligible.identity !== request.applicantIdentity) throw new ConflictException('申请人的账号身份已变化，请重新提交申请');
        const planned = structuredClone(state), plannedRow = planned.requests[request.id];
        const plannedAt = new Date().toISOString();
        Object.assign(plannedRow, { status: 'approved', version: plannedRow.version + 1, updatedAt: plannedAt,
          reviewerAccountId: reviewer.account.id, reviewerName: reviewer.account.name, verifiedConfigurationRevision: Number.MAX_SAFE_INTEGER,
          ...(comment ? { comment } : {}) });
        planned.mutations[key] = { fingerprint, requestId: request.id };
        planned.audit.push({ requestId: request.id, actorId: reviewer.account.id, action: 'approve', at: plannedAt, version: plannedRow.version });
        planned.revision++;
        this.store.assertCanPersist(planned);
        const receipt = await this.configuration.grantPersonnelPermissionRequest(request, actor, { clientMutationId: input.clientMutationId, comment });
        this.applyGrantReceipt(state, request, receipt);
        return request;
      }
      const now = new Date().toISOString();
      request.status = 'rejected';
      request.version += 1;
      request.updatedAt = now;
      request.reviewerAccountId = reviewer.account.id;
      request.reviewerName = reviewer.account.name;
      if (comment) request.comment = comment;
      state.mutations[key] = { fingerprint, requestId: request.id };
      state.audit.push({ requestId: request.id, actorId: reviewer.account.id, action: 'reject', at: now, version: request.version });
      return request;
    });
    this.wakeNotifications();
    return this.present(result);
  }

  private wakeNotifications(): void {
    // A delivery failure cannot turn a committed authorization decision into a failed approval.
    try { this.notifications?.wake(); } catch { /* The durable notification job remains retryable. */ }
  }

  private committedView(row: StoredPermissionRequest, receipts?: ReadonlyMap<string, VerifiedPermissionGrantReceipt>): StoredPermissionRequest {
    if (row.status !== 'pending') return row;
    const receipt = receipts ? receipts.get(row.id) : this.configuration.permissionRequestGrantReceipt(row);
    return receipt ? this.grantedRow(row, receipt) : row;
  }

  private grantedRow(row: StoredPermissionRequest, receipt: VerifiedPermissionGrantReceipt): StoredPermissionRequest {
    return { ...row, status: 'approved', version: row.version + 1, updatedAt: receipt.reviewedAt,
      reviewerAccountId: receipt.reviewerAccountId, reviewerName: receipt.reviewerName,
      ...(receipt.comment ? { comment: receipt.comment } : {}), verifiedConfigurationRevision: receipt.configurationRevision };
  }

  private recoverGrantedRequest(state: PermissionRequestsState, row: StoredPermissionRequest): boolean {
    if (row.status !== 'pending') return false;
    const receipt = this.configuration.permissionRequestGrantReceipt(row);
    if (!receipt) return false;
    this.applyGrantReceipt(state, row, receipt);
    return true;
  }

  private applyGrantReceipt(state: PermissionRequestsState, row: StoredPermissionRequest, receipt: VerifiedPermissionGrantReceipt): void {
    const key = hash(['review', receipt.reviewerAccountId, receipt.clientMutationId]);
    const fingerprint = hash({ requestId: row.id, expectedRequestVersion: receipt.requestVersion, decision: 'approve', comment: receipt.comment });
    const previous = state.mutations[key];
    if (previous && (previous.requestId !== row.id || previous.fingerprint !== fingerprint)) throw new ConflictException('权限申请授权回执无法核验，请联系管理员，现有权限已保留');
    Object.assign(row, this.grantedRow(row, receipt));
    state.mutations[key] = { fingerprint, requestId: row.id };
    state.audit.push({ requestId: row.id, actorId: receipt.reviewerAccountId, action: 'approve', at: receipt.reviewedAt, version: row.version });
  }

  private deliveryStatuses(): DeliveryStatuses {
    try { return this.notifications?.deliveryStatuses?.() ?? new Map(); }
    catch { return new Map(); }
  }

  private present(row: StoredPermissionRequest, readers = new Map<string, EffectReader | null>(), receipts?: ReadonlyMap<string, VerifiedPermissionGrantReceipt>, deliveries = this.deliveryStatuses(), notice?: PermissionNoticeIntent): PersonnelPermissionRequest {
    row = this.committedView(row, receipts);
    const result = publicRequest(row);
    if (row.status === 'pending') {
      const status = deliveries.get(row.id) ?? notice;
      if (status) result.administratorNotice = status;
    } else if (row.status !== 'approved') return result;
    try {
      if (!readers.has(row.accountId)) {
        try {
          const recorded = this.targetRecord(row.accountId), account = recorded.account;
          const disabled = !account.enabled || account.deleted || account.reactivationRequired || account.permissionsRevoked || account.personnelActive === false;
          const target = disabled ? undefined : this.verifyTarget(row.accountId);
          readers.set(row.accountId, { identity: target?.identity ?? recorded.identity, revision: target?.revision ?? recorded.revision,
            count: null, ...(target ? this.permissionReader(target) : {}) });
        } catch { readers.set(row.accountId, null); }
      }
      const reader = readers.get(row.accountId);
      if (!reader || reader.identity !== row.applicantIdentity) throw new Error('identity changed');
      const warnings = reader.entryWarnings?.(row.permissions, row.status === 'pending');
      if (warnings?.length) result.entryWarnings = warnings;
      if (row.status === 'pending') return result;
      if (!reader.count) return { ...result, currentEffect: 'none', currentEffectRevision: reader.revision };
      const { allowed, total } = reader.count(row.permissions);
      return { ...result, currentEffect: allowed === total ? 'current' : allowed > 0 ? 'partial' : 'none', currentEffectRevision: reader.revision };
    } catch { return row.status === 'pending' ? result : { ...result, currentEffect: 'unavailable', currentEffectRevision: null }; }
  }

  private verify(principal: AccessPrincipal, personal: boolean): VerifiedAccount {
    if (!principal || principal.impersonation) throw new ForbiddenException('代登录期间不能提交或审核权限申请');
    if ((principal as AccessPrincipal & { requiresPasswordChange?: boolean }).requiresPasswordChange) throw new ForbiddenException('请先修改初始密码，再办理权限申请');
    const current = this.configuration.currentPrincipal(principal.accountId, principal.authorizationVersion);
    if (!current || current.role !== principal.role) throw new UnauthorizedException('登录权限已变化，请重新登录');
    if ((current as AccessPrincipal & { requiresPasswordChange?: boolean }).requiresPasswordChange) throw new ForbiddenException('请先修改初始密码，再办理权限申请');
    return this.verifyTarget(current.accountId!, personal, current.authorizationVersion);
  }

  private verifyAdministrator(principal: AccessPrincipal): VerifiedAccount {
    const current = this.verify(principal, false);
    if (current.principal.role !== 'admin') throw new ForbiddenException('仅系统管理员可以审核权限申请');
    return current;
  }

  private verifyTarget(accountId: string, personal = true, version?: number): VerifiedAccount {
    const target = this.targetRecord(accountId);
    const { account } = target;
    if (!account.enabled || account.deleted || account.reactivationRequired || account.permissionsRevoked || account.personnelActive === false ||
      (personal && account.kind === 'local' && account.loginMethod !== 'personnel-password')) {
      throw new ForbiddenException('此账号当前不能申请或办理个人权限，请管理员核对在职及启用状态');
    }
    const principal = this.configuration.currentPrincipal(account.id, version ?? account.version);
    if (!principal) throw new ForbiddenException('此账号当前不可用，请管理员核对在职及启用状态');
    return { ...target, principal };
  }

  private targetRecord(accountId: string): Omit<VerifiedAccount, 'principal'> {
    const snapshot = this.configuration.snapshot();
    const account = snapshot.accounts.find(item => item.id === accountId);
    if (!account) throw new ForbiddenException('申请对应账号不存在，请管理员核对人员身份');
    const personnelIdentity = account.personnelIdentity || (account.loginMethod === 'personnel-password' ? account.id : undefined);
    return { account, revision: snapshot.revision, identity: personnelIdentity
      ? `${account.personnelAppId || account.appId || snapshot.appId}:${personnelIdentity}` : `account:${account.id}` };
  }

  private satisfied(target: VerifiedAccount, permissions: RequestedPermission[]): boolean {
    const { allowed, total } = this.permissionCounts(target, permissions);
    return allowed === total;
  }
  private permissionCounts(target: VerifiedAccount, permissions: RequestedPermission[]): { allowed: number; total: number } {
    return this.permissionReader(target).count(permissions);
  }
  private permissionReader(target: VerifiedAccount): { count: PermissionCounter; entryWarnings: NonNullable<EffectReader['entryWarnings']> } {
    const paths = this.configuration.pagePermissions(target.principal.role, target.account.id, target.account.version);
    if (paths.revision !== target.revision) throw new ConflictException('权限配置已变化，请重新核对');
    const effectivePages = personalPermissionPagePaths(target.principal, paths.paths);
    const evaluate = createBusinessPermissionEvaluator(target.principal);
    const count: PermissionCounter = permissions => {
    let allowed = 0, total = 0;
    const count = (value: boolean) => { total++; if (value) allowed++; };
    for (const permission of permissions) {
      if (permission.kind === 'page') { count(effectivePages.includes(permission.path)); continue; }
      const definition = businessModuleDefinition(permission.module);
      if (!definition.scoped) { count(evaluate({ module: permission.module, action: permission.action }).allowed); continue; }
      const buildings = permission.buildings ?? BUILDING_ADMIN_BUILDINGS;
      const specialties = permission.specialties ?? PROFESSIONAL_SPECIALTIES;
      for (const building of buildings) for (const specialty of specialties) count(evaluate({ module: permission.module, action: permission.action, building, specialty }).allowed);
    }
    return { allowed, total };
    };
    return { count, entryWarnings: (permissions, preview) => permissionRequestEntryWarnings(target.principal, permissions, preview, paths.paths) };
  }
}

function publicRequest({ applicantIdentity: _identity, ...request }: StoredPermissionRequest): PersonnelPermissionRequest { return structuredClone(request); }
function newestFirst(a: PersonnelPermissionRequest, b: PersonnelPermissionRequest): number { return b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id); }
function hash(value: unknown): string { return createHash('sha256').update(JSON.stringify(value)).digest('hex'); }
function record(value: unknown): value is Record<string, unknown> { return !!value && typeof value === 'object' && !Array.isArray(value); }
function exactKeys(value: object, keys: readonly string[]): boolean { return Object.getOwnPropertyNames(value).sort().join(',') === [...keys].sort().join(','); }
function allowedKeys(value: object, keys: readonly string[]): boolean { return Object.getOwnPropertyNames(value).every(key => keys.includes(key)); }
function validRequestIdentity(value: { requestId: string; expectedRequestVersion: number }): boolean { return typeof value.requestId === 'string' && /^[a-f0-9-]{36}$/u.test(value.requestId) && Number.isSafeInteger(value.expectedRequestVersion) && value.expectedRequestVersion >= 1; }
function validMutationId(value: unknown): value is string { return typeof value === 'string' && MUTATION_ID.test(value); }
function cleanText(value: unknown, required: boolean, label: string): string {
  if (value === undefined && !required) return '';
  if (typeof value !== 'string' || value.trim().length > 500 || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(value) || (required && !value.trim())) throw new BadRequestException(`${label}需填写1至500字`);
  return value.trim();
}
function replay(state: PermissionRequestsState, key: string, fingerprint: string): StoredPermissionRequest | undefined {
  const previous = state.mutations[key];
  if (!previous) return undefined;
  if (previous.fingerprint !== fingerprint) throw new ConflictException('重复提交内容不一致，请重新发起');
  return state.requests[previous.requestId];
}
