import { useEffect, useRef, useState } from 'react';
import { ArrowUpRight, ChevronLeft, ChevronRight, Search } from 'lucide-react';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import type {
  EquipmentRepairHistory,
  EquipmentRepairInspectionCandidate,
  EquipmentRepairInspectionPage,
  EquipmentRepairInspectionResult,
} from '@shared/equipment-history.interface';
import { getRepairInspections, linkRepairInspection } from './api';

const dateFormat = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});

function time(value: string): string {
  return Number.isFinite(Date.parse(value)) ? dateFormat.format(new Date(value)) : '';
}

function feishuUrl(value: string): string {
  try {
    const url = new URL(value);
    if (
      url.protocol === 'https:' && !url.username && !url.password && !url.port &&
      (url.hostname === 'feishu.cn' || url.hostname.endsWith('.feishu.cn'))
    ) return url.href;
  } catch {
    // A missing or invalid link does not prevent the association.
  }
  return '';
}

function requestError(error: unknown, fallback: string): string {
  const response = (error as { response?: { status?: number; data?: { message?: unknown } } })?.response;
  switch (response?.status) {
    case 401: return '登录已失效，请重新登录';
    case 403: return '当前账号无权关联这条维修记录';
    case 400:
    case 404:
    case 409: {
      const message = response.data?.message;
      return typeof message === 'string' && message.length <= 120 ? message : fallback;
    }
    default: return fallback;
  }
}

export function RepairInspectionDialog({
  assetId,
  repair,
  onClose,
  onLinked,
  onRestoreFocus,
}: {
  assetId: string;
  repair: EquipmentRepairHistory;
  onClose: () => void;
  onLinked: (repair: EquipmentRepairHistory) => void;
  onRestoreFocus: () => void;
}) {
  const [input, setInput] = useState('');
  const [query, setQuery] = useState({ search: '', page: 1 });
  const [data, setData] = useState<EquipmentRepairInspectionPage | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [selection, setSelection] = useState<EquipmentRepairInspectionCandidate | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState('');
  const [needsCheck, setNeedsCheck] = useState(false);
  const [receipt, setReceipt] = useState<EquipmentRepairInspectionResult | null>(null);
  const inFlight = useRef(false);
  const repairId = repair.id;

  useEffect(() => {
    const controller = new AbortController();
    void getRepairInspections({ assetId, repairId, ...query }, controller.signal)
      .then((next) => {
        if (controller.signal.aborted) return;
        setData(next);
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        setLoadError(requestError(error, '检修记录暂时无法读取，请重试'));
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [assetId, repairId, query]);

  const readPage = (search: string, page: number) => {
    setSelection(null);
    setData(null);
    setLoading(true);
    setLoadError('');
    setSaveError('');
    setQuery({ search, page });
  };

  const save = async () => {
    if (!selection || inFlight.current || receipt) return;
    inFlight.current = true;
    setSaving(true);
    setSaveError('');
    try {
      const next = await linkRepairInspection({ assetId, repairId, inspectionId: selection.id });
      setReceipt(next);
      onLinked(next.repair);
    } catch (error: unknown) {
      const status = (error as { response?: { status?: number } })?.response?.status;
      const uncertain = needsCheck || !status || status >= 500;
      setNeedsCheck(uncertain);
      setSaveError(requestError(error, uncertain
        ? '关联结果暂未确认，请使用这条检修记录重新核对'
        : '关联未保存，请核对维修单后重试'));
    } finally {
      inFlight.current = false;
      setSaving(false);
    }
  };

  const repairLink = feishuUrl(receipt?.repairUrl || data?.repairUrl || '');
  const preview = selection
    ? [
        { label: '关联检修', value: selection.title },
        { label: '维修开始时间', value: !repair.startedAt && time(selection.startedAt) },
        { label: '维修结束时间', value: !repair.endedAt && time(selection.endedAt) },
        { label: '故障维修原因', value: !repair.cause && selection.cause },
        { label: '维修进展描述', value: !repair.result && selection.result },
      ].filter((item): item is { label: string; value: string } => Boolean(item.value))
    : [];

  return (
    <Dialog open onOpenChange={(open) => { if (!open && !inFlight.current) onClose(); }}>
      <DialogContent
        showCloseButton={false}
        className="equipment-ledger-dialog sm:max-w-2xl"
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          onRestoreFocus();
        }}
      >
        <DialogHeader>
          <DialogTitle>关联检修</DialogTitle>
          <DialogDescription>
            {repair.repairNumber ? `维修单 ${repair.repairNumber} · ` : ''}
            选择本楼已完成的检修记录
          </DialogDescription>
        </DialogHeader>
        <div className="equipment-ledger-detail-body equipment-inspection-body" aria-busy={loading || saving}>
          {receipt ? (
            <div className="equipment-inspection-success" role="status">
              <strong>{receipt.alreadyLinked ? '已核对检修关联' : '已关联检修并核对飞书写入'}</strong>
              <p>{selection?.title}</p>
              {receipt.fieldsWritten.length > 0 ? <p>已写入 {receipt.fieldsWritten.join('、')}</p> : null}
              <p>维修流程状态 {receipt.repair.status}</p>
              {receipt.repair.status !== '维修完成' && repairLink ? <p>维修流程请在飞书原记录确认</p> : null}
            </div>
          ) : (
            <>
              <form className="equipment-inspection-search" role="search" onSubmit={(event) => {
                event.preventDefault();
                if (!saving && !needsCheck) readPage(input.trim(), 1);
              }}>
                <Input
                  value={input}
                  onChange={(event) => setInput(event.target.value)}
                  placeholder="搜索检修名称或编号"
                  aria-label="搜索已完成的检修"
                  maxLength={120}
                  disabled={saving || needsCheck}
                />
                <Button type="submit" variant="outline" disabled={saving || needsCheck}>
                  <Search aria-hidden="true" /> 搜索
                </Button>
              </form>
              {loading ? (
                <p className="equipment-history-message" role="status">正在读取检修记录…</p>
              ) : loadError ? (
                <div className="equipment-inspection-error" role="alert">
                  {loadError}
                  <Button type="button" variant="outline" size="sm" onClick={() => readPage(query.search, query.page)}>
                    重试
                  </Button>
                </div>
              ) : data?.items.length ? (
                <>
                  <fieldset className="equipment-inspection-options" disabled={saving || needsCheck}>
                    <legend className="sr-only">已完成的检修记录</legend>
                    {data.items.map((item) => (
                      <label key={item.id} className="equipment-inspection-option">
                        <input
                          type="radio"
                          name="equipment-repair-inspection"
                          value={item.id}
                          checked={selection?.id === item.id}
                          onChange={() => { setSelection(item); setSaveError(''); }}
                        />
                        <span>
                          <strong>{item.title}</strong>
                          <span className="equipment-inspection-option-meta">
                            {[item.building, item.equipment, [time(item.startedAt), time(item.endedAt)].filter(Boolean).join(' 至 ')].filter(Boolean).join(' · ')}
                          </span>
                        </span>
                        {item.linked || item.suggested ? (
                          <span className="equipment-inspection-tag">{item.linked ? '已关联' : '建议核对'}</span>
                        ) : null}
                      </label>
                    ))}
                  </fieldset>
                  <nav className="equipment-inspection-pagination" aria-label="检修记录分页">
                    <span>共 {data.total} 条 · {data.page} / {data.totalPages}</span>
                    <Button
                      type="button"
                      variant="outline"
                      size="icon-xs"
                      aria-label="上一页检修记录"
                      disabled={data.page <= 1 || saving || needsCheck}
                      onClick={() => readPage(query.search, data.page - 1)}
                    ><ChevronLeft aria-hidden="true" /></Button>
                    <Button
                      type="button"
                      variant="outline"
                      size="icon-xs"
                      aria-label="下一页检修记录"
                      disabled={data.page >= data.totalPages || saving || needsCheck}
                      onClick={() => readPage(query.search, data.page + 1)}
                    ><ChevronRight aria-hidden="true" /></Button>
                  </nav>
                </>
              ) : (
                <p className="equipment-history-message" role="status">
                  {query.search ? '未找到符合搜索条件的已完成检修' : '本楼暂无可关联的已完成检修'}
                </p>
              )}
              {preview.length ? (
                <section className="equipment-inspection-preview" aria-label="飞书写入预览">
                  <h3>飞书写入预览</h3>
                  <p>{selection?.linked ? '核对已有的检修关联，并补齐空白字段' : '确认关联并补齐空白字段'}</p>
                  <dl>
                    {preview.map(({ label, value }) => (
                      <div key={label}><dt>{label}</dt><dd>{value}</dd></div>
                    ))}
                  </dl>
                </section>
              ) : null}
              {saveError ? <p className="equipment-inspection-error" role="alert">{saveError}</p> : null}
            </>
          )}
        </div>
        <footer className="equipment-ledger-dialog-footer equipment-inspection-footer">
          {repairLink ? (
            <Button asChild variant="link" size="sm">
              <a href={repairLink} target="_blank" rel="noopener noreferrer">
                查看飞书维修记录 <ArrowUpRight aria-hidden="true" />
              </a>
            </Button>
          ) : null}
          <Button type="button" variant="outline" disabled={saving} onClick={onClose}>关闭</Button>
          {!receipt ? (
            <Button type="button" onClick={() => { void save(); }} disabled={!selection || saving || loading}>
              {saving ? '正在保存并核对…' : needsCheck ? '重新核对关联' : selection?.linked ? '核对关联' : '确认关联'}
            </Button>
          ) : null}
        </footer>
      </DialogContent>
    </Dialog>
  );
}
