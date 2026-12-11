import { axiosForBackend } from '@lark-apaas/client-toolkit/utils/getAxiosForBackend';
import { isAxiosError } from 'axios';
import type { CrossInspectionIssue, CrossIssueEditor, CrossIssueKind, CrossIssueSaveInput } from '@shared/risk-inspection.interface';

import { getCurrentCsrfToken } from './csrf-token';

const issuesPath = (kind: CrossIssueKind) => `/api/risk-inspection/cross/issues/${kind}`;

export function validateRiskIssueRecordId(recordId: string): string {
  if (!/^[A-Za-z0-9_-]{1,140}$/u.test(recordId)) throw new Error('原问题记录编号无效');
  return encodeURIComponent(recordId);
}

export type ExistingRiskIssueEditor = Omit<CrossIssueEditor, 'kind' | 'revision'> & { recordId: string; revision: string; warning?: string };
export type RiskIssueSaveResult<Issue extends { id: string }> = { recordId: string; issue: Issue };
export type RiskIssueUpdateInput = Omit<CrossIssueSaveInput, 'revision' | 'targetKind'> & { revision: string };

export function requireRiskIssueEditor<T extends ExistingRiskIssueEditor>(result: T, expectedId: string): T {
  if (!result || result.recordId !== expectedId || typeof result.revision !== 'string' || !result.revision.trim() ||
    !Array.isArray(result.fields) || !result.values || typeof result.values !== 'object') throw new Error('未确认原问题记录及版本');
  return result;
}

export function requireRiskIssueSaveResult<Issue extends { id: string }>(result: RiskIssueSaveResult<Issue>, expectedId?: string): RiskIssueSaveResult<Issue> {
  if (!result || typeof result.recordId !== 'string' || !result.recordId || result.issue?.id !== result.recordId ||
      (expectedId !== undefined && result.recordId !== expectedId)) throw new Error('未确认原问题记录的保存结果');
  return result;
}

export async function getRiskCrossRegistrationEditor(kind: CrossIssueKind, signal: AbortSignal) {
  const response = await axiosForBackend<CrossIssueEditor>({
    url: `${issuesPath(kind)}/editor`, method: 'GET', signal,
  });
  return response.data;
}

export async function getRiskCrossIssueEditor(kind: CrossIssueKind, recordId: string, signal: AbortSignal, includePeople = false) {
  const response = await axiosForBackend<ExistingRiskIssueEditor & { kind: CrossIssueKind }>({
    url: `${issuesPath(kind)}/${validateRiskIssueRecordId(recordId)}/editor`, method: 'GET', signal,
    params: { people: includePeople ? '1' : '0' },
  });
  if (response.data?.kind !== kind) throw new Error('原问题类型与当前记录不符');
  return requireRiskIssueEditor(response.data, recordId);
}

export async function writeRiskIssue<Issue extends { id: string }>(url: string, method: 'POST' | 'PATCH', input: CrossIssueSaveInput, expectedId?: string) {
  const csrfToken = getCurrentCsrfToken();
  const response = await axiosForBackend<RiskIssueSaveResult<Issue>>({
    url, method,
    data: input,
    timeout: 30_000,
    headers: csrfToken ? { 'X-Suda-Csrf-Token': csrfToken } : undefined,
  });
  return requireRiskIssueSaveResult(response.data, expectedId);
}

export function registerRiskCrossIssue(kind: CrossIssueKind, input: CrossIssueSaveInput) {
  return writeRiskIssue<CrossInspectionIssue>(issuesPath(kind), 'POST', input);
}

export function updateRiskCrossIssue(kind: CrossIssueKind, recordId: string, input: RiskIssueUpdateInput) {
  const { values, revision, clientMutationId } = input;
  return writeRiskIssue<CrossInspectionIssue>(`${issuesPath(kind)}/${validateRiskIssueRecordId(recordId)}`, 'PATCH', { values, revision, clientMutationId }, recordId);
}

export function riskCrossIssueError(error: unknown, fallback: string) {
  if (!isAxiosError<{ message?: unknown }>(error)) return { message: fallback, uncertain: true, status: undefined };
  const message = error.response?.data?.message;
  const status = error.response?.status;
  return { message: typeof message === 'string' && message ? message : fallback, uncertain: !status || status >= 500, status };
}
