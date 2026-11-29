import { useEffect, useRef, useState } from 'react';
import { Loader2 } from 'lucide-react';
import { inventoryBorrowReturn } from '@/api';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import type { InventoryBorrowReturnAction, InventoryBorrowReturnDetail, InventoryBorrowReturnRequest } from '@shared/inventory-borrow-return';
import { isInventoryReadDenied } from './inventory-read-cache';

const stageLabel: Record<InventoryBorrowReturnDetail['stage'], string> = {
  'awaiting-return': '待借入楼归还',
  'awaiting-receipt': '待借出楼确认收回',
  completed: '双方已确认归还',
  'not-required': '无需归还',
  unverified: '借调记录待核对',
};

function timeLabel(iso: string) {
  return new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit',
    day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date(iso));
}

function offered(detail: InventoryBorrowReturnDetail): InventoryBorrowReturnAction[] {
  if (detail.legacyReadOnly || !detail.revision) return [];
  const choices: InventoryBorrowReturnAction[] = detail.stage === 'awaiting-return'
    ? ['report-return', 'extend'] : detail.stage === 'awaiting-receipt' ? ['confirm-receipt', 'extend'] : [];
  return choices.filter(action => detail.actions.includes(action));
}

export function buildBorrowReturnSubmission(
  detail: InventoryBorrowReturnDetail, action: InventoryBorrowReturnAction, value: string, now = Date.now(),
): InventoryBorrowReturnRequest {
  if (!offered(detail).includes(action)) throw new Error('当前记录或权限已变化，请重新读取');
  if (typeof globalThis.crypto?.randomUUID !== 'function') throw new Error('浏览器无法生成申请编号，请升级后重试');
  const base = { action, revision: detail.revision, clientMutationId: crypto.randomUUID() };
  if (action === 'confirm-receipt') return base;
  const time = Date.parse(value + ':00+08:00');
  if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d$/.test(value) || !Number.isFinite(time) ||
      new Date(time + 8 * 3600_000).toISOString().slice(0, 16) !== value)
    throw new Error(action === 'extend' ? '请填写新的预计归还时间' : '请填写实际归还时间');
  const iso = new Date(time).toISOString();
  if (action === 'report-return') {
    if (time > now) throw new Error('实际归还时间不能晚于当前时间');
    return { ...base, returnedAt: iso };
  }
  if (time <= now || (detail.expectedReturnAt && time === Date.parse(detail.expectedReturnAt)))
    throw new Error('请填写与原计划不同、且晚于当前时间的新的预计归还时间');
  return { ...base, expectedReturnAt: iso };
}

export function readBorrowReturnSubmission(key: string): InventoryBorrowReturnRequest | null {
  const raw = sessionStorage.getItem(key);
  if (raw === null) return null;
  const value = JSON.parse(raw) as InventoryBorrowReturnRequest;
  if (!value || !['extend', 'report-return', 'confirm-receipt'].includes(value.action) ||
      typeof value.clientMutationId !== 'string' || !value.clientMutationId.trim() ||
      typeof value.revision !== 'string' || !value.revision ||
      (value.action === 'extend' && !Number.isFinite(Date.parse(value.expectedReturnAt || ''))) ||
      (value.action === 'report-return' && !Number.isFinite(Date.parse(value.returnedAt || ''))))
    throw new Error('无法读取原提交，请核对借调记录后再办理');
  return value;
}

function errorText(error: unknown) {
  const message = (error as { response?: { data?: {message?: unknown} } })?.response?.data?.message;
  return typeof message === 'string' ? message : error instanceof Error ? error.message : '请求失败，请稍后重试';
}

interface Props {
  recordId: string;
  owner: string | null;
  onClose: () => void;
  onSaved: () => void;
}

export function InventoryBorrowReturnDialog({ recordId, owner, onClose, onSaved }: Props) {
  const key = owner ? 'inventory-borrow:return:' + JSON.stringify([owner,recordId]) : null;
  const [detail, setDetail] = useState<InventoryBorrowReturnDetail | null>(null);
  const [choice, setChoice] = useState<InventoryBorrowReturnAction | null>(null);
  const [value, setValue] = useState('');
  const [pending, setPending] = useState<InventoryBorrowReturnRequest | null>(null);
  const [storageError, setStorageError] = useState('');
  const [feedback, setFeedback] = useState('');
  const [readError, setReadError] = useState('');
  const [success, setSuccess] = useState('');
  const [refresh, setRefresh] = useState(0);
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  useEffect(() => {
    let active = true;
    setDetail(null); setReadError(''); setChoice(null); setValue('');
    try {
      setPending(key ? readBorrowReturnSubmission(key) : null);
      setStorageError(key ? '' : '登录身份尚未确认，请重新登录后办理');
    } catch { setStorageError('无法读取原提交，请恢复浏览器存储后重新读取'); }
    void inventoryBorrowReturn(recordId).then(result => { if (active) setDetail(result); })
      .catch(error => { if (active) setReadError(errorText(error)); });
    return () => { active = false; };
  }, [recordId, key, refresh]);

  function clearIfSame(request: InventoryBorrowReturnRequest) {
    if (key && readBorrowReturnSubmission(key)?.clientMutationId === request.clientMutationId) sessionStorage.removeItem(key);
  }
  async function submit() {
    if (inFlight.current || !key || storageError || !detail || detail.legacyReadOnly || (!pending && !choice)) return;
    setFeedback(''); setSuccess('');
    let request: InventoryBorrowReturnRequest;
    try {
      if (pending) request = pending;
      else {
        request = buildBorrowReturnSubmission(detail, choice!, value);
        try {
          if (readBorrowReturnSubmission(key)) { setRefresh(n => n + 1); return; }
          const encoded = JSON.stringify(request);
          sessionStorage.setItem(key, encoded);
          if (sessionStorage.getItem(key) !== encoded) throw new Error();
        } catch { throw new Error('本次尚未发送。请允许浏览器保存原申请后重试'); }
        setPending(request);
      }
    } catch (error) { setFeedback(errorText(error)); return; }

    inFlight.current = true; setBusy(true);
    try {
      const result = await inventoryBorrowReturn(recordId, request);
      if (result.stage === 'unverified') throw new Error('飞书办理结果仍待核对');
      try { clearIfSame(request); }
      catch { if (mounted.current) setStorageError('操作已保存，原申请标记暂未清除，请恢复浏览器存储后重新读取'); }
      if (mounted.current) {
        setPending(null); setChoice(null); setValue(''); setDetail(result);
        setSuccess(pending ? '原提交已核对' : request.action === 'extend' ? '预计归还时间已更新' :
          request.action === 'report-return' ? '已登记归还，等待借出楼确认收回' : '双方已确认，借调已结束');
      }
      onSaved();
    } catch (error) {
      const code = (error as { response?: { data?: { code?: string } } })?.response?.data?.code;
      if (code === 'BORROW_RETURN_NOT_WRITTEN') {
        try { clearIfSame(request); } catch { /* A retained original remains safe to retry. */ }
        if (mounted.current) { setPending(null); setFeedback(errorText(error)); setRefresh(n => n + 1); }
      } else if (mounted.current) {
        if (isInventoryReadDenied(error)) { setDetail(null); setReadError('当前权限需重新核对'); }
        setFeedback(errorText(error) + '。原提交已保留。');
      }
    } finally { inFlight.current = false; if (mounted.current) setBusy(false); }
  }
  const actions = detail ? offered(detail) : [];
  return (
    <Dialog open onOpenChange={open => { if (!open) onClose(); }}>
      <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-lg">
        <DialogHeader><DialogTitle>借调归还详情</DialogTitle>
          <DialogDescription>{detail?.legacyReadOnly
            ? `历史记录（只读） · ${detail.stage === 'completed' ? '已归还' : stageLabel[detail.stage]}`
            : detail ? stageLabel[detail.stage] : '核对借调记录与办理权限'}</DialogDescription>
        </DialogHeader>
        {detail ? <>
          <div className="rounded-lg border border-blue-100 bg-blue-50/60 px-4 py-3">
            <strong className="break-words text-slate-900">{detail.itemName || '物品待核对'}</strong>
            <p className="mt-1 text-sm text-slate-600">{detail.sku} · {detail.quantity} {detail.unit}</p>
            <p className="mt-1 text-sm">{detail.sourceBuilding} → {detail.destinationBuilding || '去向待核对'}</p>
          </div>
          <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-sm">
            {detail.expectedReturnAt && <><dt>预计归还</dt><dd>{timeLabel(detail.expectedReturnAt)}</dd></>}
            {detail.returnedAt && <><dt>{detail.legacyReadOnly ? '登记归还时间' : '借入楼已归还'}</dt><dd>{timeLabel(detail.returnedAt)} {detail.reportedBy}</dd></>}
            {detail.confirmedAt && <><dt>{detail.legacyReadOnly ? '登记确认时间' : '借出楼已收回'}</dt><dd>{timeLabel(detail.confirmedAt)} {detail.confirmedBy}</dd></>}
          </dl>
          {pending ? <p className="rounded-lg bg-amber-50 p-3 text-sm text-amber-800" role="status">
            {detail.legacyReadOnly ? '缺少原入账凭证，请联系库管核对上次提交。' : busy ? '正在核对提交结果…' : '上次提交结果待核对，可使用原申请重试。'}
          </p> : actions.length > 0 && !storageError && <fieldset className="space-y-3" disabled={busy}>
            <legend className="mb-2 text-sm font-semibold">{detail.stage === 'awaiting-return' ? '物品是否已归还？' : '借出的物品是否已收回？'}</legend>
            <div className="flex flex-wrap gap-3">{actions.map(action =>
              <label key={action} className="flex cursor-pointer items-center gap-2 rounded-md border px-3 py-2 text-sm">
                <input type="radio" name="borrow-return-action" checked={action === choice}
                  onChange={() => { setChoice(action); setValue(''); setFeedback(''); }} />
                {action === 'extend' ? (detail.stage === 'awaiting-return' ? '尚未归还' : '尚未收回') :
                  action === 'report-return' ? '已归还' : '已收回'}
              </label>
            )}</div>
            {(choice === 'report-return' || choice === 'extend') && <label className="block space-y-1 text-sm">
              <span>{choice === 'extend' ? '新的预计归还时间' : '实际归还时间'}（北京时间）</span>
              <Input type="datetime-local" required value={value} onChange={event=>setValue(event.target.value)} />
            </label>}
          </fieldset>}
        </> : !readError && <div className="flex items-center gap-2 text-sm text-slate-500" role="status"><Loader2 className="h-4 w-4 animate-spin"/>正在读取借调详情</div>}
        {(readError || feedback || storageError) && <p className="text-sm text-rose-700" role="alert">{[readError, feedback, storageError].filter(Boolean).join(' ')}</p>}
        {success && <p className="text-sm text-emerald-700" role="status">{success}</p>}
        <DialogFooter>
          <Button type="button" variant="outline" onClick={onClose}>关闭</Button>
          {(readError || storageError) && <Button type="button" variant="outline" onClick={()=>{ setFeedback(''); setRefresh(n=>n+1); }}>重新读取</Button>}
          {detail && !detail.legacyReadOnly && !storageError && (pending || actions.length > 0) && <Button type="button"
            disabled={busy || (!pending && !choice)} onClick={()=>void submit()}>
            {busy ? '提交中…' : pending ? '核对原提交' : '确认提交'}
          </Button>}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
