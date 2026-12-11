import { summarizeCrossClosure } from '../../shared/cross-inspection-closure';
import type { CrossRectificationStatus } from '../../shared/risk-inspection.interface';

const rows = (status: CrossRectificationStatus, count: number) =>
  Array.from({ length: count }, () => ({ status }));

it('reports only confirmed closures and retains unverified issues in the total', () => {
  expect(summarizeCrossClosure([
    ...rows('closed', 30), ...rows('verification', 114), ...rows('unknown', 4), ...rows('unresolved', 16),
  ])).toEqual({ issueCount: 164, completedCount: 30, unknownCount: 4, rate: 18.3 });
});

it('distinguishes a measured zero from an empty or entirely unverified population', () => {
  expect(summarizeCrossClosure(rows('pending', 2)).rate).toBe(0);
  expect(summarizeCrossClosure(rows('unknown', 2)).rate).toBeNull();
  expect(summarizeCrossClosure([]).rate).toBeNull();
});

it('rounds half up to a tenth and never counts pending review as closed', () => {
  expect(summarizeCrossClosure([...rows('closed', 1), ...rows('verification', 15)]).rate).toBe(6.3);
  expect(summarizeCrossClosure(rows('closed', 2)).rate).toBe(100);
  expect(summarizeCrossClosure([...rows('closed', 1), ...rows('unknown', 1)]).rate).toBe(50);
});
