import type { ReactNode } from 'react';
import { CalendarClock, ClipboardCheck, Clock4, Cog, ShieldAlert, ShieldCheck, Wrench } from 'lucide-react';
import { Card, CardContent, CardHeader } from '@/components/ui/card';
import { LedgerMetricCard } from '../EquipmentLedgerManagement/LedgerPanels';

import { ExpiryHeatmap, TopDevicesList } from './charts';
import type { EquipmentLifecycleView, LifecycleDrilldownTarget } from './model';

type Tone = 'green' | 'amber' | 'red' | 'blue' | 'slate' | 'gray';
type Segment = { label: string; status: string; tone: Tone; count: number };
type OpenDetails = (target: LifecycleDrilldownTarget) => void;
type BuildingStatus = { building: string; inWarranty: number; warning?: number; expired: number };

const fmt = (value: number | null) => value === null ? '—' : value.toLocaleString('zh-CN');

function Panel({ title, note, onClick, children }: {
  title: string; note?: ReactNode; onClick?: () => void; children: ReactNode;
}) {
  return (
    <Card data-slot="card" className="lifecycle-overview-panel">
      <CardHeader data-slot="card-header" className="lifecycle-overview-heading">
        <h2 data-slot="card-title">{onClick ? <button type="button" aria-haspopup="dialog" onClick={onClick}>{title}</button> : title}</h2>
        {note && <span>{note}</span>}
      </CardHeader>
      <CardContent data-slot="card-content" className="lifecycle-overview-content">{children}</CardContent>
    </Card>
  );
}

function SegmentBar({ segments, large, select }: { segments: Segment[]; large?: boolean; select: (segment: Segment) => void }) {
  const total = segments.reduce((sum, segment) => sum + segment.count, 0);
  return (
    <div className="lifecycle-segment-bar" data-large={large || undefined}>
      {segments.filter(segment => segment.count > 0).map(segment => (
        <button key={segment.status} type="button" data-tone={segment.tone} style={{ flexGrow: segment.count }}
          aria-haspopup="dialog" aria-label={`${segment.label} ${fmt(segment.count)}，查看清单`} onClick={() => select(segment)}>
          {large && segment.count / total >= .035
            ? segment.count / total >= .18 ? `${segment.label} ${fmt(segment.count)}` : fmt(segment.count)
            : null}
        </button>
      ))}
    </div>
  );
}

function contractSegments({ inWarranty, warning, expired }: Omit<BuildingStatus, 'building'>): Segment[] {
  return [
    { label: '在保', status: '在保', tone: 'green', count: inWarranty },
    ...(warning !== undefined ? [{ label: '三月预警', status: '三月预警', tone: 'amber' as const, count: warning }] : []),
    { label: warning !== undefined ? '过保' : '到期', status: warning !== undefined ? '过保' : '到期',
      tone: warning !== undefined ? 'red' : 'blue', count: expired },
  ];
}

function BuildingBars({ rows, onClick }: {
  rows: readonly BuildingStatus[];
  onClick: (building: string, status?: string) => void;
}) {
  if (!rows.length) return <p className="lifecycle-overview-empty">暂无楼栋记录</p>;
  const columns = contractSegments(rows[0]);
  return (
    <table className="lifecycle-building-bars">
      <thead><tr>
        <th scope="col">楼栋</th>
        <th scope="col">状态占比</th>
        {columns.map(segment => <th key={segment.status} scope="col" data-tone={segment.tone}>
          <i aria-hidden="true" />{segment.label}
        </th>)}
      </tr></thead>
      <tbody>
        {rows.map(row => {
          const segments = contractSegments(row);
          return (
            <tr key={row.building}>
              <th scope="row">
                <button type="button" className="lifecycle-building-name" aria-haspopup="dialog"
                  onClick={() => onClick(row.building)}>{row.building}</button>
              </th>
              <td><SegmentBar segments={segments} select={segment => onClick(row.building, segment.status)} /></td>
              {segments.map(segment => <td key={segment.status} data-tone={segment.tone}>
                <button type="button" aria-haspopup="dialog" className="lifecycle-building-count"
                  aria-label={`${row.building} ${segment.label} ${segment.count}，查看清单`}
                  onClick={() => onClick(row.building, segment.status)}>{fmt(segment.count)}</button>
              </td>)}
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

function SummaryStatus({ rows, total, name, source, open, showTotal }: {
  rows: readonly BuildingStatus[]; total: number | null; name: string;
  source: 'keyParts' | 'longTermMaintenance'; open: OpenDetails; showTotal?: boolean;
}) {
  const sums = rows.reduce((sum, row) => ({
    inWarranty: sum.inWarranty + row.inWarranty, warning: sum.warning + (row.warning ?? 0), expired: sum.expired + row.expired,
  }), { inWarranty: 0, warning: 0, expired: 0 });
  const segments = contractSegments({ ...sums, warning: showTotal ? undefined : sums.warning });
  const drill = (status?: string, building?: string) => open({
    source, status, building, title: [building, status, `${name}清单`].filter(Boolean).join(' · '),
  });
  return (
    <Panel title={name} onClick={() => drill()}>
      <div className="lifecycle-status-summary">
        {segments.map(segment => (
          <button key={segment.status} type="button" data-tone={segment.tone} aria-haspopup="dialog" onClick={() => drill(segment.status)}>
            <strong>{fmt(total === null ? null : segment.count)}</strong><span>{segment.label}</span>
          </button>
        ))}
        {showTotal && <button type="button" aria-haspopup="dialog" onClick={() => drill()}>
          <strong>{fmt(total)}</strong><span>合计</span>
        </button>}
      </div>
      <SegmentBar segments={segments} select={segment => drill(segment.status)} />
      {rows.length > 0 && <details className="lifecycle-overview-detail">
        <summary>按楼栋查看</summary>
        <BuildingBars rows={rows} onClick={(building, status) => drill(status, building)} />
      </details>}
    </Panel>
  );
}

export default function LifecycleOverview({ view, open }: { view: EquipmentLifecycleView; open: OpenDetails }) {
  const { summary } = view;
  const warning = summary.maintenanceContracts === null ? null
    : view.maintenanceContracts.reduce((count, row) => count + row.warning, 0);
  const equipmentStatuses = new Map<string, number>();
  for (const { status } of view.assets) equipmentStatuses.set(status, (equipmentStatuses.get(status) ?? 0) + 1);
  const equipmentSegments: Segment[] = [
    { label: '在用 · 未到期', status: '未到期', tone: 'green', count: equipmentStatuses.get('未到期') ?? 0 },
    { label: '待评估', status: '待评估', tone: 'slate', count: equipmentStatuses.get('待评估') ?? 0 },
    { label: '状态未填报', status: '未填写', tone: 'gray', count: equipmentStatuses.get('未填写') ?? 0 },
    ...[...equipmentStatuses].filter(([status]) => !['未到期', '待评估', '未填写'].includes(status))
      .map(([status, count]) => ({ label: status, status, count, tone: 'blue' as const })),
  ];
  const equipmentDetails = (title: string, status?: string) => open({ source: 'equipment', title: `${title}清单`, status });
  const contractDetails = (status?: string, building?: string) => open({
    source: 'maintenanceContracts', status, building, title: [building, status, '维护合同清单'].filter(Boolean).join(' · '),
  });

  return (
    <div className="lifecycle-overview">
      <section className="equipment-ledger-metrics lifecycle-risk-grid" aria-label="生命周期风险">
        <LedgerMetricCard title="已过保 / 超期合同" icon={ShieldAlert} value={summary.expiredContracts} unit="份" tone="error"
          onClick={() => contractDetails('过保')} />
        <LedgerMetricCard title="三月内临期预警" icon={CalendarClock} value={warning} unit="份" tone="warning"
          onClick={() => contractDetails('三月预警')} />
        <LedgerMetricCard title="设备到期数" icon={Clock4} value={summary.expiringEquipment} unit="台" tone="blue"
          onClick={() => equipmentDetails('设备到期', '待评估')} />
        <LedgerMetricCard title="待评估设备" icon={ClipboardCheck} value={summary.equipmentTotal === null ? null : equipmentStatuses.get('待评估') ?? 0}
          unit="台" tone="muted" onClick={() => equipmentDetails('待评估设备', '待评估')} />
      </section>

      <section className="lifecycle-overview-grid lifecycle-overview-main" aria-label="合同状态与设备现状">
        <Panel title="按楼栋 · 合同状态分布" note={summary.maintenanceContracts === null ? '合同数据暂不可用' : `共 ${fmt(summary.maintenanceContracts)} 份合同`}
          onClick={() => contractDetails()}>
          <BuildingBars rows={view.maintenanceContracts} onClick={(building, status) => contractDetails(status, building)} />
        </Panel>
        <Panel title="生命周期阶段分布" note={summary.equipmentTotal === null ? '设备数据暂不可用' : (
          <button type="button" aria-haspopup="dialog" aria-label={`合计 ${fmt(summary.equipmentTotal)} 台，查看全部设备`}
            onClick={() => equipmentDetails('全部设备')}>合计 {fmt(summary.equipmentTotal)} 台</button>
        )}
          onClick={() => equipmentDetails('设备状态')}>
          <SegmentBar segments={equipmentSegments} large select={segment => equipmentDetails(segment.label + '设备', segment.status)} />
          <div className="lifecycle-stage-legend">
            {equipmentSegments.map(segment => (
              <button key={segment.status} type="button" aria-haspopup="dialog" data-tone={segment.tone}
                onClick={() => equipmentDetails(segment.label + '设备', segment.status)}>
                <span><i />{segment.label}</span><strong>{fmt(summary.equipmentTotal === null ? null : segment.count)}</strong>
                {summary.equipmentTotal !== null && summary.equipmentTotal > 0 &&
                  <small>占比 {(segment.count * 100 / summary.equipmentTotal).toFixed(1)}%</small>}
              </button>
            ))}
          </div>
          <div className="lifecycle-inventory">
            <h3>资产概览</h3>
            <div className="lifecycle-inventory-grid">
              <LedgerMetricCard title="关键零件" icon={Cog} tone="blue" value={summary.keyPartTotal} unit="件" onClick={() => open({ source: 'keyParts', title: '关键器件清单' })} />
              <LedgerMetricCard title="长期维护" icon={Wrench} tone="blue" value={summary.longTermMaintenance} unit="项"
                onClick={() => open({ source: 'longTermMaintenance', title: '长期维护项清单' })} />
              <LedgerMetricCard title="合同在保率" icon={ShieldCheck} tone="success" value={view.maintenanceContractInWarrantyRate} unit="%" onClick={() => contractDetails()} />
            </div>
          </div>
          <details className="lifecycle-overview-detail">
            <summary>按楼栋查看设备状态</summary>
            <ul className="lifecycle-usage-details">
              {view.buildingUsage.map(row => <li key={row.building}>
                <button type="button" aria-haspopup="dialog" onClick={() => open({ source: 'equipment', building: row.building, title: `${row.building}设备清单` })}>{row.building}</button>
                <button type="button" aria-haspopup="dialog" onClick={() => open({ source: 'equipment', building: row.building, status: '未到期', title: `${row.building}未到期设备清单` })}>未到期 {fmt(row.notExpired)}</button>
                <button type="button" aria-haspopup="dialog" onClick={() => open({ source: 'equipment', building: row.building, status: '待评估', title: `${row.building}待评估设备清单` })}>待评估 {fmt(row.evaluation)}</button>
              </li>)}
              {view.buildingUsage.length === 0 && <li>暂无楼栋记录</li>}
            </ul>
          </details>
        </Panel>
      </section>

      <section className="lifecycle-overview-grid lifecycle-overview-status" aria-label="器件预警与长期维护">
        <SummaryStatus rows={view.keyPartWarnings} total={summary.keyPartTotal} name="关键器件预警" source="keyParts" open={open} />
        <SummaryStatus rows={view.longTermMaintenance} total={summary.longTermMaintenance} name="长期维护项" source="longTermMaintenance" open={open} showTotal />
      </section>

      <section className="lifecycle-overview-grid" aria-label="到期时间和设备排名">
        <Panel title="设备到期时间分布" note="按楼栋 × 月份" onClick={() => equipmentDetails('设备到期日期')}>
          <ExpiryHeatmap data={view.expiryHeatmap} onSelect={({ building, monthIndex, monthLabel }) => open({
            source: 'equipment', title: `${building} · ${monthLabel}到期设备清单`,
            description: `${building}历年${monthLabel}到期设备`, building, expiryMonth: monthIndex + 1,
          })} />
        </Panel>
        <Panel title="设备数量 TOP5" onClick={() => equipmentDetails('全部设备')}>
          <TopDevicesList data={view.topDevices} onSelect={item => open({
            source: 'equipment', title: `${item.name}设备清单`, deviceName: item.name,
          })} />
        </Panel>
      </section>
    </div>
  );
}

