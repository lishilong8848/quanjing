import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const source = readFileSync(
  join(
    process.cwd(),
    'server/modules/bitable-sync/bitable-sync.service.ts',
  ),
  'utf8',
);

function methodSource(start: string, end: string): string {
  const startIndex = source.indexOf(start);
  const endIndex = source.indexOf(end, startIndex + start.length);
  expect(startIndex).toBeGreaterThanOrEqual(0);
  expect(endIndex).toBeGreaterThan(startIndex);
  return source.slice(startIndex, endIndex);
}

describe('BitableSyncService leave approval integration', () => {
  it('joins explicitly refreshed non-duty records with the approval snapshot', () => {
    const block = methodSource('private async fetchFeishuNonDutyRecords', 'private async fetchFeishuFestivalImportantRecords');
    expect(block).toContain('strict = false');
    expect(block).toContain('Promise.all([');
    expect(block).toContain('fetchBitableRecords(this.httpService');
    expect(block).toContain('fetchLeaveApprovalSnapshot(this.httpService');
    expect(block).toContain('forceRefresh,');
    expect(block).toContain('strict,');
    expect(block).toContain('enrichScheduleRecordsWithLeaveApproval(records, approvalSnapshot)');
  });

  it('reads both rosters and the cached approval snapshot concurrently for the daily view', () => {
    const block = methodSource('private async getTodayLeaveStaffFromFeishu', 'const buildingData =');
    expect(block).toContain('Promise.all([');
    expect(block).toContain("this.readRollingScheduleRecords('non-duty', date, date");
    expect(block).toContain("this.readRollingScheduleRecords('schedule', date, date");
    expect(block).toContain('readCachedLeaveApprovalSnapshot()');
    expect(block).toContain('enrichScheduleRecordsWithLeaveApproval(nonDutyRows, approval)');
    expect(block).toContain('enrichScheduleRecordsWithLeaveApproval(scheduleRows, approval)');
  });

  it('always serves non-duty schedules from the approval-aware Feishu source', () => {
    const block = methodSource(
      'async getNonDutySchedules(',
      'async getDutyStaff()',
    );

    expect(block).toContain('return this.getNonDutySchedulesFromFeishu(params)');
    expect(block).not.toContain('this.db.select()');
    expect(block).not.toContain('nonDutySchedule.leaveStaff');
  });

  it('does not log raw leave staff or hard-coded record diagnostics', () => {
    expect(source).not.toContain('请假人员（请假表）原始值');
    expect(source).not.toContain('[特别关注]');
    expect(source).not.toContain("recordId === 'recvajwp9W91C0'");
  });
});
