import type { RepairPart, RepairPartsDocument, RepairPartsOp } from './contract';
import { inventoryDashboardReads, inventoryItemReads, inventoryMovementOptionReads, inventoryMovementReads,
  pendingPurchaseReads } from '../pages/InventoryManagement/inventory-read-cache';

export type NativeView = RepairPartsDocument | 'ledger' | 'pending';
const views: NativeView[] = ['inbound','outbound','borrow','purchase','ledger','pending'];
const listeners = new Set<(views: ReadonlySet<NativeView>) => void>();
const pending = new Set<NativeView>();
let timer: number | undefined;
let lastRead = 0;

// Only announce invalidations. Each tab reads its current authorized page with its existing filters.
const channel = typeof window !== 'undefined' && window.BroadcastChannel
  ? new BroadcastChannel('panorama-repair-parts-changes') : null;
if (channel) channel.onmessage = event => {
  if (Array.isArray(event.data)) queue(views.filter(view => event.data.includes(view)));
};

function flush() {
  timer = undefined;
  if (document.hidden || !pending.size) return;
  const changed = new Set(pending);
  pending.clear();
  lastRead = Date.now();
  for (const listener of listeners) listener(changed);
}
function queue(changed: NativeView[]) {
  if (!changed.length) return;
  if (changed.includes('ledger')) {
    inventoryDashboardReads.expire();
    inventoryItemReads.expire();
    inventoryMovementOptionReads.expire();
  }
  if (changed.some(view => view === 'inbound' || view === 'outbound' || view === 'borrow'))
    inventoryMovementReads.expire();
  if (changed.includes('pending')) pendingPurchaseReads.expire();
  for (const view of changed) pending.add(view);
  if (timer === undefined && !document.hidden)
    timer = window.setTimeout(flush,Math.max(90, lastRead + 700 - Date.now()));
}
function resume() {
  if (!document.hidden && pending.size && timer === undefined) flush();
}
// Each visible page has its own version baseline. Never echo a server signal through BroadcastChannel.
export function refreshVisibleNativePage() {
  if (!document.hidden && listeners.size) queue(views);
}
export function onNativeRefresh(listener: (views: ReadonlySet<NativeView>) => void) {
  listeners.add(listener);
  document.addEventListener('visibilitychange',resume);
  if (pending.size && timer === undefined && !document.hidden) timer = window.setTimeout(flush,90);
  return () => {
    listeners.delete(listener);
    if (!listeners.size) document.removeEventListener('visibilitychange',resume);
  };
}

export function affectedViews(before: RepairPart[], after: RepairPart[], op?: RepairPartsOp) {
  const changed = new Set<NativeView>();
  const previous = new Map(before.flatMap(part => part.lines.map(line => [line.id,line] as const)));
  for (const item of after) for (const line of item.lines) {
    const old = previous.get(line.id);
    const docs = line.documents;
    const used = (line.used ?? 0) !== (old?.used ?? 0);
    const status = old?.status !== line.status || old?.revision !== line.revision;
    const current = docs?.outbound ? 'outbound' : docs?.inbound ? 'inbound' : docs?.purchase ? 'purchase'
      : docs?.borrow ? 'borrow' : undefined;
    if (used) { changed.add('ledger'); changed.add('outbound'); }
    if (docs?.outbound && (old?.documents?.outbound !== docs.outbound || status)) changed.add('outbound');
    if (docs?.inbound && old?.documents?.inbound !== docs.inbound) {
      changed.add('inbound'); changed.add('ledger');
      if (docs.purchase) { changed.add('purchase'); changed.add('pending'); }
    }
    if (docs?.borrow && (old?.documents?.borrow !== docs.borrow || status && current === 'borrow')) {
      changed.add('borrow');
      if (old?.documents?.borrow !== docs.borrow || ['已撤销','双方已确认归还'].includes(line.status)) changed.add('ledger');
    }
    if (current === 'purchase' && (old?.documents?.purchase !== docs?.purchase || status)) {
      changed.add('purchase');
      if (line.status.includes('待入库')) changed.add('pending');
    }
  }
  // A command can be accepted before its source document ID is assigned.
  if (op === 'purchase' || op === 'start-purchase' || op === 'approve-purchase' || op === 'reject-purchase' ||
      op === 'order' || op === 'receive') changed.add('purchase');
  if (op === 'receive' || op === 'prepare-category' || op === 'purchase-inbound') changed.add('pending');
  if (op === 'purchase-inbound' || op === 'inbound') changed.add('inbound');
  if (op === 'outbound' || op === 'approve-outbound' || op === 'reject-outbound' || op === 'confirm-outbound')
    changed.add('outbound');
  if (op === 'borrow' || op === 'cancel-borrow' || op === 'report-return' || op === 'extend' || op === 'confirm-receipt')
    changed.add('borrow');
  return [...changed];
}
export function notifyPartsChange(before: RepairPart[], after: RepairPart[], op?: RepairPartsOp) {
  const changed = affectedViews(before,after,op);
  if (!changed.length) return;
  queue(changed);
  channel?.postMessage(changed);
}
