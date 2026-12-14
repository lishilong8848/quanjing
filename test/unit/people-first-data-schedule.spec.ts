import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { runInNewContext } from 'node:vm';
import { ModuleKind, ScriptTarget, transpileModule } from 'typescript';

const source = readFileSync(resolve('client/src/pages/MonthlySchedule/index.tsx'), 'utf8');

function run(start: string, end: string, expression: string, scope: object) {
  const from = source.indexOf(start);
  const to = source.indexOf(end, from);
  expect(from).toBeGreaterThan(0);
  expect(to).toBeGreaterThan(from);
  const compiled = transpileModule(source.slice(from, to) + '\n' + expression, {
    compilerOptions: { module: ModuleKind.CommonJS, target: ScriptTarget.ES2022 },
  });
  return runInNewContext(compiled.outputText, scope);
}

it('sorts only visible schedule cells, including cross-month and cross-year shifts', () => {
  const selectedDate = new Date(2026, 11, 31);
  const schedules = ['2026-12-25', '2026-12-26', '2026-12-31', '2027-01-01', '2027-01-05', '2027-01-06']
    .map(scheduleDate => ({ scheduleDate, building: 'A', shift: 'night', dutyStaffActual: ['甲', '乙'] }));
  const orderStaffNames = jest.fn((people: string[]) => people);
  const map = run('  const visibleScheduleDates = useMemo(', '  const getEmergencyDutyByDate = useCallback(', 'scheduleIndex.byDateBuilding;', {
    selectedDate, schedules, orderStaffNames, personProfileMap: new Map(),
    resolveScheduleShift: (row: { shift: string }) => row.shift,
    splitStaffDisplayNames: (name: string) => [name],
    useMemo: (fn: () => unknown) => fn(),
    formatDateKey: (date: Date) => [date.getFullYear(), String(date.getMonth() + 1).padStart(2, '0'), String(date.getDate()).padStart(2, '0')].join('-'),
  });
  expect([...map.keys()]).toEqual(['2026-12-26|A', '2026-12-31|A', '2027-01-01|A', '2027-01-05|A']);
  expect(map.get('2027-01-01|A').shiftInfo[0].person).toBe('甲, 乙');
  expect(orderStaffNames).toHaveBeenCalledTimes(4);
  expect(schedules).toHaveLength(6);
});

it('checks pending local uploads within the first second without speeding up missing-task retries', async () => {
  const delays: number[] = [];
  const pending = { success: true, task: { status: 'pending' } };
  const done = { success: true, task: { status: 'completed' } };
  const getChangeRequestSyncTaskStatus = jest.fn().mockResolvedValueOnce(pending).mockResolvedValueOnce(pending).mockResolvedValueOnce(done)
    .mockResolvedValueOnce({ success: false }).mockResolvedValueOnce(done);
  const monitor = run('const CHANGE_REQUEST_SYNC_POLL_INTERVAL_MS', 'interface ChangeRequestDialogHandle', 'monitorChangeRequestSyncTask;', {
    getChangeRequestSyncTaskStatus,
    window: { setTimeout: (complete: () => void, delay: number) => { delays.push(delay); complete(); } },
  });
  await expect(monitor('isolated', () => true)).resolves.toBe(done.task);
  expect(delays[0] + delays[1]).toBeLessThan(1000);
  await expect(monitor('isolated', () => true)).resolves.toBe(done.task);
  expect(delays[2]).toBeGreaterThanOrEqual(1000);
});

it('waits for the saved record but not the follow-up refresh and never marks an unknown response successful', async () => {
  let release!: () => void;
  const refresh = new Promise<void>(resolve => { release = resolve; });
  const handler = {
    additionalMatterContent: '隔离测试', additionalMatterDate: '2026-12-01', additionalMatterMode: 'focus',
    additionalMatterSubmitting: false, canCreateAdditionalMatter: true,
    createAdditionalMatter: jest.fn().mockResolvedValueOnce({ success: true, type: 'focus', date: '2026-12-01', recordId: 'recFixture' })
      .mockResolvedValueOnce({ success: false }),
    toast: { success: jest.fn(), loading: jest.fn(), error: jest.fn() },
    setAdditionalMatterContent: jest.fn(), setAdditionalMatterDialogOpen: jest.fn(), setAdditionalMatterSubmitting: jest.fn(),
    notifyTodayFocusChecklistRefresh: jest.fn(), getTodayFocusChecklist: jest.fn(() => refresh),
    useCallback: (fn: unknown) => fn,
  };
  const submit = run('  const handleSubmitAdditionalMatter = useCallback(', '  const handleAddSealingRegistrationRow', 'handleSubmitAdditionalMatter;', handler);
  const write = submit();
  expect(handler.toast.success).not.toHaveBeenCalled();
  await write;
  expect(handler.toast.success).toHaveBeenCalledTimes(1);
  expect(handler.getTodayFocusChecklist).toHaveBeenCalledTimes(1);
  expect(handler.notifyTodayFocusChecklistRefresh).not.toHaveBeenCalled();
  release();
  await new Promise(resolve => setImmediate(resolve));
  expect(handler.notifyTodayFocusChecklistRefresh).toHaveBeenCalledTimes(1);
  await submit();
  expect(handler.toast.success).toHaveBeenCalledTimes(1);
  expect(handler.toast.error).toHaveBeenCalledTimes(1);
  expect(handler.setAdditionalMatterContent).toHaveBeenLastCalledWith('隔离测试');
  expect(handler.getTodayFocusChecklist).toHaveBeenCalledTimes(1);
});
