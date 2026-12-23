import { summarizeCrossClosure } from '../../shared/cross-inspection-closure';
import type { CrossRectificationStatus } from '../../shared/risk-inspection.interface';

const rows = (status: CrossRectificationStatus, count: number) =>
  Array.from({ length: count }, () => ({ status }));

it('counts completed rectifications and includes empty results in the total', () => {
  expect(summarizeCrossClosure([
    ...rows('closed', 158), ...rows('unresolved', 10),
  ])).toEqual({ issueCount: 168, completedCount: 158, unknownCount: 0, rate: 94 });
});

it('distinguishes a measured zero from an empty or entirely unverified population', () => {
  expect(summarizeCrossClosure(rows('pending', 2)).rate).toBe(0);
  expect(summarizeCrossClosure(rows('unknown', 2)).rate).toBeNull();
  expect(summarizeCrossClosure([]).rate).toBeNull();
});

it('rounds half up to a tenth and excludes legacy verification labels without confirmed completion', () => {
  expect(summarizeCrossClosure([...rows('closed', 1), ...rows('verification', 15)]).rate).toBe(6.3);
  expect(summarizeCrossClosure(rows('closed', 2)).rate).toBe(100);
  expect(summarizeCrossClosure([...rows('closed', 1), ...rows('unknown', 1)]).rate).toBe(50);
});
