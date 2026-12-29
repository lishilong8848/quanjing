import { currentHotfixActivation } from '../../common/hotfix-runtime-activation';
import { canRepair, localTime, selectLiveSources, targetFor, time, uniqueDirectory, updatedSections, updateAnomalies, verifyPoint, type AttendanceDelivery, type Feed, type FinalTask, type Resolution, type WatchPoint } from './attendance-live-evidence';
import type { Watch } from '../attendance-correction/attendance-punch-journal';
import type { AttendanceMorningBriefInput } from './attendance-morning-brief.card';
import { Injectable, Logger, Optional } from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { readEnv } from '@server/common/config/external-services.config';
import { DutyScheduleService } from './duty-schedule.service';
import {
  buildPersonalAttendanceAnomalyCard,
  type AttendanceSummarySection,
} from './attendance-automation.card';
import {
  buildAttendanceExpectationPlan,
  buildDailyAttendanceExpectationPlan,
  buildFinalAttendanceExpectationPlan,
  matchDingTalkResultsToExpectations,
} from './attendance-automation.expectations';
import {
  classifyAttendanceExpectations,
  isOnDutyLate,
  type AttendanceClassification,
  type AttendanceExpectation,
  type DingTalkAttendanceResult,
} from './attendance-automation.rules';
import {
  buildAttendanceAutomationIdempotencyKey,
  buildLiveAttendanceWindow,
  buildYesterdayAttendanceWindow,
  type AttendanceAutomationRun,
  type AttendanceAutomationTask,
} from './attendance-automation.scheduler';
import {
  AttendanceAutomationFeishuGateway,
  type ArchivedAttendanceRecheckTarget,
  type ArchivedAttendanceSummary,
  type AttendancePersonalRecipient,
  type AttendancePersonalRecipientResolution,
} from './attendance-automation-feishu.gateway';
import {
  DingTalkAttendanceClient,
  type DingTalkCorrectionApproval,
  type DingTalkAttendanceRawDetail,
  type DingTalkAttendanceRawResult,
  type DingTalkDirectoryUser,
} from './dingtalk-attendance.client';
import { resolveDutyDailyReportStateFilePath } from './duty-daily-report-state-path';
import { AttendanceDailySummaryStore } from './attendance-daily-summary.store';
import { DailyOperationsPatrolService } from './daily-operations-patrol.service';
import { buildAttendanceMorningBrief } from './attendance-morning-brief.card';
import { TrainingDashboardService } from '../bitable-sync/training-dashboard.service';
import { MonthlyOperationsAssessmentService } from '../bitable-sync/monthly-operations-assessment.service';
import { MonthlyOperationsMaintenanceService } from '../bitable-sync/monthly-operations-maintenance.service';
import { MonthlyPatrolStocktakeService } from '../bitable-sync/monthly-patrol-stocktake.service';
import { readMonthlyPatrolSource } from '../bitable-sync/monthly-patrol-source';
import { unavailableMonthlyPatrolProgress, type MonthlyPatrolProgress } from '../../../shared/monthly-patrol-progress';
import { TodayOperationsAlarmService } from '../bitable-sync/today-operations-alarm.service';
import {
  excludesApprovedLeave,
  excludesInactiveSubstitute,
  hasValidApprovedLeavePeriod,
} from './attendance-approved-leave';
import type { ApprovedLeaveRequest } from '@server/common/feishu/leave-approval-source';
import type { BitableRecordItem } from '@server/common/feishu/bitable-direct-read';
import {
  buildApprovedOvertimeExpectations,
  mergeOvertimeExpectations,
} from './attendance-overtime';
import type {
  TodayAttendanceFailureScope,
  TodayAttendanceManualSyncResponse,
} from '@shared/today-attendance.interface';
import { getShanghaiDateKey } from './today-attendance.tasks';
import { AttendanceCorrectionService } from '../attendance-correction/attendance-correction.service';
import {
  attendanceCorrectionReminderFingerprint,
  buildAttendanceCorrectionReminderValue,
} from '../attendance-correction/attendance-correction.cards';
import { selectAttendanceCorrectionReminderTargets } from './attendance-correction-reminder-targets';

export type AttendanceAutomationRunState = 'running' | 'failed' | 'completed';

export interface AttendanceAutomationRunStatus {
  state: AttendanceAutomationRunState;
  executionId?: string;
  task: AttendanceAutomationTask;
  date: string;
  scheduledAt: string;
  firstAttemptAt?: string;
  lastAttemptAt: string;
  attemptCount?: number;
  maxAttempts?: number;
  completedAt?: string;
  failedAt?: string;
  failureReason?: string;
  failureScope?: TodayAttendanceFailureScope;
  archiveSyncState?: 'syncing' | 'failed';
  archiveSyncFailureReason?: string;
  correctionSyncState?: 'syncing' | 'failed';
  correctionSyncFailureReason?: string;
  nextRetryAt?: string;
  retryCutoffAt?: string;
  finalFailure?: boolean;
}

interface AttendanceAutomationTaskState {
  version: 1;
  completed: Record<string, { completedAt: string }>;
  runs: Record<string, AttendanceAutomationRunStatus>;
  manualRetries?: Record<string, AttendanceManualRetryLedgerEntry>;
}

interface AttendanceManualRetryLedgerEntry {
  taskKey: string;
  executionId?: string;
  state?: AttendanceAutomationRunState;
  task: Extract<
    AttendanceAutomationTask,
    'morning-off-duty-check' | 'evening-off-duty-check'
  >;
  date: string;
  requestedAt: string;
}

interface AttendanceAutomationSnapshot {
  version: 4;
  task: AttendanceAutomationTask;
  date: string;
  mode: 'details' | 'archive';
  capturedAt: string;
  query: { start: string; end: string };
  correctionQuery?: { start: string; end: string };
  users: DingTalkDirectoryUser[];
  results: DingTalkAttendanceRawResult[];
  details: DingTalkAttendanceRawDetail[];
  corrections: DingTalkCorrectionApproval[];
}

interface AttendanceRepairSnapshot {
  version: 1;
  runDate: string;
  businessDate: string;
  capturedAt: string;
  query: { start: string; end: string };
  targetKeys: string[];
  users: DingTalkDirectoryUser[];
  results: DingTalkAttendanceRawResult[];
  corrections: DingTalkCorrectionApproval[];
  morningDetails?: MorningPunchDetail[];
  morningDetailsCheckedUsers?: string[];
  morningResultsComplete?: boolean;
  morningCorrectionsComplete?: boolean;
}

type MorningPunchDetail = Pick<DingTalkAttendanceRawDetail,
  'userId' | 'checkType' | 'baseCheckTime' | 'userCheckTime' | 'workDate' |
  'sourceType' | 'invalidRecordMsg'> & { fromApproval: boolean };

interface AttendanceCorrectionJob {
  version: 1;
  task: AttendanceAutomationTask;
  date: string;
  scheduledAt: string;
  query: { start: string; end: string };
  stage: 'pending' | 'fetched' | 'completed';
  corrections?: DingTalkCorrectionApproval[];
  evidenceOnly?: boolean;
  failureReason?: string;
  failureDetail?: string;
  alertedAt?: string;
  attemptCount?: number;
  nextRetryAt?: string;
  completedAt?: string;
}

interface AttendanceArchiveJob {
  version: 1;
  task: AttendanceAutomationTask;
  date: string;
  scheduledAt: string;
  stage: 'pending' | 'completed';
  input: {
    businessDate: string;
    users: DingTalkDirectoryUser[];
    results: DingTalkAttendanceRawResult[];
    details: DingTalkAttendanceRawDetail[];
  };
  failureReason?: string;
  failureDetail?: string;
  alertedAt?: string;
  attemptCount?: number;
  nextRetryAt?: string;
  completedAt?: string;
}

interface LiveAttendanceExecutionResult {
  correctionWatch?: AttendanceDelivery;
  success: true;
  task: Exclude<AttendanceAutomationTask, 'archive-yesterday'>;
  date: string;
  source: 'dingtalk-scheduled-snapshot';
  expected: number;
  anomalies: number;
  normal: number;
  deliveries: Array<{
    recipient: string;
    messageId: string;
    anomalies: number;
    normal: number;
    scope: 'personal';
  }>;
  personalDeliveryFailures: string[];
  classification: AttendanceClassification;
  fetchedAt: string;
  archiveFailure?: AttendanceAutomationFailure;
  correctionSyncFailure?: AttendanceAutomationFailure;
}

type AttendanceExecutionRun = AttendanceAutomationRun & {
  executionId?: string;
  manual?: boolean;
};

interface MorningAttendanceSummarySectionData {
  title: AttendanceSummarySection['title'];
  date: string;
  anomalies: AttendanceClassification['anomalies'];
  normal: AttendanceExpectation[];
}

const DINGTALK_ATTENDANCE_APP_LINK =
  'https://applink.dingtalk.com/action/openapp?container_type=work_platform&app_id=158';

@Injectable()
export class AttendanceAutomationCoordinatorService {
  private readonly logger = new Logger(
    AttendanceAutomationCoordinatorService.name,
  );
  private readonly activeTasks = new Map<string, Promise<unknown>>();
  private correctionRecovery: Promise<void> | null = null;
  private archiveRecovery: Promise<void> | null = null;
  private syncFailureAlertRecovery: Promise<void> | null = null;

  constructor(
    private readonly dingTalkClient: DingTalkAttendanceClient,
    private readonly dutyScheduleService: DutyScheduleService,
    private readonly feishuGateway: AttendanceAutomationFeishuGateway,
    @Optional()
    private readonly dailySummaryStore: AttendanceDailySummaryStore = new AttendanceDailySummaryStore(),
    @Optional() private readonly patrolService?: DailyOperationsPatrolService,
    @Optional()
    private readonly trainingDashboardService?: TrainingDashboardService,
    @Optional()
    private readonly alarmService?: TodayOperationsAlarmService,
    private readonly monthlyAssessment?: MonthlyOperationsAssessmentService,
    private readonly monthlyMaintenance?: MonthlyOperationsMaintenanceService,
    @Optional() private readonly attendanceCorrection?: AttendanceCorrectionService,
    @Optional() private readonly monthlyStocktake?: MonthlyPatrolStocktakeService,
  ) {}

  run(run: AttendanceAutomationRun): Promise<unknown> {
    const taskKey = this.taskKey(run.task, run.date);
    const completed = this.readState().completed[taskKey];
    if (completed) {
      return Promise.resolve({
        success: true,
        skipped: true,
        task: run.task,
        date: run.date,
        completedAt: completed.completedAt,
      });
    }
    const active = this.activeTasks.get(taskKey);
    if (active) return active;
    const claimId = this.claimTask(taskKey);
    if (!claimId) {
      return Promise.resolve({
        success: true,
        skipped: true,
        inProgress: true,
        task: run.task,
        date: run.date,
      });
    }
    let executionId: string;
    try {
      executionId = this.markRunning(taskKey, run);
    } catch (error) {
      this.releaseClaim(taskKey, claimId);
      return Promise.reject(error);
    }
    let execution!: Promise<unknown>;
    execution = this.execute({ ...run, executionId })
      .then((result) => {
        this.markCompleted(taskKey, run, result);
        return result;
      })
      .catch((error) => {
        try {
          this.markFailed(taskKey, run, error);
        } catch (stateError) {
          this.logger.error(
            `考勤自动化失败状态落盘失败：task=${run.task}, date=${run.date}, error=${stateError instanceof Error ? stateError.message : String(stateError)}`,
          );
        }
        throw error;
      })
      .finally(() => {
        this.releaseClaim(taskKey, claimId);
        if (this.activeTasks.get(taskKey) === execution) {
          this.activeTasks.delete(taskKey);
        }
      });
    this.activeTasks.set(taskKey, execution);
    return execution;
  }

  requestManualRetry(
    run: AttendanceAutomationRun & {
      task: Extract<
        AttendanceAutomationTask,
        'morning-off-duty-check' | 'evening-off-duty-check'
      >;
    },
    clientMutationId: string,
  ): TodayAttendanceManualSyncResponse {
    if (!isValidAttendanceManualMutationId(clientMutationId)) {
      throw new Error('手动同步请求标识无效');
    }
    const taskKey = this.taskKey(run.task, run.date);
    const initialState = this.readState();
    if (initialState.manualRetries?.[clientMutationId]) {
      return this.manualRetryResponse(run, clientMutationId, true, false);
    }
    if (this.activeTasks.has(taskKey)) {
      return this.manualRetryResponse(
        run,
        clientMutationId,
        false,
        false,
        true,
      );
    }

    const claimId = this.claimTask(taskKey);
    if (!claimId) {
      return this.manualRetryResponse(
        run,
        clientMutationId,
        false,
        false,
        true,
      );
    }

    let executionId: string;
    try {
      const state = this.readState();
      if (state.manualRetries?.[clientMutationId]) {
        this.releaseClaim(taskKey, claimId);
        return this.manualRetryResponse(run, clientMutationId, true, false);
      }
      executionId = randomUUID();
      state.manualRetries = {
        ...(state.manualRetries || {}),
        [clientMutationId]: {
          taskKey,
          executionId,
          state: 'running',
          task: run.task,
          date: run.date,
          requestedAt: new Date().toISOString(),
        },
      };
      state.manualRetries = pruneAttendanceManualRetries(state.manualRetries);
      const attemptedAt = new Date().toISOString();
      const policy = attendanceRetryPolicy(run.task);
      delete state.completed[taskKey];
      state.runs[taskKey] = {
        state: 'running',
        executionId,
        task: run.task,
        date: run.date,
        scheduledAt: run.scheduledAt.toISOString(),
        firstAttemptAt: attemptedAt,
        lastAttemptAt: attemptedAt,
        attemptCount: 1,
        maxAttempts: 1,
        retryCutoffAt: new Date(
          Date.parse(attemptedAt) + policy.windowMs,
        ).toISOString(),
      };
      this.writeState(state);
    } catch (error) {
      this.releaseClaim(taskKey, claimId);
      throw error;
    }

    let execution!: Promise<unknown>;
    execution = this.execute({ ...run, executionId, manual: true })
      .then((result) => {
        this.markCompleted(taskKey, run, result);
        void this.recoverPendingAttendanceArchives().then(() => this.recoverPendingCorrections()).catch((error) => {
          this.logger.error(
            `手动考勤归档及补卡后台启动失败：task=${run.task}, date=${run.date}, error=${safeAttendanceErrorMessage(error)}`,
          );
        });
        return result;
      })
      .catch((error) => {
        try {
          this.markFailed(taskKey, run, error);
        } catch (stateError) {
          this.logger.error(
            `手动考勤同步失败状态落盘失败：task=${run.task}, date=${run.date}, error=${safeAttendanceErrorMessage(stateError)}`,
          );
        }
        throw error;
      })
      .finally(() => {
        this.releaseClaim(taskKey, claimId);
        if (this.activeTasks.get(taskKey) === execution) {
          this.activeTasks.delete(taskKey);
        }
      });
    this.activeTasks.set(taskKey, execution);
    void execution.catch((error) => {
      this.logger.error(
        `手动考勤同步失败：task=${run.task}, date=${run.date}, error=${safeAttendanceErrorMessage(error)}`,
      );
    });
    return this.manualRetryResponse(run, clientMutationId, false, true, true);
  }

  getRunStatus(
    task: AttendanceAutomationTask,
    date: string,
  ): AttendanceAutomationRunStatus | null {
    const taskKey = this.taskKey(task, date);
    const state = this.readState();
    const status = state.runs[taskKey];
    if (status) {
      const result = { ...status, executionId: attendanceExecutionId(status) };
      // A saved "running" flag is not proof that a worker survived a restart.
      // Project the interruption for readers without rewriting the shared ledger
      // or starting another business run from a read-only status request.
      const interruption = status.state === 'running' && this.hasAbandonedRun(taskKey, status);
      if (interruption) {
        const now = Date.now();
        const policy = attendanceRetryPolicy(task);
        const cutoff = Date.parse(status.retryCutoffAt || '');
        const exhausted = (status.attemptCount || 1) >= (status.maxAttempts || policy.maxAttempts);
        result.state = 'failed';
        result.failureReason = interruption === 'missing-owner' ? '无法确认上次核验结果，请刷新核对后重新同步' : '上次考勤核验已因服务中断停止，请重新同步';
        result.failureScope = 'core';
        result.finalFailure = interruption === 'missing-owner' || exhausted || !Number.isFinite(cutoff) || now >= cutoff;
        delete result.nextRetryAt;
        if (!result.finalFailure) result.nextRetryAt = new Date(now).toISOString();
      }
      const archiveJob = this.readAttendanceArchiveJob(task, date);
      if (archiveJob?.stage === 'completed') {
        delete result.archiveSyncState;
        delete result.archiveSyncFailureReason;
      } else if (archiveJob) {
        const failed = Boolean(
          archiveJob.failureReason &&
          !isPendingExternalSyncReason(archiveJob.failureReason),
        );
        result.archiveSyncState = failed ? 'failed' : 'syncing';
        if (failed) {
          result.archiveSyncFailureReason = archiveJob.failureReason;
        } else {
          delete result.archiveSyncFailureReason;
        }
      }
      const correctionJob = this.readCorrectionJob(task, date);
      if (correctionJob?.stage === 'completed') {
        delete result.correctionSyncState;
        delete result.correctionSyncFailureReason;
      } else if (correctionJob) {
        const failed = Boolean(
          correctionJob.failureReason &&
          !isPendingExternalSyncReason(correctionJob.failureReason),
        );
        result.correctionSyncState = failed ? 'failed' : 'syncing';
        if (failed) {
          result.correctionSyncFailureReason = correctionJob.failureReason;
        } else {
          delete result.correctionSyncFailureReason;
        }
      }
      return result;
    }
    const completed = state.completed[taskKey];
    if (!completed) return null;
    return {
      state: 'completed',
      executionId: attendanceExecutionId({ task, date, scheduledAt: '', lastAttemptAt: completed.completedAt }),
      task,
      date,
      scheduledAt: '',
      lastAttemptAt: completed.completedAt,
      completedAt: completed.completedAt,
    };
  }

  private manualRetryResponse(
    run: AttendanceAutomationRun & {
      task: Extract<
        AttendanceAutomationTask,
        'morning-off-duty-check' | 'evening-off-duty-check'
      >;
    },
    clientMutationId: string,
    duplicate: boolean,
    accepted: boolean,
    forceInProgress = false,
  ): TodayAttendanceManualSyncResponse {
    const status = this.getRunStatus(run.task, run.date);
    const taskKey = this.taskKey(run.task, run.date);
    const ledger = this.readState();
    let entry = ledger.manualRetries?.[clientMutationId];
    if (entry && (entry.taskKey !== taskKey || entry.date !== run.date || entry.task !== run.task)) {
      throw new Error('相同手动同步请求标识不能用于不同任务');
    }
    // Persist joined request aliases too: a timeout/retry must not start a new
    // execution after the original shared run has already completed.
    const canBindStatus = status && (status.state === 'running' || this.activeTasks.has(taskKey)) ? status : undefined;
    if (!entry && !accepted && !duplicate && forceInProgress && canBindStatus?.executionId) {
      entry = { taskKey, task: run.task, date: run.date, requestedAt: new Date().toISOString(), executionId: canBindStatus.executionId, state: canBindStatus.state };
      ledger.manualRetries = pruneAttendanceManualRetries({ ...(ledger.manualRetries || {}), [clientMutationId]: entry });
      this.writeState(ledger);
    }
    const executionId = entry?.executionId || (!duplicate && (accepted || canBindStatus) ? status?.executionId : undefined);
    const matchingStatus = executionId && status?.executionId === executionId ? status : undefined;
    const state = matchingStatus?.state || entry?.state || 'running';
    return {
      success: true,
      accepted,
      duplicate,
      inProgress: state === 'running',
      clientMutationId,
      ...(executionId ? { executionId } : {}),
      task: run.task,
      date: run.date,
      state,
    };
  }

  private eventWork?:Promise<void>;
  private eventTimer?:ReturnType<typeof setTimeout>;
  private listening=false;
  private wakeDue=0;
  startAttendanceFeed(){
    if(!this.attendanceCorrection?.attendanceFeed?.())return;
    this.listening=true;
    this.attendanceCorrection.onAttendanceEvent=()=>this.wakeAttendance();
    this.wakeAttendance();
  }
  async stopAttendanceFeed(){
    this.listening=false;
    if(this.attendanceCorrection)this.attendanceCorrection.onAttendanceEvent=undefined;
    clearTimeout(this.eventTimer);
    await this.eventWork;
  }
  private wakeAttendance(delay=350){
    if(!this.listening)return;
    if(delay===350 && this.wakeDue && Date.now()<=this.wakeDue && this.wakeDue-Date.now()<=350)return;
    this.wakeDue=Date.now()+delay;
    clearTimeout(this.eventTimer);
    this.eventTimer=setTimeout(()=>{
      if(!this.listening)return;
      if(this.eventWork){this.wakeAttendance(800);return;}
      this.eventWork=this.drainAttendance().catch(()=>this.logger.warn('考勤事件待重试')).finally(()=>{
        this.eventWork=undefined;
        if(this.listening)this.wakeAttendance(this.wakeDue>Date.now()?350:3000);
      });
    },delay);
    this.eventTimer.unref?.();
  }
  private persistWatch(body:AttendanceDelivery){
    const feed=this.attendanceCorrection?.attendanceFeed?.();
    if(!feed)return;
    const id=[feed.org,body.date,body.task].join(':');
    feed.journal.watch(id,body,body.points.map(point=>targetFor(feed.org,point)),body.from,
      time(body.date+' 00:00:00')+3*86400000);
    this.wakeAttendance();
  }
  private async drainAttendance(){
    const feed=this.attendanceCorrection?.attendanceFeed?.();
    if(!feed||this.activeTasks.size||!currentHotfixActivation().isAcceptingNewWork())return;
    for(const job of feed.journal.due<AttendanceDelivery>()){
      if(!this.listening||this.activeTasks.size)return;
      if(!job.id.startsWith(feed.org+':'))continue;
      if(!job.body.pending && job.body.executionId &&
         this.getRunStatus(job.body.task,job.body.date)?.executionId!==job.body.executionId){
        feed.journal.finish(job,false);
        continue;
      }
      try{
        const retry=await this.repairDelivery(feed,job);
        feed.journal.finish(job,retry);
      }catch(error){
        feed.journal.finish(job,true);
        this.logger.warn('考勤事件同步未完成，已保存原任务：'+job.body.date+' '+job.body.task+' '+(job.attempts+1)+' '+(error instanceof Error?error.name:'Error'));
      }
    }
  }

  private async repairDelivery(feed:Feed,job:Watch<AttendanceDelivery>){
    const w=job.body;
    const checkpoint=()=>feed.journal.checkpoint(job);
    const {task,date}=w;
    if(!w.pending){
      if(!w.points.length)return false;
      // The archive writer may still be inserting its first row. Never race it with a second create.
      if(this.readAttendanceArchiveJob(task,date)?.stage==='pending')return true;
      const users=await this.dingTalkClient.listAllUsers();
      const find=uniqueDirectory(users);
      const [leave,overtime]=await Promise.all([this.feishuGateway.readApprovedAttendanceLeave(),this.feishuGateway.readAttendanceOvertimeRecords()]);
      const approval={verified:true as const,requests:[...leave]};
      const [schedules,longWhite]=await Promise.all([
        this.dutyScheduleService.getDutySchedules(shiftDate(date,-1),date,approval),
        this.dutyScheduleService.getLongWhiteDutyStaff(date,true,approval)
      ]);
      const plan=buildFinalAttendanceExpectationPlan({task,date,schedules,longWhiteBuildings:longWhite.buildings,preciseLeave:true});
      const latest=mergeOvertimeExpectations(plan.expectations,buildApprovedOvertimeExpectations(overtime,date,taskTime(task)+':59'));
      const candidates=w.points.filter(({item:e,userId})=>find(e.name)===userId&&!excludesApprovedLeave(e,leave)&&
        !excludesInactiveSubstitute(e,leave)&&latest.some(t=>t.key===e.key&&t.expectedAt===e.expectedAt)&&
        latest.filter(t=>normalizeName(t.name)===normalizeName(e.name)&&t.direction===e.direction&&t.expectedAt===e.expectedAt).length===1);
      if(!candidates.length)return false;
      const ids=[...new Set(candidates.map(p=>p.userId))];
      const end=localTime(Math.min(Date.now(),time(date+' 23:59:59')));
      const details=await this.dingTalkClient.listAttendanceDetails({start:date+' 00:00:00',end,userIds:ids});
      const changes=candidates.flatMap(point=>verifyPoint(point,details)??[]);
      if(!changes.length)return job.attempts<2;
      w.pending={changes};
      checkpoint();
    }
    await this.applyVerifiedAttendance(w,checkpoint);
    return w.points.length>0 && job.attempts<1;
  }

  // Internal only. Same delivery IDs for retries, never call the send path.
  async applyVerifiedAttendance(w:AttendanceDelivery,checkpoint:()=>void){
    const pending=w.pending;
    if(!pending?.changes.length)return;
    if(!pending.changes.every(c=>w.points.some(p=>p.userId===c.userId&&p.item.key===c.item.key&&
      p.item.expectedAt===c.item.expectedAt&&p.item.direction===c.item.direction&&p.item.name===c.item.name)))
      throw new Error('打卡点不属于本次核验');
    const {changes}=pending;
    const {date,task}=w;
    const now=localTime(Date.now());
    if(!pending.applied){
      await this.dailySummaryStore.correctCheck(date,task,changes,w.executionId);
      pending.applied=true;
      checkpoint();
    }
    const errors:unknown[]=[];
    if(!pending.archived){
      try{
        const users=changes.map(({userId,item})=>({name:item.name,userId}));
        const results=tagAttendanceResults(changes.map(c=>{
          const {reason:_reason,...expectation}=c.item;
          const [result]=deriveAttendanceResults([expectation],[{userId:c.userId,name:c.item.name}],[]);
          const actual=localTime(c.actual);
          const check={expectation,timeResult:c.result,userCheckTime:actual,sourceType:c.source};
          return {...result,timeResult:c.result,userCheckTime:actual,sourceType:c.source,original:{
            ...result.original,attendanceChecks:[check],rawPunches:[{direction:c.item.direction,userCheckTime:c.actual,sourceType:c.source}],
          }};
        }),task);
        await this.feishuGateway.archiveAttendance({businessDate:date,users,results,details:[],repairKeys:changes.map(c=>c.item.key)});
        pending.archived=true;
        checkpoint();
      }catch(e){errors.push(e);}
    }
    const patched=pending.patched??(pending.patched=[]);
    for(const receipt of w.personal){
      if(patched.includes(receipt.messageId))continue;
      const input=receipt.input;
      const mine=changes.filter(c=>input.anomalies.some(e=>e.key===c.item.key&&
        e.direction===c.item.direction&&e.expectedAt===c.item.expectedAt&&e.name===c.item.name));
      if(!mine.length)continue;
      const anomalies=updateAnomalies(input.anomalies,mine);
      const keep=(key:string)=>anomalies.some(e=>e.key===key && !mine.some(c=>c.item.key===key));
      const correctionActions=input.correctionActions?.filter((_,i)=>keep(receipt.actionKeys[i]));
      const next={...input,anomalies,correctionActions,fetchedAt:now};
      const card=buildPersonalAttendanceAnomalyCard(next);
      if(!anomalies.length){
        card.header.template='green';
        card.header.title.content='考勤状态已更新';
        card.body.elements=[{tag:'markdown',content:mine.map(c=>c.item.building+' · '+c.item.shiftLabel+' · '+(c.item.direction==='OnDuty'?'上班':'下班')+'\n应打 '+c.item.expectedAt+'\n实际 '+localTime(c.actual)).join('\n')+'\n考勤正常，无需补卡。'}];
      }
      try{
        await this.feishuGateway.updatePersonalCard(receipt.messageId,card);
        receipt.actionKeys=receipt.actionKeys.filter(keep);
        receipt.input=next;
        patched.push(receipt.messageId);
        checkpoint();
      }catch(e){errors.push(e);}
    }
    if(w.brief&&!patched.includes(w.brief.messageId)){
      const {messageId,input}=w.brief;
      const sections=updatedSections(input.sections,changes);
      if(JSON.stringify(sections)!==JSON.stringify(input.sections)){
        try{
          const next={...input,sections,fetchedAt:now};
          if(!this.patrolService)throw new Error('原群卡更新服务不可用');
          await this.patrolService.correctAttendanceBrief(date,MORNING_BRIEF_DELIVERY_IDENTITY,messageId,
            input.followUpCardId,buildAttendanceMorningBrief(next),input.sections,sections,
            '全景系统核实实际打卡，自动关闭误报。'+changes.filter(c=>c.result==='Normal').map(c=>c.item.name+' '+localTime(c.actual)).join('、'));
          w.brief.input=next;
          patched.push(messageId);
          checkpoint();
        }catch(e){errors.push(e);}
      }
    }
    if(errors.length)throw errors[0];
    w.points=w.points.filter(p=>!changes.some(c=>c.item.key===p.item.key&&c.result==='Normal'));
    for(const p of w.points){
      const found=changes.find(c=>c.item.key===p.item.key);
      if(found)p.item={...p.item,reason:found.result==='Late'?'迟到':'早退'};
    }
    delete w.pending;
    checkpoint();
    this.logger.log('考勤事件已纠正：'+date+' '+task+' 共'+changes.length+'项');
  }

  private warm?: {date:string;ready:ReturnType<DailyOperationsPatrolService['collectReport']>};
  prepareFinal(run:AttendanceAutomationRun){
    if(run.task==='morning-off-duty-check' && this.patrolService?.isEnabled()){
      const ready=this.patrolService.collectReport(run.date);
      void ready.catch(()=>undefined);
      this.warm={date:run.date,ready};
    }
    const stats=this.attendanceCorrection?.attendanceFeed?.()?.journal.diagnostics();
    if(stats)this.logger.log('考勤事件预核验 '+JSON.stringify(stats));
  }

  private async execute(run: AttendanceExecutionRun): Promise<unknown> {
    return this.executeAttendance(run);
  }

  private async executeAttendance(
    run: AttendanceExecutionRun,
  ): Promise<unknown> {
    const [approvedLeave, overtimeRecords] = await withAttendanceFailureReason(
      '飞书请休假或加班数据读取失败',
      () =>
        Promise.all([
          this.feishuGateway.readApprovedAttendanceLeave(),
          this.feishuGateway.readAttendanceOvertimeRecords(),
        ]),
    );
    if (run.task === 'morning-off-duty-check') {
      const invalidRecordIds = approvedLeave
        .filter((request) => !hasValidApprovedLeavePeriod(request))
        .map((request) => request.recordId)
        .filter(Boolean);
      if (invalidRecordIds.length > 0) {
        this.logger.warn(
          `09:35 考勤已忽略 ${invalidRecordIds.length} 条缺少有效起止时间的历史请休假记录，不作为请假豁免：recordIds=${invalidRecordIds.slice(0, 20).join(',')}${invalidRecordIds.length > 20 ? ',...' : ''}`,
        );
      }
    }
    if (run.task === 'archive-yesterday')
      return this.archive(run, approvedLeave, overtimeRecords);
    const live = await this.checkLiveAttendance(
      { ...run, task: run.task },
      approvedLeave,
      overtimeRecords,
    );
    if(live.correctionWatch)this.persistWatch(live.correctionWatch);
    const managementSummary =
      run.task === 'morning-off-duty-check' && !run.manual
        ? await this.sendMorningManagementSummary(
            { ...run, task: 'morning-off-duty-check' },
            live,
            approvedLeave,
            overtimeRecords,
          )
        : null;
    if (live.personalDeliveryFailures.length > 0) {
      throw new AttendanceAutomationFailure(
        '个人考勤异常卡片发送失败',
        `${live.personalDeliveryFailures.length} 位接收人待重试；${live.personalDeliveryFailures.join('；')}`,
        'personal-delivery',
      );
    }
    return managementSummary ? { ...live, managementSummary } : live;
  }

  private async archive(
    run: AttendanceAutomationRun,
    approvedLeave: readonly ApprovedLeaveRequest[],
    overtimeRecords: readonly BitableRecordItem[],
  ): Promise<unknown> {
    const archiveExecution = await this.archiveBusinessDate(
      run,
      run.date,
      approvedLeave,
      overtimeRecords,
    );
    const correctionDates = archiveExecution.corrections
      .map(correctionBusinessDate)
      .filter((date) => /^\d{4}-\d{2}-\d{2}$/u.test(date) && date < run.date);
    const repairDates = [
      ...new Set([
        shiftDate(run.date, -1),
        shiftDate(run.date, -2),
        ...correctionDates,
      ]),
    ];
    const targets =
      await this.feishuGateway.readArchivedAttendanceRecheckTargets(
        repairDates,
      );
    const repaired: Array<{
      businessDate: string;
      targets: number;
      archived: number;
    }> = [];
    for (const businessDate of repairDates) {
      const overtimeByKey = new Map(
        buildApprovedOvertimeExpectations(overtimeRecords, businessDate).map(
          (event) => [event.key, event],
        ),
      );
      const dateTargets = targets
        .filter(
          (target) =>
            target.businessDate === businessDate &&
            !excludesApprovedLeave(target.expectation, approvedLeave) &&
            (target.expectation.status !== 'overtime' ||
              overtimeByKey.has(target.expectation.key)),
        )
        .map((target) => ({
          ...target,
          expectation:
            overtimeByKey.get(target.expectation.key) || target.expectation,
        }));
      if (dateTargets.length === 0) continue;
      const repair = await this.recheckArchivedAnomalies(
        run.date,
        businessDate,
        dateTargets,
        archiveExecution.corrections.filter(
          (correction) => correctionBusinessDate(correction) === businessDate,
        ),
      );
      repaired.push({
        businessDate,
        targets: repair.targets,
        archived: repair.archived,
      });
    }
    return { ...archiveExecution.result, repairedDates: repaired };
  }

  private async archiveBusinessDate(
    run: AttendanceAutomationRun,
    businessDate: string,
    approvedLeave: readonly ApprovedLeaveRequest[] = [],
    overtimeRecords: readonly BitableRecordItem[] = [],
  ): Promise<{
    result: Record<string, unknown>;
    corrections: DingTalkCorrectionApproval[];
  }> {
    const window = buildYesterdayAttendanceWindow(businessDate);
    const previousDate = shiftDate(businessDate, -1);
    const snapshotRun =
      businessDate === run.date ? run : { ...run, date: businessDate };
    const approvalSnapshot = { verified: true, requests: [...approvedLeave] };
    let correctionSyncFailure: AttendanceAutomationFailure | undefined;
    const [snapshot, schedules, longWhite] = await Promise.all([
      this.loadOrCaptureSnapshot(
        snapshotRun,
        { start: window.start, end: window.end },
        'archive',
      ).catch((error: unknown) => {
        const captured = this.readSnapshot(
          snapshotRun,
          { start: window.start, end: window.end },
          'archive',
          buildCorrectionDiscoveryWindow(snapshotRun.scheduledAt),
        );
        if (!captured) throw error;
        correctionSyncFailure =
          error instanceof AttendanceAutomationFailure
            ? error
            : new AttendanceAutomationFailure('钉钉补卡审批查询失败', error);
        return captured;
      }),
      this.dutyScheduleService.getDutySchedules(
        previousDate,
        businessDate,
        approvalSnapshot,
      ),
      this.dutyScheduleService.getLongWhiteDutyStaff(
        businessDate,
        true,
        approvalSnapshot,
      ),
    ]);
    const plan = buildDailyAttendanceExpectationPlan({
      date: businessDate,
      schedules,
      longWhiteBuildings: longWhite.buildings,
      preciseLeave: true,
    });
    plan.expectations = mergeOvertimeExpectations(
      plan.expectations,
      buildApprovedOvertimeExpectations(overtimeRecords, businessDate),
    ).filter(
      (item) =>
        !excludesApprovedLeave(item, approvedLeave) &&
        !excludesInactiveSubstitute(item, approvedLeave),
    );
    if (plan.expectations.length === 0) {
      throw new Error(
        `昨日考勤汇总没有应打卡事件：date=${window.businessDate}`,
      );
    }
    const results = tagAttendanceResults(
      deriveAttendanceResults(
        plan.expectations,
        snapshot.users,
        snapshot.details,
        snapshot.results,
        snapshot.corrections,
      ),
      'archive-yesterday',
    );
    const archived = await this.feishuGateway.archiveAttendance({
      businessDate,
      users: snapshot.users,
      results,
      details: snapshot.details,
      corrections: snapshot.corrections,
    });
    const matched = matchDingTalkResultsToExpectations(
      plan.expectations,
      snapshot.users,
      results,
      snapshot.details,
    );
    const classification = classifyAttendanceExpectations(
      plan.expectations,
      matched,
    );
    const archivedSummary =
      await this.feishuGateway.readArchivedAttendanceSummary(businessDate);
    await this.dailySummaryStore.write({
      version: 1,
      businessDate,
      generatedAt: new Date().toISOString(),
      source: 'dingtalk-archive',
      expected:
        archivedSummary.anomalies.length +
        Object.values(archivedSummary.normalByBuilding).reduce(
          (sum, count) => sum + count,
          0,
        ),
      normal: Object.values(archivedSummary.normalByBuilding).reduce(
        (sum, count) => sum + count,
        0,
      ),
      excluded: classification.excluded.length,
      anomalies: archivedSummary.anomalies,
    });
    if (correctionSyncFailure) {
      this.queueCorrectionJob(snapshotRun, correctionSyncFailure);
      this.logger.error(
        `昨日原始考勤已归档，补卡审批转入后台续跑：date=${businessDate}, error=${safeAttendanceErrorMessage(correctionSyncFailure)}`,
      );
    } else {
      this.completeCoveredCorrectionJobs(
        buildCorrectionDiscoveryWindow(snapshotRun.scheduledAt),
      );
    }
    this.logger.log(
      `钉钉考勤归档完成：date=${businessDate}, total=${archived.total}, created=${archived.created}, updated=${archived.updated}, expected=${plan.expectations.length}, anomalies=${archivedSummary.anomalies.length}`,
    );
    return {
      result: {
        success: true,
        task: 'archive-yesterday',
        date: businessDate,
        ...archived,
        expected: plan.expectations.length,
        anomalies: archivedSummary.anomalies.length,
        normal: Object.values(archivedSummary.normalByBuilding).reduce(
          (sum, count) => sum + count,
          0,
        ),
        ...(correctionSyncFailure ? { correctionSyncFailure } : {}),
      },
      corrections: snapshot.corrections,
    };
  }

  private async recheckArchivedAnomalies(
    runDate: string,
    businessDate: string,
    targets: readonly ArchivedAttendanceRecheckTarget[],
    discoveredCorrections: readonly DingTalkCorrectionApproval[] = [],
  ): Promise<{ targets: number; archived: number }> {
    const uniqueTargets = [
      ...new Map(
        targets.map((target) => [target.expectation.key, target]),
      ).values(),
    ].slice(0, 50);
    if (targets.length > uniqueTargets.length) {
      this.logger.warn(
        `考勤异常回查已限制为 50 个期望事件：date=${businessDate}, requested=${targets.length}`,
      );
    }
    if (uniqueTargets.length === 0) return { targets: 0, archived: 0 };

    const snapshot = await this.loadOrCaptureRepairSnapshot(
      runDate,
      businessDate,
      uniqueTargets,
    );
    const expectations = uniqueTargets.map((target) => target.expectation);
    const corrections = mergeCorrectionApprovals(
      snapshot.corrections,
      discoveredCorrections,
    );
    const targetKeys = new Set(expectations.map(item => item.key));
    let comparison = expectations;
    if (corrections.length || snapshot.results.some(item => item.procInstId)) {
      // A repair only writes its targets, but an approval may already belong to another shift.
      const archived = await this.feishuGateway.readArchivedAttendanceSummary(businessDate);
      const targetNames = new Set(expectations.map(item => normalizeName(item.name)));
      const neighbors = [...archived.normal, ...archived.anomalies].filter(item =>
        !targetKeys.has(item.key) && targetNames.has(normalizeName(item.name)),
      );
      comparison = [...expectations, ...neighbors];
    }
    const results = tagAttendanceResults(
      deriveAttendanceResults(
        comparison,
        snapshot.users,
        [],
        snapshot.results,
        corrections,
      ).filter(item => typeof item.original.expectationKey === 'string' && targetKeys.has(item.original.expectationKey)),
      'archive-yesterday',
    );
    const archived = await this.feishuGateway.archiveAttendance({
      businessDate,
      users: snapshot.users,
      results,
      details: [],
      corrections,
    });
    const summary =
      await this.feishuGateway.readArchivedAttendanceSummary(businessDate);
    await this.dailySummaryStore.write({
      version: 1,
      businessDate,
      generatedAt: new Date().toISOString(),
      source: 'dingtalk-archive',
      expected: summary.anomalies.length + summary.normal.length,
      normal: summary.normal.length,
      excluded: 0,
      anomalies: summary.anomalies,
    }, businessDate === runDate ? {
      targetKeys: uniqueTargets.map(target => target.expectation.key),
      normalKeys: summary.normal.map(event => event.key),
    } : undefined);
    return { targets: uniqueTargets.length, archived: archived.total };
  }

  private async checkLiveAttendance(
    run: AttendanceExecutionRun & {
      task: Exclude<AttendanceAutomationTask, 'archive-yesterday'>;
    },
    approvedLeave: readonly ApprovedLeaveRequest[] = [],
    overtimeRecords: readonly BitableRecordItem[] = [],
  ): Promise<LiveAttendanceExecutionResult> {
    const { task, date } = run;
    const isFinalTask =
      task === 'morning-off-duty-check' || task === 'evening-off-duty-check';
    const previousDate = shiftDate(date, -1);
    const approvalSnapshot = { verified: true, requests: [...approvedLeave] };
    const [schedules, longWhite] = await withAttendanceFailureReason(
      '排班数据读取失败',
      () =>
        Promise.all([
          this.dutyScheduleService.getDutySchedules(
            previousDate,
            date,
            approvalSnapshot,
          ),
          this.dutyScheduleService.getLongWhiteDutyStaff(
            date,
            true,
            approvalSnapshot,
          ),
        ]),
    );
    const plan = isFinalTask
      ? buildFinalAttendanceExpectationPlan({
          task,
          date,
          schedules,
          longWhiteBuildings: longWhite.buildings,
          preciseLeave: true,
        })
      : buildAttendanceExpectationPlan({
          task,
          date,
          schedules,
          longWhiteBuildings: longWhite.buildings,
          preciseLeave: true,
        });
    const isExcluded = (item: AttendanceExpectation) =>
      excludesApprovedLeave(item, approvedLeave) ||
      excludesInactiveSubstitute(item, approvedLeave);
    const combined = mergeOvertimeExpectations(
      plan.expectations,
      buildApprovedOvertimeExpectations(
        overtimeRecords,
        date,
        `${taskTime(task)}:59`,
      ),
    );
    const approvedExclusions = combined.filter(isExcluded);
    plan.expectations = combined.filter((item) => !isExcluded(item));
    if (plan.expectations.length === 0) {
      if (isFinalTask) {
        await withAttendanceFailureReason('考勤本地汇总保存失败', () =>
          this.dailySummaryStore.mergeLiveCheck({
            task,
            executionId: run.executionId,
            businessDate: date,
            generatedAt: new Date().toISOString(),
            normal: [],
            excluded: approvedExclusions,
            anomalies: [],
            isExcluded,
          }),
        );
      }
      this.logger.log(
        `考勤核验无应打卡人员，跳过发送：task=${task}, date=${date}`,
      );
      return {
        success: true,
        task,
        date,
        source: 'dingtalk-scheduled-snapshot',
        expected: 0,
        anomalies: 0,
        normal: 0,
        deliveries: [],
        personalDeliveryFailures: [],
        classification: {
          anomalies: [],
          excluded: approvedExclusions,
          normal: [],
        },
        fetchedAt: formatShanghaiMinute(new Date()),
      };
    }

    const query = buildLiveAttendanceWindow(task, date);
    if(isFinalTask && getShanghaiDateKey(new Date())===date){
      const current=localTime(Date.now());
      if(current>query.end)query.end=current;
    }
    const feed=!run.manual && isFinalTask ? this.attendanceCorrection?.attendanceFeed?.() : undefined;
    const captureStart=Date.now();
    const snapshot = await withAttendanceFailureReason(
      '钉钉考勤数据拉取失败',
      () => this.loadOrCaptureSnapshot(run, query,'details',isFinalTask?plan.expectations:undefined,feed),
    );
    const identity=uniqueDirectory(snapshot.users);
    if(isFinalTask){
      const before=plan.expectations.length;
      plan.expectations=plan.expectations.filter(item=>!!identity(item.name));
      if(before>plan.expectations.length)this.logger.warn('终检未唯一绑定人员，已跳过提醒：'+(before-plan.expectations.length));
    }
    let results = tagAttendanceResults(
      deriveAttendanceResults(
        plan.expectations,
        snapshot.users,
        snapshot.details,
      ),
      task,
    );
    let matched = matchDingTalkResultsToExpectations(
      plan.expectations,
      snapshot.users,
      results,
      snapshot.details,
    );
    let all = classifyAttendanceExpectations(plan.expectations, matched);
    all.excluded.push(...approvedExclusions);
    let archiveFailure: AttendanceAutomationFailure | undefined;
    const attendanceArchiveInput: AttendanceArchiveJob['input'] = {
      businessDate: date,
      users: snapshot.users,
      results,
      details: snapshot.details,
    };
    if (!isFinalTask) {
      await withAttendanceFailureReason('飞书考勤多维表同步失败', () =>
        this.feishuGateway.archiveAttendance({
          ...attendanceArchiveInput,
          corrections: [],
        }),
      );
      this.completeAttendanceArchiveJob(task, date);
    }
    let correctionSyncFailure: AttendanceAutomationFailure | undefined;
    let discoveredCorrections: DingTalkCorrectionApproval[] | undefined;
    let queueCorrection = false;
    let queueCorrectionEvidenceOnly = false;
    const applyCorrections = (corrections: DingTalkCorrectionApproval[]) => {
      results = tagAttendanceResults(
        deriveAttendanceResults(
          plan.expectations,
          snapshot.users,
          snapshot.details,
          snapshot.results,
          corrections,
        ),
        task,
      );
      matched = matchDingTalkResultsToExpectations(
        plan.expectations,
        snapshot.users,
        results,
        snapshot.details,
      );
      all = classifyAttendanceExpectations(plan.expectations, matched);
      all.excluded.push(...approvedExclusions);
    };
    const existingCorrectionJob = this.readCorrectionJob(task, date);
    if (isFinalTask && existingCorrectionJob?.corrections) {
      applyCorrections(existingCorrectionJob.corrections);
    }
    if (existingCorrectionJob && existingCorrectionJob.stage !== 'completed') {
      correctionSyncFailure = new AttendanceAutomationFailure(
        existingCorrectionJob.failureReason || '补卡记录及举证待同步',
        '后台待办将继续处理',
      );
    } else if (!existingCorrectionJob) {
      try {
        const corrections = await withAttendanceFailureReason(
          '钉钉补卡审批查询失败',
          () =>
            this.dingTalkClient.listCorrectionApprovals(
              buildCorrectionDiscoveryWindow(run.scheduledAt),
            ),
        );
        discoveredCorrections = corrections;
        if (corrections.length > 0) {
          applyCorrections(corrections);
          if (isFinalTask) {
            correctionSyncFailure = new AttendanceAutomationFailure(
              '补卡记录及举证仍在后台同步',
              '已获取补卡审批',
            );
            queueCorrection = true;
            queueCorrectionEvidenceOnly = !run.manual;
          } else {
            await withAttendanceFailureReason('补卡记录及举证同步失败', () =>
              this.feishuGateway.archiveAttendance({
                businessDate: date,
                users: snapshot.users,
                results,
                details: snapshot.details,
                corrections,
              }),
            );
            this.completeAttendanceArchiveJob(task, date);
          }
        }
        if (!correctionSyncFailure) {
          this.completeCoveredCorrectionJobs(
            buildCorrectionDiscoveryWindow(run.scheduledAt),
          );
        }
      } catch (error) {
        correctionSyncFailure =
          error instanceof AttendanceAutomationFailure
            ? error
            : new AttendanceAutomationFailure('补卡记录及举证同步失败', error);
        this.logger.error(
          `补卡记录及举证同步失败，考勤结果与09:35群卡继续保留：task=${task}, date=${date}, error=${safeAttendanceErrorMessage(correctionSyncFailure)}`,
        );
        if (isFinalTask) {
          queueCorrection = true;
        } else {
          this.queueCorrectionJob(run, correctionSyncFailure, discoveredCorrections);
        }
      }
    }
    if(feed && all.anomalies.length){
      const suspects=all.anomalies.flatMap(item=>{
        const userId=identity(item.name);
        if(!userId || !canRepair(item))return [];
        const point={item,userId};
        const fresh=feed.journal.punches(targetFor(feed.org,point)).some(row=>!row.replay&&
          (!row.direction||row.direction===item.direction)&&
          !snapshot.details.some(detail=>detail.userId===userId&&time(detail.userCheckTime)===Number(row.at)));
        return fresh?[point]:[];
      });
      if(suspects.length){
        const ids=[...new Set(suspects.map(p=>p.userId))];
        const details=await this.dingTalkClient.listAttendanceDetails({start:query.start,end:localTime(Date.now()),userIds:ids});
        const refreshed=new Set(details.map(d=>d.userId));
        snapshot.details=[...snapshot.details.filter(row=>!refreshed.has(row.userId)),...details];
        const present=suspects.filter(({userId,item})=>!snapshot.details.some(d=>d.userId===userId&&d.checkType===item.direction&&
          time(d.baseCheckTime)===time(item.expectedAt)&&!!d.userCheckTime&&!d.invalidRecordMsg));
        if(present.length)throw new AttendanceAutomationFailure('钉钉考勤数据拉取失败','打卡事件已收到，正式明细尚未确认');
        attendanceArchiveInput.details=snapshot.details;
        snapshot.capturedAt=new Date().toISOString();
        this.writeSnapshot(run,snapshot);
        applyCorrections(discoveredCorrections??existingCorrectionJob?.corrections??[]);
      }
    }
    if (isFinalTask) {
      // Save the two recovery intents before publishing the execution-bound result.
      archiveFailure = new AttendanceAutomationFailure(
        '飞书考勤多维表正在后台同步',
        '本轮考勤核验已取得结果',
      );
      this.queueAttendanceArchiveJob(run, { ...attendanceArchiveInput, results }, archiveFailure, true);
      if (queueCorrection && correctionSyncFailure) {
        this.queueCorrectionJob(
          run, correctionSyncFailure, discoveredCorrections,
          Boolean(discoveredCorrections?.length),
          queueCorrectionEvidenceOnly,
        );
      }
      await withAttendanceFailureReason('考勤本地汇总保存失败', () =>
        this.dailySummaryStore.mergeLiveCheck({
          task,
          executionId: run.executionId,
          businessDate: date,
          generatedAt: new Date(snapshot.capturedAt).toISOString(),
          normal: all.normal,
          excluded: all.excluded,
          anomalies: all.anomalies,
          isExcluded,
        }),
      );
    }
    const points=all.anomalies.flatMap(item=>{
      const userId=identity(item.name);
      return userId&&canRepair(item)?[{userId,item}]:[];
    });
    const correctionWatch:AttendanceDelivery|undefined=feed&&points.length?{
      date,task:task as FinalTask,executionId:run.executionId,
      from:Math.min(captureStart,Date.parse(snapshot.capturedAt)),points,personal:[],
    }:undefined;
    const personalDeliveryFailures: string[] = [];
    let personalRecipients: AttendancePersonalRecipient[] = [];
    if (
      isFinalTask &&
      !run.manual &&
      all.anomalies.length > 0
    ) {
      try {
        const bestEffortResolver = (
          this.feishuGateway as unknown as {
            resolvePersonalRecipientsBestEffort?: (
              anomalies: readonly { name: string; building: string }[],
            ) => Promise<{
              recipients: AttendancePersonalRecipient[];
              failures: string[];
            }>;
          }
        ).resolvePersonalRecipientsBestEffort;
        if (bestEffortResolver) {
          const resolution =
            await withAttendanceFailureReason<AttendancePersonalRecipientResolution>(
              '个人异常接收人读取失败',
              () => bestEffortResolver.call(this.feishuGateway, all.anomalies),
            );
          personalRecipients = resolution.recipients;
          personalDeliveryFailures.push(...resolution.failures);
        } else {
          personalRecipients = await withAttendanceFailureReason(
            '个人异常接收人读取失败',
            () => this.feishuGateway.resolvePersonalRecipients(all.anomalies),
          );
        }
      } catch (error) {
        personalDeliveryFailures.push(safeAttendanceErrorMessage(error));
        this.logger.error(
          `个人异常接收人读取失败，核心考勤结果继续保留：task=${task}, date=${date}, error=${safeAttendanceErrorMessage(error)}`,
        );
      }
    }
    const deliveries: Array<{
      recipient: string;
      messageId: string;
      anomalies: number;
      normal: number;
      scope: 'personal';
    }> = [];
    const fetchedAt = formatShanghaiMinute(new Date(snapshot.capturedAt));
    const scheduleUrl = buildAttendancePageUrl('/monthly-schedule');
    const leaveRequestUrl = buildAttendancePageUrl(
      '/monthly-schedule/apply/leave',
    );
    const dingTalkCorrectionUrl = buildDingTalkCorrectionUrl();
    const reminderTargets = this.attendanceCorrection && personalRecipients.length > 0
      ? selectAttendanceCorrectionReminderTargets({
          anomalies: all.anomalies,
          matched,
          users: snapshot.users,
          correctionApprovals: discoveredCorrections ?? existingCorrectionJob?.corrections,
          capturedAt: snapshot.capturedAt,
        })
      : undefined;
    const openIdsByName = new Map<string, Set<string>>();
    for (const recipient of personalRecipients) {
      const key = normalizeName(recipient.name);
      const ids = openIdsByName.get(key) ?? new Set<string>();
      ids.add(recipient.openId);
      openIdsByName.set(key, ids);
    }

    for (const recipient of personalRecipients) {
      const name = normalizeName(recipient.name);
      // A name shared by two Feishu recipients cannot authorize forwarding either person's details.
      if ((openIdsByName.get(name)?.size ?? 0) > 1) continue;
      const personalAnomalies = all.anomalies.filter(
        (anomaly) => normalizeName(anomaly.name) === name,
      );
      if (personalAnomalies.length === 0) continue;
      const idempotencyKey = buildAttendanceAutomationIdempotencyKey(
        task,
        date,
        `personal:${recipient.openId}:${PERSONAL_ATTENDANCE_DELIVERY_VERSION}`,
      );
      const deliveryKey = `${date}:${task}:personal:${idempotencyKey}:${PERSONAL_ATTENDANCE_DELIVERY_VERSION}`;
      if (this.readState().completed[deliveryKey]) {
        this.logger.log(
          `个人考勤异常卡片已完成，跳过重复发送：recipient=${recipient.name}, task=${task}, date=${date}`,
        );
        continue;
      }
      const correctionActions: { label: string; value: Record<string, unknown> }[] = [];
      const actionKeys:string[]=[];
      const included = new Set<string>();
      for (const anomaly of personalAnomalies) {
        const target = reminderTargets?.get(anomaly.key);
        if (!target || !this.attendanceCorrection?.canOfferAttendanceReminder(recipient.openId, target.dingId)) continue;
        const logicalPoint = JSON.stringify([target.dingId, target.workDate, target.expectedAt, target.direction]);
        if (included.has(logicalPoint)) continue;
        included.add(logicalPoint);
        const punchLabel = target.direction === 'OnDuty' ? '上班卡' : '下班卡';
        actionKeys.push(anomaly.key);
        correctionActions.push({
          label: [target.expectedAt.slice(5, 10), target.expectedAt.slice(11, 16), punchLabel, '· 办理补卡'].join(' '),
          value: buildAttendanceCorrectionReminderValue({
            workDate: target.workDate,
            expectedAt: target.expectedAt,
            direction: target.direction,
            recipientFingerprint: attendanceCorrectionReminderFingerprint(recipient.openId, target.dingId),
          }),
        });
        if (correctionActions.length >= 6) break;
      }
      const personalInput = {
        date,
        fetchedAt,
        label: `${taskTime(task)} 个人`,
        recipientName: recipient.name,
        anomalies: personalAnomalies,
        dingTalkCorrectionUrl,
        leaveRequestUrl,
        scheduleUrl,
        correctionActions,
      };
      const card=buildPersonalAttendanceAnomalyCard(personalInput);
      let messageId = '';
      try {
        messageId = await this.feishuGateway.sendCard(
          recipient.openId,
          card,
          idempotencyKey,
        );
      } catch (error) {
        personalDeliveryFailures.push(
          `${recipient.name}: ${safeAttendanceErrorMessage(error)}`,
        );
        this.logger.error(
          `个人考勤异常卡片发送失败，核心考勤结果继续保留：recipient=${recipient.name}, error=${safeAttendanceErrorMessage(error)}`,
        );
        continue;
      }
      if(correctionWatch){
        correctionWatch.personal.push({messageId,input:personalInput,actionKeys});
        this.persistWatch(correctionWatch);
      }
      this.markCompleted(deliveryKey);
      deliveries.push({
        recipient: recipient.name,
        messageId,
        anomalies: personalAnomalies.length,
        normal: 0,
        scope: 'personal',
      });
    }
    this.logger.log(
      `考勤实时核验完成：task=${task}, date=${date}, expected=${plan.expectations.length}, anomalies=${all.anomalies.length}, normal=${all.normal.length}, deliveries=${deliveries.length}`,
    );
    return {
      success: true,
      task,
      date,
      source: 'dingtalk-scheduled-snapshot',
      expected: plan.expectations.length,
      anomalies: all.anomalies.length,
      normal: all.normal.length,
      deliveries,
      ...(correctionWatch?{correctionWatch}:{}),
      personalDeliveryFailures,
      classification: all,
      fetchedAt,
      ...(archiveFailure ? { archiveFailure } : {}),
      ...(correctionSyncFailure ? { correctionSyncFailure } : {}),
    };
  }

  private async sendMorningManagementSummary(
    run: AttendanceAutomationRun & { task: 'morning-off-duty-check' },
    live: LiveAttendanceExecutionResult,
    approvedLeave: readonly ApprovedLeaveRequest[] = [],
    overtimeRecords: readonly BitableRecordItem[] = [],
  ): Promise<{ reportDate: string; archiveDate: string; sent: number }> {
    const archiveDate = shiftDate(run.date, -1);
    const deliveryKey = `${run.date}:morning-brief:group:${MORNING_BRIEF_COMPLETION_VERSION}`;
    if (this.readState().completed[deliveryKey]) {
      return { reportDate: run.date, archiveDate, sent: 0 };
    }
    const summary = await withAttendanceFailureReason(
      '昨日考勤汇总读取失败',
      () => this.feishuGateway.readArchivedAttendanceSummary(archiveDate, true),
    );
    const isStillScheduled = (item: AttendanceExpectation) => !excludesApprovedLeave(item, approvedLeave);
    const archivedNormal = (summary.normal || []).filter(isStillScheduled);
    const archivedAnomalies = summary.anomalies.filter(isStillScheduled);
    const substituteShifts = dedupeAttendanceItems(
      [...archivedNormal, ...archivedAnomalies].filter(
        (item) => item.status === 'substitute' && !excludesInactiveSubstitute(item, approvedLeave),
      ),
    );
    const approvedOvertime = buildApprovedOvertimeExpectations(overtimeRecords, archiveDate);
    const currentOvertime = new Map([
      ...approvedOvertime.filter((event) => !event.fromLeaveSubstitution),
      ...mergeOvertimeExpectations(substituteShifts, approvedOvertime.filter((event) => event.fromLeaveSubstitution))
        .filter((event) => event.status === 'overtime'),
    ].map((event) => [event.key, event.expectedAt]));
    const isCurrent = (item: AttendanceExpectation) =>
      item.status !== 'overtime' || currentOvertime.get(item.key) === item.expectedAt;
    const confirmed = new Set(archivedNormal.filter(isCurrent).map(morningPunchKey));
    // Re-evaluate approvals at send time instead of treating old missing-punch rows as current truth.
    const rechecked = await this.recheckMorningArchive(run, {
      ...summary,
      anomalies: archivedAnomalies.filter((item) => isCurrent(item) && !confirmed.has(morningPunchKey(item))),
      normal: archivedNormal.filter(isCurrent),
    });
    const sections = buildMorningSummarySectionData(run.date, live, rechecked);
    if (!this.patrolService) {
      throw new Error('南通每日运维巡视群发服务未配置');
    }
    const scheduleUrl = buildAttendancePageUrl('/monthly-schedule');
    const patrol = this.patrolService.isEnabled()
      ? await (this.warm?.date===run.date?this.warm.ready:this.patrolService.collectReport(run.date)).catch((error) => {
          this.logger.warn(
            `巡视数据采集失败，简报标为待核验：${error instanceof Error ? error.message : '未知错误'}`,
          );
          return null;
        })
      : null;
    let cardSections = sections.map((section) => ({
      title: section.title,
      date: section.date,
      anomalies: section.anomalies,
      normalCount: section.normal.length,
    }));
    const [alarmDashboard, monthlyProgress] = await Promise.all([
      this.readMorningAlarmDashboard(archiveDate),
      this.readMonthlyPatrolProgress(run.date),
    ]);
    const feed=this.attendanceCorrection?.attendanceFeed?.();
    if(feed && live.correctionWatch){
      const changed=live.correctionWatch.points.filter(point=>feed.journal.punches(targetFor(feed.org,point))
        .some(p=>Number(p.received)>=live.correctionWatch!.from&&!p.replay));
      if(changed.length){
        const details=await this.dingTalkClient.listAttendanceDetails({
          start:run.date+' 00:00:00',end:localTime(Date.now()),userIds:[...new Set(changed.map(p=>p.userId))]});
        const confirmed=changed.flatMap(point=>verifyPoint(point,details)??[]);
        cardSections=updatedSections(cardSections,confirmed);
        if(confirmed.length)live.fetchedAt=formatShanghaiMinute(new Date());
      }
    }
    const followUp =
      typeof (
        this.patrolService as DailyOperationsPatrolService & {
          prepareMorningFollowUps?: DailyOperationsPatrolService['prepareMorningFollowUps'];
        }
      ).prepareMorningFollowUps === 'function'
        ? await withAttendanceFailureReason('异常跟进记录同步失败', () =>
            this.patrolService!.prepareMorningFollowUps({
              patrol,
              sections: cardSections,
              detectedAt: new Date().toISOString(),
            }),
          )
        : { recordIds: [], followUpCardId: undefined };
    const alarmDetailsUrl = new URL(buildAttendancePageUrl('/alarm-tag-anomalies'));
    alarmDetailsUrl.searchParams.set('date', archiveDate);
    const briefInput:AttendanceMorningBriefInput = {
      reportDate: run.date,
      fetchedAt:
        rechecked.fetchedAt > live.fetchedAt ? rechecked.fetchedAt : live.fetchedAt,
      sections: cardSections,
      archiveRecheckUnresolved: rechecked.archiveRecheckUnresolved,
      scheduleUrl,
      dashboardUrl: buildAttendancePageUrl('/today-operations-panorama'),
      patrol,
      monthlyProgress,
      monthlyProgressLinks: {
        monthlyOperations: buildAttendancePageUrl('/monthly-operations'),
        training: buildAttendancePageUrl('/campus-training-dashboard'),
      },
      archiveRecordCount: summary.archiveRecordCount,
      followUpCardId: followUp.followUpCardId,
      alarmTagAnomalies: alarmDashboard?.sourceStatus === 'fresh' ? {
        date: archiveDate,
        count: alarmDashboard.summary.tagAnomalyTotal,
        detailsUrl: alarmDetailsUrl.toString(),
      } : undefined,
      alarmTagsUnavailable: !alarmDashboard || alarmDashboard.sourceStatus !== 'fresh',
    };
    const card=buildAttendanceMorningBrief(briefInput);
    const messageId=await withAttendanceFailureReason('09:35 群卡片发送失败', () =>
      this.patrolService!.sendMorningBriefCard(
        card,
        run.date,
        MORNING_BRIEF_DELIVERY_IDENTITY,
        followUp.followUpCardId,
      ),
    );
    if(live.correctionWatch && messageId){
      live.correctionWatch.brief={messageId,input:briefInput};
      this.persistWatch(live.correctionWatch);
    }
    this.markCompleted(deliveryKey);
    this.logger.log(
      `09:35 考勤与巡视简报群发完成：date=${run.date}, archiveDate=${archiveDate}, deliveries=1`,
    );
    return { reportDate: run.date, archiveDate, sent: 1 };
  }

  private async recheckMorningArchive(
    run: AttendanceAutomationRun & { task: 'morning-off-duty-check' },
    summary: ArchivedAttendanceSummary,
  ): Promise<ArchivedAttendanceSummary & { archiveRecheckUnresolved: number }> {
    const candidates = new Map(summary.anomalies.filter(item =>
      (item.reason === '未打卡' || item.reason === '未查询到有效打卡') &&
      (!isNightShift(item.shiftLabel) || item.direction === 'OnDuty'),
    ).map(item => [item.key, item]));
    const targets = (summary.recheckTargets || []).filter(target =>
      target.businessDate === summary.businessDate && candidates.has(target.expectation.key) && target.userId,
    );
    const normal = [...summary.normal];
    const anomalies = summary.anomalies.filter(item => !candidates.has(item.key));
    let fetchedAt = summary.fetchedAt;
    if (targets.length) {
      try {
        const query = buildLiveAttendanceWindow(run.task, run.date);
        const morning = this.readSnapshot(run, query, 'details');
        const directory = morning?.users || await this.dingTalkClient.listAllUsers();
        const usersByName = new Map<string, Set<string>>();
        for (const user of directory) {
          const name = normalizeName(user.name);
          if (!name || !user.userId) continue;
          const ids = usersByName.get(name) || new Set<string>();
          ids.add(user.userId);
          usersByName.set(name, ids);
        }
        const verifiedTargets = targets.filter(target => {
          const ids = usersByName.get(normalizeName(target.expectation.name));
          return ids?.size === 1 && ids.has(target.userId) && target.expectation.expectedAt.slice(0, 10) === summary.businessDate;
        });
        if (!verifiedTargets.length) return { ...summary, fetchedAt, anomalies, normal, archiveRecheckUnresolved: candidates.size };
        const snapshot = await this.loadOrCaptureRepairSnapshot(run.date, summary.businessDate, verifiedTargets, {
          notBefore: new Date(Math.max(run.scheduledAt.getTime(), Date.now() - 60_000)),
          keepPunchesOnCorrectionFailure: true,
        });
        const checkedAt = formatShanghaiMinute(new Date(snapshot.capturedAt));
        if (checkedAt > fetchedAt) fetchedAt = checkedAt;
        const scheduled = [...summary.normal, ...summary.anomalies];
        for (const target of verifiedTargets) {
          const original = candidates.get(target.expectation.key);
          if (!original) continue;
          const { reason: _reason, ...expectation } = original;
          const result = resolveMorningRecheck(expectation, target.userId, scheduled, snapshot, morning?.details);
          // Incomplete reads or a punch that cannot be assigned must not create a false follow-up.
          if (!result) continue;
          const outcome = classifyAttendanceExpectations([expectation], [result]);
          normal.push(...outcome.normal);
          anomalies.push(...outcome.anomalies);
          candidates.delete(original.key);
        }
      } catch {
        this.logger.warn(`09:35 昨日疑似缺卡复核数据读取失败：date=${summary.businessDate}, targets=${targets.length}`);
      }
    }
    return { ...summary, fetchedAt, anomalies, normal, archiveRecheckUnresolved: candidates.size };
  }

  private async readMonthlyPatrolProgress(reportDate: string): Promise<MonthlyPatrolProgress> {
    const readGroup = async <T>(label: string, operation: () => Promise<T> | undefined, fallback: T) => {
      try {
        return await operation() ?? fallback;
      } catch {
        this.logger.warn(`${label}数据待核对：date=${reportDate}`);
        return fallback;
      }
    };
    const unavailable = unavailableMonthlyPatrolProgress();
    const month = reportDate.slice(0, 7);
    const [maintenance, training, assessment, stocktake] = await Promise.all([
      readGroup('月度维护', () => this.monthlyMaintenance?.getMonthlyPatrolProgress(reportDate),
        { maintenance: unavailable, unplanned: unavailable }),
      readMonthlyPatrolSource(
        () => this.trainingDashboardService?.getMonthlyPatrolProgress(month, true),
        () => this.logger.warn(`月度培训数据待核对：date=${reportDate}`),
      ),
      readGroup('风险排查和演练', () => this.monthlyAssessment?.getMonthlyPatrolProgress(reportDate),
        { risk: unavailable, drill: unavailable }),
      readMonthlyPatrolSource(
        () => this.monthlyStocktake?.getMonthlyPatrolProgress(month),
        () => this.logger.warn(`月度盘点数据待核对：date=${reportDate}`),
      ),
    ]);
    return { ...maintenance, training, ...assessment, stocktake };
  }

  private async readMorningAlarmDashboard(date: string) {
    if (!this.alarmService) return null;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        this.alarmService.getDashboard({ date, metric: 'tagAnomaly', pageSize: '1' }),
        new Promise<never>((_, reject) => {
          timeout = setTimeout(() => reject(new Error('告警读取超时')), 8_000);
        }),
      ]);
    } catch (error) {
      this.logger.warn(`昨日告警打标读取失败，不阻断巡视简报：${error instanceof Error ? error.message : '未知错误'}`);
      return null;
    } finally {
      if (timeout) clearTimeout(timeout);
    }
  }

  private async loadOrCaptureRepairSnapshot(
    runDate: string,
    businessDate: string,
    targets: readonly ArchivedAttendanceRecheckTarget[],
    options?: { notBefore: Date; keepPunchesOnCorrectionFailure: boolean },
  ): Promise<AttendanceRepairSnapshot> {
    const targetKeys = targets
      .map((target) => target.expectation.key)
      .sort((left, right) => left.localeCompare(right));
    const query = {
      start: `${businessDate} 00:00:00`,
      end: `${businessDate} 23:59:59`,
    };
    const snapshotPath = this.repairSnapshotPath(
      runDate,
      businessDate,
      options ? ['morning-brief', ...targetKeys] : targetKeys,
    );
    const users = [...new Map(targets.map(target => [target.userId, { userId: target.userId, name: target.expectation.name }])).values()];
    if (existsSync(snapshotPath)) {
      try {
        const parsed = JSON.parse(
          readFileSync(snapshotPath, 'utf8'),
        ) as Partial<AttendanceRepairSnapshot>;
        if (
          parsed.version === 1 &&
          parsed.runDate === runDate &&
          parsed.businessDate === businessDate &&
          (!options || Date.parse(parsed.capturedAt || '') >= options.notBefore.getTime()) &&
          parsed.query?.start === query.start &&
          parsed.query?.end === query.end &&
          JSON.stringify(parsed.targetKeys) === JSON.stringify(targetKeys) &&
          (!options || (parsed.morningResultsComplete === true && parsed.morningCorrectionsComplete === true &&
            Array.isArray(parsed.morningDetails) && Array.isArray(parsed.morningDetailsCheckedUsers))) &&
          Array.isArray(parsed.users) &&
          users.length === parsed.users.length && users.every(user => parsed.users!.some(saved => saved.userId === user.userId && saved.name === user.name)) &&
          Array.isArray(parsed.results) &&
          Array.isArray(parsed.corrections)
        ) {
          return parsed as AttendanceRepairSnapshot;
        }
      } catch {
        // Invalid snapshots are replaced atomically below.
      }
    }

    let morningResultsComplete = true;
    const results = await this.dingTalkClient.listAttendanceResults({
      ...query,
      userIds: users.map((user) => user.userId),
    }).catch(error => {
      if (!options) throw error;
      morningResultsComplete = false;
      this.logger.warn(`09:35 昨日考勤汇总读取失败：date=${businessDate}, users=${users.length}`);
      return [];
    });
    if (options && results.some(record => !record.userId)) morningResultsComplete = false;
    const correctionIds = (options ? results.filter(record => targets.some(target =>
      isExactMorningPunch(target.expectation, target.userId, record))) : results)
      .map(record => record.procInstId || '').filter(Boolean);
    let correctionsComplete = true;
    const correctionRead = correctionIds.length || !options
      ? this.dingTalkClient.getCorrectionApprovalsByInstanceIds(correctionIds).catch(error => {
          if (!options?.keepPunchesOnCorrectionFailure) throw error;
          correctionsComplete = false;
          return [];
        })
      : Promise.resolve([]);
    const detailUserIds = options ? [...new Set(targets.filter(({ expectation, userId }) => {
      const punch = matchMorningRecheckTarget(expectation, userId, results, []);
      return !punch?.userCheckTime;
    }).map(target => target.userId))] : [];
    const detailRead = !options || !detailUserIds.length ? Promise.resolve(options ? [] : undefined)
      : this.dingTalkClient.listAttendanceDetails({ ...query, userIds: detailUserIds })
        .then(rows => rows.map(toMorningPunchDetail))
        .catch(() => {
          this.logger.warn(`09:35 昨日打卡明细读取失败：date=${businessDate}, users=${detailUserIds.length}`);
          return undefined;
        });
    const [corrections, morningDetails] = await Promise.all([correctionRead, detailRead]);
    const snapshot: AttendanceRepairSnapshot = {
      version: 1,
      runDate,
      businessDate,
      capturedAt: new Date().toISOString(),
      query,
      targetKeys,
      users,
      results,
      corrections,
      ...(options ? { morningDetails, morningDetailsCheckedUsers: morningDetails ? detailUserIds : [],
        morningResultsComplete, morningCorrectionsComplete: correctionsComplete } : {}),
    };
    if (options && (!morningResultsComplete || !morningDetails || !correctionsComplete)) return snapshot;
    mkdirSync(dirname(snapshotPath), { recursive: true });
    const temporaryPath = `${snapshotPath}.${process.pid}.${Date.now()}.tmp`;
    try {
      writeFileSync(
        temporaryPath,
        `${JSON.stringify(snapshot, null, 2)}\n`,
        'utf8',
      );
      renameSync(temporaryPath, snapshotPath);
    } finally {
      if (existsSync(temporaryPath)) unlinkSync(temporaryPath);
    }
    return snapshot;
  }

  private taskKey(task: AttendanceAutomationTask, date: string): string {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      throw new Error(`考勤自动化任务日期无效：${date}`);
    }
    const version =
      task === 'morning-off-duty-check'
        ? ':v6-group-card-resilience'
        : task === 'evening-off-duty-check'
          ? ':v5-scoped-reconciliation-recovery'
          : task === 'archive-yesterday'
            ? ':v4-late-punch-recovery'
            : '';
    return `${date}:${task}${version}`;
  }

  private async loadOrCaptureSnapshot(
    run: AttendanceAutomationRun,
    query: { start: string; end: string },
    mode: AttendanceAutomationSnapshot['mode'] = 'details',
    expected?: AttendanceExpectation[],feed?: Feed,
  ): Promise<AttendanceAutomationSnapshot> {
    const correctionQuery =
      mode === 'archive'
        ? buildCorrectionDiscoveryWindow(run.scheduledAt)
        : undefined;
    let snapshot = this.readSnapshot(run, query, mode, correctionQuery);
    if (!snapshot) {
      const users = await this.dingTalkClient.listAllUsers();
      const scoped=expected?selectLiveSources(expected,users,feed):undefined;
      const attendanceQuery = {
        ...query,
        userIds: scoped?.userIds ?? users.map((user) => user.userId),
      };
      const [results, details] = await Promise.all([
        mode === 'archive'
          ? this.dingTalkClient.listAttendanceResults(attendanceQuery)
          : Promise.resolve([]),
        !attendanceQuery.userIds.length?Promise.resolve([]):run.task === 'evening-off-duty-check'
          ? this.dingTalkClient.listAttendanceDetails(attendanceQuery, {
              budgetPriority: 'evening-final',
            })
          : this.dingTalkClient.listAttendanceDetails(attendanceQuery),
      ]);
      snapshot = {
        version: 4,
        task: run.task,
        date: run.date,
        mode,
        capturedAt: new Date().toISOString(),
        query,
        ...(correctionQuery ? { correctionQuery } : {}),
        users,
        results,
        details: scoped ? [...details,...scoped.confirmed] : details,
        corrections: [],
      };
      this.writeSnapshot(run, snapshot);
    }
    if (mode !== 'archive' || !correctionQuery) return snapshot;
    const discovered =
      await this.dingTalkClient.listCorrectionApprovals(correctionQuery);
    const discoveredIds = new Set(
      discovered.map((item) => item.processInstanceId).filter(Boolean),
    );
    const directIds = snapshot.results
      .map((record) => record.procInstId || '')
      .filter((id) => id && !discoveredIds.has(id));
    const direct =
      await this.dingTalkClient.getCorrectionApprovalsByInstanceIds(directIds);
    return {
      ...snapshot,
      corrections: mergeCorrectionApprovals(discovered, direct),
    };
  }

  private readSnapshot(
    run: AttendanceAutomationRun,
    expectedQuery?: { start: string; end: string },
    expectedMode?: AttendanceAutomationSnapshot['mode'],
    expectedCorrectionQuery?: { start: string; end: string },
  ): AttendanceAutomationSnapshot | null {
    const snapshotPath = this.snapshotPath(run);
    if (!existsSync(snapshotPath)) return null;
    try {
      const parsed = JSON.parse(
        readFileSync(snapshotPath, 'utf8'),
      ) as Partial<AttendanceAutomationSnapshot>;
      if (
        parsed.version !== 4 ||
        parsed.task !== run.task ||
        parsed.date !== run.date ||
        !parsed.mode ||
        !parsed.query ||
        !Array.isArray(parsed.users) ||
        !Array.isArray(parsed.results) ||
        !Array.isArray(parsed.details) ||
        !Array.isArray(parsed.corrections) ||
        (expectedMode && parsed.mode !== expectedMode) ||
        (expectedCorrectionQuery &&
          (parsed.correctionQuery?.start !== expectedCorrectionQuery.start ||
            parsed.correctionQuery?.end !== expectedCorrectionQuery.end)) ||
        (expectedQuery &&
          (parsed.query.start !== expectedQuery.start ||
            parsed.query.end !== expectedQuery.end))
      ) {
        return null;
      }
      return parsed as AttendanceAutomationSnapshot;
    } catch {
      return null;
    }
  }

  private writeSnapshot(
    run: AttendanceAutomationRun,
    snapshot: AttendanceAutomationSnapshot,
  ): void {
    const snapshotPath = this.snapshotPath(run);
    mkdirSync(dirname(snapshotPath), { recursive: true });
    const tempPath = `${snapshotPath}.${process.pid}.${Date.now()}.tmp`;
    try {
      writeFileSync(tempPath, `${JSON.stringify(snapshot, null, 2)}\n`, 'utf8');
      renameSync(tempPath, snapshotPath);
    } finally {
      if (existsSync(tempPath)) unlinkSync(tempPath);
    }
  }

  private queueCorrectionJob(
    run: AttendanceAutomationRun,
    error: AttendanceAutomationFailure,
    corrections?: DingTalkCorrectionApproval[],
    retryImmediately = false,
    evidenceOnly = false,
  ): void {
    const existing = this.readCorrectionJob(run.task, run.date);
    const query = buildCorrectionDiscoveryWindow(run.scheduledAt);
    this.writeCorrectionJob({
      version: 1,
      task: run.task,
      date: run.date,
      scheduledAt: run.scheduledAt.toISOString(),
      query,
      stage: corrections ? 'fetched' : 'pending',
      ...(corrections ? { corrections } : {}),
      ...(evidenceOnly ? { evidenceOnly: true } : {}),
      failureReason: retryImmediately
        ? undefined
        : publicAttendanceFailureReason(error),
      failureDetail: retryImmediately
        ? undefined
        : safeAttendanceErrorMessage(error),
      alertedAt:
        existing?.stage === 'completed' ? undefined : existing?.alertedAt,
      attemptCount: retryImmediately ? existing?.attemptCount || 0 : 1,
      nextRetryAt: retryImmediately
        ? new Date().toISOString()
        : correctionRetryAt(error, new Date()).toISOString(),
      ...(existing?.stage === 'fetched' && !corrections
        ? { stage: 'fetched' as const, corrections: existing.corrections }
        : {}),
    });
  }

  private queueAttendanceArchiveJob(
    run: AttendanceAutomationRun,
    input: AttendanceArchiveJob['input'],
    error: AttendanceAutomationFailure,
    retryImmediately = false,
  ): void {
    const existing = this.readAttendanceArchiveJob(run.task, run.date);
    if (existing && JSON.stringify(existing.input) === JSON.stringify(input)) return;
    this.writeAttendanceArchiveJob({
      version: 1,
      task: run.task,
      date: run.date,
      scheduledAt: run.scheduledAt.toISOString(),
      stage: 'pending',
      input: {
        businessDate: input.businessDate,
        users: [...input.users],
        results: [...input.results],
        details: [...input.details],
      },
      failureReason: retryImmediately
        ? undefined
        : publicAttendanceFailureReason(error),
      failureDetail: retryImmediately
        ? undefined
        : safeAttendanceErrorMessage(error),
      alertedAt:
        existing?.stage === 'completed' ? undefined : existing?.alertedAt,
      attemptCount: retryImmediately ? existing?.attemptCount || 0 : 1,
      nextRetryAt: retryImmediately
        ? new Date().toISOString()
        : attendanceArchiveRetryAt(new Date()).toISOString(),
    });
  }

  async notifyPendingSyncFailures(): Promise<void> {
    if (this.syncFailureAlertRecovery) return this.syncFailureAlertRecovery;
    const recovery = this.deliverPendingSyncFailureAlerts();
    this.syncFailureAlertRecovery = recovery;
    try {
      await recovery;
    } finally {
      if (this.syncFailureAlertRecovery === recovery) {
        this.syncFailureAlertRecovery = null;
      }
    }
  }

  private async deliverPendingSyncFailureAlerts(): Promise<void> {
    const pending = [
      ...this.readAttendanceArchiveJobs().map((job) => ({
        stage: 'archive' as const,
        job,
      })),
      ...this.readCorrectionJobs().map((job) => ({
        stage: 'correction' as const,
        job,
      })),
    ];
    for (const { stage, job } of pending) {
      if (job.stage === 'completed' || !job.failureDetail || job.alertedAt) {
        continue;
      }
      try {
        await this.feishuGateway.sendSyncFailureAlert({
          task: job.task,
          date: job.date,
          stage,
          detail: job.failureDetail,
        });
        if (stage === 'archive') {
          const current = this.readAttendanceArchiveJob(job.task, job.date);
          if (current && current.stage !== 'completed' && !current.alertedAt) {
            this.writeAttendanceArchiveJob({
              ...current,
              alertedAt: new Date().toISOString(),
            });
          }
        } else {
          const current = this.readCorrectionJob(job.task, job.date);
          if (current && current.stage !== 'completed' && !current.alertedAt) {
            this.writeCorrectionJob({
              ...current,
              alertedAt: new Date().toISOString(),
            });
          }
        }
      } catch (error) {
        this.logger.error(
          `考勤同步故障私信发送失败：task=${job.task}, date=${job.date}, stage=${stage}, error=${safeAttendanceErrorMessage(error)}`,
        );
      }
    }
  }

  async recoverPendingAttendanceArchives(now = new Date()): Promise<void> {
    if (this.archiveRecovery) return this.archiveRecovery;
    const recovery = this.recoverAttendanceArchiveJobs(now);
    this.archiveRecovery = recovery;
    try {
      await recovery;
    } finally {
      if (this.archiveRecovery === recovery) this.archiveRecovery = null;
    }
  }

  async reconcileApprovedLeaveAnomalies(now = new Date()): Promise<number> {
    const approvedLeave = await this.feishuGateway.readApprovedAttendanceLeave();
    if (approvedLeave.length === 0) return 0;
    const today = getShanghaiDateKey(now);
    const removed = await this.feishuGateway.reconcileApprovedLeaveMissingPunches(
      [today, shiftDate(today, -1)],
      approvedLeave,
    );
    if (removed > 0) {
      this.logger.log(`已审批请假缺卡误报归档收口：${removed} 条`);
    }
    return removed;
  }

  private async recoverAttendanceArchiveJobs(now: Date): Promise<void> {
    for (const queued of this.readAttendanceArchiveJobs()) {
      if (queued.stage === 'completed') continue;
      if (Date.parse(queued.nextRetryAt || '') > now.getTime()) continue;
      const claimKey = `attendance-archive:${queued.date}:${queued.task}`;
      const claimId = this.claimTask(claimKey);
      if (!claimId) continue;
      let attemptedInput: AttendanceArchiveJob['input'] | undefined;
      try {
        const job = this.readAttendanceArchiveJob(queued.task, queued.date);
        if (!job || job.stage === 'completed') continue;
        attemptedInput = job.input;
        await withAttendanceFailureReason('飞书考勤多维表同步失败', () =>
          this.feishuGateway.archiveAttendance(job.input),
        );
        this.completeAttendanceArchiveJob(job.task, job.date, job.input);
        this.logger.log(
          `飞书考勤多维表后台同步完成：task=${job.task}, date=${job.date}`,
        );
      } catch (error) {
        const job = this.readAttendanceArchiveJob(queued.task, queued.date);
        if (job && job.stage !== 'completed' && JSON.stringify(job.input) === JSON.stringify(attemptedInput)) {
          this.writeAttendanceArchiveJob({
            ...job,
            failureReason: publicAttendanceFailureReason(error),
            failureDetail: safeAttendanceErrorMessage(error),
            attemptCount: (job.attemptCount || 0) + 1,
            nextRetryAt: attendanceArchiveRetryAt(now).toISOString(),
          });
        }
        this.logger.error(
          `飞书考勤多维表后台同步失败：task=${queued.task}, date=${queued.date}, error=${safeAttendanceErrorMessage(error)}`,
        );
      } finally {
        this.releaseClaim(claimKey, claimId);
      }
    }
  }

  private completeAttendanceArchiveJob(
    task: AttendanceAutomationTask,
    date: string,
    expectedInput?: AttendanceArchiveJob['input'],
  ): void {
    const job = this.readAttendanceArchiveJob(task, date);
    if (!job || job.stage === 'completed') return;
    if (expectedInput && JSON.stringify(job.input) !== JSON.stringify(expectedInput)) return;
    this.writeAttendanceArchiveJob({
      ...job,
      stage: 'completed',
      completedAt: new Date().toISOString(),
      failureReason: undefined,
      nextRetryAt: undefined,
    });
  }

  private readAttendanceArchiveJobs(): AttendanceArchiveJob[] {
    const directory = join(
      dirname(this.statePath()),
      'attendance-archive-jobs',
    );
    if (!existsSync(directory)) return [];
    return readdirSync(directory)
      .filter((name) =>
        /^\d{4}-\d{2}-\d{2}-(archive-yesterday|morning-on-duty-reminder|morning-off-duty-check|evening-on-duty-reminder|evening-off-duty-check)\.json$/u.test(
          name,
        ),
      )
      .map((name) => {
        const parsed = JSON.parse(
          readFileSync(join(directory, name), 'utf8'),
        ) as AttendanceArchiveJob;
        if (
          parsed.version !== 1 ||
          typeof parsed.date !== 'string' ||
          typeof parsed.task !== 'string' ||
          !['pending', 'completed'].includes(parsed.stage) ||
          !parsed.input ||
          typeof parsed.input.businessDate !== 'string' ||
          !Array.isArray(parsed.input.users) ||
          !Array.isArray(parsed.input.results) ||
          !Array.isArray(parsed.input.details)
        ) {
          throw new Error(`考勤归档待办损坏：${name}`);
        }
        return parsed;
      });
  }

  private readAttendanceArchiveJob(
    task: AttendanceAutomationTask,
    date: string,
  ): AttendanceArchiveJob | null {
    const path = this.attendanceArchiveJobPath(task, date);
    if (!existsSync(path)) return null;
    const parsed = JSON.parse(
      readFileSync(path, 'utf8'),
    ) as AttendanceArchiveJob;
    if (
      parsed.version !== 1 ||
      parsed.task !== task ||
      parsed.date !== date ||
      !parsed.input
    ) {
      throw new Error(`考勤归档待办损坏：${date}:${task}`);
    }
    return parsed;
  }

  private writeAttendanceArchiveJob(job: AttendanceArchiveJob): void {
    const path = this.attendanceArchiveJobPath(job.task, job.date);
    mkdirSync(dirname(path), { recursive: true });
    const tempPath = `${path}.${process.pid}.${Date.now()}.tmp`;
    try {
      writeFileSync(tempPath, `${JSON.stringify(job, null, 2)}\n`, 'utf8');
      renameSync(tempPath, path);
    } finally {
      if (existsSync(tempPath)) unlinkSync(tempPath);
    }
  }

  private attendanceArchiveJobPath(
    task: AttendanceAutomationTask,
    date: string,
  ): string {
    return join(
      dirname(this.statePath()),
      'attendance-archive-jobs',
      `${date}-${task}.json`,
    );
  }

  async recoverPendingCorrections(now = new Date()): Promise<void> {
    if (this.correctionRecovery) return this.correctionRecovery;
    const recovery = this.recoverCorrectionJobs(now);
    this.correctionRecovery = recovery;
    try {
      await recovery;
    } finally {
      if (this.correctionRecovery === recovery) this.correctionRecovery = null;
    }
  }

  private async recoverCorrectionJobs(now: Date): Promise<void> {
    let attempted = 0;
    const queuedJobs = this.readCorrectionJobs().sort((left, right) => right.date.localeCompare(left.date) || left.task.localeCompare(right.task));
    for (const queued of queuedJobs) {
      if (attempted >= 3) break;
      if (queued.stage === 'completed') continue;
      if (Date.parse(queued.nextRetryAt || '') > now.getTime()) continue;
      const claimKey = `correction:${queued.date}:${queued.task}`;
      const claimId = this.claimTask(claimKey);
      if (!claimId) continue;
      try {
        let job = this.readCorrectionJob(queued.task, queued.date);
        if (!job || job.stage === 'completed') continue;
        // Rechecking corrections requires the base attendance rows to exist.
        if (this.readAttendanceArchiveJob(job.task, job.date)?.stage === 'pending') continue;
        attempted += 1;
        if (job.stage === 'pending') {
          const corrections = await withAttendanceFailureReason(
            '钉钉补卡审批查询失败',
            () => this.dingTalkClient.listCorrectionApprovals(job!.query),
          );
          job = { ...job, stage: 'fetched', corrections };
          this.writeCorrectionJob(job);
        }
        if (job.corrections?.length) {
          const run: AttendanceAutomationRun = {
            task: job.task,
            date: job.date,
            scheduledAt: new Date(job.scheduledAt),
          };
          const snapshot = this.readSnapshot(run);
          await withAttendanceFailureReason(
            '补卡记录及举证同步失败',
            async () => {
              if (!snapshot) {
                throw new Error('补卡待办缺少已保存的考勤人员快照');
              }
              await this.feishuGateway.archiveAttendance({
                businessDate: job!.date,
                users: snapshot.users,
                results: [],
                details: [],
                corrections: job!.corrections!,
              });
            },
          );
          if (job.evidenceOnly !== true) {
            await withAttendanceFailureReason('补卡后考勤复核失败', () =>
              this.recheckCorrectedAttendance(job!),
            );
          }
        }
        if (job.evidenceOnly === true) this.completeCorrectionJob(job);
        else this.completeCoveredCorrectionJobs(job.query);
      } catch (error) {
        const job = this.readCorrectionJob(queued.task, queued.date);
        if (job && job.stage !== 'completed') {
          this.writeCorrectionJob({
            ...job,
            failureReason: publicAttendanceFailureReason(error),
            failureDetail: safeAttendanceErrorMessage(error),
            attemptCount: (job.attemptCount || 0) + 1,
            nextRetryAt: correctionRetryAt(error, now).toISOString(),
          });
        }
        this.logger.error(
          `补卡审批后台续跑失败：task=${queued.task}, date=${queued.date}, error=${safeAttendanceErrorMessage(error)}`,
        );
      } finally {
        this.releaseClaim(claimKey, claimId);
      }
    }
  }

  private async recheckCorrectedAttendance(
    job: AttendanceCorrectionJob,
  ): Promise<void> {
    const corrections = job.corrections || [];
    const businessDates = [
      ...new Set(
        corrections
          .map(correctionBusinessDate)
          .filter(
            (date) => /^\d{4}-\d{2}-\d{2}$/u.test(date) && date <= job.date,
          ),
      ),
    ];
    if (businessDates.length === 0) return;
    const targets =
      await this.feishuGateway.readArchivedAttendanceRecheckTargets(
        businessDates,
      );
    for (const businessDate of businessDates) {
      const dateCorrections = corrections.filter(
        (correction) => correctionBusinessDate(correction) === businessDate,
      );
      const correctedUsers = new Set(
        dateCorrections.map((correction) => correction.userId).filter(Boolean),
      );
      const dateTargets = targets.filter(
        (target) =>
          target.businessDate === businessDate &&
          correctedUsers.has(target.userId),
      );
      if (dateTargets.length === 0) continue;
      await this.recheckArchivedAnomalies(
        job.date,
        businessDate,
        dateTargets,
        dateCorrections,
      );
    }
  }

  private completeCoveredCorrectionJobs(query: {
    start: string;
    end: string;
  }): void {
    for (const job of this.readCorrectionJobs()) {
      if (
        job.stage !== 'completed' &&
        job.query.start >= query.start &&
        job.query.end <= query.end
      ) {
        this.completeCorrectionJob(job);
      }
    }
  }

  private completeCorrectionJob(job: AttendanceCorrectionJob): void {
    this.writeCorrectionJob({
      ...job,
      stage: 'completed',
      completedAt: new Date().toISOString(),
      failureReason: undefined,
      nextRetryAt: undefined,
    });
  }

  private readCorrectionJobs(): AttendanceCorrectionJob[] {
    const directory = join(
      dirname(this.statePath()),
      'attendance-correction-jobs',
    );
    if (!existsSync(directory)) return [];
    return readdirSync(directory)
      .filter((name) =>
        /^\d{4}-\d{2}-\d{2}-(archive-yesterday|morning-on-duty-reminder|morning-off-duty-check|evening-on-duty-reminder|evening-off-duty-check)\.json$/u.test(
          name,
        ),
      )
      .map((name) => {
        const parsed = JSON.parse(
          readFileSync(join(directory, name), 'utf8'),
        ) as AttendanceCorrectionJob;
        if (
          parsed.version !== 1 ||
          typeof parsed.date !== 'string' ||
          typeof parsed.task !== 'string' ||
          !parsed.query?.start ||
          !parsed.query?.end ||
          !['pending', 'fetched', 'completed'].includes(parsed.stage)
        ) {
          throw new Error(`补卡待办损坏：${name}`);
        }
        return parsed;
      });
  }

  private readCorrectionJob(
    task: AttendanceAutomationTask,
    date: string,
  ): AttendanceCorrectionJob | null {
    const path = this.correctionJobPath(task, date);
    if (!existsSync(path)) return null;
    const parsed = JSON.parse(
      readFileSync(path, 'utf8'),
    ) as AttendanceCorrectionJob;
    if (parsed.version !== 1 || parsed.task !== task || parsed.date !== date) {
      throw new Error(`补卡待办损坏：${date}:${task}`);
    }
    return parsed;
  }

  private writeCorrectionJob(job: AttendanceCorrectionJob): void {
    const path = this.correctionJobPath(job.task, job.date);
    mkdirSync(dirname(path), { recursive: true });
    const tempPath = `${path}.${process.pid}.${Date.now()}.tmp`;
    try {
      writeFileSync(tempPath, `${JSON.stringify(job, null, 2)}\n`, 'utf8');
      renameSync(tempPath, path);
    } finally {
      if (existsSync(tempPath)) unlinkSync(tempPath);
    }
  }

  private correctionJobPath(
    task: AttendanceAutomationTask,
    date: string,
  ): string {
    return join(
      dirname(this.statePath()),
      'attendance-correction-jobs',
      `${date}-${task}.json`,
    );
  }

  private claimTask(taskKey: string): string | null {
    const claimPath = this.claimPath(taskKey);
    mkdirSync(dirname(claimPath), { recursive: true });
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const claimId = randomUUID();
      try {
        writeFileSync(
          claimPath,
          `${JSON.stringify({
            taskKey,
            claimId,
            pid: process.pid,
            claimedAt: new Date().toISOString(),
          })}\n`,
          { encoding: 'utf8', flag: 'wx' },
        );
        return claimId;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        if (attempt > 0 || !this.isStaleClaim(claimPath)) return null;
        try {
          unlinkSync(claimPath);
        } catch (unlinkError) {
          if ((unlinkError as NodeJS.ErrnoException).code !== 'ENOENT') {
            return null;
          }
        }
      }
    }
    return null;
  }

  private isStaleClaim(claimPath: string): boolean {
    try {
      const parsed = JSON.parse(readFileSync(claimPath, 'utf8')) as {
        pid?: unknown;
        claimedAt?: unknown;
      };
      const pid = Number(parsed.pid);
      if (Number.isInteger(pid) && pid > 0) {
        if (pid === process.pid) return true;
        try {
          process.kill(pid, 0);
          return false;
        } catch (error) {
          return (error as NodeJS.ErrnoException).code === 'ESRCH';
        }
      }
      const claimedAt = Date.parse(String(parsed.claimedAt || ''));
      return (
        !Number.isFinite(claimedAt) || Date.now() - claimedAt >= 15 * 60 * 1_000
      );
    } catch {
      return true;
    }
  }

  private hasAbandonedRun(taskKey: string, status: AttendanceAutomationRunStatus): false | 'dead-owner' | 'missing-owner' {
    if (this.activeTasks.has(taskKey)) return false;
    try {
      const owner = JSON.parse(readFileSync(this.claimPath(taskKey), 'utf8')) as { pid?: unknown };
      const pid = owner.pid;
      if (typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid <= 0) return false;
      if (pid === process.pid) return false;
      try { process.kill(pid, 0); return false; }
      catch (error) { return (error as NodeJS.ErrnoException).code === 'ESRCH' ? 'dead-owner' : false; }
    } catch (error) {
      // Missing ownership after a grace period is interrupted; unreadable or
      // malformed ownership is uncertain and must not unlock a competing run.
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return false;
      const attemptedAt = Date.parse(status.lastAttemptAt || '');
      // An absent marker is not proof of a dead process. Surface the problem,
      // but never advertise it as safe for automatic recovery.
      return Number.isFinite(attemptedAt) && Date.now() - attemptedAt >= 60_000 ? 'missing-owner' : false;
    }
  }

  private releaseClaim(taskKey: string, claimId: string): void {
    const claimPath = this.claimPath(taskKey);
    try {
      const parsed = JSON.parse(readFileSync(claimPath, 'utf8')) as {
        claimId?: unknown;
      };
      if (parsed.claimId === claimId) unlinkSync(claimPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        this.logger.warn(
          `清理考勤任务占用标记失败：task=${taskKey}, error=${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
    }
  }

  private snapshotPath(run: AttendanceAutomationRun): string {
    return join(
      dirname(this.statePath()),
      'dingtalk-attendance-snapshots',
      `${run.date}-${run.task}.json`,
    );
  }

  private repairSnapshotPath(
    runDate: string,
    businessDate: string,
    targetKeys: readonly string[],
  ): string {
    const targetHash = createHash('sha256')
      .update(targetKeys.join('\n'))
      .digest('hex')
      .slice(0, 16);
    return join(
      dirname(this.statePath()),
      'dingtalk-attendance-repair-snapshots',
      `${runDate}-${businessDate}-${targetHash}.json`,
    );
  }

  private claimPath(taskKey: string): string {
    const key = createHash('sha256').update(taskKey).digest('hex');
    return join(
      dirname(this.statePath()),
      'attendance-automation-claims',
      `${key}.json`,
    );
  }

  private readState(): AttendanceAutomationTaskState {
    const statePath = this.statePath();
    if (!existsSync(statePath)) {
      return { version: 1, completed: {}, runs: {} };
    }
    try {
      const parsed = JSON.parse(
        readFileSync(statePath, 'utf8'),
      ) as Partial<AttendanceAutomationTaskState>;
      if (parsed.version === 1 && parsed.completed) {
        return {
          version: 1,
          completed: parsed.completed,
          runs: parsed.runs || {},
          manualRetries: parsed.manualRetries || {},
        };
      }
    } catch (error) {
      this.logger.warn(
        `读取考勤自动化任务台账失败，将按幂等键重试：${error instanceof Error ? error.message : String(error)}`,
      );
    }
    return { version: 1, completed: {}, runs: {} };
  }

  private markRunning(
    taskKey: string,
    run: AttendanceAutomationRun,
    maxAttemptsOverride?: number,
  ): string {
    const state = this.readState();
    const attemptedAt = new Date().toISOString();
    const previous = state.runs[taskKey];
    const policy = attendanceRetryPolicy(run.task);
    const executionId = randomUUID();
    state.runs[taskKey] = {
      state: 'running',
      executionId,
      task: run.task,
      date: run.date,
      scheduledAt: run.scheduledAt.toISOString(),
      firstAttemptAt: previous?.firstAttemptAt || attemptedAt,
      lastAttemptAt: attemptedAt,
      attemptCount: Math.max(0, previous?.attemptCount || 0) + 1,
      maxAttempts: maxAttemptsOverride || policy.maxAttempts,
      retryCutoffAt: new Date(
        Date.parse(previous?.firstAttemptAt || attemptedAt) + policy.windowMs,
      ).toISOString(),
    };
    this.writeState(state);
    return executionId;
  }

  private markFailed(
    taskKey: string,
    run: AttendanceAutomationRun,
    error: unknown,
  ): void {
    const state = this.readState();
    const failedAt = new Date().toISOString();
    const previous = state.runs[taskKey];
    const policy = attendanceRetryPolicy(run.task);
    const firstAttemptAt = previous?.firstAttemptAt || failedAt;
    const attemptCount = Math.max(1, previous?.attemptCount || 1);
    const maxAttempts = Math.max(
      1,
      previous?.maxAttempts || policy.maxAttempts,
    );
    const retryCutoffAt = new Date(
      Date.parse(firstAttemptAt) + policy.windowMs,
    ).toISOString();
    const nextRetryAt = new Date(
      Date.parse(failedAt) + policy.delayMs,
    ).toISOString();
    const finalFailure =
      !isFinalAttendanceTask(run.task) ||
      attemptCount >= maxAttempts ||
      Date.parse(nextRetryAt) > Date.parse(retryCutoffAt);
    state.runs[taskKey] = {
      state: 'failed',
      executionId: previous ? attendanceExecutionId(previous) : randomUUID(),
      task: run.task,
      date: run.date,
      scheduledAt: run.scheduledAt.toISOString(),
      firstAttemptAt,
      lastAttemptAt: previous?.lastAttemptAt || failedAt,
      attemptCount,
      maxAttempts,
      failedAt,
      failureReason: publicAttendanceFailureReason(error),
      failureScope: publicAttendanceFailureScope(error),
      retryCutoffAt,
      ...(finalFailure ? {} : { nextRetryAt }),
      finalFailure,
    };
    this.finishManualRetryEntries(state, taskKey, state.runs[taskKey]);
    this.writeState(state);
  }

  private markCompleted(
    taskKey: string,
    run?: AttendanceAutomationRun,
    result?: unknown,
  ): void {
    const state = this.readState();
    const completedAt = new Date().toISOString();
    const correctionSyncFailure =
      result && typeof result === 'object' && 'correctionSyncFailure' in result
        ? result.correctionSyncFailure
        : undefined;
    const archiveFailure =
      result && typeof result === 'object' && 'archiveFailure' in result
        ? result.archiveFailure
        : undefined;
    state.completed[taskKey] = { completedAt };
    if (run) {
      const previous = state.runs[taskKey];
      state.runs[taskKey] = {
        state: 'completed',
        executionId: previous ? attendanceExecutionId(previous) : randomUUID(),
        task: run.task,
        date: run.date,
        scheduledAt: run.scheduledAt.toISOString(),
        ...(previous?.firstAttemptAt
          ? { firstAttemptAt: previous.firstAttemptAt }
          : {}),
        lastAttemptAt: previous?.lastAttemptAt || completedAt,
        ...(previous?.attemptCount
          ? { attemptCount: previous.attemptCount }
          : {}),
        ...(previous?.maxAttempts ? { maxAttempts: previous.maxAttempts } : {}),
        completedAt,
        ...(archiveFailure instanceof AttendanceAutomationFailure
          ? {
              archiveSyncFailureReason:
                publicAttendanceFailureReason(archiveFailure),
            }
          : {}),
        ...(correctionSyncFailure instanceof AttendanceAutomationFailure
          ? {
              correctionSyncFailureReason: publicAttendanceFailureReason(
                correctionSyncFailure,
              ),
            }
          : {}),
      };
      this.finishManualRetryEntries(state, taskKey, state.runs[taskKey]);
    }
    this.writeState(state);
  }

  private finishManualRetryEntries(state: AttendanceAutomationTaskState, taskKey: string, result: AttendanceAutomationRunStatus): void {
    for (const entry of Object.values(state.manualRetries || {})) {
      if (entry.taskKey === taskKey && entry.executionId && entry.executionId === result.executionId) entry.state = result.state;
    }
  }

  private writeState(state: AttendanceAutomationTaskState): void {
    const statePath = this.statePath();
    mkdirSync(dirname(statePath), { recursive: true });
    const tempPath = `${statePath}.${process.pid}.${Date.now()}.tmp`;
    try {
      writeFileSync(tempPath, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
      renameSync(tempPath, statePath);
    } finally {
      if (existsSync(tempPath)) unlinkSync(tempPath);
    }
  }

  private statePath(): string {
    return resolveDutyDailyReportStateFilePath({
      fileName: 'attendance-automation-task-state.json',
      explicitPath: process.env.ATTENDANCE_AUTOMATION_STATE_PATH,
      configuredDirectory:
        process.env.ATTENDANCE_AUTOMATION_STATE_DIR ||
        process.env.DUTY_DAILY_REPORT_STATE_DIR,
    });
  }
}

const ATTENDANCE_MANUAL_RETRY_LEDGER_LIMIT = 100;

function attendanceExecutionId(status: Pick<AttendanceAutomationRunStatus, 'task' | 'date' | 'scheduledAt' | 'lastAttemptAt' | 'executionId'>): string | undefined {
  if (typeof status.executionId === 'string' && status.executionId.trim() && status.executionId.length <= 200) return status.executionId;
  // Read-only identity for pre-upgrade runs; it stays stable across completion
  // because lastAttemptAt is preserved. It never starts or rewrites a run.
  if (!status.lastAttemptAt) return undefined;
  return 'legacy-' + createHash('sha256').update(JSON.stringify([status.task, status.date, status.scheduledAt, status.lastAttemptAt])).digest('hex');
}

function isValidAttendanceManualMutationId(value: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._:-]{11,127}$/u.test(value);
}

function pruneAttendanceManualRetries(
  entries: Record<string, AttendanceManualRetryLedgerEntry>,
): Record<string, AttendanceManualRetryLedgerEntry> {
  return Object.fromEntries(
    Object.entries(entries)
      .sort((left, right) =>
        left[1].requestedAt.localeCompare(right[1].requestedAt),
      )
      .slice(-ATTENDANCE_MANUAL_RETRY_LEDGER_LIMIT),
  );
}

function buildAttendancePageUrl(pathname: string): string {
  const rawPublicBaseUrl = readEnv('PUBLIC_BASE_URL');
  let url: URL;
  try {
    url = new URL(rawPublicBaseUrl);
  } catch {
    throw new Error('考勤卡片链接生成失败：PUBLIC_BASE_URL 配置无效');
  }
  if (
    url.protocol !== 'https:' ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    throw new Error(
      '考勤卡片链接生成失败：PUBLIC_BASE_URL 必须是无凭据 HTTPS 地址',
    );
  }
  const clientBasePath = normalizeClientBasePath(readEnv('CLIENT_BASE_PATH'));
  const publicBasePath = url.pathname.replace(/^\/+|\/+$/g, '');
  url.pathname = `/${[
    publicBasePath,
    clientBasePath.replace(/^\/+|\/+$/g, ''),
    pathname.replace(/^\/+|\/+$/g, ''),
  ]
    .filter(Boolean)
    .join('/')}`;
  return url.toString();
}

function normalizeClientBasePath(value: string): string {
  const trimmed = value.trim();
  if (!trimmed || trimmed === '/') return '';
  if (
    trimmed.includes('\\') ||
    /[?#\u0000-\u001f\u007f]/u.test(trimmed) ||
    trimmed.startsWith('//') ||
    /^[A-Za-z][A-Za-z\d+.-]*:/u.test(trimmed)
  ) {
    throw new Error('考勤卡片链接生成失败：CLIENT_BASE_PATH 配置无效');
  }
  const segments = trimmed.replace(/^\/+|\/+$/g, '').split('/');
  if (
    segments.some((segment) => !segment || segment === '.' || segment === '..')
  ) {
    throw new Error('考勤卡片链接生成失败：CLIENT_BASE_PATH 配置无效');
  }
  return `/${segments.join('/')}`;
}

function buildDingTalkCorrectionUrl(): string {
  const configured = readEnv('DINGTALK_ATTENDANCE_CORRECTION_URL');
  if (!configured) return DINGTALK_ATTENDANCE_APP_LINK;
  let url: URL;
  try {
    url = new URL(configured);
  } catch {
    throw new Error('考勤卡片链接生成失败：钉钉补卡链接配置无效');
  }
  if (
    url.protocol !== 'https:' ||
    url.hostname.toLowerCase() !== 'applink.dingtalk.com' ||
    url.username ||
    url.password
  ) {
    throw new Error('考勤卡片链接生成失败：补卡链接必须使用钉钉官方 AppLink');
  }
  return url.toString();
}

function normalizeName(value: string): string {
  return String(value || '')
    .trim()
    .replace(/\s+/g, '');
}

function tagAttendanceResults(
  results: readonly DingTalkAttendanceRawResult[],
  task: AttendanceAutomationTask,
): DingTalkAttendanceRawResult[] {
  return results.map((record) => ({
    ...record,
    original: {
      ...record.original,
      automationTask: task,
    },
  }));
}

function buildMorningSummarySectionData(
  reportDate: string,
  live: LiveAttendanceExecutionResult,
  archived: ArchivedAttendanceSummary,
): MorningAttendanceSummarySectionData[] {
  const archiveDate = shiftDate(reportDate, -1);
  const archivedNormal = archived.normal || [];
  const sections: MorningAttendanceSummarySectionData[] = [
    {
      title: '今日白班',
      date: reportDate,
      anomalies: live.classification.anomalies.filter(
        (item) => !isNightShift(item.shiftLabel) && item.direction === 'OnDuty',
      ),
      normal: live.classification.normal.filter(
        (item) => !isNightShift(item.shiftLabel) && item.direction === 'OnDuty',
      ),
    },
    {
      title: '昨日白班',
      date: archiveDate,
      anomalies: archived.anomalies.filter(
        (item) => !isNightShift(item.shiftLabel),
      ),
      normal: archivedNormal.filter((item) => !isNightShift(item.shiftLabel)),
    },
    {
      title: '昨日夜班',
      date: archiveDate,
      anomalies: [
        ...archived.anomalies.filter(
          (item) =>
            isNightShift(item.shiftLabel) && item.direction === 'OnDuty',
        ),
        ...live.classification.anomalies.filter(
          (item) =>
            isNightShift(item.shiftLabel) && item.direction === 'OffDuty',
        ),
      ],
      normal: [
        ...archivedNormal.filter(
          (item) =>
            isNightShift(item.shiftLabel) && item.direction === 'OnDuty',
        ),
        ...live.classification.normal.filter(
          (item) =>
            isNightShift(item.shiftLabel) && item.direction === 'OffDuty',
        ),
      ],
    },
  ];
  return sections.map((section) => {
    const normal = dedupeAttendanceItems(section.normal);
    const confirmed = new Set(normal.map(morningPunchKey));
    return {
      ...section,
      normal,
      anomalies: dedupeAttendanceItems(section.anomalies).filter((item) => !confirmed.has(morningPunchKey(item))),
    };
  });
}

function toMorningPunchDetail(detail: DingTalkAttendanceRawDetail): MorningPunchDetail {
  const { userId, checkType, baseCheckTime, userCheckTime, workDate, sourceType, invalidRecordMsg, original } = detail;
  return { userId, checkType, baseCheckTime, userCheckTime, workDate, sourceType, invalidRecordMsg,
    fromApproval: [original?.procInstId, original?.approveId].some(value => Boolean(value) && String(value) !== '0') };
}

function resolveMorningRecheck(
  expectation: AttendanceExpectation,
  userId: string,
  scheduled: readonly AttendanceExpectation[],
  snapshot: AttendanceRepairSnapshot,
  morningDetails?: readonly DingTalkAttendanceRawDetail[],
): DingTalkAttendanceResult | undefined {
  const official = matchMorningRecheckTarget(expectation, userId, snapshot.results, snapshot.corrections);
  if (official?.userCheckTime && official.correctionEvidenceStatus !== 'pending' &&
    official.correctionEvidenceStatus !== 'rejected') return official;

  const date = expectation.expectedAt.slice(0, 10);
  const expected = parseShanghaiDateTime(expectation.expectedAt);
  const neighbors = scheduled.filter(other => other.key !== expectation.key &&
    normalizeName(other.name) === normalizeName(expectation.name) && other.direction === expectation.direction &&
    other.expectedAt.slice(0, 10) === date).map(other => parseShanghaiDateTime(other.expectedAt));
  const needsOvernightCoverage = isNightShift(expectation.shiftLabel) && expectation.direction === 'OnDuty';
  const details = (snapshot.morningDetails || []).filter(detail => detail.userId === userId && detail.checkType === expectation.direction);
  if (needsOvernightCoverage && morningDetails) {
    // Today's ordinary morning read can contain a late punch anchored to yesterday's night shift.
    details.push(...morningDetails.filter(detail => detail.userId === userId && detail.checkType === 'OnDuty' &&
      Math.abs(toEpochMillis(detail.baseCheckTime) - expected) < 1_000).map(toMorningPunchDetail));
  }
  let sharedPunch = false;
  let approvalDetail = false;
  const punches = details.flatMap(detail => {
    const actual = toEpochMillis(detail.userCheckTime);
    const base = toEpochMillis(detail.baseCheckTime);
    if (detail.invalidRecordMsg || /SYSTEM|SCHEDULE_COMPARISON/iu.test(detail.sourceType || '') ||
      !isMorningPunchDay(expectation, actual, base) || (detail.workDate && !samePunchDay(detail.workDate, date))) return [];
    const stamp = base || actual;
    const distance = Math.abs(stamp - expected);
    if (distance > 90 * 60_000 || neighbors.some(other => Math.abs(stamp - other) < distance)) return [];
    if (detail.fromApproval || /APPROVE/iu.test(detail.sourceType || '')) {
      approvalDetail = true;
      return [];
    }
    if (neighbors.some(other => Math.abs(stamp - other) === distance)) {
      sharedPunch = true;
      return [];
    }
    return [{ actual, sourceType: detail.sourceType }];
  }).sort((a, b) => a.actual - b.actual);
  const punch = expectation.direction === 'OnDuty' ? punches[0] : punches[punches.length - 1];
  if (punch) return morningPunchResult(expectation, userId, punch.actual, punch.sourceType);
  const approvalUnknown = !official && (approvalDetail || snapshot.results.some(record =>
    isExactMorningPunch(expectation, userId, record) && (record.procInstId || /APPROVE/iu.test(record.sourceType || ''))));
  // A complete, scoped read with no valid matching punch proves absence. Wrong date/direction and invalid punches do not block it.
  if (!approvalUnknown && !sharedPunch && snapshot.morningResultsComplete && snapshot.morningDetailsCheckedUsers?.includes(userId) &&
    (!needsOvernightCoverage || morningDetails !== undefined)) {
    return { expectationKey: expectation.key, userId, timeResult: 'NotSigned', userCheckTime: null };
  }
  return undefined;
}

function morningPunchResult(expectation: AttendanceExpectation, userId: string, actual: number, sourceType: string | null): DingTalkAttendanceResult {
  const expected = parseShanghaiDateTime(expectation.expectedAt);
  const timeResult = expectation.direction === 'OnDuty' && isOnDutyLate(actual, expected) ? 'Late'
    : expectation.direction === 'OffDuty' && actual < expected ? 'EarlyLeave' : 'Normal';
  return { expectationKey: expectation.key, userId, timeResult, userCheckTime: localTime(actual), sourceType };
}

function matchMorningRecheckTarget(
  expectation: AttendanceExpectation,
  userId: string,
  results: readonly DingTalkAttendanceRawResult[],
  corrections: readonly DingTalkCorrectionApproval[],
): DingTalkAttendanceResult | undefined {
  const plannedTime = parseShanghaiDateTime(expectation.expectedAt);
  const date = expectation.expectedAt.slice(0, 10);
  const exact = results.filter(record => isExactMorningPunch(expectation, userId, record));
  const approvalRows = exact.filter(record => record.procInstId || /APPROVE/iu.test(record.sourceType || ''));
  const punches = exact.flatMap(record => {
    const actual = toEpochMillis(record.userCheckTime);
    if (!actual || approvalRows.includes(record) || record.original?.derived === true || record.original?.invalidRecordMsg ||
      !isMorningPunchDay(expectation, actual, plannedTime) || /SYSTEM|SCHEDULE_COMPARISON/iu.test(record.sourceType || '')) return [];
    if ((!record.timeResult || ['NotSigned', 'Absenteeism'].includes(record.timeResult)) &&
      !/^(ATM|USER)$/iu.test(record.sourceType || '')) return [];
    return [{ actual, sourceType: record.sourceType }];
  }).sort((a, b) => a.actual - b.actual);
  const punch = expectation.direction === 'OnDuty' ? punches[0] : punches[punches.length - 1];
  if (punch) return morningPunchResult(expectation, userId, punch.actual, punch.sourceType);
  const matched = approvalRows.flatMap<DingTalkAttendanceResult>(record => {
    const correction = corrections.find(item => item.processInstanceId === record.procInstId && item.userId === userId &&
      correctionBusinessDate(item) === date && inferCorrectionDirection(item.planText) === expectation.direction);
    if (!correction?.correctionTime || !samePunchDay(correction.correctionTime, date) ||
        Math.abs(correction.correctionTime - plannedTime) > 90 * 60_000) return [];
    const evidence = resolveCorrectionEvidenceStatus(record, correction);
    if (evidence === 'pending' || evidence === 'rejected') return [{ expectationKey: expectation.key, timeResult: 'NotSigned',
      userCheckTime: null, sourceType: 'APPROVE', correctionEvidenceStatus: evidence }];
    if (!isApprovedCorrection(correction)) return [];
    return [{ expectationKey: expectation.key, timeResult: 'Normal', userCheckTime: formatShanghaiMinute(new Date(correction.correctionTime)), sourceType: 'APPROVE' }];
  });
  return matched.find(result => result.userCheckTime) || (matched.length === approvalRows.length ? matched[0] : undefined);
}

function isExactMorningPunch(expectation: AttendanceExpectation, userId: string, record: DingTalkAttendanceRawResult): boolean {
  return record.userId === userId && record.checkType === expectation.direction &&
    Math.abs(toEpochMillis(record.baseCheckTime) - parseShanghaiDateTime(expectation.expectedAt)) < 1_000 &&
    (!record.workDate || samePunchDay(record.workDate, expectation.expectedAt.slice(0, 10)));
}

function samePunchDay(value: string | number | null, date: string): boolean {
  const time = toEpochMillis(value);
  return Number.isFinite(time) && time > 0 && formatShanghaiMinute(new Date(time)).slice(0, 10) === date;
}

function isMorningPunchDay(expectation: AttendanceExpectation, actual: number, base: number): boolean {
  const date = expectation.expectedAt.slice(0, 10);
  const expected = parseShanghaiDateTime(expectation.expectedAt);
  return samePunchDay(actual, date) || (isNightShift(expectation.shiftLabel) && expectation.direction === 'OnDuty' &&
    Math.abs(base - expected) < 1_000 && samePunchDay(actual, shiftDate(date, 1)) && actual - expected <= 15 * 60 * 60_000);
}

function isNightShift(shiftLabel: string): boolean {
  return /夜|night/iu.test(shiftLabel);
}

function dedupeAttendanceItems<T extends AttendanceExpectation>(
  items: readonly T[],
): T[] {
  return [...new Map(items.map((item) => [morningPunchKey(item), item])).values()];
}

function morningPunchKey(item: AttendanceExpectation): string {
  return JSON.stringify([item.key, item.expectedAt, item.direction]);
}

const DEFAULT_ATTENDANCE_RETRY_DELAY_MS = 5 * 60_000;
const DEFAULT_ATTENDANCE_RETRY_MAX_ATTEMPTS = 6;
const DEFAULT_ATTENDANCE_RETRY_WINDOW_MS = 30 * 60_000;
const PERSONAL_ATTENDANCE_DELIVERY_VERSION = 'v2-per-recipient-ledger';
const MORNING_BRIEF_COMPLETION_VERSION = 'v6-group-card-resilience';
const MORNING_BRIEF_DELIVERY_IDENTITY = 'unified-full-v4';

class AttendanceAutomationFailure extends Error {
  constructor(
    readonly publicReason: string,
    cause: unknown,
    readonly failureScope: TodayAttendanceFailureScope = 'core',
  ) {
    super(`${publicReason}：${safeAttendanceErrorMessage(cause)}`);
    this.name = 'AttendanceAutomationFailure';
  }
}

async function withAttendanceFailureReason<T>(
  publicReason: string,
  action: () => Promise<T>,
): Promise<T> {
  try {
    return await action();
  } catch (error) {
    if (error instanceof AttendanceAutomationFailure) throw error;
    throw new AttendanceAutomationFailure(publicReason, error);
  }
}

function publicAttendanceFailureReason(error: unknown): string {
  if (error instanceof AttendanceAutomationFailure) return error.publicReason;
  return '考勤自动化执行失败';
}

function publicAttendanceFailureScope(
  error: unknown,
): TodayAttendanceFailureScope {
  return error instanceof AttendanceAutomationFailure
    ? error.failureScope
    : 'core';
}

function safeAttendanceErrorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message
    .replace(
      /(app_secret|client_secret|access_token|tenant_access_token|token)\s*[=:]\s*[^\s&,]+/giu,
      '$1=[REDACTED]',
    )
    .slice(0, 500);
}

function attendanceRetryPolicy(task: AttendanceAutomationTask): {
  delayMs: number;
  maxAttempts: number;
  windowMs: number;
} {
  if (!isFinalAttendanceTask(task)) {
    return { delayMs: 0, maxAttempts: 1, windowMs: 0 };
  }
  return {
    delayMs: readBoundedInteger(
      'ATTENDANCE_AUTOMATION_RETRY_DELAY_MS',
      DEFAULT_ATTENDANCE_RETRY_DELAY_MS,
      1_000,
      60 * 60_000,
    ),
    maxAttempts: readBoundedInteger(
      'ATTENDANCE_AUTOMATION_RETRY_MAX_ATTEMPTS',
      DEFAULT_ATTENDANCE_RETRY_MAX_ATTEMPTS,
      1,
      20,
    ),
    windowMs:
      readBoundedInteger(
        'ATTENDANCE_AUTOMATION_RETRY_WINDOW_MINUTES',
        DEFAULT_ATTENDANCE_RETRY_WINDOW_MS / 60_000,
        1,
        24 * 60,
      ) * 60_000,
  };
}

function isFinalAttendanceTask(task: AttendanceAutomationTask): boolean {
  return task === 'morning-off-duty-check' || task === 'evening-off-duty-check';
}

function readBoundedInteger(
  name: string,
  fallback: number,
  minimum: number,
  maximum: number,
): number {
  const value = Number.parseInt(process.env[name] || '', 10);
  return Number.isFinite(value) && value >= minimum && value <= maximum
    ? value
    : fallback;
}

function shiftDate(date: string, days: number): string {
  const [year, month, day] = date.split('-').map(Number);
  return new Date(Date.UTC(year, month - 1, day + days))
    .toISOString()
    .slice(0, 10);
}

function correctionRetryAt(error: unknown, now: Date): Date {
  const message = safeAttendanceErrorMessage(error);
  if (/当日调用上限|预留|安全上限|未查询完整/u.test(message)) {
    const today = new Date(now.getTime() + 8 * 60 * 60 * 1_000)
      .toISOString()
      .slice(0, 10);
    return new Date(`${shiftDate(today, 1)}T00:45:00+08:00`);
  }
  return new Date(now.getTime() + 30 * 60 * 1_000);
}

function attendanceArchiveRetryAt(now: Date): Date {
  return new Date(
    now.getTime() +
      readBoundedInteger(
        'ATTENDANCE_ARCHIVE_RETRY_DELAY_MS',
        DEFAULT_ATTENDANCE_RETRY_DELAY_MS,
        1_000,
        60 * 60_000,
      ),
  );
}

function isPendingExternalSyncReason(reason: string): boolean {
  return /正在后台同步|仍在后台同步|手动刷新已受理/u.test(reason);
}

function buildCorrectionDiscoveryWindow(scheduledAt: Date): {
  start: string;
  end: string;
} {
  if (!Number.isFinite(scheduledAt.getTime())) {
    throw new Error('钉钉补卡审批发现时间无效');
  }
  const shanghai = new Date(scheduledAt.getTime() + 8 * 60 * 60 * 1_000)
    .toISOString()
    .slice(0, 19)
    .replace('T', ' ');
  const endDate = shanghai.slice(0, 10);
  return {
    start: `${shiftDate(endDate, -13)} 00:00:00`,
    end: shanghai,
  };
}

function mergeCorrectionApprovals(
  ...groups: ReadonlyArray<readonly DingTalkCorrectionApproval[]>
): DingTalkCorrectionApproval[] {
  const merged = new Map<string, DingTalkCorrectionApproval>();
  groups.flat().forEach((item) => {
    if (item.processInstanceId) merged.set(item.processInstanceId, item);
  });
  return [...merged.values()];
}

function taskTime(
  task: Exclude<AttendanceAutomationTask, 'archive-yesterday'>,
): string {
  return {
    'morning-on-duty-reminder': '08:55',
    'morning-off-duty-check': '09:35',
    'evening-on-duty-reminder': '17:55',
    'evening-off-duty-check': '18:40',
  }[task];
}

function formatShanghaiMinute(value: Date): string {
  const local = new Date(value.getTime() + 8 * 60 * 60 * 1000);
  return `${local.toISOString().slice(0, 10)} ${local
    .toISOString()
    .slice(11, 16)}`;
}

export function deriveAttendanceResults(
  expectations: readonly AttendanceExpectation[],
  users: readonly DingTalkDirectoryUser[],
  details: readonly DingTalkAttendanceRawDetail[],
  rawResults: readonly DingTalkAttendanceRawResult[] = [],
  corrections: readonly DingTalkCorrectionApproval[] = [],
): DingTalkAttendanceRawResult[] {
  const distinctExpectations = [...new Map(expectations.map(point => [point.key, point])).values()];
  const matchedByExpectation = new Map<string, DingTalkAttendanceResult>(
    matchDingTalkResultsToExpectations(
      distinctExpectations,
      users,
      rawResults,
      details,
    ).map((item) => [item.expectationKey, item]),
  );
  const userIdsByName = new Map<string, string[]>();
  users.forEach((user) => {
    const key = normalizeName(user.name);
    const current = userIdsByName.get(key) || [];
    current.push(user.userId);
    userIdsByName.set(key, current);
  });

  const points = distinctExpectations.flatMap((expectation) => {
    const matched = matchedByExpectation.get(expectation.key);
    const candidateIds =
      userIdsByName.get(normalizeName(expectation.name)) || [];
    const userId =
      matched?.userId || (candidateIds.length === 1 ? candidateIds[0] : '');
    if (!userId) return [];
    const relatedRaw = findClosestRawAttendanceResult(
      rawResults,
      userId,
      expectation,
    );
    const relatedCorrection = findClosestCorrectionApproval(
      corrections,
      userId,
      expectation,
      relatedRaw,
    );
    const rawProcessId = relatedRaw?.procInstId;
    const processId = relatedCorrection?.processInstanceId ||
      (rawProcessId && !corrections.some(item => item.processInstanceId === rawProcessId) ? rawProcessId : '');
    const anchored = Boolean(processId && rawProcessId === processId);
    const anchorTime = anchored ? toEpochMillis(relatedRaw?.baseCheckTime ?? null) : relatedCorrection?.correctionTime;
    const namedRegularShift = /长白班|白班|夜班/u.test(relatedCorrection?.planText || '') &&
      expectation.status !== 'overtime';
    return [{
      expectation, userId, matched, relatedRaw, relatedCorrection, processId, anchored, namedRegularShift,
      distance: anchorTime
        ? Math.abs(anchorTime - parseShanghaiDateTime(expectation.expectedAt))
        : Number.POSITIVE_INFINITY,
    }];
  });

  // A native approval may credit only one scheduled punch. Equal claims stay unresolved.
  const claims = new Map<string, { point: typeof points[number]; tied: boolean }>();
  for (const point of points) {
    if (!point.processId) continue;
    const current = claims.get(point.processId);
    const priority = current ? Number(point.anchored) - Number(current.point.anchored) ||
      (point.distance === current.point.distance ? 0 : current.point.distance - point.distance) ||
      Number(point.namedRegularShift) - Number(current.point.namedRegularShift) : 0;
    if (!current || priority > 0) {
      claims.set(point.processId, { point, tied: false });
    } else if (priority === 0 && point.expectation.key !== current.point.expectation.key) {
      current.tied = true;
    }
  }

  return points.map((point) => {
    const { expectation, userId, relatedRaw, processId } = point;
    const claim = claims.get(processId);
    const ownsApproval = claim?.point === point && !claim.tied;
    const relatedCorrection = ownsApproval ? point.relatedCorrection : undefined;
    const rawBelongs = relatedRaw?.procInstId
      ? ownsApproval && relatedRaw.procInstId === processId
      : !processId || ownsApproval;
    const rejectedApprovalPunch = !ownsApproval && (processId || relatedRaw?.procInstId) &&
      /APPROVE/iu.test(point.matched?.sourceType || '');
    const matched = rejectedApprovalPunch ? undefined : point.matched;
    const correctionEvidenceStatus = resolveCorrectionEvidenceStatus(
      rawBelongs ? relatedRaw : undefined,
      relatedCorrection,
    );
    const correctionApproved = isApprovedCorrection(relatedCorrection);
    const correctedAt = correctionApproved
      ? relatedCorrection?.correctionTime
      : null;
    const processInstanceId = ownsApproval ? processId : null;
    const timeResult = correctionApproved ? 'Normal' : matched?.timeResult || 'NotSigned';
    const userCheckTime = correctedAt || matched?.userCheckTime || null;
    return {
      id: `derived-${createHash('sha256')
        .update(expectation.key)
        .digest('hex')
        .slice(0, 24)}`,
      userId,
      checkType: expectation.direction,
      baseCheckTime: expectation.expectedAt,
      userCheckTime,
      workDate: `${expectation.expectedAt.slice(0, 10)} 00:00:00`,
      timeResult,
      locationResult: null,
      approveId: rawBelongs ? relatedRaw?.approveId || null : null,
      procInstId: processInstanceId,
      sourceType:
        processInstanceId || (rawBelongs && /APPROVE/iu.test(relatedRaw?.sourceType || ''))
          ? 'APPROVE'
          : matched?.sourceType || 'SCHEDULE_COMPARISON',
      ...(correctionEvidenceStatus ? { correctionEvidenceStatus } : {}),
      original: {
        derived: true,
        expectationKey: expectation.key,
        attendanceChecks: [
          {
            expectation,
            timeResult,
            userCheckTime,
            sourceType: relatedCorrection ? 'APPROVE' : matched?.sourceType,
            correctionEvidenceStatus,
            ...(matched?.invalidRecordMsg ? { invalidRecordMsg: matched.invalidRecordMsg } : {}),
            ...(processInstanceId ? { processInstanceId } : {}),
          },
        ],
        source: rawResults.length > 0 ? 'schedule-and-attendance-list' : 'schedule-and-listRecord',
        ...(processInstanceId ? { processInstanceId } : {}),
      },
    };
  });
}

function findClosestRawAttendanceResult(
  records: readonly DingTalkAttendanceRawResult[],
  userId: string,
  expectation: AttendanceExpectation,
): DingTalkAttendanceRawResult | undefined {
  const expectedMillis = parseShanghaiDateTime(expectation.expectedAt);
  return records
    .filter(
      (record) =>
        record.userId === userId && record.checkType === expectation.direction &&
        Math.abs(toEpochMillis(record.baseCheckTime) - expectedMillis) <= 90 * 60 * 1000,
    )
    .sort(
      (left, right) =>
        Math.abs(toEpochMillis(left.baseCheckTime) - expectedMillis) -
        Math.abs(toEpochMillis(right.baseCheckTime) - expectedMillis),
    )[0];
}

function resolveCorrectionEvidenceStatus(
  record: DingTalkAttendanceRawResult | undefined,
  correction: DingTalkCorrectionApproval | undefined,
): DingTalkAttendanceRawResult['correctionEvidenceStatus'] | undefined {
  if (
    !correction &&
    (!record ||
      (!record.procInstId && !/APPROVE/iu.test(record.sourceType || '')))
  ) {
    return undefined;
  }
  if (!correction) return 'unavailable';
  if (/^(RUNNING|NEW)$/iu.test(correction.status)) return 'pending';
  if (/^(refuse|rejected|deny)$/iu.test(correction.result)) return 'rejected';
  if (/^(agree|approved|pass)$/iu.test(correction.result)) {
    return correction.photoUrls.length > 0 ? 'present' : 'missing';
  }
  return 'unavailable';
}

function findClosestCorrectionApproval(
  corrections: readonly DingTalkCorrectionApproval[],
  userId: string,
  expectation: AttendanceExpectation,
  relatedRaw?: DingTalkAttendanceRawResult,
): DingTalkCorrectionApproval | undefined {
  if (relatedRaw?.procInstId) {
    const exact = corrections.find(
      (item) => item.processInstanceId === relatedRaw.procInstId && item.userId === userId &&
        matchesCorrectionPlan(item, expectation),
    );
    if (exact) return exact;
  }
  const expectedMillis = parseShanghaiDateTime(expectation.expectedAt);
  const expectedDate = expectation.expectedAt.slice(0, 10);
  const candidates = corrections
    .flatMap((correction) => {
      if (correction.userId !== userId || !matchesCorrectionPlan(correction, expectation)) return [];
      const correctionDate = correctionBusinessDate(correction);
      if (correctionDate && correctionDate !== expectedDate) return [];
      const distance = correction.correctionTime
        ? Math.abs(correction.correctionTime - expectedMillis)
        : Number.POSITIVE_INFINITY;
      if (Number.isFinite(distance) && distance > 90 * 60 * 1_000) {
        return [];
      }
      return [{ correction, distance }];
    })
    .sort((left, right) => left.distance - right.distance);
  if (candidates.length === 0) return undefined;
  const bestDistance = candidates[0].distance;
  const closest = candidates.filter(
    (candidate) => candidate.distance === bestDistance,
  );
  return closest.length === 1 ? closest[0].correction : undefined;
}

function matchesCorrectionPlan(correction: DingTalkCorrectionApproval, expectation: AttendanceExpectation): boolean {
  const direction = inferCorrectionDirection(correction.planText);
  const building = /([A-H][楼栋]|110站)/iu.exec(correction.planText)?.[1].toUpperCase().replace('栋', '楼');
  const shift = /长白班|白班|夜班/u.exec(correction.planText)?.[0];
  if (direction && direction !== expectation.direction) return false;
  if (building && building !== expectation.building) return false;
  if (shift && !expectation.shiftLabel.startsWith(shift)) return false;
  return !/加班/u.test(correction.planText) || expectation.status === 'overtime';
}

function inferCorrectionDirection(
  planText: string,
): AttendanceExpectation['direction'] | null {
  if (/上班/u.test(planText)) return 'OnDuty';
  if (/下班/u.test(planText)) return 'OffDuty';
  return null;
}

function correctionBusinessDate(
  correction: DingTalkCorrectionApproval,
): string {
  const value = correction.workDate || correction.correctionTime;
  if (!value || !Number.isFinite(value)) return '';
  return new Date(value + 8 * 60 * 60 * 1_000).toISOString().slice(0, 10);
}

function isApprovedCorrection(
  correction: DingTalkCorrectionApproval | undefined,
): boolean {
  return Boolean(
    correction && /^(agree|approved|pass)$/iu.test(correction.result),
  );
}

function parseShanghaiDateTime(value: string): number {
  return Date.parse(`${value.replace(' ', 'T')}+08:00`);
}

function toEpochMillis(value: number | string | null): number {
  if (typeof value === 'number') return value;
  if (!value) return 0;
  const numeric = Number(value);
  if (Number.isFinite(numeric)) return numeric;
  const parsed = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?$/u.test(value)
    ? parseShanghaiDateTime(value)
    : Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

export function getCurrentWeekArchiveDates(
  latestBusinessDate: string,
): string[] {
  const syncDate = shiftDate(latestBusinessDate, 1);
  const [year, month, day] = syncDate.split('-').map(Number);
  const syncUtc = new Date(Date.UTC(year, month - 1, day));
  const weekday = syncUtc.getUTCDay();
  const daysSinceMonday = weekday === 0 ? 6 : weekday - 1;
  const monday = shiftDate(syncDate, -daysSinceMonday);
  if (latestBusinessDate < monday) return [];

  const dates: string[] = [];
  for (
    let date = monday;
    date <= latestBusinessDate;
    date = shiftDate(date, 1)
  ) {
    dates.push(date);
  }
  return dates;
}
