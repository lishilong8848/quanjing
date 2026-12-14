import type { LedgerQuery } from '@shared/equipment-ledger.interface';
import { getEquipmentHistoryDevices, getLedgerItems } from './api';

// The first list and repair requests need the authorized query, not the dashboard response.
// Each response has one consumer. Never reuse a page under a different snapshot or filter.
export function startLedgerReads(query: LedgerQuery, signal: AbortSignal) {
  // The first dashboard may have failed or stayed empty through a long refresh.
  const started = Date.now();
  const usable = () => !signal.aborted && Date.now() - started < 30_000;
  let items: ReturnType<typeof getLedgerItems> | undefined = getLedgerItems(query, signal);
  let repairs: ReturnType<typeof getEquipmentHistoryDevices> | undefined = getEquipmentHistoryDevices(false, signal);
  // The dashboard may fail or be left before either component mounts.
  void items.catch(() => undefined);
  void repairs.catch(() => undefined);
  return {
    async page(current: LedgerQuery, snapshotId: string, currentSignal: AbortSignal) {
      const pending = items;
      items = undefined;
      if (pending && current === query && usable()) {
        const result = await pending;
        if (result.snapshotId === snapshotId) return result;
      }
      return getLedgerItems(current, currentSignal);
    },
    devices(force: boolean, currentSignal: AbortSignal) {
      const pending = repairs;
      repairs = undefined;
      return pending && usable() && !force ? pending : getEquipmentHistoryDevices(force, currentSignal);
    },
  };
}

export type LedgerOpeningReads = ReturnType<typeof startLedgerReads>;

// Poll twice promptly only when nothing is visible, then resume the normal background cadence.
export function ledgerPollDelay(waitedMs: number, hasSnapshot: boolean, normalMs: number) {
  if (hasSnapshot || waitedMs >= 650) return normalMs;
  return waitedMs < 250 ? 250 : 400;
}
