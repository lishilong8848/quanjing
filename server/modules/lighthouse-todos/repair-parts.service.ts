import { BadRequestException, ConflictException, HttpException, Injectable, ServiceUnavailableException } from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import { businessAuthorizationIdentityKey } from '../../../shared/business-permissions';
import { PROFESSIONAL_SPECIALTIES } from '../../../shared/professional-access';
import { REPAIR_PARTS_FILE_LIMITS, type RepairPartsCommand, type RepairPartsResponse, type RepairPart,
  type RepairPartsDocument, type RepairPartsOp, type RepairPartsSource } from '../../../shared/repair-parts.interface';
import { allowed, canRequest, canTake, deny, hexId, invalid, recordId, RepairPartsAccess, scopeValid, todoScopes, type PartsActor } from './repair-parts.access';
import { isInventoryOutboundAcceptanceDefinitelyNotWrittenError } from '../inventory-management/inventory-outbound-workflow.service';
import { PartsReads } from './repair-parts.reads';
import { RepairPartsInventory } from './repair-parts.inventory';
import { RepairPartsPurchase } from './repair-parts.purchase';
import { attach, finish, text, type PartsAct } from './repair-parts.model';
import { hash, stale, type Allocation, type PartsLine, type PartsMutation, type PartsRecord, RepairPartsStore } from './repair-parts.store';

const id = () => randomBytes(16).toString('hex');
const quantity = (n: unknown) => Number.isSafeInteger(n) && Number(n) > 0;
const procurement = ['purchase','approve-purchase','reject-purchase','start-purchase','order','receive'];
const validSource = (s: RepairPartsSource) => ['stock','borrow','purchase'].includes(s);

function validateFiles({ op, payload }: PartsAct) {
  const limits = REPAIR_PARTS_FILE_LIMITS;
  let total = 0;
  for (const [name, ops] of Object.entries({ inboundPhotos: ['purchase-inbound','inbound'], comparisonAttachments: ['purchase'],
    paymentAttachments: ['order'], receiptPhotos: ['receive'], invoices: ['receive'] })) {
    const group = payload[name as 'inboundPhotos'];
    if (group === undefined) continue;
    if (!Array.isArray(group) || group.length > limits.perGroup || (group.length && !ops.includes(op))) invalid();
    for (const file of group) {
      if (typeof file?.base64 !== 'string') invalid();
      const bytes = Buffer.byteLength(file.base64, 'base64');
      total += bytes;
      if (bytes > (name === 'inboundPhotos' ? limits.inboundPhotoBytes : limits.perFileBytes) || total > limits.totalBytes)
        throw new BadRequestException('附件超过备件表单容量限制');
    }
  }
}

function canAccept(actor: PartsActor, part: PartsRecord, line: PartsLine) {
  return line.status === '待接单' && !line.pending && !line.taskId && !line.used && !Object.keys(line.documents).length &&
    line.assignee === actor.person.recordId && validSource(line.source) && canTake(actor, part, line);
}

function businessVisible(actor: PartsActor, target: Pick<PartsRecord, 'scope' | 'specialty'>, purchasing: boolean) {
  return allowed(actor, target, 'inventory', 'read') || allowed(actor, target, 'equipment_ledger', 'read') ||
    purchasing && allowed(actor, target, 'purchase', 'read');
}

function visible(actor: PartsActor, part: PartsRecord) {
  return businessVisible(actor, part, part.lines.some(row => row.source === 'purchase')) ||
    part.owner === actor.person.recordId && canRequest(actor, part) ||
    part.lines.some(row => row.assignee === actor.person.recordId && canTake(actor, part, row));
}

function bindingKinds(actor: PartsActor, part: PartsRecord, line: PartsLine): RepairPartsDocument[] {
  if (line.pending || line.documents.outbound || line.status === '待接单') return [];
  if (line.source === 'purchase' && !line.documents.purchase)
    return allowed(actor, part, 'purchase', 'read') && allowed(actor, part, 'purchase', 'create') ? ['purchase'] : [];
  if (!allowed(actor, part, 'inventory', 'read')) return [];
  if (line.source === 'borrow' && !line.documents.borrow)
    return canTake(actor, part, line) && allowed(actor, { ...part, scope: line.sourceScope! }, 'inventory', 'read') ? ['borrow'] : [];
  if (line.source === 'purchase' && !line.documents.inbound && !['采购完成（已入库）','物品签收已入库'].includes(line.status) ||
    line.source === 'borrow' && !['无需归还','待借入方归还'].includes(line.status) ||
    !allowed(actor, part, 'inventory', 'create')) return [];
  return line.source === 'stock' && !line.documents.inbound ? ['inbound','outbound'] : ['outbound'];
}

@Injectable()
export class RepairPartsService {
  private readonly reads = new PartsReads();
  constructor(private readonly store: RepairPartsStore, private readonly access: RepairPartsAccess,
    private readonly inventory: RepairPartsInventory, private readonly purchase: RepairPartsPurchase) {}

  async execute(actor: PartsActor, cmd: RepairPartsCommand): Promise<RepairPartsResponse> {
    if (!cmd || !scopeValid(cmd.scope) || cmd.repairId !== undefined && !recordId(cmd.repairId) ||
      cmd.followupId !== undefined && !recordId(cmd.followupId)) invalid();
    actor.current();
    const write = cmd.action === 'create' || cmd.action === 'act';
    const data = await this.handle(write ? { ...actor, readMode: 'fresh' } : actor, cmd);
    actor.current();
    return { ok: true, data };
  }

  private async handle(actor: PartsActor, cmd: RepairPartsCommand) {
    if (cmd.action === 'todos') {
      const scopes = todoScopes(cmd);
      const items = this.store.waiting(scopes, actor.person.recordId).flatMap(part => {
        const { id, scope, name, repairId, followupId, specialty, version } = part;
        if (!scopes.includes(scope) || cmd.repairId && repairId !== cmd.repairId || cmd.followupId && followupId !== cmd.followupId) return [];
        const count = part.lines.filter(line => canAccept(actor, part, line)).length;
        return count ? [{ id, scope, name, repairId, followupId, specialty, count, version }] : [];
      });
      const result = { items, revision: hash(items) };
      if (!actor.native) return result;
      // Personal ownership or an assignment alone does not grant a building-wide change signal.
      const readable = scopes.filter(scope => PROFESSIONAL_SPECIALTIES.some(specialty =>
        businessVisible(actor, { scope, specialty }, true))).sort();
      if (!readable.length) return result;
      const changes = this.store.changes(readable, cmd).filter(row => businessVisible(actor, row, row.purchasing));
      const changeRevision = hash([actor.principal.accountId, readable, cmd.repairId, cmd.followupId, changes]);
      return { ...result, changeRevision };
    }
    if (cmd.action === 'list') {
      if (cmd.ifRevision !== undefined && typeof cmd.ifRevision !== 'string') invalid();
      const viewer = hash([actor.appId, actor.person.recordId, actor.openId, actor.fingerprint,
        businessAuthorizationIdentityKey(actor.principal), actor.pageRevision, actor.paths,
        actor.person.buildings, actor.person.specialties]);
      const rows = this.store.list(cmd).filter(part => visible(actor, part));
      const specialties = cmd.repairId ? await this.access.checkRelation(cmd, undefined, false) : actor.person.specialties;
      const targets = specialties.map(specialty => ({ scope: cmd.scope, specialty }));
      const permissions = ['stock','borrow','purchase'].filter(source => targets.some(target =>
        source === 'purchase' ? allowed(actor, target, 'purchase', 'create') :
          allowed(actor, target, 'inventory', source === 'borrow' ? 'borrow' : 'create')));
      if (permissions.length || targets.some(t => canRequest(actor, t))) permissions.push('create');
      const items = await Promise.all(rows.filter(part => !cmd.repairId || specialties.includes(part.specialty))
        .map(part => {
          const key = hash([part.id, part.version, viewer]);
          const remote = part.lines.some(row => row.documents.purchase || row.documents.borrow);
          return this.reads.get(key, () => this.present(actor, part), remote ? 'cache' : 'share');
        }));
      // Compare only after projecting current receipts and actions, including a transition to an empty list.
      const revision = hash([viewer, cmd.scope, cmd.repairId, cmd.followupId, specialties, permissions, items]);
      if (cmd.ifRevision === revision) return { revision, unchanged: true as const, items: [], permissions };
      return { items, permissions, revision };
    }
    if (cmd.action === 'options') return this.options(actor, cmd);
    if (cmd.action === 'candidates') {
      const { part, line } = this.target(actor, cmd);
      await this.access.checkRelation(part, part.specialty);
      const view = await this.present(actor, part);
      if (!view.lines.find(l => l.id === line.id)?.actions.includes('bind')) deny();
      return { items: await this.candidates(actor, part, line, cmd.kind, text(cmd.query ?? '', 200, true)) };
    }
    if (cmd.action !== 'create' && cmd.action !== 'act' || !hexId(cmd.mutationId)) invalid();
    const mutation = { id: cmd.mutationId, hash: hash([actor.person.recordId, cmd]) };
    const original = this.store.replay(mutation);
    if (original) {
      if (!visible(actor, original)) deny();
      await this.access.checkRelation(original, original.specialty);
      const item = await this.present(actor, original);
      this.store.replay(mutation);
      return { item };
    }
    const part = cmd.action === 'create' ? await this.create(actor, cmd, mutation) : await this.act(actor, cmd, mutation);
    const item = await this.present(actor, part);
    this.store.replay(mutation); // An already finished task may have reported definitive failure during refresh.
    return { item };
  }

  private target(actor: PartsActor, cmd: RepairPartsCommand & { partId: string; lineId: string }) {
    if (!hexId(cmd.partId) || !hexId(cmd.lineId)) invalid();
    const part = this.store.get(cmd.partId);
    const line = part?.lines.find(row => row.id === cmd.lineId);
    if (!part || !line || part.scope !== cmd.scope || cmd.repairId && part.repairId !== cmd.repairId ||
      cmd.followupId && part.followupId !== cmd.followupId || !visible(actor, part)) deny();
    return { part, line };
  }

  private async options(actor: PartsActor, cmd: Extract<RepairPartsCommand, { action: 'options' }>) {
    if (!validSource(cmd.source) || cmd.sourceScope !== undefined && !scopeValid(cmd.sourceScope)) invalid();
    const query = text(cmd.query ?? '', 200, true);
    let source = cmd.sourceScope ?? cmd.scope;
    let specialty = text(cmd.specialty ?? '', 32, true);
    if (cmd.partId || cmd.lineId) {
      const { part, line } = this.target(actor, { ...cmd, partId: cmd.partId!, lineId: cmd.lineId! });
      await this.access.checkRelation(part, part.specialty, false);
      if (line.documents.borrow || line.documents.purchase) {
        cmd = { ...cmd, source: 'stock', sourceScope: part.scope };
        source = part.scope;
      }
      if (specialty && specialty !== part.specialty) deny();
      specialty = part.specialty;
    } else if (cmd.repairId) {
      const specialties = await this.access.checkRelation(cmd, specialty, false);
      if (!specialty && specialties.length === 1) specialty = specialties[0];
    }
    const target = { scope: cmd.scope, specialty };
    const assignees = specialty && (canRequest(actor, target) || canTake(actor, target, cmd))
      ? this.access.assignees(actor, target, cmd) : [];
    if (cmd.source === 'purchase') {
      const items = specialty && !allowed(actor, target, 'purchase', 'create') ? [] :
        await this.purchase.options(actor, cmd.scope, specialty, query);
      return { items, assignees };
    }
    if (cmd.source === 'borrow' && (source === cmd.scope || specialty && !canTake(actor, target, cmd)) ||
        specialty && !allowed(actor, { scope: source, specialty }, 'inventory', 'read')) return { items: [], assignees };
    const items = await this.inventory.options(actor, source, specialty, cmd.source === 'borrow' ? 'borrow' : 'outbound', query);
    const locations = specialty && cmd.source === 'stock' && (allowed(actor, target, 'inventory', 'create') || allowed(actor, target, 'inventory', 'confirm'))
      ? await this.inventory.locations(actor, cmd.scope) : undefined;
    return { items: items.filter(row => cmd.source !== 'borrow' ||
      canTake(actor, { ...target, specialty: row.specialty! }, cmd)), assignees, locations };
  }

  private async create(actor: PartsActor, cmd: Extract<RepairPartsCommand, { action: 'create' }>, mutation: PartsMutation) {
    if (!recordId(cmd.repairId) || !recordId(cmd.followupId) || !quantity(cmd.quantity) ||
      !Array.isArray(cmd.lines) || !cmd.lines.length || cmd.lines.length > 100 ||
      cmd.lines.some(l => !quantity(l?.quantity)) || cmd.lines.reduce((sum, l) => sum + l.quantity, 0) !== cmd.quantity) invalid();
    const specialty = text(cmd.specialty, 32);
    const target = { scope: cmd.scope, specialty };
    await this.access.checkRelation(cmd, specialty);
    const sku = text(cmd.sku ?? '', 120, true);
    const lines: PartsLine[] = cmd.lines.map(line => {
      if (!validSource(line.source) || line.source === 'borrow' && (!scopeValid(line.sourceScope) || line.sourceScope === cmd.scope) ||
        line.source !== 'borrow' && line.sourceScope && line.sourceScope !== cmd.scope ||
        [line.inventoryRecordId, line.catalogRecordId, line.assignee].some(v => v && !recordId(v))) invalid();
      const self = canTake(actor, target, line);
      if (!self && !canRequest(actor, target)) deny();
      const selected = line.assignee && line.assignee !== actor.person.recordId ? line.assignee : undefined;
      if (!selected && !self) throw new BadRequestException('请指定有对应楼栋和专业权限的接单人');
      const assigned = selected ? this.access.assignees(actor, target, line, selected)[0] : undefined;
      if (selected && !assigned) deny();
      return { id: id(), source: line.source, quantity: line.quantity, used: 0, documents: {},
        sourceScope: line.sourceScope, assignee: assigned?.id ?? actor.person.recordId, assigneeName: assigned?.name ?? actor.person.name,
        inventoryRecordId: line.inventoryRecordId || undefined, catalogRecordId: line.catalogRecordId || undefined,
        status: assigned ? '待接单' : '待办理' };
    });
    actor.current();
    return this.store.save({ id: id(), repairId: cmd.repairId, followupId: cmd.followupId, scope: cmd.scope, specialty,
      name: text(cmd.name), specification: text(cmd.specification ?? '', 500, true), unit: text(cmd.unit, 32), sku,
      quantity: cmd.quantity, used: 0, version: 0, status: '', owner: actor.person.recordId, lines }, 0, mutation);
  }

  private async candidates(actor: PartsActor, part: PartsRecord, line: PartsLine, kind?: RepairPartsDocument, query = '', selected?: string) {
    const kinds = bindingKinds(actor, part, line).filter(k => !kind || kind === k);
    if (!kinds.length) deny();
    const docs = (await Promise.all(kinds.map(k => k === 'purchase' ? this.purchase.candidates(part, selected) :
      this.inventory.candidates(actor, part, line, k)))).flat();
    const seen = new Set<string>();
    return docs.filter(doc => {
      const key = doc.kind + ':' + doc.recordId;
      if (seen.has(key)) stale();
      seen.add(key);
      return (!selected || doc.recordId === selected) && doc.label.toLowerCase().includes(query.toLowerCase());
    }).map(doc => ({ ...doc, availableQuantity: this.store.available(doc.kind, doc.recordId, doc.quantity) }))
      .filter(doc => doc.availableQuantity > 0);
  }

  private async inspect(actor: PartsActor, part: PartsRecord, line: PartsLine, allocations: Allocation[]): Promise<RepairPartsOp[]> {
    const mine = actor.person.recordId === line.assignee;
    if (line.status === '待接单') return canAccept(actor, part, line) ? ['accept'] : [];
    if (line.pending) {
      // A new reservation may still be between the original service call and saving its receipt.
      if (line.status === '办理中' && !line.taskId && Date.now() - line.pending.startedAt < 30000) return [];
      const receipt = line.pending.op === 'purchase' ? this.purchase.observeApplication(part, line) : await this.inventory.observe(part, line);
      if (receipt) allocations.push(receipt);
      if (line.pending && ['approve-outbound','reject-outbound','confirm-outbound'].includes(line.pending.op)) {
        const op = line.pending.op;
        await this.inventory.outboundActions(actor, part, line);
        if (line.used || ['已驳回','审批通过，出库同步中','驳回同步中'].includes(line.status)) finish(line, line.status);
        else if (line.pending?.op === op) return [];
      }
      if (line.pending && !(line.documents.purchase && procurement.includes(line.pending.op))) return [];
    }
    if (line.documents.outbound) {
      const next = await this.inventory.outboundActions(actor, part, line);
      // Issuing stock from the receiving warehouse never closes the original return obligation.
      if (line.documents.borrow && line.returnStatus && line.returnStatus !== '无需归还' &&
          (line.used === line.quantity || line.status === '已驳回')) {
        line.status = line.returnStatus;
        return this.inventory.borrowActions(actor, part, line);
      }
      return next;
    }
    if (line.documents.purchase && !line.documents.inbound) {
      const next = await this.purchase.actions(actor, part, line);
      if (!['采购完成（已入库）','物品签收已入库'].includes(line.status)) return next;
      const receipt = await this.inventory.findPurchaseInbound(actor, part, line);
      if (!receipt) {
        line.message = '采购已完成，未核实唯一入库来源，请核对原出库单';
        return bindingKinds(actor, part, line).length ? ['bind'] : [];
      }
      allocations.push(receipt);
    }
    const actions: RepairPartsOp[] = [];
    if (line.documents.borrow) {
      if (line.status === '已撤销') return [];
      actions.push(...await this.inventory.borrowActions(actor, part, line));
      if (line.status !== '无需归还' &&
          !(line.status === '待借入方归还' && actions.includes('report-return'))) return actions;
    }
    if (!line.documents.purchase && !line.documents.borrow && !line.documents.inbound) {
      if (!mine || !canTake(actor, part, line)) return [];
      if (line.source === 'stock') actions.push('inbound','outbound');
      else actions.push(line.source);
    } else if (allowed(actor, part, 'inventory', 'create') &&
      (!line.documents.purchase || await this.purchase.canIssue(actor, part, line))) actions.push('outbound');
    if (bindingKinds(actor, part, line).length) actions.push('bind');
    return actions;
  }

  private async present(actor: PartsActor, part: PartsRecord, retry = true): Promise<RepairPart> {
    const allocations: Allocation[] = [];
    const unavailable = new Set<string>();
    const readWarning = '原单据暂时无法核实，请刷新后重试';
    const before = hash(part.lines);
    const actions = await Promise.all(part.lines.map(async line => {
      try {
        const next = await this.inspect(actor, part, line, allocations);
        if (line.message === readWarning) delete line.message;
        return next;
      } catch {
        // Only this viewer failed to verify the document. Do not publish their
        // warning as a shared change or replace a durable task receipt.
        unavailable.add(line.id);
        return [];
      }
    }));
    actor.current();
    try {
      if (hash(part.lines) !== before) this.store.save(part, part.version, undefined, allocations);
      else if (this.store.get(part.id)?.version !== part.version) stale();
    } catch (error) {
      if (!retry || !(error instanceof ConflictException)) throw error;
      return this.present(actor, this.store.get(part.id) ?? stale(), false);
    }
    const { owner, ...item } = part;
    return { ...item, lines: part.lines.map(({ pending, fingerprint, rejectedMutation, outboundVersion, submittedImmediate, returnStatus, ...row }, i) =>
      ({ ...row, ...(unavailable.has(row.id) ? { message: readWarning } : {}), actions: actions[i] })) };
  }

  private async act(actor: PartsActor, cmd: PartsAct, mutation: PartsMutation) {
    const { part, line } = this.target(actor, cmd);
    if (cmd.version !== part.version) stale();
    if (!cmd.payload || typeof cmd.payload !== 'object' || Array.isArray(cmd.payload)) invalid();
    validateFiles(cmd);
    await this.access.checkRelation(part, part.specialty);
    const view = await this.present(actor, part);
    if (view.version !== cmd.version) stale();
    if (!view.lines.find(l => l.id === line.id)?.actions.includes(cmd.op)) deny();
    if (cmd.op === 'accept') {
      line.status = '待办理';
      return this.store.save(part, cmd.version, mutation);
    }
    if (cmd.op === 'bind') {
      const { kind, recordId: selected } = cmd.payload;
      if (!recordId(selected)) invalid();
      const candidates = await this.candidates(actor, part, line, kind, '', selected);
      if (candidates.length !== 1 || candidates[0].availableQuantity < line.quantity) stale();
      if (candidates[0].kind === 'purchase') {
        // A previously failed local application is not proof of another order's checkbox.
        delete line.submittedImmediate;
        delete line.immediateOutbound;
      }
      const receipt = attach(line, candidates[0]);
      actor.current();
      return this.store.save(part, cmd.version, mutation, [receipt]);
    }
    if (cmd.op === 'order' && (!quantity(cmd.payload.actualQuantity) ||
      cmd.payload.actualQuantity! < this.store.allocated('purchase', line.documents.purchase!))) {
      throw new BadRequestException('下单数量不能少于已关联的维修需求数量');
    }
    if (cmd.op === 'purchase') {
      const choice = cmd.payload.shared?.immediateOutbound;
      if (choice !== undefined && typeof choice !== 'boolean') invalid();
      line.submittedImmediate = choice === true;
      line.immediateOutbound = line.submittedImmediate;
    }
    line.pending = { mutationId: mutation.id, op: cmd.op, previous: line.status, actor: actor.person.recordId, startedAt: Date.now() };
    line.fingerprint = actor.fingerprint;
    line.status = '办理中';
    delete line.message;
    const reserved = this.store.save(part, cmd.version, mutation);
    if (reserved !== part) return reserved;
    let receipt: Allocation | undefined;
    let dispatched = false;
    const committing = () => { dispatched = true; };
    try {
      if (procurement.includes(cmd.op)) await this.purchase.dispatch(actor, part, line, cmd, committing);
      else receipt = await this.inventory.dispatch(actor, part, line, cmd, committing);
    } catch (error) {
      const details = error instanceof HttpException ? error.getResponse() as { code?: string; writeDisposition?: string } : undefined;
      const safe = !dispatched || isInventoryOutboundAcceptanceDefinitelyNotWrittenError(error) ||
        details?.writeDisposition === 'definitely-not-written' || typeof details?.code === 'string' && details.code.endsWith('_NOT_WRITTEN') ||
        (error instanceof HttpException && [400,401,403,404].includes(error.getStatus()) && details?.writeDisposition !== 'unknown-result');
      if (safe && line.pending) {
        finish(line, line.pending.previous);
        line.message = '本次操作未受理，请核对后重试';
      } else {
        line.status = '待核对';
        line.message = '原操作结果待核对，请勿重复提交';
      }
      this.store.save(part, part.version, undefined, [], { id: mutation.id, line,
        failure: safe ? (error instanceof HttpException ? error.getStatus() : 409) : undefined });
      if (error instanceof HttpException) throw error;
      throw new ServiceUnavailableException(safe ? '操作尚未受理，请重新核对' : '原操作结果待核对，请勿重复提交');
    }
    return this.store.save(part, part.version, undefined, receipt ? [receipt] : [], { id: mutation.id, line });
  }
}
