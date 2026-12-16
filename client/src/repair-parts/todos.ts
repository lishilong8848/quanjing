import type { RepairPartsScope, RepairPartsResults } from './contract';
import type { Send } from './fields';

export type AssignedCounts = Partial<Record<RepairPartsScope, number>>;

export function assignedCounts(data: RepairPartsResults['todos'], scopes: RepairPartsScope[]) {
  const counts: AssignedCounts = {};
  const seen = new Set<string>();
  if (!Array.isArray(data?.items) || typeof data.revision !== 'string') throw new Error('待接单数据无效');
  for (const item of data.items) {
    if (!scopes.includes(item.scope) || !item.id || seen.has(item.id) || !Number.isSafeInteger(item.count) || item.count < 1)
      throw new Error('待接单范围或数量异常');
    seen.add(item.id);
    counts[item.scope] = (counts[item.scope] || 0) + item.count;
  }
  return counts;
}

// One local, scoped index read for the whole entry. Never poll each building's full list.
export function watchAssigned(send: Send, scopes: RepairPartsScope[], update: (value: AssignedCounts | null) => void,
  onBusinessChange: () => void) {
  let timer: number | undefined;
  let reading: AbortController | undefined;
  let last = '';
  let businessRevision: string | undefined;
  let stopped = false;
  async function read() {
    if (stopped || reading || document.hidden || !scopes.length) return;
    const request = reading = new AbortController();
    let delay = 1000;
    try {
      const data = await send({action:'todos',scope:scopes[0],scopes},request.signal);
      if (request.signal.aborted) return;
      const counts = assignedCounts(data,scopes);
      if (last !== data.revision || !last) update(counts);
      last = data.revision;
      // Assignment membership may stay identical through an entire inventory workflow.
      if (typeof data.changeRevision === 'string' && data.changeRevision) {
        const changed = businessRevision !== undefined && businessRevision !== data.changeRevision;
        businessRevision = data.changeRevision;
        if (changed) onBusinessChange();
      }
    } catch (error) {
      if (request.signal.aborted) return;
      last = '';
      update(null);
      delay = [401,403].includes((error as {status?:number}).status || 0) ? 60000 : 10000;
    } finally {
      if (reading === request) {
        reading = undefined;
        if (!stopped && !document.hidden) timer = window.setTimeout(read,delay);
      }
    }
  }
  function refresh() {
    window.clearTimeout(timer);
    reading?.abort();
    reading = undefined;
    void read();
  }
  document.addEventListener('visibilitychange',refresh);
  void read();
  return {refresh, stop() {
    stopped = true;
    document.removeEventListener('visibilitychange',refresh);
    window.clearTimeout(timer);
    reading?.abort();
  }};
}
