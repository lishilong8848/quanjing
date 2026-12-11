import type { ImmersiveSandboxDocument } from '@/api/immersive-sandbox';

const MAX_DOCUMENTS = 4;
const MAX_BYTES = 128 * 1024 * 1024;
const documentBytes = (document: ImmersiveSandboxDocument) => document.blob.size + (document.model?.size ?? 0);

// Keep only decoded documents for the current authorization scope; the reader still revalidates every open.
export function createSandboxPlaybackCache() {
  const documents = new Map<string, ImmersiveSandboxDocument>();
  let bytes = 0;
  const remove = (id: string) => {
    const document = documents.get(id);
    if (!document) return;
    bytes -= documentBytes(document);
    documents.delete(id);
  };
  return {
    peek: (id: string) => documents.get(id),
    remove,
    clear() {
      documents.clear();
      bytes = 0;
    },
    remember(id: string, document: ImmersiveSandboxDocument) {
      remove(id);
      const size = documentBytes(document);
      if (size > MAX_BYTES) return;
      while (documents.size >= MAX_DOCUMENTS || bytes + size > MAX_BYTES) {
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
