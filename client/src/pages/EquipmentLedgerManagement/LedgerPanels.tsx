import { Server, ShieldCheck, Clock4, ClipboardCheck, type LucideIcon } from 'lucide-react';
import { Card, CardContent } from '@/components/ui/card';

import type {
  LedgerSummary,
  LedgerQuery,
} from '@shared/equipment-ledger.interface';

export interface LedgerSelection {
  title: string;
  query: LedgerQuery;
  dimension?: 'families' | 'brands';
}

export function LedgerMetricCard({ title, icon: Icon, tone, value, unit, note, onClick }: {
  title: string;
  icon: LucideIcon;
  tone: 'blue' | 'success' | 'muted' | 'warning' | 'error';
  value: number | null;
  unit?: string;
  note?: string;
  onClick: () => void;
}) {
  return (
    <Card data-slot="card" className={`equipment-ledger-metric tone-${tone}`}>
      <CardContent data-slot="card-content" className="p-0">
        <button type="button" aria-haspopup="dialog" onClick={onClick}>
          <span className="equipment-ledger-metric-label">
            <span className="equipment-ledger-metric-icon">
              <Icon aria-hidden="true" />
            </span>
            {title}
          </span>
          <strong>
            {value?.toLocaleString('zh-CN') ?? '—'}
            {value !== null && unit && <small className="equipment-ledger-metric-unit">{unit}</small>}
          </strong>
          {note && <span className="equipment-ledger-metric-note">{note}</span>}
        </button>
      </CardContent>
    </Card>
  );
}

export function LedgerMetrics({
  summary,
  onSelect,
}: {
  summary: LedgerSummary;
  onSelect: (selection: LedgerSelection) => void;
}) {
  const definitions = [
    { key: 'total', title: '设备条目', icon: Server, tone: 'blue', query: {} },
    {
      key: 'inWarranty',
      title: '在保',
      icon: ShieldCheck,
      tone: 'success',
      query: { warranty: '在保' },
    },
    {
      key: 'expired',
      title: '过保',
      icon: Clock4,
      tone: 'blue',
      query: { warranty: '过保' },
    },
    {
      key: 'pending',
      title: '待确认',
      icon: ClipboardCheck,
      tone: 'muted',
      query: { warranty: '待确认' },
    },
  ] as const;
  return (
    <section
      className="equipment-ledger-metrics"
      aria-label={`${summary.building}设备指标`}
    >
      {definitions.map((item) => (
        <LedgerMetricCard
          key={item.key}
          title={item.title}
          icon={item.icon}
          tone={item.tone}
          value={summary.metrics[item.key]}
          onClick={() => onSelect({ title: item.title, query: item.query })}
        />
      ))}
    </section>
  );
}
