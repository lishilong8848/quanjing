import { memo, useMemo } from 'react';
import EChartsReactCore from 'echarts-for-react/lib/core';
import * as echarts from 'echarts/core';
import { LineChart } from 'echarts/charts';
import { GridComponent, TooltipComponent } from 'echarts/components';
import { CanvasRenderer } from 'echarts/renderers';
import type { EChartsOption } from 'echarts';

echarts.use([LineChart, GridComponent, TooltipComponent, CanvasRenderer]);

type TemperaturePoint = { time: string; temp: number };
const chartStyle = { height: '100%', width: '100%' };

function buildTemperatureTrendOption(hourlyData: readonly TemperaturePoint[]): EChartsOption {
  const temperatures = hourlyData
    .map((item) => item.temp)
    .filter((value) => Number.isFinite(value));
  const minTemp =
    temperatures.length > 0 ? Math.floor(Math.min(...temperatures) - 2) : 0;
  const maxTemp =
    temperatures.length > 0 ? Math.ceil(Math.max(...temperatures) + 2) : 45;

  return {
    animation: false,
    tooltip: {
      trigger: 'axis',
      formatter: '{b}: {c}℃',
      textStyle: { fontSize: 10 },
      confine: true,
    },
    grid: {
      left: 8,
      right: 12,
      top: 24,
      bottom: 16,
    },
    xAxis: {
      type: 'category',
      data: hourlyData.map((item) => item.time),
      axisLine: { show: true, lineStyle: { color: '#e5e7eb' } },
      axisTick: { show: false },
      axisLabel: {
        fontSize: 9,
        color: '#64748b',
        interval: 1,
      },
      boundaryGap: false,
    },
    yAxis: {
      type: 'value',
      min: minTemp,
      max: maxTemp,
      axisLine: { show: false },
      axisTick: { show: false },
      axisLabel: {
        show: false,
        fontSize: 9,
        color: 'transparent',
        formatter: '{value}°',
        margin: 4,
      },
      splitLine: {
        show: true,
        lineStyle: { color: '#eef2ff', type: 'dashed' },
      },
    },
    series: [
      {
        type: 'line',
        data: hourlyData.map((item) => item.temp),
        smooth: 0.35,
        symbol: 'circle',
        symbolSize: 5,
        lineStyle: { color: '#2563eb', width: 2 },
        itemStyle: { color: '#2563eb', borderColor: '#ffffff', borderWidth: 2 },
        label: {
          show: true,
          position: 'top',
          formatter: '{c}°',
          fontSize: 9,
          color: '#2563eb',
          distance: 6,
        },
        areaStyle: {
          color: {
            type: 'linear',
            x: 0,
            y: 0,
            x2: 0,
            y2: 1,
            colorStops: [
              { offset: 0, color: 'rgba(37,99,235,0.18)' },
              { offset: 1, color: 'rgba(20,184,166,0.03)' },
            ],
          },
        },
      },
    ],
  };
}

export default memo(function WeatherTemperatureChart({
  points,
  onReady,
}: {
  points: readonly TemperaturePoint[];
  onReady?: () => void;
}) {
  const option = useMemo(() => buildTemperatureTrendOption(points), [points]);
  return (
    <EChartsReactCore
      echarts={echarts}
      option={option}
      theme="ud"
      style={chartStyle}
      onChartReady={onReady}
    />
  );
});
