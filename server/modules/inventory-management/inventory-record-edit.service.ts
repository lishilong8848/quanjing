import { createHash } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import {
  BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException, Optional, ServiceUnavailableException,
} from '@nestjs/common';
import type { AccessPrincipal } from '../../../shared/access-control.interface';
import { hasBusinessPermissionSomewhere } from '../../../shared/business-permissions';
import {
  INVENTORY_MOVEMENT_NOTE_FIELD,
  WAREHOUSE_BUILDINGS,
  type InventoryRecordEditField,
  type InventoryRecordEditForm,
  type InventoryRecordEditKind,
  type InventoryRecordEditRequest,
  type InventoryRecordEditResponse,
  type InventoryRecordEditValue,
  type InventoryMovementType,
} from '../../../shared/inventory-management.interface';
import { BORROW_FIELDS, INVENTORY_ADJUSTMENT_FIELDS } from '../../../shared/inventory-borrow-schema';
import { BORROW_RETURN_FIELDS, hasBorrowReturnEvidence } from '../../../shared/inventory-borrow-return';
import { canEditInventoryLedger, canEditInventoryRecord, isInventoryEditableRecordId } from '../../../shared/inventory-record-edit-access';
import { getWarehouseInventoryLocationFieldName, INVENTORY_MOVEMENT_LOCATION_FIELD } from '../../common/config/warehouse-inventory-location.config';
import { extractDisplayText, extractNumberValue, getRecordId, invalidateBitableRecordCache, type BitableRecordItem } from '../../common/feishu/bitable-direct-read';
import { extractLinkedRecordIds } from '../contract-management/contract-management.mapper';
import { PurchaseApplicationService } from '../purchase-inventory/purchase-application.service';
import {
  INVENTORY_LEDGER_ZONE_FIELD, isInventoryLedgerPreparationPending, readCommittedInventoryOriginalLocation, readInventoryLedgerSpecialty,
  readInventoryMovementMaterialValue, readInventoryUnit,
} from './inventory-inbound-catalog.rules';
import { encodeInventoryLedgerEditValue, inventoryLedgerEditFields } from './inventory-ledger-edit-fields';
import {
  inventoryMovementSku, inventoryMovementSourceLedgerId, normalizeBuilding, parseDeterministicDateTime, readBorrowRecordTerms,
} from './inventory-management.mapper';
import { InventoryManagementService } from './inventory-management.service';
import { InventoryBorrowStore } from './inventory-borrow.store';
import { hasProgramMovementIdentity, inventoryManagementNoteFields, inventoryMovementEditFields, inventoryMovementEditTarget } from './inventory-movement-edit-fields';
import {
  INVENTORY_MOVEMENT_CORRECTION_FIELD, inventoryMovementEditKeys, movementCorrectionText, movementCorrectionWrite,
  movementFacts, readMovementCorrection,
} from './inventory-movement-correction';
import { validBorrowReturnRow } from './inventory-borrow-return.service';
import { inventoryLedgerResource, inventoryStockResource, InventoryMovementOperationCoordinator } from './inventory-movement-operation-coordinator';
import { InventoryStorageLocationService } from './inventory-storage-location.service';
import { inventoryRecordPutWasRejected, InventoryWorkflowGateway, type InventoryWorkflowFieldSchema } from './inventory-workflow.gateway';
import {
  composeInventoryLedgerPhotos, describeInventoryEditableLedgerImages, INVENTORY_PHOTO_FIELD,
  InventoryInboundPhotoService, inventoryLedgerPhotoTokens, inventoryLedgerPhotosMatch, normalizeInventoryInboundPhotoIds,
  type InventoryBitablePhoto, type InventoryPhotoUpload,
} from './inventory-inbound-photo.service';
import {
  hasLedgerAdjustmentFields, isInventoryLedgerMutationId, ledgerAdjustmentSummary,
  normalizeLedgerAdjustment, prepareLedgerAdjustment, readLedgerAdjustment,
} from './inventory-ledger-adjustment';
import { buildStableInventoryMutationFingerprint } from './inventory-idempotency-fingerprint';

type EditSource = Awaited<ReturnType<InventoryManagementService['resolveRecordEditSource']>>;
type EditTarget = ReturnType<typeof inventoryMovementEditTarget>;
type LedgerEditState = ReturnType<typeof ledgerEditState>;
const text = (record: BitableRecordItem, field: string) => extractDisplayText(record.fields?.[field]).trim();
const materialIdentityFields = ['名称', '规格型号', '规格型号、设备序列号'];
type MovementLedger = { source: EditSource; row: BitableRecordItem };
type MovementStock = { ledger: MovementLedger; sign: number };
type MovementEditContext = {
  editFacts: boolean;
  editQuantity: boolean;
  editResponsible: boolean;
  workflow: boolean;
  linkedLedger?: NonNullable<InventoryRecordEditForm['linkedLedger']>;
  stock: MovementStock[];
  notice?: string;
};

@Injectable()
export class InventoryRecordEditService {
  constructor(
    private readonly management: InventoryManagementService,
    private readonly gateway: InventoryWorkflowGateway,
    private readonly coordinator: InventoryMovementOperationCoordinator,
    private readonly locations: InventoryStorageLocationService,
    @Optional() private readonly photos?: InventoryInboundPhotoService,
    private readonly borrowStore?: InventoryBorrowStore,
    @Optional() private readonly people?: PurchaseApplicationService,
  ) {}

  async getForm(principal: AccessPrincipal, rawKind: string, recordId: string): Promise<InventoryRecordEditForm> {
    const { kind, source } = await this.resolveSource(principal, rawKind, recordId);
    const { record, target } = await this.loadRecord(principal, kind, source, recordId);
    const schemas = await this.gateway.getFieldSchemas(source.appToken, source.tableId, source.tableName);
    const movement = kind === 'ledger' ? undefined : await this.movementEditContext(principal, kind, record, target);
    const fields = recordFields(kind, record, schemas, movement);
    const ledger = kind === 'ledger' ? ledgerEditState(source, record, schemas, Boolean(this.photos)) : undefined;
    if (!fields.length && !ledger && !movement?.linkedLedger) throw new ServiceUnavailableException('当前多维表没有可编辑的字段');
    return {
      revision: editRevision(source, record, target, fields, ledger, movement), fields,
      ...(ledger ? { ledger: ledger.form } : {}),
      ...(movement?.linkedLedger ? { linkedLedger: movement.linkedLedger } : {}),
      ...(movement?.notice ? { movementNotice: movement.notice } : {}),
    };
  }

  async stageLedgerPhotos(principal: AccessPrincipal, recordId: string, mutationId: unknown, files: readonly InventoryPhotoUpload[]) {
    if (!isInventoryLedgerMutationId(mutationId)) throw new BadRequestException('物品图片上传编号无效');
    const { kind, source } = await this.resolveSource(principal, 'ledger', recordId);
    const { target } = await this.loadRecord(principal, kind, source, recordId);
    const building = WAREHOUSE_BUILDINGS.find(value => value === target.building);
    const schemas = await this.gateway.getFieldSchemas(source.appToken, source.tableId, source.tableName);
    if (!this.photos || !building || !hasPhotoField(schemas)) {
      throw new ServiceUnavailableException('库存台账物品图片字段尚未可用');
    }
    const staged = await this.photos.stageLedgerEdit(principal, building, recordId, mutationId, files);
    await this.photos.prepareLedgerEdit(principal, building, recordId, mutationId, staged.photos.map(photo => photo.id), source.appToken);
    return staged;
  }

  async updateRecord(principal: AccessPrincipal, rawKind: string, recordId: string, request: InventoryRecordEditRequest): Promise<InventoryRecordEditResponse> {
    if (!request || typeof request.revision !== 'string' || !/^[a-f0-9]{64}$/.test(request.revision) ||
        !request.values || typeof request.values !== 'object' || Array.isArray(request.values)) {
      throw new BadRequestException('库存编辑请求格式无效');
    }
    const entries = Object.entries(request.values);
    const photoEdit = request.photos === undefined ? undefined : normalizeLedgerPhotoEdit(request.photos);
    const adjustment = request.adjustment === undefined ? undefined : normalizeLedgerAdjustment(request.adjustment);
    const locationRecordId = request.locationRecordId;
    const locationKey = getWarehouseInventoryLocationFieldName();
    if (locationRecordId !== undefined &&
        (!isInventoryEditableRecordId(locationRecordId) || typeof request.values[locationKey] !== 'string')) {
      throw new BadRequestException('请选择库位目录中的有效存放位置');
    }
    if ((!entries.length && !photoEdit && !adjustment) || entries.length > 12) throw new BadRequestException('请选择需要保存的库存字段');
    const { kind, source } = await this.resolveSource(principal, rawKind, recordId);
    if (kind !== 'ledger' && (photoEdit || adjustment || locationRecordId)) throw new BadRequestException('库存调整、库位和物品图片只能在库存台账中保存');
    const adjustmentFingerprint = adjustment && buildStableInventoryMutationFingerprint({
      recordId, adjustment, photoEdit, values: request.values, ...(locationRecordId ? { locationRecordId } : {}),
      actor: principal.impersonation?.actorAccountId || principal.accountId || principal.displayName || principal.role,
    });
    const resources = [kind === 'ledger' ? inventoryLedgerResource(source.tableId, recordId) : `movement:${kind}:${recordId}`];
    let initialMovement: MovementEditContext | undefined;
    if (photoEdit || adjustment || entries.some(([key]) => key !== INVENTORY_MOVEMENT_NOTE_FIELD)) {
      const initial = await this.loadRecord(principal, kind, source, recordId);
      if (kind !== 'ledger') {
        initialMovement = await this.movementEditContext(principal, kind, initial.record, initial.target);
        for (const { ledger } of initialMovement.stock) {
          const sku = inventoryMovementSku(ledger.row.fields || {});
          resources.push(inventoryStockResource(text(ledger.row, '楼栋'), sku));
        }
      }
      const sku = inventoryMovementSku(initial.record.fields || {});
      if (sku && kind === 'ledger' && entries.some(([key]) => materialIdentityFields.includes(key))) {
        resources.push(`inventory-edit-material:${source.tableId}:${sku.toUpperCase()}`);
      }
      if (kind === 'ledger' && entries.some(([key]) => key === '一级分类' || key === '二级分类')) {
        const selected = typeof request.values.二级分类 === 'string'
          ? request.values.二级分类.trim() : text(initial.record, '二级分类');
        const categoryKey = createHash('sha256').update(selected).digest('hex');
        resources.push(`inventory-edit-category:${source.tableId}:${categoryKey}`);
      }
      for (const building of [initial.target.building, initial.target.destinationBuilding]) {
        if (sku && building && WAREHOUSE_BUILDINGS.some(value => value === building)) {
          resources.push(inventoryStockResource(building, sku));
        }
      }
    }
    return this.coordinator.run(resources, async () => {
      const { record, target } = await this.loadRecord(principal, kind, source, recordId);
      if (kind === 'borrow' && await this.borrowStore?.getCancellation(recordId)) {
        throw new ConflictException('该借调已申请撤销，请先核对撤销结果');
      }
      const schemas = await this.gateway.getFieldSchemas(source.appToken, source.tableId, source.tableName);
      const movement = kind === 'ledger' ? undefined : await this.movementEditContext(principal, kind, record, target);
      const fields = recordFields(kind, record, schemas, movement);
      const ledger = kind === 'ledger' ? ledgerEditState(source, record, schemas, Boolean(this.photos)) : undefined;
      const persistedAdjustment = adjustment && ledger?.stock?.receipts.find(receipt => receipt.id === adjustment.mutationId);
      if (persistedAdjustment) {
        if (persistedAdjustment.fingerprint !== adjustmentFingerprint) throw new ConflictException('此库存调整编号已用于其他内容，请重新发起');
        return ledger?.stock?.balance === persistedAdjustment.after ? { updated: false } : { updated: false, balancePending: true };
      }
      if (adjustment && !ledger?.stock) throw new ServiceUnavailableException(ledger?.form.adjustmentUnavailable || '剩余库存暂无法核对');
      const byKey = new Map(fields.map(field => [field.key, field]));
      const changes = new Map<string, InventoryRecordEditValue>();
      for (const [key, value] of entries) {
        const field = byKey.get(key);
        if (!field) throw new BadRequestException('包含当前记录不允许编辑的字段');
        const next = normalizeEditValue(field, value);
        if (next !== field.value) changes.set(key, next);
      }
      const revision = editRevision(source, record, target, fields, ledger, movement);
      const adjustsQuantity = Boolean(adjustment && ledger?.stock && adjustment.quantity !== ledger.stock.balance);
      let desiredPhotos: InventoryBitablePhoto[] | undefined;
      if (photoEdit) {
        const building = WAREHOUSE_BUILDINGS.find(value => value === target.building);
        if (!this.photos || !building || !ledger?.form.images) throw new ServiceUnavailableException('库存台账原图片暂无法核对');
        const existing = record.fields?.[INVENTORY_PHOTO_FIELD];
        // Validate the retained attachments before uploading any new material.
        if (photoEdit.keepImageIds.some(id => !ledger.form.images?.some(image => image.id === id))) {
          throw new ConflictException('原图片已变化，请重新打开记录核对');
        }
        const uploaded = photoEdit.newPhotoIds.length ? await this.photos.prepareLedgerEdit(
          principal, building, recordId, photoEdit.mutationId, photoEdit.newPhotoIds, source.appToken,
        ) : [];
        const composed = composeInventoryLedgerPhotos(existing, photoEdit.keepImageIds, uploaded);
        if (!inventoryLedgerPhotosMatch(existing, composed)) desiredPhotos = composed;
      }
      if (!changes.size && !adjustsQuantity && !desiredPhotos) return { updated: false };
      if (request.revision !== revision) {
        throw new ConflictException('这条记录已更新，请重新打开后编辑');
      }
      for (const [key, value] of changes) {
        if (byKey.get(key)?.input !== 'person') continue;
        if (typeof value !== 'string' || !(await this.people?.resolveActiveApplicantByOpenId(value))) {
          throw new BadRequestException('请选择在职人员作为责任人');
        }
        if (!schemas.some(schema => schema.fieldName === key)) {
          await this.gateway.ensurePersonField(source.appToken, source.tableId, key, source.tableName);
        }
      }
      let correction: string | undefined;
      let stockChecks: { ledger: MovementLedger; expected: number }[] = [];
      if (kind !== 'ledger' && movement) {
        const { quantity, date } = inventoryMovementEditKeys[kind];
        if (changes.has(quantity) || changes.has(date)) {
          if (movementStockIdentity(movement) !== movementStockIdentity(initialMovement)) {
            throw new ConflictException('关联库存已变化，请重新打开后编辑');
          }
          const nextQuantity = changes.get(quantity);
          if (nextQuantity !== undefined) {
            if (typeof nextQuantity !== 'number' || !Number.isSafeInteger(nextQuantity) || nextQuantity <= 0 || nextQuantity > 1e9) {
              throw new BadRequestException(`${quantity}必须是 1 至 10 亿之间的整数`);
            }
            const original = extractNumberValue(record.fields?.[quantity]);
            if (original === null || original <= 0) throw new ConflictException('原流转数量无法核对');
            stockChecks = await Promise.all(movement.stock.map(async ({ ledger, sign }) => {
              const building = WAREHOUSE_BUILDINGS.find(value => value === normalizeBuilding(text(ledger.row, '楼栋')));
              if (!building) throw new ConflictException('关联台账的库存楼栋无法核对');
              if (await this.borrowStore?.hasUnverifiedDebit(building, inventoryMovementSku(ledger.row.fields || {}))) {
                throw new ConflictException('关联库存有变动正在核对，请稍后编辑数量');
              }
              const balance = extractNumberValue(ledger.row.fields?.剩余库存);
              if (balance === null) throw new ConflictException('关联台账库存暂无法核对');
              const expected = balance + sign * (nextQuantity - original);
              if (expected < 0 && expected < balance) throw new ConflictException('关联楼栋库存不足，无法保存本次数量修改');
              return { ledger, expected };
            }));
          }
          const nextDate = changes.get(date);
          if (kind === 'borrow' && typeof nextDate === 'string') {
            const terms = readBorrowRecordTerms(record.fields || {});
            const returned = parseDeterministicDateTime(record.fields?.[BORROW_RETURN_FIELDS.returnedAt]);
            if ((terms.expectedReturnAt && nextDate > terms.expectedReturnAt) || (returned && nextDate > returned)) {
              throw new BadRequestException('借调时间不得晚于预计归还或实际归还时间');
            }
          }
          if (movement.workflow) {
            if (kind === 'outbound') {
              const original = readMovementCorrection(record, kind)?.original ?? movementFacts(record, kind);
              if (!original || original.quantity !== extractNumberValue(record.fields?.程序出库申请数量) ||
                original.occurredAt !== parseDeterministicDateTime(record.fields?.程序出库申请时间)) {
                throw new ConflictException('原出库数量或时间与已审批申请不一致');
              }
            }
            correction = movementCorrectionWrite(record, kind, changes);
            const schema = schemas.find(field => field.fieldName === INVENTORY_MOVEMENT_CORRECTION_FIELD);
            if (schema && (!schema.writable || schema.type !== 1)) {
              throw new ServiceUnavailableException('多维表流转更正凭证字段不可写');
            }
            if (!schema) {
              await this.gateway.ensureTextField(source.appToken, source.tableId, INVENTORY_MOVEMENT_CORRECTION_FIELD, source.tableName);
            }
          }
        }
      }
      if (kind === 'ledger') {
        const sku = inventoryMovementSku(record.fields || {});
        await this.assertConsistentLedgerIdentity(source, record, sku, changes);
        const zoneKey = INVENTORY_LEDGER_ZONE_FIELD;
        if (changes.has(locationKey) || changes.has(zoneKey)) {
          const building = WAREHOUSE_BUILDINGS.find(value => value === target.building);
          const location = changes.get(locationKey) ?? byKey.get(locationKey)?.value;
          if (!building || typeof location !== 'string') throw new BadRequestException('请选择本楼栋的存放位置');
          let selectedId = locationRecordId;
          if (!selectedId) {
            const matches = (await this.locations.list({ building, query: location, limit: 100 }))
              .filter(item => item.name === location);
            if (matches.length !== 1) throw new BadRequestException('所选存放位置不属于当前楼栋或无法唯一匹配，请在库位目录重新选择');
            selectedId = matches[0].recordId;
          }
          const currentLocation = await this.locations.resolveSelectedLocation(building, selectedId, location);
          if (changes.has(locationKey)) {
            await this.assertLinkedLedgerRelocation(record, building);
            changes.set(locationKey, currentLocation.name);
          }
          const zone = byKey.get(zoneKey);
          if (zone) {
            if (changes.has(zoneKey) && changes.get(zoneKey) !== currentLocation.category) {
              throw new BadRequestException('库内外分类应与存放位置一致');
            }
            if (currentLocation.category !== zone.value) changes.set(zoneKey, normalizeEditValue(zone, currentLocation.category));
          }
        }
      }
      if (changes.has(INVENTORY_MOVEMENT_NOTE_FIELD) &&
          !schemas.some(schema => schema.fieldName === INVENTORY_MOVEMENT_NOTE_FIELD)) {
        await this.gateway.ensureTextField(source.appToken, source.tableId, INVENTORY_MOVEMENT_NOTE_FIELD, source.tableName);
      }
      const latest = await this.loadRecord(principal, kind, source, recordId);
      const latestMovement = kind === 'ledger' ? undefined : await this.movementEditContext(principal, kind, latest.record, latest.target);
      const latestFields = recordFields(kind, latest.record, schemas, latestMovement);
      const latestLedger = kind === 'ledger' ? ledgerEditState(source, latest.record, schemas, Boolean(this.photos)) : undefined;
      if (request.revision !== editRevision(source, latest.record, latest.target, latestFields, latestLedger, latestMovement)) {
        throw new ConflictException('保存前记录已变化，请重新打开后编辑');
      }
      if (stockChecks.some((check, index) => extractNumberValue(latestMovement?.stock[index]?.ledger.row.fields?.剩余库存) !==
        extractNumberValue(check.ledger.row.fields?.剩余库存))) {
        throw new ConflictException('保存前库存已变化，请重新打开后核对');
      }
      const payload: Record<string, unknown> = Object.fromEntries([...changes].map(([key, value]) => [
        key,
        kind === 'ledger' ? encodeInventoryLedgerEditValue(key, value, schemas)
          : byKey.get(key)?.input === 'datetime' && typeof value === 'string' ? Date.parse(value)
            : byKey.get(key)?.input === 'person' ? [{ id: value }] : value,
      ]));
      if (desiredPhotos) payload[INVENTORY_PHOTO_FIELD] = desiredPhotos;
      if (correction) payload[INVENTORY_MOVEMENT_CORRECTION_FIELD] = correction;
      const plannedAdjustment = adjustsQuantity && adjustment && latestLedger?.stock && adjustmentFingerprint
        ? prepareLedgerAdjustment(latestLedger.stock, adjustment, principal, adjustmentFingerprint) : undefined;
      if (plannedAdjustment) {
        payload[INVENTORY_ADJUSTMENT_FIELDS.delta] = plannedAdjustment.delta;
        payload[INVENTORY_ADJUSTMENT_FIELDS.audit] = plannedAdjustment.auditText;
      }
      // A lost Feishu response may still have applied the edit. Verify the exact record before returning.
      let rejected = false;
      try {
        await this.gateway.updateRecord(source.appToken, source.tableId, recordId, payload, source.tableName);
      } catch (error) {
        rejected = inventoryRecordPutWasRejected(error);
        invalidateBitableRecordCache({ appToken: source.appToken, tableId: source.tableId, deletePersisted: true });
      }
      this.management.invalidateCache();
      for (const { ledger } of stockChecks) {
        invalidateBitableRecordCache({ appToken: ledger.source.appToken, tableId: ledger.source.tableId, deletePersisted: true });
      }
      let adjustmentWritten = false;
      for (const delay of plannedAdjustment || stockChecks.length ? [0, 120, 350, 700, 1200] : [0, 120, 350]) {
        if (delay) await wait(delay);
        const persisted = await this.gateway.tryGetRecord(source.appToken, source.tableId, recordId, source.tableName)
          .catch(() => undefined);
        if (!persisted || getRecordId(persisted) !== recordId) continue;
        const persistedFields = recordFields(kind, persisted, schemas, latestMovement);
        const persistedValues = new Map(persistedFields.map(field => [field.key, field.value]));
        const persistedLedger = kind === 'ledger' ? ledgerEditState(source, persisted, schemas, Boolean(this.photos)) : undefined;
        const savedFields = (!desiredPhotos || inventoryLedgerPhotosMatch(persisted.fields?.[INVENTORY_PHOTO_FIELD], desiredPhotos)) &&
          (!correction || movementCorrectionText(persisted) === correction) &&
          [...changes].every(([key, value]) => persistedValues.get(key) === value);
        if (savedFields) {
          if (!plannedAdjustment) {
            const balances = await Promise.all(stockChecks.map(async ({ ledger, expected }) => {
              const live = await this.gateway.tryGetRecord(ledger.source.appToken, ledger.source.tableId, getRecordId(ledger.row), ledger.source.tableName)
                .catch(() => undefined);
              const balance = extractNumberValue(live?.fields?.剩余库存);
              return balance !== null && Math.abs(balance - expected) < 1e-6;
            }));
            if (balances.every(Boolean)) return { updated: true };
            adjustmentWritten = true;
          }
          if (plannedAdjustment && persistedLedger?.stock?.auditText === plannedAdjustment.auditText && persistedLedger.stock.delta === plannedAdjustment.delta) {
            if (persistedLedger.stock.balance === plannedAdjustment.receipt.after) return { updated: true };
            adjustmentWritten = true;
          }
        }
        if (rejected && editRevision(source, persisted, latest.target, persistedFields, persistedLedger, latestMovement) === request.revision) {
          throw new BadRequestException('多维表拒绝保存，请核对字段配置和编辑权限');
        }
      }
      if (adjustmentWritten) return { updated: true, balancePending: true };
      throw new ServiceUnavailableException('多维表保存结果暂未确认，请核对原请求');
    });
  }

  private async resolveSource(
    principal: AccessPrincipal,
    kind: string,
    recordId: string,
  ): Promise<{ kind: InventoryRecordEditKind; source: EditSource }> {
    if (kind !== 'ledger' && kind !== 'inbound' && kind !== 'outbound' && kind !== 'borrow') {
      throw new BadRequestException('库存记录类型无效');
    }
    if (!isInventoryEditableRecordId(recordId)) throw new BadRequestException('库存记录编号无效');
    if ((kind === 'ledger' && principal.requiresPasswordChange) ||
        !hasBusinessPermissionSomewhere(principal, { module: 'inventory', action: 'update' })) {
      throw new ForbiddenException('当前账号没有库存编辑权限');
    }
    return { kind, source: await this.management.resolveRecordEditSource(kind) };
  }

  private async assertConsistentLedgerIdentity(
    source: EditSource,
    record: BitableRecordItem,
    sku: string,
    changes: ReadonlyMap<string, InventoryRecordEditValue>,
  ) {
    const category = changes.get('二级分类');
    const prefix = /^[A-Z]\d(?=\d{3}$)/u.exec(sku.toUpperCase())?.[0];
    if (typeof category === 'string' && prefix && !category.endsWith(prefix)) {
      throw new BadRequestException('二级分类必须与物品类别号对应');
    }
    const recordId = getRecordId(record);
    if (changes.has('一级分类') || changes.has('二级分类')) {
      const primary = changes.get('一级分类') ?? text(record, '一级分类');
      const secondary = changes.get('二级分类') ?? text(record, '二级分类');
      if (typeof primary !== 'string' || !primary || typeof secondary !== 'string' || !secondary) {
        throw new BadRequestException('请补齐一级分类和二级分类');
      }
      const categoryRows = await this.gateway.searchRecords({
        ...source,
        filter: { conjunction: 'and', conditions: [{ field_name: '二级分类', operator: 'is', value: [secondary] }] },
      });
      if (categoryRows.some(row => getRecordId(row) !== recordId && text(row, '一级分类') && text(row, '一级分类') !== primary)) {
        throw new ConflictException('所选二级分类已归属其他一级分类');
      }
    }
    const identity = materialIdentityFields.filter(key => changes.has(key));
    if (!sku || !identity.length) return;
    const rows = await this.gateway.searchRecords({
      ...source,
      filter: { conjunction: 'and', conditions: [{ field_name: '物品类别号', operator: 'is', value: [sku] }] },
    });
    if (rows.some(row => getRecordId(row) !== recordId &&
        identity.some(key => (readInventoryMovementMaterialValue(row.fields?.[key]) || null) !== changes.get(key)))) {
      throw new ConflictException('同一物品类别号还有其他台账，名称和规格需要保持一致');
    }
  }

  private async assertLinkedLedgerRelocation(record: BitableRecordItem, building: string): Promise<void> {
    const origin = text(record, '入库创建标识');
    if (!/^(?:采购|手工):/.test(origin)) return;
    const source = await this.management.resolveRecordEditSource('inbound');
    const rows = await this.gateway.searchRecords({
      ...source,
      filter: { conjunction: 'and', conditions: [{ field_name: '入库来源', operator: 'is', value: [origin] }] },
    });
    const [inbound] = rows;
    const status = inbound && text(inbound, '是否添加');
    const sku = inventoryMovementSku(record.fields || {});
    if (rows.length !== 1 || !inbound || !getRecordId(inbound) || !sku ||
        text(inbound, '入库来源') !== origin || !text(inbound, '入库请求指纹') ||
        normalizeBuilding(text(inbound, '楼栋')) !== building ||
        inventoryMovementSku(inbound.fields || {}) !== sku ||
        (extractNumberValue(inbound.fields?.['入库数量']) ?? 0) <= 0 ||
        (status && !['已入库', '已添加', '是', 'true'].includes(status))) {
      throw new ConflictException('原入库尚未完成或无法核对，请在原流程确认后再调整库位');
    }
    if (!text(inbound, INVENTORY_MOVEMENT_LOCATION_FIELD) && !readCommittedInventoryOriginalLocation(record)) {
      throw new ConflictException('原入库库位缺少可核对的记录，暂无法调整库位');
    }
  }

  private async movementEditContext(
    principal: AccessPrincipal, type: InventoryMovementType, record: BitableRecordItem, target: EditTarget,
  ): Promise<MovementEditContext> {
    const fields = record.fields || {};
    const sku = inventoryMovementSku(fields);
    const sourceId = inventoryMovementSourceLedgerId(type, fields);
    const legacyIds = extractLinkedRecordIds(fields['物品类别号']);
    const source = (sku || sourceId || legacyIds.length === 1)
      ? await this.management.resolveRecordEditSource('ledger').catch(() => undefined) : undefined;
    const linked = source ? await this.findMovementLedger(source, target.building, sku, sourceId,
      legacyIds.length === 1 ? legacyIds[0] : undefined).catch(() => undefined) : undefined;
    const allowed = (ledger: MovementLedger) => canEditInventoryLedger(principal, {
      building: normalizeBuilding(text(ledger.row, '楼栋')), specialty: readInventoryLedgerSpecialty(ledger.row),
    });
    const sourceAllowed = canEditInventoryRecord(principal, { building: target.building, specialty: target.specialty });
    const workflow = !!text(record, inventoryMovementEditKeys[type].fingerprint);
    let ready = sourceAllowed;
    let stock: MovementStock[] = [];
    let noStockEffect = false;
    if (type === 'outbound') {
      const status = text(record, '程序出库状态');
      const legacyPending = fields['是否借出本楼栋'] === true || ['true', '是', '1'].includes(text(record, '是否借出本楼栋'));
      ready &&= status ? status === '已出库' && (!workflow || text(record, '出库工作流状态') === '已通过') : !legacyPending && !workflow;
    } else if (type === 'inbound') {
      const status = text(record, '是否添加');
      ready &&= (!status || ['已入库', '已添加', '添加', '已有', '是', 'true'].includes(status)) &&
        (!hasProgramMovementIdentity(type, fields) || workflow && Boolean(linked));
    } else if (hasProgramMovementIdentity(type, fields)) {
      const plan = await this.borrowStore?.getByBorrowRecord(getRecordId(record));
      ready &&= Boolean(workflow && plan && !plan.pendingReturn && plan.returnHistory?.at(-1)?.next.stage !== 'awaiting-receipt' &&
        validBorrowReturnRow(record, plan) &&
        !(await this.borrowStore?.getCancellation(getRecordId(record))));
      noStockEffect = readBorrowRecordTerms(fields).status === '已归还';
      if (ready && !noStockEffect && plan && linked && allowed(linked)) {
        const destination = await this.findMovementLedger(linked.source, target.destinationBuilding, sku,
          text(record, BORROW_FIELDS.destinationId)).catch(() => undefined);
        if (destination && allowed(destination) && getRecordId(destination.row) === plan.records.inventory) {
          stock = [{ ledger: linked, sign: -1 }, { ledger: destination, sign: 1 }];
        }
      }
    } else {
      noStockEffect = true; // Historical loans without stock bindings contribute zero to the inventory formula.
    }
    if (type !== 'borrow' && linked && allowed(linked)) stock = [{ ledger: linked, sign: type === 'inbound' ? 1 : -1 }];
    const editFacts = ready && (!workflow || Boolean(movementFacts(record, type)));
    const editQuantity = editFacts && (noStockEffect || stock.length > 0);
    const linkedLedger = linked && allowed(linked) ? {
      recordId: getRecordId(linked.row), building: target.building, name: text(linked.row, '名称') || sku || '库存台账',
    } : undefined;
    return {
      editFacts, editQuantity, editResponsible: sourceAllowed, workflow, linkedLedger, stock,
      notice: !editFacts ? '该记录的业务状态或原始凭证暂不支持修改数量和时间。'
        : !editQuantity ? '关联台账或楼栋权限未能核对，暂不能修改数量。' : undefined,
    };
  }

  private async findMovementLedger(
    source: EditSource, building: string, sku: string, exactId: string, legacyId?: string,
  ): Promise<MovementLedger | undefined> {
    if (!WAREHOUSE_BUILDINGS.some(value => value === building)) return;
    const matches = (row: BitableRecordItem) =>
      isInventoryEditableRecordId(getRecordId(row)) && normalizeBuilding(text(row, '楼栋')) === building &&
      Boolean(inventoryMovementSku(row.fields || {})) && (!sku || inventoryMovementSku(row.fields || {}) === sku) &&
      !isInventoryLedgerPreparationPending(row);
    const id = exactId || legacyId;
    if (isInventoryEditableRecordId(id)) {
      const row = await this.gateway.tryGetRecord(source.appToken, source.tableId, id, source.tableName);
      if (row && getRecordId(row) === id && matches(row)) return { source, row };
    }
    if (exactId || !sku) return;
    const rows = (await this.gateway.searchRecords({
      ...source,
      filter: { conjunction: 'and', conditions: [
        { field_name: '楼栋', operator: 'is', value: [building] },
        { field_name: '物品类别号', operator: 'is', value: [sku] },
      ] },
    })).filter(matches);
    return rows.length === 1 ? { source, row: rows[0] } : undefined;
  }

  private async loadRecord(principal: AccessPrincipal, kind: InventoryRecordEditKind, source: EditSource, recordId: string) {
    const record = await this.gateway.tryGetRecord(source.appToken, source.tableId, recordId, source.tableName);
    if (!record || getRecordId(record) !== recordId) throw new NotFoundException('库存记录不存在或已删除');
    const target: EditTarget = kind === 'ledger'
      ? { building: normalizeBuilding(text(record, '楼栋')) || '未配置', specialty: readInventoryLedgerSpecialty(record), destinationBuilding: '' }
      : inventoryMovementEditTarget(kind, record);
    if (kind !== 'ledger' && !target.specialty && !canEditInventoryRecord(principal, target) &&
        WAREHOUSE_BUILDINGS.some(value => value === target.building)) {
      const sku = inventoryMovementSku(record.fields || {});
      const sourceLedgerId = inventoryMovementSourceLedgerId(kind, record.fields || {});
      if (sku || isInventoryEditableRecordId(sourceLedgerId)) {
        const ledger = await this.management.resolveRecordEditSource('ledger');
        const linked = isInventoryEditableRecordId(sourceLedgerId)
          ? await this.gateway.tryGetRecord(ledger.appToken, ledger.tableId, sourceLedgerId, ledger.tableName)
          : undefined;
        const rows = linked && getRecordId(linked) === sourceLedgerId ? [linked] : sku
          ? await this.gateway.searchRecords({
            ...ledger,
            filter: { conjunction: 'and', conditions: [
              { field_name: '楼栋', operator: 'is', value: [target.building] },
              { field_name: '物品类别号', operator: 'is', value: [sku] },
            ] },
          })
          : [];
        const specialties = new Set(rows
          .filter(row => normalizeBuilding(text(row, '楼栋')) === target.building &&
            (!sku || inventoryMovementSku(row.fields || {}) === sku) &&
            !isInventoryLedgerPreparationPending(row))
          .map(readInventoryLedgerSpecialty));
        if (specialties.size === 1) target.specialty = specialties.values().next().value || '';
      }
    }
    if (!(kind === 'ledger' ? canEditInventoryLedger(principal, target) : canEditInventoryRecord(principal, target))) {
      throw new ForbiddenException('无权编辑该楼栋或专业的库存记录');
    }
    if (kind === 'ledger' && isInventoryLedgerPreparationPending(record)) throw new ConflictException('该台账正在办理入库，请稍后再编辑');
    return { record, target };
  }
}

function recordFields(
  kind: InventoryRecordEditKind,
  record: BitableRecordItem,
  schemas: readonly InventoryWorkflowFieldSchema[],
  movement?: MovementEditContext,
) {
  if (kind === 'ledger') {
    // These facts are matched against the original request when a linked inbound or borrow is recovered.
    const linked = ['入库创建标识', '入库请求指纹', '采购入库准备参数'].some(key => text(record, key));
    const fields = inventoryLedgerEditFields(record, schemas);
    const editableFields = linked
      ? fields.filter(field => field.directory === 'storage-location' || field.key === INVENTORY_LEDGER_ZONE_FIELD)
      : fields;
    return [
      ...editableFields,
      ...inventoryManagementNoteFields(record, schemas),
    ];
  }
  return inventoryMovementEditFields(kind, record, schemas,
    Boolean(movement?.editFacts), Boolean(movement?.editQuantity), Boolean(movement?.editResponsible));
}

function hasPhotoField(schemas: readonly InventoryWorkflowFieldSchema[]) {
  return schemas.some(field => field.fieldName === INVENTORY_PHOTO_FIELD && field.type === 17 && field.writable);
}

function ledgerEditState(source: EditSource, record: BitableRecordItem, schemas: readonly InventoryWorkflowFieldSchema[], photoServiceReady: boolean) {
  const form: NonNullable<InventoryRecordEditForm['ledger']> = {};
  let photoTokens: string[] | undefined;
  if (photoServiceReady && hasPhotoField(schemas)) {
    try {
      photoTokens = inventoryLedgerPhotoTokens(record.fields?.[INVENTORY_PHOTO_FIELD]);
      form.images = describeInventoryEditableLedgerImages(getRecordId(record), record.fields?.[INVENTORY_PHOTO_FIELD]);
    } catch {
      // An unsupported attachment response must not prevent editing other ledger fields.
    }
  }
  const configured = hasLedgerAdjustmentFields(source.tableId, schemas);
  const stock = configured && inventoryMovementSku(record.fields || {}) ? readLedgerAdjustment(record) : null;
  if (stock) {
    const latest = stock.receipts.at(-1);
    form.adjustment = {
      quantity: stock.balance,
      unit: readInventoryUnit(record.fields?.计数单位),
      ...(latest ? { latest: ledgerAdjustmentSummary(latest) } : {}),
    };
  } else {
    form.adjustmentUnavailable = configured
      ? '剩余库存或调整记录暂无法核对，请联系管理员'
      : '库存调整尚未启用，请联系管理员';
  }
  return { form, photoTokens, stock };
}

function normalizeLedgerPhotoEdit(raw: unknown): NonNullable<InventoryRecordEditRequest['photos']> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new BadRequestException('物品图片修改格式无效');
  const { mutationId, keepImageIds, newPhotoIds } = raw as Partial<NonNullable<InventoryRecordEditRequest['photos']>>;
  if (!isInventoryLedgerMutationId(mutationId) || !Array.isArray(keepImageIds) || !Array.isArray(newPhotoIds) ||
      keepImageIds.length > 1000 || new Set(keepImageIds).size !== keepImageIds.length ||
      keepImageIds.some(id => typeof id !== 'string' || !/^[a-f0-9]{64}$/.test(id))) {
    throw new BadRequestException('物品图片标识无效');
  }
  return { mutationId, keepImageIds, newPhotoIds: normalizeInventoryInboundPhotoIds(newPhotoIds) ?? [] };
}

function movementStockIdentity(movement?: MovementEditContext): string {
  return JSON.stringify(movement?.stock.map(({ ledger, sign }) => [
    ledger.source.tableId, getRecordId(ledger.row), text(ledger.row, '楼栋'), inventoryMovementSku(ledger.row.fields || {}), sign,
  ]) ?? []);
}

function editRevision(
  source: EditSource, record: BitableRecordItem, target: object, fields: InventoryRecordEditField[],
  ledger?: LedgerEditState, movement?: MovementEditContext,
): string {
  return createHash('sha256').update(JSON.stringify([
    source.appToken, source.tableId, source.tableName, getRecordId(record), target,
    inventoryMovementSku(record.fields || {}),
    fields.map(field => [field.key, field.input, field.required, field.value]),
    ledger?.photoTokens,
    ledger?.stock ? [ledger.stock.balance, ledger.stock.delta, ledger.stock.auditText] : null,
    movement ? [movement.linkedLedger?.recordId, movementStockIdentity(movement), movementCorrectionText(record)] : undefined,
  ])).digest('hex');
}

function normalizeEditValue(field: InventoryRecordEditField, value: unknown): InventoryRecordEditValue {
  if (value === null || value === '') {
    if (field.required) throw new BadRequestException(`请填写${field.label}`);
    return null;
  }
  if (field.input === 'number') {
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return value;
    throw new BadRequestException(`${field.label}必须是非负数字`);
  }
  if (typeof value !== 'string') throw new BadRequestException(`${field.label}格式无效`);
  const next = value.trim();
  if (!next) return normalizeEditValue(field, null);
  if (field.input === 'person') {
    if (/^ou_[a-zA-Z0-9]+$/u.test(next)) return next;
    throw new BadRequestException('请选择有效的责任人账号');
  }
  if (field.directory === 'storage-location') return next;
  if (field.input === 'select') {
    if (field.options?.includes(next) || field.value === next) return next;
    throw new BadRequestException(`请选择有效的${field.label}`);
  }
  if (field.input === 'datetime') {
    const date = parseDeterministicDateTime(next);
    if (date) return date;
    throw new BadRequestException(`${field.label}格式无效`);
  }
  if (next.length > (field.input === 'note' ? 2000 : 300) || /[\u0000-\u0008\u000b-\u001f\u007f]/u.test(next)) {
    throw new BadRequestException(`${field.label}内容过长或包含无效字符`);
  }
  return next;
}
