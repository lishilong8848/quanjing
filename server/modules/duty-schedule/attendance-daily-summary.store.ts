import { updateAnomalies, type Resolution, type FinalTask } from './attendance-live-evidence';
import { Injectable, Logger } from '@nestjs/common';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { AttendanceAnomaly } from './attendance-automation.rules';
import type { AttendanceAutomationTask } from './attendance-automation.scheduler';
import { resolveDutyDailyReportStateFilePath } from './duty-daily-report-state-path';

type AttendanceLiveCheckTask = Exclude<
  AttendanceAutomationTask,
  'archive-yesterday'
>;

export interface AttendanceDailyCheckSummary {
  generatedAt: string;
  executionId?: string;
  expectedKeys: string[];
  normalKeys: string[];
  excludedKeys: string[];
  anomalies: AttendanceAnomaly[];
}

export interface AttendanceDailySummary {
  version: 1;
  businessDate: string;
  generatedAt: string;
  source: 'dingtalk-archive';
  expected: number;
  normal: number;
  excluded: number;
  anomalies: AttendanceAnomaly[];
  checks?: Partial<
    Record<AttendanceLiveCheckTask, AttendanceDailyCheckSummary>
  >;
}

interface AttendanceDailySummaryLedger {
  version: 1;
  summaries: Record<string, AttendanceDailySummary>;
}

@Injectable()
export class AttendanceDailySummaryStore {
  private readonly logger = new Logger(AttendanceDailySummaryStore.name);
  revision = 0;
  private operation: Promise<unknown> = Promise.resolve();

  async read(businessDate: string): Promise<AttendanceDailySummary | null> {
    assertDateKey(businessDate);
    const ledger = await this.readLedger();
    return ledger.summaries[businessDate]
      ? structuredClone(ledger.summaries[businessDate])
      : null;
  }

  async write(
    summary: AttendanceDailySummary,
    recheck?: { targetKeys: readonly string[]; normalKeys: readonly string[] },
  ): Promise<void> {
    assertSummary(summary);
    await this.enqueue(async () => {
      const ledger = await this.readLedger();
      const checks = ledger.summaries[summary.businessDate]?.checks;
      if (recheck && checks) {
        const normal = new Set(recheck.normalKeys);
        const anomalies = new Map(summary.anomalies.map(item => [item.key, item]));
        const verifiedKeys = new Set(recheck.targetKeys.filter(key => normal.has(key) || anomalies.has(key)));
        for (const check of Object.values(checks)) {
          if (!check) continue;
          const updatedKeys = check.expectedKeys.filter(key => verifiedKeys.has(key) && !check.excludedKeys.includes(key));
          if (!updatedKeys.length) continue;
          const updated = new Set(updatedKeys);
          check.normalKeys = check.normalKeys.filter(key => !updated.has(key));
          check.anomalies = check.anomalies.filter(item => !updated.has(item.key));
          for (const key of updatedKeys) {
            const anomaly = anomalies.get(key);
            if (anomaly) check.anomalies.push(anomaly);
            else check.normalKeys.push(key);
          }
          check.generatedAt = summary.generatedAt;
        }
        ledger.summaries[summary.businessDate] = aggregateChecks(summary.businessDate, checks);
      } else {
        const archived = structuredClone(summary);
        // Keep the published archive totals and preserve the individual check results.
        if (checks) archived.checks = { ...checks, ...archived.checks };
        ledger.summaries[summary.businessDate] = archived;
      }
      await this.writeLedger(ledger);
      this.revision++;
    });
  }

  async mergeLiveCheck(input: {
    task: AttendanceLiveCheckTask;
    businessDate: string;
    generatedAt: string;
    executionId?: string;
    normal: Array<{ key: string }>;
    excluded: Array<{ key: string }>;
    anomalies: AttendanceAnomaly[];
    isExcluded?: (event: AttendanceAnomaly) => boolean;
  }): Promise<AttendanceDailySummary> {
    assertDateKey(input.businessDate);
    return this.enqueue(async () => {
      const ledger = await this.readLedger();
      const previous = ledger.summaries[input.businessDate];
      // Each scheduled read reevaluates every due overtime punch; discard older overtime projections, including cancelled/zero-hour approvals.
      const previousChecks = structuredClone(previous?.checks || {});
      Object.values(previousChecks).forEach((check) => {
        if (!check) return;
        const newlyExcluded = check.anomalies.filter((event) =>
          input.isExcluded?.(event),
        );
        check.excludedKeys = [
          ...new Set([
            ...check.excludedKeys,
            ...newlyExcluded.map((event) => event.key),
          ]),
        ];
        check.expectedKeys = check.expectedKeys.filter(
          (key) => !key.includes(':overtime_'),
        );
        check.normalKeys = check.normalKeys.filter(
          (key) => !key.includes(':overtime_'),
        );
        check.excludedKeys = check.excludedKeys.filter(
          (key) => !key.includes(':overtime_'),
        );
        check.anomalies = check.anomalies.filter(
          (item) => item.status !== 'overtime',
        );
      });
      const checks = {
        ...previousChecks,
        [input.task]: {
          generatedAt: input.generatedAt,
          ...(input.executionId ? { executionId: input.executionId } : {}),
          expectedKeys: [
            ...input.normal.map((item) => item.key),
            ...input.anomalies.map((item) => item.key),
          ],
          normalKeys: input.normal.map((item) => item.key),
          excludedKeys: input.excluded.map((item) => item.key),
          anomalies: structuredClone(input.anomalies),
        },
      } satisfies Partial<
        Record<AttendanceLiveCheckTask, AttendanceDailyCheckSummary>
      >;
      const summary = aggregateChecks(input.businessDate, checks);
      ledger.summaries[input.businessDate] = summary;
      await this.writeLedger(ledger);
      this.revision++;
      return structuredClone(summary);
    });
  }

  async correctCheck(date:string,task:FinalTask,changes:Resolution[],executionId?:string){
    return this.enqueue(async()=>{
      const ledger=await this.readLedger();
      const summary=ledger.summaries[date];
      const check=summary?.checks?.[task];
      if(!check || !summary.checks || (executionId && check.executionId!==executionId))
        throw new Error('考勤终检版本已变化，停止覆盖');
      for(const {item,result} of changes){
        if(check.excludedKeys.includes(item.key)||!check.expectedKeys.includes(item.key))throw new Error('打卡点已失效');
        const current=check.anomalies.find(e=>e.key===item.key);
        if(!current && result==='Normal' && check.normalKeys.includes(item.key))continue;
        if(!current||current.expectedAt!==item.expectedAt||current.name!==item.name||
            (current.reason!==item.reason&&current.reason!==(result==='EarlyLeave'?'早退':result==='Late'?'迟到':'')))
          throw new Error('考勤结果已变化，停止覆盖');
        if(result==='Normal'&&!check.normalKeys.includes(item.key))check.normalKeys.push(item.key);
      }
      check.anomalies=updateAnomalies(check.anomalies,changes);
      check.generatedAt=new Date().toISOString();
      // Preserve archive totals and other shift results when nightly reconciliation has already run.
      const before=summary.anomalies.length;
      summary.anomalies=updateAnomalies(summary.anomalies,changes);
      summary.normal+=before-summary.anomalies.length;
      summary.generatedAt=check.generatedAt;
      await this.writeLedger(ledger);
      this.revision++;
    });
  }

  private async writeLedger(
    ledger: AttendanceDailySummaryLedger,
  ): Promise<void> {
    ledger.summaries = Object.fromEntries(
      Object.entries(ledger.summaries)
        .sort(([left], [right]) => left.localeCompare(right))
        .slice(-31),
    );
    const filePath = this.filePath();
    await mkdir(dirname(filePath), { recursive: true });
    const temporaryPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
    await writeFile(
      temporaryPath,
      `${JSON.stringify(ledger, null, 2)}\n`,
      'utf8',
    );
    await rename(temporaryPath, filePath);
  }

  private async readLedger(): Promise<AttendanceDailySummaryLedger> {
    try {
      const parsed = JSON.parse(
        await readFile(this.filePath(), 'utf8'),
      ) as Partial<AttendanceDailySummaryLedger>;
      return {
        version: 1,
        summaries:
          parsed.summaries && typeof parsed.summaries === 'object'
            ? parsed.summaries
            : {},
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
        return { version: 1, summaries: {} };
      }
      this.logger.error(
        `读取昨日考勤汇总失败：${error instanceof Error ? error.message : String(error)}`,
      );
      throw error;
    }
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const execution = this.operation.then(operation, operation);
    this.operation = execution.catch(() => undefined);
    return execution;
  }

  private filePath(): string {
    return resolveDutyDailyReportStateFilePath({
      fileName: 'attendance-daily-summary.json',
      explicitPath: process.env.ATTENDANCE_DAILY_SUMMARY_PATH,
      configuredDirectory:
        process.env.ATTENDANCE_AUTOMATION_STATE_DIR ||
        process.env.DUTY_DAILY_REPORT_STATE_DIR,
    });
  }
}

function aggregateChecks(
  businessDate: string,
  checks: Partial<Record<AttendanceLiveCheckTask, AttendanceDailyCheckSummary>>,
): AttendanceDailySummary {
  const expectedKeys = new Set<string>();
  const normalKeys = new Set<string>();
  const excludedKeys = new Set<string>();
  const anomalies = new Map<string, AttendanceAnomaly>();
  let generatedAt = '';

  Object.values(checks).forEach((check) => {
    if (!check) return;
    if (check.generatedAt > generatedAt) generatedAt = check.generatedAt;
    check.expectedKeys.forEach((key) => expectedKeys.add(key));
    check.normalKeys.forEach((key) => normalKeys.add(key));
    check.excludedKeys.forEach((key) => excludedKeys.add(key));
    check.anomalies.forEach((anomaly) => anomalies.set(anomaly.key, anomaly));
  });
  anomalies.forEach((_anomaly, key) => normalKeys.delete(key));
  excludedKeys.forEach((key) => {
    expectedKeys.delete(key);
    normalKeys.delete(key);
    anomalies.delete(key);
  });

  return {
    version: 1,
    businessDate,
    generatedAt,
    source: 'dingtalk-archive',
    expected: expectedKeys.size,
    normal: normalKeys.size,
    excluded: excludedKeys.size,
    anomalies: [...anomalies.values()],
    checks,
  };
}

function assertSummary(summary: AttendanceDailySummary): void {
  assertDateKey(summary.businessDate);
  if (
    summary.version !== 1 ||
    summary.source !== 'dingtalk-archive' ||
    !Number.isFinite(summary.expected) ||
    !Number.isFinite(summary.normal) ||
    !Number.isFinite(summary.excluded) ||
    !Array.isArray(summary.anomalies)
  ) {
    throw new Error('昨日考勤汇总格式无效');
  }
}

function assertDateKey(value: string): void {
  if (!/^\d{4}-\d{2}-\d{2}$/u.test(value)) {
    throw new Error('昨日考勤汇总日期无效');
  }
}
