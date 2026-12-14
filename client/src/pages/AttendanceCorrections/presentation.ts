import type { CorrectionPoint, CorrectionRecord, CorrectionStatus } from '@/api/attendance-corrections';

const beijingTime = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Asia/Shanghai',
  dateStyle: 'short',
  timeStyle: 'short',
});

export function formatCorrectionTime(input: string): string {
  if (!input) return '—';
  if (/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2})?$/.test(input)) {
    return input.slice(0, 16).replace('T', ' ');
  }
  const date = new Date(input);
  return Number.isNaN(date.getTime()) ? '—' : beijingTime.format(date);
}

export function safeDingTalkUrl(value: string | undefined): string | undefined {
  if (!value) return undefined;
  try {
    const url = new URL(value);
    if (url.protocol === 'https:' && !url.username && !url.password && !url.port &&
        (url.hostname === 'dingtalk.com' || url.hostname.endsWith('.dingtalk.com'))) {
      return url.href;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

const correctionStatuses: Record<CorrectionStatus, { label: string; tone: string }> = {
  validating: { label: '核对卡点中', tone: 'bg-blue-50 text-blue-700' },
  pending: { label: '待审批', tone: 'bg-amber-50 text-amber-800' },
  processing: { label: '已受理 · 处理中', tone: 'bg-blue-50 text-blue-700' },
  approved_sync: { label: '已同意 · 同步考勤中', tone: 'bg-blue-50 text-blue-700' },
  completed: { label: '补卡已生效', tone: 'bg-emerald-50 text-emerald-700' },
  rejected: { label: '已驳回', tone: 'bg-rose-50 text-rose-700' },
  cancelled: { label: '已撤销', tone: 'bg-slate-100 text-slate-700' },
  review: { label: '待人工核验', tone: 'bg-amber-50 text-amber-800' },
  invalid: { label: '申请未通过核验', tone: 'bg-rose-50 text-rose-700' },
};

export function correctionStatus(record: Pick<CorrectionRecord, 'status' | 'source' | 'dingTalkNative'>) {
  // A native approval can be final while DingTalk is still applying the attendance change.
  if (record.status === 'completed' && record.source === 'dingtalk') {
    return { label: '钉钉原单已同意', tone: correctionStatuses.completed.tone };
  }
  return correctionStatuses[record.status] ?? { label: '状态待核对', tone: 'bg-slate-100 text-slate-700' };
}

export function isCorrectionProcessing(status: CorrectionStatus): boolean {
  return status === 'validating' || status === 'processing' || status === 'approved_sync';
}

export function hasCurrentCorrection(records: readonly CorrectionRecord[], point: CorrectionPoint, savedId?: string): boolean {
  const expected = formatCorrectionTime(point.expectedAt);
  return records.some(record => record.isMine && record.workDate === point.workDate &&
    !['invalid', 'rejected', 'cancelled'].includes(record.status) &&
    (record.id === savedId || (record.pointLabel === point.label && expected !== '—' && expected === formatCorrectionTime(record.expectedAt))));
}

export function correctionReviewRecords<T extends Pick<CorrectionRecord, 'isMine' | 'canApprove'>>(records: readonly T[]): T[] {
  // The list endpoint returns only records visible to the signed-in applicant or reviewer.
  return [...records.filter(record => record.canApprove), ...records.filter(record => !record.isMine && !record.canApprove)];
}
