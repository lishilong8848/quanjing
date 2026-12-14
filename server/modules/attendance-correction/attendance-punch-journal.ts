import { createHash } from 'node:crypto';
import type { AttendanceDelivery } from '../duty-schedule/attendance-live-evidence';
import type { Db } from './attendance-correction.store';
import type { AttendancePunch } from './attendance-correction.stream';

const DAY = 86400000;
const hash = (parts: unknown[]) =>
  createHash('sha256').update(JSON.stringify(parts)).digest('hex');
export const punchSubject = (org: string, user: string) => hash([org, user]);

export const attendanceJournalSchema = `
 CREATE TABLE IF NOT EXISTS attendance_punch (
   subject TEXT NOT NULL, at INTEGER NOT NULL, replay INTEGER NOT NULL, event TEXT NOT NULL,
   born INTEGER, received INTEGER NOT NULL, direction TEXT, base INTEGER, PRIMARY KEY(subject,at,replay));
 CREATE INDEX IF NOT EXISTS attendance_expiry ON attendance_punch(at);
 CREATE TABLE IF NOT EXISTS attendance_watch (
   id TEXT PRIMARY KEY, expires INTEGER NOT NULL, revision INTEGER NOT NULL, body TEXT NOT NULL,
   dirty INTEGER NOT NULL DEFAULT 0, due INTEGER NOT NULL DEFAULT 0, attempts INTEGER NOT NULL DEFAULT 0);
 CREATE TABLE IF NOT EXISTS attendance_target (
   watch TEXT NOT NULL, subject TEXT NOT NULL, start INTEGER NOT NULL, end INTEGER NOT NULL,
   PRIMARY KEY(watch,subject,start));
 CREATE INDEX IF NOT EXISTS attendance_subject ON attendance_target(subject,start);
 CREATE TABLE IF NOT EXISTS attendance_connection (id INTEGER PRIMARY KEY, offline INTEGER, last INTEGER);
`;

export interface PunchTarget {
  subject: string;
  start: number;
  end: number;
}
export interface Watch<T> {
  id: string;
  revision: number;
  attempts: number;
  body: T;
}
export class AttendancePunchJournal {
  constructor(
    private readonly open: () => Db,
    private readonly transaction: <T>(work: () => T) => T,
  ) {}
  // Called inside the same transaction as self_punch. Never persist a raw event.
  admit(org: string, rows: AttendancePunch[], now: number) {
    const db = this.open();
    const add = db.prepare(
      'INSERT OR IGNORE INTO attendance_punch VALUES(?,?,?,?,?,?,?,?)',
    );
    const dirty =
      db.prepare(`UPDATE attendance_watch SET dirty=1,revision=revision+1,attempts=0,due=0
      WHERE expires>? AND id IN (SELECT watch FROM attendance_target WHERE subject=? AND ? BETWEEN start AND end)`);
    let count = 0;
    for (const row of rows) {
      if (
        !Number.isSafeInteger(row.at) ||
        row.at < now - 7 * DAY ||
        row.at > now + 60000
      )
        continue;
      const subject = punchSubject(org, row.userId);
      if (
        add.run(
          subject,
          row.at,
          Number(!!row.replay),
          hash([org, row.eventId, subject, row.at]),
          row.born ?? null,
          now,
          row.direction ?? null,
          row.base ?? null,
        ).changes
      ) {
        dirty.run(now, subject, row.at);
        count++;
      }
    }
    if (count)
      db.prepare(
        'INSERT INTO attendance_connection(id,last) VALUES(1,?) ON CONFLICT(id) DO UPDATE SET last=excluded.last',
      ).run(now);
    this.prune(now);
    return count;
  }
  private prune(now: number) {
    const db = this.open();
    db.prepare('DELETE FROM attendance_punch WHERE at<?').run(now - 7 * DAY);
    db.prepare(
      'DELETE FROM attendance_target WHERE watch IN (SELECT id FROM attendance_watch WHERE expires<=?)',
    ).run(now);
    db.prepare('DELETE FROM attendance_watch WHERE expires<=?').run(now);
  }
  connected(online: boolean, now = Date.now()) {
    this.transaction(() => {
      const db = this.open();
      if (!online) {
        db.prepare(
          'INSERT INTO attendance_connection(id,offline) VALUES(1,?) ON CONFLICT(id) DO UPDATE SET offline=coalesce(offline,excluded.offline)',
        ).run(now);
        return;
      }
      const gap = db
        .prepare('SELECT offline FROM attendance_connection WHERE id=1')
        .get()?.offline;
      if (typeof gap === 'number') {
        db.prepare(
          `UPDATE attendance_watch SET dirty=1,revision=revision+1 WHERE expires>? AND id IN
          (SELECT watch FROM attendance_target WHERE end>=? AND start<=?)`,
        ).run(now, gap, now);
      }
      db.exec('UPDATE attendance_connection SET offline=NULL WHERE id=1');
      this.prune(now);
    });
  }
  punches(t: PunchTarget) {
    return this.open()
      .prepare(
        'SELECT at,received,born,replay,direction,base FROM attendance_punch WHERE subject=? AND at BETWEEN ? AND ? ORDER BY at',
      )
      .all(t.subject, t.start, t.end);
  }
  // Recheck the handoff window so that events committed during card delivery are not lost.
  watch(
    id: string,
    body: AttendanceDelivery,
    targets: PunchTarget[],
    from: number,
    expires: number,
  ) {
    this.transaction(() => {
      const db = this.open();
      const created = db
        .prepare(
          'INSERT OR IGNORE INTO attendance_watch(id,expires,revision,body) VALUES(?,?,1,?)',
        )
        .run(id, expires, JSON.stringify(body));
      if (!created.changes) {
        // A retry can acquire a different execution ID, but cannot lose prior delivery receipts.
        const prior = db
          .prepare('SELECT body FROM attendance_watch WHERE id=?')
          .get(id);
        const old = JSON.parse(String(prior!.body)) as AttendanceDelivery;
        const next = body;
        if (old.pending) return;
        const personal = [
          ...new Map(
            [...old.personal, ...next.personal].map((row) => [
              row.messageId,
              row,
            ]),
          ).values(),
        ];
        db.prepare('UPDATE attendance_watch SET body=? WHERE id=?').run(
          JSON.stringify({ ...next, personal, brief: next.brief ?? old.brief }),
          id,
        );
        db.prepare('DELETE FROM attendance_target WHERE watch=?').run(id);
      }
      const add = db.prepare(
        'INSERT OR IGNORE INTO attendance_target VALUES(?,?,?,?)',
      );
      for (const t of targets) add.run(id, t.subject, t.start, t.end);
      db.prepare(
        `UPDATE attendance_watch SET dirty=1 WHERE id=? AND EXISTS(
        SELECT 1 FROM attendance_target t JOIN attendance_punch p ON p.subject=t.subject AND p.at BETWEEN t.start AND t.end
        WHERE t.watch=? AND p.received>=?)`,
      ).run(id, id, from);
    });
  }
  due<T>(now = Date.now()) {
    return this.open()
      .prepare(
        'SELECT id,revision,attempts,body FROM attendance_watch WHERE dirty=1 AND due<=? AND expires>? ORDER BY due LIMIT 8',
      )
      .all(now, now)
      .map((row) => ({
        id: String(row.id),
        revision: Number(row.revision),
        attempts: Number(row.attempts),
        body: JSON.parse(String(row.body)) as T,
      }));
  }
  checkpoint<T>(job: Watch<T>) {
    this.open()
      .prepare('UPDATE attendance_watch SET body=? WHERE id=?')
      .run(JSON.stringify(job.body), job.id);
  }
  finish<T>(job: Watch<T>, retry: boolean, now = Date.now()) {
    const attempts = retry ? job.attempts + 1 : 0;
    const delay =
      [3000, 15000, 60000, 300000, 1800000][attempts - 1] ?? 3600000;
    this.open()
      .prepare(
        'UPDATE attendance_watch SET dirty=?,due=?,attempts=? WHERE id=? AND revision=?',
      )
      .run(
        Number(retry && attempts <= 6),
        retry ? now + delay : 0,
        attempts,
        job.id,
        job.revision,
      );
  }
  diagnostics() {
    const db = this.open();
    return {
      ...db
        .prepare('SELECT last,offline FROM attendance_connection WHERE id=1')
        .get(),
      ...db
        .prepare(
          'SELECT count(*) as events,max(received-born) as maxDelayMs FROM attendance_punch WHERE replay=0',
        )
        .get(),
      ...db
        .prepare(
          'SELECT count(*) as watches,sum(dirty) as pending,sum(attempts>6) as stalled FROM attendance_watch',
        )
        .get(),
    };
  }
}
