import { createHash } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import { lockApprovalLedger, readApprovalLedger, writeApprovalLedger } from '../../common/approval-ledger-io';
import { resolveDutyDailyReportStateFilePath } from './duty-daily-report-state-path';
import type { DutyRosterRuleState } from './duty-program-modified-refresh';

export interface DutyRosterRefreshEntry {
  settled?: DutyRosterRuleState;
  pending?: {
    beforeActualStaff: string[];
    next: DutyRosterRuleState;
  };
}

export type DutyRosterRefreshLedger = Record<string, DutyRosterRefreshEntry>;
const MAX_BYTES = 4 * 1024 * 1024;

export function dutyRosterRefreshLedgerPath(appToken: string, tableId: string): string {
  const scope = createHash('sha256').update(JSON.stringify([appToken, tableId])).digest('hex');
  return resolveDutyDailyReportStateFilePath({
    fileName: `duty-roster-refresh-${scope}.json`,
    configuredDirectory: process.env.DUTY_DAILY_REPORT_STATE_DIR,
  });
}

function validNames(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(name => typeof name === 'string' && name.trim().length > 0);
}

function validState(value: unknown): value is DutyRosterRuleState {
  const row = value as DutyRosterRuleState | undefined;
  return Boolean(row && /^\d{4}-\d{2}-\d{2}$/u.test(row.scheduleDate) && [
    row.plannedStaff, row.defaultStaff, row.actualStaff, row.addedStaff,
    row.removedStaff, row.managedAddedStaff, row.restoreStaff,
  ].every(validNames));
}

export async function readDutyRosterRefreshLedger(file: string): Promise<DutyRosterRefreshLedger> {
  const raw = await readApprovalLedger(file, MAX_BYTES);
  if (raw === undefined) return {};
  const { version, rows } = JSON.parse(raw);
  if (version !== 1 || !rows || typeof rows !== 'object' || Array.isArray(rows) ||
      Object.entries(rows).some(([id, value]) => {
        const entry = value as DutyRosterRefreshEntry | undefined;
        return !id || !entry || (!entry.settled && !entry.pending) ||
          (entry.settled !== undefined && !validState(entry.settled)) ||
          (entry.pending !== undefined && (!entry.pending ||
            !validNames(entry.pending.beforeActualStaff) || !validState(entry.pending.next)));
      })) {
    throw new Error('排班规则刷新记录无效');
  }
  return rows as DutyRosterRefreshLedger;
}

export async function saveDutyRosterRefreshLedger(file: string, rows: DutyRosterRefreshLedger): Promise<void> {
  const bytes = Buffer.from(JSON.stringify({ version: 1, rows }));
  if (bytes.length > MAX_BYTES) throw new Error('排班规则刷新记录超过容量');
  await mkdir(dirname(file), { recursive: true });
  await writeApprovalLedger(file, bytes);
}

export async function lockDutyRosterRefreshLedger(file: string): Promise<() => Promise<void>> {
  await mkdir(dirname(file), { recursive: true });
  const lock = file + '.lock';
  const release = await lockApprovalLedger(lock, candidate => {
    if (candidate !== lock && candidate !== lock + '.recovery') throw new Error('排班刷新记录锁路径无效');
  });
  if (!release) throw new Error('排班规则刷新正在执行');
  return release;
}

/** A crash after a Feishu write is recovered from the next actual roster read. */
export function resolveDutyRosterRuleState(
  entry: DutyRosterRefreshEntry | undefined,
  scheduleDate: string,
  actualStaff: string[] | undefined,
): DutyRosterRuleState | undefined {
  if (!entry) return undefined;
  const pending = entry.pending;
  if (pending?.next.scheduleDate === scheduleDate) {
    const current = actualStaff ?? [];
    const before = pending.beforeActualStaff;
    const after = pending.next.actualStaff;
    const same = (left: string[], right: string[]) =>
      left.length === right.length && left.every((name, index) => name === right[index]);
    if (same(current, after) || !same(current, before)) return pending.next;
  }
  return entry.settled?.scheduleDate === scheduleDate ? entry.settled : undefined;
}
