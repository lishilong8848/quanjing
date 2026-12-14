import { createContext, useContext } from 'react';

// One hand-off from an authorized, committed route to its first consumer.
// Nothing is kept after use, shared between routes, or started on hover.
export function createEntryReads() {
  const pending = new Map<() => Promise<unknown>, { work: Promise<unknown>; controller: AbortController }>();
  const consumed = new Set<() => Promise<unknown>>();
  function start<T>(reader: () => Promise<T>, load?: (signal: AbortSignal) => Promise<T>) {
    if (consumed.has(reader) || pending.has(reader)) return;
    const controller = new AbortController();
    const work = Promise.resolve().then(() => {
      if (controller.signal.aborted) throw new Error('Route left before reading');
      return load ? load(controller.signal) : reader();
    });
    pending.set(reader, { work, controller });
    // A navigation can leave before the component mounts. The consumer still
    // receives the original rejection when it takes this request.
    void work.catch(() => undefined);
  }
  function take<T>(reader: () => Promise<T>, signal?: AbortSignal): Promise<T> | undefined {
    consumed.add(reader);
    const request = pending.get(reader);
    if (!request) return;
    pending.delete(reader);
    // The page now owns cancellation. A session recheck is not a new page.
    if (signal) {
      const cancel = () => request.controller.abort();
      if (signal.aborted) cancel();
      else {
        signal.addEventListener('abort', cancel, { once: true });
        const done = () => signal.removeEventListener('abort', cancel);
        void request.work.then(done, done);
      }
    }
    return request.work as Promise<T>;
  }
  function clear() {
    for (const { controller } of pending.values()) controller.abort();
    pending.clear();
  }
  return { start, take, clear };
}

export const EntryReadsContext = createContext<ReturnType<typeof createEntryReads> | null>(null);
export function useEntryRead() {
  return useContext(EntryReadsContext)?.take;
}
