import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AttendanceCorrectionStore } from '../../server/modules/attendance-correction/attendance-correction.store';
import { correctionFrame } from '../../server/modules/attendance-correction/attendance-correction.stream';
import {
  AttendanceAutomationCoordinatorService,
  deriveAttendanceResults,
} from '../../server/modules/duty-schedule/attendance-automation-coordinator.service';
import { AttendanceDailySummaryStore } from '../../server/modules/duty-schedule/attendance-daily-summary.store';
import { matchDingTalkResultsToExpectations } from '../../server/modules/duty-schedule/attendance-automation.expectations';
import {
  type AttendanceDelivery,
  type WatchPoint,
  verifyPoint,
  updateAnomalies,
  updatedSections,
  selectLiveSources,
  targetFor,
  time,
} from '../../server/modules/duty-schedule/attendance-live-evidence';
import {
  TodayOperationsAnomalyGateway,
  buildTodayOperationsFollowUpObjectiveFields,
} from '../../server/modules/bitable-sync/today-operations-anomaly.gateway';
import { buildAttendanceFollowUpEvents } from '../../server/modules/bitable-sync/today-operations-follow-up';
import { getNextAttendanceAutomationRun } from '../../server/modules/duty-schedule/attendance-automation.scheduler';

const date = '2027-01-01',
  task = 'morning-off-duty-check';
const point: WatchPoint = {
  item: {
    name: '隔离甲',
    key: date + ':building_a:night:OffDuty:隔离甲',
    expectedAt: date + ' 09:00:00',
    direction: 'OffDuty',
    shiftLabel: '夜班',
    building: 'A楼',
    status: 'on_duty',
    reason: '未打卡',
  },
  userId: 'fixture1',
};
const second = { ...point.item, key: 'another', name: '隔离乙' };
const users = [
  { name: point.item.name, userId: point.userId },
  { name: second.name, userId: 'fixture2' },
];
const sections = [
  {
    date: '2026-12-31',
    title: '昨日夜班' as const,
    normalCount: 11,
    anomalies: [point.item, second],
  },
];
const actual = time(date + ' 09:31:07'),
  base = time(point.item.expectedAt);
const detail: any = {
  userId: point.userId,
  baseCheckTime: base,
  checkType: 'OffDuty',
  userCheckTime: actual,
  sourceType: 'USER',
  timeResult: 'Normal',
  original: {},
};
const resolved = verifyPoint(point, [detail])!;
const org = 'ding_fixture';
let root: string, store: AttendanceCorrectionStore;
const saved = process.env.ATTENDANCE_CORRECTION_DB_PATH;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'synthetic-event-'));
  process.env.ATTENDANCE_CORRECTION_DB_PATH = join(root, 'isolated.sqlite');
  store = new AttendanceCorrectionStore();
});
afterEach(() => {
  store.onModuleDestroy();
  if (saved === undefined) delete process.env.ATTENDANCE_CORRECTION_DB_PATH;
  else process.env.ATTENDANCE_CORRECTION_DB_PATH = saved;
  rmSync(root, { recursive: true, force: true, maxRetries: 3 });
});
const admit = (at = actual, extra = {}) =>
  store.transaction(() =>
    store.journal.admit(
      org,
      [{ at, userId: point.userId, ...extra }],
      actual + 200,
    ),
  );
it('delays both final checks and keeps the normal cross-year checkout', () => {
  expect(
    getNextAttendanceAutomationRun(
      new Date(base + 30 * 60000),
    ).scheduledAt.toISOString(),
  ).toBe('2027-01-01T01:35:00.000Z');
  expect(
    getNextAttendanceAutomationRun(
      new Date(time(date + ' 18:35:00')),
    ).scheduledAt.toISOString(),
  ).toBe('2027-01-01T10:40:00.000Z');
  expect(resolved.result).toBe('Normal');
  expect(updateAnomalies(sections[0].anomalies, [resolved])).toEqual([second]);
  expect(updatedSections(sections, [resolved])[0]).toMatchObject({
    normalCount: 12,
    anomalies: [second],
  });
});
it('ACKs only after local commit; filters foreign data, isolates replay, persists and deduplicates without a correction account', () => {
  const frame = JSON.stringify({
    type: 'EVENT',
    headers: {
      eventType: 'attendance_check_record',
      messageId: 'x',
      eventId: 'y',
      eventBornTime: actual + 5,
      eventCorpId: org,
    },
    data: {
      dataList: [true, false]
        .map((checkByUser) => ({
          userId: point.userId,
          checkTime: actual,
          checkByUser,
        }))
        .concat([
          {
            userId: 'foreign',
            checkByUser: true,
            checkTime: actual,
            corpId: 'bad',
          } as any,
        ]),
    },
  });
  const sink = jest.fn((o: string, fp: string, rows: any[]) =>
    store.transaction(() => store.journal.admit(o, rows, actual + 100)),
  );
  for (let i = 0; i < 2; i++)
    expect(correctionFrame(frame, 'fp', jest.fn(), sink)?.reply.data).toContain(
      'SUCCESS',
    );
  expect(sink.mock.calls[0][2]).toHaveLength(2);
  expect(
    correctionFrame(frame, 'fp', jest.fn(), () => {
      throw Error('IO');
    })?.reply.data,
  ).toContain('LATER');
  store.onModuleDestroy();
  store = new AttendanceCorrectionStore();
  expect(store.journal.punches(targetFor(org, point))).toHaveLength(2);
  expect(
    selectLiveSources([point.item], users, { org, journal: store.journal })
      .userIds,
  ).toEqual([point.userId]);
  expect(store.journal.diagnostics()).toMatchObject({
    events: 1,
    maxDelayMs: 95,
  });
  store.journal.connected(true, actual + 8 * 86400000);
  expect(store.journal.punches(targetFor(org, point))).toHaveLength(0);
});
it('avoids a request only on confirmed typed evidence and uses latest checkout', () => {
  admit(actual, { direction: 'OffDuty', base });
  admit(base - 5000, { direction: 'OffDuty', base });
  const picked = selectLiveSources([point.item, second], users, {
    journal: store.journal,
    org,
  });
  expect(picked.userIds).toEqual(['fixture2']);
  expect(picked.confirmed[0].userCheckTime).toBe(actual);
  expect(
    deriveAttendanceResults([point.item], users, picked.confirmed)[0]
      .timeResult,
  ).toBe('Normal');
});
it('handles an event during delivery, an in-flight second event, reconnect and process restart without repeating the business write', () => {
  const target = targetFor(org, point);
  admit();
  store.journal.watch(
    'x',
    { date, task, from: actual, points: [point], personal: [] },
    [target],
    actual,
    actual + 86400000,
  );
  const first = store.journal.due(actual)[0];
  expect(first).toBeDefined();
  admit(actual + 50);
  store.journal.finish(first, false, actual);
  store.onModuleDestroy();
  store = new AttendanceCorrectionStore();
  const secondJob = store.journal.due(actual)[0];
  expect(secondJob.revision).toBeGreaterThan(first.revision);
  store.journal.finish(secondJob, false, actual);
  expect(store.journal.due(actual)).toEqual([]);
  store.journal.connected(false, actual + 120);
  store.journal.connected(true, actual + 780);
  expect(store.journal.due(actual)).toHaveLength(1);
});
it('handles burst, expiry and duplicate delivery', () => {
  const entries = Array.from({ length: 500 }, (_, i) => ({
    userId: 'fixture' + i,
    at: actual,
  }));
  const start = performance.now();
  for (let i = 0; i < 2; i++)
    expect(
      store.transaction(() => store.journal.admit(org, entries, actual)),
    ).toBe(i === 0 ? 500 : 0);
  expect(performance.now() - start).toBeLessThan(1000);
});
it('ignores unrelated, invalid, ambiguous and approval-only punches', () => {
  for (const bad of [
    { invalidRecordMsg: 'invalid' },
    { sourceType: 'SYSTEM' },
    { sourceType: 'APPROVE' },
    { checkType: 'OnDuty' },
    { baseCheckTime: base + 86400000 },
    { userId: 'other' },
    { userCheckTime: null },
  ]) {
    expect(verifyPoint(point, [{ ...detail, ...bad }])).toBeUndefined();
  }
  expect(
    matchDingTalkResultsToExpectations(
      [point.item],
      users.concat([{ name: point.item.name, userId: 'alias' }]),
      [],
      [detail],
    ),
  ).toEqual([]);
  expect(
    matchDingTalkResultsToExpectations(
      [point.item, { ...point.item, key: 'other' }],
      users,
      [],
      [detail],
    ),
  ).toEqual([]);
});
it.each([
  ['OnDuty', 0, 'Normal'],
  ['OffDuty', 0, 'Normal'],
  ['OnDuty', 59000, 'Normal'],
  ['OnDuty', 60000, 'Late'],
  ['OffDuty', -1000, 'EarlyLeave'],
])('applies %s at %i ms', (direction, delay, status) => {
  const item = { ...point.item, direction } as typeof point.item;
  const record = {
    ...detail,
    checkType: direction,
    userCheckTime: base + Number(delay),
  };
  expect(verifyPoint({ ...point, item }, [record])?.result).toBe(status);
  expect(deriveAttendanceResults([item], users, [record])[0].timeResult).toBe(
    status,
  );
});
it('corrects only one slot and retries only the missing receipt after a transient PATCH error', async () => {
  const daily = new AttendanceDailySummaryStore();
  jest
    .spyOn(daily as any, 'filePath')
    .mockReturnValue(join(root, 'summary.json'));
  await daily.mergeLiveCheck({
    businessDate: date,
    generatedAt: new Date(actual).toISOString(),
    task,
    normal: [],
    excluded: [],
    anomalies: [point.item, second],
    executionId: 'v',
  });
  const gateway = {
    archiveAttendance: jest.fn().mockResolvedValue({ updated: 1 }),
    updatePersonalCard: jest
      .fn()
      .mockRejectedValueOnce(Error('offline'))
      .mockResolvedValue(undefined),
    sendCard: jest.fn(),
  };
  const patrol = {
    correctAttendanceBrief: jest.fn().mockResolvedValue(undefined),
  };
  const svc = new AttendanceAutomationCoordinatorService(
    {} as any,
    {} as any,
    gateway as any,
    daily,
    patrol as any,
  );
  const data: AttendanceDelivery = {
    date,
    task,
    executionId: 'v',
    from: actual,
    points: [point],
    pending: { changes: [resolved] },
    brief: {
      messageId: 'om_group',
      input: {
        reportDate: date,
        sections,
        patrol: null,
        scheduleUrl: 'https://example.invalid',
        dashboardUrl: 'https://example.invalid',
        fetchedAt: date,
      },
    },
    personal: [
      {
        messageId: 'om_me',
        input: {
          date,
          recipientName: point.item.name,
          label: '早班',
          fetchedAt: date,
          anomalies: [point.item],
          dingTalkCorrectionUrl: '',
          leaveRequestUrl: '',
          scheduleUrl: '',
        },
        actionKeys: [],
      },
    ],
  };
  await expect(svc.applyVerifiedAttendance(data, () => {})).rejects.toThrow(
    'offline',
  );
  expect(await daily.read(date)).toMatchObject({
    normal: 1,
    anomalies: [second],
  });
  await svc.applyVerifiedAttendance(data, () => {});
  expect(gateway.archiveAttendance).toHaveBeenCalledTimes(1);
  expect(gateway.updatePersonalCard).toHaveBeenCalledTimes(2);
  expect(JSON.stringify(gateway.updatePersonalCard.mock.calls[1][1])).toContain(
    '无需补卡',
  );
  expect(patrol.correctAttendanceBrief).toHaveBeenCalledTimes(1);
  expect(gateway.sendCard).not.toHaveBeenCalled();
  expect(data.pending).toBeUndefined();
  await expect(
    daily.correctCheck(date, task, [resolved], 'old'),
  ).rejects.toThrow();
});
it('preserves manual updates and never closes another person’s issue', async () => {
  const gateway = new TodayOperationsAnomalyGateway({} as any);
  const [prev] = buildAttendanceFollowUpEvents(
    sections,
    new Date().toISOString(),
  );
  const [after] = buildAttendanceFollowUpEvents(
    updatedSections(sections, [resolved]),
    new Date().toISOString(),
  );
  const fields = buildTodayOperationsFollowUpObjectiveFields(prev);
  const row: any = {
    source: '考勤通晒',
    recordId: 'recFirst',
    date: prev.businessDate,
    issueKey: prev.anomalyEventId,
    item: fields.异常项,
    description: fields.异常说明,
  };
  const close = jest.spyOn(gateway, 'updateFollowUp').mockResolvedValue(row);
  const write = jest.spyOn(gateway, 'writeEvent').mockResolvedValue();
  jest.spyOn(gateway, 'getFollowUp').mockResolvedValue(row);
  for (const protect of [
    { acknowledged: true },
    { handlerName: 'fixture' },
    { completed: true },
    { treatmentMeasure: 'manual' },
  ]) {
    await gateway.reconcileAttendanceIssue(
      { ...row, ...protect },
      prev,
      undefined,
      'fixture',
    );
  }
  await gateway.reconcileAttendanceIssue(row, prev, after, 'fixture');
  expect(write).toHaveBeenCalledWith('recFirst', after);
  expect(close).not.toHaveBeenCalled();
  await gateway.reconcileAttendanceIssue(row, prev, undefined, 'fixture');
  expect(close).toHaveBeenCalledWith(
    expect.objectContaining({ handlerName: '全景系统', completed: true }),
    row,
  );
});
