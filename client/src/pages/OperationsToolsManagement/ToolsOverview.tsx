import {
  Building2,
  ChevronRight,
  ClipboardCheck,
  ClipboardList,
  History,
  Wrench,
} from 'lucide-react';
import type { ToolBuilding } from '@shared/operations-tools.interface';
import type { deriveToolsMonth, MonthlyToolMetric } from './model';

export const MONTHLY_TOOL_METRICS = [
  {
    key: 'total',
    label: '涉及工具',
    icon: ClipboardList,
    detail: '所选月份办理或到期',
    color: 'blue',
  },
  {
    key: 'maintenance',
    label: '维护到期',
    icon: Wrench,
    detail: '按维护到期日统计',
    color: 'sky',
  },
  {
    key: 'inspection',
    label: '涉及送检',
    icon: ClipboardCheck,
    detail: '按送检截止日所在月份统计',
    color: 'amber',
  },
] as const;

export type OverviewMetric = MonthlyToolMetric | 'flows';

const METRICS = [
  ...MONTHLY_TOOL_METRICS,
  {
    key: 'flows',
    label: '送检维护记录',
    icon: History,
    detail: '按实际日期或计划日期统计',
    color: 'teal',
  },
] as const;

export function ToolsOverview({
  overview,
  buildings,
  toolsReady,
  flowsReady,
  loading,
  onMetric,
  onBuilding,
}: {
  overview: ReturnType<typeof deriveToolsMonth>;
  buildings: readonly ToolBuilding[];
  toolsReady: boolean;
  flowsReady: boolean;
  loading: boolean;
  onMetric: (key: OverviewMetric) => void;
  onBuilding: (building: ToolBuilding | null) => void;
}) {
  const unassigned = overview.byBuilding.get(null)?.total.length ?? 0;
  return (
    <>
      <section className="tools-metrics" aria-label="月度工具统计">
        {METRICS.map(({ key, label, icon: Icon, detail, color }) => {
          const ready =
            key === 'flows'
              ? flowsReady
              : toolsReady && (key !== 'total' || flowsReady);
          const count =
            key === 'flows'
              ? overview.flows.length
              : overview.groups[key].length;
          return (
            <button
              key={key}
              type="button"
              className={`tools-metric tools-metric-${color}`}
              aria-label={`查看${label}明细`}
              disabled={!ready}
              onClick={() => onMetric(key)}
            >
              <span className="tools-metric-icon">
                <Icon aria-hidden="true" />
              </span>
              <span className="tools-metric-body">
                <span>{label}</span>
                <strong>
                  {ready ? count.toLocaleString('zh-CN') : '—'}
                  {ready && <small>{key === 'flows' ? '条' : '项'}</small>}
                </strong>
                <span className="tools-metric-note">
                  {ready ? detail : loading ? '正在读取' : '数据暂不可用'}
                </span>
              </span>
              {ready && (
                <ChevronRight
                  className="tools-metric-arrow"
                  aria-hidden="true"
                />
              )}
            </button>
          );
        })}
      </section>
      {buildings.length > 0 && (
        <section
          className="tools-building-section"
          aria-labelledby="tools-buildings-title"
        >
          <div className="tools-buildings-heading">
            <h2 id="tools-buildings-title">
              <Building2 aria-hidden="true" />
              楼栋工具态势
            </h2>
            {toolsReady && flowsReady && unassigned > 0 && (
              <button
                type="button"
                className="tools-section-count"
                onClick={() => onBuilding(null)}
              >
                {unassigned} 项未分楼栋
              </button>
            )}
          </div>
          <div className="tools-building-grid">
            {buildings.map((building) => {
              const groups = overview.byBuilding.get(building);
              const due =
                (groups?.maintenance.length ?? 0) +
                (groups?.inspection.length ?? 0);
              return (
                <button
                  key={building}
                  type="button"
                  className="tools-building-card"
                  aria-label={`查看${building}工具明细`}
                  disabled={!toolsReady}
                  onClick={() => onBuilding(building)}
                >
                  <span className="tools-building-top">
                    <strong>{building}</strong>
                    {toolsReady && due > 0 && (
                      <span className="tools-building-risk">有到期</span>
                    )}
                    <ChevronRight aria-hidden="true" />
                  </span>
                  <span className="tools-building-count">
                    {MONTHLY_TOOL_METRICS.map(({ key, label }) => (
                      <span key={key}>
                        {label}
                        <strong>
                          {toolsReady && (key !== 'total' || flowsReady)
                            ? (groups?.[key].length ?? 0)
                            : '—'}
                        </strong>
                      </span>
                    ))}
                  </span>
                </button>
              );
            })}
          </div>
        </section>
      )}
    </>
  );
}
