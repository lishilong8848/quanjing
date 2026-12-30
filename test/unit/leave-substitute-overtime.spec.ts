import { LeaveSubstituteOvertimeService } from '../../server/modules/leave-workflow/leave-substitute-overtime.service';
import { LeaveWorkflowService } from '../../server/modules/leave-workflow/leave-workflow.service';
import type { LeaveWorkflowApplicationEntry, LeaveWorkflowTaskEntry } from '../../server/modules/leave-workflow/leave-workflow.store';
import type { OvertimeBitableRecord } from '../../server/modules/overtime-workflow/overtime-workflow.gateway';
import { OvertimeWorkflowService } from '../../server/modules/overtime-workflow/overtime-workflow.service';

const date = '2026-11-17';
const at = (hour: number) => Date.parse(`${date}T${String(hour).padStart(2, '0')}:00:00+08:00`);
const shift = (openId = 'ou_sub') => ({
  substituteOpenId: openId, substituteName: openId === 'ou_sub' ? '替班甲' : '替班乙',
  startAt: new Date(at(9)).toISOString(), endAt: new Date(at(21)).toISOString(),
});

function application(revision = 1, openId = 'ou_sub') {
  return {
    recordId: 'recLeave', status: 'approved',
    snapshot: { ...shift(openId), assignmentRevision: revision, shiftAssignments: [shift(openId)] },
  } as unknown as LeaveWorkflowApplicationEntry;
}

function fixture() {
  const rows: OvertimeBitableRecord[] = [];
  const bitable = {
    readSubstituteOvertimePersonnel: jest.fn().mockResolvedValue([
      { openId: 'ou_sub', name: '替班甲', buildings: ['A楼'], shift: '长白', position: '值班员' },
      { openId: 'ou_next', name: '替班乙', buildings: ['A楼'], shift: '长白', position: '值班员' },
    ]),
    getCachedLeaveRequestImpactSchedules: jest.fn().mockResolvedValue(
      ['2026-11-16', date].map(scheduleDate => ({ scheduleDate, dutyStaffActual: [], recordId: 'recSchedule' })),
    ),
  };
  const leave = { readLeaveRecordIfExists: jest.fn().mockResolvedValue({
    fields: { 请假工作流状态: '已审批', 休假开始时间: at(9), 休假结束时间: at(21) },
  }) };
  const overtime = {
    readSubstitutionOvertimeRecords: jest.fn(async () => structuredClone(rows)),
    createSubstitutionOvertimeRecord: jest.fn(async (fields: Record<string, unknown>) => {
      const recordId = `recAuto${rows.length + 1}`;
      rows.push({ recordId, fields });
      return recordId;
    }),
    readOvertimeRecord: jest.fn(async (recordId: string) => rows.find(row => row.recordId === recordId)),
    updateOvertimeRecord: jest.fn(async (recordId: string, fields: Record<string, unknown>) => {
      const row = rows.find(entry => entry.recordId === recordId);
      if (row) Object.assign(row.fields, fields);
    }),
  };
  const workflow = {
    isEnabled: jest.fn().mockReturnValue(true),
    acceptSubstitutionApplication: jest.fn(),
    retireSubstitutionApplication: jest.fn(async (recordId: string, _key: string) => {
      const row = rows.find(entry => entry.recordId === recordId);
      if (row) row.fields.加班工作流状态 = '已驳回';
    }),
  };
  const store = { listApplications: jest.fn(async () => rows.map(row => ({
    clientMutationId: row.fields.请求唯一ID,
  }))) };
  const service = new LeaveSubstituteOvertimeService(bitable as never, leave as never, overtime as never, workflow as never, store as never);
  return { service, rows, bitable, leave, overtime, workflow, store };
}

describe('缺岗替班人员直接填入排班底表', () => {
  const now = new Date('2026-11-30T15:59:59Z');
  function vacancy() {
    const f = fixture();
    const source = { recordId: 'recDuty', scheduleDate: date, team: 'B班', shift: '白', building: 'A楼', names: ['替班甲'] };
    const list = jest.fn(async (_start: string, _end: string, ids?: string[]) =>
      !ids && !source.names.length ? [] : [structuredClone(source)]);
    Object.assign(f.bitable, { readVacancyOvertimeRoster: list });
    f.bitable.getCachedLeaveRequestImpactSchedules.mockResolvedValue(['2026-11-16',date,'2026-11-18'].map(scheduleDate =>
      ({ scheduleDate, dutyStaffActual: [], recordId: 'recSchedule' })));
    f.bitable.readSubstituteOvertimePersonnel.mockResolvedValue([
      { openId: 'ou_sub', name: '替班甲', buildings: ['A'], shift: 'C班', position: '值班员' },
      { openId: 'ou_next', name: '替班乙', buildings: ['C'], shift: 'A班', position: '值班长' },
      { openId: 'ou_long', name: '长白甲', buildings: ['A'], shift: '长白', position: '主管' },
    ]);
    const ledger: any[] = [];
    f.store.listApplications.mockImplementation(async () => structuredClone(ledger));
    f.workflow.acceptSubstitutionApplication.mockImplementation(async (clientMutationId, snapshot) => {
      ledger.push({ clientMutationId, snapshot, phase: 'approval_pending' });
    });
    f.workflow.retireSubstitutionApplication.mockImplementation(async (id, key) => {
      f.rows.splice(f.rows.findIndex(item => item.recordId === id), 1);
      ledger.find(item => item.clientMutationId === key).phase = 'source_deleted';
    });
    return { ...f, source, list, ledger, run: () => f.service.reconcileVacancies(now, true) };
  }

  it('本月白班扣除午休，重复轮询不再申请，换人和清空只撤回本排班的自动申请', async () => {
    const { run, list, source, rows, workflow } = vacancy();
    await run();
    expect(list).toHaveBeenCalledWith('2026-11-01', '2026-11-30');
    expect(rows[0].fields).toMatchObject({ 加班时长: 8, 加班人员姓名: '替班甲', 加班原因: '缺岗替班自动申请' });
    const original = rows[0].fields.请求唯一ID;
    await run();
    expect(workflow.acceptSubstitutionApplication).toHaveBeenCalledTimes(1);
    source.names = ['替班乙'];
    await run();
    expect(workflow.retireSubstitutionApplication).toHaveBeenCalledWith('recAuto1', original);
    expect(rows.map(r => r.fields.加班人员姓名)).toEqual(['替班乙']);
    source.names = ['替班甲'];
    await run();
    expect(rows[0].fields.请求唯一ID).not.toEqual(original);
    source.names = [];
    await run();
    expect(rows).toHaveLength(0);
    expect(workflow.acceptSubstitutionApplication).toHaveBeenCalledTimes(3);
  });

  it('夜班跨日按15小时送审，长白、110站和以前月份不生成', async () => {
    const { run, source, rows } = vacancy();
    source.shift = '夜';
    source.building = '110站';
    await run();
    source.building = 'A楼';
    source.scheduleDate = '2026-10-31';
    await run();
    source.scheduleDate = date;
    source.names = ['长白甲'];
    await run();
    expect(rows).toHaveLength(0);
    source.names = ['长白甲', '替班乙'];
    await run();
    expect(rows.map(row => row.fields)).toEqual([expect.objectContaining({
      加班时长: 15, 加班人员姓名: '替班乙', 加班开始时间: at(18), 加班结束时间: at(9) + 86400000,
    })]);
  });

  it('清空已确认的替班人员时保留审批结果，标记人工核对且不重复写入', async () => {
    const { run, source, ledger, rows, workflow, overtime } = vacancy();
    await run();
    ledger[0].phase = 'confirmed';
    rows[0].fields.加班工作流状态 = '已确认';
    source.names = [];
    await run();
    await run();
    expect(rows[0].fields.加班工作流错误).toContain('人工核对');
    expect(overtime.updateOvertimeRecord).toHaveBeenCalledTimes(1);
    expect(workflow.retireSubstitutionApplication).not.toHaveBeenCalled();
  });

  it('手工记录已覆盖或写入前名单已变动时不创建也不撤回', async () => {
    const { run, source, rows, workflow, list, overtime } = vacancy();
    rows.push({ recordId: 'recManual', fields: { 加班人员: [{ id: 'ou_sub' }], 加班开始时间: at(9),
      加班结束时间: at(18), 加班工作流状态: '已审批', 请求唯一ID: 'manual' } });
    await run();
    source.names = ['替班乙'];
    list.mockResolvedValueOnce([structuredClone(source)]).mockResolvedValueOnce([{ ...source, names: [] }]);
    await run();
    expect(overtime.createSubstitutionOvertimeRecord).not.toHaveBeenCalled();
    expect(workflow.retireSubstitutionApplication).not.toHaveBeenCalled();
  });
});

describe('leave substitution generates pending overtime applications', () => {
  it('overlaps reads and verifies the source again before creating overtime', async () => {
    const { service, bitable, leave, overtime } = fixture();
    let notifyOvertimeRead!: () => void;
    let resolveOvertimeRead!: (rows: OvertimeBitableRecord[]) => void;
    const overtimeStarted = new Promise<void>((resolve) => { notifyOvertimeRead = resolve; });
    const overtimePending = new Promise<OvertimeBitableRecord[]>((resolve) => { resolveOvertimeRead = resolve; });
    overtime.readSubstitutionOvertimeRecords.mockImplementationOnce(() => {
      notifyOvertimeRead();
      return overtimePending;
    });

    const sync = service.sync(application(), 1);
    await overtimeStarted;
    try {
      expect(bitable.readSubstituteOvertimePersonnel).toHaveBeenCalledTimes(1);
      expect(bitable.getCachedLeaveRequestImpactSchedules).toHaveBeenCalledTimes(1);
      expect(leave.readLeaveRecordIfExists).toHaveBeenCalledTimes(1);
      expect(overtime.createSubstitutionOvertimeRecord).not.toHaveBeenCalled();
    } finally {
      resolveOvertimeRead([]);
      await sync;
    }
    expect(leave.readLeaveRecordIfExists).toHaveBeenCalledTimes(2);
    expect(overtime.createSubstitutionOvertimeRecord).toHaveBeenCalledTimes(1);
  });

  it('creates a separate pending application for each independently assigned substitute', async () => {
    const { service, rows, workflow } = fixture();
    const leave = application();
    leave.snapshot.shiftAssignments = [
      { ...shift('ou_sub'), endAt: new Date(at(19)).toISOString() },
      { ...shift('ou_next'), startAt: new Date(at(19)).toISOString() },
    ] as typeof leave.snapshot.shiftAssignments;
    await service.sync(leave, 1);
    await service.sync(leave, 1);
    expect(rows.map(({ fields }) => [fields.加班人员, fields.加班开始时间, fields.加班结束时间, fields.加班时长])).toEqual([
      [[{ id: 'ou_sub' }], at(18), at(19), 1],
      [[{ id: 'ou_next' }], at(19), at(21), 2],
    ]);
    expect(workflow.acceptSubstitutionApplication.mock.calls.map(([, snapshot]) => snapshot.applicantOpenId))
      .toEqual(['ou_sub', 'ou_next', 'ou_sub', 'ou_next']);
  });

  it('subtracts the substitute’s normal hours and existing applications, and reuses the written record on retry', async () => {
    const { service, rows, overtime, workflow, bitable } = fixture();
    rows.push({ recordId: 'recManual', fields: {
      加班人员: [{ id: 'ou_sub' }], 加班人员姓名: '替班甲',
      加班工作流状态: '待路由', 加班开始时间: at(18), 加班结束时间: at(19),
    } });
    await service.sync(application(), 1);
    await service.sync(application(), 1);
    expect(overtime.createSubstitutionOvertimeRecord).toHaveBeenCalledTimes(1);
    expect(rows[1].fields).toMatchObject({ 加班开始时间: at(19), 加班结束时间: at(21), 加班时长: 2 });
    expect(workflow.acceptSubstitutionApplication.mock.calls[0][1]).toMatchObject({ applicantOpenId: 'ou_sub', plannedHours: 2 });
    expect(bitable.getCachedLeaveRequestImpactSchedules).toHaveBeenCalledWith('2026-11-16', date, expect.objectContaining({ originalOnly: true }));
  });

  it('retires the old generated application on reassignment and does not retire an unrelated manual row', async () => {
    const { service, overtime, workflow, rows, leave } = fixture();
    await service.sync(application(), 1);
    const old = rows[0];
    await service.sync(application(2, 'ou_next'), 2);
    expect(workflow.retireSubstitutionApplication).toHaveBeenCalledWith(old.recordId, old.fields.请求唯一ID);
    expect(overtime.createSubstitutionOvertimeRecord).toHaveBeenCalledTimes(2);
    expect(rows[1].fields.加班人员).toEqual([{ id: 'ou_next' }]);
    leave.readLeaveRecordIfExists.mockResolvedValueOnce(null);
    await service.reconcileChangedSources([application(2, 'ou_next')], async () => application(2, 'ou_next'));
    expect(workflow.retireSubstitutionApplication).toHaveBeenLastCalledWith(rows[1].recordId, rows[1].fields.请求唯一ID);
  });

  it('reconciles an explicitly withdrawn leave without recreating its overtime on retry', async () => {
    const { service, overtime, workflow, rows, leave } = fixture();
    const approved = application();
    await service.sync(approved, 1);
    rows.push({ recordId: 'recManual', fields: { 请求唯一ID: 'overtime-manual-fixture', 加班工作流状态: '待路由' } });
    leave.readLeaveRecordIfExists.mockResolvedValue({
      fields: { 请假工作流状态: '已撤销', 休假开始时间: at(9), 休假结束时间: at(21) },
    });
    await service.reconcileChangedSources([approved], async () => approved);
    await service.reconcileChangedSources([approved], async () => approved);
    expect(workflow.retireSubstitutionApplication).toHaveBeenCalledTimes(1);
    expect(workflow.retireSubstitutionApplication).toHaveBeenCalledWith(rows[0].recordId, rows[0].fields.请求唯一ID);
    expect(overtime.createSubstitutionOvertimeRecord).toHaveBeenCalledTimes(1);
    expect(rows[1].fields.加班工作流状态).toBe('待路由');
  });

  it('fails closed on incomplete original schedules and never treats a source outage as withdrawal', async () => {
    const { service, bitable, overtime, leave, workflow } = fixture();
    bitable.getCachedLeaveRequestImpactSchedules.mockResolvedValueOnce([]);
    await expect(service.sync(application(), 1)).rejects.toThrow('原始排班');
    leave.readLeaveRecordIfExists.mockRejectedValueOnce(new Error('upstream unavailable'));
    await expect(service.sync(application(), 1)).rejects.toThrow('upstream unavailable');
    expect(overtime.createSubstitutionOvertimeRecord).not.toHaveBeenCalled();
    expect(workflow.retireSubstitutionApplication).not.toHaveBeenCalled();
  });

  it('retains approved overtime for review when the leave source time changes', async () => {
    const { service, leave, rows, workflow, overtime } = fixture();
    await service.sync(application(), 1);
    rows[0].fields.加班工作流状态 = '已审批';
    leave.readLeaveRecordIfExists.mockResolvedValue({ fields: {
      请假工作流状态: '已审批', 休假开始时间: at(9), 休假结束时间: at(20),
    } });
    await service.sync(application(), 1);
    expect(workflow.retireSubstitutionApplication).not.toHaveBeenCalled();
    expect(overtime.updateOvertimeRecord).toHaveBeenCalledWith(rows[0].recordId, { 加班工作流错误: expect.stringContaining('人工核对') });
  });

  it('replaces pending overtime with the times from the newly synchronized revision', async () => {
    const { service, leave, rows, workflow, overtime } = fixture();
    const revised = application(2);
    revised.snapshot.endAt = new Date(at(20)).toISOString();
    await service.sync(application(), 1);
    leave.readLeaveRecordIfExists.mockResolvedValue({ fields: {
      请假工作流状态: '已审批', 休假开始时间: at(9), 休假结束时间: at(20),
    } });
    await service.sync(revised, 2);
    await service.sync(revised, 2);
    expect(workflow.retireSubstitutionApplication).toHaveBeenCalledTimes(1);
    expect(overtime.createSubstitutionOvertimeRecord).toHaveBeenCalledTimes(2);
    expect(rows[1].fields).toMatchObject({ 加班开始时间: at(18), 加班结束时间: at(20), 加班时长: 2 });
  });

  it('creates only the uncovered extension when a previously approved time is extended', async () => {
    const { service, leave, rows, workflow } = fixture();
    await service.sync(application(), 1);
    rows[0].fields.加班工作流状态 = '已审批';
    const revised = application(2);
    revised.snapshot.endAt = new Date(at(22)).toISOString();
    revised.snapshot.shiftAssignments![0].endAt = revised.snapshot.endAt;
    leave.readLeaveRecordIfExists.mockResolvedValue({ fields: {
      请假工作流状态: '已审批', 休假开始时间: at(9), 休假结束时间: at(22),
    } });
    await service.sync(revised, 2);
    expect(workflow.retireSubstitutionApplication).not.toHaveBeenCalled();
    expect(rows).toHaveLength(2);
    expect(rows[1].fields).toMatchObject({ 加班开始时间: at(21), 加班结束时间: at(22), 加班时长: 1 });
  });

  it('recovers a successful write with a lost response without creating a second application', async () => {
    const { service, rows, overtime, workflow } = fixture();
    overtime.createSubstitutionOvertimeRecord.mockImplementationOnce(async fields => {
      rows.push({ recordId: 'recLostResponse', fields });
      throw new Error('write response lost');
    });
    await expect(service.sync(application(), 1)).rejects.toThrow('write response lost');
    await service.sync(application(), 1);
    expect(overtime.createSubstitutionOvertimeRecord).toHaveBeenCalledTimes(1);
    expect(workflow.acceptSubstitutionApplication.mock.calls[0][1]).toMatchObject({ recordId: 'recLostResponse' });
  });

  it('only deletes a pending automatic row after the old approval card is retired', async () => {
    const id = 'overtime-request-leave-123-revision';
    const fields = { 请求唯一ID: id, 加班工作流状态: '待审批', 加班工作流错误: '' };
    const row = { recordId: 'recAuto', fields };
    const entry = {
      recordId: row.recordId, clientMutationId: id,
      snapshot: { recordId: row.recordId, applicantName: '替班甲', plannedStartAt: new Date(at(18)).toISOString(),
        plannedEndAt: new Date(at(21)).toISOString(), plannedHours: 3, reason: '请休假替班自动申请' },
      approvalCards: [{ messageId: 'om_approval' }], sourceDeletedCardPatches: [], managerNoticeCards: [],
      confirmationCards: [], confirmationResultCards: [],
    };
    const store = {
      getApplication: jest.fn().mockResolvedValue(entry), markSourceDeleted: jest.fn().mockResolvedValue(entry),
      markSourceDeletedCardPatched: jest.fn(), patchApplication: jest.fn(),
    };
    const gateway = {
      readOvertimeRecordIfExists: jest.fn().mockResolvedValue(row),
      deleteSubstitutionOvertimeRecord: jest.fn(),
      patchInteractiveCard: jest.fn().mockRejectedValueOnce(new Error('temporary')).mockResolvedValueOnce(undefined),
    };
    const service = new OvertimeWorkflowService(store as never, gateway as never, {} as never);
    jest.spyOn(service, 'isEnabled').mockReturnValue(true);
    await expect(service.retireSubstitutionApplication(row.recordId, id)).rejects.toThrow('旧审批卡终态尚未同步');
    expect(gateway.deleteSubstitutionOvertimeRecord).not.toHaveBeenCalled();
    await service.retireSubstitutionApplication(row.recordId, id);
    expect(gateway.deleteSubstitutionOvertimeRecord).toHaveBeenCalledWith(row.recordId);
    expect(gateway.patchInteractiveCard).toHaveBeenCalledTimes(2);
    expect(store.patchApplication).toHaveBeenCalledWith(row.recordId, { lastError: '' });
  });

  it('keeps the record if the Feishu state changes during retirement', async () => {
    const id = 'overtime-request-leave-123-revision';
    const pending = { recordId: 'recAuto', fields: { 请求唯一ID: id, 加班工作流状态: '待审批' } };
    const gateway = {
      readOvertimeRecordIfExists: jest.fn().mockResolvedValueOnce(pending)
        .mockResolvedValueOnce({ ...pending, fields: { ...pending.fields, 加班工作流状态: '已审批' } }),
      deleteSubstitutionOvertimeRecord: jest.fn(),
    };
    const service = new OvertimeWorkflowService({ getApplication: jest.fn() } as never, gateway as never, {} as never);
    jest.spyOn(service, 'isEnabled').mockReturnValue(true);
    await expect(service.retireSubstitutionApplication(pending.recordId, id)).rejects.toThrow('人工核对');
    expect(gateway.deleteSubstitutionOvertimeRecord).not.toHaveBeenCalled();
  });

  it('only queues automatic overtime after a successful approved schedule write', async () => {
    const leave = application();
    leave.snapshot.shiftAssignments![0].scheduleRecordIds = ['recSchedule'];
    const store = { getApplication: jest.fn().mockResolvedValue(leave), enqueueTask: jest.fn() };
    const sync = jest.fn().mockRejectedValueOnce(new Error('schedule unavailable')).mockResolvedValueOnce({});
    const auto = { sync: jest.fn() };
    const service = new LeaveWorkflowService(store as never, {} as never,
      { syncApprovedLeaveScheduleSnapshot: sync } as never, undefined, undefined, auto as never);
    const task = { recordId: leave.recordId, payload: { revision: 1 } } as LeaveWorkflowTaskEntry;
    await expect(service['syncApprovedLeaveSchedule'](task)).rejects.toThrow('schedule unavailable');
    expect(store.enqueueTask).not.toHaveBeenCalled();
    await service['syncApprovedLeaveSchedule'](task);
    expect(store.enqueueTask).toHaveBeenCalledWith({
      businessKey: 'leave:recLeave:substitute-overtime:1', kind: 'sync_substitute_overtime',
      recordId: 'recLeave', payload: { revision: 1 },
    });
    await service['syncSubstituteOvertime']({ ...task, payload: { revision: 0 } });
    expect(auto.sync).not.toHaveBeenCalled();
    await service['syncSubstituteOvertime'](task);
    expect(auto.sync).toHaveBeenCalledWith(leave, 1);
  });
});
