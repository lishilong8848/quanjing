import { useEffect, useRef, useState, type FormEvent } from 'react';
import { ClipboardPenLine, LoaderCircle, X } from 'lucide-react';
import type { AliRiskIssue, CrossInspectionIssue, CrossIssueEditField, CrossIssueEditor, CrossIssueFieldValue, CrossIssueKind, CrossIssueSaveInput } from '@shared/risk-inspection.interface';

import { getRiskCrossIssueEditor, getRiskCrossRegistrationEditor, registerRiskCrossIssue, riskCrossIssueError, updateRiskCrossIssue, type ExistingRiskIssueEditor } from '@/api/risk-cross-issues';
import { getRiskAliIssueEditor, updateRiskAliIssue } from '@/api/risk-ali-issues';
import { useAccess } from '@/access/AccessProvider';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';

import type { RiskIssueEditorTarget } from './detail-model';
import {
  clearCrossIssueRegistrationDraft, crossIssueValidationError, readCrossIssueRegistrationDraft,
  registrationValuesForKind, saveCrossIssueRegistrationDraft,
} from './cross-issue-registration-draft';

const KIND_LABELS: Record<CrossIssueKind, string> = { drill: '演练', other: '其他', change: '变更' };
const FIELD_ORDER = ['description', 'rectification', 'complete', 'reviewed', 'building', 'month', 'year', 'tag', 'inspectionItem', 'issueLevel', 'owner'];
type Draft = Record<string, CrossIssueFieldValue>;

function sameFieldValue(left: CrossIssueFieldValue, right: CrossIssueFieldValue) {
  if (missingValue(left) && missingValue(right)) return true;
  return Array.isArray(left) && Array.isArray(right)
    ? left.length === right.length && left.every((item) => right.includes(item))
    : left === right;
}

function missingValue(value: CrossIssueFieldValue | undefined) {
  return value == null || (typeof value === 'string' && !value.trim()) || (Array.isArray(value) && !value.length);
}

function compatibleDraft(editor: Pick<CrossIssueEditor, 'fields'>, candidate: Draft): Draft {
  return Object.fromEntries(editor.fields.flatMap((field) => {
    const value = candidate[field.key];
    if (value === undefined) return [];
    if (value === null) return [[field.key, value] as const];
    const validOption = (item: string) => field.options?.some((option) => option.value === item);
    const compatible = field.type === 'person' || field.type === 'multiselect'
      ? Array.isArray(value) && value.every(validOption)
      : field.type === 'select' ? typeof value === 'string' && validOption(value)
        : field.type === 'checkbox' ? typeof value === 'boolean'
          : field.type === 'number' ? typeof value === 'number' : typeof value === 'string';
    return compatible ? [[field.key, value] as const] : [];
  }));
}

function MultipleChoiceField({ field, id, value, disabled, onChange, autoExpand }: {
  field: CrossIssueEditField;
  id: string;
  value: CrossIssueFieldValue;
  disabled: boolean;
  onChange: (value: string[]) => void;
  autoExpand: boolean;
}) {
  const [query, setQuery] = useState('');
  const [expanded, setExpanded] = useState(autoExpand);
  const selected = Array.isArray(value) ? value : [];
  const choices = field.options || [];
  const needle = query.trim().toLowerCase();
  const chosen = choices.filter(({ value: option }) => selected.includes(option));
  const person = field.type === 'person';
  const collapsed = person && choices.length > 12 && !expanded;
  const matches = collapsed ? [] : choices.filter(({ label, value: option }) => !selected.includes(option) && label.toLowerCase().includes(needle));
  const visible = [...chosen, ...(field.type === 'person' ? matches.slice(0, 40) : matches)];
  return (
    <fieldset className="risk-issue-choice-field" disabled={disabled}>
      <legend id={`${id}-label`}>{field.label}{field.required && <span aria-hidden="true"> *</span>}</legend>
      {person && choices.length > 12 && (
        <Button type="button" size="sm" variant="outline" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
          {expanded ? '收起名单' : '选择提出人'} · 已选 {selected.length}/20
        </Button>
      )}
      {choices.length > 12 && !collapsed && (
        <Input type="search" className="mt-2" value={query} onKeyDown={(event) => {
          if (event.key === 'Enter' && !event.nativeEvent.isComposing) event.preventDefault();
        }} onChange={(event) => setQuery(event.target.value)} aria-label={`搜索${field.label}`} placeholder={`搜索${field.label}`} />
      )}
      <div className="risk-issue-choice-options">
        {visible.length ? visible.map((choice) => (
          <label key={choice.value}>
            <Checkbox
              checked={selected.includes(choice.value)}
              disabled={disabled || (person && selected.length >= 20 && !selected.includes(choice.value))}
              onCheckedChange={(checked) => onChange(checked === true ? [...selected, choice.value] : selected.filter((item) => item !== choice.value))}
            />
            <span>{choice.label}</span>
          </label>
        )) : !collapsed && <span className="risk-issue-editor-hint">{needle ? '没有匹配选项' : '暂无可选项'}</span>}
        {needle && !collapsed && chosen.length > 0 && !matches.length && <span className="risk-issue-editor-hint">没有其他匹配选项</span>}
      </div>
      {person && matches.length > 40 && <p className="risk-issue-editor-hint">还有 {matches.length - 40} 项，请搜索姓名缩小范围。</p>}
    </fieldset>
  );
}

function EditorField({ field, value, disabled, onChange, autoExpand, hint }: {
  field: CrossIssueEditField;
  value: CrossIssueFieldValue;
  disabled: boolean;
  onChange: (value: CrossIssueFieldValue) => void;
  autoExpand: boolean;
  hint?: string;
}) {
  const id = `cross-issue-field-${field.key}`;
  const text = typeof value === 'string' || typeof value === 'number' ? value : '';
  if (field.type === 'person' || field.type === 'multiselect') {
    return <MultipleChoiceField field={field} id={id} value={value} disabled={disabled} onChange={onChange} autoExpand={autoExpand} />;
  }
  if (field.type === 'checkbox') {
    return (
      <label className={`risk-issue-check-field rounded-md px-3 ${value === true ? 'bg-emerald-50 text-emerald-800' : 'bg-slate-50 text-slate-700'}`} htmlFor={id}>
        <Checkbox id={id} checked={value === true} disabled={disabled} onCheckedChange={(checked) => onChange(checked === true)} />
        <span>{field.label}</span>
        {hint && <span className="text-xs text-slate-500">{hint}</span>}
      </label>
    );
  }
  return (
    <label className={`risk-issue-editor-field${field.type === 'textarea' ? ' risk-issue-editor-field-wide' : ''}`} htmlFor={id}>
      <span>{field.label}{field.required && <span aria-hidden="true"> *</span>}</span>
      {field.type === 'textarea' ? (
        <Textarea id={id} rows={3} className="max-h-40" value={text} disabled={disabled} aria-required={field.required} onChange={(event) => onChange(event.target.value)} />
      ) : field.type === 'select' ? (
        <select id={id} value={text} disabled={disabled} aria-required={field.required} onChange={(event) => onChange(event.target.value || null)}>
          <option value="">请选择</option>
          {text && !field.options?.some(option => option.value === text) ? <option value={text} disabled>{text}（原值）</option> : null}
          {(field.options || []).map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
        </select>
      ) : (
        <Input
          id={id}
          type={field.type === 'number' || field.type === 'date' ? field.type : 'text'}
          inputMode={field.key === 'year' ? 'numeric' : undefined}
          value={text}
          disabled={disabled}
          aria-required={field.required}
          onChange={(event) => onChange(field.type === 'number' ? (event.target.value === '' ? null : event.target.valueAsNumber) : event.target.value)}
        />
      )}
    </label>
  );
}

type RiskIssueSaveOutcome =
  | { mode: 'edit-ali'; issue: AliRiskIssue }
  | { mode: 'edit-cross' | 'create-cross'; issue: CrossInspectionIssue };

type CrossIssueEditorDialogProps = {
  target: RiskIssueEditorTarget;
  onClose: () => void;
  onSaved: (outcome: RiskIssueSaveOutcome) => void;
};

type IssueEditor = CrossIssueEditor | ExistingRiskIssueEditor;
const descriptionField: CrossIssueEditField = { key: 'description', label: '问题描述', type: 'textarea' };
const rectificationField: CrossIssueEditField = { key: 'rectification', label: '整改措施', type: 'textarea' };
const siteDateFields: CrossIssueEditField[] = [
  { key: 'dueAt', label: '截止日期', type: 'date' },
  { key: 'closedAt', label: '实际关闭日期', type: 'date' },
];
function riskIssueQuickFields(target: RiskIssueEditorTarget): CrossIssueEditField[] {
  if (target.mode === 'create-cross') return [];
  if (target.mode === 'edit-ali') return [descriptionField, ...siteDateFields];
  return target.issue.canDraftRectification ? [descriptionField, rectificationField] : [descriptionField];
}
const originalIssueUnavailable = (status: number | undefined) => status === 401 || status === 403 || status === 404;
const originalIssueUnavailableHint = '当前无法编辑这条原记录。请关闭窗口并刷新列表，确认记录及编辑权限。';

export function riskIssueQuickDraft(target: RiskIssueEditorTarget): Draft {
  if (target.mode === 'create-cross') return {};
  if (target.mode === 'edit-ali') return { description: target.issue.description, dueAt: target.issue.dueAt || '', closedAt: target.issue.closedAt || '' };
  return target.issue.canDraftRectification ? { description: target.issue.description, rectification: target.issue.rectification } : { description: target.issue.description };
}

export function mergeRiskIssueEditDraft(editor: Pick<IssueEditor, 'fields' | 'values'>, draft: Draft, touched: readonly string[]): Draft {
  const inProgress = Object.fromEntries(touched.flatMap(key => draft[key] !== undefined ? [[key, draft[key]]] : []));
  return { ...editor.values, ...compatibleDraft(editor, inProgress) };
}

export function changedRiskIssueFields(editor: Pick<IssueEditor, 'fields' | 'values'>, baseline: Draft, touched: Set<string>) {
  return editor.fields.filter(({ key }) => touched.has(key) && !sameFieldValue(editor.values[key], baseline[key]));
}

function displayValue(field: CrossIssueEditField, value: CrossIssueFieldValue) {
  const label = (item: string) => field.options?.find(option => option.value === item)?.label || item;
  if (missingValue(value)) return '空白';
  if (Array.isArray(value)) return value.map(label).join('、');
  if (typeof value === 'boolean') return value ? '已勾选' : '未勾选';
  return label(String(value));
}

export function CrossIssueEditorDialog(props: CrossIssueEditorDialogProps) {
  const { principalFingerprint, authorizationVersion } = useAccess();
  const identity = props.target.mode === 'create-cross' ? props.target.mode : [props.target.mode, props.target.issue.id];
  const registrationKey = props.target.mode === 'create-cross' && principalFingerprint ? `vnet-cross-issue-registration:${principalFingerprint}` : undefined;
  return <CrossIssueEditorForm key={JSON.stringify([principalFingerprint, authorizationVersion, identity])} {...props} registrationKey={registrationKey} />;
}

function CrossIssueEditorForm({ target, onClose, onSaved, registrationKey }: CrossIssueEditorDialogProps & {
  registrationKey: string | undefined;
}) {
  const create = target.mode === 'create-cross';
  const record = create ? undefined : target.issue;
  const recordId = record?.id;
  const originalKind = target.mode === 'edit-cross' ? target.kind : undefined;
  const ali = target.mode === 'edit-ali';
  const [restored] = useState(() => {
    try { return registrationKey ? readCrossIssueRegistrationDraft(sessionStorage, registrationKey) : undefined; }
    catch { return undefined; }
  });
  const [kind, setKind] = useState<CrossIssueKind | ''>(originalKind || restored?.kind || '');
  const [editor, setEditor] = useState<IssueEditor | null>(null);
  const [draft, setDraft] = useState<Draft>(() => restored?.input.values || riskIssueQuickDraft(target));
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [loadError, setLoadError] = useState('');
  const [saveError, setSaveError] = useState(restored ? '上次登记结果待确认，请用原请求重试。' : '');
  const [conflict, setConflict] = useState(false);
  const [review, setReview] = useState<CrossIssueEditField[]>([]);
  const [confirmClose, setConfirmClose] = useState(false);
  const [editUnavailable, setEditUnavailable] = useState(false);
  const [saving, setSaving] = useState(false);
  const [pending, setPending] = useState<CrossIssueSaveInput | null>(restored?.input || null);
  const [peopleOptions, setPeopleOptions] = useState<CrossIssueEditField['options']>();
  const [peopleLoading, setPeopleLoading] = useState(false);
  const [peopleError, setPeopleError] = useState('');
  const peopleRead = useRef<AbortController | undefined>(undefined);
  const inFlight = useRef(false);
  const mounted = useRef(true);
  const savedDrafts = useRef<Partial<Record<CrossIssueKind, Draft>>>({});
  const baseline = useRef<Draft>(riskIssueQuickDraft(target));
  const touched = useRef(new Set<string>());

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  useEffect(() => {
    if (create && !kind) return;
    const controller = new AbortController();
    setEditor(null);
    setLoadError('');
    setPeopleOptions(undefined);
    setPeopleLoading(false);
    setPeopleError('');
    const includePeople = touched.current.has('owner');
    const promise = ali ? getRiskAliIssueEditor(recordId ?? '', controller.signal)
      : originalKind ? getRiskCrossIssueEditor(originalKind, recordId ?? '', controller.signal, includePeople)
      : getRiskCrossRegistrationEditor(kind as CrossIssueKind, controller.signal);
    void promise.then(result => {
      if (controller.signal.aborted) return;
      if (create && (!('kind' in result) || result.kind !== kind || result.recordId || result.revision ||
        !Array.isArray(result.fields) || !result.values)) throw new Error('登记表单类型不匹配');
      setEditor(result);
      if (create && kind) {
        setDraft(current => ({ ...result.values, ...compatibleDraft(result, current) }));
      } else {
        const keys = [...touched.current];
        const allowed = new Set(result.fields.map(field => field.key));
        const unavailable = keys.filter(key => !allowed.has(key));
        if (unavailable.length) {
          for (const key of unavailable) touched.current.delete(key);
          setSaveError('原记录已变化，部分字段已不可编辑，不能保存这些字段。');
        }
        if (includePeople) setPeopleOptions(result.fields.find(field => field.key === 'owner')?.options);
        setReview(changedRiskIssueFields(result, baseline.current, touched.current));
        baseline.current = result.values;
        setDraft(current => mergeRiskIssueEditDraft(result, current, keys));
      }
    }).catch((error: unknown) => {
      if (controller.signal.aborted) return;
      const failure = riskCrossIssueError(error, create ? '读取登记字段失败，请重试' : '核对原记录失败，尚不能保存。');
      const unavailable = !create && originalIssueUnavailable(failure.status);
      setEditUnavailable(unavailable);
      setLoadError(unavailable ? originalIssueUnavailableHint : failure.message);
    });
    return () => {
      controller.abort();
      peopleRead.current?.abort();
      peopleRead.current = undefined;
    };
  }, [ali, create, kind, loadAttempt, originalKind, recordId]);

  const currentEditor = create && editor && (!('kind' in editor) || editor.kind !== kind) ? null : editor;
  const fields = editUnavailable ? [] : currentEditor ? currentEditor.fields : create && kind ? [descriptionField] : riskIssueQuickFields(target);
  const orderedFields = ali ? fields : [...fields].sort((a, b) => FIELD_ORDER.indexOf(a.key) - FIELD_ORDER.indexOf(b.key));
  const changes = currentEditor ? Object.fromEntries(currentEditor.fields.flatMap(({ key }) => {
    const value = draft[key] ?? null;
    return (create || touched.current.has(key)) && !sameFieldValue(value, currentEditor.values[key] ?? null) ? [[key, value] as const] : [];
  })) : {};
  const hasChanges = create || Object.keys(changes).length > 0;
  const reviewFields = review.filter(field => changes[field.key] !== undefined);
  const locked = saving || Boolean(pending) || editUnavailable;
  const blocked = saving || editUnavailable || reviewFields.length > 0 || (!pending && (!currentEditor || !hasChanges || conflict));
  const title = create ? '问题登记' : ali ? '编辑现场风险问题' : '编辑问题与整改';
  const warning = currentEditor && 'warning' in currentEditor && currentEditor.warning;

  async function loadPeople() {
    if (!originalKind || !recordId || !currentEditor?.revision || peopleRead.current || conflict || locked) return;
    const controller = new AbortController();
    peopleRead.current = controller;
    setPeopleLoading(true);
    setPeopleError('');
    try {
      const result = await getRiskCrossIssueEditor(originalKind, recordId, controller.signal, true);
      if (controller.signal.aborted) return;
      if (result.revision !== currentEditor.revision) {
        setConflict(true);
        setSaveError('原记录已变化，请重新核对后再保存。');
        return;
      }
      setPeopleOptions(result.fields.find(field => field.key === 'owner')?.options || []);
    } catch (error) {
      if (controller.signal.aborted) return;
      const failure = riskCrossIssueError(error, '读取人员失败，请重试。');
      if (originalIssueUnavailable(failure.status)) {
        setEditUnavailable(true);
        setSaveError(originalIssueUnavailableHint);
      } else setPeopleError(failure.message);
    } finally {
      if (!controller.signal.aborted) {
        peopleRead.current = undefined;
        setPeopleLoading(false);
      }
    }
  }

  function clearRegistration(mutationId: string) {
    if (!registrationKey) return;
    try { clearCrossIssueRegistrationDraft(sessionStorage, registrationKey, mutationId); }
    catch { /* The original request is safe to replay if browser cleanup fails. */ }
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (blocked || inFlight.current || confirmClose || (create && !kind)) return;
    const missing = currentEditor?.fields.find(({ key, required }) => required && (!ali || key in changes) && missingValue(draft[key]));
    if (!pending && missing) {
      setSaveError(`请填写${missing.label}`);
      document.getElementById(`cross-issue-field-${missing.key}`)?.focus();
      return;
    }
    if (!pending && !ali) {
      const overLimit = currentEditor?.fields.find(({ key, type }) =>
        (create || key in changes) && (type === 'text' || type === 'textarea') &&
        String(draft[key] ?? '').length > (type === 'textarea' ? 5000 : 250));
      if (overLimit) {
        setSaveError(`${overLimit.label}最多填写 ${overLimit.type === 'textarea' ? 5000 : 250} 个字符`);
        document.getElementById(`cross-issue-field-${overLimit.key}`)?.focus();
        return;
      }
      const message = crossIssueValidationError(draft, create ? draft : changes);
      if (message) { setSaveError(message); return; }
    }
    const input = pending || {
      values: create ? draft : changes,
      revision: currentEditor?.revision,
      clientMutationId: crypto.randomUUID(),
    };
    if (!create && (!recordId || typeof input.revision !== 'string' || !input.revision)) {
      setSaveError('原记录及版本未核对，不能保存。');
      return;
    }
    if (create && !pending) {
      try {
        if (!registrationKey) throw new Error('MISSING_REGISTRATION_SESSION');
        saveCrossIssueRegistrationDraft(sessionStorage, registrationKey, { kind: kind as CrossIssueKind, input });
      } catch {
        setSaveError('暂时无法保留登记请求，请稍后重试。');
        return;
      }
    }
    inFlight.current = true;
    setConfirmClose(false);
    setSaving(true);
    setSaveError('');
    try {
      if (target.mode === 'create-cross') {
        const { issue } = await registerRiskCrossIssue(kind as CrossIssueKind, input);
        clearRegistration(input.clientMutationId);
        if (mounted.current) onSaved({ mode: 'create-cross', issue });
      } else if (target.mode === 'edit-ali') {
        const { issue } = await updateRiskAliIssue(target.issue.id, { values: input.values, clientMutationId: input.clientMutationId, revision: input.revision! });
        if (mounted.current) onSaved({ mode: 'edit-ali', issue });
      } else {
        const { issue } = await updateRiskCrossIssue(target.kind, target.issue.id, { values: input.values, clientMutationId: input.clientMutationId, revision: input.revision! });
        if (mounted.current) onSaved({ mode: 'edit-cross', issue });
      }
    } catch (error) {
      const failure = riskCrossIssueError(error, '暂时无法确认保存结果');
      const uncertain = failure.uncertain || failure.status === 408 || (Boolean(pending) && failure.status === 429);
      if (create && !uncertain) clearRegistration(input.clientMutationId);
      setPending(uncertain ? input : null);
      setConflict(!create && failure.status === 409);
      const unavailable = !create && originalIssueUnavailable(failure.status);
      setEditUnavailable(unavailable);
      setSaveError(unavailable ? originalIssueUnavailableHint : uncertain
        ? `${failure.message}。${create ? '请用原请求重试，避免重复登记。' : '重试只会更新这条原记录，不会重新登记。'}`
        : failure.message);
    } finally {
      inFlight.current = false;
      setSaving(false);
    }
  }

  function reload() {
    setEditor(null);
    setConflict(false);
    setSaveError('');
    setLoadAttempt(attempt => attempt + 1);
  }

  function close() {
    if (inFlight.current) return;
    const otherDraft = create && Object.entries(savedDrafts.current).some(([type, values]) => type !== kind && Object.keys(values).length);
    if (!pending && !editUnavailable && (otherDraft || Object.keys(changes).length > 0 || (!currentEditor && touched.current.size))) {
      setConfirmClose(true);
      return;
    }
    onClose();
  }

  return (
    <Dialog open onOpenChange={(open) => { if (!open) close(); }}>
      <DialogContent className="risk-detail-dialog risk-issue-editor-dialog min-w-0 grid-cols-[minmax(0,1fr)]" showCloseButton={false} onInteractOutside={(event) => event.preventDefault()}>
        <DialogHeader className="risk-detail-dialog-header max-sm:!p-3">
          <span className="risk-detail-dialog-icon" aria-hidden="true"><ClipboardPenLine /></span>
          <div>
            <DialogTitle>{title}</DialogTitle>
            <DialogDescription className="break-all">{record ? [record.building || '未标楼栋', originalKind && KIND_LABELS[originalKind], `原记录 ${record.id}`].filter(Boolean).join(' · ') : '交叉互查互纠 · 新登记'}</DialogDescription>
          </div>
          <Button type="button" variant="ghost" size="icon" aria-label="关闭" className="risk-detail-dialog-close" disabled={saving} onClick={close}>
            <X aria-hidden="true" />
          </Button>
        </DialogHeader>
        <form className="risk-issue-editor-form" onSubmit={(event) => void submit(event)}>
          <div className="risk-issue-editor-body">
            {create && <label className="risk-issue-editor-field !grid-cols-[auto_minmax(0,1fr)] items-center" htmlFor="cross-issue-kind">
              <span>问题类型 *</span>
              <select id="cross-issue-kind" value={kind} disabled={locked} onChange={(event) => {
                const next = event.target.value as CrossIssueKind;
                if (kind) savedDrafts.current[kind] = currentEditor ? changes : draft;
                setDraft(registrationValuesForKind(draft, savedDrafts.current[next]));
                setKind(next);
                setConfirmClose(false);
                setLoadError('');
                setSaveError('');
              }}>
                <option value="" disabled>请选择问题类型</option>
                {Object.entries(KIND_LABELS).map(([option, label]) => <option key={option} value={option}>{label}</option>)}
              </select>
            </label>}
            {target.mode === 'edit-ali' && <p className="risk-issue-editor-hint">{[target.issue.specialty, target.issue.levelLabel, target.issue.statusLabel, target.issue.owner, target.issue.dueAt && `截止 ${target.issue.dueAt}`].filter(Boolean).join(' · ')}</p>}
            {warning && <p role="status" className="rounded-md bg-amber-50 p-2 text-sm text-amber-900">{warning}</p>}
            {fields.length > 0 && (
              <div className="risk-issue-editor-grid">
                {orderedFields.map((field) => {
                  const owner = !!originalKind && field.type === 'person' && field.key === 'owner';
                  if (owner && !peopleOptions) return <div key={field.key} className="col-span-full flex flex-wrap items-center gap-2 text-sm">
                    <span className="font-semibold">{field.label}</span>
                    <span className="min-w-0 flex-1 break-words text-slate-600">{displayValue(field, draft.owner)}</span>
                    <Button type="button" size="sm" variant="outline" disabled={locked || conflict || peopleLoading} onClick={() => void loadPeople()}>{peopleLoading ? '正在读取人员' : '更改提出人'}</Button>
                    {peopleError && <p role="status" className="risk-issue-editor-hint">{peopleError}</p>}
                  </div>;
                  const requiresCompletion = field.key === 'reviewed' && draft.complete !== true && draft.reviewed !== true;
                  return <EditorField key={field.key} autoExpand={owner} hint={requiresCompletion ? '完成后可选' : undefined}
                    field={owner && peopleOptions ? { ...field, options: peopleOptions } : create && field.key === 'year' ? { ...field, required: true } : field}
                    value={draft[field.key] ?? null} disabled={locked || requiresCompletion} onChange={(value) => {
                    touched.current.add(field.key);
                    setConfirmClose(false);
                    setDraft((previous) => ({ ...previous, [field.key]: value }));
                    if (!conflict) setSaveError('');
                  }} />;
                })}
              </div>
            )}
            {(record || kind) && (loadError ? (
              <div className="risk-issue-editor-status" role="alert">
                <span>{loadError}</span>
                {!editUnavailable && <Button type="button" size="sm" variant="outline" onClick={reload}>重新读取</Button>}
              </div>
            ) : !currentEditor ? (
              <div className="risk-issue-editor-status risk-issue-editor-hint" role="status"><LoaderCircle className="animate-spin" aria-hidden="true" />{create ? '正在读取可登记字段' : '可先编辑已显示的字段，核对原记录后即可保存。'}</div>
            ) : null)}
          </div>
          <div className="risk-issue-editor-footer">
            {reviewFields.length > 0 && !editUnavailable && currentEditor && (
              <div className="mb-2 max-h-[22dvh] overflow-auto rounded-md bg-amber-50 p-2 text-sm text-amber-900" role="alert">
                <strong>原记录已有更新，请核对下方最新内容</strong>
                {reviewFields.map(field => <div className="whitespace-pre-wrap break-words" key={field.key}>{field.label} · {displayValue(field, currentEditor.values[field.key])}</div>)}
                <div className="mt-2 flex flex-wrap gap-2">
                  <Button type="button" size="sm" variant="outline" onClick={() => {
                    setDraft(previous => ({ ...previous, ...Object.fromEntries(reviewFields.map(({ key }) => [key, currentEditor.values[key]])) }));
                    setReview([]);
                  }}>采用最新内容</Button>
                  <Button type="button" size="sm" variant="outline" onClick={() => setReview([])}>保留我的修改</Button>
                </div>
              </div>
            )}
            {saveError && <p role="alert">{saveError}</p>}
            {confirmClose ? <div className="risk-issue-editor-actions items-center">
              <span role="status" className="mr-auto text-sm text-amber-800">关闭将丢失未保存内容</span>
              <Button type="button" variant="outline" onClick={onClose}>放弃修改</Button>
              <Button type="button" onClick={() => setConfirmClose(false)}>继续编辑</Button>
            </div> : <div className="risk-issue-editor-actions">
              {conflict && <Button type="button" variant="outline" disabled={saving} onClick={reload}>重新核对原记录</Button>}
              <Button type="button" variant="outline" disabled={saving} onClick={close}>{pending || editUnavailable ? '关闭并核对台账' : '取消'}</Button>
              <Button type="submit" disabled={blocked}>
                {saving && <LoaderCircle className="animate-spin" aria-hidden="true" />}
                {saving ? '正在保存' : pending ? '用原请求重试' : create ? '登记问题' : '保存原记录'}
              </Button>
            </div>}
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}
