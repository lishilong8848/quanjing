import { useEffect, useRef, useState } from 'react';
import { inventoryBorrowCancel } from '@/api';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import type { InventoryBorrowCancelPreview } from '@shared/inventory-borrow-cancellation';
import type { InventoryMovementItem } from '@shared/inventory-management.interface';

interface Props {
  item: InventoryMovementItem;
  owner: string;
  onClose: () => void;
  onCancelled: () => void;
}

function errorText(error: unknown, fallback: string) {
  const message = (error as { response?: { data?: { message?: unknown } } })?.response?.data?.message;
  return typeof message === 'string' && message ? message : error instanceof Error ? error.message : fallback;
}

export function InventoryBorrowCancelDialog({ item, owner, onClose, onCancelled }: Props) {
  const [preview, setPreview] = useState<InventoryBorrowCancelPreview | null>(null);
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);
  const [submitting, setSubmitting] = useState(false);
  const [cancelled, setCancelled] = useState(false);
  const busy = useRef(false);
  const mounted = useRef(false);
  const key = 'inventory:borrow-cancel:' + JSON.stringify([owner, item.recordId]);

  useEffect(() => {
    let active = true;
    mounted.current = true;
    setPreview(null);
    setError('');
    void inventoryBorrowCancel(item.recordId).then(result => {
      if (!active) return;
      if (result.status === 'cancelled') {
        setCancelled(true);
        onCancelled();
      } else {
        setPreview(result);
      }
    }).catch(cause => { if (active) setError(errorText(cause, '读取失败，请重新核对')); });
    return () => { active = false; mounted.current = false; };
  }, [item.recordId, attempt, onCancelled]);

  async function submit() {
    if (busy.current || !preview || cancelled) return;
    let clientMutationId: string;
    try {
      if (preview.resumeRequired && preview.clientMutationId) {
        clientMutationId = preview.clientMutationId;
      } else {
        const saved = JSON.parse(sessionStorage.getItem(key) || 'null');
        clientMutationId = saved?.revision === preview.revision && typeof saved.clientMutationId === 'string' && saved.clientMutationId
          ? saved.clientMutationId : crypto.randomUUID();
      }
      sessionStorage.setItem(key, JSON.stringify({ clientMutationId, revision: preview.revision }));
    } catch {
      setError('无法保存撤销请求编号，请允许浏览器存储后重试。');
      return;
    }
    busy.current = true;
    setSubmitting(true);
    setError('');
    try {
      await inventoryBorrowCancel(item.recordId, { clientMutationId, revision: preview.revision, ...(preview.resumeRequired ? { resume: true } : {}) });
      if (mounted.current) setCancelled(true);
      onCancelled();
    } catch (cause) {
      if (mounted.current) {
        setPreview(null);
        setError(errorText(cause, '撤销结果待核对'));
      }
    } finally {
      busy.current = false;
      if (mounted.current) setSubmitting(false);
    }
  }

  useEffect(() => {
    if (cancelled) {
      try { sessionStorage.removeItem(key); } catch { /* A confirmed request is safe to reconcile again. */ }
    }
  }, [cancelled, key]);

  return (
    <Dialog open onOpenChange={open => { if (!open) onClose(); }}>
      <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-md">
        <DialogHeader>
          <DialogTitle>删除借调记录</DialogTitle>
          <DialogDescription>{item.name} · {item.sku || '类别号待核对'}</DialogDescription>
        </DialogHeader>
        {cancelled ? <p role="status" className="text-sm text-emerald-700">借调已撤销，记录已从借调清单移除。</p> :
          preview ? <div className="space-y-3 text-sm">
            <p className="rounded-lg border border-slate-200 bg-slate-50 p-3">
              借出 {preview.building} → 借入 {preview.destinationBuilding} · {preview.quantity} {item.unit}
            </p>
            {preview.resumeRequired && <p>原撤销申请已中断。恢复时会核对已执行的步骤，继续完成剩余操作。</p>}
            <p className="font-medium text-rose-700">{preview.stockWillReverse
              ? `撤销后将从${preview.destinationBuilding}扣回 ${preview.quantity} ${item.unit}，并补回${preview.building}库存。借调记录将从清单移除。`
              : '该笔已完成归还。撤销后将从借调清单移除，双方库存不会再次调整。'}</p>
          </div> : !error && <p role="status" className="text-sm text-slate-500">正在核对借调记录和库存…</p>}
        {error && <p role="alert" className="text-sm text-rose-700">{error}</p>}
        <DialogFooter>
          <Button type="button" variant="outline" onClick={onClose}>{cancelled || submitting || error ? '关闭' : '取消'}</Button>
          {!cancelled && (preview ? <Button type="button" disabled={submitting} className="bg-rose-600 text-white hover:bg-rose-700"
            onClick={() => void submit()}>{submitting ? '正在撤销…' : preview.resumeRequired ? '按原申请恢复撤销' : '确认删除并撤销借调'}</Button> :
            error && <Button type="button" variant="outline" onClick={() => setAttempt(n => n + 1)}>核对结果</Button>)}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
