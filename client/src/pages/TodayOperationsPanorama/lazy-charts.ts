import { lazy } from 'react';

export const loadPanoramaCharts = () => import('./charts');

export const RackUsageGauge = lazy(() =>
  loadPanoramaCharts().then((charts) => ({ default: charts.RackUsageGauge })),
);
export const RackLoadChart = lazy(() =>
  loadPanoramaCharts().then((charts) => ({ default: charts.RackLoadChart })),
);
export const SevenDayAlarmChart = lazy(() =>
  loadPanoramaCharts().then((charts) => ({ default: charts.SevenDayAlarmChart })),
);
export const YesterdayAlarmChart = lazy(() =>
  loadPanoramaCharts().then((charts) => ({ default: charts.YesterdayAlarmChart })),
);
export const RackUsageDetailChart = lazy(() =>
  loadPanoramaCharts().then((charts) => ({ default: charts.RackUsageDetailChart })),
);
