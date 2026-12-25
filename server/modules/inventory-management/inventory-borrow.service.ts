import { HttpService } from '@nestjs/axios';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  Injectable,
  Logger,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import { createHash } from 'node:crypto';
import type { AccessPrincipal } from '../../../shared/access-control.interface';
import { canPerformInventoryAction } from '../../../shared/business-permissions';
import { BORROW_RETURN_FIELDS, BORROW_RETURN_STAGE_LABELS, parseBorrowReturnEvidence } from '../../../shared/inventory-borrow-return';
import {
  BORROW_FIELDS,
  borrowStockFormula,
  INVENTORY_ADJUSTMENT_FIELDS,
  inventoryStockFormulaVariant,
  NATIVE_OUTBOUND_STOCK_FIELDS,
  nativeOutboundStockFormula,
} from '../../../shared/inventory-borrow-schema';
import {
  INVENTORY_LEGACY_SPECIFICATION_FIELD,
  INVENTORY_MOVEMENT_ITEM_FIELDS,
  INVENTORY_MOVEMENT_NATIVE_SKU_FIELD,
} from '../../../shared/inventory-movement-metadata';
import {
  WAREHOUSE_BUILDINGS,
  type InventoryBorrowMovementCreateRequest,
  type InventoryMovementCreateResponse,
  type WarehouseBuilding,
} from '../../../shared/inventory-management.interface';
import {
  parseFeishuBitableLink,
  readEnv,
} from '../../common/config/external-services.config';
import { AccessConfigurationService } from '../../common/access/access-configuration.service';
import { INVENTORY_MOVEMENT_LOCATION_FIELD } from '../../common/config/warehouse-inventory-location.config';
import { assertProfessionalRecordScope, recordProfessionalSpecialty } from '../../common/access/professional-record-scope';
import {
  extractDisplayText,
  extractNumberValue,
  getRecordId,
  resolveBitableAppToken,
  type BitableRecordItem,
} from '../../common/feishu/bitable-direct-read';
import {
  InventoryBorrowStore,
  type BorrowPlan,
  type BorrowStep,
  type InventoryBorrowReceipt,
} from './inventory-borrow.store';
import { InventoryManagementService } from './inventory-management.service';
import {
  buildInventoryMovementMaterialFields,
  INVENTORY_LEDGER_SPECIALTY_FIELD,
  INVENTORY_LEDGER_ZONE_FIELD,
  readInventoryAffiliation,
  readInventoryLedgerSpecialty,
  readInventorySpecification,
  readInventoryUnit,
} from './inventory-inbound-catalog.rules';
import {
  inventoryMaterialFieldName, inventorySpecialtyFieldName, inventorySpecificationFieldName,
  inventoryUnitOptions, inventoryUnitWriteFields, ledgerTextOrSelectFields,
} from './inventory-unit-write';
import { hasSkuWarehouseQuantityLookup, skuWarehouseBorrowAccounting } from './inventory-warehouse-accounting';
import {
  InventoryMovementOperationCoordinator,
  inventoryStockResource,
} from './inventory-movement-operation-coordinator';
import { readMovementCorrection } from './inventory-movement-correction';
import {
  buildMovementOptions,
  readInventoryMovementSourceLocation,
  validateMovementCreateRequest,
} from './inventory-movement-command.rules';
import {
  InventoryWorkflowGateway,
  InventoryWorkflowRecordDefinitelyNotWrittenError,
  InventoryWorkflowRecordNotFoundError,
  isBlankInventoryRecordLink,
  type InventoryWorkflowFieldSchema,
} from './inventory-workflow.gateway';

type Source = {
  appToken: string;
  catalog: string;
  inventory: string;
  borrow: string;
};
type BorrowAccountingSchema = {
  stock: InventoryWorkflowFieldSchema[];
  borrow: InventoryWorkflowFieldSchema[];
  zoneFieldType: 3 | 4;
  borrowUnitOptions?: string[];
  sourceLocationField?: InventoryWorkflowFieldSchema;
  nativeOutboundTable?: string;
  groupedBySku?: boolean;
  adjustmentEnabled: boolean;
};
type Fields = Record<string, unknown>;
type WritableBorrowStep = Exclude<BorrowStep, 'catalog'>;
const tableNames = {
  inventory: '库存台账',
  inbound: '入库填写',
  borrow: '借调填写',
  outbound: '出库填写',
} as const;
const text = (row: BitableRecordItem, name: string) =>
  extractDisplayText(row.fields?.[name]).trim();
const digest = (value: unknown) =>
  createHash('sha256').update(JSON.stringify(value)).digest('hex');
const reconciliation = () =>
  new ServiceUnavailableException(
    '借调结果待核对，请保留原申请，使用原请求重试',
  );
const id = (s: unknown) => (typeof s === 'string' ? s.trim() : '');
const ledgerTextFields = ['名称', INVENTORY_LEGACY_SPECIFICATION_FIELD, '品牌', '一级分类', '二级分类', '计数单位', INVENTORY_LEDGER_SPECIALTY_FIELD];
const ledgerNumberFields = ['最小库存量', '物品单价'];
export const borrowLedgerSpecialty = (row: BitableRecordItem) => readInventoryAffiliation(row.fields) || readInventoryLedgerSpecialty(row) || recordProfessionalSpecialty(row);
function ledgerLabel(row: BitableRecordItem, name: string): string {
  if (name === '计数单位') return inventoryUnitWriteFields(row.fields?.[name]).计数单位 ?? '';
  if (name === INVENTORY_LEGACY_SPECIFICATION_FIELD) return readInventorySpecification(row.fields);
  if (name === INVENTORY_LEDGER_SPECIALTY_FIELD) return readInventoryAffiliation(row.fields);
  function read(value: unknown): string {
    if (value == null) return '';
    if (typeof value === 'string') return value.trim() ? value : '';
    if (Array.isArray(value) && value.length <= 1) return read(value[0]);
    if (Array.isArray(value) && value.every(part => part?.type === 'text' && typeof part.text === 'string'))
      return value.map(part => part.text).join('');
    if (value && !Array.isArray(value) && typeof value === 'object') {
      const cell = value as Record<string, unknown>;
      const label = cell.name ?? cell.text ?? cell.label ?? cell.value ?? cell.select;
      if (label !== undefined) return read(label);
    }
    throw new ConflictException(`库存台账字段“${name}”无法核对单一选项，请核对原记录`);
  }
  return read(row.fields?.[name]);
}
function borrowDestinationFields(row: BitableRecordItem, building: WarehouseBuilding, sku: string) {
  const fields: Record<string, string | number> = { 楼栋: building, 物品类别号: sku, 初始化库存数量: 0 };
  for (const name of ledgerTextFields) {
    const value = ledgerLabel(row, name);
    if (value) fields[name] = value;
  }
  for (const name of ledgerNumberFields) {
    const value = extractNumberValue(row.fields?.[name]);
    if (value !== null) fields[name] = value;
  }
  return fields;
}

function borrowMovementItemFields(row: BitableRecordItem, sku: string, zoneFieldType: 3 | 4): NonNullable<BorrowPlan['movementItemFields']> {
  return {
    [INVENTORY_MOVEMENT_NATIVE_SKU_FIELD]: sku,
    ...buildInventoryMovementMaterialFields(row.fields, undefined, zoneFieldType),
  };
}

// The saved plan uses stable names across retries. Resolve each table's current column names only for the write.
function destinationWriteFields(fields: NonNullable<BorrowPlan['ledgerFields']>, schema: InventoryWorkflowFieldSchema[]) {
  return Object.fromEntries(Object.entries(fields).map(([name, value]) => [inventoryMaterialFieldName(name, schema), value]));
}

function movementWriteFields(plan: BorrowPlan, schema: BorrowAccountingSchema) {
  const fields = plan.movementItemFields;
  if (!fields) return {};
  const specialty = inventorySpecialtyFieldName(schema.borrow);
  const device = schema.borrow.find(field => field.fieldName === specialty && field.type === 3);
  return {
    [INVENTORY_MOVEMENT_NATIVE_SKU_FIELD]: fields[INVENTORY_MOVEMENT_NATIVE_SKU_FIELD],
    ...buildInventoryMovementMaterialFields(
      { ...fields, 所属设备: readInventoryAffiliation(fields) }, undefined, schema.zoneFieldType, schema.borrowUnitOptions,
      inventorySpecificationFieldName(schema.borrow), specialty, device?.optionNames,
    ),
  };
}
function materialFingerprint(fields: Fields): string {
  return digest(Object.hasOwn(fields, '计数单位') ? { ...fields, 计数单位: readInventoryUnit(fields.计数单位) } : fields);
}

function isConfirmedReturn(row: BitableRecordItem) {
  return Boolean(text(row, BORROW_FIELDS.mutation)) && text(row, BORROW_FIELDS.requiresReturn) === '是' &&
    text(row, BORROW_RETURN_FIELDS.stageLabel) === BORROW_RETURN_STAGE_LABELS.completed &&
    text(row, '物品状态') === '已归还' && !text(row, BORROW_FIELDS.sourceId) &&
    !text(row, BORROW_FIELDS.destinationId) && Boolean(text(row, BORROW_RETURN_FIELDS.evidence));
}
const clientTokenRetryWindowMs = 23 * 60 * 60 * 1000;
const notWritten = (message: string) =>
  new ConflictException({ code: 'BORROW_NOT_WRITTEN', message });
class BorrowConfigurationError extends ServiceUnavailableException {}
function sourceFingerprint(s: Source, ledgerOnly: boolean) {
  return digest(ledgerOnly ? { appToken: s.appToken, inventory: s.inventory, borrow: s.borrow } : s);
}
function resourceKeys(key: string, request: BorrowPlan['request']) {
  return [
    'borrow-id:' + key,
    inventoryStockResource(request.building, request.sku),
    inventoryStockResource(request.destinationBuilding, request.sku),
  ];
}

function normalise(
  input: InventoryBorrowMovementCreateRequest,
): BorrowPlan['request'] {
  if (
    !input ||
    input.type !== 'borrow' ||
    !WAREHOUSE_BUILDINGS.includes(input.building) ||
    !input.destinationBuilding ||
    !WAREHOUSE_BUILDINGS.includes(input.destinationBuilding) ||
    input.destinationBuilding === input.building
  )
    throw new BadRequestException('请选择不同的来源及去向楼栋');
  const requiresReturn =
    input.requiresReturn === undefined ? true : input.requiresReturn;
  if (
    typeof requiresReturn !== 'boolean' ||
    !Number.isSafeInteger(input.quantity) ||
    input.quantity <= 0 ||
    !id(input.catalogRecordId) ||
    !id(input.sku) ||
    !id(input.applicantOpenId) ||
    !id(input.operatorOpenId) ||
    !id(input.reason) ||
    id(input.sku).length > 120 ||
    id(input.reason).length > 4000 ||
    !id(input.occurredAt) ||
    (requiresReturn && !id(input.expectedReturnAt))
  )
    throw new BadRequestException('请核对借调数量、物品、经办人和归还信息');
  const payload = {
    type: 'borrow' as const,
    building: input.building,
    destinationBuilding: input.destinationBuilding,
    catalogRecordId: id(input.catalogRecordId),
    sku: id(input.sku).toUpperCase(),
    ...(id(input.inventoryRecordId)
      ? { inventoryRecordId: id(input.inventoryRecordId) }
      : {}),
    quantity: input.quantity,
    occurredAt: id(input.occurredAt),
    reason: id(input.reason),
    applicantOpenId: id(input.applicantOpenId),
    operatorOpenId: id(input.operatorOpenId),
    requiresReturn,
    ...(requiresReturn ? { expectedReturnAt: id(input.expectedReturnAt) } : {}),
  };
  const clientMutationId =
    input.clientMutationId === undefined
      ? 'legacy-' + digest(payload)
      : id(input.clientMutationId);
  if (!/^[a-zA-Z0-9_-]{8,128}$/.test(clientMutationId))
    throw new BadRequestException('借调申请标识无效');
  return { ...payload, clientMutationId };
}

@Injectable()
export class InventoryBorrowService {
  private readonly logger = new Logger(InventoryBorrowService.name);
  private recovery?: Promise<void>;
  constructor(
    private readonly http: HttpService,
    private readonly gateway: InventoryWorkflowGateway,
    private readonly store: InventoryBorrowStore,
    private readonly coordinator: InventoryMovementOperationCoordinator,
    private readonly management: InventoryManagementService,
    @Optional() private readonly access?: AccessConfigurationService,
  ) {}

  async create(
    input: InventoryBorrowMovementCreateRequest,
    principal: AccessPrincipal,
    actorFingerprint?: string,
  ): Promise<InventoryMovementCreateResponse> {
    const request = normalise(input);
    const actor = principal.accountId || actorFingerprint;
    if (!actor)
      throw new ForbiddenException('无法核实借调操作人身份及权限，请重新登录');
    const owner = digest([
      actor,
      principal.impersonation?.actorAccountId || '',
    ]);
    const key = digest(request.clientMutationId);
    const fingerprint = digest(request);
    return this.coordinator.run(resourceKeys(key, request), async () => {
      let plan = await this.store.get(key);
      if (plan && (plan.owner !== owner || plan.fingerprint !== fingerprint))
        throw new ConflictException('原借调申请内容或账号不一致');
      if (plan) this.authorize(principal, plan.request, plan.specialty);
      if (plan?.completed) {
        if (await this.store.getCancellation(plan.completed.recordId))
          throw new ConflictException('该借调已受理撤销，请核对撤销结果');
        return response(plan.completed);
      }
      if (plan?.failed) throw notWritten(plan.failed);
      if (!plan && (input.requiresReturn === undefined || input.clientMutationId === undefined)) {
        throw notWritten('当前借调页面版本较旧。请先核对借调列表，再重新打开页面并选择是否需要归还');
      }
      let source: Source;
      let candidate: BorrowPlan;
      let schema: BorrowAccountingSchema;
      try {
        source = await this.borrowSource();
        if (plan) {
          schema = await this.verifySchema(source);
          candidate = plan;
        } else {
          const [verified, selected, destination] = await Promise.all([
            this.verifySchema(source),
            request.inventoryRecordId
              ? this.gateway.getRecord(source.appToken, source.inventory, request.inventoryRecordId, tableNames.inventory)
              : this.matching(source, request.sku, request.building),
            this.matching(source, request.sku, request.destinationBuilding),
          ]);
          schema = verified;
          // A SKU/building lookup would debit every duplicate, even when the caller selected one record ID.
          const stock = verified.groupedBySku && request.inventoryRecordId
            ? await this.matching(source, request.sku, request.building) : selected;
          candidate = this.prepare(source, request, principal, owner, key, fingerprint, schema, stock, destination);
        }
      } catch (error) {
        const status =
          error instanceof HttpException
            ? error.getStatus()
            : (error as { response?: { status?: number } } | null)?.response
                ?.status;
        // Nothing in the preflight writes. The durable original request can still be outstanding.
        if (
          plan ||
          status === 401 ||
          status === 403 ||
          (await this.store.get(key))
        )
          throw error;
        if (error instanceof InventoryWorkflowRecordNotFoundError)
          throw notWritten('借出物品或台账已移除，请重新选择物品');
        if (
          error instanceof BorrowConfigurationError ||
          error instanceof BadRequestException ||
          error instanceof ConflictException
        )
          throw notWritten(error.message);
        throw notWritten('借调尚未受理，读取库存或多维表信息失败，请稍后重试');
      }
      if (!plan) {
        try {
          plan = await this.store.accept(candidate);
        } catch (error) {
          if (
            error instanceof ConflictException &&
            !(await this.store.get(key))
          )
            throw notWritten(error.message);
          throw error;
        }
      }
      return response(await this.execute(source, plan, schema, principal));
    });
  }

  recoverPending(): Promise<void> {
    if (this.recovery) return this.recovery;
    const run = this.recover().finally(() => {
      this.recovery = undefined;
    });
    return (this.recovery = run);
  }
  private async recover() {
    const due = (await this.store.pending())
      .filter((p) => (p.nextAttemptAt || 0) <= Date.now())
      .slice(0, 5);
    if (!due.length) return;
    const source = await this.borrowSource();
    const schema = await this.verifySchema(source);
    for (const entry of due) {
      try {
        await this.coordinator.run(
          resourceKeys(entry.key, entry.request),
          async () => {
            const plan = await this.store.get(entry.key);
            if (
              plan &&
              !plan.completed &&
              !plan.failed &&
              (plan.nextAttemptAt || 0) <= Date.now()
            )
              await this.execute(source, plan, schema);
          },
        );
      } catch {
        this.logger.warn('借调交接仍待核对，将按原申请重试');
      }
    }
  }
  private authorize(
    principal: AccessPrincipal,
    request: BorrowPlan['request'],
    specialty: string,
  ) {
    if (
      !canPerformInventoryAction(principal, {
        module: 'inventory',
        action: 'borrow',
        building: request.building,
        specialty,
      })
    )
      throw new ForbiddenException('没有该楼栋的借调权限');
    assertProfessionalRecordScope({ ...principal, permissionContext: { module: 'inventory', action: 'borrow' } }, specialty, request.destinationBuilding);
  }
  private authorizeWrite(plan: BorrowPlan, caller?: AccessPrincipal) {
    const saved = plan.authorization;
    // Legacy and impersonated sessions must be refreshed by their authenticated caller.
    if (!caller && (!this.access || !saved?.accountId || saved.impersonation))
      throw reconciliation();
    let current = caller;
    if (this.access && saved?.accountId)
      current = this.access.impersonationTarget(saved.accountId);
    else if (
      this.access &&
      saved &&
      this.access.validateSession(
        undefined,
        saved.authorizationVersion,
        saved.role,
        saved.purchaseBuilding,
        saved.specialties,
        saved.buildings,
      )
    )
      current = caller || saved;
    else if (this.access) current = undefined;
    const impersonation = caller?.impersonation || saved?.impersonation;
    if (
      impersonation &&
      (!caller ||
        impersonation.expiresAt <= Date.now() ||
        (this.access &&
          this.access.impersonationTarget(impersonation.actorAccountId)
            ?.role !== 'admin'))
    )
      current = undefined;
    if (!current || current.requiresPasswordChange)
      throw new ForbiddenException('借调操作人权限已变化，请核对原申请');
    this.authorize(current, plan.request, plan.specialty);
  }
  async borrowSource(): Promise<Source> {
    const link = parseFeishuBitableLink(readEnv('FEISHU_WAREHOUSE_SOURCE_URL'));
    const appToken = await resolveBitableAppToken(this.http, {
      appToken: readEnv('FEISHU_WAREHOUSE_APP_TOKEN') || link.appToken,
      wikiToken: link.wikiToken,
      tableName: '库房管理',
    });
    const source = {
      appToken,
      catalog: readEnv('FEISHU_WAREHOUSE_CATALOG_TABLE_ID'),
      inventory: readEnv('FEISHU_WAREHOUSE_INVENTORY_TABLE_ID'),
      borrow: readEnv('FEISHU_WAREHOUSE_BORROW_TABLE_ID'),
    };
    if (!appToken || !source.inventory || !source.borrow)
      throw new BorrowConfigurationError('借调库存或借调表未配置');
    return source;
  }

  async returnSource(plan: BorrowPlan): Promise<Source> {
    const source = await this.borrowSource();
    if (sourceFingerprint(source, !!plan.ledgerFields) !== plan.source) throw new ConflictException('借调表配置与原借调不一致，请核对');
    return source;
  }

  // The final write removes both stock bindings from the original loan in one Bitable row update.
  // Callers hold both warehouse/SKU locks until the formula results have been verified.
  async verifyReturnStock(plan: BorrowPlan, phase: 'before' | 'after', checkSpecialty = false, currentBorrowSchema?: InventoryWorkflowFieldSchema[]): Promise<void> {
    const source = await this.returnSource(plan);
    const recordId = plan.completed?.recordId;
    const ids = [plan.sourceInventoryId, plan.records.inventory];
    if (!recordId || recordId !== plan.records.borrow || !ids[1] || ids[0] === ids[1]) throw reconciliation();
    const ledgerIds = [plan.sourceInventoryId, ids[1]];
    const schema = await this.verifySchema(source, currentBorrowSchema);
    if (schema.groupedBySku) await this.checkGroupedLedgers(source, plan, ids[1]);
    const [rows, postings, outbounds] = await Promise.all([
      this.gateway.getRecords(source.appToken, source.inventory, ledgerIds, tableNames.inventory),
      this.postings(source, ledgerIds, schema.groupedBySku ? plan.request.sku : undefined),
      this.nativeOutboundDebits(source, schema.nativeOutboundTable, ledgerIds),
    ]);
    const balances = ledgerIds.map((id, index) => {
      const row = rows.find(item => getRecordId(item) === id);
      const building = index === 0 ? plan.request.building : plan.request.destinationBuilding;
      if (!row || text(row, '楼栋') !== building || text(row,'物品类别号').toUpperCase() !== plan.request.sku) throw reconciliation();
      if (checkSpecialty && borrowLedgerSpecialty(row) !== plan.specialty)
        throw new ConflictException('实际库存台账的所属设备已变化，请先核对借调归属');
      return this.balance(row, postings, outbounds, schema);
    });
    const original = postings.filter(row => getRecordId(row) === recordId);
    if (phase === 'after') {
      if (original.length) {
        const evidence = parseBorrowReturnEvidence(original[0].fields?.[BORROW_RETURN_FIELDS.evidence]);
        if (!schema.groupedBySku || original.length !== 1 || !isConfirmedReturn(original[0]) ||
            text(original[0], INVENTORY_MOVEMENT_NATIVE_SKU_FIELD) !== plan.request.sku ||
            text(original[0], '借出楼栋') !== plan.request.building ||
            text(original[0], BORROW_FIELDS.mutation) !== '借调:' + plan.key ||
            evidence?.stage !== 'completed' || evidence.sourceInventoryId !== ledgerIds[0] ||
            evidence.destinationInventoryId !== ledgerIds[1]) throw reconciliation();
      }
      return;
    }
    if (original.length !== 1 || text(original[0], BORROW_FIELDS.sourceId) !== ledgerIds[0] ||
        text(original[0], BORROW_FIELDS.destinationId) !== ledgerIds[1]) throw reconciliation();
    const quantity = extractNumberValue(original[0].fields?.['借调数量']);
    const correction = readMovementCorrection(original[0], 'borrow');
    if (quantity === null || (correction?.original.quantity ?? quantity) !== plan.request.quantity ||
        (correction && correction.original.occurredAt !== new Date(plan.request.occurredAt).toISOString())) throw reconciliation();
    if (await this.store.hasUnverifiedDebit(plan.request.destinationBuilding, plan.request.sku, plan.key))
      throw new ConflictException('借入楼该物品有库存变动待核对，请稍后确认归还');
    if (balances[1] < quantity) throw new ConflictException('借入楼可用库存不足，无法确认整笔归还');
  }
  async verifyUnboundBorrowFormula(source: Source) {
    const schema = await this.verifySchema(source);
    if (schema.groupedBySku)
      throw new ConflictException('历史借调已按物品类别号和楼栋记账，缺少原始凭证，无法直接撤销');
  }
  private async verifySchema(s: Source, currentBorrowSchema?: InventoryWorkflowFieldSchema[]): Promise<BorrowAccountingSchema> {
    const [stock, borrow] = await Promise.all([
      this.gateway.getFieldSchemas(
        s.appToken,
        s.inventory,
        tableNames.inventory,
      ),
      currentBorrowSchema ?? this.gateway.getFieldSchemas(s.appToken, s.borrow, tableNames.borrow),
    ]);
    const field = (
      fields: InventoryWorkflowFieldSchema[],
      name: string,
      type: number | readonly number[],
    ) => {
      const f = fields.find((item) => item.fieldName === name);
      if (!f?.fieldId || !(typeof type === 'number' ? f.type === type : type.includes(f.type!)))
        throw new BorrowConfigurationError('借调记账字段尚未正确配置：' + name);
      return f;
    };
    for (const name of [
      BORROW_FIELDS.destination,
      BORROW_FIELDS.requiresReturn,
      BORROW_FIELDS.mutation,
      BORROW_FIELDS.fingerprint,
      BORROW_RETURN_FIELDS.evidence,
      BORROW_RETURN_FIELDS.stageLabel,
    ])
      field(borrow, name, 1);
    field(borrow, BORROW_RETURN_FIELDS.returnedAt, 5);
    field(borrow, BORROW_RETURN_FIELDS.confirmedAt, 5);
    if (!field(borrow, INVENTORY_MOVEMENT_NATIVE_SKU_FIELD, 1).writable)
      throw new BorrowConfigurationError('借调物品类别号尚未配置为可填写字段');
    const zoneField = borrow.find(item => item.fieldName === INVENTORY_LEDGER_ZONE_FIELD);
    if (!zoneField?.writable || (zoneField.type !== 3 && zoneField.type !== 4))
      throw new BorrowConfigurationError('借调物品资料尚未配置为可填写字段：' + INVENTORY_LEDGER_ZONE_FIELD);
    const zoneFieldType: 3 | 4 = zoneField.type;
    const borrowUnitOptions = inventoryUnitOptions(borrow);
    const sourceLocationField = borrow.find(field => field.fieldName === INVENTORY_MOVEMENT_LOCATION_FIELD);
    for (const name of INVENTORY_MOVEMENT_ITEM_FIELDS) {
      if (name === INVENTORY_LEDGER_ZONE_FIELD) continue;
      const target = inventoryMaterialFieldName(name, borrow);
      if (!field(borrow, target, ledgerTextOrSelectFields.has(target) ? [1, 3] : 3).writable)
        throw new BorrowConfigurationError('借调物品资料尚未配置为可填写字段：' + target);
    }
    const material = { stock, borrow, zoneFieldType, borrowUnitOptions, sourceLocationField };
    const ids = {
      ledgerTable: s.inventory,
      borrowTable: s.borrow,
      ledgerKey: field(stock, BORROW_FIELDS.ledgerKey, 1).fieldId!,
      initial: field(stock, '初始化库存数量', 2).fieldId!,
      inboundTotal: field(stock, '当前累积入库数量', 19).fieldId!,
      outboundTotal: field(stock, '当前累积出库数量', 19).fieldId!,
      quantity: field(borrow, '借调数量', 2).fieldId!,
      sourceId: field(borrow, BORROW_FIELDS.sourceId, 1).fieldId!,
      destinationId: field(borrow, BORROW_FIELDS.destinationId, 1).fieldId!,
    };
    const actual = field(stock, '剩余库存', 20).formulaExpression;
    const adjustment = stock.find(item => item.fieldName === INVENTORY_ADJUSTMENT_FIELDS.delta && item.type === 2);
    const variant = (formula: string) => inventoryStockFormulaVariant(actual, formula, s.inventory, adjustment?.fieldId);
    const borrowVariant = variant(borrowStockFormula(ids));
    if (borrowVariant) return { ...material, adjustmentEnabled: borrowVariant === 'adjusted' };
    const outboundTable = readEnv('FEISHU_WAREHOUSE_OUTBOUND_TABLE_ID');
    const grouped = skuWarehouseBorrowAccounting(s.inventory, stock, s.borrow, borrow);
    if (grouped?.enabled) {
      const inboundTable = readEnv('FEISHU_WAREHOUSE_INBOUND_TABLE_ID');
      if (!inboundTable || !outboundTable) throw new BorrowConfigurationError('入库或出库表未配置，无法校验借调库存');
      const [inbound, outbound] = await Promise.all([
        this.gateway.getFieldSchemas(s.appToken, inboundTable, tableNames.inbound),
        this.gateway.getFieldSchemas(s.appToken, outboundTable, tableNames.outbound),
      ]);
      const lookup = (movementTableId: string, movement: InventoryWorkflowFieldSchema[], lookupName: string, quantityField: string) =>
        hasSkuWarehouseQuantityLookup({
          ledgerTableId: s.inventory, ledger: stock, movementTableId, movement, lookupName, quantityField,
          skuField: INVENTORY_MOVEMENT_NATIVE_SKU_FIELD, buildingField: '楼栋',
        });
      if (!lookup(inboundTable, inbound, '当前累积入库数量', '入库数量') ||
          !lookup(outboundTable, outbound, '当前累积出库数量', '出库数量'))
        throw new BorrowConfigurationError('入库或出库数量查找引用不一致，暂不能借调');
      return { ...material, groupedBySku: true, adjustmentEnabled: grouped.adjustmentEnabled };
    }
    if (grouped) throw new BorrowConfigurationError('库存台账只扣减借出数量，请先配置借调收支和归还公式');
    if (outboundTable && actual?.replace(/\s+/g, '').includes(`bitable::$table[${outboundTable}].FILTER(`)) {
      const outbound = await this.gateway.getFieldSchemas(s.appToken, outboundTable, tableNames.outbound);
      const names = NATIVE_OUTBOUND_STOCK_FIELDS;
      const formula = nativeOutboundStockFormula({ ...ids, outboundTable,
        outboundLedgerId: field(outbound, names.ledgerRecordId, 1).fieldId!,
        outboundLegacyLink: field(outbound, names.legacyLink, 18).fieldId!,
        outboundQuantity: field(outbound, names.quantity, 2).fieldId!,
        outboundProgramStatus: field(outbound, names.status, 1).fieldId!,
      });
      const outboundVariant = variant(formula);
      if (outboundVariant) return { ...material, nativeOutboundTable: outboundTable, adjustmentEnabled: outboundVariant === 'adjusted' };
    }
    throw new BorrowConfigurationError('库存未启用借调收支公式，请先配置借调记账');
  }

  private search(s: Source, table: WritableBorrowStep, name: string, value: string) {
    return this.gateway.searchRecords({
      appToken: s.appToken,
      tableId: s[table],
      tableName: tableNames[table],
      filter: {
        conjunction: 'and',
        conditions: [{ field_name: name, operator: 'is', value: [value] }],
      },
    });
  }
  private async matching(
    s: Source,
    sku: string,
    building: string,
  ) {
    const results = await this.gateway.searchRecords({
      appToken: s.appToken, tableId: s.inventory, tableName: tableNames.inventory,
      filter: { conjunction: 'and', conditions: [
        { field_name: '物品类别号', operator: 'is', value: [sku] },
        { field_name: '楼栋', operator: 'is', value: [building] },
      ] },
    });
    const rows = results.filter(
      (row) =>
        text(row, '物品类别号').toUpperCase() === sku &&
        text(row, '楼栋') === building,
    );
    if (rows.length > 1)
      throw new ConflictException(
        `${building}的${sku}存在重复库存台账，请先核对`,
      );
    return rows[0];
  }

  private async checkGroupedLedgers(source: Source, plan: BorrowPlan, destinationId: string) {
    const { building, destinationBuilding, sku } = plan.request;
    const [out, incoming] = await Promise.all([
      this.matching(source, sku, building),
      this.matching(source, sku, destinationBuilding),
    ]);
    if (!out || !incoming || getRecordId(out) !== plan.sourceInventoryId || getRecordId(incoming) !== destinationId)
      throw new ConflictException('借调两端的库存台账已变化，请先核对');
  }
  private prepare(
    s: Source,
    request: BorrowPlan['request'],
    principal: AccessPrincipal,
    owner: string,
    key: string,
    fingerprint: string,
    { stock: stockSchema, zoneFieldType, borrowUnitOptions }: BorrowAccountingSchema,
    stock: BitableRecordItem | undefined,
    destStock: BitableRecordItem | undefined,
  ): BorrowPlan {
    if (
      !stock ||
      !getRecordId(stock) ||
      text(stock, '楼栋') !== request.building ||
      text(stock, '物品类别号').toUpperCase() !== request.sku ||
      (request.inventoryRecordId &&
        getRecordId(stock) !== request.inventoryRecordId)
    )
      throw new ConflictException('借出库存台账已变化，请重新选择物品');
    const specialty = borrowLedgerSpecialty(stock);
    this.authorize(principal, request, specialty);
    const option = buildMovementOptions({
      catalog: [stock],
      inventory: [stock],
      type: 'borrow',
      building: request.building,
    })[0];
    if (!option)
      throw new ConflictException('借出物品或库存已变化，请重新选择物品');
    validateMovementCreateRequest({ ...request, catalogRecordId: getRecordId(stock) }, option);
    if (!ledgerLabel(stock, '名称')) throw new ConflictException('借出库存台账缺少品名，请先完善物品资料');
    if (destStock) this.assertSameItem(stock, destStock);
    const ledgerFields = borrowDestinationFields(stock, request.destinationBuilding, request.sku);
    if (!destStock) {
      Object.assign(ledgerFields, inventoryUnitWriteFields(stock.fields?.计数单位, inventoryUnitOptions(stockSchema)));
      for (const [name, value] of Object.entries(destinationWriteFields(ledgerFields, stockSchema))) {
        const type = typeof value === 'number' ? 2 : name === '物品类别号' ? 1 : 3;
        if (!stockSchema.some(field => field.fieldName === name && field.writable &&
            (field.type === type || ledgerTextOrSelectFields.has(name) && field.type === 1)))
          throw new BorrowConfigurationError('目的库存台账字段尚未正确配置：' + name);
      }
    }
    const {
      accountId,
      authorizationVersion,
      role,
      purchaseBuilding,
      specialties,
      buildings,
      impersonation,
    } = principal;
    return {
      key,
      fingerprint,
      owner,
      source: sourceFingerprint(s, true),
      request,
      authorization: {
        accountId,
        authorizationVersion,
        role,
        purchaseBuilding,
        specialties,
        buildings,
        impersonation,
      },
      sourceInventoryId: getRecordId(stock),
      ledgerFields,
      movementItemFields: {
        ...borrowMovementItemFields(stock, request.sku, zoneFieldType),
        ...inventoryUnitWriteFields(stock.fields?.计数单位, borrowUnitOptions),
      },
      sourceLocation: option.location,
      unit: option.unit,
      itemName: option.name,
      specialty,
      ...(s.catalog ? { legacySource: sourceFingerprint(s, false) } : {}),
      createdDestinationInventory: !destStock,
      records: {
        ...(destStock ? { inventory: getRecordId(destStock) } : {}),
      },
    };
  }
  private assertSameItem(
    source: BitableRecordItem,
    destination: BitableRecordItem,
  ) {
    for (const field of ['名称', INVENTORY_LEGACY_SPECIFICATION_FIELD, '计数单位']) {
      if (ledgerLabel(source, field) !== ledgerLabel(destination, field))
        throw new ConflictException(
          '去向楼栋已有同编号但品名、规格或单位不同的物品，请核对',
        );
    }
  }

  private assertPreparedOrigin(plan: BorrowPlan, origin: BitableRecordItem) {
    const { request } = plan;
    const zoneFieldType = Array.isArray(plan.movementItemFields?.[INVENTORY_LEDGER_ZONE_FIELD]) ? 4 : 3;
    const { [INVENTORY_LEDGER_ZONE_FIELD]: _savedZone, ...submittedMaterial } = plan.movementItemFields || {};
    const { [INVENTORY_LEDGER_ZONE_FIELD]: _currentZone, ...currentMaterial } = borrowMovementItemFields(origin, request.sku, zoneFieldType);
    // The original request keeps its submitted location and zone. Relocation does not change the bound ledger row.
    if (!plan.ledgerFields || getRecordId(origin) !== plan.sourceInventoryId || text(origin, '楼栋') !== request.building ||
      text(origin, '物品类别号').toUpperCase() !== request.sku || borrowLedgerSpecialty(origin) !== plan.specialty ||
      materialFingerprint(borrowDestinationFields(origin, request.destinationBuilding, request.sku)) !== materialFingerprint(plan.ledgerFields) ||
      (plan.movementItemFields && materialFingerprint(currentMaterial) !== materialFingerprint(submittedMaterial)))
      throw new ConflictException('借出库存台账资料已变化，请重新选择物品');
  }

  private async execute(
    s: Source,
    plan: BorrowPlan,
    schema: BorrowAccountingSchema,
    caller?: AccessPrincipal,
  ): Promise<InventoryBorrowReceipt> {
    const { nativeOutboundTable, zoneFieldType, borrowUnitOptions, stock, sourceLocationField } = schema;
    if (plan.source !== sourceFingerprint(s, !!plan.ledgerFields))
      throw new ConflictException('借调多维表配置已变化，请核对原申请');
    const savedZone = plan.movementItemFields?.[INVENTORY_LEDGER_ZONE_FIELD];
    if (savedZone && Array.isArray(savedZone) !== (zoneFieldType === 4))
      throw new BorrowConfigurationError('借调库内外字段类型已变化，请核对原申请');
    if (plan.sourceLocation && sourceLocationField && (sourceLocationField.type !== 1 || !sourceLocationField.writable))
      throw new BorrowConfigurationError('借调来源库位必须是可写文本字段，请核对原申请');
    const { request } = plan;
    const marker = '借调:' + plan.key;
    try {
      const authorize = () => this.authorizeWrite(plan, caller);
      const movementUnit = inventoryUnitWriteFields(plan.movementItemFields?.计数单位, borrowUnitOptions);
      let destId = plan.records.inventory;
      // Pre-cutover requests may be reconciled from an existing posting, but
      // incomplete legacy category writes cannot establish a new stock debit.
      if (!plan.ledgerFields && !plan.records.borrow && plan.inDoubt !== 'borrow') throw reconciliation();
      if (plan.ledgerFields && !plan.records.borrow && plan.inDoubt !== 'borrow') {
        destId = await this.ensureRow(
          s,
          plan,
          'inventory',
          { ...destinationWriteFields(plan.ledgerFields, stock), ...inventoryUnitWriteFields(plan.ledgerFields.计数单位, inventoryUnitOptions(stock)) },
          marker,
          async () => {
            authorize();
            const origin = await this.gateway.getRecord(s.appToken, s.inventory, plan.sourceInventoryId, tableNames.inventory);
            this.assertPreparedOrigin(plan, origin);
          },
        );
      }
      if (!destId) throw reconciliation();
      const destinationId = destId;
      const material = { ...movementWriteFields(plan, schema), ...movementUnit };
      const fields = {
        ...material,
        ...(plan.sourceLocation ? { [INVENTORY_MOVEMENT_LOCATION_FIELD]: plan.sourceLocation } : {}),
        [BORROW_RETURN_FIELDS.stageLabel]: BORROW_RETURN_STAGE_LABELS[request.requiresReturn ? 'awaiting-return' : 'not-required'],
        物品申请人: [{ id: request.applicantOpenId }],
        经办人: [{ id: request.operatorOpenId }],
        借出楼栋: request.building,
        借调数量: request.quantity,
        借调原因: request.reason,
        借调时间: Date.parse(request.occurredAt),
        ...(request.requiresReturn
          ? {
              物品状态: '未归还',
              预期归还时间: Date.parse(request.expectedReturnAt!),
            }
          : {}),
        [BORROW_FIELDS.destination]: request.destinationBuilding,
        [BORROW_FIELDS.requiresReturn]: request.requiresReturn ? '是' : '否',
        [BORROW_FIELDS.sourceId]: plan.sourceInventoryId,
        [BORROW_FIELDS.destinationId]: destinationId,
      };
      const recordId = await this.ensureRow(
        s,
        plan,
        'borrow',
        fields,
        marker,
        async () => {
          authorize();
          if (plan.sourceLocation && !sourceLocationField) {
            await this.gateway.ensureTextField(s.appToken, s.borrow, INVENTORY_MOVEMENT_LOCATION_FIELD, tableNames.borrow);
          }
          const originalFields = plan.ledgerFields;
          if (!originalFields) throw reconciliation();
          if (schema.groupedBySku) await this.checkGroupedLedgers(s, plan, destinationId);
          const origin = await this.bindLedgers(s, plan, originalFields, destinationId);
          const [postings, outbounds] = await Promise.all([
            this.postings(s, [plan.sourceInventoryId], schema.groupedBySku ? request.sku : undefined),
            this.nativeOutboundDebits(s, nativeOutboundTable, [plan.sourceInventoryId]),
          ]);
          if (await this.store.hasUnverifiedDebit(request.building, request.sku, plan.key))
            throw new ConflictException('来源楼该物品有库存变动待核对，请稍后再借调');
          if (this.balance(origin, postings, outbounds, schema) < request.quantity)
            throw new ConflictException(
              '借出楼栋的可用库存已不足，请核对原借调',
            );
          authorize();
        },
        material,
      );
      // The one movement is the debit and the credit. Verify both bindings and
      // each formula's visible result before notifying the recipient.
      const ledgerIds = [plan.sourceInventoryId, destinationId];
      const [[out, incoming], postings, outbounds] = await Promise.all([
        this.gateway.getRecords(
          s.appToken,
          s.inventory,
          ledgerIds,
          tableNames.inventory,
        ),
        this.postings(s, ledgerIds, schema.groupedBySku ? request.sku : undefined),
        this.nativeOutboundDebits(s, nativeOutboundTable, ledgerIds),
      ]);
      if (
        text(out, '楼栋') !== request.building ||
        text(incoming, '楼栋') !== request.destinationBuilding ||
        [out, incoming].some(
          (row) => text(row, '物品类别号').toUpperCase() !== request.sku,
        )
      )
        throw reconciliation();
      this.balance(out, postings, outbounds, schema, recordId, 'out');
      this.balance(incoming, postings, outbounds, schema, recordId, 'in');
      const receipt: InventoryBorrowReceipt = {
        clientMutationId: request.clientMutationId,
        recordId,
        building: request.building,
        destinationBuilding: request.destinationBuilding,
        sku: request.sku,
        itemName: plan.itemName,
        unit: plan.unit,
        quantity: request.quantity,
        requiresReturn: request.requiresReturn,
        expectedReturnAt: request.expectedReturnAt || null,
        completedAt: new Date().toISOString(),
        createdDestinationInventory: plan.createdDestinationInventory,
      };
      // The borrow row also changes computed fields on both ledger rows.
      for (const table of [s.inventory, s.borrow])
        this.gateway.invalidateRecordsCache(s.appToken, table);
      this.management.invalidateCache();
      await this.store.save(plan.key, (p) => {
        p.completed = receipt;
      });
      return receipt;
    } catch (error) {
      // Only unlock an editable draft when we know no borrow creation is outstanding.
      if (
        !plan.records.borrow &&
        !plan.inDoubt &&
        (error instanceof ConflictException ||
          error instanceof ForbiddenException ||
          error instanceof InventoryWorkflowRecordNotFoundError ||
          error instanceof InventoryWorkflowRecordDefinitelyNotWrittenError)
      ) {
        await this.store.save(plan.key, (p) => {
          p.failed = error.message;
        });
        throw notWritten(error.message);
      }
      await this.store.save(plan.key, (p) => {
        p.attempts = (p.attempts || 0) + 1;
        p.nextAttemptAt =
          Date.now() +
          Math.min(30 * 60_000, 30_000 * 2 ** Math.min(6, p.attempts - 1));
      });
      throw reconciliation();
    }
  }

  private async bindLedgers(source: Source, plan: BorrowPlan, original: Fields, destinationId: string) {
    const ids = [plan.sourceInventoryId, destinationId];
    const { building, destinationBuilding, sku } = plan.request;
    const read = async () => {
      const rows = await this.gateway.getRecords(source.appToken, source.inventory, ids, tableNames.inventory);
      return ids.map((id, index) => {
        const row = rows.find(r => getRecordId(r) === id);
        if (!row || text(row, '楼栋') !== (index ? destinationBuilding : building) || text(row, '物品类别号').toUpperCase() !== sku)
          throw new ConflictException('库存记录归属已变化');
        if (index === 0) this.assertPreparedOrigin(plan, row);
        else this.assertSameItem({ fields: original }, row);
        const key = text(row, BORROW_FIELDS.ledgerKey);
        if (key && key !== id) throw new ConflictException('库存记录借调标识不一致');
        return row;
      });
    };
    let rows = await read();
    const missing = rows.filter(row => !text(row, BORROW_FIELDS.ledgerKey));
    if (missing.length) {
      const written = await Promise.allSettled(missing.map(row => {
        const id = getRecordId(row);
        return this.gateway.updateRecord(source.appToken, source.inventory, id, { [BORROW_FIELDS.ledgerKey]: id }, tableNames.inventory);
      }));
      for (const result of written) if (result.status === 'rejected') throw result.reason;
      rows = await read();
      if (rows.some(row => !text(row, BORROW_FIELDS.ledgerKey))) throw new ConflictException('库存记录借调标识不一致');
    }
    return rows[0];
  }
  private postings(s: Source, ids: string[], sku?: string) {
    const conditions: { field_name: string; operator: 'is'; value: string[] }[] = ids.flatMap(key =>
      [BORROW_FIELDS.sourceId, BORROW_FIELDS.destinationId].map(name => ({
        field_name: name, operator: 'is' as const, value: [key],
      })),
    );
    if (sku) conditions.push({ field_name: INVENTORY_MOVEMENT_NATIVE_SKU_FIELD, operator: 'is', value: [sku] });
    return this.gateway.searchRecords({
      appToken: s.appToken,
      tableId: s.borrow,
      tableName: tableNames.borrow,
      filter: {
        conjunction: 'or',
        conditions,
      },
    });
  }
  private async nativeOutboundDebits(s: Source, outboundTable: string | undefined, ids: string[]) {
    const totals = new Map<string, number>();
    if (!outboundTable) return totals;
    const names = NATIVE_OUTBOUND_STOCK_FIELDS;
    const rows = await this.gateway.searchRecords({
      appToken: s.appToken, tableId: outboundTable, tableName: tableNames.outbound,
      filter: { conjunction: 'or', conditions: ids.map(value => ({
        field_name: names.ledgerRecordId, operator: 'is', value: [value],
      })) },
    });
    for (const row of rows) {
      const key = text(row, names.ledgerRecordId);
      if (!ids.includes(key)) throw reconciliation();
      if (text(row, names.status) !== names.confirmedStatus) continue;
      if (!isBlankInventoryRecordLink(row.fields?.[names.legacyLink])) continue;
      const quantity = extractNumberValue(row.fields?.[names.quantity]);
      if (quantity === null || quantity <= 0 || !Number.isSafeInteger(quantity)) throw reconciliation();
      totals.set(key, (totals.get(key) ?? 0) + quantity);
    }
    return totals;
  }
  private balance(
    stock: BitableRecordItem,
    postings: BitableRecordItem[],
    nativeOutbounds: ReadonlyMap<string, number>,
    { adjustmentEnabled, groupedBySku }: BorrowAccountingSchema,
    expectedId?: string,
    side?: 'out' | 'in',
  ) {
    const key = getRecordId(stock);
    const sku = text(stock, '物品类别号');
    const building = text(stock, '楼栋');
    const matchesSku = (row: BitableRecordItem) => text(row, INVENTORY_MOVEMENT_NATIVE_SKU_FIELD) === sku;
    const debits = postings.filter(row => text(row, BORROW_FIELDS.sourceId) === key &&
      (!groupedBySku || (matchesSku(row) && text(row, '借出楼栋') === building)));
    const credits = postings.filter(row => text(row, BORROW_FIELDS.destinationId) === key &&
      (!groupedBySku || (matchesSku(row) && text(row, BORROW_FIELDS.destination) === building &&
        text(row, BORROW_FIELDS.sourceId) && text(row, BORROW_FIELDS.mutation))));
    if (
      expectedId &&
      !(side === 'out' ? debits : credits).some(
        (row) => getRecordId(row) === expectedId,
      )
    )
      throw reconciliation();
    const sum = (rows: BitableRecordItem[]) =>
      rows.reduce((n, row) => {
        const qty = extractNumberValue(row.fields?.['借调数量']);
        if (
          qty === null ||
          qty <= 0 ||
          !Number.isSafeInteger(qty)
        )
          throw reconciliation();
        return n + qty;
      }, 0);
    const base = (name: string) => {
      if (!text(stock, name)) return 0;
      const n = extractNumberValue(stock.fields?.[name]);
      if (n === null) throw reconciliation();
      return n;
    };
    let debit = sum(debits);
    if (groupedBySku) {
      const gross = postings.filter(row => matchesSku(row) && text(row, '借出楼栋') === building);
      const total = sum(gross);
      if (total !== base('当前累积借调数量')) throw reconciliation();
      debit = total - sum(gross.filter(isConfirmedReturn));
    }
    const n =
      base('当前累积入库数量') -
      base('当前累积出库数量') +
      base('初始化库存数量') +
      sum(credits) - debit -
      (nativeOutbounds.get(key) ?? 0) +
      (adjustmentEnabled ? base(INVENTORY_ADJUSTMENT_FIELDS.delta) : 0);
    const actual = extractNumberValue(stock.fields?.['剩余库存']);
    if (
      text(stock, BORROW_FIELDS.ledgerKey) !== key ||
      actual === null ||
      (adjustmentEnabled ? Math.abs(actual - n) > 1e-9 : actual !== n)
    )
      throw reconciliation();
    return actual;
  }
  private async ensureRow(
    s: Source,
    plan: BorrowPlan,
    step: WritableBorrowStep,
    fields: Fields,
    marker: string,
    beforeDispatch: () => void | Promise<void>,
    material: Fields = {},
  ): Promise<string> {
    const markerField =
      step === 'borrow' ? BORROW_FIELDS.mutation : '入库创建标识';
    const fpField =
      step === 'borrow' ? BORROW_FIELDS.fingerprint : '入库请求指纹';
    let existing = plan.records[step];
    if (existing && step !== 'borrow') {
      const row = await this.gateway.getRecord(
        s.appToken,
        s[step],
        existing,
        tableNames[step],
      );
      if (
        text(row, '楼栋') !== plan.request.destinationBuilding ||
        text(row, '物品类别号').toUpperCase() !== plan.request.sku
      )
        throw reconciliation();
      if (step === 'inventory' && plan.ledgerFields)
        this.assertSameItem({ fields: plan.ledgerFields }, row);
      return existing;
    }
    // On first arrival or recovery, get the marker and possible destination SKU
    // from one snapshot. A marker must still match the original fingerprint.
    const candidates = step === 'inventory' ? await this.gateway.searchRecords({
      appToken: s.appToken, tableId: s.inventory, tableName: tableNames.inventory,
      filter: { conjunction: 'or', conditions: [
        { field_name: markerField, operator: 'is', value: [marker] },
        { field_name: '物品类别号', operator: 'is', value: [plan.request.sku] },
      ] },
    }) : await this.search(s, step, markerField, marker);
    const found = candidates.filter(
      (r) => text(r, markerField) === marker,
    );
    if (found.length > 1) throw reconciliation();
    if (found.length) existing = getRecordId(found[0]);
    if (!existing) {
      const recovering = plan.inDoubt === step;
      if (step === 'inventory') {
        const matches = candidates.filter(row => text(row, '物品类别号').toUpperCase() === plan.request.sku &&
          text(row, '楼栋') === plan.request.destinationBuilding);
        if (matches.length > 1) throw new ConflictException(`${plan.request.destinationBuilding}的${plan.request.sku}存在重复库存台账，请先核对`);
        const current = matches[0];
        if (current) {
          if (recovering) throw reconciliation();
          if (step === 'inventory' && plan.ledgerFields)
            this.assertSameItem({ fields: plan.ledgerFields }, current);
          const recordId = getRecordId(current);
          await this.store.save(plan.key, (p) => {
            p.records[step] = recordId;
            if (step === 'inventory') p.createdDestinationInventory = false;
          });
          plan.records[step] = recordId;
          if (step === 'inventory') plan.createdDestinationInventory = false;
          return recordId;
        }
      }
      if (
        recovering &&
        (!plan.inDoubtSince ||
          Date.now() - plan.inDoubtSince >= clientTokenRetryWindowMs)
      )
        throw reconciliation();
      await beforeDispatch();
      if (!recovering) {
        plan.inDoubt = step;
        plan.inDoubtSince = Date.now();
        await this.store.save(plan.key, (p) => {
          p.inDoubt = step;
          p.inDoubtSince = plan.inDoubtSince;
        });
      }
      try {
        existing = await this.gateway.createRecord(
          s.appToken,
          s[step],
          { ...fields, [markerField]: marker, [fpField]: plan.fingerprint },
          tableNames[step],
          stepToken(plan.key, step),
        );
      } catch (e) {
        if (
          !recovering &&
          e instanceof InventoryWorkflowRecordDefinitelyNotWrittenError
        ) {
          await this.store.save(plan.key, (p) => {
            delete p.inDoubt;
            delete p.inDoubtSince;
          });
          delete plan.inDoubt;
          delete plan.inDoubtSince;
        }
        throw e;
      }
    }
    const row = await this.gateway.getRecord(
      s.appToken,
      s[step],
      existing,
      tableNames[step],
    );
    if (
      text(row, markerField) !== marker ||
      text(row, fpField) !== plan.fingerprint
    )
      throw reconciliation();
    if (step === 'inventory' && plan.ledgerFields &&
      Object.entries(plan.ledgerFields).some(([name, value]) => typeof value === 'number'
        ? extractNumberValue(row.fields?.[name]) !== value
        : (name === '物品类别号' ? text : ledgerLabel)(row, name) !== (name === '计数单位' ? readInventoryUnit(value) : value)))
      throw reconciliation();
    if (
      step === 'borrow' &&
      (text(row, BORROW_FIELDS.sourceId) !== plan.sourceInventoryId ||
        (plan.sourceLocation && text(row, INVENTORY_MOVEMENT_LOCATION_FIELD) !== plan.sourceLocation) ||
        text(row, BORROW_FIELDS.destinationId) !==
          fields[BORROW_FIELDS.destinationId] ||
        text(row, BORROW_FIELDS.destination) !==
          plan.request.destinationBuilding ||
        text(row, '借出楼栋') !== plan.request.building ||
        text(row, BORROW_FIELDS.requiresReturn) !==
          (plan.request.requiresReturn ? '是' : '否') ||
        (plan.request.requiresReturn &&
          extractNumberValue(row.fields?.['预期归还时间']) !==
            Date.parse(plan.request.expectedReturnAt!)) ||
        (readMovementCorrection(row, 'borrow')?.original.quantity ?? extractNumberValue(row.fields?.['借调数量'])) !== plan.request.quantity ||
        Object.entries(material).some(([name, value]) =>
          (name === INVENTORY_MOVEMENT_NATIVE_SKU_FIELD ? text : ledgerLabel)(row, name) !==
            (name === '计数单位' ? readInventoryUnit(value) : Array.isArray(value) ? value[0] : value)))
    )
      throw reconciliation();
    await this.store.save(plan.key, (p) => {
      p.records[step] = existing;
      delete p.inDoubt;
      delete p.inDoubtSince;
    });
    plan.records[step] = existing;
    if (plan.inDoubt === step) {
      delete plan.inDoubt;
      delete plan.inDoubtSince;
    }
    return existing;
  }
}

function stepToken(key: string, step: BorrowStep) {
  const h = digest([key, step]);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
}
function response(
  receipt: InventoryBorrowReceipt,
): InventoryMovementCreateResponse {
  return {
    success: true,
    type: 'borrow',
    recordId: receipt.recordId,
    message: '借调成功，两栋库存已更新',
  };
}
