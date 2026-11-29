import type { PurchaseApplicationValidationIssue } from './purchase-application.interface';

const SHANGHAI_OFFSET_MS = 8 * 60 * 60 * 1000;

export function purchaseApplicationToday(now = Date.now()): string {
  return new Date(now + SHANGHAI_OFFSET_MS).toISOString().slice(0, 10);
}

export function purchaseApplicationDeliveryDateIssue(
  value: string,
  today = purchaseApplicationToday(),
): PurchaseApplicationValidationIssue | null {
  const date = value.trim();
  const timestamp = /^\d{4}-\d{2}-\d{2}$/.test(date)
    ? Date.parse(`${date}T00:00:00Z`)
    : Number.NaN;
  const path = 'shared.expectedDeliveryDate';
  if (!Number.isFinite(timestamp) || new Date(timestamp).toISOString().slice(0, 10) !== date) {
    return { code: 'INVALID_DELIVERY_DATE', path, message: '请选择有效的期望交付日期' };
  }
  if (date < today) {
    return { code: 'PAST_DELIVERY_DATE', path, message: '期望交付日期不能早于今天，请重新选择' };
  }
  return null;
}
