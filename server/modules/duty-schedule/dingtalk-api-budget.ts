import { mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { resolveDutyDailyReportStateFilePath } from './duty-daily-report-state-path';

export type DingTalkApiBudgetKind = 'attendance' | 'correction' | 'legacyOther' | 'supplementInteractive' | 'supplementBackground' | 'supplementDiscovery';
type Priority = 'evening' | 'evening-final';
type Refusal = 'monthly' | 'daily' | 'busy' | 'invalid';

export class DingTalkApiBudgetError extends Error {
  constructor(message: string, readonly code: Refusal, readonly retryAfterMs?: number) {
    super(message);
    this.name = 'DingTalkApiBudgetError';
  }
}

interface MonthlyBudget {
  month: string;
  totalCalls: number;
  supplementCalls: number;
  supplementBackgroundCalls: number;
  /** Absent in ledgers written before polling was split from event delivery. */
  supplementDiscoveryCalls?: number;
  /** Recognize legacy writers which preserve the monthly record but only raised today's counters. */
  dayMeteredCalls: number;
}

interface BudgetFile {
  version: 1;
  date: string;
  attendanceCalls: number;
  correctionCalls: number;
  updatedAt: string;
  monthly?: MonthlyBudget;
}

const MONTHLY_HARD_LIMIT = 10_000;
const MONTHLY_DEFAULT_LIMIT = 9_000;
const SUPPLEMENT_LIMIT = 1_600;
const BACKGROUND_LIMIT = 900;
const DISCOVERY_LIMIT = 360;
const EVENING_RESERVE = 8;
const LOCK_STALE_MS = 60_000;
const SHA_OFFSET = 8 * 3_600_000;
const DAY = 86_400_000;
const LOCK_BUSY = '钉钉接口调用预算台账正在更新，已停止本次请求';
const INVALID_LEDGER = '钉钉接口调用预算台账损坏，已停止请求以避免超额';

/** Persist an attempted request before every actual dispatch. Failed/uncertain dispatches are never refunded. */
export async function reserveDingTalkApiCalls(kind: DingTalkApiBudgetKind, calls = 1, priority?: Priority): Promise<void> {
  if (!isCount(calls) || calls === 0 || !['attendance', 'correction', 'legacyOther', 'supplementInteractive', 'supplementBackground', 'supplementDiscovery'].includes(kind)) {
    throw new DingTalkApiBudgetError('钉钉接口预算请求参数无效，已停止请求', 'invalid');
  }
  const path = resolveDingTalkApiBudgetPath();
  const lock = `${path}.lock`;
  try {
    mkdirSync(dirname(path), { recursive: true });
    acquireDingTalkBudgetLock(lock);
    try {
      const now = Date.now();
      const local = new Date(now + SHA_OFFSET);
      const date = local.toISOString().slice(0, 10);
      const month = date.slice(0, 7);
      const nextMonthMs = Date.UTC(local.getUTCFullYear(), local.getUTCMonth() + 1, 1) - SHA_OFFSET - now;
      const old = readBudget(path, date);
      const dayMetered = old.attendanceCalls + old.correctionCalls;
      const trackedMonth = old.monthly?.month === month ? old.monthly : undefined;
      // The v1 file only proves one day's usage. For pre-upgrade days use the optional external baseline.
      const priorMetered = old.date.slice(0, 7) === month ? dayMetered : 0;
      const monthly: MonthlyBudget = {
        month,
        totalCalls: trackedMonth ? trackedMonth.totalCalls + priorMetered - trackedMonth.dayMeteredCalls : priorMetered,
        supplementCalls: trackedMonth?.supplementCalls ?? 0,
        supplementBackgroundCalls: trackedMonth?.supplementBackgroundCalls ?? 0,
        supplementDiscoveryCalls: trackedMonth?.supplementDiscoveryCalls ?? 0,
        dayMeteredCalls: 0,
      };
      const next: BudgetFile = { ...old, date, updatedAt: new Date(now).toISOString(), monthly,
        attendanceCalls: old.date === date ? old.attendanceCalls : 0,
        correctionCalls: old.date === date ? old.correctionCalls : 0 };
      if (kind === 'attendance' || kind === 'correction') enforceLegacyDaily(next, kind, calls, priority, now);
      const wholeLimit = positiveLimit(process.env.DINGTALK_API_MONTHLY_LIMIT, MONTHLY_HARD_LIMIT, MONTHLY_DEFAULT_LIMIT);
      const used=monthly.totalCalls+monthlyBaseline();
      if (kind==='supplementDiscovery' && used>=Math.floor(wholeLimit*0.85)) {
        throw new DingTalkApiBudgetError('钉钉接口预算达到 85%，暂停低优先级补查，保留事件处理和人工审批', 'monthly', nextMonthMs);
      }
      for(const ratio of [0.7,0.85]){
        if(used<wholeLimit*ratio&&used+calls>=wholeLimit*ratio)console.warn('[DingTalkApiBudget] 月额度已达 '+Math.round(ratio*100)+'%');
      }
      if (used + calls > wholeLimit) {
        throw new DingTalkApiBudgetError(`钉钉接口已达到本月调用上限 ${wholeLimit}，已停止继续请求`, 'monthly', nextMonthMs);
      }
      if (kind === 'supplementInteractive' || kind === 'supplementBackground' || kind === 'supplementDiscovery') {
        const supplementLimit = positiveLimit(process.env.DINGTALK_API_SUPPLEMENT_MONTHLY_LIMIT, SUPPLEMENT_LIMIT);
        if (monthly.supplementCalls + calls > supplementLimit) {
          throw new DingTalkApiBudgetError(`钉钉补卡业务已达到本月调用上限 ${supplementLimit}，已停止继续请求`, 'monthly', nextMonthMs);
        }
        if (kind === 'supplementBackground' || kind === 'supplementDiscovery') {
          const backgroundLimit = positiveLimit(process.env.DINGTALK_API_SUPPLEMENT_BACKGROUND_MONTHLY_LIMIT, BACKGROUND_LIMIT);
          if (monthly.supplementBackgroundCalls + calls > backgroundLimit) {
            throw new DingTalkApiBudgetError(`钉钉补卡后台已达到本月调用上限 ${backgroundLimit}，已为人工操作保留额度`, 'monthly', nextMonthMs);
          }
          if (kind === 'supplementDiscovery') {
            const discoveryLimit = positiveLimit(process.env.DINGTALK_API_SUPPLEMENT_DISCOVERY_MONTHLY_LIMIT, DISCOVERY_LIMIT);
            const nextDiscovery = (monthly.supplementDiscoveryCalls ?? 0) + calls;
            if (nextDiscovery > discoveryLimit) {
              throw new DingTalkApiBudgetError(`钉钉补卡定时补查已达到本月调用上限 ${discoveryLimit}，已为实时事件保留额度`, 'monthly', nextMonthMs);
            }
            monthly.supplementDiscoveryCalls = nextDiscovery;
          }
          monthly.supplementBackgroundCalls += calls;
        }
        monthly.supplementCalls += calls;
      }
      monthly.totalCalls += calls;
      monthly.dayMeteredCalls = next.attendanceCalls + next.correctionCalls;
      writeDingTalkJsonAtomically(path, next);
    } finally {
      removeIfPresent(lock);
    }
  } catch (error) {
    if (error instanceof DingTalkApiBudgetError) throw error;
    throw new DingTalkApiBudgetError('钉钉接口调用预算台账不可用，已停止请求以避免超额', 'invalid');
  }
}

export function resolveDingTalkApiBudgetPath(): string {
  return resolveDutyDailyReportStateFilePath({
    fileName: 'dingtalk-attendance-api-budget.json',
    explicitPath: process.env.DINGTALK_ATTENDANCE_API_BUDGET_PATH,
    configuredDirectory: process.env.DINGTALK_ATTENDANCE_API_BUDGET_DIR ||
      process.env.ATTENDANCE_AUTOMATION_STATE_DIR || process.env.DUTY_DAILY_REPORT_STATE_DIR,
  });
}

function enforceLegacyDaily(budget: BudgetFile, kind: 'attendance' | 'correction', calls: number, priority: Priority | undefined, now: number) {
  const { date, attendanceCalls, correctionCalls } = budget;
  const totalLimit = date >= '2026-10-01' ? 150 : date >= '2026-09-01' ? 70 : 40;
  const nextDay = Date.parse(`${date}T00:00:00+08:00`) + DAY - now;
  const evening = Date.parse(`${date}T18:40:00+08:00`) - now;
  const sum = attendanceCalls + correctionCalls + calls;
  if (sum > totalLimit) {
    throw new DingTalkApiBudgetError(`钉钉考勤与补卡审批接口合计已达到当日调用上限 ${totalLimit}，已停止继续请求`, 'daily', nextDay);
  }
  if (!priority && evening > 0 && sum > totalLimit - EVENING_RESERVE) {
    throw new DingTalkApiBudgetError(`钉钉考勤接口已为18:40核验预留 ${EVENING_RESERVE} 次调用，已停止其他请求`, 'daily', evening);
  }
  const limit = positiveLimit(process.env[kind === 'attendance' ? 'DINGTALK_ATTENDANCE_API_DAILY_LIMIT' : 'DINGTALK_CORRECTION_API_DAILY_LIMIT'], totalLimit);
  const next = (kind === 'attendance' ? attendanceCalls : correctionCalls) + calls;
  if (next > limit) {
    throw new DingTalkApiBudgetError(`钉钉${kind === 'attendance' ? '考勤' : '补卡审批'}接口已达到当日调用上限 ${limit}，已停止继续请求`, 'daily', nextDay);
  }
  if (kind === 'attendance') budget.attendanceCalls = next;
  else budget.correctionCalls = next;
}

function readBudget(path: string, date: string): BudgetFile {
  let raw: string;
  try { raw = readFileSync(path, 'utf8'); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return { version: 1, date, attendanceCalls: 0, correctionCalls: 0, updatedAt: '' };
  }
  try {
    const stored = JSON.parse(raw) as BudgetFile;
    if (stored?.version !== 1 || !validDay(stored.date) || stored.date > date ||
      !isCount(stored.attendanceCalls) || !isCount(stored.correctionCalls) ||
      !Number.isSafeInteger(stored.attendanceCalls + stored.correctionCalls) ||
      typeof stored.updatedAt !== 'string') throw new Error();
    if (stored.monthly !== undefined) {
      const value = stored.monthly;
      if (!value || value.month !== stored.date.slice(0, 7) || !isCount(value.totalCalls) ||
        !isCount(value.supplementCalls) || !isCount(value.supplementBackgroundCalls) || !isCount(value.dayMeteredCalls) ||
        value.dayMeteredCalls > stored.attendanceCalls + stored.correctionCalls ||
        value.supplementCalls + value.dayMeteredCalls > value.totalCalls ||
        value.supplementBackgroundCalls > value.supplementCalls ||
        (value.supplementDiscoveryCalls !== undefined && (!isCount(value.supplementDiscoveryCalls) ||
          value.supplementDiscoveryCalls > value.supplementBackgroundCalls))) throw new Error();
    }
    return stored;
  } catch {
    throw new DingTalkApiBudgetError(INVALID_LEDGER, 'invalid');
  }
}

function validDay(date: unknown): date is string {
  if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/u.test(date)) return false;
  const timestamp = Date.parse(`${date}T00:00:00Z`);
  return Number.isFinite(timestamp) && new Date(timestamp).toISOString().slice(0, 10) === date;
}

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function positiveLimit(value: string | undefined, ceiling: number, fallback = ceiling): number {
  const parsed = Number.parseInt(value ?? '', 10);
  return Number.isInteger(parsed) && parsed > 0 ? Math.min(parsed, ceiling) : fallback;
}

function monthlyBaseline() {
  const raw = process.env.DINGTALK_API_MONTHLY_OTHER_USAGE?.trim();
  if (!raw) return 0;
  const value = Number(raw);
  if (!/^\d+$/u.test(raw) || !isCount(value)) {
    throw new DingTalkApiBudgetError('钉钉月度额外用量配置无效，已停止请求以避免超额', 'invalid');
  }
  return value;
}

/** Shared with the existing approval cache. A fresh lock always blocks rather than guessing headroom. */
export function acquireDingTalkBudgetLock(path: string): void {
  const acquire = () => writeFileSync(path, `${JSON.stringify({ pid: process.pid, createdAt: new Date().toISOString() })}\n`, { encoding: 'utf8', flag: 'wx' });
  try { acquire(); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    let stale = false;
    try { stale = Date.now() - statSync(path).mtimeMs > LOCK_STALE_MS; }
    catch (statError) { if ((statError as NodeJS.ErrnoException).code !== 'ENOENT') throw statError; }
    if (stale) {
      // Serialize stale-lock reclamation so two recovering processes cannot remove each other's new lock.
      const reclaim = `${path}.reclaim`;
      try { writeFileSync(reclaim, '', { flag: 'wx' }); }
      catch (reclaimError) {
        if ((reclaimError as NodeJS.ErrnoException).code !== 'EEXIST') throw reclaimError;
        throw new DingTalkApiBudgetError(LOCK_BUSY, 'busy');
      }
      try {
        try { if (Date.now() - statSync(path).mtimeMs > LOCK_STALE_MS) removeIfPresent(path); }
        catch (statError) { if ((statError as NodeJS.ErrnoException).code !== 'ENOENT') throw statError; }
        acquire();
        return;
      } catch (retryError) {
        if ((retryError as NodeJS.ErrnoException).code !== 'EEXIST') throw retryError;
        throw new DingTalkApiBudgetError(LOCK_BUSY, 'busy');
      } finally { removeIfPresent(reclaim); }
    }
    try { acquire(); }
    catch (retryError) {
      if ((retryError as NodeJS.ErrnoException).code !== 'EEXIST') throw retryError;
      throw new DingTalkApiBudgetError(LOCK_BUSY, 'busy');
    }
  }
}

export function writeDingTalkJsonAtomically(path: string, value: unknown): void {
  const temporary = `${path}.${process.pid}.${Date.now()}.tmp`;
  try {
    writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
    renameSync(temporary, path);
  } finally { removeIfPresent(temporary); }
}

function removeIfPresent(path: string): void {
  try { unlinkSync(path); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
}
