import { type FormEvent, useEffect, useId, useRef, useState } from 'react';
import { FileUp, Loader2, X } from 'lucide-react';

import {
  type CorrectionApproverChoices,
  type CorrectionPoint,
  type CorrectionRecord,
  correctionError,
  createAttendanceCorrection,
  getCorrectionPoints,
  uploadCorrectionImage,
} from '@/api/attendance-corrections';
import { clipboardImages, CORRECTION_IMAGE_COUNT, type SelectedImage, mergeCorrectionImages } from '@/api/attendance-correction-evidence-input';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { getShanghaiBusinessDateKey } from '@/pages/MonthlySchedule/business-date';
import { formatCorrectionTime, hasCurrentCorrection } from './presentation';

function imageDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = reader.onabort = () => reject(new Error('图片读取失败'));
    reader.onload = () => {
      if (typeof reader.result !== 'string') return reject(new Error('图片读取失败'));
      resolve(reader.result);
    };
    reader.readAsDataURL(file);
  });
}

function ImageThumbnail({ file }: { file: File }) {
  const [url, setUrl] = useState('');
  useEffect(() => {
    const preview = URL.createObjectURL(file);
    setUrl(preview);
    return () => URL.revokeObjectURL(preview);
  }, [file]);
  return url ? <img src={url} alt="" className="size-10 shrink-0 rounded bg-slate-100 object-cover" /> : null;
}

const APPROVER_DEFAULT = '';

function approverNames(names: string[]) {
  return names.filter(Boolean).join('、');
}

export function CorrectionForm({
  records = [],
  evidenceRequired,
  approverChoices,
  compact = false,
  onSaved,
  onViewRequests,
}: {
  records?: readonly CorrectionRecord[];
  evidenceRequired: boolean;
  approverChoices?: CorrectionApproverChoices | null;
  compact?: boolean;
  onSaved: (record: CorrectionRecord) => void;
  onViewRequests: () => void;
}) {
  const now = Date.now();
  const today = getShanghaiBusinessDateKey(now);
  const yesterday = getShanghaiBusinessDateKey(now - 86_400_000);
  const formId = useId();
  const [workDate, setWorkDate] = useState(today);
  const [pointId, setPointId] = useState('');
  const [actualAt, setActualAt] = useState('');
  const [reason, setReason] = useState('');
  // '' means the server default approver group; only an explicit pick is submitted.
  const [approverAccountId, setApproverAccountId] = useState(APPROVER_DEFAULT);
  const [{ images, error: imageError }, setImageDraft] = useState<{ images: SelectedImage[]; error: string }>({ images: [], error: '' });
  const [dragging, setDragging] = useState(false);
  const imagePicker = useRef<HTMLInputElement>(null);
  const [pointResult, setPointResult] = useState<{ date: string; points: CorrectionPoint[]; error?: string }>();
  const [pointRetry, retryPoints] = useState(0);
  const [saving, setSaving] = useState(false);
  const [feedback, setFeedback] = useState<{ text: string; error?: boolean }>();
  const active = useRef<AbortController | null>(null);
  const confirmed = useRef(false);
  const mutation = useRef<{ key: string; id: string } | null>(null);
  const savedPoints = useRef(new Map<string, string>());

  useEffect(() => () => active.current?.abort(), []);
  useEffect(() => {
    if (!saving && confirmed.current) {
      active.current = null;
      mutation.current = null;
      confirmed.current = false;
    }
  }, [saving, feedback]);

  useEffect(() => {
    if (!workDate) return;
    const controller = new AbortController();
    void getCorrectionPoints(workDate, controller.signal).then(
      (points) => {
        if (!controller.signal.aborted) setPointResult({ date: workDate, points });
      },
      (error: unknown) => {
        if (!controller.signal.aborted) {
          setPointResult({ date: workDate, points: [], error: correctionError(error, '打卡点加载失败。') });
        }
      },
    );
    return () => controller.abort();
  }, [workDate, pointRetry]);

  const currentPoints = pointResult?.date === workDate ? pointResult : undefined;
  const points = currentPoints?.points.filter((point) => point.workDate === workDate) ?? [];
  const selected = points.find((point) => point.id === pointId) ?? (points.length === 1 ? points[0] : undefined);
  const existing = selected && hasCurrentCorrection(records, selected, savedPoints.current.get(selected.id));

  const approverDefaults = (approverChoices?.defaults ?? []).filter((item) => item?.accountId);
  const approverOptions = (approverChoices?.options ?? []).filter((item) => item?.accountId);
  const defaultNames = approverNames(approverDefaults.map((item) => item.name || item.accountId));
  const defaultApproverLabel = approverDefaults.length > 1
    ? `默认（${defaultNames}，任一人审批）`
    : defaultNames ? `默认（${defaultNames}）` : '';
  const missingApprover = !!approverAccountId && !approverOptions.some((person) => person.accountId === approverAccountId);
  const showApprover = missingApprover || Boolean(defaultApproverLabel || approverOptions.length);
  const canSubmit = !!selected && !existing && !missingApprover && (!showApprover || !!defaultApproverLabel || !!approverAccountId)
    && !!actualAt && !!reason.trim() && (!evidenceRequired || images.length > 0);

  function changeWorkDate(date: string) {
    if (workDate === date) return;
    setWorkDate(date);
    setPointId('');
    setActualAt('');
    setPointResult(undefined);
  }

  function addImages(files: File[]) {
    if (active.current || !files.length) return;
    setImageDraft((current) => mergeCorrectionImages(current.images, files));
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (active.current || !selected || !canSubmit) return;
    const controller = new AbortController();
    const { signal } = controller;
    active.current = controller;
    setSaving(true);
    setFeedback(undefined);

    try {
      const evidenceIds: string[] = [];
      for (const image of images) {
        let evidenceId = image.evidenceId;
        if (!evidenceId) {
          const dataUrl = await imageDataUrl(image.file);
          if (signal.aborted) return;
          evidenceId = await uploadCorrectionImage(dataUrl, signal);
        }
        if (signal.aborted) return;
        if (!evidenceId) throw new Error('图片上传结果未确认');
        evidenceIds.push(evidenceId);
        // Preserve successfully uploaded references if another upload or the application fails.
        if (!image.evidenceId) setImageDraft((current) => ({
          ...current,
          images: current.images.map((item) => item.key === image.key ? { ...item, evidenceId } : item),
        }));
      }

      const draft = {
        workDate,
        pointId: selected.id,
        actualAt,
        reason: reason.trim(),
        ...(evidenceIds.length ? { evidenceIds } : {}),
      };
      // The approver is part of the draft identity for the mutation id, but is only
      // sent when the user explicitly picked someone (server default group otherwise).
      const key = JSON.stringify([draft, approverAccountId]);
      if (mutation.current?.key !== key) mutation.current = { key, id: crypto.randomUUID() };
      const record = await createAttendanceCorrection({
        ...draft,
        ...(approverAccountId ? { approverAccountId } : {}),
        clientMutationId: mutation.current.id,
      }, signal);
      if (signal.aborted) return;
      confirmed.current = true;
      savedPoints.current.set(selected.id, record.id);
      // A new application after success starts from the default approver and a fresh mutation id.
      mutation.current = null;
      onSaved(record);
      setPointId('');
      setActualAt('');
      setReason('');
      setApproverAccountId(APPROVER_DEFAULT);
      setImageDraft({ images: [], error: '' });
      setFeedback({ text: '申请已受理，可在「我的申请」查看进度。' });
    } catch (error) {
      if (signal.aborted) return;
      setFeedback({
        error: true,
        text: correctionError(error, '暂未确认提交结果，填写内容已保留，可重试。'),
      });
    } finally {
      if (!confirmed.current) active.current = null;
      if (!signal.aborted) setSaving(false);
    }
  }

  return (
    <section className="min-w-0 rounded-xl border border-slate-200 bg-white shadow-sm" aria-labelledby="correction-form-title">
      <h2 id="correction-form-title" className={compact ? 'sr-only' : 'border-b border-slate-100 px-4 py-3 text-base font-semibold text-slate-900 sm:px-5'}>
        申请补卡
      </h2>
      <form onSubmit={(event) => void submit(event)} className={compact ? 'p-3 sm:p-3.5' : 'p-4 sm:p-5'} aria-busy={saving}
        onPaste={(event) => {
          const files = clipboardImages(event.clipboardData);
          if (!files.length) return;
          event.preventDefault();
          addImages(files);
        }}
        onDragOver={(event) => {
          if (!event.dataTransfer.types.includes('Files')) return;
          event.preventDefault();
          event.dataTransfer.dropEffect = saving ? 'none' : 'copy';
          if (!saving) setDragging(true);
        }}
        onDragLeave={(event) => {
          if (event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget)) return;
          setDragging(false);
        }}
        onDrop={(event) => {
          if (!event.dataTransfer.files.length) return;
          event.preventDefault();
          setDragging(false);
          addImages(Array.from(event.dataTransfer.files));
        }}>
        <fieldset disabled={saving} className={compact ? 'min-w-0 space-y-2.5 disabled:opacity-80' : 'min-w-0 space-y-4 disabled:opacity-80'}>
          <div className={compact ? 'grid min-w-0 items-start gap-2.5 sm:grid-cols-[minmax(0,2fr)_minmax(0,3fr)]' : 'grid min-w-0 items-start gap-4 sm:grid-cols-2'}>
            <div className="min-w-0 space-y-1.5">
              <label className="grid min-w-0 gap-1.5 text-sm font-medium text-slate-700">
                考勤归属日
                <Input type="date" max={today} value={workDate} required onChange={(event) => changeWorkDate(event.target.value)} />
              </label>
              <p className="text-xs text-slate-500">跨夜班按上班当天选择归属日。</p>
            </div>
            <fieldset className="min-w-0 space-y-1.5">
              <legend className="mb-1.5 text-sm font-medium text-slate-700">补卡打卡点</legend>
              {!workDate ? <p className="text-sm text-slate-600">请先选择考勤归属日。</p> :
                !currentPoints ? <p role="status" className="text-sm text-slate-600">正在读取钉钉打卡点…</p> :
                currentPoints.error ? <p role="alert" className="text-sm text-rose-700">{currentPoints.error}</p> :
                !points.length ? <p role="status" className="text-sm text-slate-600">该日暂无可补卡的打卡点。只显示已到时间、允许补办的异常卡点。</p> :
                <div className={compact ? 'grid gap-1.5 min-[400px]:grid-cols-2' : 'grid gap-1.5'}>
                  {points.map((point) => (
                    <label key={point.id} className="flex min-h-11 min-w-0 cursor-pointer flex-wrap items-center gap-x-2 gap-y-0.5 rounded-md border border-slate-200 px-2.5 py-1.5 text-sm text-slate-700 has-checked:border-blue-400 has-checked:bg-blue-50">
                      <input type="radio" name={`${formId}-correction-point`} value={point.id} checked={selected?.id === point.id}
                        onChange={() => setPointId(point.id)} className="size-4 accent-blue-600" />
                      <span>{point.label}</span>
                      <span className="text-xs tabular-nums text-slate-500">{formatCorrectionTime(point.expectedAt)}</span>
                    </label>
                  ))}
                </div>}
              {currentPoints && (currentPoints.error || !points.length) && (
                <div className="flex flex-wrap gap-2">
                  {workDate === today && !currentPoints.error && <Button type="button" size="sm" variant="outline" onClick={() => changeWorkDate(yesterday)}>查看昨天</Button>}
                  <Button type="button" size="sm" variant="outline" onClick={() => {
                    setPointResult(undefined);
                    retryPoints((value) => value + 1);
                  }}>重新读取</Button>
                </div>
              )}
            </fieldset>
          </div>
          <div className={compact ? 'grid min-w-0 items-start gap-2.5 sm:grid-cols-2' : 'space-y-4'}>
            <label className="grid min-w-0 gap-1.5 text-sm font-medium text-slate-700">
              实际打卡日期和时间（北京时间）
              <Input type="datetime-local" required className="min-w-0" value={actualAt}
                aria-describedby="correction-time-help"
                onChange={(event) => setActualAt(event.target.value)} />
              <span id="correction-time-help" className="text-xs font-normal text-slate-500">夜班跨日时选择实际打卡日期。</span>
            </label>
            <label className="grid gap-1.5 text-sm font-medium text-slate-700">
              补卡原因
              <Textarea required rows={compact ? 2 : 3} className={compact ? 'min-h-12 py-1.5' : undefined} maxLength={500} placeholder="说明漏打卡或打卡异常的原因"
                onChange={(event) => setReason(event.target.value)} value={reason} />
            </label>
          </div>
          {showApprover && (
            <label className="grid min-w-0 gap-1.5 text-sm font-medium text-slate-700">
              审批人
              <select required={!defaultApproverLabel} value={approverAccountId} onChange={(event) => setApproverAccountId(event.target.value)}
                className="h-9 min-w-0 w-full rounded-md border border-input bg-transparent px-3 text-sm focus-visible:ring-[3px] focus-visible:ring-ring/20">
                <option value="">{defaultApproverLabel || '请选择审批人'}</option>
                {missingApprover && <option value={approverAccountId} disabled>原审批人已不可选，请重新选择</option>}
                {approverOptions.map((option) => <option key={option.accountId} value={option.accountId}>{option.name}</option>)}
              </select>
            </label>
          )}
          <div className={compact ? 'space-y-1.5' : 'space-y-2'} aria-label="举证图片">
            <p className="inline-flex items-center gap-2 text-sm font-medium text-slate-700">
              <FileUp className="size-4 text-blue-600" aria-hidden="true" /> 举证图片（{evidenceRequired ? '必填' : '选填'}）
            </p>
            <input ref={imagePicker} aria-label="添加举证图片" className="hidden" type="file" multiple accept="image/*"
              onChange={(event) => {
                addImages(Array.from(event.target.files ?? []));
                event.target.value = '';
              }}
            />
            <div className={`flex min-w-0 flex-wrap items-center gap-2 rounded-md border border-dashed px-3 ${compact ? 'py-1.5' : 'py-2'} ${dragging ? 'border-blue-500 bg-blue-50' : 'border-slate-300 bg-slate-50'}`}>
              <Button type="button" size="sm" variant="outline" className="min-h-10 bg-white" aria-describedby={`${formId}-image-help`}
                onClick={() => imagePicker.current?.click()}>选择图片 / 相册</Button>
              <span className="text-xs text-slate-600">{dragging ? '松开鼠标添加图片' : '也可拖入图片，或按 Ctrl+V / ⌘+V 粘贴'}</span>
            </div>
            <p id={`${formId}-image-help`} className="text-xs text-slate-500">
              JPG、PNG、WebP，每张不超过 5 MB · 已选 {images.length}/{CORRECTION_IMAGE_COUNT} 张
            </p>
            {imageError && <p className="text-sm text-rose-700" role="alert">{imageError}</p>}
            {!!images.length && <ul className="grid gap-1.5">
              {images.map((item) => (
                <li key={item.key} className="flex min-w-0 items-center gap-2 rounded-md bg-slate-50 px-2 py-1 text-xs text-slate-700">
                  <ImageThumbnail file={item.file} />
                  <span className="min-w-0 flex-1 truncate" title={item.file.name}>{item.file.name}</span>
                  <Button type="button" variant="ghost" size="icon-xs" aria-label={`移除 ${item.file.name}`}
                    onClick={() => {
                      setImageDraft((current) => ({ images: current.images.filter((image) => image.key !== item.key), error: '' }));
                    }}
                  ><X aria-hidden="true" /></Button>
                </li>
              ))}
            </ul>}
          </div>
          <p className="text-xs text-slate-600">审批人在钉钉、飞书卡片或全景任一处处理即可。</p>
        </fieldset>
        {existing && !feedback && <p role="status" className="mt-2 text-sm text-amber-800">
          这个打卡点已有申请，请勿重复提交。
          <Button type="button" variant="link" size="sm" className="h-auto px-1" onClick={onViewRequests}>查看我的申请</Button>
        </p>}
        {feedback && (
          <div className="mt-4 flex flex-wrap items-center gap-x-2">
            <p className={`text-sm ${feedback.error ? 'text-rose-700' : 'text-blue-700'}`} role={feedback.error ? 'alert' : 'status'}>{feedback.text}</p>
            {!feedback.error && <Button type="button" size="sm" variant="link" className="h-auto px-0" onClick={onViewRequests}>查看我的申请</Button>}
          </div>
        )}
        <div className={compact ? 'mt-2.5 flex justify-end border-t border-slate-100 pt-2.5' : 'mt-4 flex justify-end border-t border-slate-100 pt-4'}>
          <Button type="submit" disabled={saving || !canSubmit}>
            {saving && <Loader2 className="size-4 animate-spin" aria-hidden="true" />}
            {saving ? '提交中…' : '提交补卡申请'}
          </Button>
        </div>
      </form>
    </section>
  );
}
