import { createHash, randomUUID } from 'node:crypto';
import { closeSync, existsSync, fsyncSync, linkSync, mkdirSync, openSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const RETRY_MS = 5 * 60_000;
// Feishu IM deduplicates a UUID for an hour. Never repeat an ambiguous send beyond that window.
const SAFE_RETRY_MS = 50 * 60_000;
type Claim =
  | { status: 'send'; uuid: string }
  | { status: 'sent' | 'wait' | 'review' };

/** Immutable markers survive a crash between sending to Feishu and recording message_id. */
function createOnce(path: string, value: unknown): boolean {
  mkdirSync(dirname(path), { recursive: true });
  const temp = path + '.' + randomUUID() + '.tmp';
  const fd = openSync(temp, 'wx', 0o600);
  try {
    try {
      writeFileSync(fd, JSON.stringify(value), 'utf8');
      fsyncSync(fd);
    } finally { closeSync(fd); }
    try { linkSync(temp, path); return true; }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
      throw error;
    }
  } finally { unlinkSync(temp); }
}

export class InventoryBorrowNoticeStore {
  private readonly legacyRoot?: string;
  constructor(private readonly root: string, legacyRoot?: string) {
    if (legacyRoot && resolve(legacyRoot) !== resolve(root)) this.legacyRoot = legacyRoot;
  }

  // Import immutable delivery proofs before deciding whether a previous installation already sent this card.
  private marker(...parts: string[]) {
    const path = join(this.root, ...parts);
    if (!this.legacyRoot || existsSync(path)) return path;
    let raw: string;
    try { raw = readFileSync(join(this.legacyRoot, ...parts), 'utf8'); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return path;
      throw error;
    }
    createOnce(path, JSON.parse(raw));
    return path;
  }

  closed(event: string) { return existsSync(this.marker(digest(event), 'settled.json')); }

  finish(event: string, needsReview: boolean) {
    createOnce(join(this.root, digest(event), 'settled.json'), { event, status: needsReview ? 'review' : 'sent' });
  }

  claim(event: string, openId: string, appId: string, card: object, now: number): Claim {
    const marker = (name: string) => this.marker(digest(event), digest(openId), name);
    if (existsSync(marker('sent.json'))) return { status: 'sent' };
    const fingerprint = digest(JSON.stringify([appId, card]));
    const intent = marker('intent.json');
    const proof = { uuid: randomUUID(), fingerprint, firstAttemptAt: now };
    if (!existsSync(intent)) createOnce(intent, proof);
    const prior = JSON.parse(readFileSync(intent, 'utf8')) as typeof proof;
    if (!/^[0-9a-f-]{36}$/.test(prior.uuid) || prior.fingerprint !== fingerprint ||
      !Number.isSafeInteger(prior.firstAttemptAt) || now < prior.firstAttemptAt || now - prior.firstAttemptAt >= SAFE_RETRY_MS)
      return { status: 'review' };
    const slot = Math.floor((now - prior.firstAttemptAt) / RETRY_MS);
    if (!createOnce(marker(`attempt-${slot}.json`), { at: now })) return { status: 'wait' };
    return { status: 'send', uuid: prior.uuid };
  }

  sent(event: string, openId: string, messageId: string) {
    if (!/^om_[A-Za-z0-9_-]+$/.test(messageId)) throw new Error('借调卡缺少有效送达回执');
    createOnce(join(this.root, digest(event), digest(openId), 'sent.json'), { messageId });
  }
}
