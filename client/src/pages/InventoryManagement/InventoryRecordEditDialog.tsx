import { useCallback, useEffect, useId, useRef, useState, type ChangeEvent, type FormEvent } from 'react';
import { Loader2, Pencil } from 'lucide-react';
import { toast } from 'sonner';
import { getInventoryRecordEditForm, updateInventoryRecord, uploadInventoryLedgerEditPhotos } from '@/api';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { NativeSelect, NativeSelectOption } from '@/components/ui/native-select';
import { Textarea } from '@/components/ui/textarea';
import { InventoryPhotoPicker, type SelectedInventoryPhoto } from './InventoryInboundPhotos';
import { InventoryLedgerStockEdit } from './InventoryLedgerStockEdit';
import { EmployeePicker } from './InventoryMovementCreateDialog';
import { WarehouseStorageLocationField } from './WarehouseStorageLocationField';
import { WAREHOUSE_BUILDINGS, type WarehouseStorageLocation } from '@shared/inventory-management.interface';
import { isInventoryInboundPhotoIds } from './inventory-inbound-photos';
import { invalidateInventoryMovementReads } from './inventory-read-cache';
import type {
  InventoryRecordEditField,
  InventoryRecordEditForm,
  InventoryRecordEditKind,
  InventoryRecordEditRequest,
  InventoryRecordEditValue,
  InventoryMovementType,
} from '@shared/inventory-management.interface';

const recordLabels = { ledger: '库存台账', inbound: '入库', outbound: '出库', borrow: '借调' };
const shanghaiOffset = 8 * 60 * 60 * 1_000;

type PhotoAttempt = { key: string; mutationId: string; photoIds?: string[] };
type AdjustmentAttempt = { key: string; mutationId: string };

function inputValue(field: InventoryRecordEditField): string {
  if (field.value === null) return '';
  if (field.input !== 'datetime') return String(field.value);
  const timestamp = Date.parse(String(field.value));
  return Number.isFinite(timestamp)
    ? new Date(timestamp + shanghaiOffset).toISOString().slice(0, 16)
    : '';
}

function changedValues(
  fields: InventoryRecordEditField[],
  draft: Record<string, string>,
): Record<string, InventoryRecordEditValue> {
  const entries: Array<[string, InventoryRecordEditValue]> = [];
  for (const field of fields) {
    const value = draft[field.key];
    if (field.input === 'person' && value === '') throw new Error('请从搜索结果选择责任人');
    if (value === undefined || value === inputValue(field)) continue;
    const text = value.trim();
    let changed: InventoryRecordEditValue = text || null;
    if (text && field.input === 'number') {
      changed = Number(text);
      if (!Number.isFinite(changed)) throw new Error(`请填写有效的${field.label}`);
    }
    if (text && field.input === 'datetime') {
      const timestamp = Date.parse(`${text}:00+08:00`);
      if (!Number.isFinite(timestamp)) throw new Error(`请填写有效的${field.label}`);
      changed = new Date(timestamp).toISOString();
    }
    entries.push([field.key, changed]);
  }
  return Object.fromEntries(entries);
}

function errorMessage(error: unknown, fallback: string): string {
  const message = (error as { response?: { data?: { message?: unknown } } } | null)?.response?.data?.message;
  if (typeof message === 'string' && message.trim()) return message;
  return fallback;
}

export function InventoryRecordEditButton({ name, onEdit }: { name: string; onEdit: () => void }) {
  return (
    <Button
      type="button"
      variant="outline"
      size="sm"
      className="shrink-0 border-blue-200 text-blue-700 hover:bg-blue-50"
      aria-label={`编辑 ${name}`}
      onClick={(event) => {
        event.stopPropagation();
        onEdit();
      }}
      onKeyDown={(event) => event.stopPropagation()}
    >
      <Pencil className="h-4 w-4" />
      编辑
    </Button>
  );
}

export function InventoryRecordManagementNote({ note }: { note?: string }) {
  const value = note?.trim();
  if (!value) return null;
  const summary = value.replace(/\s+/gu, ' ');
  const excerpt = Array.from(summary).slice(0, 48).join('');
  const style = 'mt-1 text-xs text-slate-600 [overflow-wrap:anywhere]';
  if (excerpt === summary && summary === value) {
    return <p className={style}>管理备注：{value}</p>;
  }
  return (
    <details className={`group ${style}`} onClick={(event) => event.stopPropagation()} onKeyDown={(event) => event.stopPropagation()}>
      <summary className="cursor-pointer">
        管理备注
        <span className="group-open:hidden">：{excerpt}{excerpt !== summary && '…'}</span>
        <span className="ml-1 text-blue-700 group-open:hidden">展开</span>
        <span className="ml-1 hidden text-blue-700 group-open:inline">收起</span>
      </summary>
      <p className="mt-1 whitespace-pre-wrap">{value}</p>
    </details>
  );
}

type LinkedLedger = NonNullable<InventoryRecordEditForm['linkedLedger']>;
type InventoryRecordEditDialogProps = {
  kind: InventoryRecordEditKind;
  recordId: string;
  name: string;
  building: string;
  onClose: () => void;
  onSaved: () => void;
  onEditLinkedLedger?: (ledger: LinkedLedger) => void;
  closeLabel?: string;
};

export function InventoryMovementEditDialog(props: InventoryRecordEditDialogProps & { kind: InventoryMovementType }) {
  const [linkedLedger, setLinkedLedger] = useState<LinkedLedger | null>(null);
  return linkedLedger ? (
    <InventoryRecordEditDialog
      key={`ledger:${linkedLedger.recordId}`}
      {...linkedLedger}
      kind="ledger"
      closeLabel="返回流转记录"
      onClose={() => setLinkedLedger(null)}
      onSaved={props.onSaved}
    />
  ) : (
    <InventoryRecordEditDialog key={props.recordId} {...props} onEditLinkedLedger={setLinkedLedger} />
  );
}

export function InventoryRecordEditDialog({
  kind,
  recordId,
  name,
  building,
  onClose,
  onSaved,
  onEditLinkedLedger,
  closeLabel = '取消',
}: InventoryRecordEditDialogProps) {
  const id = useId();
  const mounted = useRef(false);
  const saving = useRef(false);
  const uploadController = useRef<AbortController | null>(null);
  const photoAttempt = useRef<PhotoAttempt | null>(null);
  const adjustmentAttempt = useRef<AdjustmentAttempt | null>(null);
  const [form, setForm] = useState<InventoryRecordEditForm | null>(null);
  const [draft, setDraft] = useState<Record<string, string>>({});
  const [responsible, setResponsible] = useState<{ openId: string; name: string } | null>(null);
  const [selectedLocation, setSelectedLocation] = useState<WarehouseStorageLocation | null>(null);
  const [imagesToAdd, setImagesToAdd] = useState<SelectedInventoryPhoto[]>([]);
  const [imagesToRemove, setImagesToRemove] = useState<string[]>([]);
  const [stockQuantity, setStockQuantity] = useState('');
  const [stockReason, setStockReason] = useState('');
  const [readVersion, setReadVersion] = useState(0);
  const [readError, setReadError] = useState('');
  const [saveError, setSaveError] = useState('');
  const [pendingRequest, setPendingRequest] = useState<InventoryRecordEditRequest | null>(null);
  const [saveStage, setSaveStage] = useState<'photos' | 'saving' | null>(null);
  const busy = saveStage !== null;
  const fieldsLocked = busy || pendingRequest !== null;
  const ledger = kind === 'ledger' ? form?.ledger : undefined;
  const warehouse = WAREHOUSE_BUILDINGS.find(option => option === building);
  const locationField = form?.fields.find(field => field.directory === 'storage-location');
  const keptImages = ledger?.images?.filter(image => !imagesToRemove.includes(image.id));
  const removesImages = keptImages?.length !== ledger?.images?.length;
  const hasPhotoChanges = Boolean(keptImages && (removesImages || imagesToAdd.length > 0));
  const quantityText = stockQuantity.trim();
  const hasStockChange = Boolean(ledger?.adjustment && quantityText && Number(quantityText) !== ledger.adjustment.quantity);
  const hasFieldChanges = form?.fields.some((field) =>
    draft[field.key] !== undefined && draft[field.key] !== inputValue(field),
  );
  const hasChanges = hasFieldChanges || hasPhotoChanges || hasStockChange;

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      uploadController.current?.abort();
    };
  }, []);

  const resetDraft = useCallback(() => {
    setDraft({});
    setSelectedLocation(null);
    setImagesToAdd([]);
    setImagesToRemove([]);
    setStockQuantity('');
    setStockReason('');
    setPendingRequest(null);
    photoAttempt.current = null;
    adjustmentAttempt.current = null;
  }, []);

  useEffect(resetDraft, [kind, recordId, resetDraft]);

  useEffect(() => {
    let current = true;
    setForm(null);
    setReadError('');
    setSaveError('');
    void getInventoryRecordEditForm(kind, recordId).then((result) => {
      if (current) {
        const person = result.fields.find(field => field.input === 'person');
        setResponsible(person && (person.displayName || person.value) ? {
          openId: String(person.value ?? ''), name: person.displayName || '当前责任人',
        } : null);
        setForm(result);
      }
    }).catch((error: unknown) => {
      if (current) setReadError(errorMessage(error, '编辑资料读取失败，请重试。'));
    });
    return () => { current = false; };
  }, [kind, recordId, readVersion]);

  async function preparePhotos(keepImageIds: string[]): Promise<NonNullable<InventoryRecordEditRequest['photos']>> {
    const key = JSON.stringify([keepImageIds, imagesToAdd.map(image => image.key)]);
    const previous = photoAttempt.current;
    const attempt: PhotoAttempt = previous?.key === key ? previous : { key, mutationId: globalThis.crypto.randomUUID() };
    photoAttempt.current = attempt;
    if (!attempt.photoIds && imagesToAdd.length) {
      setSaveStage('photos');
      const controller = new AbortController();
      uploadController.current = controller;
      try {
        const uploaded = await uploadInventoryLedgerEditPhotos(recordId, attempt.mutationId, imagesToAdd.map(image => image.file), controller.signal);
        const ids = uploaded?.photos?.map(photo => photo?.id);
        if (!isInventoryInboundPhotoIds(ids) || ids.length !== imagesToAdd.length) {
          throw new Error('照片上传回执不完整，请重试');
        }
        if (controller.signal.aborted) throw new Error('照片上传已取消');
        attempt.photoIds = ids;
      } finally {
        if (uploadController.current === controller) uploadController.current = null;
      }
    }
    return { mutationId: attempt.mutationId, keepImageIds, newPhotoIds: attempt.photoIds ?? [] };
  }

  function buildRequest(form: InventoryRecordEditForm): InventoryRecordEditRequest {
    const request: InventoryRecordEditRequest = { revision: form.revision, values: changedValues(form.fields, draft) };
    if (selectedLocation && locationField && (locationField.key in request.values || '库内外' in request.values)) {
      request.values[locationField.key] = selectedLocation.name;
      request.locationRecordId = selectedLocation.recordId;
    }
    if (hasPhotoChanges && !keptImages?.length && imagesToAdd.length === 0) {
      throw new Error('请保留至少一张照片，或选择新照片替换');
    }
    if (hasStockChange) {
      const quantity = Number(quantityText);
      if (!/^(?:\d+(?:\.\d{0,6})?|\.\d{1,6})$/u.test(quantityText) || quantity > 1e9) {
        throw new Error('请输入 0 至 10 亿之间的数量，最多保留 6 位小数');
      }
      const reason = stockReason.trim();
      if (!reason || reason.length > 300) throw new Error('请填写 1 至 300 字的库存调整原因');
      const key = JSON.stringify([form.revision, quantity, reason]);
      const previous = adjustmentAttempt.current;
      const attempt = previous?.key === key ? previous : { key, mutationId: globalThis.crypto.randomUUID() };
      adjustmentAttempt.current = attempt;
      request.adjustment = { mutationId: attempt.mutationId, quantity, reason };
    }
    return request;
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!form || (!hasChanges && !pendingRequest) || saving.current) return;
    let request: InventoryRecordEditRequest;
    try {
      request = pendingRequest ?? buildRequest(form);
    } catch (error) {
      setSaveError(error instanceof Error ? error.message : '请检查填写内容。');
      return;
    }
    saving.current = true;
    setSaveStage('saving');
    setSaveError('');
    let savingRecord = false;
    try {
      if (!pendingRequest && hasPhotoChanges && keptImages) request.photos = await preparePhotos(keptImages.map(image => image.id));
      if (!mounted.current) return;
      setSaveStage('saving');
      savingRecord = true;
      const result = await updateInventoryRecord(kind, recordId, request).finally(invalidateInventoryMovementReads);
      savingRecord = false;
      if (mounted.current) {
        if (result.balancePending) toast.info('记录已保存，关联台账的剩余库存仍在核对');
        else toast.success(result.updated ? '记录已保存' : '记录已核对');
        onSaved();
        onClose();
      }
    } catch (error) {
      const fallback = savingRecord
        ? '保存结果暂未确认，可使用原内容重试核对。'
        : error instanceof Error && !('isAxiosError' in error) ? error.message : '照片上传失败，请重试。';
      if (mounted.current) {
        const status = (error as { response?: { status?: number } } | null)?.response?.status;
        // A timeout may follow an applied write. Retry that exact revision, photo batch and adjustment ID.
        const unknownResult = !status || status >= 500 || status === 408 || status === 429;
        setPendingRequest(savingRecord && unknownResult ? request : null);
        setSaveError(errorMessage(error, fallback));
      }
    } finally {
      saving.current = false;
      if (mounted.current) setSaveStage(null);
    }
  }

  return (
    <Dialog open onOpenChange={(open) => { if (!open && !saving.current) onClose(); }}>
      <DialogContent className="flex max-h-[calc(100dvh-2rem)] flex-col overflow-hidden p-0" showCloseButton={false}>
        <form className="flex min-h-0 flex-1 flex-col" onSubmit={save}>
          <DialogHeader className="shrink-0 border-b border-slate-100 bg-blue-50/40 px-5 py-4 text-left">
            <DialogTitle>编辑{recordLabels[kind]}记录</DialogTitle>
            <DialogDescription className="break-words">{name} · {building}</DialogDescription>
          </DialogHeader>
          <div className="min-h-0 flex-1 space-y-3 overflow-y-auto px-5 py-4">
            {readError ? (
              <p role="alert" className="rounded-md bg-rose-50 p-3 text-sm text-rose-700">{readError}</p>
            ) : !form ? (
              <p role="status" className="flex items-center gap-2 py-4 text-sm text-slate-600">
                <Loader2 className="h-4 w-4 animate-spin text-blue-600" />
                正在读取记录
              </p>
            ) : !form.fields.length && !keptImages && !ledger?.adjustment && !ledger?.adjustmentUnavailable ? (
              <p className="py-4 text-sm text-slate-600">当前记录没有可编辑的字段。</p>
            ) : form.fields.length > 0 && (
              <div className="grid gap-4 sm:grid-cols-2">
                {form.fields.map((field, index) => {
                  if (field.input === 'person') {
                    return (
                      <div key={field.key} className="min-w-0 sm:col-span-2">
                        <EmployeePicker
                          label={field.label}
                          required
                          value={responsible}
                          disabled={fieldsLocked}
                          purpose="record-edit"
                          onChange={person => {
                            setResponsible(person);
                            setDraft(current => ({ ...current, [field.key]: person?.openId ?? '' }));
                          }}
                        />
                      </div>
                    );
                  }
                  const fieldId = `${id}-${index}`;
                  const value = draft[field.key] ?? inputValue(field);
                  if (field.directory === 'storage-location') {
                    return (
                      <div key={field.key} className="min-w-0 space-y-1 sm:col-span-2">
                        {warehouse && <WarehouseStorageLocationField
                          building={warehouse}
                          value={value}
                          recordId={selectedLocation?.recordId}
                          allowCreate={false}
                          disabled={fieldsLocked}
                          onChange={item => {
                            if (!item || item.building !== warehouse) return;
                            setSelectedLocation(item);
                            setDraft(current => ({
                              ...current,
                              [field.key]: item.name,
                              ...(form.fields.some(option => option.key === '库内外') ? { '库内外': item.category } : {}),
                            }));
                          }}
                        />}
                        {selectedLocation && value !== inputValue(field) && (
                          <p role="status" className="break-words text-xs text-slate-600">库位调整　{inputValue(field) || '未填写'} → {value}</p>
                        )}
                      </div>
                    );
                  }
                  const control = {
                    id: fieldId,
                    value,
                    required: field.required && draft[field.key] !== undefined,
                    disabled: fieldsLocked || (field.key === '库内外' && Boolean(selectedLocation)),
                    onChange: (event: ChangeEvent<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>) => {
                      const nextValue = event.target.value;
                      setDraft((current) => ({ ...current, [field.key]: nextValue }));
                    },
                  };
                  return (
                    <div key={field.key} className={field.input === 'note' ? 'sm:col-span-2' : 'min-w-0 [&_[data-slot=native-select-wrapper]]:w-full'}>
                      <label className="mb-1.5 block text-sm font-medium text-slate-700" htmlFor={fieldId}>
                        {field.label}
                        {field.required && <span className="ml-1 text-rose-600" aria-hidden="true">*</span>}
                      </label>
                      {field.input === 'note' ? (
                        <Textarea {...control} rows={3} />
                      ) : field.input === 'select' ? (
                        <NativeSelect {...control}>
                          <NativeSelectOption value="">{field.required ? '请选择' : '未填写'}</NativeSelectOption>
                          {value && !field.options?.includes(value) && <NativeSelectOption value={value}>{value}</NativeSelectOption>}
                          {field.options?.filter(Boolean).map((option) => (
                            <NativeSelectOption key={option} value={option}>{option}</NativeSelectOption>
                          ))}
                        </NativeSelect>
                      ) : (
                        <Input {...control}
                          type={field.input === 'datetime' ? 'datetime-local' : field.input}
                          step={field.input === 'number' ? 'any' : undefined}
                        />
                      )}
                    </div>
                  );
                })}
              </div>
            )}
            {keptImages && (
              <InventoryPhotoPicker
                files={imagesToAdd}
                setFiles={setImagesToAdd}
                existingPhotos={keptImages.map(image => ({ ...image, url: `${image.url}?variant=thumbnail` }))}
                removeExisting={imageId => setImagesToRemove(ids => [...ids, imageId])}
                restoreExisting={removesImages ? () => setImagesToRemove([]) : undefined}
                countExistingAgainstLimit={false}
                disabled={fieldsLocked}
                uploading={saveStage === 'photos'}
              />
            )}
            {ledger?.adjustment && (
              <InventoryLedgerStockEdit
                adjustment={ledger.adjustment}
                quantity={stockQuantity}
                reason={stockReason}
                disabled={fieldsLocked}
                onQuantityChange={setStockQuantity}
                onReasonChange={setStockReason}
              />
            )}
            {ledger?.adjustmentUnavailable && (
              <p className="rounded-md border border-amber-100 bg-amber-50 p-3 text-sm text-amber-800">
                {ledger.adjustmentUnavailable}
              </p>
            )}
            {form?.movementNotice && <p className="text-sm text-slate-600">{form.movementNotice}</p>}
            {form?.linkedLedger && onEditLinkedLedger && (
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-slate-200 p-3">
                <div className="min-w-0">
                  <p className="text-sm font-medium text-slate-800">关联库存台账</p>
                  <p className="break-words text-xs text-slate-600">{form.linkedLedger.name} · {form.linkedLedger.building}</p>
                </div>
                <Button type="button" size="sm" variant="outline" disabled={fieldsLocked || hasChanges}
                  onClick={() => form.linkedLedger && onEditLinkedLedger(form.linkedLedger)}>
                  编辑台账信息
                </Button>
                {hasChanges && <p className="w-full text-xs text-slate-500">保存本条流转记录后，再编辑关联台账。</p>}
              </div>
            )}
            {saveError && <p role="alert" className="rounded-md bg-rose-50 p-3 text-sm text-rose-700">{saveError}</p>}
          </div>
          <DialogFooter className="shrink-0 flex-row flex-wrap justify-end gap-2 border-t border-slate-100 px-5 py-3">
            <Button type="button" variant="outline" disabled={busy} onClick={onClose}>{pendingRequest ? '关闭' : closeLabel}</Button>
            {(readError || saveError) && !pendingRequest && (
              <Button type="button" variant="outline" disabled={busy} onClick={() => {
                if (kind === 'ledger' && saveError) resetDraft();
                setReadVersion((value) => value + 1);
              }}>
                {kind === 'ledger' && saveError ? '重读并清空草稿' : '重新读取'}
              </Button>
            )}
            <Button type="submit" disabled={busy || (!pendingRequest && !hasChanges)}>
              {busy && <Loader2 className="h-4 w-4 animate-spin" />}
              {saveStage === 'photos' ? '正在上传照片' : pendingRequest ? (busy ? '正在核对' : '核对原请求') : busy ? '正在保存' : '保存'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
