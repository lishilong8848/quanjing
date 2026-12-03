// The first status checks are measured from acceptance so slow replies don't add a full extra interval.
const INITIAL_CHECKS_MS = [350, 850, 1_520];

export function inventoryTaskPollDelay(startedAt: number | null, attempt: number, normalDelay: number, now: number) {
  const checkAt = INITIAL_CHECKS_MS[attempt];
  if (startedAt === null || checkAt === undefined || (typeof document !== 'undefined' && document.hidden)) return normalDelay;
  const elapsed = now - startedAt;
  if (!Number.isFinite(elapsed) || elapsed < 0 || elapsed >= 2_000) return normalDelay;
  // A reopened tab can resume halfway through the first checks. Skip elapsed slots.
  const next = INITIAL_CHECKS_MS.find((target, index) => index >= attempt && target > elapsed);
  return Math.max(200, (next ?? checkAt) - elapsed);
}
