import { useId } from 'react';
import type { InventoryRecordEditForm } from '@shared/inventory-management.interface';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';

type StockAdjustment = NonNullable<NonNullable<InventoryRecordEditForm['ledger']>['adjustment']>;

const quantityFormat = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 20 });

export function InventoryLedgerStockEdit({
  adjustment,
  quantity,
  reason,
  disabled,
  onQuantityChange,
  onReasonChange,
}: {
  adjustment: StockAdjustment;
  quantity: string;
  reason: string;
  disabled: boolean;
  onQuantityChange: (value: string) => void;
  onReasonChange: (value: string) => void;
}) {
  const id = useId();
  const latest = adjustment.latest;
  const change = Number((Number(quantity) - adjustment.quantity).toFixed(6));
  return (
    <section className="space-y-3 rounded-xl border border-blue-100 bg-white p-4" aria-labelledby={`${id}-title`}>
      <h3 className="text-sm font-semibold text-slate-900" id={`${id}-title`}>剩余库存调整</h3>
      <div className="grid gap-3 sm:grid-cols-2">
        <div className="min-w-0 rounded-lg bg-slate-50 px-3 py-2">
          <div className="text-xs font-medium text-slate-600">当前剩余库存</div>
          <div className="mt-1 break-all text-lg font-semibold tabular-nums text-slate-900">
            {quantityFormat.format(adjustment.quantity)}{adjustment.unit && ` ${adjustment.unit}`}
          </div>
        </div>
        <div className="min-w-0">
          <label className="mb-1.5 block text-sm font-medium text-slate-700" htmlFor={`${id}-quantity`}>调整后数量</label>
          <Input
            id={`${id}-quantity`}
            inputMode="decimal"
            value={quantity}
            placeholder="留空则保持原数量"
            disabled={disabled}
            onChange={event => onQuantityChange(event.target.value)}
          />
          {quantity.trim() && Number.isFinite(change) && change !== 0 && (
            <p role="status" className="mt-1 text-xs text-slate-600">
              {change > 0 ? '调增' : '调减'} {quantityFormat.format(Math.abs(change))} {adjustment.unit}
            </p>
          )}
        </div>
      </div>
      <div>
        <label className="mb-1.5 block text-sm font-medium text-slate-700" htmlFor={`${id}-reason`}>
          调整原因 <span className="text-xs font-normal text-slate-500">库存数量变更时必填</span>
        </label>
        <Textarea
          id={`${id}-reason`}
          value={reason}
          maxLength={300}
          rows={2}
          disabled={disabled}
          onChange={event => onReasonChange(event.target.value)}
        />
      </div>
      {latest && (
        <details className="rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-600">
          <summary className="cursor-pointer font-medium">最近一次库存调整</summary>
          <dl className="mt-2 grid grid-cols-2 gap-2 sm:grid-cols-3">
            <div><dt>调整前</dt><dd className="tabular-nums">{quantityFormat.format(latest.before)}</dd></div>
            <div><dt>调整后</dt><dd className="tabular-nums">{quantityFormat.format(latest.after)}</dd></div>
            <div><dt>调整差额</dt><dd className="tabular-nums">{quantityFormat.format(Number((latest.after - latest.before).toFixed(6)))}</dd></div>
            <div><dt>调整人</dt><dd className="[overflow-wrap:anywhere]">{latest.operator}</dd></div>
            <div><dt>调整时间</dt><dd>{new Date(latest.at).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false })}</dd></div>
            <div className="col-span-2"><dt>原因</dt><dd className="whitespace-pre-wrap [overflow-wrap:anywhere]">{latest.reason}</dd></div>
          </dl>
        </details>
      )}
    </section>
  );
}
