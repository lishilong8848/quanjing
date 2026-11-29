import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { ForbiddenException } from '@nestjs/common';
import { isTransientFeishuError } from '../../common/feishu/bitable-direct-read';
import { LeaveApprovalCacheError } from '../../common/feishu/leave-approval-source';
import type { DutyLocalSyncResult, DutyLocalSyncTaskResponse } from '../../../shared/duty-local-sync.interface';

type Run = (phase: (value: string) => void) => Promise<DutyLocalSyncResult>;
interface Task { value: DutyLocalSyncTaskResponse; requests: string[] }
const MAX_TASKS = 100;
const MAX_REQUESTS = 1_000;
const RECEIPT_RETENTION_MS = 7 * 24 * 60 * 60_000;
export const validDutyLocalSyncId = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);

/** Classify only known errors; never expose upstream messages or credentials to the browser. */
export function describeDutyLocalSyncFailure(error: unknown): { kind: string; retryable: boolean; message: string } {
  if (error instanceof LeaveApprovalCacheError) {
    return {
      kind: error.kind === 'source_changed' ? 'source_changed' : 'approval_snapshot_unavailable',
      retryable: error.kind === 'source_changed',
      message: error.message,
    };
  }
  const message = error instanceof Error ? error.message : '';
  if (message === '数据在读取期间已变更，请重新读取' || message === '排班来源已变化，请重新同步' || message === 'LOCAL_SYNC_SNAPSHOT_INVALIDATED' || message === '排班来源已变化，请重新读取' || message === 'LOCAL_SYNC_SNAPSHOT_CHANGED' || message === 'LOCAL_SYNC_NEWER_SNAPSHOT_EXISTS') {
    return { kind: 'source_changed', retryable: true, message: '同步期间排班数据发生变化，未覆盖现有数据，请稍后重试。' };
  }
  if (message === '排班及审批快照尚未完整保存') {
    return { kind: 'approval_snapshot_unavailable', retryable: false, message: '排班或请休假数据尚未完整就绪，现有数据已保留，请稍后重试。' };
  }
  if (message === '本地数据缓存保存失败，请稍后重试' || message === '排班本地快照核对失败' ||
    message === 'LOCAL_SYNC_SNAPSHOT_INVALID' || message === 'LOCAL_SYNC_SNAPSHOT_TOO_LARGE' ||
    ['EACCES', 'EPERM', 'ENOSPC', 'EROFS'].includes((error as NodeJS.ErrnoException | undefined)?.code || '')) {
    return { kind: 'snapshot_unavailable', retryable: true, message: '本地排班数据保存或核对未完成，现有数据已保留，请稍后重试。' };
  }
  if (message === 'LOCAL_SYNC_RANGE_INVALID' || message.startsWith('同步来源分页')) {
    return { kind: 'source_incomplete', retryable: true, message: '飞书返回的排班数据不完整或超出同步月份，已保留上次数据，请稍后重试。' };
  }
  const status = (error as { response?: { status?: number } } | undefined)?.response?.status;
  if (error instanceof ForbiddenException || status === 401 || status === 403) {
    return { kind: 'source_access_denied', retryable: false, message: '飞书排班数据读取权限暂不可用，已保留上次数据，请联系管理员核对。' };
  }
  if (isTransientFeishuError(error)) {
    return { kind: 'source_unavailable', retryable: true, message: '读取飞书数据超时或暂时受限，已保留上次排班，请稍后重试。' };
  }
  return { kind: 'unknown', retryable: false, message: '数据同步未完成，现有数据已保留，请稍后重试。' };
}

function validTime(value: unknown): boolean {
  return typeof value === 'string' && Number.isFinite(Date.parse(value));
}

function validSavedTask(task: Task): boolean {
  const value = task?.value;
  return Boolean(value && validDutyLocalSyncId(value.taskId) &&
    validDutyLocalSyncId(value.requestId) && validTime(value.startedAt) &&
    Array.isArray(task.requests) && task.requests.includes(value.requestId) &&
    task.requests.every(validDutyLocalSyncId) &&
    (value.status === 'running' ||
      validTime(value.finishedAt) && (
        value.status === 'succeeded' && value.result?.success === true ||
        value.status === 'failed' && value.error?.code === 'LOCAL_SYNC_FAILED'
      )));
}

/** One running task per instance. Persist acceptance and terminal receipts outside release files. */
export class DutyLocalSyncTasks {
  private tasks?: Map<string, Task>;
  private activeTaskId?: string;
  private pendingWrite = false;

  constructor(
    private readonly now = () => Date.now(),
    private readonly retentionMs = RECEIPT_RETENTION_MS,
    private readonly ledgerPath?: string,
  ) {}

  start(requestId: string, run: Run): DutyLocalSyncTaskResponse {
    const tasks = this.readTasks();
    const known = this.findRequest(tasks, requestId);
    if (known && known.value.error?.kind !== 'interrupted') {
      return this.snapshot(known, requestId);
    }
    const active = this.activeTaskId ? tasks.get(this.activeTaskId) : undefined;
    const value: DutyLocalSyncTaskResponse = active?.value ?? {
      taskId: known?.value.taskId ?? randomUUID(),
      requestId: known?.value.requestId ?? requestId,
      status: 'running',
      phase: 'fetching_sources',
      startedAt: new Date(this.now()).toISOString(),
    };
    const requests = [...(active?.requests ?? []), ...(known?.requests ?? [requestId])];
    const task = { value, requests };
    const next = new Map(tasks);
    if (known) next.delete(known.value.taskId);
    next.set(value.taskId, task);
    if (next.size > MAX_TASKS) {
      const oldest = [...next.keys()].find(id => id !== value.taskId);
      if (oldest) next.delete(oldest);
    }
    if ([...next.values()].reduce((count, item) => count + item.requests.length, 0) > MAX_REQUESTS) {
      throw new Error('LOCAL_SYNC_TASK_CAPACITY');
    }
    this.writeTasks(next);
    this.tasks = next;
    if (!active) {
      this.activeTaskId = value.taskId;
      void this.runTask(value, run);
    }
    return this.snapshot(task, requestId);
  }

  current(requestId?: string): DutyLocalSyncTaskResponse | undefined {
    const tasks = this.readTasks();
    const task = requestId ? this.findRequest(tasks, requestId) : tasks.get(this.activeTaskId ?? '');
    return task && this.snapshot(task, requestId);
  }

  get(taskId: string): DutyLocalSyncTaskResponse | undefined {
    const task = this.readTasks().get(taskId);
    return task && this.snapshot(task);
  }

  private async runTask(task: DutyLocalSyncTaskResponse, run: Run): Promise<void> {
    // Let the accepted reply be produced before starting the external read.
    await Promise.resolve();
    try {
      const result = await run(phase => { task.phase = phase; });
      if (!result.success) throw new Error('LOCAL_SYNC_INCOMPLETE');
      task.result = result;
      task.status = 'succeeded';
      task.phase = 'completed';
    } catch (error) {
      const failure = describeDutyLocalSyncFailure(error);
      task.error = { code: 'LOCAL_SYNC_FAILED', message: failure.message, kind: failure.kind, failedPhase: task.phase };
      task.status = 'failed';
      task.phase = 'failed';
    }
    task.finishedAt = new Date(this.now()).toISOString();
    this.activeTaskId = undefined;
    this.pendingWrite = true;
    try { this.flush(); }
    catch { /* Keep the in-process terminal receipt and retry its write on the next request. */ }
  }

  private readTasks(): Map<string, Task> {
    if (!this.tasks) {
      const saved = this.loadTasks();
      const finishedAt = new Date(this.now()).toISOString();
      for (const { value } of saved.values()) {
        if (value.status !== 'running') continue;
        value.error = {
          code: 'LOCAL_SYNC_FAILED',
          kind: 'interrupted',
          message: '上次同步因服务重启中断，历史排班已保留，可使用原请求继续同步近三个月。',
        };
        value.status = 'failed';
        value.phase = 'failed';
        value.finishedAt = finishedAt;
        this.pendingWrite = true;
      }
      this.tasks = saved;
    }
    this.flush();
    for (const [taskId, { value }] of this.tasks) {
      if (value.finishedAt && this.now() - Date.parse(value.finishedAt) >= this.retentionMs) {
        this.tasks.delete(taskId);
      }
    }
    return this.tasks;
  }

  private loadTasks(): Map<string, Task> {
    if (!this.ledgerPath) return new Map();
    let bytes: string;
    try { bytes = readFileSync(this.ledgerPath, 'utf8'); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return new Map();
      throw error;
    }
    const saved = JSON.parse(bytes) as { version: number; tasks: Task[] } | null;
    if (saved?.version !== 1 || !Array.isArray(saved.tasks) ||
        saved.tasks.length > MAX_TASKS || !saved.tasks.every(validSavedTask)) {
      throw new Error('LOCAL_SYNC_TASK_LEDGER_INVALID');
    }
    const requests = saved.tasks.flatMap(task => task.requests);
    const tasks = new Map(saved.tasks.map(task => [task.value.taskId, task]));
    if (tasks.size !== saved.tasks.length || requests.length > MAX_REQUESTS ||
        new Set(requests).size !== requests.length) throw new Error('LOCAL_SYNC_TASK_LEDGER_INVALID');
    return tasks;
  }

  private flush(): void {
    if (!this.pendingWrite) return;
    this.writeTasks(this.tasks!);
    this.pendingWrite = false;
  }

  private writeTasks(tasks: Map<string, Task>): void {
    if (!this.ledgerPath) return;
    mkdirSync(dirname(this.ledgerPath), { recursive: true });
    const temporary = `${this.ledgerPath}.${randomUUID()}.tmp`;
    try {
      writeFileSync(temporary, JSON.stringify({ version: 1, tasks: [...tasks.values()] }), {
        encoding: 'utf8', mode: 0o600, flag: 'wx', flush: true,
      });
      renameSync(temporary, this.ledgerPath);
    } finally {
      rmSync(temporary, { force: true });
    }
  }

  private findRequest(tasks: Map<string, Task>, requestId: string): Task | undefined {
    return [...tasks.values()].find(task => task.requests.includes(requestId));
  }

  private snapshot(task: Task, requestId = task.value.requestId): DutyLocalSyncTaskResponse {
    return structuredClone({ ...task.value, requestId });
  }
}
