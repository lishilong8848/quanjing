import { useMemo, useRef, useState, type FormEvent } from 'react';
import { X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Dialog, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { NativeSelect, NativeSelectOption } from '@/components/ui/native-select';
import { Textarea } from '@/components/ui/textarea';
import { thresholdContentFingerprint } from '@shared/threshold-bitable';
import type { ThresholdRecord } from '@shared/threshold-management.interface';
import { THRESHOLD_BATCH_LIMIT, type ThresholdAdjustmentContext, type ThresholdBatchInput } from '@shared/threshold-adjustment.interface';
import { ThresholdDialogContent } from './ThresholdDialogContent';
import { adjustmentRoute, defaultAdjustmentTime } from './ThresholdAdjustment';
import { isUncertainThresholdError, thresholdError } from './api';

export interface BatchSelection {
  selected: Map<string, ThresholdRecord>;
  blocked: (record: ThresholdRecord) => string;
  toggle: (records: ThresholdRecord[]) => void;
}

export function SelectFiltered({ batch, records }: { batch: BatchSelection; records: ThresholdRecord[] }) {
  const eligible = records.filter(record => !batch.blocked(record));
  const all = eligible.length > 0 && eligible.every(record => batch.selected.has(record.id));
  const unavailable = records.length - eligible.length;
  return (
    <div className="threshold-batch-scope">
      <label>
        <input type="checkbox" checked={all} disabled={!eligible.length}
          onChange={() => batch.toggle(eligible)} />
        全选筛选结果（{eligible.length}）
      </label>
      <span>{unavailable > 0 && (records.every(record => !record.building)
        ? '缺少楼栋，无法匹配审批人 · ' : `${unavailable} 项不可选 · `)}每批最多 {THRESHOLD_BATCH_LIMIT} 项</span>
    </div>
  );
}

export function BatchForm({
  batch, context, canDelegate, onSubmit, onClose, onRefresh,
}: {
  batch: BatchSelection;
  context: ThresholdAdjustmentContext;
  canDelegate: boolean;
  onSubmit: (input: ThresholdBatchInput) => Promise<void>;
  onClose: () => void;
  onRefresh: () => void;
}) {
  const groups = useMemo(() => {
    const rows = new Map<string, ThresholdRecord[]>();
    for (const record of batch.selected.values()) {
      const key = JSON.stringify([record.building, record.profession]);
      const items = rows.get(key) || [];
      items.push(record);
      rows.set(key, items);
    }
    return [...rows].map(([key, items]) => ({ key, items, ...adjustmentRoute(context, items[0]) }));
  }, [batch.selected, context]);
  const [values, setValues] = useState<Record<string, string>>({});
  const [engineers, setEngineers] = useState<Record<string, string>>({});
  const [planned, setPlanned] = useState(defaultAdjustmentTime);
  const [reason, setReason] = useState('');
  const [error, setError] = useState('');
  const [uncertain, setUncertain] = useState<ThresholdBatchInput>();
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);
  const locked = busy || !!uncertain;
  const engineerFor = (group: typeof groups[number]) => canDelegate
    ? engineers[group.key] ?? (group.engineers.length === 1 ? group.engineers[0].openId : '')
    : context.applicant?.openId || '';
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (inFlight.current) return;
    const items: ThresholdBatchInput['items'] = [];
    if (!uncertain) {
      if (!context.applicant || context.error) return setError('请先核对申请人和审批人员');
      if (!reason.trim() || !Number.isFinite(Date.parse(planned)) || Date.parse(planned) < Date.now() - 60000)
        return setError('请填写调整原因，预计调整时间不能早于当前时间');
      for (const group of groups) {
        const engineerOpenId = engineerFor(group);
        const label = `${group.items[0].building} · ${group.items[0].profession}`;
        if (!group.engineers.some(person => person.openId === engineerOpenId))
          return setError(`${label} 未选择对应的调整工程师`);
        if (group.buildingApprovers.length !== 1 || group.professionalApprovers.length !== 1)
          return setError(`${label} 楼长或专业主管未配置或不唯一`);
        if ([...group.buildingApprovers, ...group.professionalApprovers].some(p => p.openId === context.applicant!.openId))
          return setError(`${label} 申请人不能审批本人的阈值调整`);
        for (const record of group.items) {
          const blocked = batch.blocked(record);
          if (blocked) return setError(`${label} · ${record.parameter}，${blocked}`);
          const value = values[record.id] ?? record.value;
          if (value === record.value) return setError(`${label} · ${record.parameter} 未修改，请填写新值或移除此项`);
          items.push({ thresholdId: record.id, value, engineerOpenId,
            expectedVersion: record.version, expectedContent: thresholdContentFingerprint(record) });
        }
      }
    }
    const payload = uncertain ?? {
      clientMutationId: `threshold-${crypto.randomUUID()}`, plannedAt: new Date(planned).toISOString(), reason: reason.trim(), items,
    };
    inFlight.current = true;
    setBusy(true);
    setError('');
    try {
      await onSubmit(payload);
    } catch (cause) {
      setUncertain(isUncertainThresholdError(cause) ? payload : undefined);
      setError(thresholdError(cause));
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }
  const unchanged = [...batch.selected.values()].filter(record => (values[record.id] ?? record.value) === record.value).length;
  return (
    <Dialog open onOpenChange={open => { if (!open && !busy) onClose(); }}>
      <ThresholdDialogContent className="threshold-dialog threshold-adjustment-dialog threshold-batch-dialog">
        <DialogHeader>
          <DialogTitle>批量调整阈值 · {batch.selected.size} 项</DialogTitle>
          <DialogDescription>
            {context.applicant?.name || '请使用本人飞书账号登录'} · 按楼栋和专业分组审批，工程师确认完成后生效
          </DialogDescription>
        </DialogHeader>
        <form className="threshold-adjustment-form" onSubmit={submit}>
          <div className="threshold-batch-common">
            <label>预计调整时间
              <Input aria-label="预计调整时间" type="datetime-local" required value={planned} disabled={locked} onChange={e => setPlanned(e.target.value)} />
            </label>
            <label>统一调整原因
              <Textarea aria-label="统一调整原因" rows={2} value={reason} required maxLength={2000}
                placeholder="本批次共用" readOnly={locked} onChange={e => setReason(e.target.value)} />
            </label>
          </div>
          {(context.error || !context.applicant) && (
            <div className="threshold-error" role="alert">
              {context.error || '未读取到申请人，请使用本人飞书账号登录'}
              <Button type="button" size="sm" variant="outline" onClick={onRefresh}>刷新人员</Button>
            </div>
          )}
          {groups.map(group => {
            const heading = `${group.items[0].building || '待核对'} · ${group.items[0].profession}`;
            return (
              <section key={group.key} className="threshold-batch-section">
                <div className="threshold-batch-group">
                  <div>
                    <strong>{heading} · {group.items.length} 项</strong>
                    <p>楼长 {group.buildingApprovers.map(p => p.name).join('、') || '未配置'}　专业主管 {group.professionalApprovers.map(p => p.name).join('、') || '未配置'}</p>
                  </div>
                  <label>调整工程师
                    <NativeSelect aria-label={`${heading} 调整工程师`} disabled={locked || !canDelegate}
                      value={engineerFor(group)} onChange={e => setEngineers({ ...engineers, [group.key]: e.target.value })}>
                      <NativeSelectOption value="">请选择工程师</NativeSelectOption>
                      {group.engineers.map(person => <NativeSelectOption key={person.openId} value={person.openId}>{person.name}</NativeSelectOption>)}
                    </NativeSelect>
                  </label>
                </div>
                {group.items.map(record => (
                  <div className="threshold-batch-row" key={record.id}>
                    <div>
                      <strong>{record.parameter}</strong>
                      <p>{[record.device, record.location, record.model, record.section].filter(Boolean).join(' · ')}</p>
                      <div className="threshold-batch-old">原值　{record.value || '空白'} {record.unit}</div>
                      {!uncertain && batch.blocked(record) && <span className="text-destructive">{batch.blocked(record)}</span>}
                    </div>
                    <label>新阈值{record.unit && `（${record.unit}）`}
                      <Textarea aria-label={`${heading} ${record.parameter} 新阈值`} rows={2}
                        value={values[record.id] ?? record.value} readOnly={locked} maxLength={4000}
                        onChange={e => setValues({ ...values, [record.id]: e.target.value })} />
                    </label>
                    <Button type="button" size="icon" variant="ghost" disabled={locked} aria-label={`移除${record.parameter}`}
                      onClick={() => { batch.toggle([record]); if (batch.selected.size === 1) onClose(); }}>
                      <X size={16} />
                    </Button>
                  </div>
                ))}
              </section>
            );
          })}
          <DialogFooter className="threshold-batch-footer">
            {error && <span className="text-destructive" role="alert">{error}{uncertain && '。将按原批次核对，请勿另建申请。'}</span>}
            <span>{unchanged ? `还有 ${unchanged} 项未修改` : `已修改 ${batch.selected.size} 项`}</span>
            <Button type="button" variant="outline" disabled={busy} onClick={onClose}>取消</Button>
            <Button type="submit" disabled={busy || !batch.selected.size}>
              {busy ? '正在提交' : uncertain ? '核对并重试' : `提交审批（${batch.selected.size}）`}
            </Button>
          </DialogFooter>
        </form>
      </ThresholdDialogContent>
    </Dialog>
  );
}
