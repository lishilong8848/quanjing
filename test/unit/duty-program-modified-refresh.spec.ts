import {
  buildDutyProgramModifiedRefreshItem,
  buildDutyProgramModifiedRefreshPlan,
  reconcileDutyProgramModifiedRoster,
  type DutyProgramModifiedRosterInput,
} from '../../server/modules/duty-schedule/duty-program-modified-refresh';
import {
  lockDutyRosterRefreshLedger,
  readDutyRosterRefreshLedger,
  resolveDutyRosterRuleState,
  saveDutyRosterRefreshLedger,
} from '../../server/modules/duty-schedule/duty-program-modified-refresh-state';
import { mkdtemp, rm, rmdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

describe('duty program-modified refresh plan', () => {
  it('resets from planned staff before applying leave, vacancy, and travel rules', () => {
    expect(
      buildDutyProgramModifiedRefreshItem({
        recordId: 'rec1',
        plannedStaff: ['张三', '李四'],
        leaveStaff: ['李四'],
        substituteStaff: ['王五'],
        vacancySubstituteStaff: ['赵六'],
        travelStaff: ['张三'],
      }),
    ).toEqual({
      recordId: 'rec1',
      resetText: '张三 李四',
      finalText: '王五 赵六',
    });
  });

  it('deduplicates planned and vacancy staff names', () => {
    expect(
      buildDutyProgramModifiedRefreshItem({
        recordId: 'rec2',
        plannedStaff: ['张三', ' 张三 ', '李四'],
        leaveStaff: [],
        substituteStaff: [],
        vacancySubstituteStaff: ['李四', '王五', '王五'],
        travelStaff: [],
      }),
    ).toEqual({
      recordId: 'rec2',
      resetText: '张三 李四',
      finalText: '张三 李四 王五',
    });
  });

  it('drops leave staff without a substitute instead of restoring stale actual staff', () => {
    expect(
      buildDutyProgramModifiedRefreshItem({
        recordId: 'rec3',
        plannedStaff: ['张三', '李四'],
        leaveStaff: ['李四'],
        substituteStaff: [],
        vacancySubstituteStaff: [],
        travelStaff: [],
      }),
    ).toEqual({
      recordId: 'rec3',
      resetText: '张三 李四',
      finalText: '张三',
    });
  });
});

describe('cross-shift roster refresh', () => {
  const night: DutyProgramModifiedRosterInput = {
    recordId: 'night', scheduleDate: '2026-12-22', building: 'building_b',
    team: 'shift_a', shift: 'night',
    plannedStaff: ['甲', '乙'], actualStaff: ['甲', '丙'],
    leaveStaff: ['乙'], substituteStaff: ['丙'], vacancySubstituteStaff: [], travelStaff: [],
  };
  const longWhite = (scheduleDate: string, actualStaff: string[]): DutyProgramModifiedRosterInput => ({
    recordId: `long-white-${scheduleDate}`, scheduleDate, building: 'building_b',
    team: 'long_white', shift: 'long_white', plannedStaff: ['丙', '丁'], actualStaff,
    leaveStaff: [], substituteStaff: [], vacancySubstituteStaff: [], travelStaff: [],
  });
  const summaries = (rows: DutyProgramModifiedRosterInput[], startDate: string, endDate = startDate) =>
    buildDutyProgramModifiedRefreshPlan(rows, { startDate, endDate })
      .map(({ recordId, resetText, finalText }) => ({ recordId, resetText, finalText }));

  it('preserves a confirmed night substitute’s manual removal on both days, including when the night predates the refresh window', () => {
    const rows = [night, longWhite('2026-12-22', ['丁']), longWhite('2026-12-23', ['丁']), longWhite('2026-12-24', ['丙', '丁'])];
    expect(summaries(rows, '2026-12-22', '2026-12-24')).toEqual([
      { recordId: 'night', resetText: '甲 乙', finalText: '甲 丙' },
      { recordId: 'long-white-2026-12-22', resetText: '丙 丁', finalText: '丁' },
      { recordId: 'long-white-2026-12-23', resetText: '丙 丁', finalText: '丁' },
      { recordId: 'long-white-2026-12-24', resetText: '丙 丁', finalText: '丙 丁' },
    ]);
    expect(summaries(rows, '2026-12-23')).toEqual([
      { recordId: 'long-white-2026-12-23', resetText: '丙 丁', finalText: '丁' },
    ]);
  });

  it('gives the confirmed rotating day shift precedence over an overlapping default long-white shift', () => {
    expect(buildDutyProgramModifiedRefreshPlan([
      { ...night, shift: 'white' }, longWhite('2026-12-22', ['丙', '丁']),
    ], { startDate: '2026-12-22', endDate: '2026-12-22' })[1].finalText).toBe('丁');
  });

  it('retains explicitly worked consecutive day and night shifts when the long-white roster still includes the person', () => {
    expect(buildDutyProgramModifiedRefreshPlan([
      night, longWhite('2026-12-22', ['丙', '丁']), longWhite('2026-12-23', ['丙', '丁']),
    ], { startDate: '2026-12-22', endDate: '2026-12-23' }).slice(1).map(row => row.finalText)).toEqual(['丙 丁', '丙 丁']);
  });

  it('keeps independent manual changes while applying leave and travel rules', () => {
    const otherRules = { ...longWhite('2026-12-23', ['丙', '丁', '人工补位']), leaveStaff: ['丁'], substituteStaff: ['戊'], travelStaff: ['戊'] };
    expect(summaries([night, otherRules], '2026-12-23')).toEqual([
      { recordId: 'long-white-2026-12-23', resetText: '丙 丁', finalText: '丙 人工补位' },
    ]);
  });

  it.each(['shift_a', 'shift_b', 'shift_c', 'shift_d', 'long_white'])(
    'retains a direct actual roster edit for %s through repeated refreshes',
    team => {
      const row = {
        ...night, team, shift: team === 'long_white' ? 'long_white' : 'night',
        actualStaff: ['甲', '实际人员'], leaveStaff: [], substituteStaff: [],
      };
      const first = reconcileDutyProgramModifiedRoster(row);
      expect(first.finalText).toBe('甲 实际人员');
      const second = reconcileDutyProgramModifiedRoster({ ...row, previous: first.state });
      expect(second.finalText).toBe(first.finalText);
      expect(reconcileDutyProgramModifiedRoster({
        ...row, previous: second.state, actualStaff: [],
      }).finalText).toBe('');
    },
  );

  it('preserves a manual rotation even when the original employee team remains long-white', () => {
    const editedNight = { ...night, actualStaff: ['甲', '丙'], leaveStaff: [], substituteStaff: [] };
    expect(summaries([
      editedNight, longWhite('2026-12-22', ['丁']), longWhite('2026-12-23', ['丁']),
    ], '2026-12-22', '2026-12-23').map(row => row.finalText)).toEqual(['甲 丙', '丁', '丁']);
  });

  it('reconciles a new approval and its cancellation without restoring unrelated planned personnel', () => {
    const row = { ...night, plannedStaff: ['甲', '乙'], actualStaff: ['甲', '人工补位'], leaveStaff: [], substituteStaff: [] };
    const initial = reconcileDutyProgramModifiedRoster(row);
    const approved = reconcileDutyProgramModifiedRoster({
      ...row, previous: initial.state, leaveStaff: ['甲'], substituteStaff: ['新替班'],
    });
    expect(approved.finalText).toBe('人工补位 新替班');
    const edited = reconcileDutyProgramModifiedRoster({
      ...row, previous: approved.state, actualStaff: ['人工补位', '另一个实际人员'],
      leaveStaff: ['甲'], substituteStaff: ['新替班'],
    });
    expect(edited.finalText).toBe('人工补位 另一个实际人员');
    const canceled = reconcileDutyProgramModifiedRoster({
      ...row, actualStaff: edited.state!.actualStaff, previous: edited.state,
    });
    expect(canceled.finalText).toBe('人工补位 另一个实际人员 甲');
  });

  it('does not restore a previously manually omitted person when that person’s later leave is revoked', () => {
    const row = { ...night, actualStaff: ['甲'], leaveStaff: [], substituteStaff: [] };
    const initial = reconcileDutyProgramModifiedRoster(row);
    const approved = reconcileDutyProgramModifiedRoster({
      ...row, previous: initial.state, leaveStaff: ['乙'], substituteStaff: ['丙'],
    });
    const canceled = reconcileDutyProgramModifiedRoster({ ...row, actualStaff: approved.state!.actualStaff, previous: approved.state });
    expect(canceled.finalText).toBe('甲');
  });

  it('only undoes evidenced unapproved raw substitutions on the first refresh', () => {
    expect(reconcileDutyProgramModifiedRoster({
      ...night, plannedStaff: ['甲', '乙', '原排丙'],
      actualStaff: ['甲', '旧替班', '手工补位'],
      leaveStaff: [], substituteStaff: [],
      rawLeaveStaff: ['乙'], rawSubstituteStaff: ['旧替班'],
    }).finalText).toBe('甲 手工补位 乙');
  });

  it('keeps an already applied approved substitute manually replaced on the actual roster', () => {
    expect(reconcileDutyProgramModifiedRoster({
      ...night, actualStaff: ['甲', '新实际人员'], rawLeaveStaff: ['乙'], rawSubstituteStaff: ['丙'],
    }).finalText).toBe('甲 新实际人员');
  });

  it('updates the plan for default rosters while preserving adjusted rosters and cleared cells', () => {
    const row = { ...night, leaveStaff: [], substituteStaff: [], actualStaff: ['甲', '乙'] };
    const initial = reconcileDutyProgramModifiedRoster(row);
    expect(reconcileDutyProgramModifiedRoster({
      ...row, plannedStaff: ['甲', '新员工'], previous: initial.state,
    }).finalText).toBe('甲 新员工');
    expect(reconcileDutyProgramModifiedRoster({
      ...row, plannedStaff: ['甲', '新员工'], previous: initial.state, actualStaff: ['甲', '手工人员'],
    }).finalText).toBe('甲 手工人员');
    expect(reconcileDutyProgramModifiedRoster({
      ...row, previous: initial.state, actualStaff: undefined,
    }).finalText).toBe('');
  });

  it('recovers persisted pending rules after a restart and detects concurrent refreshes', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'duty-roster-refresh-test-'));
    const file = join(directory, 'state.json');
    try {
      const row = { ...night, actualStaff: ['甲', '乙'], leaveStaff: [], substituteStaff: [] };
      const before = reconcileDutyProgramModifiedRoster(row).state!;
      const after = reconcileDutyProgramModifiedRoster({
        ...row, previous: before, leaveStaff: ['乙'], substituteStaff: ['丙'],
      }).state!;
      const release = await lockDutyRosterRefreshLedger(file);
      try {
        await expect(lockDutyRosterRefreshLedger(file)).rejects.toThrow('正在执行');
        await saveDutyRosterRefreshLedger(file, {
          recNight: { settled: before, pending: { beforeActualStaff: before.actualStaff, next: after } },
        });
      } finally {
        await release();
      }
      const saved = await readDutyRosterRefreshLedger(file);
      expect(resolveDutyRosterRuleState(saved.recNight, row.scheduleDate, before.actualStaff)).toEqual(before);
      expect(resolveDutyRosterRuleState(saved.recNight, row.scheduleDate, after.actualStaff)).toEqual(after);
      const manuallyEdited = ['甲', '新实际人员'];
      const previous = resolveDutyRosterRuleState(saved.recNight, row.scheduleDate, manuallyEdited);
      expect(reconcileDutyProgramModifiedRoster({ ...row, actualStaff: manuallyEdited, previous,
        leaveStaff: ['乙'], substituteStaff: ['丙'],
      }).finalText).toBe('甲 新实际人员');
    } finally {
      await rm(file, { force: true });
      await rmdir(directory);
    }
  });
});
