import { axiosForBackend } from '@lark-apaas/client-toolkit/utils/getAxiosForBackend';
import { isAxiosError } from 'axios';
import type { CrossIssueEditor, CrossIssueKind, CrossIssueSaveInput } from '@shared/risk-inspection.interface';

import { getCurrentCsrfToken } from './csrf-token';

const issuesPath = (kind: CrossIssueKind, recordId?: string) =>
  `/api/risk-inspection/cross/issues/${kind}${recordId ? `/${encodeURIComponent(recordId)}` : ''}`;

export async function getRiskCrossIssueEditor(kind: CrossIssueKind, recordId: string | undefined, signal: AbortSignal, targetKind?: CrossIssueKind) {
  const response = await axiosForBackend<CrossIssueEditor>({
    url: `${issuesPath(kind, recordId)}/editor`, method: 'GET', signal, params: { targetKind },
  });
  return response.data;
}

export async function saveRiskCrossIssue(kind: CrossIssueKind, recordId: string | undefined, input: CrossIssueSaveInput) {
  const csrfToken = getCurrentCsrfToken();
  await axiosForBackend({
    url: issuesPath(kind, recordId),
    method: recordId ? 'PATCH' : 'POST',
    data: input,
    timeout: 30_000,
    headers: csrfToken ? { 'X-Suda-Csrf-Token': csrfToken } : undefined,
  });
}

export function riskCrossIssueError(error: unknown, fallback: string) {
  if (!isAxiosError<{ message?: unknown }>(error)) return { message: fallback, uncertain: true };
  const message = error.response?.data?.message;
  const status = error.response?.status;
  return { message: typeof message === 'string' && message ? message : fallback, uncertain: !status || status >= 500 };
}
