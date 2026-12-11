import type { CrossInspectionIssue } from './risk-inspection.interface';

export function summarizeCrossClosure(issues: readonly Pick<CrossInspectionIssue, 'status'>[]) {
  let completedCount = 0;
  let unknownCount = 0;
  for (const { status } of issues) {
    if (status === 'closed') completedCount++;
    if (status === 'unknown') unknownCount++;
  }
  const issueCount = issues.length;
  // Unverified issues remain in the denominator, but cannot count as closed.
  const rate = issueCount > unknownCount ? Math.round(completedCount * 1_000 / issueCount) / 10 : null;
  return { issueCount, completedCount, unknownCount, rate };
}
