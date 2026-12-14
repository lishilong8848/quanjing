import type { CrossIssueKind, CrossIssueSaveInput } from '@shared/risk-inspection.interface';

type Values = CrossIssueSaveInput['values'];

export function registrationValuesForKind(previous: Values, saved?: Values): Values {
  // Only shared entry fields can follow a category switch. Never transfer another form's sign-off.
  if (saved) return saved;
  return Object.fromEntries(['building', 'month', 'year', 'owner', 'tag', 'description']
    .filter(key => previous[key] !== undefined).map(key => [key, previous[key]]));
}

export function crossIssueValidationError(values: Values, changes: Values) {
  if ('year' in changes && !/^(?!0000)\d{4}年?$/u.test(String(values.year ?? '').trim())) {
    return '请填写四位年度，例如 2026';
  }
  if (values.year && ('year' in changes || 'month' in changes)) {
    const monthYear = /^(\d{4})[-/年]/u.exec(String(values.month))?.[1];
    if (monthYear && monthYear !== String(values.year).trim().slice(0, 4)) return '年度与月份不一致，请重新核对';
  }
  if ('owner' in changes && Array.isArray(values.owner) && values.owner.length > 20) return '问题提出人最多选择 20 人';
  if (values.reviewed === true && values.complete !== true) return '请先确认整改完成，再登记复核';
  return '';
}

export interface CrossIssueRegistrationDraft {
  kind: CrossIssueKind;
  input: CrossIssueSaveInput;
}

export function readCrossIssueRegistrationDraft(storage: Pick<Storage, 'getItem'>, key: string): CrossIssueRegistrationDraft | undefined {
  const raw = storage.getItem(key);
  if (!raw) return undefined;
  let value: CrossIssueRegistrationDraft | null;
  try { value = JSON.parse(raw); } catch { return undefined; }
  if (!value || !['drill', 'other', 'change'].includes(value.kind) ||
    !value.input || typeof value.input.clientMutationId !== 'string' || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/iu.test(value.input.clientMutationId) ||
    Object.keys(value.input).some(key => key !== 'clientMutationId' && key !== 'values') ||
    !value.input.values || typeof value.input.values !== 'object' || Array.isArray(value.input.values)) {
    return undefined;
  }
  return value;
}

export function saveCrossIssueRegistrationDraft(storage: Pick<Storage, 'setItem'>, key: string, draft: CrossIssueRegistrationDraft): void {
  storage.setItem(key, JSON.stringify(draft));
}

export function clearCrossIssueRegistrationDraft(storage: Pick<Storage, 'getItem' | 'removeItem'>, key: string, mutationId: string) {
  if (readCrossIssueRegistrationDraft(storage, key)?.input.clientMutationId === mutationId) storage.removeItem(key);
}
