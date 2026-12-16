import { BadRequestException, ForbiddenException, Injectable } from '@nestjs/common';
import { HttpService } from '@nestjs/axios';
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import type { AccessPrincipal } from '../../../shared/access-control.interface';
import { businessAuthorizationIdentityKey, businessModuleDefinition, canPerformBusinessAction, decideBusinessPermission, type BusinessAction } from '../../../shared/business-permissions';
import type { AuthorityPerson } from '../../../shared/personnel-authority.interface';
import type { WarehouseBuilding } from '../../../shared/inventory-management.interface';
import { REPAIR_PARTS_SCOPES, type RepairPartsEnvelope, type RepairPartsScope, type RepairPartsContext, type RepairPartLineInput } from '../../../shared/repair-parts.interface';
import { AccessConfigurationDirectory } from '../../common/access/access-configuration.directory';
import { AccessConfigurationService } from '../../common/access/access-configuration.service';
import { matchesSelfServicePersonnelIdentity } from '../../common/access/self-service-applicant';
import { fetchBitableRecordsByIds, extractDisplayValues, getRecordId } from '../../common/feishu/bitable-direct-read';
import { DEFAULT_ACTIVE_PERSONNEL_TABLE_ID } from '../bitable-sync/active-personnel-directory';
import { EQUIPMENT_REPAIR_BASE, EQUIPMENT_REPAIR_TABLE } from '../equipment-lifecycle/equipment-repair-link.gateway';
import { PurchasePlatformSessionBinding, type PurchasePlatformSessionIdentity } from '../purchase-inventory/purchase-platform-session-binding';
import { createPurchasePlatformIdentityVerifier } from '../purchase-inventory/purchase-platform-identity-proof';
import { PartsReads } from './repair-parts.reads';
import { lighthousePeerKey } from './peer-key';
import { building } from './personal-tasks';
import { RepairPartsStore } from './repair-parts.store';

export const recordId = (id: unknown): id is string => typeof id === 'string' && /^rec[A-Za-z0-9_-]{1,125}$/.test(id);
export const hexId = (id: unknown): id is string => typeof id === 'string' && /^[a-f0-9]{32}$/.test(id);
export const scopeValid = (value: unknown): value is RepairPartsScope => REPAIR_PARTS_SCOPES.some(s => s === value);
export const warehouse = (scope: RepairPartsScope): WarehouseBuilding => scope === '110' ? '110站' : `${scope}楼`;
export function deny(): never { throw new ForbiddenException('无法确认维修关联、本人身份或本次操作权限'); }
export function invalid(): never { throw new BadRequestException('请核对维修备件参数'); }
export function todoScopes(cmd: Extract<RepairPartsEnvelope['command'], { action: 'todos' }>, signed?: readonly RepairPartsScope[]) {
  const scopes = cmd.scopes === undefined ? [cmd.scope] : cmd.scopes;
  if (!Array.isArray(scopes) || !scopes.length || scopes.length > REPAIR_PARTS_SCOPES.length ||
      !scopes.includes(cmd.scope) || !scopes.every(scopeValid) || new Set(scopes).size !== scopes.length) invalid();
  if (signed && scopes.some(scope => !signed.includes(scope))) deny();
  return scopes;
}

export interface PartsTarget { scope: RepairPartsScope; specialty: string }
export interface PartsUser {
  principal: AccessPrincipal;
  paths: readonly string[];
  person: AuthorityPerson;
}
export interface PartsActor extends PartsUser {
  appId: string;
  openId: string;
  fingerprint: string;
  pageRevision: number;
  native: boolean;
  readMode?: 'fresh';
  people: AuthorityPerson[];
  current(): void;
  purchaseIdentity(): PurchasePlatformSessionIdentity;
}
type Browser = { accessPrincipal?: AccessPrincipal; accessPrincipalFingerprint?: string; headers: { cookie?: string } };

export function allowed(user: PartsUser, target: PartsTarget, module: 'inventory' | 'purchase' | 'equipment_ledger', action: BusinessAction) {
  return user.paths.includes(businessModuleDefinition(module).page) &&
    canPerformBusinessAction(user.principal, { module, action, building: warehouse(target.scope), specialty: target.specialty });
}

export function canRequest(user: PartsUser, target: PartsTarget) {
  if (allowed(user, target, 'equipment_ledger', 'update')) return true;
  const location = warehouse(target.scope);
  // A personally scoped maintainer can request help, never act as the warehouse operator.
  const { principal, person } = user;
  const buildings = principal.buildings?.length ? principal.buildings : principal.purchaseBuilding ? [principal.purchaseBuilding] : [];
  // The directory's 机楼/专业 may contain only a home building. The repair record supplies its specialty.
  return principal.role !== 'guest' && (person.buildings.some(b => b === location) || buildings.some(b => b === location)) &&
    (!person.buildings.length || person.buildings.some(b => b === location)) &&
    (!buildings.length || buildings.some(b => b === location)) &&
    (!person.specialties.length || person.specialties.some(s => s === target.specialty)) &&
    (!principal.specialties?.length || principal.specialties.some(s => s === target.specialty)) &&
    decideBusinessPermission(user.principal, { module: 'equipment_ledger', action: 'update', building: location, specialty: target.specialty }).source !== 'deny';
}

export function canTake(user: PartsUser, target: PartsTarget, line: Pick<RepairPartLineInput, 'source' | 'sourceScope'>) {
  if (line.source === 'purchase') return allowed(user, target, 'purchase', 'read') && allowed(user, target, 'purchase', 'create');
  if (line.source === 'borrow') return !!line.sourceScope && allowed(user, target, 'inventory', 'borrow') &&
    allowed(user, { ...target, scope: line.sourceScope }, 'inventory', 'borrow');
  return allowed(user, target, 'inventory', 'read') && allowed(user, target, 'inventory', 'create');
}

@Injectable()
export class RepairPartsAccess {
  private readonly keys = lighthousePeerKey;
  private readonly reads = new PartsReads();
  constructor(private readonly directory: AccessConfigurationDirectory, private readonly access: AccessConfigurationService,
    private readonly binding: PurchasePlatformSessionBinding, private readonly store: RepairPartsStore, private readonly http: HttpService) {}

  async signed(body: RepairPartsEnvelope, signature: string, raw?: Buffer) {
    if (!body || Object.keys(body).length !== 6 || body.tableId !== DEFAULT_ACTIVE_PERSONNEL_TABLE_ID ||
      !recordId(body.recordId) || !Array.isArray(body.scopes) || !body.scopes.length || body.scopes.length > 7 ||
      !body.scopes.every(scopeValid) || new Set(body.scopes).size !== body.scopes.length || !body.scopes.includes(body.command?.scope) ||
      !Number.isSafeInteger(body.timestamp) || Math.abs(Math.floor(Date.now() / 1000) - body.timestamp) > 60 ||
      !hexId(body.nonce) || typeof signature !== 'string' || !/^[a-f0-9]{64}$/i.test(signature)) deny();
    const bytes = raw ?? Buffer.from(JSON.stringify(body), 'utf8');
    const digest = createHash('sha256').update(bytes).digest('hex');
    const valid = (key: Buffer) => {
      const subkey = createHmac('sha256', key).update('lighthouse-panorama/repair-parts/1').digest();
      return timingSafeEqual(createHmac('sha256', subkey).update('parts-v1\n' + digest).digest(), Buffer.from(signature, 'hex'));
    };
    const { command } = body;
    const todos = command.action === 'todos';
    if (todos) todoScopes(command, body.scopes);
    if (!valid(await this.keys.get(false, todos)) && (todos || !valid(await this.keys.get(true)))) deny();
    if (raw && JSON.stringify(JSON.parse(raw.toString('utf8'))) !== JSON.stringify(body)) deny();
    if (Math.abs(Math.floor(Date.now() / 1000) - body.timestamp) > 60) deny();
    this.store.claimNonce(body.nonce, body.timestamp + 60);
    return this.identity(body, undefined, todos);
  }

  browser(req: Browser, localOnly = false) {
    if (!req.accessPrincipal?.accountId || !req.accessPrincipalFingerprint || req.accessPrincipal.impersonation ||
      req.accessPrincipal.requiresPasswordChange) deny();
    return this.identity(undefined, req, localOnly);
  }

  private async identity(envelope?: RepairPartsEnvelope, req?: Browser, localOnly = false): Promise<PartsActor> {
    const snapshot = await this.directory.read(false, localOnly);
    const authority = snapshot.personnelAuthority;
    const appId = snapshot.appId;
    if (!authority || !snapshot.personnelComplete || !appId || authority.source.appId !== appId || !Number.isSafeInteger(snapshot.snapshotAt) ||
      authority.source.tableId !== DEFAULT_ACTIVE_PERSONNEL_TABLE_ID || snapshot.snapshotAt < Date.now() - 300000) deny();
    const people = authority.people.filter(p => p.active && p.openId && !authority.issues?.some(issue =>
      issue.recordId === p.recordId && /类型无效|身份重复|身份缺失|身份关联不一致|楼栋范围无效/.test(issue.message)));
    const matches = people.filter(p => envelope ? p.recordId === envelope.recordId :
      matchesSelfServicePersonnelIdentity(req!.accessPrincipal!, { ...authority.source, recordId: p.recordId, openId: p.openId }));
    const person = matches[0];
    if (matches.length !== 1 || person?.type !== 'employee' || !person.openId ||
      people.filter(p => p.openId === person.openId || p.recordId === person.recordId).length !== 1) deny();
    const openId = person.openId;
    const principal = req?.accessPrincipal ?? this.access.feishuPrincipal(openId, appId);
    if (!principal?.accountId || !principal.authorizationVersion || principal.impersonation || principal.requiresPasswordChange) deny();
    const { accountId, authorizationVersion } = principal;
    const pages = this.access.pagePermissions(principal.role, accountId, authorizationVersion);
    const expiresAt = envelope ? (envelope.timestamp + 61) * 1000 : Infinity;
    const fingerprint = req?.accessPrincipalFingerprint ?? createHash('sha256').update(JSON.stringify(
      ['repair-parts', appId, accountId, authorizationVersion, person.recordId])).digest('base64url');
    const current = () => {
      const latest = this.access.currentPrincipal(accountId, authorizationVersion);
      if (Date.now() >= expiresAt || !latest || latest.requiresPasswordChange || latest.impersonation ||
        businessAuthorizationIdentityKey(latest) !== businessAuthorizationIdentityKey(principal) ||
        this.access.pagePermissions(latest.role, accountId, authorizationVersion).revision !== pages.revision) deny();
      if (req && !this.binding.bind(req)) deny();
      if (envelope && this.access.feishuPrincipal(openId, appId)?.accountId !== accountId) deny();
    };
    current();
    const purchaseIdentity = (): PurchasePlatformSessionIdentity => {
      if (req) return this.binding.bind(req) ?? deny();
      // The signed request is the assertion. It expires with the envelope and is never a login cookie.
      const verifier = createPurchasePlatformIdentityVerifier({
        readSignedSession: id => {
          if (id !== envelope!.nonce) deny();
          current();
          return { principal, principalFingerprint: fingerprint, expiresAt };
        },
        snapshot: () => this.access.snapshot(),
        currentPrincipal: (id, version) => this.access.currentPrincipal(id, version),
      });
      const proof = verifier.verify(envelope!.nonce);
      if (proof.actorFeishuOpenId !== openId) deny();
      return { proof, assertCurrent: (action, row) => verifier.assertCurrent(proof, action, row),
        assertCurrentPermissionForScope: (action, target) => verifier.assertCurrentPermissionForScope(proof, action, target) };
    };
    return { principal, person, openId, appId, paths: pages.paths, pageRevision: pages.revision, native: !!req,
      fingerprint, people, current, purchaseIdentity };
  }

  assignees(actor: PartsActor, target: PartsTarget, line: Pick<RepairPartLineInput, 'source' | 'sourceScope'>, selected?: string) {
    const duplicate = new Set<string>(), seen = new Set<string>();
    for (const p of actor.people) for (const key of [p.recordId, p.openId!]) {
      if (seen.has(key)) duplicate.add(key);
      seen.add(key);
    }
    return actor.people.flatMap(person => {
      if (selected && person.recordId !== selected || person.type !== 'employee' || !person.openId ||
        duplicate.has(person.openId) || duplicate.has(person.recordId)) return [];
      const principal = this.access.feishuPrincipal(person.openId, actor.appId);
      if (!principal?.accountId || principal.impersonation || principal.requiresPasswordChange) return [];
      const { paths } = this.access.pagePermissions(principal.role, principal.accountId, principal.authorizationVersion);
      return canTake({ principal, paths, person }, target, line) ? [{ id: person.recordId, name: person.name }] : [];
    });
  }

  async checkRelation(context: RepairPartsContext, specialty?: string, fresh = true): Promise<string[]> {
    const { scope, repairId, followupId } = context;
    if (!recordId(repairId) || followupId !== undefined && !recordId(followupId)) invalid();
    const read = (tableId: string, id: string) => this.reads.get(tableId + ':' + id, async () => {
      const rows = await fetchBitableRecordsByIds(this.http, { appToken: EQUIPMENT_REPAIR_BASE, tableId, tableName: '维修关联' }, [id]);
      if (rows.length !== 1 || getRecordId(rows[0]) !== id || !rows[0].fields) deny();
      return rows[0].fields;
    }, fresh ? 'fresh' : 'cache');
    const [repair, follow] = await Promise.all([read(EQUIPMENT_REPAIR_TABLE, repairId),
      followupId ? read('tblkJByibuNWWGJh', followupId) : undefined]);
    const floors = values(repair, '所属数据中心/楼栋-使用', '所属数据中心/楼栋（关联CMDB唯一ID关联,DE不选）');
    if (!floors.map(building).includes(scope)) deny();
    let specialties = values(repair, '所属专业', '专业（推送消息用）');
    if (follow) {
      const links = parentIds(field(follow, '维修汇总记录ID'));
      if (!links.length || links.some(link => link !== repairId)) deny();
      const ownFloors = values(follow, '楼栋', '所属数据中心', '区域');
      if (ownFloors.length && !ownFloors.map(building).includes(scope)) deny();
      const own = values(follow, '所属专业');
      if (own.length) specialties = specialties.filter(s => own.includes(s));
    }
    if (!specialties.length || specialty && !specialties.includes(specialty)) deny();
    return specialties;
  }
}

// The writable -L mirror takes precedence, as in the Lighthouse repair projection.
function field(fields: Record<string, unknown>, name: string) {
  const value = fields[name + '-L'];
  return value == null || value === '' || (Array.isArray(value) && !value.length) ? fields[name] : value;
}
function values(fields: Record<string, unknown>, ...names: string[]) {
  for (const name of names) {
    const result = extractDisplayValues(field(fields, name));
    if (result.length) return result;
  }
  return [];
}
function parentIds(value: unknown, depth = 0): string[] {
  if (depth > 4) deny();
  if (Array.isArray(value)) return value.flatMap(v => parentIds(v, depth + 1));
  if (value && typeof value === 'object') {
    const row = value as Record<string, unknown>;
    return parentIds(row.record_ids ?? row.link_record_ids ?? row.record_id ?? row.id ?? row.text ?? row.value, depth + 1);
  }
  if (typeof value !== 'string') deny();
  const raw = value.trim();
  if (raw.startsWith('[')) {
    try { return parentIds(JSON.parse(raw), depth + 1); } catch { deny(); }
  }
  return raw.split(/[\s,，、;；]+/u).filter(Boolean);
}
