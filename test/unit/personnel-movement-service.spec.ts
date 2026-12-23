jest.mock(
  '@server/database/schema',
  () => ({
    appRoomScheduleEnhanced: {},
    appSyncConfig: {},
    appSealingInfo: {},
  }),
  { virtual: true },
);

jest.mock(
  '@server/common/config/external-services.config',
  () => ({
    assertBitableTableConfig: jest.fn(),
    getFeishuAuthPayload: jest.fn(() => ({})),
    maskSecret: jest.fn((value?: string | null) => (value ? '***' : '')),
    parseFeishuBitableLink: jest.fn(() => ({
      appToken: '',
      wikiToken: '',
      tableId: '',
      viewId: '',
    })),
    readEnv: jest.fn(() => ''),
  }),
  { virtual: true },
);

jest.mock(
  '@server/common/database/unavailable-database',
  () => ({
    isDatabaseDisabled: jest.fn(() => true),
  }),
  { virtual: true },
);

jest.mock(
  '@server/common/feishu/bitable-direct-read',
  () => ({
    extractDateTimeIso: jest.fn(() => null),
    extractDateValue: jest.fn((value?: unknown) => {
      if (typeof value === 'number') {
        const date = new Date(value);
        return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, '0')}-${String(date.getUTCDate()).padStart(2, '0')}`;
      }
      return typeof value === 'string' ? value : null;
    }),
    extractDisplayText: jest.fn((value?: unknown, separator = '、') => {
      if (typeof value === 'string') return value;
      if (Array.isArray(value)) {
        return value
          .map((item) =>
            typeof item === 'string'
              ? item
              : (item as { text?: string; name?: string })?.text ||
                (item as { text?: string; name?: string })?.name ||
                '',
          )
          .filter(Boolean)
          .join(separator);
      }
      if (value && typeof value === 'object') {
        const record = value as Record<string, unknown>;
        if (Array.isArray(record.users)) {
          return record.users
            .map((item) => (item as { name?: string })?.name || '')
            .filter(Boolean)
            .join(separator);
        }
      }
      return '';
    }),
    extractDisplayValues: jest.fn((value?: unknown) => {
      if (typeof value === 'string') return [value];
      if (Array.isArray(value)) {
        return value
          .map((item) =>
            typeof item === 'string'
              ? item
              : (item as { text?: string; name?: string })?.text ||
                (item as { text?: string; name?: string })?.name ||
                '',
          )
          .filter(Boolean);
      }
      if (value && typeof value === 'object') {
        const record = value as Record<string, unknown>;
        if (typeof record.text === 'string') return [record.text];
        if (typeof record.name === 'string') return [record.name];
      }
      return [];
    }),
    extractNumberValue: jest.fn(() => null),
    fetchBitableRecords: jest.fn(),
    fetchBitableRecordsByIds: jest.fn(),
    getRecordId: jest.fn(
      (record: { record_id?: string; id?: string }) =>
        record.record_id || record.id || '',
    ),
    invalidateBitableRecordCache: jest.fn(),
    normalizeBuildingForFrontend: jest.fn((value: string) => value),
    normalizeBuildingLabel: jest.fn((value: string) => value),
    normalizeShiftForFrontend: jest.fn((value: string) => value),
    normalizeTeamForFrontend: jest.fn((value: string) => value),
    pickField: jest.fn((fields: Record<string, unknown>, names: string[]) =>
      names.map((name) => fields[name]).find((value) => value !== undefined),
    ),
    resolveBitableAppToken: jest.fn(async (_httpService, config) =>
      Promise.resolve(config.appToken),
    ),
  }),
  { virtual: true },
);

jest.mock(
  '@shared/exception-follow-up-match',
  () => ({
    normalizeExceptionFollowUpComparable: jest.fn((value: string) => value),
  }),
  { virtual: true },
);

import { DutyScheduleService } from '../../server/modules/duty-schedule/duty-schedule.service';
import {
  fetchBitableRecords,
  fetchBitableRecordsByIds,
  invalidateBitableRecordCache,
} from '@server/common/feishu/bitable-direct-read';
import * as rosterRefreshState from '../../server/modules/duty-schedule/duty-program-modified-refresh-state';

jest.mock('../../server/modules/duty-schedule/duty-program-modified-refresh-state', () => ({
  ...jest.requireActual('../../server/modules/duty-schedule/duty-program-modified-refresh-state'),
  lockDutyRosterRefreshLedger: jest.fn(),
  readDutyRosterRefreshLedger: jest.fn(),
  saveDutyRosterRefreshLedger: jest.fn(),
}));

describe('personnel movement handling', () => {
  let rosterLedger: rosterRefreshState.DutyRosterRefreshLedger;
  function createService() {
    const service = new DutyScheduleService(
      {} as never,
      { axiosRef: {} } as never,
    ) as any;
    service.scheduleAppToken = 'scheduleApp';
    service.scheduleTableId = 'scheduleTable';
    service.personnelMovementConfig = {
      appToken: 'personApp',
      wikiToken: '',
      tableId: 'personTable',
      viewId: 'personView',
      tableName: '在职人员',
      sourceUrl: '',
    };
    service.getFeishuTenantAccessToken = jest.fn(async () => 'tenant-token');
    service.fetchScheduleFieldMetasWithFallback = jest.fn(async () => [
      {
        field_id: 'fldJi5bxBG',
        field_name: '人员（文本）',
        type: 1,
      },
      {
        field_id: 'fldProgram',
        field_name: '值班人员（实际）程序修改',
        type: 1,
      },
    ]);
    service.fetchBitableFieldMetas = jest.fn(async () => [
      { field_id: 'fldResigned', field_name: '离职/异动情况', type: 7 },
    ]);
    service.updateScheduleTextFields = jest.fn(async () => undefined);
    service.updateBitableRecordFields = jest.fn(async () => undefined);
    service.batchUpdateScheduleTextField = jest.fn(async (updates) => ({
      updatedIds: updates.map((item: { record_id: string }) => item.record_id),
      failures: [],
    }));
    service.replaceLocalScheduleRecords = jest.fn(async () => 0);
    jest.mocked(fetchBitableRecordsByIds).mockImplementation(async (_http, _source, ids) =>
      (await service.fetchFeishuScheduleRecords()).filter((record: { record_id: string }) => ids.includes(record.record_id)),
    );
    return service;
  }

  beforeEach(() => {
    jest.clearAllMocks();
    rosterLedger = {};
    jest.mocked(rosterRefreshState.lockDutyRosterRefreshLedger).mockResolvedValue(async () => undefined);
    jest.mocked(rosterRefreshState.readDutyRosterRefreshLedger).mockImplementation(async () => structuredClone(rosterLedger));
    jest.mocked(rosterRefreshState.saveDutyRosterRefreshLedger).mockImplementation(async (_file, entries) => {
      rosterLedger = structuredClone(entries);
    });
  });

  function createManualTravelService(approval: Record<string, unknown> = {}) {
    const service = createService();
    service.fetchScheduleFieldMetasWithFallback = jest.fn(async () => [
      { field_id: 'fldTravel', field_name: '差旅人员', type: 1 },
      { field_id: 'fldProgram', field_name: '值班人员（实际）程序修改', type: 1 },
    ]);
    service.fetchFeishuScheduleRecords = jest.fn(async () => [{
      record_id: 'target-shift',
      fields: {
        fldZSaDbGf: '2026-06-22',
        差旅人员: '李四 赵六',
        '值班人员（实际）程序修改': '张三',
        __systemLeaveApprovalVerified: true,
        ...approval,
      },
    }]);
    service.syncLocalDutyStaffActual = jest.fn(async () => undefined);
    return service;
  }

  it.each([
    ['revoke', { __systemApprovedTravelStaff: ['李四'] }, '请从原审批单调整'],
    ['adjust', { __systemApprovedTravelStaff: ['李四'] }, '请从原审批单调整'],
    ['revoke', { __systemLeaveApprovalVerified: false }, '审批暂未核验'],
  ] as const)('guards %s against unverified or workflow-owned travel', async (action, approval, message) => {
    const service = createManualTravelService(approval);
    const request = { staffName: '李四', recordIds: ['target-shift'] };
    const result = action === 'adjust'
      ? service.adjustTravelStaff({
          ...request,
          originalStartDate: '2026-06-22',
          originalEndDate: '2026-06-23',
          startDate: '2026-06-23',
          endDate: '2026-06-23',
        })
      : service.revokeTravelStaff({ ...request, startDate: '2026-06-22', endDate: '2026-06-22' });

    await expect(result).rejects.toThrow(message);
    expect(service.updateScheduleTextFields).not.toHaveBeenCalled();
  });

  it.each([
    [[], '张三 李四'],
    [['李四'], '张三'],
  ])('restores only staff without an overlapping approval after manual travel is revoked', async (approvedLeave, expectedActual) => {
    const service = createManualTravelService({ __systemApprovedLeaveStaff: approvedLeave });

    await expect(service.revokeTravelStaff({
      staffName: '李四',
      recordIds: ['target-shift'],
      startDate: '2026-06-22',
      endDate: '2026-06-22',
    })).resolves.toMatchObject({ success: true, updated: 1 });

    expect(service.updateScheduleTextFields).toHaveBeenCalledWith('target-shift', [
      { field: expect.objectContaining({ field_name: '差旅人员' }), value: '赵六' },
      { field: expect.objectContaining({ field_name: '值班人员（实际）程序修改' }), value: expectedActual },
    ], 'tenant-token');
  });

  it('preserves travel metadata inferred from record fields when the remote field list is unavailable', async () => {
    const service = createService();
    const fetchWithFallback = (DutyScheduleService.prototype as any)
      .fetchScheduleFieldMetasWithFallback;
    service.fetchScheduleFieldMetasWithFallback =
      fetchWithFallback.bind(service);
    service.fetchScheduleFieldMetas = jest
      .fn()
      .mockRejectedValue(new Error('field metadata timeout'));

    const fields = await service.fetchScheduleFieldMetasWithFallback([
      {
        record_id: 'schedule-record',
        fields: {
          '人员（文本）': '张三 李四',
          '值班人员（实际）程序修改': '张三 李四',
          值班人员程序修改: '旧别名内容',
          差旅人员: '',
        },
      },
    ]);

    expect(fields).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          field_id: '差旅人员',
          field_name: '差旅人员',
        }),
      ]),
    );
    expect(
      fields.filter((field: { field_name: string }) =>
        ['值班人员（实际）程序修改', '值班人员程序修改'].includes(
          field.field_name,
        ),
      ),
    ).toHaveLength(1);
    expect(
      fields.filter(
        (field: { field_name: string }) => field.field_name === '人员（文本）',
      ),
    ).toHaveLength(1);
  });

  it('reads the target record directly before applying a staff adjustment', async () => {
    const service = createService();
    const writableField = {
      field_id: 'fldProgram',
      field_name: '值班人员（实际）程序修改',
      type: 1,
    };
    service.fetchScheduleFieldMetasWithFallback = jest.fn(async () => [
      writableField,
    ]);
    service.fetchFeishuScheduleRecords = jest.fn(async () => {
      throw new Error('staff adjustment must not read the full schedule table');
    });
    service.fetchBitableRecordById = jest.fn(async () => ({
      record_id: 'recvneQw4pXQGk',
      fields: {
        [writableField.field_name]: '周庆庆 江亮',
      },
    }));
    service.updateScheduleTextField = jest.fn(async () => undefined);
    service.syncLocalDutyStaffActual = jest.fn(async () => undefined);

    await service.updateDutyStaffAdjustment({
      recordId: 'recvneQw4pXQGk',
      targetName: '江亮',
      replacementName: '施海伟',
    });

    expect(service.fetchBitableRecordById).toHaveBeenCalledWith(
      'scheduleApp',
      'scheduleTable',
      '值班排班',
      'recvneQw4pXQGk',
      'tenant-token',
    );
    expect(service.fetchFeishuScheduleRecords).not.toHaveBeenCalled();
    expect(service.updateScheduleTextField).toHaveBeenCalledWith(
      'recvneQw4pXQGk',
      writableField,
      '周庆庆 施海伟',
      'tenant-token',
    );
    expect(invalidateBitableRecordCache).toHaveBeenCalledWith({
      appToken: 'scheduleApp',
      tableId: 'scheduleTable',
      deletePersisted: true,
    });
  });

  it('marks resigned personnel and removes the name from future program-modified schedule rows', async () => {
    const service = createService();
    service.fetchFeishuScheduleRecords = jest.fn(async () => [
      {
        record_id: 'before-date',
        fields: {
          排班日期: '2026-07-07',
          '值班人员（实际）程序修改': '张三 李四',
        },
      },
      {
        record_id: 'future-program',
        fields: {
          排班日期: '2026-07-08',
          '值班人员（实际）程序修改': '张三 李四',
        },
      },
      {
        record_id: 'future-fallback',
        fields: {
          排班日期: '2026-07-09',
          '值班人员（实际）程序修改': '李四 张三',
        },
      },
      {
        record_id: 'future-other',
        fields: {
          排班日期: '2026-07-10',
          '值班人员（实际）程序修改': '王五 李四',
        },
      },
    ]);
    (fetchBitableRecords as jest.Mock).mockResolvedValueOnce([
      {
        record_id: 'person-rec',
        fields: {
          姓名: '张三',
          员工姓名: [{ name: '张三' }],
        },
      },
    ]);

    const result = await service.createPersonnelMovement({
      staffName: '张三',
      movementType: '离职',
      movementDate: '2026-07-08',
    });

    expect(result).toMatchObject({
      success: true,
      staffName: '张三',
      movementType: '离职',
      movementDate: '2026-07-08',
      personnelUpdated: true,
      total: 2,
      updated: 2,
      failed: 0,
    });
    expect(service.updateBitableRecordFields).toHaveBeenCalledWith(
      'personApp',
      'personTable',
      '在职人员',
      'person-rec',
      { '离职/异动情况': true },
      'tenant-token',
    );
    expect(service.updateScheduleTextFields).toHaveBeenCalledTimes(2);
    expect(service.updateScheduleTextFields).toHaveBeenCalledWith(
      'future-program',
      [
        {
          field: {
            field_id: 'fldProgram',
            field_name: '值班人员（实际）程序修改',
            type: 1,
          },
          value: '李四',
        },
      ],
      'tenant-token',
    );
    expect(service.updateScheduleTextFields).toHaveBeenCalledWith(
      'future-fallback',
      [
        {
          field: {
            field_id: 'fldProgram',
            field_name: '值班人员（实际）程序修改',
            type: 1,
          },
          value: '李四',
        },
      ],
      'tenant-token',
    );
  });

  it('does not update the personnel table for non-resignation movements', async () => {
    const service = createService();
    service.fetchFeishuScheduleRecords = jest.fn(async () => [
      {
        record_id: 'future-program',
        fields: {
          排班日期: '2026-07-08',
          '值班人员（实际）程序修改': '张三 李四',
        },
      },
    ]);

    const result = await service.createPersonnelMovement({
      staffName: '张三',
      movementType: '异动',
      movementDate: '2026-07-08',
    });

    expect(result).toMatchObject({
      success: true,
      personnelUpdated: false,
      total: 1,
      updated: 1,
    });
    expect(service.updateBitableRecordFields).not.toHaveBeenCalled();
    expect(service.updateScheduleTextFields).toHaveBeenCalledWith(
      'future-program',
      expect.any(Array),
      'tenant-token',
    );
  });

  it('refreshes program-modified duty staff for the requested window with leave substitutes and travel removed', async () => {
    const service = createService();
    service.fetchFeishuScheduleRecords = jest.fn(async () => [
      {
        record_id: 'outside-window',
        fields: {
          fldZSaDbGf: '2026-06-21',
          fldJi5bxBG: '张三 李四',
          '值班人员（实际）程序修改': '旧值',
        },
      },
      {
        record_id: 'target-row',
        fields: {
          fldZSaDbGf: '2026-06-22',
          fldJi5bxBG: '张三 李四 赵六',
          fld4xMPICY: '张三',
          fldZnstUS3: '王五',
          __systemLeaveApprovalVerified: true,
          __systemApprovedLeaveStaff: '张三',
          __systemApprovedSubstituteStaff: '王五',
          __systemApprovedTravelStaff: ['赵六'],
          差旅人员: '李四',
          '值班人员（实际）程序修改': '张三 李四 赵六',
        },
      },
    ]);

    const result = await service.refreshProgramModifiedDutyStaffFromRules({
      source: 'manual-sync',
      startDate: '2026-06-22',
      endDate: '2026-07-22',
    });

    expect(result).toMatchObject({
      success: true,
      source: 'manual-sync',
      startDate: '2026-06-22',
      endDate: '2026-07-22',
      scanned: 2,
      total: 1,
      updated: 1,
      skipped: 0,
      failed: 0,
    });
    expect(service.batchUpdateScheduleTextField).toHaveBeenCalledTimes(1);
    expect(service.batchUpdateScheduleTextField).toHaveBeenCalledWith(
      [{
        record_id: 'target-row',
        fields: { '值班人员（实际）程序修改': '王五' },
      }],
      'scheduleApp',
      'scheduleTable',
      'tenant-token',
    );
  });

  it('removes leave staff from program-modified duty staff when no substitute is provided', async () => {
    const service = createService();
    service.fetchFeishuScheduleRecords = jest.fn(async () => [
      {
        record_id: 'leave-without-substitute',
        fields: {
          fldZSaDbGf: '2026-07-03',
          fldJi5bxBG: '张三 李四',
          fld4xMPICY: '张三',
          __systemLeaveApprovalVerified: true,
          __systemApprovedLeaveStaff: '张三',
          __systemApprovedSubstituteStaff: [],
          '值班人员（实际）程序修改': '张三 李四',
        },
      },
    ]);

    const result = await service.refreshProgramModifiedDutyStaffFromRules({
      source: 'manual-sync',
      startDate: '2026-06-22',
      endDate: '2026-07-22',
    });

    expect(result).toMatchObject({
      success: true,
      total: 1,
      updated: 1,
      skipped: 0,
      failed: 0,
    });
    expect(service.batchUpdateScheduleTextField).toHaveBeenCalledTimes(1);
    expect(service.batchUpdateScheduleTextField).toHaveBeenCalledWith(
      [{
        record_id: 'leave-without-substitute',
        fields: { '值班人员（实际）程序修改': '李四' },
      }],
      'scheduleApp',
      'scheduleTable',
      'tenant-token',
    );
  });

  it('keeps the approved travel substitute on the correct schedule row on refresh', async () => {
    const service = createService();
    service.fetchFeishuScheduleRecords = jest.fn(async () => [{
      record_id: 'leave-and-travel',
      fields: {
        fldZSaDbGf: '2026-07-03',
        fldJi5bxBG: '张三 李四 赵六',
        fld4xMPICY: '张三',
        __systemLeaveApprovalVerified: true,
        __systemApprovedLeaveStaff: ['张三'],
        __systemApprovedTravelStaff: ['李四'],
        __systemApprovedSubstituteStaff: ['王五'],
        __systemApprovedLeaveAssignments: [
          { requestRecordId: 'leave', leaveStaffName: '张三', substituteStaff: [] },
          { requestRecordId: 'travel', leaveStaffName: '李四', substituteStaff: ['王五'], isBusinessTravel: true },
        ],
        '值班人员（实际）程序修改': '张三 李四 赵六',
      },
    }]);

    await service.refreshProgramModifiedDutyStaffFromRules({
      source: 'manual-sync',
      startDate: '2026-07-03',
      endDate: '2026-07-03',
    });

    expect(service.batchUpdateScheduleTextField).toHaveBeenCalledWith([
      { record_id: 'leave-and-travel', fields: { '值班人员（实际）程序修改': '赵六 王五' } },
    ], 'scheduleApp', 'scheduleTable', 'tenant-token');
  });

  it('preserves a directly edited actual roster when there is no verified rule changing it', async () => {
    const service = createService();
    service.syncLocalDutyStaffActual = jest.fn(async () => undefined);
    service.fetchFeishuScheduleRecords = jest.fn(async () => [
      {
        record_id: 'manually-adjusted',
        fields: {
          fldZSaDbGf: '2026-07-14',
          fldJi5bxBG: '张三',
          '值班人员（实际）程序修改': '江亮',
        },
      },
    ]);

    const result = await service.refreshProgramModifiedDutyStaffFromRules({
      source: 'manual-sync',
      startDate: '2026-07-14',
      endDate: '2026-07-17',
    });

    expect(result).toMatchObject({
      success: true,
      total: 1,
      updated: 0,
      skipped: 1,
      failed: 0,
    });
    expect(service.batchUpdateScheduleTextField).not.toHaveBeenCalled();
    expect(rosterLedger['manually-adjusted'].settled?.actualStaff).toEqual(['江亮']);
  });

  it('preserves a long-white adjustment after a verified overnight substitution, including the next-day refresh', async () => {
    const service = createService();
    const longWhiteFields = {
      fldnP4gXMn: 'building_b', fldE9Gwnk7: 'long_white', fldqPpOgW5: 'long_white',
      fldJi5bxBG: '替班甲 长白乙 差旅丙',
    };
    service.fetchFeishuScheduleRecords = jest.fn(async () => [
      { record_id: 'night', fields: {
        fldZSaDbGf: '2026-12-22', fldnP4gXMn: 'building_b', fldE9Gwnk7: 'shift_a', fldqPpOgW5: 'night',
        fldJi5bxBG: '值班甲 请假乙', fld4xMPICY: '请假乙', fldZnstUS3: '替班甲',
        __systemLeaveApprovalVerified: true, __systemApprovedLeaveStaff: ['请假乙'],
        __systemApprovedSubstituteStaff: ['替班甲'],
        '值班人员（实际）程序修改': '值班甲 替班甲',
      } },
      { record_id: 'long-white-service-date', fields: {
        ...longWhiteFields, fldZSaDbGf: '2026-12-22', '值班人员（实际）程序修改': '长白乙 差旅丙',
      } },
      { record_id: 'long-white-rollover', fields: {
        ...longWhiteFields, fldZSaDbGf: '2026-12-23', '值班人员（实际）程序修改': '长白乙 差旅丙', 差旅人员: '差旅丙',
      } },
    ]);

    await expect(service.refreshProgramModifiedDutyStaffFromRules({
      source: 'manual-sync', startDate: '2026-12-23', endDate: '2026-12-23',
    })).resolves.toMatchObject({ success: true, total: 1, updated: 1, skipped: 0 });
    expect(service.batchUpdateScheduleTextField).toHaveBeenCalledWith([
      { record_id: 'long-white-rollover', fields: { '值班人员（实际）程序修改': '长白乙' } },
    ], 'scheduleApp', 'scheduleTable', 'tenant-token');
  });

  it('leaves an already-correct rule result in Feishu untouched', async () => {
    const service = createService();
    jest.mocked(invalidateBitableRecordCache).mockClear();
    service.fetchFeishuScheduleRecords = jest.fn(async () => [{
      record_id: 'unchanged', fields: {
        fldZSaDbGf: '2026-07-14', fldJi5bxBG: '张三 李四',
        fld4xMPICY: '张三', fldZnstUS3: '王五',
        __systemLeaveApprovalVerified: true, __systemApprovedLeaveStaff: ['张三'],
        __systemApprovedSubstituteStaff: ['王五'],
        '值班人员（实际）程序修改': '王五 李四',
      },
    }]);
    await expect(service.refreshProgramModifiedDutyStaffFromRules({
      source: 'manual-sync', startDate: '2026-07-14', endDate: '2026-07-17',
    })).resolves.toMatchObject({ success: true, total: 1, updated: 0, skipped: 1 });
    expect(service.batchUpdateScheduleTextField).not.toHaveBeenCalled();
    expect(service.getFeishuTenantAccessToken).not.toHaveBeenCalled();
    expect(invalidateBitableRecordCache).not.toHaveBeenCalled();
  });

  it('checks the source before writing and invalidates after an uncertain Feishu write', async () => {
    const service = createService();
    jest.mocked(invalidateBitableRecordCache).mockClear();
    const records = [{ record_id: 'changed', fields: {
      fldZSaDbGf: '2026-07-14', fldJi5bxBG: '张三', '值班人员（实际）程序修改': '张三 人工甲',
      '请假人员（请假表）': '张三', __systemLeaveApprovalVerified: true,
      __systemApprovedLeaveStaff: ['张三'],
    } }];
    jest.mocked(fetchBitableRecordsByIds).mockResolvedValue(records);
    const window = { startDate: '2026-07-14', endDate: '2026-07-17' };
    await expect(service.refreshProgramModifiedDutyStaffRecords(records, window, async () => {
      throw Error('排班来源已变化');
    })).rejects.toThrow('排班来源已变化');
    expect(service.batchUpdateScheduleTextField).not.toHaveBeenCalled();
    expect(invalidateBitableRecordCache).not.toHaveBeenCalled();

    service.batchUpdateScheduleTextField.mockRejectedValueOnce(Error('Feishu timeout'));
    await expect(service.refreshProgramModifiedDutyStaffRecords(records, window)).rejects.toThrow('Feishu timeout');
    expect(service.batchUpdateScheduleTextField).toHaveBeenCalledTimes(1);
    expect(invalidateBitableRecordCache).toHaveBeenCalledWith({ appToken: 'scheduleApp', tableId: 'scheduleTable', deletePersisted: true });
    expect(rosterLedger.changed.pending?.next.actualStaff).toEqual(['人工甲']);

    // A later read proves the timeout hid a committed write. It is recovered
    // without reverting the user's additional change.
    records[0].fields['值班人员（实际）程序修改'] = '人工甲 人工乙';
    await expect(service.refreshProgramModifiedDutyStaffRecords(records, window)).resolves.toMatchObject({ failed: 0 });
    expect(service.batchUpdateScheduleTextField).toHaveBeenCalledTimes(1);
    expect(rosterLedger.changed.settled?.actualStaff).toEqual(['人工甲', '人工乙']);
  });

  it('keeps the latest Feishu actual roster if a user edits it while the rule refresh is running', async () => {
    const service = createService();
    const before = { record_id: 'race', fields: {
      fldZSaDbGf: '2026-12-23', fldJi5bxBG: '张三 李四',
      '值班人员（实际）程序修改': '张三 李四', '请假人员（请假表）': '张三',
      __systemLeaveApprovalVerified: true, __systemApprovedLeaveStaff: ['张三'],
    } };
    service.fetchFeishuScheduleRecords = jest.fn(async () => [before]);
    jest.mocked(fetchBitableRecordsByIds).mockResolvedValue([{
      ...before, fields: { ...before.fields, '值班人员（实际）程序修改': '张三 新人工人员' },
    }]);
    await expect(service.refreshProgramModifiedDutyStaffFromRules({
      startDate: '2026-12-23', endDate: '2026-12-23',
    })).resolves.toMatchObject({ success: false, updated: 0, failed: 1 });
    expect(service.batchUpdateScheduleTextField).not.toHaveBeenCalled();
    expect(rosterLedger.race).toBeUndefined();
  });
});
