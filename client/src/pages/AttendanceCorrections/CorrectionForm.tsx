import { type FormEvent, useEffect, useRef, useState } from 'react';
import { FileUp, Loader2, X } from 'lucide-react';

import {
  CORRECTION_IMAGE_LIMIT,
  CORRECTION_IMAGE_TYPES,
  type CorrectionApproverChoices,
  type CorrectionPoint,
  type CorrectionRecord,
  correctionError,
  createAttendanceCorrection,
  getCorrectionPoints,
  uploadCorrectionImage,
} from '@/api/attendance-corrections';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { getShanghaiBusinessDateKey } from '@/pages/MonthlySchedule/business-date';
import { formatCorrectionTime } from './presentation';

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

interface SelectedImage {
  file: File;
  key: string;
  evidenceId?: string;
}

const APPROVER_DEFAULT = '';

function approverNames(names: string[]) {
  return names.filter(Boolean).join('、');
}

export function CorrectionForm({
  dingTalkTodoEnabled,
  evidenceRequired,
  approverChoices,
  onSaved,
  onViewRequests,
}: {
  dingTalkTodoEnabled: boolean;
  evidenceRequired: boolean;
  approverChoices?: CorrectionApproverChoices | null;
  onSaved: (record: CorrectionRecord) => void;
  onViewRequests: () => void;
}) {
  const today = getShanghaiBusinessDateKey();
  const [workDate, setWorkDate] = useState(today);
  const [pointId, setPointId] = useState('');
  const [actualAt, setActualAt] = useState('');
  const [reason, setReason] = useState('');
  // '' means the server default approver group; only an explicit pick is submitted.
  const [approverAccountId, setApproverAccountId] = useState(APPROVER_DEFAULT);
  const [dingTalkTodo, setDingTalkTodo] = useState(false);
  const [images, setImages] = useState<SelectedImage[]>([]);
  const [imageError, setImageError] = useState('');
  const [pointResult, setPointResult] = useState<{ date: string; points: CorrectionPoint[]; error?: string }>();
  const [pointRetry, retryPoints] = useState(0);
  const [saving, setSaving] = useState(false);
  const [feedback, setFeedback] = useState<{ text: string; error?: boolean }>();
  const active = useRef<AbortController | null>(null);
  const confirmed = useRef(false);
  const mutation = useRef<{ key: string; id: string } | null>(null);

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
  const selected = currentPoints?.points.find((point) => point.id === pointId && point.workDate === workDate);

  const approverDefaults = (approverChoices?.defaults ?? []).filter((item) => item?.accountId);
  const approverOptions = (approverChoices?.options ?? []).filter((item) => item?.accountId);
  const defaultNames = approverNames(approverDefaults.map((item) => item.name || item.accountId));
  const defaultApproverLabel = approverDefaults.length > 1
    ? `默认（${defaultNames}，任一人审批）`
    : defaultNames ? `默认（${defaultNames}）` : '';
  const showApprover = Boolean(approverChoices) && Boolean(defaultApproverLabel || approverOptions.length);

  function addImages(files: FileList | null) {
    if (!files?.length) return;
    const next = [...images];
    let issue = '';
    for (const file of Array.from(files)) {
      const key = JSON.stringify([file.name, file.size, file.lastModified]);
      if (next.some((item) => item.key === key)) continue;
      if (next.length === 3) {
        issue = '最多选择 3 张图片。';
        break;
      }
      if (!CORRECTION_IMAGE_TYPES.includes(file.type) || !file.size || file.size > CORRECTION_IMAGE_LIMIT) {
        issue = '请选择不超过 5 MiB 的 JPG、PNG 或 WebP 图片。';
        continue;
      }
      next.push({ file, key });
    }
    setImages(next);
    setImageError(issue);
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (active.current || !selected || !actualAt || !reason.trim() || (evidenceRequired && !images.length)) return;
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
        if (!image.evidenceId) setImages((current) => current.map((item) =>
          item.key === image.key ? { ...item, evidenceId } : item,
        ));
      }

      const draft = {
        workDate,
        pointId: selected.id,
        actualAt,
        reason: reason.trim(),
        ...(dingTalkTodoEnabled && dingTalkTodo ? { dingTalkTodo: true } : {}),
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
      // A new application after success starts from the default approver and a fresh mutation id.
      mutation.current = null;
      onSaved(record);
      setPointId('');
      setActualAt('');
      setReason('');
      setApproverAccountId(APPROVER_DEFAULT);
      setDingTalkTodo(false);
      setImages([]);
      setImageError('');
      setFeedback({ text: '申请已受理，可查看当前进度。' });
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
      <h2 id="correction-form-title" className="border-b border-slate-100 px-4 py-3 text-base font-semibold text-slate-900 sm:px-5">
        申请补卡
      </h2>
      <form onSubmit={(event) => void submit(event)} className="p-4 sm:p-5" aria-busy={saving}>
        <fieldset disabled={saving} className="min-w-0 space-y-4 disabled:opacity-80">
          <div className="grid min-w-0 gap-4 sm:grid-cols-2">
            <label className="grid min-w-0 gap-1.5 text-sm font-medium text-slate-700">
              考勤归属日
              <Input type="date" max={today} value={workDate} required className="min-w-0"
                onChange={(event) => {
                  if (workDate === event.target.value) return;
                  setWorkDate(event.target.value);
                  setPointId('');
                  setPointResult(undefined);
                }} />
            </label>
            <label className="grid min-w-0 gap-1.5 text-sm font-medium text-slate-700">
              补卡打卡点
              <select required value={pointId} disabled={!currentPoints?.points.length}
                onChange={(event) => setPointId(event.target.value)}
                className="h-9 min-w-0 w-full rounded-md border border-input bg-transparent px-3 text-sm outline-none focus-visible:ring-[3px] focus-visible:ring-ring/20 disabled:opacity-50"
              >
                <option value="">{!workDate ? '请选择归属日' : !currentPoints ? '加载中…' : '请选择打卡点'}</option>
                {currentPoints?.points.map((point) => (
                  <option key={point.id} value={point.id}>{point.label} · {formatCorrectionTime(point.expectedAt)}</option>
                ))}
              </select>
            </label>
          </div>
          {currentPoints?.error && (
            <div className="flex flex-wrap items-center gap-2 text-sm text-rose-700" role="alert">
              {currentPoints.error}
              <Button type="button" size="sm" variant="outline" onClick={() => {
                setPointResult(undefined);
                retryPoints((value) => value + 1);
              }}>重新读取</Button>
            </div>
          )}
          {currentPoints && !currentPoints.error && !currentPoints.points.length && (
            <p role="status" className="text-sm text-slate-600">该日没有可补卡的打卡点。</p>
          )}
          <label className="grid min-w-0 gap-1.5 text-sm font-medium text-slate-700">
            实际打卡日期和时间（北京时间）
            <Input type="datetime-local" required className="min-w-0" value={actualAt}
              aria-describedby="correction-time-help"
              onChange={(event) => setActualAt(event.target.value)} />
            <span id="correction-time-help" className="text-xs font-normal text-slate-500">夜班跨日时选择实际打卡日期。</span>
          </label>
          <label className="grid gap-1.5 text-sm font-medium text-slate-700">
            补卡原因
            <Textarea required rows={3} maxLength={500} placeholder="说明漏打卡或打卡异常的原因"
              onChange={(event) => setReason(event.target.value)} value={reason} />
          </label>
          {showApprover && (
            <label className="grid min-w-0 gap-1.5 text-sm font-medium text-slate-700">
              审批人
              <select value={approverAccountId} onChange={(event) => setApproverAccountId(event.target.value)}
                className="h-9 min-w-0 w-full rounded-md border border-input bg-transparent px-3 text-sm focus-visible:ring-[3px] focus-visible:ring-ring/20">
                <option value="">{defaultApproverLabel || '请选择审批人'}</option>
                {approverOptions.map((option) => <option key={option.accountId} value={option.accountId}>{option.name}</option>)}
              </select>
            </label>
          )}
          <div className="space-y-2">
            <label htmlFor="correction-images" className="inline-flex items-center gap-2 text-sm font-medium text-slate-700">
              <FileUp className="size-4 text-blue-600" aria-hidden="true" /> 举证图片（{evidenceRequired ? '必填' : '选填'}）
            </label>
            <Input id="correction-images" type="file" multiple accept={CORRECTION_IMAGE_TYPES.join(',')}
              aria-describedby="correction-image-help"
              onChange={(event) => {
                addImages(event.target.files);
                event.target.value = '';
              }}
            />
            <span id="correction-image-help" className="block text-xs text-slate-500">JPG、PNG、WebP，最多 3 张，每张不超过 5 MiB。</span>
            {imageError && <p className="text-sm text-rose-700" role="alert">{imageError}</p>}
            {!!images.length && <ul className="grid gap-1.5">
              {images.map((item) => (
                <li key={item.key} className="flex min-w-0 items-center gap-2 rounded-md bg-slate-50 px-2 text-xs text-slate-700">
                  <span className="min-w-0 flex-1 truncate" title={item.file.name}>{item.file.name}</span>
                  <Button type="button" variant="ghost" size="icon-xs" aria-label={`移除 ${item.file.name}`}
                    onClick={() => {
                      setImages((current) => current.filter((image) => image.key !== item.key));
                      setImageError('');
                    }}
                  ><X aria-hidden="true" /></Button>
                </li>
              ))}
            </ul>}
          </div>
          {dingTalkTodoEnabled && (
            <label className="flex items-center gap-2 text-sm text-slate-700">
              <input type="checkbox" checked={dingTalkTodo} onChange={(event) => setDingTalkTodo(event.target.checked)} />
              同时推送钉钉待办
            </label>
          )}
        </fieldset>
        {feedback && (
          <div className="mt-4 flex flex-wrap items-center gap-x-2">
            <p className={`text-sm ${feedback.error ? 'text-rose-700' : 'text-blue-700'}`} role={feedback.error ? 'alert' : 'status'}>{feedback.text}</p>
            {!feedback.error && <Button type="button" size="sm" variant="link" className="h-auto px-0" onClick={onViewRequests}>查看我的申请</Button>}
          </div>
        )}
        <div className="mt-4 flex justify-end border-t border-slate-100 pt-4">
          <Button type="submit" disabled={saving || !selected || !actualAt || !reason.trim() || (evidenceRequired && !images.length)}>
            {saving && <Loader2 className="size-4 animate-spin" aria-hidden="true" />}
            {saving ? '提交中…' : '提交补卡申请'}
          </Button>
        </div>
      </form>
    </section>
  );
}
