'use strict';

// Nearest rank. Never discard a slow or malformed observation to reach the target.
const isTime = (value) => Number.isFinite(value) && value >= 0;
function evaluateSeries(values, expected, limit) {
  const complete =
    Number.isInteger(expected) && expected > 0 && values.length === expected;
  const valid = isTime(limit) && values.every(isTime);
  const sorted = valid ? values.slice().sort((a, b) => a - b) : [];
  const p95 = sorted[Math.ceil(sorted.length * 0.95) - 1] ?? null;
  const max = sorted[sorted.length - 1] ?? null;
  return {
    count: values.length,
    complete,
    valid,
    p95,
    max,
    passed: complete && valid && p95 <= limit,
    everySamplePassed: complete && valid && max <= limit,
  };
}

function evaluateFixedGroup(samples, kind, expected, limit) {
  const group = samples.filter(
    (sample) => sample.kind === kind && !sample.warmup,
  );
  const fields = [
    'domMs',
    'firstRafMs',
    'startTime',
    'nativeTime',
    'dispatchQueueMs',
    'nativeToDomMs',
    'nativeToFirstRafMs',
  ];
  const times = group.map((sample) =>
    fields.every((key) => isTime(sample[key])) &&
    sample.nativeTime <= sample.startTime &&
    (sample.nativeEventTimingDurationMs == null ||
      isTime(sample.nativeEventTimingDurationMs))
      ? sample.nativeToFirstRafMs
      : NaN,
  );
  const result = evaluateSeries(times, expected, limit);
  return {
    ...result,
    p95FirstRafMs: result.p95,
    maxFirstRafMs: result.max,
    eventTimingCoverage: group.filter((sample) =>
      isTime(sample.nativeEventTimingDurationMs),
    ).length,
  };
}

function evaluateCalendarRun(samples, rollbacks) {
  const summary = {
    'cached-day-dialog': evaluateFixedGroup(
      samples,
      'cached-day-dialog',
      20,
      150,
    ),
    'compact-picker-feedback': evaluateFixedGroup(
      samples,
      'compact-picker-feedback',
      20,
      100,
    ),
  };
  const restored =
    rollbacks.length > 0 &&
    rollbacks.every(
      (row) =>
        row.passed === true &&
        typeof row.draft === 'string' &&
        row.restored === row.draft &&
        row.posts === 1,
    );
  return {
    summary,
    restored,
    passed: restored && Object.values(summary).every((group) => group.passed),
  };
}

module.exports = { evaluateSeries, evaluateFixedGroup, evaluateCalendarRun };
