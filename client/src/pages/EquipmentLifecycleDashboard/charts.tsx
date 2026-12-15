import type { ExpiryHeatmapRow, TopDeviceItem } from './model';

const MONTH_LABELS = [
  '1月',
  '2月',
  '3月',
  '4月',
  '5月',
  '6月',
  '7月',
  '8月',
  '9月',
  '10月',
  '11月',
  '12月',
] as const;

const HEATMAP_LEGEND_LEVELS = [1, 2, 3, 4, 5] as const;

function getHeatmapLevel(value: number, maximum: number): number {
  if (!Number.isFinite(value) || value <= 0 || maximum <= 0) return 0;
  return Math.min(5, Math.max(1, Math.ceil((value / maximum) * 5)));
}

export interface ExpiryHeatmapSelection {
  building: string;
  monthIndex: number;
  monthLabel: string;
  value: number;
}

export function ExpiryHeatmap({
  data,
  onSelect,
}: {
  data: readonly ExpiryHeatmapRow[];
  onSelect?: (selection: ExpiryHeatmapSelection) => void;
}) {
  if (data.length === 0) {
    return <p className="lifecycle-chart-empty">暂无设备到期数据</p>;
  }

  const maximum = Math.max(
    0,
    ...data.flatMap((row) =>
      row.values.map((value) => (Number.isFinite(value) ? value : 0)),
    ),
  );

  return (
    <figure
      className="lifecycle-heatmap lifecycle-expiry-heatmap"
      role="group"
      aria-label="各楼栋设备到期月份热力图"
    >
      <div
        className="lifecycle-heatmap-grid"
        role="grid"
        aria-label="楼栋与月份设备到期热度"
        aria-rowcount={data.length + 1}
        aria-colcount={MONTH_LABELS.length + 1}
      >
        <span
          className="lifecycle-heatmap-building"
          role="columnheader"
          aria-label="楼栋"
          aria-rowindex={1}
          aria-colindex={1}
        />
        {MONTH_LABELS.map((month, monthIndex) => (
          <span
            key={month}
            className="lifecycle-heatmap-month"
            role="columnheader"
            aria-rowindex={1}
            aria-colindex={monthIndex + 2}
          >
            {month}
          </span>
        ))}
        {data.map((row, rowIndex) => [
          <strong
            key={`${row.building}-label`}
            className="lifecycle-heatmap-building"
            role="rowheader"
            aria-rowindex={rowIndex + 2}
            aria-colindex={1}
          >
            {row.building}
          </strong>,
          ...MONTH_LABELS.map((month, monthIndex) => {
            const rawValue = row.values[monthIndex] ?? 0;
            const value = Number.isFinite(rawValue) ? rawValue : 0;
            const level = getHeatmapLevel(value, maximum);
            const label = `${row.building}${month}设备到期热度 ${value}`;

            return (
              <button
                key={`${row.building}-${month}`}
                type="button"
                className={`lifecycle-heatmap-cell lifecycle-heatmap-level-${level}`}
                role="gridcell"
                aria-haspopup="dialog"
                aria-label={label}
                aria-rowindex={rowIndex + 2}
                aria-colindex={monthIndex + 2}
                title={label}
                data-level={level}
                data-value={value}
                onClick={() =>
                  onSelect?.({
                    building: row.building,
                    monthIndex,
                    monthLabel: month,
                    value,
                  })
                }
              />
            );
          }),
        ])}
      </div>
      <figcaption className="lifecycle-heatmap-legend">
        <span>少</span>
        <span className="lifecycle-heatmap-legend-levels" aria-hidden="true">
          {HEATMAP_LEGEND_LEVELS.map((level) => (
            <i
              key={level}
              className={`lifecycle-heatmap-legend-cell lifecycle-heatmap-level-${level}`}
            />
          ))}
        </span>
        <span>多</span>
      </figcaption>
    </figure>
  );
}

export function TopDevicesList({
  data,
  onSelect,
}: {
  data: readonly TopDeviceItem[];
  onSelect?: (item: TopDeviceItem) => void;
}) {
  if (data.length === 0) {
    return <p className="lifecycle-chart-empty">暂无设备数量排行数据</p>;
  }
  const maximum = Math.max(1, ...data.map(item => item.count));

  return (
    <ol
      className="lifecycle-top-list lifecycle-top-devices-list"
      aria-label="设备数量 TOP5"
    >
      {data.slice(0, 5).map((item, index) => (
        <li key={item.id} className="lifecycle-top-device-item">
          <button
            type="button"
            className="lifecycle-top-device-trigger"
            aria-haspopup="dialog"
            aria-label={`查看${item.name}设备清单，共${item.count}条`}
            onClick={() => onSelect?.(item)}
          >
            <span
              className={`lifecycle-top-rank lifecycle-top-device-rank lifecycle-top-device-rank-${index + 1}`}
              aria-label={`第 ${index + 1} 名`}
            >
              {index + 1}
            </span>
            <span className="lifecycle-top-device-name">{item.name}</span>
            <strong className="lifecycle-top-device-count">{item.count}</strong>
            <span className="lifecycle-top-device-track" aria-hidden="true">
              <i style={{ width: `${item.count * 100 / maximum}%` }} />
            </span>
          </button>
        </li>
      ))}
    </ol>
  );
}
