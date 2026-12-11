import { axiosForBackend } from '@lark-apaas/client-toolkit/utils/getAxiosForBackend';
import type { AliRiskIssue } from '@shared/risk-inspection.interface';
import { requireRiskIssueEditor, validateRiskIssueRecordId, writeRiskIssue, type ExistingRiskIssueEditor, type RiskIssueUpdateInput } from './risk-cross-issues';

function issuePath(recordId: string) {
  return `/api/risk-inspection/ali/issues/${validateRiskIssueRecordId(recordId)}`;
}

export async function getRiskAliIssueEditor(recordId: string, signal: AbortSignal) {
  const response = await axiosForBackend<ExistingRiskIssueEditor>({ url: `${issuePath(recordId)}/editor`, method: 'GET', signal });
  return requireRiskIssueEditor(response.data, recordId);
}

export function updateRiskAliIssue(recordId: string, input: RiskIssueUpdateInput) {
  const { values, revision, clientMutationId } = input;
  return writeRiskIssue<AliRiskIssue>(issuePath(recordId), 'PATCH', { values, revision, clientMutationId }, recordId);
}
