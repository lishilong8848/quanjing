import {
  INVENTORY_MOVEMENT_NOTE_FIELD,
  type InventoryMovementType,
  type InventoryRecordEditField,
} from '../../../shared/inventory-management.interface';
import { BORROW_FIELDS, NATIVE_OUTBOUND_STOCK_FIELDS } from '../../../shared/inventory-borrow-schema';
import { INVENTORY_INBOUND_RESPONSIBLE_FIELDS, INVENTORY_RESPONSIBLE_OVERRIDE_FIELD } from '../../../shared/inventory-movement-metadata';
import { BORROW_RETURN_FIELDS, hasBorrowReturnEvidence } from '../../../shared/inventory-borrow-return';
import { extractDisplayText, extractNumberValue, type BitableRecordItem } from '../../common/feishu/bitable-direct-read';
import { readInventoryLedgerSpecialty } from './inventory-inbound-catalog.rules';
import {
  isProgramInventoryOutboundRecord,
  inventoryInboundResponsibleDisplay,
  normalizeBuilding,
  parseDeterministicDateTime,
  readBorrowRecordTerms,
  readInventoryMovementEditText,
} from './inventory-management.mapper';
import type { InventoryWorkflowFieldSchema } from './inventory-workflow.gateway';
import { extractOpenIds } from './inventory-workflow.rules';
import { inventoryMovementEditKeys } from './inventory-movement-correction';

export { INVENTORY_MOVEMENT_NOTE_FIELD, readInventoryMovementEditText };

const reasonFields: Partial<Record<InventoryMovementType, string>> = {
  outbound: '出库原因/出库后使用地点',
  borrow: '借调原因',
};

export function inventoryMovementEditFields(
  type: InventoryMovementType,
  record: BitableRecordItem,
  schemas: readonly InventoryWorkflowFieldSchema[],
  editFacts = !hasProgramMovementIdentity(type, record.fields || {}),
  editQuantity = false,
  editResponsible = false,
): InventoryRecordEditField[] {
  const fields = record.fields || {};
  const schemaByName = new Map(schemas.map((schema) => [schema.fieldName, schema]));
  const result = inventoryManagementNoteFields(record, schemas);
  if (editResponsible) {
    const personFields = type === 'inbound' ? INVENTORY_INBOUND_RESPONSIBLE_FIELDS : ['经办人'];
    const isWritablePerson = (name: string) => {
      const field = schemaByName.get(name);
      return field?.type === 11 && field.writable;
    };
    const override = INVENTORY_RESPONSIBLE_OVERRIDE_FIELD;
    const useOverride = isWritablePerson(override) && extractOpenIds(fields[override]).length > 0;
    const hasLookup = personFields.some(name => schemaByName.get(name)?.type === 19);
    // A lookup field can display the default assignee but cannot store a per-record change.
    const key = useOverride ? override : personFields.find(isWritablePerson) ||
      ((isWritablePerson(override) || (hasLookup && !schemaByName.has(override))) ? override : undefined);
    if (key) {
      const people = extractOpenIds(fields[key]);
      const value = people.length === 1 ? people[0] : null;
      const name = extractDisplayText(fields[key]).trim() ||
        (type === 'inbound' ? inventoryInboundResponsibleDisplay(fields) : extractDisplayText(fields.经办人).trim());
      result.push({
        key, label: '责任人', input: 'person', value, required: true,
        ...(name && name !== value ? { displayName: name } : {}),
      });
    }
  }
  if (!editFacts) return result;
  const { date, quantity } = inventoryMovementEditKeys[type];
  const reason = reasonFields[type];
  const quantitySchema = schemaByName.get(quantity);
  if (editQuantity && quantitySchema?.writable && quantitySchema.type === 2) {
    result.push({ key: quantity, label: quantity, input: 'number', value: extractNumberValue(fields[quantity]), required: true });
  }
  const dateSchema = schemaByName.get(date);
  if (dateSchema?.writable && dateSchema.type === 5) {
    result.push({ key: date, label: date, input: 'datetime', value: parseDeterministicDateTime(fields[date]), required: true });
  }
  if (reason && !hasProgramMovementIdentity(type, fields)) {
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

export function hasProgramMovementIdentity(type: InventoryMovementType, fields: Record<string, unknown>): boolean {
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
