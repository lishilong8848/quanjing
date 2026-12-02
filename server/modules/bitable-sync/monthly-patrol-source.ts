import {
  unavailableMonthlyPatrolProgress,
  type MonthlyPatrolProgressSection,
} from '../../../shared/monthly-patrol-progress';

export async function readMonthlyPatrolSource(
  read: () => Promise<MonthlyPatrolProgressSection> | undefined,
  onFailure?: () => void,
): Promise<MonthlyPatrolProgressSection> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const request = read();
    if (!request) return unavailableMonthlyPatrolProgress();
    return await Promise.race([
      request,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('月度进度读取超时')), 35_000);
      }),
    ]);
  } catch {
    onFailure?.();
    return unavailableMonthlyPatrolProgress();
  } finally {
    if (timer) clearTimeout(timer);
  }
}
