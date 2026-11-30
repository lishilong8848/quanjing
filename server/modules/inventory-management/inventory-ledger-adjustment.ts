import { BadRequestException, ServiceUnavailableException } from '@nestjs/common';
import type { AccessPrincipal } from '../../../shared/access-control.interface';
import { INVENTORY_ADJUSTMENT_FIELDS, inventoryAdjustmentFormulaEnabled } from '../../../shared/inventory-borrow-schema';
import type { InventoryLedgerAdjustmentSummary, InventoryRecordEditRequest } from '../../../shared/inventory-management.interface';
import { extractNumberValue, type BitableRecordItem } from '../../common/feishu/bitable-direct-read';
import { readInventoryMovementEditText } from './inventory-management.mapper';
import type { InventoryWorkflowFieldSchema } from './inventory-workflow.gateway';

export const INVENTORY_BALANCE_FIELD = '剩余库存';
const ADJUSTMENT_SCALE = 1_000_000;
const MAX_TARGET_QUANTITY = 1_000_000_000;
const AUDIT_LIMIT = 50_000;
const MUTATION_ID = /^[a-zA-Z0-9_-]{8,128}$/;
const FINGERPRINT = /^[a-f0-9]{64}$/;

export type InventoryLedgerAdjustmentInput = NonNullable<InventoryRecordEditRequest['adjustment']>;
type Receipt = InventoryLedgerAdjustmentSummary & { id: string; fingerprint: string; actorId?: string };

export function isInventoryLedgerMutationId(value: unknown): value is string {
  return typeof value === 'string' && MUTATION_ID.test(value);
}

export function normalizeLedgerAdjustment(raw: unknown): InventoryLedgerAdjustmentInput {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new BadRequestException('库存调整申请格式无效');
  const { mutationId, quantity, reason } = raw as Partial<InventoryLedgerAdjustmentInput>;
  if (!isInventoryLedgerMutationId(mutationId)) throw new BadRequestException('库存调整申请编号无效');
  if (typeof quantity !== 'number' || !Number.isFinite(quantity) || quantity < 0 || quantity > MAX_TARGET_QUANTITY ||
      Number(quantity.toFixed(6)) !== quantity) {
    throw new BadRequestException('调整后数量须为 0 至 10 亿之间的数字，最多六位小数');
  }
  const note = typeof reason === 'string' ? reason.trim() : '';
  if (!note || note.length > 300 || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(note)) {
    throw new BadRequestException('请填写库存调整原因，限 300 字');
  }
  return { mutationId, quantity, reason: note };
}

export function hasLedgerAdjustmentFields(tableId: string, schemas: readonly InventoryWorkflowFieldSchema[]): boolean {
  const delta = schemas.find(field => field.fieldName === INVENTORY_ADJUSTMENT_FIELDS.delta && field.type === 2 && field.writable);
  const audit = schemas.find(field => field.fieldName === INVENTORY_ADJUSTMENT_FIELDS.audit && field.type === 1 && field.writable);
  const formula = schemas.find(field => field.fieldName === INVENTORY_BALANCE_FIELD && field.type === 20)?.formulaExpression;
  return Boolean(delta?.fieldId && audit && formula && inventoryAdjustmentFormulaEnabled(formula, tableId, delta.fieldId));
}

function normalizedStoredNumber(value: unknown): number | null {
  const number = extractNumberValue(value);
  if (number === null) return null;
  const scaled = number * ADJUSTMENT_SCALE;
  const rounded = Math.round(scaled);
  if (!Number.isSafeInteger(rounded) || Math.abs(scaled - rounded) > Math.max(0.000001, Math.abs(scaled) * Number.EPSILON)) return null;
  return rounded / ADJUSTMENT_SCALE;
}

function isAdjustmentReceipt(value: unknown): value is Receipt {
  if (!value || typeof value !== 'object') return false;
  const item = value as Partial<Receipt>;
  return isInventoryLedgerMutationId(item.id) && typeof item.fingerprint === 'string' && FINGERPRINT.test(item.fingerprint) &&
    typeof item.before === 'number' && Number.isFinite(item.before) && typeof item.after === 'number' && Number.isFinite(item.after) &&
    typeof item.reason === 'string' && Boolean(item.reason.trim()) && typeof item.operator === 'string' &&
    typeof item.at === 'string' && Number.isFinite(Date.parse(item.at));
}

export function readLedgerAdjustment(record: BitableRecordItem) {
  const fields = record.fields || {};
  const balance = normalizedStoredNumber(fields[INVENTORY_BALANCE_FIELD]);
  const rawDelta = fields[INVENTORY_ADJUSTMENT_FIELDS.delta];
  const delta = rawDelta == null || rawDelta === '' || Array.isArray(rawDelta) && !rawDelta.length ? 0 : normalizedStoredNumber(rawDelta);
  const rawAudit = fields[INVENTORY_ADJUSTMENT_FIELDS.audit];
  const auditText = readInventoryMovementEditText(rawAudit) || '';
  let receipts: Receipt[];
  try {
    if (!auditText && rawAudit != null && typeof rawAudit !== 'string' && !(Array.isArray(rawAudit) && !rawAudit.length)) return null;
    const stored: unknown = auditText ? JSON.parse(auditText) : [];
    if (!Array.isArray(stored) || !stored.every(isAdjustmentReceipt) || new Set(stored.map(item => item.id)).size !== stored.length) return null;
    receipts = stored;
  } catch {
    return null;
  }
  if (balance === null || delta === null || (!receipts.length && delta !== 0)) return null;
  const recordedDelta = receipts.reduce((total, item) => total + Math.round(item.after * ADJUSTMENT_SCALE) - Math.round(item.before * ADJUSTMENT_SCALE), 0);
  if (!Number.isSafeInteger(recordedDelta) || recordedDelta !== Math.round(delta * ADJUSTMENT_SCALE)) return null;
  return { balance, delta, receipts, auditText };
}

export function ledgerAdjustmentSummary(receipt: Receipt): InventoryLedgerAdjustmentSummary {
  const { before, after, reason, operator, at } = receipt;
  return { before, after, reason, operator, at };
}

export function prepareLedgerAdjustment(
  current: NonNullable<ReturnType<typeof readLedgerAdjustment>>,
  input: InventoryLedgerAdjustmentInput,
  principal: AccessPrincipal,
  fingerprint: string,
) {
  const deltaScaled = Math.round(current.delta * ADJUSTMENT_SCALE) + Math.round(input.quantity * ADJUSTMENT_SCALE) - Math.round(current.balance * ADJUSTMENT_SCALE);
  if (!Number.isSafeInteger(deltaScaled)) throw new BadRequestException('累计库存调整量超出支持范围');
  const delta = deltaScaled / ADJUSTMENT_SCALE;
  const actorId = principal.impersonation?.actorAccountId || principal.accountId;
  const operator = principal.impersonation?.actorName || principal.displayName || actorId || '库房管理员';
  const receipt: Receipt = {
    id: input.mutationId, fingerprint, before: current.balance, after: input.quantity, reason: input.reason,
    operator, at: new Date().toISOString(), ...(actorId ? { actorId } : {}),
  };
  const auditText = JSON.stringify([...current.receipts, receipt], null, 1);
  if (auditText.length > AUDIT_LIMIT) {
    throw new ServiceUnavailableException('此台账的库存调整记录已达容量上限，请联系管理员');
  }
  return { delta, auditText, receipt };
}
