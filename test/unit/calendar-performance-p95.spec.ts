// The original browser collector lived under ignored output/. Exercise its
// maintained scoring and rollback contract directly, without generated scripts.
const {
  evaluateSeries,
  evaluateFixedGroup,
  evaluateCalendarRun,
} = require('../helpers/interaction-performance.cjs');

const sample = (value: number) => ({
  kind: 'cached-day-dialog',
  warmup: false,
  domMs: value,
  firstRafMs: value,
  startTime: 200,
  nativeTime: 190,
  dispatchQueueMs: 10,
  nativeToDomMs: value,
  nativeToFirstRafMs: value,
  nativeEventTimingDurationMs: null,
});

describe('actual fixed performance collector P95', () => {
  it('keeps one slow maximum and warmup, passing nearest-rank P95 without changing raw order', () => {
    const raw = [
      { ...sample(900), warmup: true },
      ...Array.from({ length: 19 }, () => sample(80)),
      sample(207),
    ];
    const before = JSON.stringify(raw);
    const result = evaluateFixedGroup(raw, 'cached-day-dialog', 20, 150);
    expect(result).toMatchObject({
      count: 20,
      complete: true,
      passed: true,
      p95FirstRafMs: 80,
      maxFirstRafMs: 207,
      eventTimingCoverage: 0,
    });
    expect(JSON.stringify(raw)).toBe(before);
  });
  it('fails when two of twenty exceed the limit', () => {
    const raw = [
      ...Array.from({ length: 18 }, () => sample(80)),
      sample(151),
      sample(207),
    ];
    expect(evaluateFixedGroup(raw, 'cached-day-dialog', 20, 150)).toMatchObject(
      { passed: false, p95FirstRafMs: 151 },
    );
  });
  it.each([NaN, Infinity, -1, undefined, null])(
    'rejects invalid native timings %p without zero filling',
    (value) => {
      const raw = Array.from({ length: 20 }, () => sample(80));
      raw[0].nativeTime = value as number;
      expect(
        evaluateFixedGroup(raw, 'cached-day-dialog', 20, 150),
      ).toMatchObject({ passed: false, valid: false });
    },
  );
  it('does not approve partial fixed groups', () => {
    expect(
      evaluateFixedGroup([sample(80)], 'cached-day-dialog', 20, 150),
    ).toMatchObject({ passed: false, complete: false });
    expect(evaluateFixedGroup([], 'cached-day-dialog', 20, 150)).toMatchObject({
      passed: false,
      complete: false,
    });
    expect(
      evaluateFixedGroup(
        Array.from({ length: 21 }, () => sample(80)),
        'cached-day-dialog',
        20,
        150,
      ),
    ).toMatchObject({ passed: false, complete: false });
  });
  it.each([100, 150])('accepts only the exact inclusive limit %p', (limit) => {
    expect(
      evaluateFixedGroup(
        Array.from({ length: 20 }, () => sample(limit)),
        'cached-day-dialog',
        20,
        limit,
      ).passed,
    ).toBe(true);
    expect(
      evaluateFixedGroup(
        Array.from({ length: 20 }, () => sample(limit + 0.1)),
        'cached-day-dialog',
        20,
        limit,
      ).passed,
    ).toBe(false);
  });
  const feedback = () => ({ ...sample(100), kind: 'compact-picker-feedback' });
  const rollback = {
    passed: true,
    draft: 'original',
    restored: 'original',
    posts: 1,
  };

  it('reports both collected groups even when the first threshold fails', () => {
    const rows = [
      ...Array.from({ length: 20 }, () => sample(151)),
      ...Array.from({ length: 20 }, feedback),
    ];
    const result = evaluateCalendarRun(rows, [rollback]);
    expect(result.passed).toBe(false);
    expect(result.summary['cached-day-dialog']).toMatchObject({
      passed: false,
      p95FirstRafMs: 151,
    });
    expect(result.summary['compact-picker-feedback']).toMatchObject({
      passed: true,
      p95FirstRafMs: 100,
    });
    expect(
      evaluateCalendarRun(
        rows.map((row) => ({ ...row, nativeToFirstRafMs: 101 })),
        [rollback],
      ).passed,
    ).toBe(false);
  });

  it('requires every rollback to restore the draft after exactly one post', () => {
    const rows = [
      ...Array.from({ length: 20 }, () => sample(150)),
      ...Array.from({ length: 20 }, feedback),
    ];
    expect(evaluateCalendarRun(rows, [rollback]).passed).toBe(true);
    expect(evaluateCalendarRun(rows, []).passed).toBe(false);
    for (const change of [
      { passed: false },
      { posts: 0 },
      { posts: 2 },
      { restored: 'stale' },
    ]) {
      expect(
        evaluateCalendarRun(rows, [rollback, { ...rollback, ...change }])
          .passed,
      ).toBe(false);
    }
  });

  it('distinguishes a passing percentile from a one second bound on every sample', () => {
    expect(
      evaluateSeries([...Array(19).fill(810), 1001], 20, 1000),
    ).toMatchObject({
      passed: true,
      p95: 810,
      max: 1001,
      everySamplePassed: false,
    });
    expect(
      evaluateSeries(Array(20).fill(1000), 20, 1000).everySamplePassed,
    ).toBe(true);
    expect(evaluateSeries([NaN], 1, 1000).everySamplePassed).toBe(false);
    expect(evaluateSeries([], 20, 1000).everySamplePassed).toBe(false);
  });
});
