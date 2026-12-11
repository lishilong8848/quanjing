import { axiosForBackend } from '@lark-apaas/client-toolkit/utils/getAxiosForBackend';
import type { MonthlyScheduleResponse } from '@shared/api.interface';
import { ALI_DRILL_REVIEW_API, type AliDrillReviewResponse } from '@shared/ali-drill-review.interface';

export async function readAliDrillReview(signal: AbortSignal, refresh: boolean) {
  const { data } = await axiosForBackend<AliDrillReviewResponse>({
    url: ALI_DRILL_REVIEW_API, method: 'GET', signal, timeout: 30_000,
    ...(refresh && { params: { refresh: '1' } }),
  });
  if (!data || !Array.isArray(data.issues) || typeof data.stale !== 'boolean' || !Number.isFinite(Date.parse(data.syncedAt))) {
    throw new Error('无效的演练复盘数据');
  }
  return data;
}

export async function readAuthorizedDrillRosterMonth(month: string, signal: AbortSignal) {
  const [year, calendarMonth] = month.split('-');
  const { data } = await axiosForBackend<MonthlyScheduleResponse>({
    url: `/api/monthly-schedules/${year}/${Number(calendarMonth)}`, method: 'GET', signal, timeout: 8_000,
  });
  if (!Array.isArray(data?.schedules)) throw new Error('无效的排班数据');
  return data.schedules;
}
