import { createHash } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import { readApprovalLedger, writeApprovalLedger } from '../../common/approval-ledger-io';
import { resolveDutyDailyReportStateFilePath } from '../duty-schedule/duty-daily-report-state-path';

type RowAssignments = { date: string; requests: Record<string, string[]> };
export type ManualLeaveAssignmentLedger = Record<string, RowAssignments>;
const MAXIMUM_BYTES = 4 * 1024 * 1024;
const RECORD_ID = /^rec[A-Za-z0-9_-]{1,100}$/u;

export function manualLeaveAssignmentLedgerPath(appToken: string, tableId: string): string {
  const scope = createHash('sha256').update(JSON.stringify([appToken, tableId])).digest('hex');
  return resolveDutyDailyReportStateFilePath({
    fileName: `manual-leave-assignments-${scope}.json`,
    configuredDirectory: process.env.DUTY_DAILY_REPORT_STATE_DIR,
  });
}

export async function readManualLeaveAssignmentLedger(path: string): Promise<ManualLeaveAssignmentLedger> {
  const bytes = await readApprovalLedger(path, MAXIMUM_BYTES);
  if (bytes === undefined) return {};
  const { version, rows } = JSON.parse(bytes);
  if (version !== 1 || !rows || typeof rows !== 'object' || Array.isArray(rows) ||
      Object.entries(rows).some(([id, value]) => {
        const row = value as RowAssignments | null;
        return !RECORD_ID.test(id) || !row || !/^\d{4}-\d{2}-\d{2}$/u.test(row.date) ||
          !row.requests || typeof row.requests !== 'object' || Array.isArray(row.requests) ||
          Object.entries(row.requests).some(([requestId, names]) =>
            !RECORD_ID.test(requestId) || !Array.isArray(names) || names.some(name => typeof name !== 'string' || !name.trim()));
      })) throw new Error('手动请假替班台账无效');
  return rows;
}

export async function saveManualLeaveAssignmentLedger(path: string, rows: ManualLeaveAssignmentLedger): Promise<void> {
  const bytes = Buffer.from(JSON.stringify({ version: 1, rows }));
  if (bytes.length > MAXIMUM_BYTES) throw new Error('手动请假替班台账超过容量');
  await mkdir(dirname(path), { recursive: true });
  await writeApprovalLedger(path, bytes);
}
