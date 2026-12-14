import type { ThresholdRecord, ThresholdSnapshot } from '@shared/threshold-management.interface';

export function applyCompletedAdjustments(snapshot: ThresholdSnapshot, updates: ThresholdRecord[]): ThresholdSnapshot {
  const byId = new Map(snapshot.records.map(record => [record.id, record]));
  let changed = false;
  let updatedAt = snapshot.updatedAt;
  for (const update of updates) {
    const current = byId.get(update.id);
    if (!current || current.version > update.version) continue;
    byId.set(update.id, update);
    if (update.updatedAt > updatedAt) updatedAt = update.updatedAt;
    changed = true;
  }
  return changed ? { ...snapshot, updatedAt, records: snapshot.records.map(record => byId.get(record.id)!) } : snapshot;
}

export function watchAdjustmentHistory(
  read: (signal: AbortSignal) => Promise<void>,
  hasActive: () => boolean,
  readContext?: () => void,
  page: EventTarget & { readonly hidden: boolean } = document,
) {
  const controller = new AbortController();
  let reading = false;
  let lastRead = -Infinity;
  let lastContext = -Infinity;
  const tick = () => {
    if (page.hidden) return;
    const now = Date.now();
    if (!reading && now - lastRead >= (hasActive() ? 3_000 : 30_000)) {
      reading = true;
      lastRead = now;
      void read(controller.signal).finally(() => { reading = false; });
    }
    if (readContext && now - lastContext >= 30_000) {
      lastContext = now;
      readContext();
    }
  };
  tick();
  const timer = setInterval(tick, 3_000);
  page.addEventListener('visibilitychange', tick);
  return () => {
    controller.abort();
    clearInterval(timer);
    page.removeEventListener('visibilitychange', tick);
  };
}
