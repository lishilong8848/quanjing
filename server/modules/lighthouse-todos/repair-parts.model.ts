import { BadRequestException, ConflictException } from '@nestjs/common';
import { REPAIR_PARTS_FILE_LIMITS as limits } from '../../../shared/repair-parts.interface';
import type { RepairPartsFile, RepairPartsCommand, RepairPartsDocument } from '../../../shared/repair-parts.interface';
import { invalid, recordId, warehouse } from './repair-parts.access';
import { type PartsRecord, type PartsLine, type Allocation, stale } from './repair-parts.store';

export type PartsAct = Extract<RepairPartsCommand, { action: 'act' }>;
export interface Document {
  kind: RepairPartsDocument;
  recordId: string;
  quantity: number;
  status: string;
  label: string;
  sku?: string;
}

export function text(value: unknown, max = 200, optional = false) {
  if (typeof value !== 'string' || value.length > max || (!optional && !value.trim())) invalid();
  return value.trim();
}

export function files(value?: RepairPartsFile[]) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > limits.perGroup) invalid();
  return value.map(file => {
    const originalname = text(file?.name, 255), mimetype = text(file?.mimeType, 100);
    if (/[\\/\0]/.test(originalname) || typeof file.base64 !== 'string' || !file.base64 || file.base64.length > 28_000_000) invalid();
    const buffer = Buffer.from(file.base64, 'base64');
    if (buffer.length > limits.perFileBytes || buffer.toString('base64') !== file.base64) throw new BadRequestException('附件内容无效');
    return { originalname, mimetype, buffer, size: buffer.length };
  });
}

export function sameMaterial(part: PartsRecord, row: {
  name: string; specification?: string; unit?: string; specialty?: string; sku?: string; building: string;
}, source = part.scope) {
  return row.building === warehouse(source) && row.specialty === part.specialty &&
    (!part.sku || row.sku === part.sku) && row.name === part.name &&
    (row.specification ?? '') === part.specification && row.unit === part.unit;
}

export function finish(line: PartsLine, status: string) {
  line.status = status;
  delete line.pending;
  delete line.fingerprint;
  delete line.message;
  delete line.taskId;
}

export function attach(line: PartsLine, doc: Omit<Document, 'label'>): Allocation {
  if (!recordId(doc.recordId) || line.documents[doc.kind] || doc.quantity < line.quantity) stale();
  finish(line, doc.status);
  line.recordId = line.documents[doc.kind] = doc.recordId;
  if (doc.sku) line.generatedSku = doc.sku;
  if (doc.kind === 'purchase') line.purchaseQuantity = doc.quantity;
  if (doc.kind === 'outbound' && doc.status === '已出库') line.used = line.quantity;
  return { kind: doc.kind, recordId: doc.recordId, quantity: doc.quantity, lineId: line.id };
}

export function assertMatchingPart(part: PartsRecord, row: Parameters<typeof sameMaterial>[1], source = part.scope) {
  if (!sameMaterial(part, row, source)) throw new ConflictException('单据楼栋、专业或物料与需求不一致');
}
