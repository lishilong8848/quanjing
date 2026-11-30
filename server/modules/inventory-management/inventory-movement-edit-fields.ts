import {
  INVENTORY_MOVEMENT_NOTE_FIELD,
  type InventoryMovementType,
  type InventoryRecordEditField,
} from '../../../shared/inventory-management.interface';
import { BORROW_FIELDS, NATIVE_OUTBOUND_STOCK_FIELDS } from '../../../shared/inventory-borrow-schema';
import { BORROW_RETURN_FIELDS, hasBorrowReturnEvidence } from '../../../shared/inventory-borrow-return';
import { extractDisplayText, type BitableRecordItem } from '../../common/feishu/bitable-direct-read';
import { readInventoryLedgerSpecialty } from './inventory-inbound-catalog.rules';
import {
  isProgramInventoryOutboundRecord,
  normalizeBuilding,
  parseDeterministicDateTime,
  readBorrowRecordTerms,
  readInventoryMovementEditText,
} from './inventory-management.mapper';
import type { InventoryWorkflowFieldSchema } from './inventory-workflow.gateway';

export { INVENTORY_MOVEMENT_NOTE_FIELD, readInventoryMovementEditText };

const editFields: Record<InventoryMovementType, { date: string; reason?: string }> = {
  inbound: { date: '入库日期' },
  outbound: { date: '出库时间', reason: '出库原因/出库后使用地点' },
  borrow: { date: '借调时间', reason: '借调原因' },
};

export function inventoryMovementEditFields(
  type: InventoryMovementType,
  record: BitableRecordItem,
  schemas: readonly InventoryWorkflowFieldSchema[],
): InventoryRecordEditField[] {
  const fields = record.fields || {};
  const schemaByName = new Map(schemas.map((schema) => [schema.fieldName, schema]));
  const result = inventoryManagementNoteFields(record, schemas);
  // Program requests retain their original facts because approval, recovery and stock use their fingerprints.
  if (hasProgramIdentity(type, fields)) return result;
  const { date, reason } = editFields[type];
  const dateSchema = schemaByName.get(date);
  if (dateSchema?.writable && dateSchema.type === 5) {
    result.push({ key: date, label: date, input: 'datetime', value: parseDeterministicDateTime(fields[date]), required: true });
  }
  if (reason) {
    const reasonSchema = schemaByName.get(reason);
    if (reasonSchema?.writable && reasonSchema.type === 1) {
      result.push({ key: reason, label: reason, input: 'note', value: readInventoryMovementEditText(fields[reason]) });
    }
  }
  return result;
}

export function inventoryManagementNoteFields(
  record: BitableRecordItem,
  schemas: readonly InventoryWorkflowFieldSchema[],
): InventoryRecordEditField[] {
  const schema = schemas.find(field => field.fieldName === INVENTORY_MOVEMENT_NOTE_FIELD);
  if (schema && (!schema.writable || schema.type !== 1)) return [];
  return [{
    key: INVENTORY_MOVEMENT_NOTE_FIELD,
    label: INVENTORY_MOVEMENT_NOTE_FIELD,
    input: 'note',
    value: readInventoryMovementEditText(record.fields?.[INVENTORY_MOVEMENT_NOTE_FIELD]),
  }];
}

export function inventoryMovementEditTarget(type: InventoryMovementType, record: BitableRecordItem) {
  const fields = record.fields || {};
  const source = extractDisplayText(fields[type === 'borrow' ? '借出楼栋' : '楼栋']).trim();
  return {
    building: normalizeBuilding(source) || '未配置',
    destinationBuilding: type === 'borrow' ? readBorrowRecordTerms(fields).destinationBuilding : '',
    specialty: readInventoryLedgerSpecialty(record),
  };
}

function hasProgramIdentity(type: InventoryMovementType, fields: Record<string, unknown>): boolean {
  if (type === 'outbound') {
    return isProgramInventoryOutboundRecord(fields) ||
      Boolean(extractDisplayText(fields[NATIVE_OUTBOUND_STOCK_FIELDS.ledgerRecordId]));
  }
  if (type === 'borrow') {
    return hasBorrowReturnEvidence(fields[BORROW_RETURN_FIELDS.evidence]) || [
      BORROW_FIELDS.mutation, BORROW_FIELDS.fingerprint, BORROW_FIELDS.sourceId,
      BORROW_FIELDS.destinationId, BORROW_RETURN_FIELDS.stageLabel,
    ].some((key) => Boolean(extractDisplayText(fields[key])));
  }
  return ['入库来源', '入库请求指纹', '入库创建标识']
    .some((key) => Boolean(extractDisplayText(fields[key])));
}
