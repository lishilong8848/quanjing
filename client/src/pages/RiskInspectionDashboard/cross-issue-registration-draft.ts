import type { CrossIssueKind, CrossIssueSaveInput } from '@shared/risk-inspection.interface';

export interface CrossIssueRegistrationDraft {
  kind: CrossIssueKind;
  input: CrossIssueSaveInput;
}

export function readCrossIssueRegistrationDraft(storage: Pick<Storage, 'getItem'>, key: string): CrossIssueRegistrationDraft | undefined {
  const raw = storage.getItem(key);
  if (!raw) return undefined;
  const value = JSON.parse(raw) as CrossIssueRegistrationDraft | null;
  if (!value || !['drill', 'other', 'change'].includes(value.kind) ||
    !value.input || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/iu.test(value.input.clientMutationId) ||
    !value.input.values || typeof value.input.values !== 'object' || Array.isArray(value.input.values)) {
    return undefined;
  }
  return value;
}

export function saveCrossIssueRegistrationDraft(storage: Pick<Storage, 'setItem'>, key: string, draft: CrossIssueRegistrationDraft): void {
  storage.setItem(key, JSON.stringify(draft));
}
