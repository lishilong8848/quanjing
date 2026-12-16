// Count from the start of a read. A slow upstream response must not extend the next polling interval.
export const REPAIR_PARTS_READ_TTL_MS = 600;
export type PartsReadMode = 'share' | 'cache' | 'fresh';
export class PartsReads {
  private readonly pending = new Map<string, Promise<unknown>>();
  private readonly recent = new Map<string, { at: number; value: unknown }>();

  async get<T>(key: string, read: () => Promise<T>, mode: PartsReadMode = 'share'): Promise<T> {
    if (mode === 'fresh') {
      // Mutations may not reuse a poll that started before the operator confirmed.
      this.clear(key);
      return read();
    }
    const ttl = mode === 'cache' ? REPAIR_PARTS_READ_TTL_MS : 0;
    const now = Date.now();
    const hit = this.recent.get(key);
    if (ttl && hit && now - hit.at < ttl) return hit.value as T;
    const active = this.pending.get(key);
    if (active) return active as Promise<T>;
    const job = read();
    this.pending.set(key, job);
    try {
      const value = await job;
      if (ttl && this.pending.get(key) === job) {
        if (this.recent.size >= 256) this.recent.delete(this.recent.keys().next().value!);
        this.recent.set(key, { at: now, value });
      }
      return value;
    } finally {
      if (this.pending.get(key) === job) this.pending.delete(key);
    }
  }
  clear(key: string) {
    this.pending.delete(key);
    this.recent.delete(key);
  }
}
