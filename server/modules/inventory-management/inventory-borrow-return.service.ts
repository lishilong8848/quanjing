import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { createHash } from 'node:crypto';
import type { AccessPrincipal } from '../../../shared/access-control.interface';
import { canPerformBusinessAction } from '../../../shared/business-permissions';
import { PROFESSIONAL_SPECIALTIES, normalizeProfessionalScope } from '../../../shared/professional-access';
import { WAREHOUSE_BUILDINGS } from '../../../shared/inventory-management.interface';
import { recordProfessionalSpecialty } from '../../common/access/professional-record-scope';
import { BORROW_FIELDS } from '../../../shared/inventory-borrow-schema';
import {
  BORROW_RETURN_FIELDS as F,
  BORROW_RETURN_STAGE_LABELS,
  hasBorrowReturnEvidence,
  parseBorrowReturnEvidence,
  type InventoryBorrowReturnAction,
  type InventoryBorrowReturnDetail,
  type InventoryBorrowReturnRequest,
} from '../../../shared/inventory-borrow-return';
import { AccessConfigurationService } from '../../common/access/access-configuration.service';
import { AccessConfigurationDirectory } from '../../common/access/access-configuration.directory';
import { feishuIdentityFingerprint } from '../../common/access/feishu-access-approved-grants';
import {
  extractDisplayText,
  extractNumberValue,
  getRecordId,
  type BitableRecordItem,
} from '../../common/feishu/bitable-direct-read';
import { InventoryWarehouseRoleDirectory } from '../inventory-outbound-approval/inventory-warehouse-role-directory';
import { extractLinkedRecordIds } from '../contract-management/contract-management.mapper';
import { borrowLedgerSpecialty, InventoryBorrowService } from './inventory-borrow.service';
import { readInventoryUnit } from './inventory-inbound-catalog.rules';
import {
  InventoryBorrowStore,
  type BorrowPlan,
  type BorrowReturnCommand,
  type BorrowReturnState,
} from './inventory-borrow.store';
import { InventoryManagementService } from './inventory-management.service';
import {
  InventoryMovementOperationCoordinator,
  inventoryStockResource,
} from './inventory-movement-operation-coordinator';
import { parseDeterministicDateTime, readBorrowRecordTerms } from './inventory-management.mapper';
import { readMovementCorrection } from './inventory-movement-correction';
import {
  InventoryWorkflowGateway,
  InventoryWorkflowRecordNotFoundError,
  inventoryRecordPutWasRejected,
} from './inventory-workflow.gateway';

type Source = { appToken: string; borrow: string; inventory: string };
type Side = BorrowReturnCommand['side'];
type Actor = { openId: string; name: string };
const tableName = '借调填写';
const digest = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex');
const unverified = () =>
  new ServiceUnavailableException({
    code: 'BORROW_RETURN_UNVERIFIED',
    message: '归还办理结果待核对，请保留原申请并按原编号核对',
  });
const notWritten = (message: string) => new ConflictException({ code: 'BORROW_RETURN_NOT_WRITTEN', message });
const lastState = (plan: BorrowPlan) => plan.returnHistory?.at(-1)?.next;
const sideFor = (state?: BorrowReturnState): Side =>
  state?.stage === 'awaiting-receipt' ? 'source' : 'destination';
const text = (row: BitableRecordItem, key: string) => extractDisplayText(row.fields?.[key]).trim();

function checkRequest(input: InventoryBorrowReturnRequest): InventoryBorrowReturnRequest {
  if (
    !input ||
    !['report-return', 'extend', 'confirm-receipt'].includes(input.action) ||
    !/^[a-zA-Z0-9_-]{8,128}$/.test(
      typeof input.clientMutationId === 'string' ? input.clientMutationId : '',
    ) ||
    typeof input.revision !== 'string' ||
    input.revision.length > 128 ||
    !input.revision.trim()
  )
    throw new BadRequestException('归还申请标识或操作无效');
  const returnedAt =
    typeof input.returnedAt === 'string' ? parseDeterministicDateTime(input.returnedAt) : null;
  const expectedReturnAt =
    typeof input.expectedReturnAt === 'string' ? parseDeterministicDateTime(input.expectedReturnAt) : null;
  if (
    (input.action === 'report-return' ? !returnedAt : input.returnedAt !== undefined) ||
    (input.action === 'extend' ? !expectedReturnAt : input.expectedReturnAt !== undefined)
  )
    throw new BadRequestException('请填写本次操作对应的归还时间');
  return {
    action: input.action,
    revision: input.revision,
    clientMutationId: input.clientMutationId,
    ...(returnedAt ? { returnedAt } : {}),
    ...(expectedReturnAt ? { expectedReturnAt } : {}),
  };
}

export function validBorrowReturnRow(row: BitableRecordItem, plan: BorrowPlan, state = lastState(plan)): boolean {
  const completed = state?.stage === 'completed';
  const proof = parseBorrowReturnEvidence(row.fields?.[F.evidence]);
  const itemIds = extractLinkedRecordIds(row.fields?.['物品类别号']);
  const correction = readMovementCorrection(row, 'borrow');
  if (
    state
      ? !proof || Object.keys(state).some((key) => proof[key] !== state[key])
      : hasBorrowReturnEvidence(row.fields?.[F.evidence])
  )
    return false;
  const label = text(row, F.stageLabel);
  const expectedLabel =
    BORROW_RETURN_STAGE_LABELS[
      state?.stage || (plan.request.requiresReturn ? 'awaiting-return' : 'not-required')
    ];
  if ((state || label) && label !== expectedLabel) return false;
  const dateMatches = (name: string, value: string | null | undefined) =>
    value
      ? parseDeterministicDateTime(row.fields?.[name]) === new Date(value).toISOString()
      : row.fields?.[name] == null || text(row, name) === '';
  return Boolean(
    plan.completed &&
    plan.records.inventory &&
    plan.records.borrow === plan.completed.recordId &&
    getRecordId(row) === plan.completed.recordId &&
    text(row, BORROW_FIELDS.mutation) === '借调:' + plan.key &&
    text(row, BORROW_FIELDS.fingerprint) === plan.fingerprint &&
    text(row, '借出楼栋') === plan.request.building &&
    (plan.ledgerFields ? itemIds.length === 0 : itemIds.length === 1 && itemIds[0] === plan.request.catalogRecordId) &&
    (correction ? correction.original.occurredAt === new Date(plan.request.occurredAt).toISOString() : dateMatches('借调时间', plan.request.occurredAt)) &&
    text(row, BORROW_FIELDS.destination) === plan.request.destinationBuilding &&
    text(row, BORROW_FIELDS.requiresReturn) === (plan.request.requiresReturn ? '是' : '否') &&
    (correction?.original.quantity ?? extractNumberValue(row.fields?.['借调数量'])) === plan.request.quantity &&
    text(row, BORROW_FIELDS.sourceId) === (completed ? '' : plan.sourceInventoryId) &&
    text(row, BORROW_FIELDS.destinationId) === (completed ? '' : plan.records.inventory) &&
    (!plan.request.requiresReturn || text(row, '物品状态') === (completed ? '已归还' : '未归还')) &&
    dateMatches('预期归还时间', state?.expectedReturnAt || plan.request.expectedReturnAt) &&
    dateMatches(F.returnedAt, state?.returnedAt) &&
    dateMatches(F.confirmedAt, state?.confirmedAt),
  );
}

export function borrowReturnOperationKeys(plan: BorrowPlan) {
  const { building, destinationBuilding, sku } = plan.request;
  return [
    'borrow-return:' + plan.key,
    inventoryStockResource(building, sku),
    inventoryStockResource(destinationBuilding, sku),
  ];
}

@Injectable()
export class InventoryBorrowReturnService {
  private readonly logger = new Logger(InventoryBorrowReturnService.name);
  private recovering?: Promise<void>;
  private recoveryCursor = 0;
  constructor(
    private readonly store: InventoryBorrowStore,
    private readonly borrows: InventoryBorrowService,
    private readonly gateway: InventoryWorkflowGateway,
    private readonly coordinator: InventoryMovementOperationCoordinator,
    private readonly roles: InventoryWarehouseRoleDirectory,
    private readonly access: AccessConfigurationService,
    private readonly management: InventoryManagementService,
    private readonly people: AccessConfigurationDirectory,
  ) {}

  private current(principal: AccessPrincipal) {
    if (!principal.accountId || principal.requiresPasswordChange)
      throw new ForbiddenException('请使用本人账号查看借调');
    const current = this.access.currentPrincipal(principal.accountId, principal.authorizationVersion);
    if (!current || current.accountId !== principal.accountId || current.requiresPasswordChange)
      throw new ForbiddenException('当前账号权限已变化');
    return current;
  }
  private async lookup(recordId: string, principal: AccessPrincipal) {
    if (!/^rec[A-Za-z0-9_-]{1,125}$/.test(recordId)) throw new BadRequestException('借调记录标识无效');
    const current = this.current(principal);
    const plan = await this.store.getByBorrowRecord(recordId);
    if (!plan?.completed) return undefined;
    const visible = [plan.request.building, plan.request.destinationBuilding].some((building) =>
      (['read', 'borrow'] as const).some((action) =>
        canPerformBusinessAction(current, {
          module: 'inventory',
          action,
          building,
          specialty: plan.specialty,
        }),
      ),
    );
    if (!visible) throw new ForbiddenException('没有查看该借调记录的权限');
    return plan;
  }

  private async actor(plan: BorrowPlan, principal: AccessPrincipal, side: Side): Promise<Actor | undefined> {
    if (principal.impersonation) return undefined;
    const building = side === 'source' ? plan.request.building : plan.request.destinationBuilding;
    const scope = { module: 'inventory', action: 'borrow', building, specialty: plan.specialty } as const;
    if (!canPerformBusinessAction(this.current(principal), scope)) return undefined;
    const members = await this.roles.resolveApprovers(building, true);
    const current = this.current(principal);
    if (!canPerformBusinessAction(current, scope)) return undefined;
    const { accounts, appId } = this.access.snapshot();
    const usable = accounts.filter(
      (a) =>
        a.enabled &&
        !a.deleted &&
        !a.permissionsRevoked &&
        !a.reactivationRequired &&
        a.personnelActive !== false,
    );
    const account = usable.find((a) => a.id === current.accountId);
    if (!appId || !account) return undefined;
    let matches: Actor[] = [];
    if (account.kind === 'feishu' && account.appId === appId) {
      matches = members.filter((m) => account.id === 'feishu-' + feishuIdentityFingerprint(appId, m.openId));
    } else if (
      account.loginMethod === 'personnel-password' &&
      account.personnelActive === true &&
      account.personnelAppId === appId
    ) {
      const directory = await this.people.read();
      if (!directory.personnelComplete || directory.appId !== appId || !directory.employmentState?.complete)
        return undefined;
      const entries = directory.employmentState.entries.filter(
        (p) => p.personnelIdentity === (account.personnelIdentity || account.id),
      );
      if (
        entries.length === 1 &&
        !entries[0].inactive &&
        entries[0].openId &&
        directory.employmentState.entries.filter((p) => p.openId === entries[0].openId).length === 1
      )
        matches = members.filter((m) => m.openId === entries[0].openId);
    }
    const ids = new Set(matches.map((m) => m.openId));
    return ids.size === 1 &&
      /^ou_[a-zA-Z0-9_-]+$/.test(matches[0].openId) &&
      canPerformBusinessAction(this.current(principal), scope)
      ? { openId: matches[0].openId, name: current.displayName || matches[0].name }
      : undefined;
  }

  private detail(plan: BorrowPlan, verified: boolean, actor?: Actor, row?: BitableRecordItem): InventoryBorrowReturnDetail {
    const state = lastState(plan),
      receipt = plan.completed!;
    const correction = verified && row ? readMovementCorrection(row, 'borrow') : undefined;
    const revision = state?.revision || 'initial';
    const stage =
      !verified || plan.pendingReturn
        ? 'unverified'
        : !receipt.requiresReturn
          ? 'not-required'
          : state?.stage || 'awaiting-return';
    const actions: InventoryBorrowReturnAction[] = !actor
      ? []
      : stage === 'awaiting-return'
        ? ['report-return', 'extend']
        : stage === 'awaiting-receipt'
          ? ['confirm-receipt', 'extend']
          : [];
    return {
      recordId: receipt.recordId,
      stage,
      actions,
      revision: correction ? digest([revision, correction.corrected]) : revision,
      sourceBuilding: receipt.building,
      destinationBuilding: receipt.destinationBuilding,
      itemName: receipt.itemName,
      sku: receipt.sku,
      unit: receipt.unit,
      quantity: correction?.corrected.quantity ?? receipt.quantity,
      expectedReturnAt: state?.expectedReturnAt || receipt.expectedReturnAt,
      returnedAt: state?.returnedAt || null,
      confirmedAt: state?.confirmedAt || null,
      reportedBy: state?.reportedBy,
      confirmedBy: state?.confirmedBy,
    };
  }
  async getDetail(recordId: string, principal: AccessPrincipal): Promise<InventoryBorrowReturnDetail> {
    const original = await this.lookup(recordId, principal);
    if (!original) return this.readHistorical(recordId, principal);
    return this.coordinator.run(borrowReturnOperationKeys(original), async () => {
      const plan = (await this.store.get(original.key))!;
      if (await this.store.getCancellation(recordId)) throw new ConflictException('该借调已受理撤销');
      const source = await this.borrows.returnSource(plan);
      const row = await this.gateway.getRecord(source.appToken, source.borrow, recordId, tableName);
      if (plan.pendingReturn) {
        if (!(await this.reconcile(source, plan, row))) return this.detail(plan, false);
      }
      return this.verifiedDetail(plan, row, principal);
    });
  }

  private async readHistorical(
    recordId: string,
    principal: AccessPrincipal,
  ): Promise<InventoryBorrowReturnDetail> {
    const source = await this.borrows.borrowSource();
    let row: BitableRecordItem;
    try {
      row = await this.gateway.getRecord(source.appToken, source.borrow, recordId, tableName);
    } catch (error) {
      if (error instanceof InventoryWorkflowRecordNotFoundError)
        throw new NotFoundException('未找到原借调记录');
      throw error;
    }
    if (getRecordId(row) !== recordId) throw new NotFoundException('未找到原借调记录');
    const terms = readBorrowRecordTerms(row.fields || {});
    const from = WAREHOUSE_BUILDINGS.find((b) => b === text(row, '借出楼栋'));
    const to = WAREHOUSE_BUILDINGS.find((b) => b === terms.destinationBuilding);
    const involved = WAREHOUSE_BUILDINGS.filter((b) => b === from || b === to);
    const current = this.current(principal);
    const allowed = (person: AccessPrincipal, building: string, specialty: string) =>
      canPerformBusinessAction(person, { module: 'inventory', action: 'read', building, specialty });
    if (!involved.some((b) => PROFESSIONAL_SPECIALTIES.some((s) => allowed(current, b, s))))
      throw new ForbiddenException('没有查看该借调记录的权限');

    const proof = parseBorrowReturnEvidence(row.fields?.[F.evidence]);
    const sourceInventoryId = text(row, BORROW_FIELDS.sourceId) ||
      (proof?.stage === 'completed' && typeof proof.sourceInventoryId === 'string' ? proof.sourceInventoryId : '');
    let stock: BitableRecordItem | undefined;
    if (from && /^rec[A-Za-z0-9_-]{1,128}$/.test(sourceInventoryId)) {
      try {
        const item = await this.gateway.getRecord(source.appToken, source.inventory, sourceInventoryId, '库存台账');
        if (getRecordId(item) === sourceInventoryId && text(item, '楼栋') === from) stock = item;
      } catch (error) {
        if (!(error instanceof InventoryWorkflowRecordNotFoundError)) throw error;
      }
    }
    // An unverified specialty cannot grant a specialty-limited reader access to the line.
    const raw = [recordProfessionalSpecialty(row), stock && borrowLedgerSpecialty(stock)].filter((value): value is string => Boolean(value));
    const parts = raw.flatMap((value) => value.split(/[、,，;；/]/u).map((s) => s.trim()));
    const specialties =
      parts.length && parts.every((s) => normalizeProfessionalScope(s).length === 1)
        ? normalizeProfessionalScope(parts)
        : PROFESSIONAL_SPECIALTIES;
    const fresh = this.current(principal);
    if (!involved.some((b) => specialties.every((s) => allowed(fresh, b, s))))
      throw new ForbiddenException('没有查看该专业借调记录的权限');
    const quantity = extractNumberValue(row.fields?.['借调数量']);
    if (quantity === null || quantity <= 0)
      throw new ConflictException('历史借调数量缺失或无效，请核对原记录');
    const manual = !text(row, BORROW_FIELDS.mutation) && !hasBorrowReturnEvidence(row.fields?.[F.evidence]);
    const stage =
      manual && text(row, '物品状态') === '已归还' && terms.status === '已归还'
        ? 'completed'
        : manual && terms.status === '无需归还'
          ? 'not-required'
          : 'unverified';
    return {
      recordId,
      legacyReadOnly: true,
      stage,
      revision: 'legacy-read-only',
      actions: [],
      sourceBuilding: from || '待核对',
      destinationBuilding: to || '待核对',
      itemName: text(row, '名称') || (stock && text(stock, '名称')) || '名称待核对',
      sku: text(row, '物品类别号（单选）') || (stock && text(stock, '物品类别号')) || '',
      quantity,
      unit: readInventoryUnit(text(row, '计数单位') ? row.fields?.计数单位 : stock?.fields?.计数单位),
      expectedReturnAt: terms.expectedReturnAt,
      returnedAt: parseDeterministicDateTime(row.fields?.[F.returnedAt]),
      confirmedAt: null,
    };
  }
  private async verifiedDetail(plan: BorrowPlan, row: BitableRecordItem, principal: AccessPrincipal) {
    const ok = validBorrowReturnRow(row, plan);
    const canAct = ok && plan.completed?.requiresReturn && lastState(plan)?.stage !== 'completed';
    return this.detail(
      plan,
      ok,
      canAct ? await this.actor(plan, principal, sideFor(lastState(plan))) : undefined,
      row,
    );
  }

  private acknowledgedDetail(plan: BorrowPlan, row: BitableRecordItem, verifiedSide: Side, actor: Actor) {
    // A confirmed write must not become a failure because the next floor's roster is slow or offline.
    // The next handler's GET independently verifies their own role and available actions.
    return this.detail(
      plan,
      validBorrowReturnRow(row, plan),
      sideFor(lastState(plan)) === verifiedSide ? actor : undefined,
      row,
    );
  }

  async apply(
    recordId: string,
    raw: InventoryBorrowReturnRequest,
    principal: AccessPrincipal,
  ): Promise<InventoryBorrowReturnDetail> {
    const input = checkRequest(raw),
      original = await this.lookup(recordId, principal);
    if (!original) throw new NotFoundException('没有可核对的原借调入账凭证');
    return this.coordinator.run(borrowReturnOperationKeys(original), async () => {
      const plan = (await this.store.get(original.key))!;
      if (await this.store.getCancellation(recordId)) throw new ConflictException('该借调已受理撤销');
      const state = lastState(plan),
        fingerprint = digest(input);
      const prior = plan.returnHistory?.find((c) => c.id === input.clientMutationId);
      const pending = plan.pendingReturn;
      const same = prior || (pending?.id === input.clientMutationId ? pending : undefined);
      if (same && (same.owner !== principal.accountId || same.fingerprint !== fingerprint))
        throw unverified();
      const side = same?.side || sideFor(state);
      const actor = await this.actor(plan, principal, side);
      if (!actor || (same && same.actorOpenId !== actor.openId))
        throw new ForbiddenException('请由该办理楼栋当前有借调权限的库房管理员操作');
      const source = await this.borrows.returnSource(plan);
      let row = await this.gateway.getRecord(source.appToken, source.borrow, recordId, tableName);
      if (prior) return this.acknowledgedDetail(plan, row, side, actor);
      if (pending) {
        if (!(await this.reconcile(source, plan, row))) throw unverified();
        if (same) return this.acknowledgedDetail(plan, row, side, actor);
        throw notWritten('另一笔归还办理已完成，请刷新记录');
      }
      if (!validBorrowReturnRow(row, plan)) throw notWritten('借调记录与原入账凭证不一致，请先核对原单');
      const detail = this.detail(plan, true, actor, row);
      if (input.revision !== detail.revision)
        throw notWritten('借调状态已变化，请刷新后再办理');
      if (!detail.actions.includes(input.action)) throw notWritten('当前阶段不能执行该操作');
      const command = this.command(plan, input, principal, actor, fingerprint, row);
      const schemas = await this.gateway.getFieldSchemas(source.appToken, source.borrow, tableName);
      for (const [key, type] of [
        [F.evidence, 1],
        [F.stageLabel, 1],
        [F.returnedAt, 5],
        [F.confirmedAt, 5],
      ] as const) {
        if (!schemas.some((f) => f.fieldName === key && f.type === type && f.fieldId))
          throw notWritten('借调填写表尚未配置归还办理字段：' + key);
      }
      const nativeStatus = schemas.find((f) => f.fieldName === '物品状态');
      const targetStatus = input.action === 'confirm-receipt' ? '已归还' : '未归还';
      if (nativeStatus?.type !== 3 || !nativeStatus.optionNames?.includes(targetStatus))
        throw notWritten('借调填写表的物品状态选项缺失：' + targetStatus);
      if (input.action === 'confirm-receipt') {
        try {
          await this.borrows.verifyReturnStock(plan, 'before', false, schemas);
        } catch (error) {
          if (error instanceof ConflictException) throw notWritten(error.message);
          throw error;
        }
      }
      // Inventory and field reads can be slow. Recheck both the actor and the exact version before dispatch.
      const fresh = await this.actor(plan, principal, side);
      if (fresh?.openId !== actor.openId) throw new ForbiddenException('办理人的库房职责已变化');
      row = await this.gateway.getRecord(source.appToken, source.borrow, recordId, tableName);
      if (!validBorrowReturnRow(row, plan) || this.detail(plan, true, actor, row).revision !== input.revision)
        throw notWritten('借调记录已变化，请刷新后再办理');
      await this.store.claimReturn(plan.key, command);
      plan.pendingReturn = command;
      const next = command.next;
      const fields: Record<string, unknown> = {
        [F.evidence]: JSON.stringify(next),
        [F.stageLabel]: BORROW_RETURN_STAGE_LABELS[next.stage],
        [F.returnedAt]: next.returnedAt ? Date.parse(next.returnedAt) : null,
        [F.confirmedAt]: next.confirmedAt ? Date.parse(next.confirmedAt) : null,
        预期归还时间: Date.parse(next.expectedReturnAt),
        物品状态: next.stage === 'completed' ? '已归还' : '未归还',
      };
      if (next.stage === 'completed') {
        fields[BORROW_FIELDS.sourceId] = null;
        fields[BORROW_FIELDS.destinationId] = null;
      }
      let rejection = false;
      try {
        await this.gateway.updateRecord(source.appToken, source.borrow, recordId, fields, tableName);
      } catch (error) {
        rejection = inventoryRecordPutWasRejected(error);
      }
      try {
        row = await this.gateway.getRecord(source.appToken, source.borrow, recordId, tableName);
      } catch {
        throw unverified();
      }
      if (!(await this.reconcile(source, plan, row))) {
        if (rejection && validBorrowReturnRow(row, plan)) {
          await this.store.save(plan.key, (p) => {
            if (p.pendingReturn?.next.revision === next.revision) delete p.pendingReturn;
          });
          throw notWritten('飞书未接受本次归还办理，请核对原单后重试');
        }
        throw unverified();
      }
      return this.acknowledgedDetail(plan, row, side, actor);
    });
  }

  private command(
    plan: BorrowPlan,
    input: InventoryBorrowReturnRequest,
    principal: AccessPrincipal,
    actor: Actor,
    fingerprint: string,
    row: BitableRecordItem,
  ): BorrowReturnCommand {
    const previous = lastState(plan),
      side = sideFor(previous),
      requestedAt = new Date().toISOString();
    const correction = readMovementCorrection(row, 'borrow');
    if (
      input.returnedAt &&
      (Date.parse(input.returnedAt) > Date.parse(requestedAt) ||
        Date.parse(input.returnedAt) < Date.parse(correction?.corrected.occurredAt ?? plan.request.occurredAt))
    )
      throw notWritten('实际归还时间应在借调时间与当前时间之间');
    const due = previous?.expectedReturnAt || new Date(plan.request.expectedReturnAt!).toISOString();
    if (
      input.expectedReturnAt &&
      (Date.parse(input.expectedReturnAt) <= Date.now() || input.expectedReturnAt === due)
    )
      throw notWritten('请选择新的、晚于当前时间的预计归还时间');
    const revision = digest([
      plan.key,
      input.revision,
      input.clientMutationId,
      fingerprint,
      principal.accountId,
    ]);
    const next: BorrowReturnState = {
      v: 1,
      stage: 'awaiting-return',
      revision,
      expectedReturnAt: input.expectedReturnAt || due,
      sourceInventoryId: plan.sourceInventoryId,
      destinationInventoryId: plan.records.inventory!,
      returnedAt: null,
      confirmedAt: null,
    };
    if (input.action === 'report-return')
      Object.assign(next, {
        stage: 'awaiting-receipt',
        returnedAt: input.returnedAt,
        reportedBy: actor.name,
        reportedByOpenId: actor.openId,
      });
    if (input.action === 'confirm-receipt')
      Object.assign(next, {
        stage: 'completed',
        returnedAt: previous!.returnedAt,
        reportedBy: previous!.reportedBy,
        reportedByOpenId: previous!.reportedByOpenId,
        confirmedAt: requestedAt,
        confirmedBy: actor.name,
        confirmedByOpenId: actor.openId,
      });
    return {
      id: input.clientMutationId,
      owner: principal.accountId!,
      fingerprint,
      action: input.action,
      side,
      fromRevision: previous?.revision || 'initial',
      ...(correction ? { quantity: correction.corrected.quantity } : {}),
      actorName: actor.name,
      actorOpenId: actor.openId,
      requestedAt,
      next,
    };
  }

  private async reconcile(source: Source, plan: BorrowPlan, row: BitableRecordItem) {
    const cmd = plan.pendingReturn;
    if (!cmd || !validBorrowReturnRow(row, plan, cmd.next)) return false;
    if (cmd.action === 'confirm-receipt') {
      try {
        await this.borrows.verifyReturnStock(plan, 'after');
      } catch {
        return false;
      }
      this.gateway.invalidateRecordsCache(source.appToken, source.inventory);
    }
    this.gateway.invalidateRecordsCache(source.appToken, source.borrow);
    this.management.invalidateCache();
    await this.store.finishReturn(plan.key, cmd);
    (plan.returnHistory ??= []).push(cmd);
    delete plan.pendingReturn;
    return true;
  }
  recoverPending() {
    return (this.recovering ??= this.recover().finally(() => {
      this.recovering = undefined;
    }));
  }
  private async recover() {
    const plans = await this.store.pendingReturns();
    if (!plans.length) return;
    const offset = this.recoveryCursor % plans.length;
    const batch = [...plans.slice(offset), ...plans.slice(0, offset)].slice(0, 10);
    this.recoveryCursor = (offset + batch.length) % plans.length;
    for (const entry of batch) {
      try {
        await this.coordinator.run(borrowReturnOperationKeys(entry), async () => {
          const plan = await this.store.get(entry.key);
          if (!plan?.pendingReturn || !plan.completed) return;
          const source = await this.borrows.returnSource(plan);
          const row = await this.gateway.getRecord(
            source.appToken,
            source.borrow,
            plan.completed.recordId,
            tableName,
          );
          await this.reconcile(source, plan, row);
        });
      } catch {
        this.logger.warn('借调归还结果待核对，将继续回读原记录');
      }
    }
  }
}
