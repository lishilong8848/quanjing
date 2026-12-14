/**
 * Poll an already accepted local job, never resubmit it. Move the first
 * reads forward while keeping the original read count and timeout window.
 * Errors and hidden tabs keep their normal backoff.
 */
export function confirmationDelay(
  attempt: number,
  interval: number,
  waits: number,
  firstWait = interval,
): number {
  return frontLoadedDelay(attempt, interval, waits, firstWait, normalChecks);
}

const normalChecks = [180, 350];
// /api/sync-task/:id only reads a process-local Map. Ease into the normal
// backoff so a task finishing just after 1s needn't wait a full extra interval.
const localChecks = [175, 250, 250, 450];

export function syncTaskDelay(
  attempt: number,
  interval: number,
  waits: number,
): number {
  return frontLoadedDelay(attempt, interval, waits, interval, localChecks);
}

function frontLoadedDelay(
  attempt: number,
  interval: number,
  waits: number,
  firstWait: number,
  early: readonly number[],
): number {
  if (
    waits <= early.length ||
    attempt < 0 ||
    attempt >= waits ||
    interval < 500 ||
    (typeof document !== 'undefined' && document.hidden)
  )
    return attempt === 0 ? firstWait : interval;
  if (attempt < early.length) return early[attempt];
  const saved =
    firstWait +
    (early.length - 1) * interval -
    early.reduce((sum, delay) => sum + delay, 0);
  const later = waits - early.length;
  return (
    interval +
    Math.floor(saved / later) +
    Number(attempt - early.length < saved % later)
  );
}
