import type { ImmersiveSandboxDocument, ImmersiveSandboxPrefetch } from '@/api/immersive-sandbox';

const MAX_BYTES = 128 * 1024 * 1024;
const documentBytes = (document: ImmersiveSandboxDocument) => document.blob.size + (document.model?.size ?? 0);

// Keep only decoded documents for the current authorization scope; the reader still revalidates every open.
export function createSandboxPlaybackCache(deviceMemoryGB = 0) {
  const documentLimit = deviceMemoryGB >= 4 ? 8 : 4;
  const documents = new Map<string, ImmersiveSandboxDocument>();
  const pending = new Map<string, ImmersiveSandboxPrefetch & { controller: AbortController; bytes: number }>();
  const speculative = new Set<string>();
  let bytes = 0;
  const cancel = (id: string) => {
    pending.get(id)?.controller.abort();
    pending.delete(id);
  };
  const remove = (id: string) => {
    cancel(id);
    speculative.delete(id);
    const document = documents.get(id);
    if (!document) return;
    bytes -= documentBytes(document);
    documents.delete(id);
  };
  const reserved = () => Array.from(pending.values()).reduce((n, item) => n + item.bytes, 0);
  const hasRoom = (size: number) =>
    documents.size + pending.size < documentLimit && bytes + reserved() + size <= MAX_BYTES;
  return {
    peek: (id: string) => documents.get(id),
    has: (id: string) => documents.has(id) || pending.has(id),
    remove,
    cancelExcept(keep: ReadonlySet<string>) {
      for (const id of pending.keys()) if (!keep.has(id)) cancel(id);
    },
    // Download data only. A speculative response never creates an iframe or runs scene scripts.
    prepare(id: string, estimatedBytes: number, intent: boolean,
      load: (signal: AbortSignal, onVersion: (etag: string) => void) => Promise<ImmersiveSandboxDocument>) {
      if (documents.has(id) || pending.has(id) || !Number.isSafeInteger(estimatedBytes) ||
          estimatedBytes <= 0 || estimatedBytes > MAX_BYTES) return;
      if (intent) {
        for (const key of pending.keys()) {
          if (pending.size < 2 && hasRoom(estimatedBytes)) break;
          cancel(key);
        }
        for (const key of speculative) {
          if (hasRoom(estimatedBytes)) break;
          remove(key);
        }
      }
      if (pending.size >= 2 || !hasRoom(estimatedBytes)) return;
      const controller = new AbortController();
      let mark!: (value: string | null) => void;
      const version = new Promise<string | null>(resolve => { mark = resolve; });
      const document = load(controller.signal, mark).catch(() => null).then(result => {
        mark(result?.etag ?? null);
        if (controller.signal.aborted) return null;
        if (pending.get(id)?.controller === controller) {
          pending.delete(id);
          if (result && hasRoom(documentBytes(result))) {
            documents.set(id, result);
            speculative.add(id);
            bytes += documentBytes(result);
          }
        }
        return result;
      });
      pending.set(id, { controller, bytes: estimatedBytes, version, document });
      return document;
    },
    take(id: string, signal: AbortSignal) {
      const job = pending.get(id);
      if (!job) return;
      pending.delete(id);
      const stop = () => job.controller.abort();
      signal.addEventListener('abort', stop, { once: true });
      if (signal.aborted) stop();
      void job.document.finally(() => signal.removeEventListener('abort', stop));
      return job;
    },
    clear() {
      for (const id of pending.keys()) cancel(id);
      speculative.clear();
      documents.clear();
      bytes = 0;
    },
    remember(id: string, document: ImmersiveSandboxDocument) {
      remove(id);
      const size = documentBytes(document);
      if (size > MAX_BYTES) return;
      for (const key of pending.keys()) {
        if (hasRoom(size)) break;
        cancel(key);
      }
      while (documents.size >= documentLimit || bytes + size > MAX_BYTES) {
        const oldest = documents.keys().next();
        if (oldest.done) break;
        remove(oldest.value);
      }
      documents.set(id, document);
      bytes += size;
    },
  };
}

export type SandboxPlaybackCache = ReturnType<typeof createSandboxPlaybackCache>;
