import type { ThresholdBatchInput, ThresholdBatchResult } from '@shared/threshold-adjustment.interface';
import type { ThresholdRecord } from '@shared/threshold-management.interface';
import type { MatrixRow } from './matrix-model';

export function matchesQuery(record: ThresholdRecord, row: MatrixRow, query: string) {
  return !query || [
    record.device, record.parameter, record.section, row.section, record.location,
    record.model, record.brand, record.building, record.value, record.range, record.note,
  ].join(' ').toLowerCase().includes(query);
}

// A matching matrix row also contains adjacent values that did not match the search.
export function filteredBatchRecords(rows: MatrixRow[], query: string, mobileColumn?: string) {
  return rows.flatMap(row => {
    const cells = mobileColumn ? [row.cells[mobileColumn]] : Object.values(row.cells);
    return cells.filter(record => record && matchesQuery(record, row, query));
  });
}

export function validateBatchReceipt(result: ThresholdBatchResult, input: ThresholdBatchInput) {
  if (!result?.batchId || !Array.isArray(result.items) || result.items.length !== input.items.length ||
    new Set(result.items.map(item => item?.id)).size !== input.items.length)
    throw new Error('批量申请回执不完整，请按原批次核对并重试');
  const returned = new Map(result.items.map(item => [item?.before?.id, item]));
  if (input.items.some(item => {
    const record = returned.get(item.thresholdId);
    return !record?.id || record.batch?.id !== result.batchId || record.before.version !== item.expectedVersion ||
      record.value !== item.value || (item.engineerOpenId && record.engineer?.openId !== item.engineerOpenId);
  })) throw new Error('批量申请明细与提交内容不一致，请按原批次核对并重试');
}
