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
} from '../../../shared/inventory-management.interface';
import { INVENTORY_ADJUSTMENT_FIELDS } from '../../../shared/inventory-borrow-schema';
import { canEditInventoryLedger, canEditInventoryRecord, isInventoryEditableRecordId, isInventoryLedgerEditor } from '../../../shared/inventory-record-edit-access';
import { getWarehouseInventoryLocationFieldName, INVENTORY_MOVEMENT_LOCATION_FIELD } from '../../common/config/warehouse-inventory-location.config';
import { extractDisplayText, extractNumberValue, getRecordId, invalidateBitableRecordCache, type BitableRecordItem } from '../../common/feishu/bitable-direct-read';
import {
  INVENTORY_LEDGER_ZONE_FIELD, isInventoryLedgerPreparationPending, readCommittedInventoryOriginalLocation, readInventoryLedgerSpecialty,
  readInventoryMovementMaterialValue, readInventoryUnit,
} from './inventory-inbound-catalog.rules';
import { encodeInventoryLedgerEditValue, inventoryLedgerEditFields } from './inventory-ledger-edit-fields';
import {
  inventoryMovementSku, inventoryMovementSourceLedgerId, normalizeBuilding, parseDeterministicDateTime,
} from './inventory-management.mapper';
import { InventoryManagementService } from './inventory-management.service';
import { InventoryBorrowStore } from './inventory-borrow.store';
import { inventoryManagementNoteFields, inventoryMovementEditFields, inventoryMovementEditTarget } from './inventory-movement-edit-fields';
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
const materialIdentityFields = ['名称', '规格型号、设备序列号'];

@Injectable()
export class InventoryRecordEditService {
  constructor(
    private readonly management: InventoryManagementService,
    private readonly gateway: InventoryWorkflowGateway,
    private readonly coordinator: InventoryMovementOperationCoordinator,
    private readonly locations: InventoryStorageLocationService,
    @Optional() private readonly photos?: InventoryInboundPhotoService,
    private readonly borrowStore?: InventoryBorrowStore,
  ) {}

  async getForm(principal: AccessPrincipal, rawKind: string, recordId: string): Promise<InventoryRecordEditForm> {
    const { kind, source } = await this.resolveSource(principal, rawKind, recordId);
    const { record, target } = await this.loadRecord(principal, kind, source, recordId);
    const schemas = await this.gateway.getFieldSchemas(source.appToken, source.tableId, source.tableName);
    const fields = recordFields(principal, kind, record, target, schemas);
    const ledger = kind === 'ledger' ? ledgerEditState(source, record, schemas, Boolean(this.photos)) : undefined;
    if (!fields.length && !ledger) throw new ServiceUnavailableException('当前多维表没有可编辑的字段');
    return { revision: editRevision(source, record, target, fields, ledger), fields, ...(ledger ? { ledger: ledger.form } : {}) };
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
    if (photoEdit || adjustment || entries.some(([key]) => key !== INVENTORY_MOVEMENT_NOTE_FIELD)) {
      const initial = await this.loadRecord(principal, kind, source, recordId);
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
      const fields = recordFields(principal, kind, record, target, schemas);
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
      const revision = editRevision(source, record, target, fields, ledger);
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
      const latestFields = recordFields(principal, kind, latest.record, latest.target, schemas);
      const latestLedger = kind === 'ledger' ? ledgerEditState(source, latest.record, schemas, Boolean(this.photos)) : undefined;
      if (request.revision !== editRevision(source, latest.record, latest.target, latestFields, latestLedger)) {
        throw new ConflictException('保存前记录已变化，请重新打开后编辑');
      }
      const payload: Record<string, unknown> = Object.fromEntries([...changes].map(([key, value]) => [
        key,
        kind === 'ledger' ? encodeInventoryLedgerEditValue(key, value, schemas)
          : byKey.get(key)?.input === 'datetime' && typeof value === 'string' ? Date.parse(value) : value,
      ]));
      if (desiredPhotos) payload[INVENTORY_PHOTO_FIELD] = desiredPhotos;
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
      let adjustmentWritten = false;
      for (const delay of plannedAdjustment ? [0, 120, 350, 700, 1200] : [0, 120, 350]) {
        if (delay) await wait(delay);
        const persisted = await this.gateway.tryGetRecord(source.appToken, source.tableId, recordId, source.tableName)
          .catch(() => undefined);
        if (!persisted || getRecordId(persisted) !== recordId) continue;
        const persistedFields = recordFields(principal, kind, persisted, latest.target, schemas);
        const persistedValues = new Map(persistedFields.map(field => [field.key, field.value]));
        const persistedLedger = kind === 'ledger' ? ledgerEditState(source, persisted, schemas, Boolean(this.photos)) : undefined;
        const savedFields = (!desiredPhotos || inventoryLedgerPhotosMatch(persisted.fields?.[INVENTORY_PHOTO_FIELD], desiredPhotos)) &&
          [...changes].every(([key, value]) => persistedValues.get(key) === value);
        if (savedFields) {
          if (!plannedAdjustment) return { updated: true };
          if (persistedLedger?.stock?.auditText === plannedAdjustment.auditText && persistedLedger.stock.delta === plannedAdjustment.delta) {
            if (persistedLedger.stock.balance === plannedAdjustment.receipt.after) return { updated: true };
            adjustmentWritten = true;
          }
        }
        if (rejected && editRevision(source, persisted, latest.target, persistedFields, persistedLedger) === request.revision) {
          throw new BadRequestException('多维表拒绝保存，请核对字段配置和编辑权限');
        }
      }
      if (adjustmentWritten) return { updated: true, balancePending: true };
      throw new ServiceUnavailableException(kind === 'ledger'
        ? '多维表保存结果暂未确认，请核对原请求'
        : '多维表保存结果暂未确认，请重新打开记录核对后再保存');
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
    if (kind === 'ledger' && !isInventoryLedgerEditor(principal)) {
      throw new ForbiddenException('库存台账仅限楼长和库房管理员编辑');
    }
    if (!hasBusinessPermissionSomewhere(principal, { module: 'inventory', action: 'update' })) {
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
  principal: AccessPrincipal,
  kind: InventoryRecordEditKind,
  record: BitableRecordItem,
  target: EditTarget,
  schemas: readonly InventoryWorkflowFieldSchema[],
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
  if (kind === 'borrow' && !canEditInventoryRecord(principal, { building: target.building, specialty: target.specialty })) {
    return inventoryManagementNoteFields(record, schemas);
  }
  return inventoryMovementEditFields(kind, record, schemas);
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

function editRevision(source: EditSource, record: BitableRecordItem, target: object, fields: InventoryRecordEditField[], ledger?: LedgerEditState): string {
  return createHash('sha256').update(JSON.stringify([
    source.appToken, source.tableId, source.tableName, getRecordId(record), target,
    inventoryMovementSku(record.fields || {}),
    fields.map(field => [field.key, field.input, field.required, field.value]),
    ledger?.photoTokens,
    ledger?.stock ? [ledger.stock.balance, ledger.stock.delta, ledger.stock.auditText] : null,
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
