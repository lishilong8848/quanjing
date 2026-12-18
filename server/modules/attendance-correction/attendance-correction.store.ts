import { AttendancePunchJournal, attendanceJournalSchema } from './attendance-punch-journal';
import type { AttendancePunch } from './attendance-correction.stream';
import { ConflictException, Injectable, OnModuleDestroy, ServiceUnavailableException } from '@nestjs/common';
import { existsSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { readEnv } from '../../common/config/external-services.config';
import type { DingTalkNativeApprovalProof } from './dingtalk-correction.gateway';
import type { CorrectionEvent } from './attendance-correction.stream';

export type CorrectionStatus = 'validating' | 'pending' | 'processing' | 'approved_sync' | 'completed' | 'rejected' | 'cancelled' | 'review' | 'invalid';
export type AttendanceVerificationPhase = 'validate' | 'prewrite' | 'write' | 'prewithdraw' | 'withdraw';
export interface CorrectionMember {
  accountId: string;
  openId: string;
  dingId: string;
  name: string;
  approvers: string[];
  building?: string;
  requiresEvidence?: boolean;
}
export interface CorrectionPoint {
  id: string;
  label: string;
  expectedAt: string;
  workDate: string;
  /** Internal reminder lookup only. Normal form reads already return eligible points exclusively. */
  eligibleForCorrection?: boolean;
}
export interface CorrectionRecord {
  id: string;
  source: 'panorama' | 'dingtalk';
  owner: CorrectionMember;
  approvers: CorrectionMember[];
  revision: number;
  status: CorrectionStatus;
  workDate: string;
  pointId: string;
  pointLabel: string;
  expectedAt: string;
  actualAt: string;
  reason: string;
  detail?: string;
  evidenceIds: string[];
  nativeEvidenceCount?: number;
  claimKey?: string;
  originalUrl?: string;
  nativeId?: string;
  nativeProof?: DingTalkNativeApprovalProof;
  nativeScope?: string;
  nativeCurrentApprovers?: string[];
  nativeCardCapability?: 'off' | 'view' | 'approve';
  nativeVerificationAttempts?: number;
  nativeTasks?: { taskId: string; userId: string }[];
  decision?: { value: 'approve' | 'reject' | 'cancel'; actor: CorrectionMember; at: string; reason?: string; taskId?: string };
  dingTalkTodo: boolean;
  dingTalkNative?: boolean;
  oaScope?: string;
  oaStarted?: boolean;
  /** The OA decision has been applied. Attendance readback can still be pending. */
  oaResolved?: boolean;
  flowId?: string;
  flowCreate?: 'sending' | 'unknown';
  flowTasks: Record<string, string>;
  flowCompletedTasks?: string[];
  flowTaskUnknown?: string[];
  flowClosedAs?: 'agree' | 'refuse' | 'cancel';
  effect?: 'sending' | 'unknown' | 'applied' | 'cancel_sending' | 'cancel_unknown' | 'cancelled';
  attendanceVerification?: { phase: AttendanceVerificationPhase; attempts: number };
  cards: Record<string, { messageId: string; revision: number }>;
  createdAt: string;
  updatedAt: string;
}

export interface CorrectionDraft {
  id: string;
  owner: CorrectionMember;
  messageId?: string;
  version: number;
  expiresAt: number;
  workDate: string;
  pointId?: string;
  points: CorrectionPoint[];
  evidenceIds: string[];
  submittedId?: string;
}
interface DbStmt { get(...args: unknown[]): Record<string, unknown> | undefined; all(...args: unknown[]): Record<string, unknown>[]; run(...args: unknown[]): { changes: number | bigint } }
export interface Db { exec(sql: string): void; prepare(sql: string): DbStmt; close(): void }
interface QueuedEffect { key: string; recordId: string; kind: string; state: 'queued' | 'claimed'; attempts: number }
export interface DeferredNativeProbe {
  id: string;
  createdAt: number;
  originatorFingerprint: string;
  proof: DingTalkNativeApprovalProof;
}

export interface NativeScanSlice {
  from: number;
  through: number;
  target: number;
  enrollment: number;
  pending?: string[];
  credentialFingerprint?: string;
  retryAt?: number;
}

@Injectable()
export class AttendanceCorrectionStore implements OnModuleDestroy {
  private db?: Db;
  readonly journal = new AttendancePunchJournal(()=>this.open(),work=>this.transaction(work));
  constructor() {}
  private path() { return resolve(readEnv('ATTENDANCE_CORRECTION_DB_PATH') || '.runtime/attendance-correction.sqlite'); }
  private open(): Db {
    if (this.db) return this.db;
    const path = this.path();
    let DatabaseSync: new (path: string) => Db;
    try {
      // Loaded only when the separately enabled correction service is used.
      ({ DatabaseSync } = require('node:sqlite') as { DatabaseSync: new (path: string) => Db });
    } catch {
      throw new ServiceUnavailableException('补卡账本需要 Node.js 22.13+ 的 SQLite 支持');
    }
    mkdirSync(dirname(path), { recursive: true });
    const db = new DatabaseSync(path);
    db.exec(`
      PRAGMA journal_mode=WAL;
      PRAGMA synchronous=FULL;
      PRAGMA busy_timeout=300;
      ${attendanceJournalSchema}
      CREATE TABLE IF NOT EXISTS correction (id TEXT PRIMARY KEY, claim TEXT UNIQUE, native_id TEXT UNIQUE, updated TEXT NOT NULL, body TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS correction_owner_source ON correction(json_extract(body,'$.owner.dingId'),json_extract(body,'$.source'));
      CREATE TABLE IF NOT EXISTS participant (account TEXT NOT NULL, id TEXT NOT NULL, PRIMARY KEY(account,id));
      CREATE TABLE IF NOT EXISTS mutation (account TEXT NOT NULL, key TEXT NOT NULL, fingerprint TEXT NOT NULL, id TEXT NOT NULL, PRIMARY KEY(account,key));
      CREATE TABLE IF NOT EXISTS effect (key TEXT PRIMARY KEY, id TEXT NOT NULL, kind TEXT NOT NULL, state TEXT NOT NULL, next INTEGER NOT NULL, lease INTEGER NOT NULL DEFAULT 0, attempts INTEGER NOT NULL DEFAULT 0);
      CREATE INDEX IF NOT EXISTS due_correction_effect ON effect(state,next);
      CREATE TABLE IF NOT EXISTS draft (id TEXT PRIMARY KEY, account TEXT NOT NULL, expires INTEGER NOT NULL, body TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS draft_message (message TEXT PRIMARY KEY, draft_id TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS picture (id TEXT PRIMARY KEY, account TEXT NOT NULL, record_id TEXT, expires INTEGER NOT NULL, mime TEXT NOT NULL, bytes BLOB NOT NULL);
      CREATE TABLE IF NOT EXISTS native_scan (scope TEXT PRIMARY KEY, started INTEGER NOT NULL, checked_through INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS correction_event (key TEXT PRIMARY KEY, scope TEXT NOT NULL, instance TEXT NOT NULL, seen INTEGER NOT NULL, body TEXT);
      CREATE INDEX IF NOT EXISTS by_correction_instance ON correction_event(scope,instance);
      CREATE TABLE IF NOT EXISTS self_punch (member TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY(member,at));
      CREATE INDEX IF NOT EXISTS self_punch_expiry ON self_punch(at);
      CREATE TABLE IF NOT EXISTS native_scan_slice (scope TEXT PRIMARY KEY, body TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS native_probe (scope TEXT NOT NULL, id TEXT NOT NULL, due INTEGER NOT NULL, PRIMARY KEY(scope,id));
      CREATE TABLE IF NOT EXISTS native_deferred (scope TEXT NOT NULL, id TEXT NOT NULL, due INTEGER NOT NULL, body TEXT NOT NULL, PRIMARY KEY(scope,id));
      CREATE INDEX IF NOT EXISTS due_native_deferred ON native_deferred(scope,due,id);
    `);
    return this.db = db;
  }
  onModuleDestroy() { this.db?.close(); this.db = undefined; }
  transaction<T>(fn: () => T): T {
    const db = this.open();
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }
  get(id: string): CorrectionRecord | undefined {
    return decode(this.open().prepare('SELECT body FROM correction WHERE id=?').get(id));
  }
  native(id: string): CorrectionRecord | undefined {
    return decode(this.open().prepare('SELECT body FROM correction WHERE native_id=?').get(id));
  }
  savePunches(entries: Array<{member:string; at:number}>, since: number, source?: {org:string; rows:AttendancePunch[]}) {
    return this.transaction(() => {
      const db = this.open();
      db.prepare('DELETE FROM self_punch WHERE at < ?').run(since);
      const write = db.prepare('INSERT OR IGNORE INTO self_punch(member,at) VALUES(?,?)');
      for (const entry of entries) write.run(entry.member,entry.at);
      return source ? this.journal.admit(source.org,source.rows,Date.now()) : 0;
    });
  }
  recentPunches(member: string, since: number) {
    if (!this.db && !existsSync(this.path())) return [];
    return this.open().prepare('SELECT at FROM self_punch WHERE member=? AND at>=? ORDER BY at DESC LIMIT 6')
      .all(member,since).map(row=>Number(row.at));
  }
  queueEvent(scope: string, key: string, hint: CorrectionEvent) {
    this.transaction(() => {
      const db = this.open();
      db.prepare('DELETE FROM correction_event WHERE seen < ? AND body IS NULL').run(Date.now()-7*86400000);
      const inserted = db.prepare('INSERT OR IGNORE INTO correction_event(key,scope,instance,seen,body) VALUES(?,?,?,?,?)')
        .run(key,scope,hint.instance,Date.now(),JSON.stringify(hint));
      if (inserted.changes) this.enqueue(key, 'event');
    });
  }
  eventBatch(key: string) {
    const db = this.open();
    const first = db.prepare('SELECT * FROM correction_event WHERE key=? AND body IS NOT NULL').get(key);
    if (!first) return [];
    return db.prepare('SELECT * FROM correction_event WHERE scope=? AND instance=? AND body IS NOT NULL ORDER BY seen LIMIT 100')
      .all(first.scope,first.instance).map(row => ({key:String(row.key), scope:String(row.scope), hint:decode<CorrectionEvent>(row)!}));
  }
  acknowledgeEvents(keys: string[]) {
    this.transaction(() => {
      const update = this.open().prepare('UPDATE correction_event SET body=NULL WHERE key=?');
      for (const key of keys) update.run(key);
    });
  }
  pendingNativeIds(scope: string, limit: number, now = Date.now(), verificationLimit?: number): string[] {
    return this.open().prepare(`SELECT c.native_id FROM correction c LEFT JOIN native_probe p ON p.scope=? AND p.id=c.native_id
      WHERE c.native_id IS NOT NULL AND json_extract(c.body,'$.status') IN ('pending','review')
        AND (json_extract(c.body,'$.nativeScope')=? OR (json_extract(c.body,'$.nativeScope') IS NULL AND p.id IS NOT NULL))
        AND (? IS NULL OR json_extract(c.body,'$.status')<>'review' OR COALESCE(json_extract(c.body,'$.nativeVerificationAttempts'),0)<?)
        AND COALESCE(p.due,0)<=? ORDER BY COALESCE(p.due,0),c.updated,c.native_id LIMIT ?`)
      .all(scope, scope, verificationLimit ?? null, verificationLimit ?? null, now, limit).map(row => String(row.native_id));
  }
  hasNativeDeferred(scope: string, id: string): boolean {
    return Boolean(this.open().prepare('SELECT 1 FROM native_deferred WHERE scope=? AND id=?').get(scope, id));
  }
  dueNativeDeferred(scope: string, limit: number, now: number): DeferredNativeProbe[] {
    return this.open().prepare('SELECT body FROM native_deferred WHERE scope=? AND due<=? ORDER BY due,id LIMIT ?')
      .all(scope, now, limit).map(row => decode<DeferredNativeProbe>(row)!);
  }
  saveNativeDeferred(scope: string, probe: DeferredNativeProbe, due: number) {
    this.open().prepare('INSERT INTO native_deferred(scope,id,due,body) VALUES(?,?,?,?) ON CONFLICT(scope,id) DO UPDATE SET due=excluded.due,body=excluded.body')
      .run(scope, probe.id, due, JSON.stringify(probe));
  }
  removeNativeDeferred(scope: string, id: string) {
    this.open().prepare('DELETE FROM native_deferred WHERE scope=? AND id=?').run(scope, id);
  }
  nativeScan(scope: string): { started: number; checkedThrough: number } {
    const row = this.open().prepare('SELECT started,checked_through FROM native_scan WHERE scope=?').get(scope);
    return { started: Number(row?.started ?? 0), checkedThrough: Number(row?.checked_through ?? 0) };
  }
  reserveNativeScan(scope: string, minimumInterval: number, now = Date.now()): boolean {
    return this.transaction(() => {
      const status = this.nativeScan(scope);
      if (status.started && now - status.started < minimumInterval) return false;
      this.open().prepare('INSERT INTO native_scan(scope,started) VALUES(?,?) ON CONFLICT(scope) DO UPDATE SET started=excluded.started').run(scope, now);
      this.open().prepare("DELETE FROM native_probe WHERE due<? AND NOT EXISTS (SELECT 1 FROM correction c WHERE c.native_id=native_probe.id AND json_extract(c.body,'$.nativeScope') IS NULL AND json_extract(c.body,'$.status') IN ('pending','review'))")
        .run(now - 7 * 86_400_000);
      return true;
    });
  }
  nativeScanSlice(scope: string): NativeScanSlice | undefined {
    return decode<NativeScanSlice>(this.open().prepare('SELECT body FROM native_scan_slice WHERE scope=?').get(scope));
  }
  saveNativeScanSlice(scope: string, slice: NativeScanSlice) {
    this.open().prepare('INSERT INTO native_scan_slice(scope,body) VALUES(?,?) ON CONFLICT(scope) DO UPDATE SET body=excluded.body')
      .run(scope, JSON.stringify(slice));
  }
  completeNativeScan(scope: string, through: number, next?: NativeScanSlice) {
    this.transaction(() => {
      this.open().prepare('UPDATE native_scan SET checked_through=MAX(checked_through,?) WHERE scope=?').run(through, scope);
      if (next) this.saveNativeScanSlice(scope, next);
      else this.open().prepare('DELETE FROM native_scan_slice WHERE scope=?').run(scope);
    });
  }
  nativeProbeDue(scope: string, id: string, now: number): boolean {
    const row = this.open().prepare('SELECT due FROM native_probe WHERE scope=? AND id=?').get(scope, id);
    return !row || Number(row.due) <= now;
  }
  recordNativeProbe(scope: string, id: string, due: number) {
    this.open().prepare('INSERT INTO native_probe(scope,id,due) VALUES(?,?,?) ON CONFLICT(scope,id) DO UPDATE SET due=excluded.due').run(scope, id, due);
  }
  claimed(claim: string): CorrectionRecord | undefined {
    return decode(this.open().prepare('SELECT body FROM correction WHERE claim=?').get(claim));
  }
  save(record: CorrectionRecord) {
    record.updatedAt = new Date().toISOString();
    this.open().prepare('INSERT INTO correction(id,claim,native_id,updated,body) VALUES(?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET claim=excluded.claim, native_id=excluded.native_id, updated=excluded.updated, body=excluded.body')
      .run(record.id, record.claimKey || null, record.nativeId || null, record.updatedAt, JSON.stringify(record));
    const db = this.open();
    db.prepare('DELETE FROM participant WHERE id=?').run(record.id);
    const add = db.prepare('INSERT OR IGNORE INTO participant(account,id) VALUES(?,?)');
    for (const person of [record.owner, ...record.approvers]) add.run(person.accountId, record.id);
  }
  list(accountId: string): CorrectionRecord[] {
    return this.open().prepare('SELECT c.body FROM participant p JOIN correction c ON c.id=p.id WHERE p.account=? ORDER BY c.updated DESC LIMIT 100')
      .all(accountId).map(row => decode<CorrectionRecord>(row)!);
  }
  // Conflict detection must never depend on the visible list's 100-row limit,
  // which also includes other people's approvals.
  ownerConflicts(dingId: string, source: CorrectionRecord['source']): CorrectionRecord[] {
    return this.open().prepare(`SELECT body FROM correction
      WHERE json_extract(body,'$.owner.dingId')=? AND json_extract(body,'$.source')=?
        AND json_extract(body,'$.status') NOT IN ('rejected','cancelled','invalid')
        AND (claim IS NOT NULL OR native_id IS NOT NULL)`)
      .all(dingId,source).map(row=>decode(row)!);
  }
  lookupMutation(accountId: string, key: string, fingerprint: string): CorrectionRecord | undefined {
    const row = this.open().prepare('SELECT fingerprint,id FROM mutation WHERE account=? AND key=?').get(accountId, key);
    if (!row) return undefined;
    if (row.fingerprint !== fingerprint) throw new ConflictException('原请求内容已变化，请刷新后重新操作');
    return this.get(String(row.id));
  }
  remember(accountId: string, key: string, fingerprint: string, id: string) {
    this.open().prepare('INSERT INTO mutation(account,key,fingerprint,id) VALUES(?,?,?,?)').run(accountId, key, fingerprint, id);
  }
  enqueue(recordId: string, kind: string, suffix: string | number = '', now = Date.now()) {
    this.open().prepare("INSERT OR IGNORE INTO effect(key,id,kind,state,next) VALUES(?,?,?,'queued',?)")
      .run(`${recordId}:${kind}:${suffix}`, recordId, kind, now);
  }
  claimNext(now = Date.now()): QueuedEffect | undefined {
    return this.transaction(() => {
      const db = this.open();
      // A reclaimed job may only read back an external effect marked sending.
      // Order work admitted together ahead of its status notifications. This
      // only ranks eligible jobs, never delays a card or bypasses retry limits.
      const row = db.prepare(`SELECT e.key,e.id AS recordId,e.kind,e.state,e.attempts FROM effect e
        WHERE ((e.state='queued' AND e.next<=?) OR (e.state='claimed' AND e.lease<=?))
        AND NOT EXISTS(SELECT 1 FROM effect x WHERE x.id=e.id AND x.state='claimed' AND x.lease>?)
        ORDER BY e.next + CASE WHEN e.kind IN ('event','native','write','oa-create') THEN -50 ELSE 0 END, e.key
        LIMIT 1`).get(now, now, now);
      if (!row) return undefined;
      db.prepare("UPDATE effect SET state='claimed',lease=?,attempts=attempts+1 WHERE key=?").run(now + 240_000, row.key);
      return { ...row, attempts: Number(row.attempts) + 1 } as unknown as QueuedEffect;
    });
  }
  finish(job: QueuedEffect, retryMs?: number) {
    const db = this.open();
    if (retryMs !== undefined) db.prepare("UPDATE effect SET state='queued',next=?,lease=0 WHERE key=? AND attempts=?").run(Date.now() + retryMs, job.key, job.attempts);
    else db.prepare("UPDATE effect SET state='done',lease=0 WHERE key=? AND attempts=?").run(job.key, job.attempts);
  }
  draft(id: string): CorrectionDraft | undefined {
    return decode(this.open().prepare('SELECT body FROM draft WHERE id=? AND expires>?').get(id, Date.now()));
  }
  draftByMessage(messageId: string): CorrectionDraft | undefined {
    if (!this.db && !existsSync(this.path())) return undefined;
    return decode(this.open().prepare('SELECT d.body FROM draft_message m JOIN draft d ON d.id=m.draft_id WHERE m.message=?').get(messageId));
  }
  activeDraft(accountId: string, excludeIdPrefix?: string): CorrectionDraft | undefined {
    const exclude = excludeIdPrefix ? ' AND substr(id,1,length(?))<>?' : '';
    const rows = this.open().prepare(`SELECT body FROM draft WHERE account=? AND expires>?${exclude} ORDER BY expires DESC LIMIT 15`)
      .all(accountId, Date.now(), ...(excludeIdPrefix ? [excludeIdPrefix, excludeIdPrefix] : []));
    const candidates = rows.map(row => decode<CorrectionDraft>(row)!).filter(row => !row.submittedId);
    return candidates.length === 1 ? candidates[0] : undefined;
  }
  saveDraft(draft: CorrectionDraft) {
    this.open().prepare('INSERT INTO draft(id,account,expires,body) VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET expires=excluded.expires,body=excluded.body')
      .run(draft.id, draft.owner.accountId, draft.expiresAt, JSON.stringify(draft));
    if (draft.messageId) this.open().prepare('INSERT OR IGNORE INTO draft_message(message,draft_id) VALUES(?,?)').run(draft.messageId, draft.id);
  }
  stagePicture({ id, accountId, mime, bytes }: { id: string; accountId: string; mime: string; bytes: Buffer }) {
    const db = this.open();
    db.prepare('DELETE FROM picture WHERE expires<=? AND record_id IS NULL').run(Date.now());
    const existing = db.prepare('SELECT account FROM picture WHERE id=?').get(id);
    if (existing?.account === accountId) return;
    const count = db.prepare('SELECT count(*) AS n FROM picture WHERE account=? AND record_id IS NULL').get(accountId);
    if (Number(count?.n) >= 12) throw new ConflictException('待提交补卡图片过多，请稍后再上传');
    db.prepare('INSERT INTO picture(id,account,expires,mime,bytes) VALUES(?,?,?,?,?)')
      .run(id, accountId, Date.now() + 2 * 3_600_000, mime, bytes);
  }
  bindPictures(record: CorrectionRecord) {
    for (const id of record.evidenceIds) {
      const result = this.open().prepare('UPDATE picture SET record_id=? WHERE id=? AND account=? AND expires>? AND (record_id IS NULL OR record_id=?)')
        .run(record.id, id, record.owner.accountId, Date.now(), record.id);
      if (!result.changes) throw new ConflictException('补卡图片无效或已过期，请重新上传');
    }
  }
  picture(id: string, recordId: string): { mime: string; bytes: Buffer } | undefined {
    const row = this.open().prepare('SELECT mime,bytes FROM picture WHERE id=? AND record_id=?').get(id, recordId);
    if (!row) return undefined;
    return { mime: String(row.mime), bytes: Buffer.from(row.bytes as Uint8Array) };
  }
}

function decode<T = CorrectionRecord>(row?: Record<string, unknown>): T | undefined {
  return row ? JSON.parse(String(row.body)) as T : undefined;
}
