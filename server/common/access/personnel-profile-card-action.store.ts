import { ServiceUnavailableException } from '@nestjs/common';
import { existsSync, lstatSync, mkdirSync, readFileSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { dirname, resolve, isAbsolute } from 'node:path';
import { lockApprovalLedger, readApprovalLedger, writeApprovalLedger } from '../approval-ledger-io';
import { FairOperationQueue } from '../fair-operation-queue';
export interface ProfileCardActionJob {
  id: string;
  appId: string;
  requestId: string;
  expectedVersion: number;
  decision: 'approve' | 'reject';
  reason?: string;
  actorAccountId: string;
  actorVersion: number;
  operatorOpenId: string;
  messageId: string;
  mutationId: string;
  status: 'queued' | 'running' | 'completed' | 'failed';
  attempts: number;
  nextAttemptAt: number;
  createdAt: number;
  error?: string;
  cardRefreshPending?: boolean;
}
interface State {
  version: 1;
  tasks: Record<string, ProfileCardActionJob>;
}
const ordinary = (file: string) => {
  if (!isAbsolute(file)) throw unavailable();
  for (let current = resolve(file); ; current = dirname(current)) {
    if (existsSync(current) && lstatSync(current).isSymbolicLink())
      throw unavailable();
    if (dirname(current) === current) return;
  }
};
function valid(s: State) {
  return (
    s &&
    s.version === 1 &&
    s.tasks &&
    typeof s.tasks === 'object' &&
    !Array.isArray(s.tasks) &&
    Object.keys(s).sort().join(',') === 'tasks,version' &&
    Object.keys(s.tasks).length <= 10000 &&
    Object.entries(s.tasks).every(
      ([id, t]) =>
        t &&
        id === t.id &&
        /^[a-f0-9]{64}$/.test(id) &&
        /^cli_[A-Za-z0-9_-]+$/.test(t.appId) &&
        /^[a-f0-9-]{36}$/.test(t.requestId) &&
        Number.isSafeInteger(t.expectedVersion) &&
        t.expectedVersion > 0 &&
        ['approve', 'reject'].includes(t.decision) &&
        (t.decision === 'reject'
          ? typeof t.reason === 'string' &&
            !!t.reason.trim() &&
            t.reason.length <= 1000
          : t.reason === undefined) &&
        typeof t.actorAccountId === 'string' &&
        t.actorAccountId.length < 256 &&
        Number.isSafeInteger(t.actorVersion) &&
        t.actorVersion > 0 &&
        /^ou_[A-Za-z0-9_-]+$/.test(t.operatorOpenId) &&
        /^om_[A-Za-z0-9_-]+$/.test(t.messageId) &&
        t.mutationId === id &&
        ['queued', 'running', 'completed', 'failed'].includes(t.status) &&
        Number.isSafeInteger(t.attempts) &&
        t.attempts >= 0 &&
        Number.isSafeInteger(t.nextAttemptAt) &&
        Number.isSafeInteger(t.createdAt) &&
        (t.cardRefreshPending === undefined ||
          typeof t.cardRefreshPending === 'boolean') &&
        (!t.error || (typeof t.error === 'string' && t.error.length <= 300)),
    )
  );
}
export class PersonnelProfileCardActionStore {
  private persisted = false;
  private readonly mutations = new FairOperationQueue();
  constructor(readonly filePath: string) {
    ordinary(filePath);
  }
  read(): State {
    try {
      ordinary(this.filePath);
      if (!existsSync(this.filePath)) {
        if (this.persisted) throw unavailable();
        return { version: 1, tasks: {} };
      }
      this.persisted = true;
      const stat = lstatSync(this.filePath);
      if (!stat.isFile() || stat.nlink !== 1 || stat.size > 8 * 1024 * 1024)
        throw unavailable();
      const state = JSON.parse(readFileSync(this.filePath, 'utf8'));
      if (!valid(state)) throw unavailable();
      return state;
    } catch {
      throw unavailable();
    }
  }
  update<T>(fn: (s: State) => T, interactive = false): Promise<T> {
    return this.mutations.enqueue(async () => {
      ordinary(this.filePath);
      if (!existsSync(dirname(this.filePath))) {
        if (interactive) mkdirSync(dirname(this.filePath), { recursive: true });
        else await mkdir(dirname(this.filePath), { recursive: true });
      }
      const release = await lockApprovalLedger(this.filePath + '.lock', ordinary, interactive);
      if (!release) throw unavailable();
      try {
        let state: State, raw: string | undefined;
        try {
          raw = await readApprovalLedger(this.filePath, 8 * 1024 * 1024, true, interactive);
          if (raw === undefined && this.persisted) throw unavailable();
          if (raw !== undefined) this.persisted = true;
          state = raw === undefined ? { version: 1, tasks: {} } : JSON.parse(raw);
          if (!valid(state)) throw unavailable();
        } catch {
          throw unavailable();
        }
        const result = fn(state);
        if (!valid(state)) throw unavailable();
        const serialized = JSON.stringify(state);
        if (serialized === raw) return structuredClone(result);
        const bytes = Buffer.from(serialized);
        if (bytes.length > 8 * 1024 * 1024) throw unavailable();
        await writeApprovalLedger(this.filePath, bytes, interactive);
        this.persisted = true;
        return structuredClone(result);
      } finally {
        await release();
      }
    }, interactive);
  }
  async withTask(id: string, run: () => Promise<void>) {
    if (!/^[a-f0-9]{64}$/.test(id)) throw unavailable();
    const release = await lockApprovalLedger(this.filePath + '.' + id + '.lock', ordinary);
    if (!release) return;
    try {
      await run();
    } finally {
      await release();
    }
  }
}
function unavailable() {
  return new ServiceUnavailableException('资料变更通知记录暂不可用');
}
