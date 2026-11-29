import type { TrainingParticipantDetail } from './campus-training-dashboard.interface';

interface TrainingParticipationCounts {
  signedIn: number;
  passed: number;
  failed: number;
  pending: number;
  absent: number;
  total: number;
}

export function summarizeTrainingParticipation(
  participants: readonly TrainingParticipantDetail[],
): Map<string, TrainingParticipationCounts> {
  const byBuilding = new Map<string, TrainingParticipationCounts>();
  for (const participant of participants) {
    const counts = byBuilding.get(participant.building) ?? {
      signedIn: 0,
      passed: 0,
      failed: 0,
      pending: 0,
      absent: 0,
      total: 0,
    };
    byBuilding.set(participant.building, counts);
    if (participant.trainingExempt) continue;
    for (const assessment of participant.assessments) {
      if (assessment.plannedOnly) continue;
      counts.total++;
      if (assessment.signedIn === true) counts.signedIn++;
      counts[assessment.status]++;
    }
  }
  return byBuilding;
}

export function trainingParticipationRate(completed: number, total: number): number | null {
  return total > 0 ? (completed / total) * 100 : null;
}

export function formatTrainingParticipationPercent(completed: number, total: number): string {
  return formatTrainingPercent(trainingParticipationRate(completed, total));
}

export function formatTrainingPercent(rate: number | null): string {
  if (rate === null) return '—';
  const rounded = Math.round(rate * 10) / 10;
  if (rounded === 0 && rate > 0) return '<0.1%';
  if (rounded === 100 && rate < 100) return '>99.9%';
  return `${rounded}%`;
}
