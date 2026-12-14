import type { HttpService } from '@nestjs/axios';
import { mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DingTalkAttendanceClient } from './dingtalk-attendance.client';
import { DingTalkApiBudgetError, reserveDingTalkApiCalls as reserve } from './dingtalk-api-budget';

describe('shared DingTalk API budget (isolated legacy-path JSON)', () => {
  let directory: string;
  let file: string;
  let originalEnv: NodeJS.ProcessEnv;
  const date = '2026-12-08';
  const initialTime = `${date}T09:00:00Z`;

  beforeEach(() => {
    originalEnv = process.env;
    directory = mkdtempSync(join(tmpdir(), 'nantong-ding-budget-test-'));
    file = join(directory, 'existing-attendance-budget.json');
    process.env = { ...originalEnv, DINGTALK_ATTENDANCE_API_BUDGET_PATH: file,
      DINGTALK_ATTENDANCE_API_DAILY_LIMIT: '', DINGTALK_CORRECTION_API_DAILY_LIMIT: '',
      DINGTALK_API_MONTHLY_OTHER_USAGE: '', DINGTALK_API_MONTHLY_LIMIT: '',
      DINGTALK_API_SUPPLEMENT_MONTHLY_LIMIT: '', DINGTALK_API_SUPPLEMENT_BACKGROUND_MONTHLY_LIMIT: '',
      DINGTALK_API_SUPPLEMENT_DISCOVERY_MONTHLY_LIMIT: '',
      DINGTALK_ATTENDANCE_CLIENT_ID: 'fake-client-id', DINGTALK_ATTENDANCE_CLIENT_SECRET: 'fake-client-secret',
      DINGTALK_ATTENDANCE_API_BUDGET_DIR: directory, ATTENDANCE_AUTOMATION_STATE_DIR: directory,
    };
    jest.useFakeTimers().setSystemTime(new Date(initialTime));
  });

  afterEach(() => {
    jest.useRealTimers();
    process.env = originalEnv;
    rmSync(directory, { recursive: true, force: true });
  });

  const legacy = (day = date, attendanceCalls = 10, correctionCalls = 2) =>
    ({ version: 1, date: day, attendanceCalls, correctionCalls, updatedAt: initialTime });
  const budget = () => JSON.parse(readFileSync(file, 'utf8'));

  it('migrates V1 and carries same-month use across Shanghai days without polluting the daily category counters', async () => {
    writeFileSync(file, JSON.stringify(legacy()));
    await reserve('legacyOther');
    await reserve('supplementBackground', 3);
    expect(budget()).toMatchObject({ version: 1, date, attendanceCalls: 10, correctionCalls: 2,
      monthly: { month: '2026-12', totalCalls: 16, supplementCalls: 3, supplementBackgroundCalls: 3, dayMeteredCalls: 12 } });

    // Older code spreading V1 fields on the same day must not silently lose usage.
    writeFileSync(file, JSON.stringify({ ...budget(), attendanceCalls: 11 }));
    await reserve('correction', 2);
    expect(budget()).toMatchObject({ attendanceCalls: 11, correctionCalls: 4, monthly: { totalCalls: 19, dayMeteredCalls: 15 } });
    jest.setSystemTime(new Date(`${date}T16:00:00Z`));
    await reserve('attendance');
    expect(budget()).toMatchObject({ date: '2026-12-09', attendanceCalls: 1, correctionCalls: 0,
      monthly: { totalCalls: 20, supplementCalls: 3, supplementBackgroundCalls: 3, dayMeteredCalls: 1 } });
  });

  it('preserves the 18:40 reserve, historical daily policies, and legacy category cap messages', async () => {
    jest.setSystemTime(new Date('2026-09-08T09:00:00Z'));
    await reserve('attendance', 62);
    const beforeReserve = budget();
    await expect(reserve('correction')).rejects.toMatchObject({ code: 'daily', retryAfterMs: 100 * 60_000,
      message: expect.stringContaining('已为18:40核验预留 8 次调用') });
    expect(budget()).toEqual(beforeReserve);
    await reserve('supplementInteractive');
    await reserve('legacyOther');
    await reserve('attendance', 8, 'evening-final');
    await expect(reserve('attendance')).rejects.toMatchObject({ code: 'daily', retryAfterMs: 7 * 3_600_000,
      message: expect.stringContaining('合计已达到当日调用上限 70') });
    expect(budget()).toMatchObject({ attendanceCalls: 70, correctionCalls: 0, monthly: { totalCalls: 72, supplementCalls: 1 } });

    jest.setSystemTime(new Date('2026-10-02T10:40:00Z'));
    process.env.DINGTALK_CORRECTION_API_DAILY_LIMIT = '2';
    await reserve('correction', 2);
    await expect(reserve('correction')).rejects.toThrow('钉钉补卡审批接口已达到当日调用上限 2');
    await reserve('attendance', 148);
    await expect(reserve('attendance')).rejects.toThrow('合计已达到当日调用上限 150');
  });

  it('reserves 700 calls for new human activity after background jobs reach 900, independently of legacy limits', async () => {
    await reserve('supplementBackground', 900);
    await expect(reserve('supplementBackground')).rejects.toMatchObject({ code: 'monthly', message: expect.stringContaining('已为人工操作保留额度') });
    await reserve('supplementInteractive', 700);
    await expect(reserve('supplementInteractive')).rejects.toMatchObject({ code: 'monthly', message: expect.stringContaining('补卡业务已达到本月调用上限 1600') });
    await reserve('attendance');
    expect(budget()).toMatchObject({ attendanceCalls: 1, correctionCalls: 0,
      monthly: { totalCalls: 1601, supplementCalls: 1600, supplementBackgroundCalls: 900 } });
  });

  it('caps fallback scans at 360 without blocking event delivery, approvals or token requests', async () => {
    process.env.DINGTALK_API_SUPPLEMENT_DISCOVERY_MONTHLY_LIMIT = '5000';
    await reserve('supplementDiscovery', 360);
    const before = budget();
    await expect(reserve('supplementDiscovery')).rejects.toMatchObject({ code:'monthly',
      message: expect.stringContaining('已为实时事件保留额度') });
    expect(budget()).toEqual(before);
    await reserve('supplementBackground', 540);
    await expect(reserve('supplementBackground')).rejects.toMatchObject({ code:'monthly' });
    await reserve('supplementInteractive', 700);
    await reserve('legacyOther');
    expect(budget().monthly).toMatchObject({ supplementDiscoveryCalls:360, supplementBackgroundCalls:900,
      supplementCalls:1600, totalCalls:1601 });
    jest.setSystemTime(new Date('2026-12-31T16:00:00Z'));
    await reserve('supplementDiscovery');
    expect(budget().monthly).toMatchObject({ month:'2027-01', supplementDiscoveryCalls:1,
      supplementBackgroundCalls:1, supplementCalls:1, totalCalls:1 });
  });

  it('preserves existing monthly counts on upgrade, supports a reduced cap and rejects corrupt subcounts', async () => {
    const old = { ...legacy(), monthly: { month:'2026-12', totalCalls:100, dayMeteredCalls:12,
      supplementCalls:70, supplementBackgroundCalls:40 } };
    writeFileSync(file, JSON.stringify(old));
    process.env.DINGTALK_API_SUPPLEMENT_DISCOVERY_MONTHLY_LIMIT = '2';
    await reserve('supplementDiscovery', 2);
    expect(budget().monthly).toMatchObject({ totalCalls:102, supplementCalls:72,
      supplementBackgroundCalls:42, supplementDiscoveryCalls:2 });
    await expect(reserve('supplementDiscovery')).rejects.toMatchObject({ code:'monthly' });
    for (const invalid of [-1, 43, null, '0']) {
      const before = JSON.stringify({ ...old, monthly:{ ...old.monthly, supplementDiscoveryCalls:invalid } });
      writeFileSync(file, before);
      await expect(reserve('legacyOther')).rejects.toMatchObject({ code:'invalid' });
      expect(readFileSync(file,'utf8')).toBe(before);
    }
  });

  it('enforces the default 9,000, clamps to 10,000, and switches buckets at Shanghai midnight', async () => {
    jest.setSystemTime(new Date('2026-12-31T15:59:57Z'));
    await reserve('legacyOther', 9_000);
    await expect(reserve('legacyOther')).rejects.toMatchObject({ name: DingTalkApiBudgetError.name, code: 'monthly', retryAfterMs: 3000,
      message: expect.stringContaining('本月调用上限 9000') });
    process.env.DINGTALK_API_MONTHLY_LIMIT = '20000';
    await reserve('legacyOther', 1_000);
    await expect(reserve('supplementInteractive')).rejects.toThrow('本月调用上限 10000');
    jest.setSystemTime(new Date('2026-12-31T16:00:00Z'));
    await reserve('supplementInteractive');
    expect(budget()).toMatchObject({ date: '2027-01-01', monthly: { month: '2027-01', totalCalls: 1, supplementCalls: 1 } });
  });

  it('counts optional already-used external traffic conservatively, and fails closed without changing a malformed ledger', async () => {
    process.env.DINGTALK_API_MONTHLY_OTHER_USAGE = '8999';
    await reserve('legacyOther');
    await expect(reserve('legacyOther')).rejects.toMatchObject({ code: 'monthly' });
    expect(budget().monthly.totalCalls).toBe(1);
    const malformed = JSON.stringify({ ...legacy(), monthly: { month: '2026-12', totalCalls: -1 } });
    writeFileSync(file, malformed);
    await expect(reserve('attendance')).rejects.toMatchObject({ code: 'invalid', message: expect.stringContaining('预算台账损坏') });
    expect(readFileSync(file, 'utf8')).toBe(malformed);
  });

  it('does not take a live budget lock and recovers a stale one without double reservation', async () => {
    const lock = `${file}.lock`;
    writeFileSync(lock, 'fixture-owner');
    const now = new Date(Date.now());
    utimesSync(lock, now, now);
    await expect(reserve('legacyOther')).rejects.toMatchObject({ code: 'busy', message: expect.stringContaining('预算台账正在更新') });
    expect(readFileSync(lock, 'utf8')).toBe('fixture-owner');
    const then = new Date(Date.now() - 61_000);
    utimesSync(lock, then, then);
    await reserve('legacyOther');
    expect(budget().monthly.totalCalls).toBe(1);
  });

  it('bills directory/attendance requests and one OAuth refresh, then stops even on a cold token cache', async () => {
    const post = jest.fn(async (url: string) => {
      if (url.endsWith('oauth2/accessToken')) return { data: { accessToken: 'fixture-token', expireIn: 7200 } };
      if (url.endsWith('department/listsub')) return { data: { result: [] } };
      if (url.endsWith('user/list')) return { data: { result: { list: [{ userid: 'test-user', name: '测试' }], has_more: false } } };
      if (url.endsWith('attendance/listRecord')) throw new Error('fixture request disconnected');
      throw new Error('unexpected fake request URL');
    });
    const http = { axiosRef: { post } } as unknown as HttpService;
    const client = new DingTalkAttendanceClient(http);
    await client.listAllUsers();
    await client.listAllUsers();
    const query = { start: `${date} 09:00:00`, end: `${date} 10:00:00`, userIds: ['test-user'] };
    await expect(client.listAttendanceDetails(query)).rejects.toThrow('fixture request disconnected');
    expect(post).toHaveBeenCalledTimes(4);
    expect(post).toHaveBeenNthCalledWith(1, expect.stringContaining('/oauth2/accessToken'), expect.anything(),
      expect.objectContaining({ maxRedirects:0 }));
    expect(post).toHaveBeenNthCalledWith(4, expect.stringContaining('/attendance/listRecord'), expect.anything(),
      expect.objectContaining({ maxRedirects:0 }));
    expect(budget()).toMatchObject({ attendanceCalls: 1, correctionCalls: 0, monthly: { totalCalls: 4 } });
    process.env.DINGTALK_API_MONTHLY_LIMIT = '4';
    await expect(client.listAttendanceDetails(query)).rejects.toMatchObject({ code: 'monthly' });
    await expect(new DingTalkAttendanceClient(http).listAttendanceDetails(query)).rejects.toMatchObject({ code:'monthly' });
    expect(post).toHaveBeenCalledTimes(4);
  });
});
