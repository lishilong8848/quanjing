import { ConflictException, ForbiddenException, HttpException, Inject, Injectable, Optional, ServiceUnavailableException, type OnModuleDestroy } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { inventoryBorrowLedgerPath } from '../inventory-management/inventory-borrow.store';
import type { RepairPart, RepairPartLine, RepairPartsContext, RepairPartsDocument, RepairPartsOp } from '../../../shared/repair-parts.interface';

export interface PartsLine extends Omit<RepairPartLine, 'actions'> {
  documents: Partial<Record<RepairPartsDocument, string>>;
  pending?: { op: RepairPartsOp; mutationId: string; actor: string; previous: string; startedAt: number };
  rejectedMutation?: string;
  fingerprint?: string;
  outboundVersion?: number;
  returnStatus?: string;
  submittedImmediate?: boolean;
}
export interface PartsRecord extends Omit<RepairPart, 'lines'> {
  owner: string;
  lines: PartsLine[];
}
export interface PartsMutation { id: string; hash: string }
export interface Allocation { kind: RepairPartsDocument; recordId: string; quantity: number; lineId: string }
export const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
export function stale(): never { throw new ConflictException('备件需求或可关联数量已变化，请刷新后重试'); }

export function repairPartsLedgerPath() {
  const override = process.env.REPAIR_PARTS_DB_PATH?.trim();
  return override ? resolve(override) : resolve(dirname(inventoryBorrowLedgerPath()), 'repair-parts.sqlite');
}

@Injectable()
export class RepairPartsStore implements OnModuleDestroy {
  private db?: DatabaseSync;
  constructor(@Optional() @Inject('REPAIR_PARTS_DB_PATH') private readonly file = repairPartsLedgerPath()) {}

  private open() {
    if (this.db) return this.db;
    let sqlite: typeof import('node:sqlite');
    try {
      sqlite = require('node:sqlite') as typeof import('node:sqlite');
    } catch {
      throw new ServiceUnavailableException('当前运行环境不支持备件账本');
    }
    if (this.file !== ':memory:') mkdirSync(dirname(this.file), { recursive: true });
    const db = new sqlite.DatabaseSync(this.file);
    db.exec(`
      PRAGMA busy_timeout=1500;
      PRAGMA journal_mode=WAL;
      PRAGMA synchronous=FULL;
      CREATE TABLE IF NOT EXISTS parts(id TEXT PRIMARY KEY, scope TEXT, repair TEXT, followup TEXT, version INTEGER, body TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS context ON parts(scope,repair,followup);
      CREATE VIEW IF NOT EXISTS part_groups AS
        SELECT scope, repair, followup, version, json_extract(body,'$.specialty') specialty,
          EXISTS(SELECT 1 FROM json_each(body,'$.lines') l WHERE json_extract(l.value,'$.source')='purchase') purchasing
        FROM parts;
      -- Seed old ledgers only on creation. Future saves advance their own group in the same transaction.
      CREATE TABLE IF NOT EXISTS part_changes AS
        SELECT scope, specialty, purchasing, SUM(version) counter FROM part_groups GROUP BY scope,specialty,purchasing;
      CREATE UNIQUE INDEX IF NOT EXISTS change_scope ON part_changes(scope,specialty,purchasing);
      CREATE TABLE IF NOT EXISTS waiting_parts AS
        SELECT DISTINCT p.id part, p.scope scope, json_extract(l.value,'$.assignee') assignee
        FROM parts p, json_each(p.body,'$.lines') l WHERE json_extract(l.value,'$.status')='待接单';
      CREATE UNIQUE INDEX IF NOT EXISTS waiting_assignee ON waiting_parts(assignee,scope,part);
      CREATE INDEX IF NOT EXISTS waiting_part ON waiting_parts(part);
      CREATE TABLE IF NOT EXISTS requests(id TEXT PRIMARY KEY, hash TEXT, part TEXT);
      CREATE TABLE IF NOT EXISTS failures(id TEXT PRIMARY KEY, status INTEGER);
      CREATE TABLE IF NOT EXISTS nonces(id TEXT PRIMARY KEY, expiry INTEGER);
      CREATE TABLE IF NOT EXISTS allocations(kind TEXT, record TEXT, line TEXT, qty INTEGER, PRIMARY KEY(kind,record,line));
    `);
    return this.db = db;
  }
  onModuleDestroy() { this.db?.close(); this.db = undefined; }

  private atomic<T>(fn: (db: DatabaseSync) => T): T {
    const db = this.open();
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn(db);
      db.exec('COMMIT');
      return result;
    } catch (error) { db.exec('ROLLBACK'); throw error; }
  }

  claimNonce(id: string, expiry: number) {
    this.atomic(db => {
      const now = Math.floor(Date.now() / 1000);
      db.prepare('DELETE FROM nonces WHERE expiry < ?').run(now);
      if (expiry < now || !db.prepare('INSERT OR IGNORE INTO nonces VALUES(?,?)').run(id, expiry).changes) {
        throw new ForbiddenException('请求已过期或重复');
      }
    });
  }

  list({ scope, repairId, followupId }: RepairPartsContext): PartsRecord[] {
    return this.open().prepare('SELECT body FROM parts WHERE scope=? AND (? IS NULL OR repair=?) AND (? IS NULL OR followup=?) ORDER BY rowid DESC')
      .all(scope, repairId ?? null, repairId ?? null, followupId ?? null, followupId ?? null)
      .map(row => JSON.parse(String(row.body)));
  }
  waiting(scopes: readonly PartsRecord['scope'][], assignee: string): PartsRecord[] {
    const placeholders = scopes.map(() => '?').join(',');
    return this.open().prepare(`
      SELECT p.body FROM waiting_parts w JOIN parts p ON p.id=w.part
      WHERE w.assignee=? AND w.scope IN (${placeholders}) ORDER BY p.rowid DESC
    `).all(assignee, ...scopes).map(row => JSON.parse(String(row.body)));
  }

  changes(scopes: readonly PartsRecord['scope'][], { repairId, followupId }: RepairPartsContext) {
    const where = 'scope IN (' + scopes.map(() => '?').join(',') + ')';
    const query = repairId || followupId
      ? 'SELECT scope,specialty,purchasing,SUM(version) counter FROM part_groups WHERE ' + where +
        (repairId ? ' AND repair=?' : '') + (followupId ? ' AND followup=?' : '') + ' GROUP BY scope,specialty,purchasing'
      : 'SELECT scope,specialty,purchasing,counter FROM part_changes WHERE ' + where;
    return this.open().prepare(query + ' ORDER BY scope,specialty,purchasing')
      .all(...scopes, ...[repairId, followupId].filter((id): id is string => !!id))
      .map(row => ({ scope: row.scope as PartsRecord['scope'], specialty: String(row.specialty),
        purchasing: row.purchasing === 1, counter: Number(row.counter) }));
  }

  get(id: string): PartsRecord | undefined {
    const row = this.open().prepare('SELECT body FROM parts WHERE id=?').get(id);
    return row && JSON.parse(String(row.body));
  }
  replay(mutation: PartsMutation): PartsRecord | undefined {
    const row = this.open().prepare('SELECT hash,part FROM requests WHERE id=?').get(mutation.id);
    if (!row) return;
    if (row.hash !== mutation.hash) throw new ConflictException('同一操作编号不能更换人员或内容');
    const failed = this.open().prepare('SELECT status FROM failures WHERE id=?').get(mutation.id);
    if (failed) throw new HttpException('原操作确认未成功，请刷新后使用新的操作编号重新提交', Number(failed.status));
    const part = this.get(String(row.part)) ?? stale();
    if (part.lines.some(l => l.pending?.mutationId === mutation.id && l.status.includes('待核对'))) {
      throw new ServiceUnavailableException('原操作结果待核对，请刷新进度，勿重复提交');
    }
    return part;
  }
  allocated(kind: RepairPartsDocument, id: string) {
    const row = this.open().prepare('SELECT SUM(qty) AS qty FROM allocations WHERE kind=? AND record=?').get(kind, id);
    return Number(row?.qty || 0);
  }
  available(kind: RepairPartsDocument, id: string, capacity: number) {
    return Math.max(0, capacity - this.allocated(kind, id));
  }

  // No network I/O inside a transaction. Reserve the version and mutation before dispatch.
  save(part: PartsRecord, expected: number, mutation?: PartsMutation, allocations: Allocation[] = [], settlement?: { id: string; line: PartsLine; failure?: number }): PartsRecord {
    return this.atomic(db => {
      if (mutation) {
        const previous = this.replay(mutation);
        if (previous) return previous;
        db.prepare('INSERT INTO requests VALUES(?,?,?)').run(mutation.id, mutation.hash, part.id);
      }
      const existing = this.get(part.id);
      if (settlement && existing) {
        // A second line can advance this part while the first line awaits its original service.
        const index = existing.lines.findIndex(l => l.id === settlement.line.id && l.pending?.mutationId === settlement.id);
        if (index === -1) return existing;
        existing.lines[index] = settlement.line;
        part = existing;
        expected = existing.version;
        if (settlement.failure) db.prepare('INSERT OR IGNORE INTO failures VALUES(?,?)').run(settlement.id, settlement.failure);
      }
      if ((existing?.version ?? 0) !== expected) stale();
      for (const line of part.lines) {
        if (line.rejectedMutation) {
          db.prepare('INSERT OR IGNORE INTO failures VALUES(?,409)').run(line.rejectedMutation);
          delete line.rejectedMutation;
        }
      }
      for (const { kind, recordId, quantity, lineId } of allocations) {
        const line = part.lines.find(row => row.id === lineId);
        if (!line || !Number.isSafeInteger(quantity) || line.documents[kind] !== recordId ||
          this.available(kind, recordId, quantity) < line.quantity) stale();
        db.prepare('INSERT INTO allocations VALUES(?,?,?,?)').run(kind, recordId, lineId, line.quantity);
      }
      part.version = expected + 1;
      part.used = part.lines.reduce((total, line) => total + line.used, 0);
      part.status = part.used === part.quantity ? '已领用' : part.used ? '部分领用' :
        part.lines.every(line => line.status === part.lines[0].status) ? part.lines[0].status : '办理中';
      db.prepare('INSERT INTO parts VALUES(?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET version=excluded.version,body=excluded.body')
        .run(part.id, part.scope, part.repairId, part.followupId, part.version, JSON.stringify(part));
      db.prepare(`INSERT INTO part_changes(scope,specialty,purchasing,counter) VALUES(?,?,?,1)
        ON CONFLICT(scope,specialty,purchasing) DO UPDATE SET counter=counter+1`)
        .run(part.scope, part.specialty, Number(part.lines.some(line => line.source === 'purchase')));
      db.prepare('DELETE FROM waiting_parts WHERE part=?').run(part.id);
      const waiting = new Set(part.lines.filter(line => line.status === '待接单').map(line => line.assignee));
      for (const assignee of waiting) if (assignee)
        db.prepare('INSERT INTO waiting_parts(part,scope,assignee) VALUES(?,?,?)').run(part.id, part.scope, assignee);
      return part;
    });
  }
}
