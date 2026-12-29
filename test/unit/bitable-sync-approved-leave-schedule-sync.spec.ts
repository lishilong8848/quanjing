import {
  SYSTEM_APPROVED_LEAVE_STAFF_FIELD,
  SYSTEM_APPROVED_SUBSTITUTE_STAFF_FIELD,
} from '../../server/common/feishu/leave-approval-source';
import * as approvalSource from '../../server/common/feishu/leave-approval-source';
import * as bitableRead from '../../server/common/feishu/bitable-direct-read';
import { BitableSyncService } from '../../server/modules/bitable-sync/bitable-sync.service';
import * as manualLedger from '../../server/modules/bitable-sync/manual-leave-assignment-ledger';

const createService = () => Object.assign(Object.create(BitableSyncService.prototype), {
  readLeaveRosterRevision: jest.fn().mockResolvedValue({ generation: 0, token: null }),
  patchVerifiedLeaveRoster: jest.fn().mockResolvedValue(undefined),
  recoverLeaveRoster: jest.fn().mockResolvedValue(undefined),
});

describe('BitableSyncService approved leave schedule sync', () => {
  let manualAssignments: manualLedger.ManualLeaveAssignmentLedger;

  beforeEach(() => {
    manualAssignments = {};
    jest.spyOn(manualLedger, 'readManualLeaveAssignmentLedger').mockImplementation(async () => structuredClone(manualAssignments));
    jest.spyOn(manualLedger, 'saveManualLeaveAssignmentLedger').mockImplementation(async (_path, rows) => {
      manualAssignments = structuredClone(rows);
    });
  });

  afterEach(() => jest.restoreAllMocks());

  it('uses the returned roster dates, including leave after midnight on the last night shift', () => {
    const request: approvalSource.ApprovedLeaveRequest = {
      recordId: 'recAfterMidnight', manualBaseApproval: true, workflowApproved: true,
      leaveStaff: ['实际值班人'], substituteStaff: ['替班人'], impactedScheduleRecordIds: [],
      startAt: '2027-01-01T02:00', endAt: '2027-01-01T08:00',
      building: 'B楼', team: 'A班', shift: '夜班',
    };
    let staffReads = 0;
    const row = (record_id: string, date: string) => ({
      record_id,
      fields: {
        排班日期: Date.parse(`${date}T00:00:00+08:00`), 机楼: 'B楼', 班组: 'A班', 班次: '夜班',
        get '人员（文本）'() { staffReads++; return '原计划人'; },
        '值班人员（实际）程序修改': '实际值班人',
      },
    });
    const records = [row('recLastNight', '2026-12-31'), row('recEarlier', '2026-12-01')];
    const history = Array.from({ length: 1140 }, (_, i) => ({
      ...request, recordId: `recOld${i}`, startAt: '2026-11-04T18:00', endAt: '2026-11-05T09:00',
    }));
    const range = { startDate: '2026-11-01', endDate: '2026-12-31' };
    const result = approvalSource.projectManualLeaveByRoster(records, [
      ...history, request,
      { ...request, recordId: 'recTooLate', startAt: '2027-01-01T09:00', endAt: '2027-01-01T10:00' },
      { ...request, recordId: 'recLinkedElsewhere', impactedScheduleRecordIds: ['recEarlier'] },
    ], range);
    expect(result).toEqual(new Map([['recLastNight', new Map([[request.recordId, {
      leave: ['实际值班人'], substitutes: ['替班人'],
    }]])]]));
    expect(staffReads).toBeLessThanOrEqual(records.length);
  });

  it('matches a manual 白 leave for the 长白 team only to its long-white roster', () => {
    const date = '2026-12-07';
    const request = {
      recordId: 'manual-long-white', manualBaseApproval: true, leaveStaff: ['请假甲'],
      substituteStaff: [], startAt: `${date}T09:00`, endAt: `${date}T18:00`,
      building: 'H楼', team: '长白', shift: '白', impactedScheduleRecordIds: [],
    };
    const row = (team: string, shift: string, building = 'H楼') => ({
      record_id: 'roster',
      fields: {
        排班日期: Date.parse(`${date}T00:00:00+08:00`), 机楼: building, 班组: team,
        班次: shift, '人员（文本）': '请假甲 同班乙',
      },
    });
    const project = approvalSource.projectManualLeaveMovement;
    expect(project(row('长白', '长白'), [request])).toEqual({ leave: ['请假甲'], substitutes: [] });
    expect(project(row('长白', '长白'), [{ ...request, substituteStaff: ['替班甲'] }]))
      .toEqual({ leave: ['请假甲'], substitutes: ['替班甲'] });
    expect(project(row('C班', '白'), [request]).leave).toEqual([]);
    expect(project(row('长白', '夜'), [request]).leave).toEqual([]);
    expect(project(row('长白', '长白', 'B楼'), [request]).leave).toEqual([]);
    expect(project(row('长白', '长白'), [{ ...request, team: '' }]).leave).toEqual([]);
  });

  it.each(['飞书工作流', '程序卡片'])('backfills a workflow status manually set to approved from %s and the program name', async source => {
    const service = createService();
    service.SCHEDULE_APP_TOKEN = 'app_schedule';
    service.SCHEDULE_TABLE_ID = 'tblRV9KeWFh9xCkm';
    const date = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', dateStyle: 'short' }).format(new Date());
    const main = {
      record_id: 'recManualStatus',
      fields: {
        审批来源: source, 请假工作流状态: '待审批', 休假类型: '事假',
        '休假人员姓名（程序）': '实际请假人', '休假人员（文本）': '旧公式人员',
        '替班人员（填姓名）': '新替班人',
        休假开始时间: Date.parse(`${date}T18:00:00+08:00`),
        休假结束时间: Date.parse(`${date}T23:00:00+08:00`),
        机楼: '110站', 班组: '长白', '班次（有关联）': '白',
        ...(source === '程序卡片' ? { 系统影响排班记录ID: 'recRosterManual' } : {}),
      },
    };
    const projection = {
      fingerprint: 'manual approval',
      applications: new Map([[main.record_id, { status: 'manager_pending', snapshot: { applicantName: '实际请假人' } }]]),
      actions: new Map(), updates: new Map(),
    };
    const snapshot = () => approvalSource.buildCachedLeaveApprovalSnapshot({
      records: [main], fetchedAt: Date.now(), expiresAt: Date.now() + 60_000,
    }, Date.now(), 60_000, null, projection);
    let approval = snapshot();
    const row = { record_id: 'recRosterManual', fields: {
      排班日期: date, 机楼: 'B楼', 班组: 'A班', 班次: '夜班',
      '人员（文本）': '原计划人员 人工同事',
      '值班人员（实际）程序修改': '实际请假人 人工同事',
      '请假人员（请假表）': '', '替班人员（请假表）': '',
    } };
    const unrelated = { record_id: 'recOtherManual', fields: {
      ...row.fields, '人员（文本）': '旧公式人员', '值班人员（实际）程序修改': '旧公式人员',
    } };
    service.fetchLeaveRosterRange = jest.fn(async () => [structuredClone(row), structuredClone(unrelated)]);
    service.fetchApprovedLeaveScheduleRows = jest.fn(async () => [[], [structuredClone(row)], approval]);
    jest.spyOn(approvalSource, 'readCachedLeaveApprovalSnapshot').mockImplementation(async () => approval);
    jest.spyOn(bitableRead, 'getTenantAccessToken').mockResolvedValue('tenant_token');
    const write = jest.fn(async (_url, body) => {
      for (const update of body.records) {
        expect(update.record_id).toBe(row.record_id);
        Object.assign(row.fields, update.fields);
      }
      return { data: { code: 0 } };
    });
    service.httpService = { axiosRef: { post: write } };
    await service.syncManualLeaveMovements(approval);
    expect(write).not.toHaveBeenCalled();
    const previous = approval;
    main.fields.请假工作流状态 = '已审批';
    approval = snapshot();
    await service.syncManualLeaveMovements(approval, previous);
    expect(row.fields).toMatchObject({
      '请假人员（请假表）': '实际请假人', '替班人员（请假表）': '新替班人',
      '值班人员（实际）程序修改': '人工同事 新替班人',
    });
    expect(unrelated.fields['值班人员（实际）程序修改']).toBe('旧公式人员');
    row.fields['值班人员（实际）程序修改'] = '人工同事 后续人工替换';
    await service.syncManualLeaveMovements(approval, approval);
    expect(write).toHaveBeenCalledTimes(1);
    expect(row.fields['值班人员（实际）程序修改']).toBe('人工同事 后续人工替换');
  });

  it('backfills completed Base approvals by original person and overlapping shift, preserving unrelated cells', async () => {
    const service = createService();
    service.SCHEDULE_APP_TOKEN = 'app_schedule';
    service.SCHEDULE_TABLE_ID = 'tblRV9KeWFh9xCkm';
    const day = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', dateStyle: 'short' });
    const date = day.format(new Date());
    const manual = {
      recordId: 'manual_leave', manualBaseApproval: true, leaveStaff: ['请假甲'],
      substituteStaff: ['替班甲'], startAt: `${date}T18:00`, endAt: `${date}T23:00`,
      building: 'B楼', team: 'B班', shift: '夜班', impactedScheduleRecordIds: [],
    };
    const approval = { verified: true, requests: [
      manual,
      { ...manual, recordId: 'card_leave', manualBaseApproval: undefined, platformManaged: true, substituteStaff: ['程序替班'] },
      { ...manual, recordId: 'ambiguous', substituteStaff: ['替班乙', '替班丙'] },
    ] };
    const row = (record_id: string, shift: string, staff = '请假甲') => ({
      record_id,
      fields: {
        排班日期: Date.parse(`${date}T00:00:00+08:00`), 机楼: 'B楼', 班组: 'B班', 班次: shift,
        '人员（文本）': staff, '请假人员（请假表）': '其他请假', '替班人员（请假表）': '其他替班',
        '值班人员（实际）程序修改': '请假甲 原实际人员',
      },
    });
    const night = row('night', '夜班');
    const saved = structuredClone(night);
    saved.fields['请假人员（请假表）'] = '其他请假、请假甲';
    saved.fields['替班人员（请假表）'] = '其他替班、替班甲';
    saved.fields['值班人员（实际）程序修改'] = '原实际人员 替班甲';
    const earlierBackfill = row('earlier', '夜班', '请假甲 同班乙');
    earlierBackfill.fields['请假人员（请假表）'] = saved.fields['请假人员（请假表）'];
    earlierBackfill.fields['替班人员（请假表）'] = saved.fields['替班人员（请假表）'];
    const { '值班人员（实际）程序修改': _actual, ...withoutActual } = earlierBackfill.fields;
    const repaired = { ...earlierBackfill, fields: { ...withoutActual, '值班人员（实际）程序修改': '同班乙 替班甲' } };
    service.fetchLeaveRosterRange = jest.fn()
      .mockResolvedValueOnce([night, { ...earlierBackfill, fields: withoutActual }, row('white', '白班'), row('not-rostered', '夜班', '其他在岗')])
      .mockResolvedValueOnce([saved, repaired]);
    service.fetchApprovedLeaveScheduleRows = jest.fn().mockResolvedValue([[], [saved, repaired], approval]);
    jest.spyOn(approvalSource, 'readCachedLeaveApprovalSnapshot').mockResolvedValue(approval);
    jest.spyOn(bitableRead, 'getTenantAccessToken').mockResolvedValue('tenant_token');
    service.httpService = { axiosRef: { post: jest.fn().mockResolvedValue({ data: { code: 0 } }) } };

    await service.syncManualLeaveMovements({ ...approval, verified: false });
    expect(service.fetchLeaveRosterRange).not.toHaveBeenCalled();
    await service.syncManualLeaveMovements(approval);
    await service.syncManualLeaveMovements(approval);

    expect(service.httpService.axiosRef.post).toHaveBeenCalledTimes(1);
    expect(service.httpService.axiosRef.post.mock.calls[0][1]).toEqual({ records: [{
      record_id: 'night',
      fields: {
        '请假人员（请假表）': '其他请假、请假甲', '替班人员（请假表）': '其他替班、替班甲',
        '值班人员（实际）程序修改': '原实际人员 替班甲',
      },
    }, {
      record_id: 'earlier',
      fields: { '值班人员（实际）程序修改': '同班乙 替班甲' },
    }] });
    expect(service.patchVerifiedLeaveRoster).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['白班', 'B班', '白', '10:00', '12:00'],
    ['夜班', 'B班', '夜', '21:00', '23:00'],
    ['长白班', '长白', '白', '10:00', '12:00'],
  ])('replaces and clears only the manual request substitutes on %s', async (shift, team, leaveShift, start, end) => {
    const service = createService();
    service.SCHEDULE_APP_TOKEN = 'app_schedule';
    service.SCHEDULE_TABLE_ID = 'tblRV9KeWFh9xCkm';
    const date = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', dateStyle: 'short' }).format(new Date());
    const request = {
      recordId: 'recManualLeave', manualBaseApproval: true, leaveStaff: ['申请人'],
      substituteStaff: ['替班甲', '替班丙'], startAt: `${date}T${start}`, endAt: `${date}T${end}`,
      building: 'B楼', team, shift: leaveShift, impactedScheduleRecordIds: [],
    };
    const otherRequest = { ...request, recordId: 'recOtherLeave', leaveStaff: ['同班请假'], substituteStaff: ['替班丁'] };
    const row = {
      record_id: 'recRoster',
      fields: {
        排班日期: date, 机楼: 'B楼', 班组: team, 班次: shift, '人员（文本）': '申请人 同班请假 原值班',
        '请假人员（请假表）': '申请人',
        '替班人员（请假表）': '人工补位、替班甲、替班丙',
        '值班人员（实际）程序修改': '同班请假 原值班 人工补位 替班甲 替班丙',
      },
    };
    const previous = { verified: true, requests: [request] };
    let approval = { verified: true, requests: [{ ...request, substituteStaff: ['替班乙', '替班丙'] }, otherRequest] };
    service.fetchLeaveRosterRange = jest.fn(async () => [structuredClone(row)]);
    service.fetchApprovedLeaveScheduleRows = jest.fn(async () => [[], [structuredClone(row)], approval]);
    jest.spyOn(approvalSource, 'readCachedLeaveApprovalSnapshot').mockImplementation(async () => approval);
    jest.spyOn(bitableRead, 'getTenantAccessToken').mockResolvedValue('tenant_token');
    const write = jest.fn(async (_url, body) => {
      for (const update of body.records) Object.assign(row.fields, update.fields);
      return { data: { code: 0 } };
    });
    service.httpService = { axiosRef: { post: write } };

    await service.syncManualLeaveMovements(approval, previous);
    expect(row.fields).toMatchObject({
      '替班人员（请假表）': '人工补位、替班丙、替班乙、替班丁',
      '值班人员（实际）程序修改': '原值班 人工补位 替班丙 替班乙 替班丁',
    });

    approval = { ...approval, requests: [{ ...request, substituteStaff: ['替班丙'] }, otherRequest] };
    await service.syncManualLeaveMovements(approval);
    expect(row.fields).toMatchObject({
      '替班人员（请假表）': '人工补位、替班丙、替班丁',
      '值班人员（实际）程序修改': '原值班 人工补位 替班丙 替班丁',
    });

    approval = { ...approval, requests: [{ ...request, substituteStaff: [] }, otherRequest] };
    await service.syncManualLeaveMovements(approval);
    await service.syncManualLeaveMovements(approval);
    expect(row.fields).toMatchObject({
      '请假人员（请假表）': '申请人、同班请假',
      '替班人员（请假表）': '人工补位、替班丁',
      '值班人员（实际）程序修改': '原值班 人工补位 替班丁',
    });
    expect(write).toHaveBeenCalledTimes(3);
    // A user may adjust an already synced actual shift without changing the
    // existing completed approval. The recurring backfill must respect that.
    row.fields['值班人员（实际）程序修改'] = '原值班 人工补位 新实际人员';
    await service.syncManualLeaveMovements(approval);
    expect(row.fields['值班人员（实际）程序修改']).toBe('原值班 人工补位 新实际人员');
    expect(write).toHaveBeenCalledTimes(3);
  });

  it('writes the effective actual staff and verifies the forced readback', async () => {
    const service = createService();
    service.SCHEDULE_APP_TOKEN = 'app_schedule';
    service.SCHEDULE_TABLE_ID = 'table_schedule';
    service.NON_DUTY_APP_TOKEN = 'app_non_duty';
    service.NON_DUTY_TABLE_ID = 'table_non_duty';
    jest.spyOn(bitableRead, 'getTenantAccessToken').mockResolvedValue('tenant_token');
    service.httpService = {
      axiosRef: {
        post: jest.fn().mockResolvedValue({ data: { code: 0 } }),
      },
    };
    service.fetchApprovedLeaveScheduleRows = jest
      .fn()
      .mockResolvedValueOnce([[], [
        actualStaffRecord(
          'schedule_white',
          'Leave Partner',
          'Leave Partner',
          ['Leave'],
          ['Substitute'],
        ),
      ]])
      .mockResolvedValueOnce([[], [
        actualStaffRecord(
          'schedule_white',
          'Leave Partner',
          'Substitute Partner',
          ['Leave'],
          ['Substitute'],
        ),
      ]]);

    await expect(
      service.syncApprovedLeaveScheduleSnapshot(
        [
          {
            shiftKey: '2026-09-04|B|white',
            scheduleRecordIds: ['schedule_white'],
            substituteName: 'Substitute',
          },
        ],
        {
          applicantName: 'Leave',
          startAt: '2026-09-04T09:00:00+08:00',
          endAt: '2026-09-04T18:00:00+08:00',
        },
      ),
    ).resolves.toEqual({ nonDutyRecords: 0, scheduleRecords: 1 });
    expect(service.httpService.axiosRef.post).toHaveBeenCalledWith(
      expect.stringContaining('/records/batch_update'),
      {
        records: [
          {
            record_id: 'schedule_white',
            fields: {
              '值班人员（实际）程序修改': 'Substitute Partner',
            },
          },
        ],
      },
      expect.objectContaining({
        headers: { Authorization: 'Bearer tenant_token' },
      }),
    );
    expect(service.fetchApprovedLeaveScheduleRows.mock.calls).toEqual([
      [['schedule_white'], ['schedule_white'], undefined],
      [[], ['schedule_white']],
    ]);
  });

  it('exposes exact requested IDs for both schedule sources and verifies cross-month overnight substitutions', async () => {
    const service = createService();
    service.fetchApprovedLeaveScheduleRows = jest.fn().mockResolvedValue([
      [record('schedule_long_white', ['Alice'], ['Season'], '2026-09-01')],
      [record('schedule_night', ['Bob'], ['Season'], '2026-08-31')],
    ]);

    await expect(
      service.syncApprovedLeaveScheduleSnapshot(
        [
          {
            shiftKey: 'long-white-shift',
            scheduleRecordIds: ['schedule_long_white'],
            substituteName: 'Alice',
          },
          {
            shiftKey: 'night-shift',
            scheduleRecordIds: ['schedule_night'],
            substituteName: 'Bob',
          },
        ],
        {
          applicantName: 'Season',
          startAt: '2026-08-31T21:00:00+08:00',
          endAt: '2026-09-01T18:00:00+08:00',
        },
      ),
    ).resolves.toEqual({ nonDutyRecords: 1, scheduleRecords: 1 });
    expect(service.fetchApprovedLeaveScheduleRows.mock.calls).toEqual([
      [['schedule_long_white', 'schedule_night'], ['schedule_long_white', 'schedule_night'], undefined],
    ]);
  });

  it('fails when an affected schedule does not expose the approved substitute', async () => {
    const service = createService();
    service.fetchApprovedLeaveScheduleRows = jest.fn().mockResolvedValue([[record('schedule_long_white', [])], []]);

    await expect(
      service.syncApprovedLeaveScheduleSnapshot([
        {
          shiftKey: 'long-white-shift',
          scheduleRecordIds: ['schedule_long_white'],
          substituteName: 'Alice',
        },
      ]),
    ).rejects.toThrow(/readback mismatch/i);
  });

  it('fails when affected schedules expose the substitute but not the approved applicant', async () => {
    const service = createService();
    service.fetchApprovedLeaveScheduleRows = jest.fn().mockResolvedValue([[record('schedule_long_white', ['Alice'])], []]);

    await expect(
      service.syncApprovedLeaveScheduleSnapshot(
        [
          {
            shiftKey: 'long-white-shift',
            scheduleRecordIds: ['schedule_long_white'],
            substituteName: 'Alice',
          },
        ],
        {
          applicantName: 'Season',
          startAt: '2026-08-26T09:00:00+08:00',
          endAt: '2026-08-26T18:00:00+08:00',
        },
      ),
    ).rejects.toThrow(/readback mismatch/i);
  });

  it.each([
    ['missing', [[], [actualStaffRecord('recPresent', 'Leave', 'Leave', ['Leave'], ['Substitute'])]]],
    ['returned by both tables', [[record('recAmbiguous', ['Substitute'])], [actualStaffRecord('recPresent', 'Leave', 'Leave', ['Leave'], ['Substitute']), record('recAmbiguous', ['Substitute'])]]],
  ])('fails before writing any shift when a requested record is %s', async (_issue, rows) => {
    const post = jest.fn();
    const service = Object.assign(createService(), {
      fetchApprovedLeaveScheduleRows: jest.fn().mockResolvedValue(rows),
      httpService: { axiosRef: { post } },
    }) as BitableSyncService;
    await expect(service.syncApprovedLeaveScheduleSnapshot([
      { shiftKey: 'known_shift', scheduleRecordIds: ['recPresent', 'recAmbiguous'], substituteName: 'Substitute' },
    ])).rejects.toThrow();
    expect(post).not.toHaveBeenCalled();
  });

  it('verifies a legacy single-substitute approval by applicant and leave range', async () => {
    const service = createService();
    service.fetchApprovedLeaveScheduleRows = jest.fn().mockResolvedValue([
      [record('schedule_long_white', ['Alice'], ['Season'], '2026-08-26')], [],
    ]);

    await expect(
      service.syncApprovedLeaveScheduleSnapshot([], {
        applicantName: 'Season',
        startAt: '2026-08-26T09:00:00+08:00',
        endAt: '2026-08-26T18:00:00+08:00',
        substituteName: 'Alice',
      }),
    ).resolves.toEqual({ nonDutyRecords: 1, scheduleRecords: 0 });
  });

  it('reads the approved dates for a legacy applicant without record IDs or a substitute', async () => {
    const service = createService();
    service.fetchApprovedLeaveScheduleRows = jest.fn().mockResolvedValue([
      [record('schedule_long_white', [], ['Season'], '2026-08-26')], [],
    ]);

    await expect(
      service.syncApprovedLeaveScheduleSnapshot([], {
        applicantName: 'Season',
        startAt: '2026-08-26T09:00:00+08:00',
        endAt: '2026-08-26T18:00:00+08:00',
      }),
    ).resolves.toEqual({ nonDutyRecords: 1, scheduleRecords: 0 });
    expect(service.fetchApprovedLeaveScheduleRows).toHaveBeenCalledTimes(1);
    expect(service.fetchApprovedLeaveScheduleRows).toHaveBeenCalledWith([], [], expect.objectContaining({ endDate: '2026-08-26' }));
  });

  it('reads and writes exact Feishu records through the HTTP adapter, including an overnight shift', async () => {
    const env = { id: process.env.FEISHU_APP_ID, secret: process.env.FEISHU_APP_SECRET };
    process.env.FEISHU_APP_ID = 'cli_leave_sync_unit_fixture';
    process.env.FEISHU_APP_SECRET = 'synthetic-unit-fixture-secret';
    const startAt = '2026-09-01T00:30:00+08:00';
    const endAt = '2026-09-01T12:00:00+08:00';
    const night = rawRow('recNightFixture001', '2026-08-31', '夜班');
    const longWhite = rawRow('recLongWhiteFixture002', '2026-09-01', '长白');
    const unrelated = rawRow('recUnrelatedFixture003', '2026-09-01', '夜班');
    const ids = [night.record_id, longWhite.record_id];
    const snapshot: Awaited<ReturnType<typeof approvalSource.fetchLeaveApprovalSnapshot>> = {
      verified: true,
      requests: [{ recordId: 'recApprovalFixture004', leaveStaff: ['申请人'], substituteStaff: ['替班人'],
        startAt, endAt, building: '', team: '', shift: '', impactedScheduleRecordIds: ids }],
    };
    const projection = jest.spyOn(approvalSource, 'fetchLeaveApprovalSnapshot').mockResolvedValue(snapshot);
    const verifiedProjection = jest.spyOn(approvalSource, 'refreshVerifiedLeaveApprovalSnapshot').mockResolvedValue(snapshot);
    const invalidation = jest.spyOn(bitableRead, 'invalidateBitableRecordCache').mockImplementation(() => undefined);
    const reads: Array<[string, string[]]> = [];
    const writes: string[] = [];
    let authRequests = 0;
    const service = Object.assign(createService(), {
      NON_DUTY_APP_TOKEN: 'appLongWhiteUnit', NON_DUTY_TABLE_ID: 'tblLongWhiteUnit',
      SCHEDULE_APP_TOKEN: 'appScheduleUnit', SCHEDULE_TABLE_ID: 'tblScheduleUnit',
      httpService: { axiosRef: { post: jest.fn(async (url: string, body: { record_ids?: string[]; records?: Array<{ record_id: string; fields: Record<string, unknown> }> }, config?: { headers?: { Authorization?: string } }) => {
        if (url.endsWith('/tenant_access_token/internal')) {
          authRequests += 1;
          return { status: 200, data: { code: 0, tenant_access_token: 'fixture-token' } };
        }
        expect(config?.headers?.Authorization).toBe('Bearer fixture-token');
        const tableId = url.match(/\/tables\/([^/]+)\/records\//)?.[1];
        expect(['tblLongWhiteUnit', 'tblScheduleUnit']).toContain(tableId);
        const table = tableId === 'tblLongWhiteUnit' ? [longWhite] : [night, unrelated];
        if (url.endsWith('/batch_get')) {
          const requested = body.record_ids!;
          reads.push([tableId!, requested]);
          const records = table.filter((row) => requested.includes(row.record_id));
          return { status: 200, data: { code: 0, data: {
            records: JSON.parse(JSON.stringify(records)), absent_record_ids: requested.filter((id) => !records.some((row) => row.record_id === id)), forbidden_record_ids: [],
          } } };
        }
        expect(url).toMatch(/\/batch_update$/);
        for (const update of body.records!) {
          const row = table.find((item) => item.record_id === update.record_id);
          expect(row).toBeDefined();
          writes.push(update.record_id);
          Object.assign(row!.fields, update.fields);
        }
        return { status: 200, data: { code: 0 } };
      }) } },
    }) as BitableSyncService;
    try {
      await expect(service.syncApprovedLeaveScheduleSnapshot(ids.map((id) => ({ shiftKey: id, scheduleRecordIds: [id], substituteName: '替班人' })), {
        applicantName: '申请人', startAt, endAt,
      })).resolves.toEqual({ nonDutyRecords: 1, scheduleRecords: 1 });
      expect(reads).toEqual(expect.arrayContaining([
        ['tblLongWhiteUnit', ids], ['tblScheduleUnit', ids],
        ['tblLongWhiteUnit', [longWhite.record_id]], ['tblScheduleUnit', [night.record_id]],
      ]));
      expect(reads).toHaveLength(4);
      expect(authRequests).toBe(1);
      expect([...writes].sort()).toEqual([...ids].sort());
      expect(unrelated.fields['值班人员（实际）程序修改']).toBe('申请人');
    } finally {
      projection.mockRestore();
      verifiedProjection.mockRestore();
      invalidation.mockRestore();
      if (env.id === undefined) delete process.env.FEISHU_APP_ID;
      else process.env.FEISHU_APP_ID = env.id;
      if (env.secret === undefined) delete process.env.FEISHU_APP_SECRET;
      else process.env.FEISHU_APP_SECRET = env.secret;
    }
  });

  it('writes only approved exact shifts across month-end without rebuilding their actual rosters', async () => {
    const overnight = { record_id: 'recOvernight001', fields: { 班次: '夜班', 排班日期: '2026-08-31', '值班人员（实际）程序修改': '申请人' } };
    const { service, row, other, read, write, scope, verifiedApproval } = createMovementFixture([overnight]);
    scope.request.scheduleRecordIds.push(overnight.record_id);
    verifiedApproval.requests[0].impactedScheduleRecordIds.push(overnight.record_id);

    await expect(service.syncApprovedLeaveScheduleSnapshot([], scope)).resolves.toEqual({ nonDutyRecords: 0, scheduleRecords: 2 });
    expect(row.fields).toMatchObject({
      '请假人员（请假表）': '其他请假人、申请人',
      '替班人员（请假表）': '手工替班人',
      '差旅人员': '其他差旅人',
      '值班人员（实际）程序修改': '手工值班人',
    });
    expect(overnight.fields).toMatchObject({ '请假人员（请假表）': '申请人', '值班人员（实际）程序修改': '' });
    expect(other.fields['值班人员（实际）程序修改']).toBe('申请人');
    expect(write).toHaveBeenCalledTimes(1);
    expect(read.mock.calls.every(([, , ids]) => ids.every((id) => scope.request.scheduleRecordIds.includes(id)))).toBe(true);
    expect(approvalSource.refreshVerifiedLeaveApprovalSnapshot).toHaveBeenCalledTimes(1);
  });

  it('writes travel into its own column and retains a valid approved substitute', async () => {
    const { service, row, scope, verifiedApproval, write } = createMovementFixture();
    scope.request.isBusinessTravel = true;
    Object.assign(verifiedApproval.requests[0], { isBusinessTravel: true, substituteStaff: ['替班人'] });
    const assignments = [{ shiftKey: 'night', scheduleRecordIds: [row.record_id], substituteName: '替班人' }];
    await service.syncApprovedLeaveScheduleSnapshot(assignments, scope);
    expect(row.fields).toMatchObject({
      '请假人员（请假表）': '其他请假人',
      '替班人员（请假表）': '手工替班人、替班人',
      '差旅人员': '其他差旅人、申请人',
      '值班人员（实际）程序修改': '手工值班人 替班人',
    });
    await service.syncApprovedLeaveScheduleSnapshot(assignments, scope);
    expect(write).toHaveBeenCalledTimes(1);
  });

  it('replaces an old substitute but preserves names backed by other approvals', async () => {
    const { service, row, scope, verifiedApproval } = createMovementFixture();
    scope.request.previousAssignments = ['旧替班', '同时替另一人'].map((substituteName) => ({ scheduleRecordIds: [row.record_id], substituteName }));
    Object.assign(row.fields, {
      '替班人员（请假表）': '手工替班人、旧替班、同时替另一人',
      '值班人员（实际）程序修改': '手工值班人、旧替班、同时替另一人',
    });
    verifiedApproval.requests[0].substituteStaff = ['新替班'];
    verifiedApproval.requests.push({
      ...verifiedApproval.requests[0], recordId: 'recOtherApproval', leaveStaff: ['其他请假人'], substituteStaff: ['同时替另一人'],
    });
    await service.syncApprovedLeaveScheduleSnapshot([{ shiftKey: 'night', scheduleRecordIds: [row.record_id], substituteName: '新替班' }], scope);
    expect(row.fields).toMatchObject({
      '替班人员（请假表）': '手工替班人、同时替另一人、新替班',
      '值班人员（实际）程序修改': '手工值班人 同时替另一人 新替班',
    });
  });

  it('clears one card shift and requires verified details for the remaining shift', async () => {
    const night = rawRow('recNight072', '2026-08-31', '夜班');
    const { service, row, scope, verifiedApproval, write } = createMovementFixture([night]);
    scope.request.scheduleRecordIds.push(night.record_id);
    scope.request.previousAssignments = [
      { scheduleRecordIds: [row.record_id], substituteName: '白班替班' },
      { scheduleRecordIds: [night.record_id], substituteName: '夜班替班' },
    ];
    Object.assign(row.fields, {
      '替班人员（请假表）': '白班替班、手工替班人',
      '值班人员（实际）程序修改': '白班替班 手工值班人',
    });
    Object.assign(night.fields, {
      '替班人员（请假表）': '夜班替班',
      '值班人员（实际）程序修改': '夜班替班',
    });
    const request = verifiedApproval.requests[0];
    request.impactedScheduleRecordIds.push(night.record_id);
    request.substituteStaff = ['夜班替班'];
    const assignments = [{ shiftKey: 'night', scheduleRecordIds: [night.record_id], substituteName: '夜班替班' }];

    await expect(service.syncApprovedLeaveScheduleSnapshot(assignments, scope)).rejects.toThrow('逐班替班明细');
    expect(write).not.toHaveBeenCalled();
    request.shiftDetails = [{ ...assignments[0], substituteStaff: ['夜班替班'], revision: 0 }];
    await service.syncApprovedLeaveScheduleSnapshot(assignments, scope);

    expect(row.fields).toMatchObject({
      '替班人员（请假表）': '手工替班人',
      '值班人员（实际）程序修改': '手工值班人',
    });
    expect(night.fields).toMatchObject({
      '替班人员（请假表）': '夜班替班',
      '值班人员（实际）程序修改': '夜班替班',
    });
  });

  it('does not write before approval and retries only the physical field missing from a partial readback', async () => {
    const { service, row, scope, verifiedApproval, write } = createMovementFixture();
    const [request] = verifiedApproval.requests;
    verifiedApproval.requests = [];
    await expect(service.syncApprovedLeaveScheduleSnapshot([], scope)).rejects.toThrow('审批来源');
    expect(write).not.toHaveBeenCalled();
    verifiedApproval.requests = [request];
    write.mockImplementationOnce(async (_url, body) => {
      row.fields['值班人员（实际）程序修改'] = String(body.records[0].fields['值班人员（实际）程序修改']);
      return { data: { code: 0 } };
    });
    await expect(service.syncApprovedLeaveScheduleSnapshot([], scope)).rejects.toThrow('人员字段回读不一致');
    await service.syncApprovedLeaveScheduleSnapshot([], scope);
    expect(write.mock.calls[1][1].records[0].fields).toEqual({ '请假人员（请假表）': '其他请假人、申请人' });
    await service.syncApprovedLeaveScheduleSnapshot([], scope);
    expect(write).toHaveBeenCalledTimes(2);
  });

  it('rejects a stale approval revision or a substitute belonging only to another request', async () => {
    const { service, row, scope, verifiedApproval, write } = createMovementFixture();
    const [request] = verifiedApproval.requests;
    scope.request.revision = 1;
    await expect(service.syncApprovedLeaveScheduleSnapshot([], scope)).rejects.toThrow('审批来源');
    request.assignmentRevision = 1;
    verifiedApproval.requests.push({ ...request, recordId: 'recOtherApproval', leaveStaff: ['其他请假人'], substituteStaff: ['替班人'] });
    await expect(service.syncApprovedLeaveScheduleSnapshot(
      [{ shiftKey: 'night', scheduleRecordIds: [row.record_id], substituteName: '替班人' }], scope,
    )).rejects.toThrow('已审批替班人员');
    expect(write).not.toHaveBeenCalled();
  });

  it('waits for per-shift approval details before applying different substitutes on two shifts', async () => {
    const night = rawRow('recNight072', '2026-08-31', '夜班');
    const { service, row, scope, verifiedApproval, write } = createMovementFixture([night]);
    scope.request.scheduleRecordIds.push(night.record_id);
    const [request] = verifiedApproval.requests;
    request.impactedScheduleRecordIds.push(night.record_id);
    request.substituteStaff = ['晚班替班', '白班替班'];
    const assignments = [
      { shiftKey: 'night', scheduleRecordIds: [night.record_id], substituteName: '晚班替班' },
      { shiftKey: 'white', scheduleRecordIds: [row.record_id], substituteName: '白班替班' },
    ];
    await expect(service.syncApprovedLeaveScheduleSnapshot(assignments, scope)).rejects.toThrow('逐班替班明细');
    expect(write).not.toHaveBeenCalled();
    request.shiftDetails = assignments.map((item) => ({
      shiftKey: item.shiftKey, scheduleRecordIds: item.scheduleRecordIds,
      substituteStaff: [item.substituteName], revision: 0,
    }));
    await service.syncApprovedLeaveScheduleSnapshot(assignments, scope);
    expect(row.fields['替班人员（请假表）']).toBe('手工替班人、白班替班');
    expect(night.fields).toMatchObject({ '替班人员（请假表）': '晚班替班', '值班人员（实际）程序修改': '晚班替班' });
  });

  it('keeps legacy requests without source schedule IDs on the actual-only path and preserves manual teammates', async () => {
    const { service, row, scope, verifiedApproval, write } = createMovementFixture();
    Object.assign(verifiedApproval.requests[0], {
      impactedScheduleRecordIds: [],
      startAt: '2026-09-01T09:00',
      endAt: '2026-09-01T18:00',
    });
    row.fields['请假人员（请假表）'] = '申请人';
    await expect(service.syncApprovedLeaveScheduleSnapshot([], scope)).resolves.toEqual({ nonDutyRecords: 0, scheduleRecords: 1 });
    expect(write.mock.calls[0][1].records[0].fields).toEqual({ '值班人员（实际）程序修改': '手工值班人' });
  });

  it('retains planned teammates when the actual column is uninitialized', async () => {
    const { service, row, scope } = createMovementFixture();
    Reflect.deleteProperty(row.fields, '值班人员（实际）程序修改');
    await service.syncApprovedLeaveScheduleSnapshot([], scope);
    expect(row.fields['值班人员（实际）程序修改']).toBe('原计划人员');
  });

  it('keeps an explicitly empty actual roster when approving leave', async () => {
    const { service, row, scope, write } = createMovementFixture();
    row.fields['值班人员（实际）程序修改'] = '';
    await service.syncApprovedLeaveScheduleSnapshot([], scope);
    expect(write.mock.calls[0][1].records[0].fields).toEqual({ '请假人员（请假表）': '其他请假人、申请人' });
    expect(row.fields['值班人员（实际）程序修改']).toBe('');
  });

  it('keeps a cleared roster on retry when Feishu omits the now empty cell', async () => {
    const { service, row, scope, write } = createMovementFixture();
    row.fields['值班人员（实际）程序修改'] = '申请人';
    await service.syncApprovedLeaveScheduleSnapshot([], scope);
    expect(row.fields['值班人员（实际）程序修改']).toBe('');
    expect(row.fields['请假人员（请假表）']).toBe('其他请假人、申请人');

    Reflect.deleteProperty(row.fields, '值班人员（实际）程序修改');
    await service.syncApprovedLeaveScheduleSnapshot([], scope);

    expect(write).toHaveBeenCalledTimes(1);
    expect(row.fields['值班人员（实际）程序修改']).toBeUndefined();
  });

  it('keeps typed travel and approved substitute effective on the legacy roster without writing new columns', async () => {
    const { service, row, scope, verifiedApproval, write } = createMovementFixture([], 'tblLegacySchedule');
    scope.request.isBusinessTravel = true;
    Object.assign(verifiedApproval.requests[0], { isBusinessTravel: true, substituteStaff: ['替班人'] });
    await service.syncApprovedLeaveScheduleSnapshot(
      [{ shiftKey: 'night', scheduleRecordIds: [row.record_id], substituteName: '替班人' }], scope,
    );
    expect(write.mock.calls[0][1].records[0].fields).toEqual({ '值班人员（实际）程序修改': '手工值班人 替班人' });
  });
});

function createMovementFixture(
  extra: Array<{ record_id: string; fields: Record<string, unknown> }> = [],
  scheduleTableId = 'tblRV9KeWFh9xCkm',
) {
  const row = {
    record_id: 'recSchedule001',
    fields: {
      排班日期: '2026-09-01',
      班次: '长白班',
      '人员（文本）': '申请人 原计划人员',
      '请假人员（请假表）': '其他请假人',
      '替班人员（请假表）': '手工替班人',
      '差旅人员': '其他差旅人',
      '值班人员（实际）程序修改': '申请人 手工值班人',
    },
  };
  const other = rawRow('recOther001', '2026-09-01', '夜班');
  const rows = [row, other, ...extra];
  const scope = {
    applicantName: '申请人', startAt: '2026-08-31T21:30:00+08:00', endAt: '2026-09-01T18:00:00+08:00',
    request: { recordId: 'recLeave001', scheduleRecordIds: [row.record_id], isBusinessTravel: false, revision: 0, previousAssignments: [] as Array<{ scheduleRecordIds: string[]; substituteName: string }> },
  };
  const verifiedApproval: approvalSource.LeaveApprovalSnapshot = { verified: true, requests: [{
    recordId: scope.request.recordId, platformManaged: true,
    impactedScheduleRecordIds: [row.record_id], leaveStaff: [scope.applicantName], substituteStaff: [],
    building: '', team: '', shift: '', startAt: scope.startAt, endAt: scope.endAt,
  }] };
  jest.spyOn(approvalSource, 'refreshVerifiedLeaveApprovalSnapshot').mockResolvedValue(verifiedApproval);
  jest.spyOn(bitableRead, 'getTenantAccessToken').mockResolvedValue('fixture-token');
  jest.spyOn(bitableRead, 'invalidateBitableRecordCache').mockImplementation(() => undefined);
  const read = jest.spyOn(bitableRead, 'fetchBitableRecordsByIds').mockImplementation(async (_http, source, ids) =>
    source.tableId === scheduleTableId ? structuredClone(rows.filter((record) => ids.includes(record.record_id))) : []);
  const write = jest.fn(async (_url: string, body: { records: Array<{ record_id: string; fields: Record<string, unknown> }> }) => {
    for (const update of body.records) Object.assign(rows.find((item) => item.record_id === update.record_id)!.fields, update.fields);
    return { data: { code: 0 } };
  });
  const service = Object.assign(createService(), {
    SCHEDULE_APP_TOKEN: 'app_fixture', SCHEDULE_TABLE_ID: scheduleTableId,
    NON_DUTY_APP_TOKEN: 'app_fixture', NON_DUTY_TABLE_ID: 'tbl_fixture',
    httpService: { axiosRef: { post: write } },
  }) as BitableSyncService;
  return { service, row, other, read, write, scope, verifiedApproval };
}

function rawRow(id: string, date: string, shift: string) {
  return { record_id: id, fields: {
    排班日期: date, 楼栋: 'D楼', 班次: shift, 人员文本: '申请人', 请假人员: '申请人', '值班人员（实际）程序修改': '申请人',
  } };
}

function record(
  recordId: string,
  substitutes: string[],
  leaveStaff: string[] = [],
  scheduleDate?: string,
) {
  return {
    record_id: recordId,
    fields: {
      [SYSTEM_APPROVED_SUBSTITUTE_STAFF_FIELD]: substitutes,
      [SYSTEM_APPROVED_LEAVE_STAFF_FIELD]: leaveStaff,
      ...(scheduleDate ? { schedule_date: scheduleDate } : {}),
    },
  };
}

function actualStaffRecord(
  recordId: string,
  plannedStaff: string,
  actualStaff: string,
  leaveStaff: string[],
  substitutes: string[],
) {
  return {
    record_id: recordId,
    fields: {
      '人员（文本）': plannedStaff,
      '值班人员（实际）程序修改': actualStaff,
      [SYSTEM_APPROVED_SUBSTITUTE_STAFF_FIELD]: substitutes,
      [SYSTEM_APPROVED_LEAVE_STAFF_FIELD]: leaveStaff,
      schedule_date: '2026-09-04',
    },
  };
}
