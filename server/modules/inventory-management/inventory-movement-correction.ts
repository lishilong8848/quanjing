import { ConflictException } from '@nestjs/common';
import type { InventoryMovementType, InventoryRecordEditValue } from '../../../shared/inventory-management.interface';
import {
  extractDisplayText, extractNumberValue, getRecordId, type BitableRecordItem,
} from '../../common/feishu/bitable-direct-read';
import { parseDeterministicDateTime, readInventoryMovementEditText } from './inventory-management.mapper';

export const INVENTORY_MOVEMENT_CORRECTION_FIELD = '程序流转更正凭证';
export const inventoryMovementEditKeys = {
  inbound: { date: '入库日期', quantity: '入库数量', fingerprint: '入库请求指纹' },
  outbound: { date: '出库时间', quantity: '出库数量', fingerprint: '出库请求指纹' },
  borrow: { date: '借调时间', quantity: '借调数量', fingerprint: '借调请求指纹' },
} as const;

type MovementFacts = { quantity: number; occurredAt: string };
type MovementCorrection = {
  v: 1;
  recordId: string;
  fingerprint: string;
  original: MovementFacts;
  corrected: MovementFacts;
};

function validFacts(value: MovementFacts | undefined): value is MovementFacts {
  return !!value && Number.isSafeInteger(value.quantity) && value.quantity > 0 &&
    typeof value.occurredAt === 'string' && parseDeterministicDateTime(value.occurredAt) === value.occurredAt;
}

export function movementFacts(record: BitableRecordItem, type: InventoryMovementType): MovementFacts | undefined {
  const keys = inventoryMovementEditKeys[type];
  const quantity = extractNumberValue(record.fields?.[keys.quantity]);
  const occurredAt = parseDeterministicDateTime(record.fields?.[keys.date]);
  const facts = quantity !== null && occurredAt ? { quantity, occurredAt } : undefined;
  return validFacts(facts) ? facts : undefined;
}

export function readMovementCorrection(record: BitableRecordItem, type: InventoryMovementType): MovementCorrection | undefined {
  const raw = movementCorrectionText(record);
  if (!raw) return;
  const fingerprint = extractDisplayText(record.fields?.[inventoryMovementEditKeys[type].fingerprint]).trim();
  const facts = movementFacts(record, type);
  try {
    const value = JSON.parse(raw) as MovementCorrection;
    if (value?.v === 1 && value.recordId === getRecordId(record) && fingerprint && value.fingerprint === fingerprint &&
        validFacts(value.original) && validFacts(value.corrected) && facts?.quantity === value.corrected.quantity &&
        facts.occurredAt === value.corrected.occurredAt) {
      return value;
    }
  } catch {
    // The caller must reconcile inconsistent information before another edit.
  }
}

export function movementCorrectionText(record: BitableRecordItem): string | null {
  return readInventoryMovementEditText(record.fields?.[INVENTORY_MOVEMENT_CORRECTION_FIELD]);
}

export function movementCorrectionWrite(
  record: BitableRecordItem,
  type: InventoryMovementType,
  changes: ReadonlyMap<string, InventoryRecordEditValue>,
): string {
  const keys = inventoryMovementEditKeys[type];
  const current = movementFacts(record, type);
  const fingerprint = extractDisplayText(record.fields?.[keys.fingerprint]).trim();
  const previous = readMovementCorrection(record, type);
  if (!current || !fingerprint || (!previous && movementCorrectionText(record))) {
    throw new ConflictException('原流转数量、时间或更正凭证无法核对');
  }
  const corrected = {
    quantity: changes.get(keys.quantity) ?? current.quantity,
    occurredAt: changes.get(keys.date) ?? current.occurredAt,
  } as MovementFacts;
  if (!validFacts(corrected)) throw new ConflictException('更正数量或时间无效');
  return JSON.stringify({
    v: 1, recordId: getRecordId(record), fingerprint,
    original: previous?.original ?? current, corrected,
  } satisfies MovementCorrection);
}
