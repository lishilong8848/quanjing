import { supersededAttendanceKeys } from '../../server/modules/duty-schedule/attendance-roster';
import { festivalDutyNames } from '../../client/src/pages/MonthlySchedule/festival-duty';
import type { FestivalSchedule } from '../../shared/api.interface';

it('matches archived missing punches by date, building and shift, including overnight checkout', async () => {
  const point = { building: 'B楼', shiftLabel: '长白班', expectedAt: '2026-12-30 09:00:00',
    name: '转班', key: 'old', direction: 'OnDuty' as const, reason: '未打卡' };
  const row = { recordId: 'row', building: 'building_b', scheduleDate: '2026-12-30', shift: 'long_white',
    dutyStaffActual: ['当班'], substituteStaff: ['代班'] };
  const service = { getDutySchedules: jest.fn().mockResolvedValue([
    row, { ...row, scheduleDate: '2026-12-29', shift: 'night', dutyStaffActual: ['转班'] },
  ]) };
  const removed = await supersededAttendanceKeys(service as never, [
    point, { ...point, key: 'night', direction: 'OffDuty', shiftLabel: '夜班' },
    { ...point, key: 'sub', name: '代班' }, { ...point, key: 'late', reason: '迟到' },
    { ...point, key: 'elsewhere', building: 'D楼' }, { ...point, key: 'overtime', shiftLabel: '夜班加班' },
    { ...point, key: 'other', expectedAt: '2026-12-31 09:00:00' },
  ], []);
  expect(removed).toEqual(new Set(['old']));
  expect(service.getDutySchedules).toHaveBeenCalledWith('2026-12-29','2026-12-31',{ verified: true, requests: [] });
});

it('reads one holiday at a time, prefers person fields and deduplicates text fallbacks', () => {
  const rows = [
    { appScheduleDate: '2027-01-01', appDutyStaff: ['甲', '乙'], appStaffText: '旧' },
    { appScheduleDate: '2027-01-01', appStaffText: '甲、乙' },
    { appScheduleDate: '2027-01-02', appStaffText: '丙 丁' },
  ] as FestivalSchedule[];
  expect(festivalDutyNames(rows, '2027-01-01')).toEqual(['甲','乙']);
  expect(festivalDutyNames(rows, '2027-01-02')).toEqual(['丙','丁']);
  expect(festivalDutyNames(rows, '2026-12-31')).toEqual([]);
});
