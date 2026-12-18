import { type FormEvent, useEffect, useRef, useState } from 'react';
import { ExternalLink, Image as ImageIcon, Loader2 } from 'lucide-react';

import {
  type CorrectionRecord,
  correctionError,
  correctionHttpStatus,
  getAttendanceCorrection,
  getCorrectionImage,
  recordCorrectionOperation,
} from '@/api/attendance-corrections';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog';
import { Textarea } from '@/components/ui/textarea';
import { correctionStatus, formatCorrectionTime, safeDingTalkUrl } from './presentation';

type Operation = 'approve' | 'reject' | 'cancel';
const operationLabels: Record<Operation, string> = {
  approve: '同意补卡', reject: '驳回补卡', cancel: '撤销申请',
};

function EvidencePreview({ id, index }: { id: string; index: number }) {
  const [url, setUrl] = useState('');
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    let objectUrl: string | undefined;
    void getCorrectionImage(id, index, controller.signal).then(
      (blob) => {
        if (controller.signal.aborted) return;
        objectUrl = URL.createObjectURL(blob);
        setUrl(objectUrl);
      },
      (cause: unknown) => {
        if (!controller.signal.aborted) setError(correctionError(cause, '图片预览失败。'));
      },
    );
    return () => {
      controller.abort();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [id, index, attempt]);

  if (url) return <img src={url} alt={`补卡举证图片 ${index + 1}`} className="max-h-[65dvh] w-full object-contain" />;
  if (error) return (
    <div className="flex flex-wrap items-center gap-2">
      <span role="alert" className="text-sm text-rose-700">{error}</span>
      <Button variant="outline" size="sm" onClick={() => { setError(''); setAttempt((value) => value + 1); }}>重试</Button>
    </div>
  );
  return <p role="status" className="py-6 text-center text-sm text-slate-500">正在读取图片…</p>;
}

function OperationDialog({
  record, operation, onClose, onSaved,
}: {
  record: CorrectionRecord;
  operation: Operation;
  onClose: () => void;
  onSaved: (next: CorrectionRecord) => void;
}) {
  const [reason, setReason] = useState('');
  const [error, setError] = useState('');
  const [conflict, setConflict] = useState(false);
  const [pending, setPending] = useState<'submit' | 'refresh'>();
  const active = useRef<AbortController | null>(null);
  const submitted = useRef<{ key: string; id: string } | null>(null);
  const revision = useRef(record.revision).current;
  const stale = conflict || revision !== record.revision || (operation === 'cancel' ? !record.canCancel : !record.canApprove);

  useEffect(() => () => active.current?.abort(), []);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (active.current || stale) return;
    const note = reason.trim();
    if (operation === 'reject' && !note) return;
    const key = `${operation}:${revision}:${note}`;
    if (submitted.current?.key !== key) submitted.current = { key, id: crypto.randomUUID() };
    const controller = new AbortController();
    active.current = controller;
    setPending('submit');
    setError('');
    let confirmed = false;
    try {
      const next = await recordCorrectionOperation(record.id, {
        clientMutationId: submitted.current.id,
        revision,
        ...(operation !== 'cancel' ? { decision: operation, ...(note ? { reason: note } : {}) } : {}),
      }, controller.signal);
      if (controller.signal.aborted) return;
      confirmed = true;
      onSaved(next);
      onClose();
    } catch (cause) {
      if (controller.signal.aborted) return;
      if (correctionHttpStatus(cause) === 409) setConflict(true);
      else setError(correctionError(cause, '暂未确认处理结果，可重试或关闭后刷新状态。'));
    } finally {
      if (!confirmed) {
        active.current = null;
        if (!controller.signal.aborted) setPending(undefined);
      }
    }
  }

  async function refreshRecord() {
    if (active.current) return;
    const controller = new AbortController();
    active.current = controller;
    setPending('refresh');
    setError('');
    try {
      const latest = await getAttendanceCorrection(record.id, controller.signal);
      if (controller.signal.aborted) return;
      onSaved(latest);
      onClose();
    } catch (cause) {
      if (!controller.signal.aborted) setError(correctionError(cause, '未能获取最新状态。'));
    } finally {
      active.current = null;
      if (!controller.signal.aborted) setPending(undefined);
    }
  }

  return (
    <Dialog open onOpenChange={(open) => { if (!open && !active.current) onClose(); }}>
      <DialogContent className="sm:max-w-md" showCloseButton={!pending}>
        <DialogTitle>{operationLabels[operation]}</DialogTitle>
        <DialogDescription>{record.applicantName} · {record.workDate} · {record.pointLabel || '补卡'}</DialogDescription>
        <form onSubmit={(event) => void submit(event)} className="space-y-4" aria-busy={Boolean(pending)}>
          {operation === 'reject' && (
            <label className="grid gap-2 text-sm text-slate-700">
              驳回原因
              <Textarea required disabled={Boolean(pending) || stale} value={reason} maxLength={500} onChange={(event) => setReason(event.target.value)} rows={3} />
            </label>
          )}
          {operation === 'cancel' && <p className="text-sm text-slate-600">{record.status === 'completed'
            ? '此申请已回写。撤销后系统将尝试按原记录撤回本次补卡结果。'
            : '撤销后这笔申请不会继续审批。'}</p>}
          {(error || stale) && <p role="alert" className="text-sm text-rose-700">{error || (revision !== record.revision
            ? `申请已更新，当前状态为「${correctionStatus(record).label}」，请返回核对。`
            : '记录状态已变化，请先刷新这条记录。')}</p>}
          <div className="flex flex-wrap justify-end gap-2">
            <Button type="button" variant="outline" disabled={Boolean(pending)} onClick={onClose}>返回</Button>
            {stale ? (
              <Button type="button" disabled={Boolean(pending)} onClick={() => void refreshRecord()}>
                {pending && <Loader2 className="size-4 animate-spin" aria-hidden="true" />}
                {pending ? '刷新中…' : '刷新这条记录'}
              </Button>
            ) : (
              <Button type="submit" variant={operation === 'approve' ? 'default' : 'destructive'}
                disabled={Boolean(pending) || (operation === 'reject' && !reason.trim())}
              >
                {pending && <Loader2 className="size-4 animate-spin" aria-hidden="true" />}
                {pending ? '提交中…' : operationLabels[operation]}
              </Button>
            )}
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}

export function CorrectionRecordCard({ record, onSaved }: { record: CorrectionRecord; onSaved: (next: CorrectionRecord) => void }) {
  const [evidenceIndex, setEvidenceIndex] = useState<number>();
  const [operation, setOperation] = useState<Operation>();
  const status = correctionStatus(record);
  const isDingTalk = record.source === 'dingtalk' || record.dingTalkNative;
  const originalUrl = isDingTalk ? safeDingTalkUrl(record.originalUrl) : undefined;
  const evidenceCount = Math.min(3, Math.max(0, record.evidenceCount || 0));

  return (
    <article className="min-w-0 space-y-3 rounded-lg border border-slate-200 p-3.5" aria-label={`${record.applicantName} ${record.workDate} 补卡申请`}>
      <div className="flex min-w-0 flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <h3 className="break-words text-sm font-semibold text-slate-900">{record.applicantName} · {record.pointLabel || '补卡'}</h3>
          <p className="mt-0.5 text-xs text-slate-500">归属日 {record.workDate || '—'} · {record.source === 'dingtalk' ? '钉钉原生补卡' : record.dingTalkNative ? '全景补卡审批' : '全景补卡'}</p>
        </div>
        <span role="status" className={`rounded-full px-2.5 py-1 text-xs font-semibold ${status.tone}`}>{status.label}</span>
      </div>
      <dl className="grid grid-cols-1 gap-x-3 gap-y-2 text-xs sm:grid-cols-2">
        <div><dt className="text-slate-500">计划打卡</dt><dd className="mt-0.5 tabular-nums text-slate-800">{formatCorrectionTime(record.expectedAt)}</dd></div>
        <div><dt className="text-slate-500">实际打卡</dt><dd className="mt-0.5 tabular-nums text-slate-800">{formatCorrectionTime(record.actualAt)}</dd></div>
        {record.reason && <div className="sm:col-span-2"><dt className="text-slate-500">补卡原因</dt><dd className="mt-0.5 whitespace-pre-wrap break-words text-slate-800">{record.reason}</dd></div>}
        {record.detail && <div className="sm:col-span-2"><dt className="text-slate-500">处理说明</dt><dd className="mt-0.5 whitespace-pre-wrap break-words text-slate-800">{record.detail}</dd></div>}
      </dl>
      {record.source === 'dingtalk' && (
        <p className="text-xs text-slate-600">
          照片凭证 {record.nativeEvidenceCount == null ? '请打开钉钉原单查看' : `${record.nativeEvidenceCount} 张（打开钉钉原单查看）`}
        </p>
      )}
      {record.source !== 'dingtalk' && evidenceCount > 0 && (
        <div className="flex flex-wrap gap-2">
          {Array.from({ length: evidenceCount }, (_, index) => (
            <Button key={index} type="button" size="sm" variant="outline" onClick={() => setEvidenceIndex(index)}>
              <ImageIcon aria-hidden="true" />举证 {index + 1}
            </Button>
          ))}
        </div>
      )}
      {originalUrl && (
        <Button asChild size="sm" variant="outline">
          <a href={originalUrl} target="_blank" rel="noopener noreferrer">打开钉钉原单<ExternalLink aria-hidden="true" /></a>
        </Button>
      )}
      {(record.canApprove || record.canCancel) && (
        <div className="flex flex-wrap justify-end gap-2 border-t border-slate-100 pt-3">
          {record.canCancel && <Button size="sm" variant="outline" onClick={() => setOperation('cancel')}>撤销</Button>}
          {record.canApprove && <Button size="sm" variant="outline" onClick={() => setOperation('reject')}>驳回</Button>}
          {record.canApprove && <Button size="sm" onClick={() => setOperation('approve')}>同意</Button>}
        </div>
      )}
      {evidenceIndex != null && (
        <Dialog open onOpenChange={(open) => { if (!open) setEvidenceIndex(undefined); }}>
          <DialogContent>
            <DialogTitle>举证图片 {evidenceIndex + 1}</DialogTitle>
            <DialogDescription className="sr-only">{record.applicantName}的补卡举证</DialogDescription>
            <EvidencePreview key={evidenceIndex} id={record.id} index={evidenceIndex} />
          </DialogContent>
        </Dialog>
      )}
      {operation && <OperationDialog record={record} operation={operation} onSaved={onSaved} onClose={() => setOperation(undefined)} />}
    </article>
  );
}
