export const BORROW_RETURN_FIELDS = {
  evidence: '借调归还办理凭证',
  returnedAt: '实际归还时间',
  confirmedAt: '借出方确认时间',
  stageLabel: '归还办理状态',
} as const;

export type InventoryBorrowReturnStage = 'awaiting-return' | 'awaiting-receipt' | 'completed' | 'not-required' | 'unverified';
export type InventoryBorrowReturnAction = 'report-return' | 'extend' | 'confirm-receipt';
export const BORROW_RETURN_STAGE_LABELS: Record<InventoryBorrowReturnStage, string> = {
  'awaiting-return': '待借入方归还',
  'awaiting-receipt': '待借出方确认',
  completed: '双方已确认归还',
  'not-required': '无需归还',
  unverified: '归还待核对',
};

export interface InventoryBorrowReturnRequest {
  action: InventoryBorrowReturnAction;
  revision: string;
  clientMutationId: string;
  returnedAt?: string;
  expectedReturnAt?: string;
}

export interface InventoryBorrowReturnDetail {
  recordId: string;
  legacyReadOnly?: boolean;
  stage: InventoryBorrowReturnStage;
  revision: string;
  actions: InventoryBorrowReturnAction[];
  sourceBuilding: string;
  destinationBuilding: string;
  itemName: string;
  sku: string;
  quantity: number;
  unit: string;
  expectedReturnAt: string | null;
  returnedAt: string | null;
  confirmedAt: string | null;
  reportedBy?: string;
  confirmedBy?: string;
}

export interface BorrowReturnEvidenceHeader {
  v: 1;
  stage: 'awaiting-return' | 'awaiting-receipt' | 'completed';
  revision: string;
  [key: string]: unknown;
}

// Feishu may return a text field in segments. Joining with a display separator corrupts JSON.
function evidenceText(raw: unknown): string | undefined {
  if (raw == null) return '';
  if (typeof raw === 'string') return raw;
  if (Array.isArray(raw)) {
    const parts = raw.map(evidenceText);
    return parts.every(part => part !== undefined) ? parts.join('') : undefined;
  }
  if (typeof raw === 'object' && 'text' in raw && typeof raw.text === 'string') return raw.text;
  if (typeof raw === 'object' && 'value' in raw && Array.isArray(raw.value)) return evidenceText(raw.value);
  return undefined;
}

export function hasBorrowReturnEvidence(raw: unknown): boolean {
  return evidenceText(raw)?.trim() !== '';
}

export function parseBorrowReturnEvidence(raw: unknown): BorrowReturnEvidenceHeader | undefined {
  const text = evidenceText(raw)?.trim();
  if (!text) return undefined;
  try {
    const value = JSON.parse(text);
    if (value?.v === 1 && ['awaiting-return', 'awaiting-receipt', 'completed'].includes(value.stage) &&
        typeof value.revision === 'string' && value.revision.trim()) return value;
  } catch { /* Unrecognised evidence must be reconciled before any action. */ }
  return undefined;
}
