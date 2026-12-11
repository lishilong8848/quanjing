import { ServiceUnavailableException } from '@nestjs/common';
import { closeSync, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';

const MARKER = /^[A-Za-z0-9_-]{43}$/u;
const missing = (error: unknown) => (error as NodeJS.ErrnoException)?.code === 'ENOENT';
const unavailable = () => new ServiceUnavailableException('登录退出记录暂不可用，请重试');

/** A short-lived, atomic marker per logged-out session family, separate from the configuration revision. */
export class AccessSessionRevocations {
  private nextCleanup = 0;

  constructor(private readonly directory: string, private readonly lifetime: number) {}

  contains(fingerprint: string): boolean {
    try {
      if (!MARKER.test(fingerprint) || !lstatSync(this.directory).isDirectory()) throw unavailable();
      if (!lstatSync(join(this.directory, fingerprint)).isFile()) throw unavailable();
      return true;
    } catch (error) {
      if (missing(error)) return false;
      throw unavailable();
    }
  }

  revoke(fingerprint: string): void {
    const path = join(this.directory, fingerprint);
    try {
      if (!MARKER.test(fingerprint)) throw unavailable();
      mkdirSync(this.directory, { recursive: true });
      if (!lstatSync(this.directory).isDirectory()) throw unavailable();
      let handle: number;
      try {
        handle = openSync(path, 'wx', 0o600);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST' && this.contains(fingerprint)) return;
        throw error;
      }
      try { fsyncSync(handle); } finally { closeSync(handle); }
    } catch { throw unavailable(); }
    this.cleanup(Date.now());
  }

  private cleanup(now: number): void {
    if (now < this.nextCleanup) return;
    this.nextCleanup = now + 60 * 60 * 1000;
    try {
      for (const entry of readdirSync(this.directory, { withFileTypes: true })) {
        if (!entry.isFile() || !MARKER.test(entry.name)) continue;
        const path = join(this.directory, entry.name);
        try {
          const state = lstatSync(path);
          if (state.isFile() && now - state.mtimeMs > this.lifetime) unlinkSync(path);
        } catch { /* Another worker may have removed it. Leaving a marker is safe. */ }
      }
    } catch { /* Cleanup must not affect an already committed logout. */ }
  }
}
