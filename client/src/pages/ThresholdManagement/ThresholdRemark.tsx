import { useRef, useState } from 'react';
import { MessageSquarePlus, MessageSquareText } from 'lucide-react';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import {
  THRESHOLD_REMARK_LIMIT,
  WEAK_CURRENT_PROFESSION,
  type ThresholdRecord,
  type ThresholdRemark,
  type ThresholdRemarkCommand,
} from '@shared/threshold-management.interface';
import { ThresholdDialogContent } from './ThresholdDialogContent';
import { ThresholdChangeBadge, type ThresholdChangeIndex } from './ThresholdChangeBadge';
import { thresholdError } from './api';

export interface ThresholdRemarkControls {
  byId: ReadonlyMap<string, ThresholdRemark>;
  canEdit: (record: ThresholdRecord) => boolean;
  open: (record: ThresholdRecord) => void;
}

// The weak-current import stores the alarm level in the source note.
// Keep that metadata in the rule, separate from the editable text.
export function thresholdRemarkText(record: ThresholdRecord, remark?: ThresholdRemark) {
  if (remark) return remark.text;
  const note = record.note?.trim() || '';
  return record.profession === WEAK_CURRENT_PROFESSION
    ? note.replace(/^告警等级[：:][^\r\n]*/gm, '').trim()
    : note;
}

export function ThresholdCellBadges({
  record,
  label,
  changesById,
  remarks,
}: {
  record: ThresholdRecord;
  label: string;
  changesById?: ThresholdChangeIndex;
  remarks?: ThresholdRemarkControls;
}) {
  const changes = changesById?.get(record.id);
  const remark = remarks?.byId.get(record.id);
  const text = thresholdRemarkText(record, remark);
  const editable = remarks?.canEdit(record);
  if (!changes?.length && !text && !editable) return null;

  const action = !editable ? '查看备注' : text ? '修改备注' : '添加备注';
  const badges = (
    <div className="threshold-cell-badges">
      {remarks && (text || editable) && (
        <button
          type="button"
          className="threshold-remark-trigger"
          data-empty={!text || undefined}
          aria-label={`${action} · ${label}`}
          title={text ? undefined : action}
          onClick={() => remarks.open(record)}
        >
          {text ? <MessageSquareText size={16} aria-hidden="true" /> : <MessageSquarePlus size={16} aria-hidden="true" />}
        </button>
      )}
      <ThresholdChangeBadge label={label} changes={changes} hasRemark={!!text} />
    </div>
  );
  if (!text) return badges;
  return (
    <Tooltip delayDuration={180}>
      <TooltipTrigger asChild>{badges}</TooltipTrigger>
      <TooltipContent className="threshold-remark-tooltip" align="end" sideOffset={6} collisionPadding={12}>
        <strong>备注</strong>
        <p>{text}</p>
        {remark?.operator && <span>{remark.operator}</span>}
      </TooltipContent>
    </Tooltip>
  );
}

export function ThresholdRemarkDialog({
  record,
  remark,
  editable,
  onClose,
  onSave,
}: {
  record: ThresholdRecord;
  remark?: ThresholdRemark;
  editable: boolean;
  onClose: () => void;
  onSave: (command: ThresholdRemarkCommand) => Promise<void>;
}) {
  const original = thresholdRemarkText(record, remark);
  const [text, setText] = useState(original);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const inFlight = useRef(false);
  const title = !editable ? '查看备注' : original ? '修改备注' : '添加备注';
  const location = [record.device, record.building, record.location, record.section, record.parameter]
    .filter(Boolean).join(' · ');
  const canSave = !!text.trim() && text.trim() !== original && !saving;

  async function save() {
    if (!editable || !canSave || inFlight.current) return;
    inFlight.current = true;
    setSaving(true);
    setError('');
    try {
      await onSave({
        thresholdId: record.id,
        text: text.trim(),
        expectedThresholdVersion: record.version,
        expectedRemarkVersion: remark?.version ?? 0,
      });
      onClose();
    } catch (cause) {
      setError(thresholdError(cause));
    } finally {
      inFlight.current = false;
      setSaving(false);
    }
  }

  return (
    <Dialog open onOpenChange={open => { if (!open && !inFlight.current) onClose(); }}>
      <ThresholdDialogContent className="threshold-dialog threshold-remark-dialog">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{location}</DialogDescription>
        </DialogHeader>
        <div className="threshold-remark-value">
          <span>当前设定值</span>
          <strong>{record.value || '空白'}{record.unit && !record.value.includes(record.unit) ? record.unit : ''}</strong>
        </div>
        {editable ? (
          <form className="threshold-field" onSubmit={event => { event.preventDefault(); void save(); }}>
            <Label htmlFor="threshold-remark">备注内容</Label>
            <Textarea
              id="threshold-remark"
              value={text}
              onChange={event => { setText(event.target.value); setError(''); }}
              placeholder="填写这项设定值的说明"
              maxLength={THRESHOLD_REMARK_LIMIT}
              rows={4}
              disabled={saving}
              autoFocus
            />
            {error && <p className="threshold-error" role="alert">{error}</p>}
            <DialogFooter>
              <Button type="button" variant="outline" onClick={onClose} disabled={saving}>取消</Button>
              <Button type="submit" disabled={!canSave}>{saving ? '保存中…' : '保存备注'}</Button>
            </DialogFooter>
          </form>
        ) : (
          <p className="threshold-remark-text">{text}</p>
        )}
      </ThresholdDialogContent>
    </Dialog>
  );
}
