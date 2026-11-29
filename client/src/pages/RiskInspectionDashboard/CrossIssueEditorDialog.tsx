import { useEffect, useRef, useState, type FormEvent } from 'react';
import { ClipboardPenLine, LoaderCircle, X } from 'lucide-react';
import type { CrossIssueEditField, CrossIssueEditor, CrossIssueFieldValue, CrossIssueKind, CrossIssueSaveInput } from '@shared/risk-inspection.interface';

import { getRiskCrossIssueEditor, riskCrossIssueError, saveRiskCrossIssue } from '@/api/risk-cross-issues';
import { useAccess } from '@/access/AccessProvider';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';

import type { CrossIssueEditTarget } from './detail-model';
import { readCrossIssueRegistrationDraft, saveCrossIssueRegistrationDraft } from './cross-issue-registration-draft';

const KIND_LABELS: Record<CrossIssueKind, string> = { drill: '演练', other: '其他', change: '变更' };
type Draft = Record<string, CrossIssueFieldValue>;

function sameFieldValue(left: CrossIssueFieldValue, right: CrossIssueFieldValue) {
  return Array.isArray(left) && Array.isArray(right)
    ? left.length === right.length && left.every((item) => right.includes(item))
    : left === right;
}

function missingValue(value: CrossIssueFieldValue | undefined) {
  return value == null || (typeof value === 'string' && !value.trim()) || (Array.isArray(value) && !value.length);
}

function compatibleDraft(editor: CrossIssueEditor, candidate: Draft): Draft {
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

function MultipleChoiceField({ field, id, value, disabled, onChange }: {
  field: CrossIssueEditField;
  id: string;
  value: CrossIssueFieldValue;
  disabled: boolean;
  onChange: (value: string[]) => void;
}) {
  const [query, setQuery] = useState('');
  const selected = Array.isArray(value) ? value : [];
  const choices = field.options || [];
  const needle = query.trim().toLowerCase();
  const visible = choices.filter(({ label, value: option }) => selected.includes(option) || label.toLowerCase().includes(needle));
  return (
    <fieldset className="risk-issue-choice-field" disabled={disabled}>
      <legend id={`${id}-label`}>{field.label}{field.required && <span aria-hidden="true"> *</span>}</legend>
      {choices.length > 12 && (
        <Input type="search" value={query} onChange={(event) => setQuery(event.target.value)} aria-label={`搜索${field.label}`} placeholder={`搜索${field.label}`} />
      )}
      <div className="risk-issue-choice-options">
        {visible.length ? visible.map((choice) => (
          <label key={choice.value}>
            <Checkbox
              checked={selected.includes(choice.value)}
              disabled={disabled}
              onCheckedChange={(checked) => onChange(checked === true ? [...selected, choice.value] : selected.filter((item) => item !== choice.value))}
            />
            <span>{choice.label}</span>
          </label>
        )) : <span className="risk-issue-editor-hint">{needle ? '没有匹配选项' : '暂无可选项'}</span>}
      </div>
    </fieldset>
  );
}

function EditorField({ field, value, disabled, onChange }: {
  field: CrossIssueEditField;
  value: CrossIssueFieldValue;
  disabled: boolean;
  onChange: (value: CrossIssueFieldValue) => void;
}) {
  const id = `cross-issue-field-${field.key}`;
  const text = typeof value === 'string' || typeof value === 'number' ? value : '';
  if (field.type === 'person' || field.type === 'multiselect') {
    return <MultipleChoiceField field={field} id={id} value={value} disabled={disabled} onChange={onChange} />;
  }
  if (field.type === 'checkbox') {
    return (
      <label className="risk-issue-check-field" htmlFor={id}>
        <Checkbox id={id} checked={value === true} disabled={disabled} onCheckedChange={(checked) => onChange(checked === true)} />
        <span>{field.label}</span>
      </label>
    );
  }
  return (
    <label className={`risk-issue-editor-field${field.type === 'textarea' ? ' risk-issue-editor-field-wide' : ''}`} htmlFor={id}>
      <span>{field.label}{field.required && <span aria-hidden="true"> *</span>}</span>
      {field.type === 'textarea' ? (
        <Textarea id={id} rows={3} value={text} disabled={disabled} aria-required={field.required} onChange={(event) => onChange(event.target.value)} />
      ) : field.type === 'select' ? (
        <select id={id} value={text} disabled={disabled} aria-required={field.required} onChange={(event) => onChange(event.target.value || null)}>
          <option value="">请选择</option>
          {(field.options || []).map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
        </select>
      ) : (
        <Input
          id={id}
          type={field.type === 'number' || field.type === 'date' ? field.type : 'text'}
          value={text}
          disabled={disabled}
          aria-required={field.required}
          onChange={(event) => onChange(field.type === 'number' ? (event.target.value === '' ? null : event.target.valueAsNumber) : event.target.value)}
        />
      )}
    </label>
  );
}

type CrossIssueEditorDialogProps = {
  target?: CrossIssueEditTarget;
  onClose: () => void;
  onSaved: () => void;
};

export function CrossIssueEditorDialog(props: CrossIssueEditorDialogProps) {
  const { principalFingerprint } = useAccess();
  const registrationKey = !props.target && principalFingerprint ? `vnet-cross-issue-registration:${principalFingerprint}` : undefined;
  return <CrossIssueEditorForm key={`${principalFingerprint}:${props.target?.id || 'create'}`} {...props} registrationKey={registrationKey} />;
}

function CrossIssueEditorForm({ target, onClose, onSaved, registrationKey }: CrossIssueEditorDialogProps & {
  registrationKey: string | undefined;
}) {
  const [restored] = useState(() => {
    try { return registrationKey ? readCrossIssueRegistrationDraft(sessionStorage, registrationKey) : undefined; }
    catch { return undefined; }
  });
  const [kind, setKind] = useState<CrossIssueKind | ''>(target?.kind || restored?.kind || '');
  const [editor, setEditor] = useState<CrossIssueEditor | null>(null);
  const [draft, setDraft] = useState<Draft>(restored?.input.values || {});
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [loadError, setLoadError] = useState('');
  const [saveError, setSaveError] = useState(restored ? '上次登记结果待确认，请用原请求重试。' : '');
  const [saving, setSaving] = useState(false);
  const [pending, setPending] = useState<CrossIssueSaveInput | null>(restored?.input || null);
  const inFlight = useRef(false);
  const savedDrafts = useRef<Partial<Record<CrossIssueKind, Draft>>>({});
  const carriedDraft = useRef<Draft>(restored?.input.values || {});
  const recordId = target?.id;
  const originalKind = target?.kind;
  const moving = Boolean(originalKind && kind && kind !== originalKind);

  useEffect(() => {
    if (!kind) return;
    const controller = new AbortController();
    setEditor(null);
    setLoadError('');
    void getRiskCrossIssueEditor(originalKind || kind, recordId, controller.signal, moving ? kind : undefined).then((result) => {
      if (controller.signal.aborted) return;
      setEditor(result);
      setDraft({ ...result.values, ...compatibleDraft(result, { ...savedDrafts.current[kind], ...carriedDraft.current }) });
    }).catch((error: unknown) => {
      if (!controller.signal.aborted) setLoadError(riskCrossIssueError(error, '读取问题字段失败，请重试').message);
    });
    return () => controller.abort();
  }, [kind, loadAttempt, moving, originalKind, recordId]);

  const currentEditor = editor?.kind === kind ? editor : null;
  const changes = currentEditor ? Object.fromEntries(currentEditor.fields.flatMap(({ key }) => {
    const value = draft[key] ?? null;
    return !sameFieldValue(value, currentEditor.values[key] ?? null) ? [[key, value] as const] : [];
  })) : {};
  const hasChanges = !recordId || moving || Object.keys(changes).length > 0;
  const locked = saving || Boolean(pending);
  const title = recordId ? '编辑问题与整改' : '问题登记';

  const clearRegistration = () => {
    if (!registrationKey) return;
    try { sessionStorage.removeItem(registrationKey); }
    catch { /* The original request is safe to replay if browser cleanup fails. */ }
  };

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!kind || inFlight.current || (!pending && (!currentEditor || !hasChanges))) return;
    const missing = currentEditor?.fields.find(({ key, required }) => required && (!recordId || moving || key in changes) && missingValue(draft[key]));
    if (!pending && missing) {
      setSaveError(`请填写${missing.label}`);
      return;
    }
    const input = pending || {
      values: recordId ? changes : draft,
      revision: currentEditor?.revision,
      clientMutationId: crypto.randomUUID(),
      ...(moving ? { targetKind: kind } : {}),
    };
    if (!recordId && !pending) {
      try {
        if (!registrationKey) throw new Error('MISSING_REGISTRATION_SESSION');
        saveCrossIssueRegistrationDraft(sessionStorage, registrationKey, { kind, input });
      } catch {
        setSaveError('暂时无法保留登记请求，请稍后重试。');
        return;
      }
    }
    inFlight.current = true;
    setSaving(true);
    setSaveError('');
    try {
      await saveRiskCrossIssue(originalKind || kind, recordId, input);
      clearRegistration();
      onSaved();
    } catch (error) {
      const failure = riskCrossIssueError(error, '暂时无法确认保存结果');
      if (!failure.uncertain) clearRegistration();
      setPending(failure.uncertain ? input : null);
      setSaveError(failure.uncertain ? `${failure.message}。请用原请求重试，避免重复登记。` : failure.message);
    } finally {
      inFlight.current = false;
      setSaving(false);
    }
  };

  const close = () => {
    if (!inFlight.current) onClose();
  };

  return (
    <Dialog open onOpenChange={(open) => { if (!open) close(); }}>
      <DialogContent className="risk-detail-dialog risk-issue-editor-dialog" showCloseButton={false} onInteractOutside={(event) => event.preventDefault()}>
        <DialogHeader className="risk-detail-dialog-header">
          <span className="risk-detail-dialog-icon" aria-hidden="true"><ClipboardPenLine /></span>
          <div>
            <DialogTitle>{title}</DialogTitle>
            <DialogDescription className="sr-only">交叉互查互纠问题资料</DialogDescription>
          </div>
          <Button type="button" variant="ghost" size="icon" aria-label="关闭" className="risk-detail-dialog-close" disabled={saving} onClick={close}>
            <X aria-hidden="true" />
          </Button>
        </DialogHeader>
        <form className="risk-issue-editor-form" onSubmit={(event) => void submit(event)}>
          <div className="risk-issue-editor-body">
            <label className="risk-issue-editor-field" htmlFor="cross-issue-kind">
              <span>问题类型</span>
              <select id="cross-issue-kind" value={kind} disabled={locked} onChange={(event) => {
                if (kind && currentEditor) {
                  savedDrafts.current[kind] = changes;
                  carriedDraft.current = changes;
                }
                setKind(event.target.value as CrossIssueKind | '');
                setLoadError('');
                setSaveError('');
              }}>
                <option value="">请选择问题类型</option>
                {Object.entries(KIND_LABELS).map(([option, label]) => <option key={option} value={option}>{label}</option>)}
              </select>
              {moving && kind && <span className="risk-issue-editor-hint">保存后，这条问题会显示在「{KIND_LABELS[kind]}」分类中。</span>}
            </label>
            {kind && (loadError ? (
              <div className="risk-issue-editor-status" role="alert">
                <span>{loadError}</span>
                <Button type="button" size="sm" variant="outline" onClick={() => setLoadAttempt((attempt) => attempt + 1)}>重新读取</Button>
              </div>
            ) : !currentEditor ? (
              <div className="risk-issue-editor-status risk-issue-editor-hint" role="status"><LoaderCircle className="animate-spin" aria-hidden="true" />正在读取可编辑字段</div>
            ) : (
              <div className="risk-issue-editor-grid">
                {currentEditor.fields.map((field) => (
                  <EditorField key={field.key} field={field} value={draft[field.key] ?? null} disabled={locked} onChange={(value) => {
                    setDraft((previous) => ({ ...previous, [field.key]: value }));
                    setSaveError('');
                  }} />
                ))}
              </div>
            ))}
          </div>
          <div className="risk-issue-editor-footer">
            {saveError && <p role="alert">{saveError}</p>}
            <div className="risk-issue-editor-actions">
              <Button type="button" variant="outline" disabled={saving} onClick={close}>{pending ? '关闭并核对台账' : '取消'}</Button>
              <Button type="submit" disabled={saving || (!pending && (!currentEditor || !hasChanges))}>
                {saving && <LoaderCircle className="animate-spin" aria-hidden="true" />}
                {saving ? '正在保存' : pending ? '用原请求重试' : '保存'}
              </Button>
            </div>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}
