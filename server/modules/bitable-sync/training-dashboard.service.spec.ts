jest.mock('./active-personnel-directory', () => ({
  ...jest.requireActual('./active-personnel-directory'),
  readCachedActivePersonnel: jest.fn(),
}));

jest.mock('../../common/feishu/bitable-direct-read', () => ({
  ...jest.requireActual('../../common/feishu/bitable-direct-read'),
  resolveBitableAppToken: jest.fn(),
  fetchBitableRecords: jest.fn(),
  readLatestPersistedBitableRecords: jest.fn(),
}));

jest.mock('./training-dashboard.snapshot-store', () => ({
  readTrainingDashboardSourceSnapshot: jest.fn(),
  writeTrainingDashboardSourceSnapshot: jest.fn(),
}));

import {
  type BitableRecordItem,
  type FetchBitableRecordsOptions,
  fetchBitableRecords,
  readLatestPersistedBitableRecords,
  resolveBitableAppToken,
} from '../../common/feishu/bitable-direct-read';
import {
  DEFAULT_TRAINING_WIKI_TOKEN,
  TRAINING_DASHBOARD_TABLE_CONFIGS,
  TRAINING_TABLE_CONFIGS,
  getTrainingTableId,
  type TrainingSourceKey,
} from './training-dashboard.fields';
import { TrainingDashboardService } from './training-dashboard.service';
import { buildActivePersonnelDirectory, readCachedActivePersonnel } from './active-personnel-directory';
import { buildParticipationRows } from '../../../client/src/pages/CampusTrainingDashboard/training-detail-model';
import {
  readTrainingDashboardSourceSnapshot,
  writeTrainingDashboardSourceSnapshot,
} from './training-dashboard.snapshot-store';

const STALE_ERROR_MESSAGE = '源数据同步失败，已展示上次成功结果';
const STORED_SYNC_TIME = '2026-07-15T03:00:00.000Z';
const ENV_KEYS = [
  'FEISHU_TRAINING_APP_TOKEN',
  'FEISHU_TRAINING_WIKI_TOKEN',
  'FEISHU_TRAINING_PASS_SCORE',
  ...TRAINING_TABLE_CONFIGS.map(({ envKey }) => envKey),
];

type TrainingSourcesFixture = Record<TrainingSourceKey, BitableRecordItem[]>;

function sourceRecord(
  key: TrainingSourceKey,
  fields: Record<string, unknown>,
): BitableRecordItem {
  return {
    record_id: `rec-${key}`,
    fields,
    last_modified_time: Date.parse('2026-07-18T00:00:00.000Z'),
  };
}

function validSources(): TrainingSourcesFixture {
  return {
    activeStats: [
      sourceRecord('activeStats', {
        年份: '2026',
        月份: '07',
        楼栋: 'A楼',
        本月培训课程数量: 1,
      }),
    ],
    activeScores: [
      sourceRecord('activeScores', {
        员工: [{ id: 'ou-active', name: '在岗员工' }],
        楼栋: 'A楼',
        月份: '07',
        '月份（计划）': '2026-07',
      }),
    ],
    activePlans: [
      sourceRecord('activePlans', {
        培训课程名称: '安全培训',
        培训年份: '2026',
        培训月份: '07',
        '楼栋/专业': 'A楼',
      }),
    ],
    newHireScores: [
      sourceRecord('newHireScores', {
        人员: [{ id: 'ou-new', name: '新员工' }],
        入职日期: '2026-07-01',
      }),
    ],
    newHireCourses: [
      sourceRecord('newHireCourses', {
        培训课程名称: '消防系统',
        课程大类: '专业课',
      }),
    ],
    newHirePlans: [
      sourceRecord('newHirePlans', {
        学员: [{ id: 'ou-new', name: '新员工' }],
        培训课程: '消防系统',
        流程状态: '已通过',
      }),
    ],
    sharingSessions: [
      sourceRecord('sharingSessions', {
        分享主题: '七月分享',
        分享类型: '技术交流',
        '会议进度（勿动）': '已结束',
        开始时间: '2026-07-10T09:00:00+08:00',
        结束时间: '2026-07-10T10:00:00+08:00',
        月度: '07',
      }),
    ],
    sharingScores: [
      sourceRecord('sharingScores', {
        评分员: [{ id: 'ou-rater', name: '评分员' }],
        评分: 8,
        主题名: '七月分享',
      }),
    ],
    sharingInterests: [],
  };
}

function configForTableId(tableId: string) {
  const config = TRAINING_TABLE_CONFIGS.find(
    (item) => getTrainingTableId(item) === tableId,
  );
  if (!config) throw new Error(`Unknown training table: ${tableId}`);
  return config;
}

function installLiveSources(sources = validSources()): void {
  jest
    .mocked(fetchBitableRecords)
    .mockImplementation(
      async (_httpService, options: FetchBitableRecordsOptions) => {
        const config = configForTableId(options.tableId);
        const records = sources[config.key];
        options.validateRecords?.(records);
        return records;
      },
    );
}

function installStoredSources(sources = validSources()): void {
  jest.mocked(readTrainingDashboardSourceSnapshot).mockResolvedValue({
    sources,
    savedAt: STORED_SYNC_TIME,
  });
}

describe('TrainingDashboardService', () => {
  const originalEnv = Object.fromEntries(
    ENV_KEYS.map((key) => [key, process.env[key]]),
  );

  beforeEach(() => {
    jest.clearAllMocks();
    ENV_KEYS.forEach((key) => delete process.env[key]);
    jest
      .mocked(resolveBitableAppToken)
      .mockResolvedValue('resolved-training-app-token');
    jest.mocked(readLatestPersistedBitableRecords).mockResolvedValue(null);
    jest.mocked(readTrainingDashboardSourceSnapshot).mockResolvedValue(null);
    jest.mocked(writeTrainingDashboardSourceSnapshot).mockResolvedValue();
    jest.mocked(readCachedActivePersonnel).mockResolvedValue(buildActivePersonnelDirectory({
      fetchedAt: Date.now(), expiresAt: Date.now() + 60_000,
      records: [
        { record_id: 'recEngineerB', fields: { 姓名: '同名员工', 员工姓名: [{ id: 'ou_engineer', name: '同名员工' }], 岗位: '暖通工程师', '机楼/专业': 'B楼' } },
        { record_id: 'recOperatorD', fields: { 姓名: '同名员工', 岗位: '运维值班员', '机楼/专业': 'D楼' } },
        { record_id: 'recEngineerE', fields: { 姓名: 'E楼工程师', 体系岗位: '电气工程师', '机楼/专业': 'E楼' } },
      ],
    }));
    installLiveSources();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  afterAll(() => {
    for (const key of ENV_KEYS) {
      const value = originalEnv[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  it('keeps the last successful sync time across projections and advances it only after a successful refresh', async () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-10-27T01:00:00.000Z'));
    const service = new TrainingDashboardService({ axiosRef: {} } as never);
    const first = await service.getDashboard('2026-07', true);
    jest.setSystemTime(new Date('2026-10-27T01:02:00.000Z'));
    const anotherMonth = await service.getDashboard('2026-06', false);
    expect(anotherMonth.syncedAt).toBe(first.syncedAt);
    expect(fetchBitableRecords).toHaveBeenCalledTimes(7);
    const refreshed = await service.getDashboard('2026-07', true);
    expect(refreshed.syncedAt).toBe('2026-10-27T01:02:00.000Z');
    expect(writeTrainingDashboardSourceSnapshot).toHaveBeenLastCalledWith(
      expect.any(Object),
      refreshed.syncedAt,
    );
  });

  it('keeps an old snapshot visibly refreshing beyond one minute without starting another source load', async () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-10-27T01:00:00.000Z'));
    installStoredSources();
    const sources = validSources();
    let finish!: () => void;
    const gate = new Promise<void>((resolve) => {
      finish = resolve;
    });
    jest
      .mocked(fetchBitableRecords)
      .mockImplementation(async (_http, options) => {
        await gate;
        const records = sources[configForTableId(options.tableId).key];
        options.validateRecords?.(records);
        return records;
      });
    const service = new TrainingDashboardService({ axiosRef: {} } as never);
    const initial = await service.getDashboard('2026-07');
    expect(initial.sourceStatus).toBe('refreshing');
    expect(initial.syncedAt).toBe(STORED_SYNC_TIME);
    expect(initial.errorMessage).not.toContain('失败');
    jest.setSystemTime(new Date('2026-10-27T01:01:30.000Z'));
    const pending = await service.getDashboard('2026-07');
    expect(pending.sourceStatus).toBe('refreshing');
    expect(pending.summary).toEqual(initial.summary);
    expect(fetchBitableRecords).toHaveBeenCalledTimes(7);
    finish();
    const fresh = await service.getDashboard('2026-07', true);
    expect(fresh.sourceStatus).toBe('fresh');
    expect(fresh.syncedAt).toBe('2026-10-27T01:01:30.000Z');
    expect(fetchBitableRecords).toHaveBeenCalledTimes(7);
  });

  it('uses the current month after restoring an older snapshot while keeping its actual sync timestamp', async () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-10-27T01:00:00.000Z'));
    installStoredSources();
    jest.mocked(fetchBitableRecords).mockRejectedValue(new Error('offline'));
    const service = new TrainingDashboardService({ axiosRef: {} } as never);
    const initial = await service.getDashboard();
    expect(initial.month).toBe('2026-10');
    expect(initial.availableMonths).toContain('2026-10');
    expect(initial.syncedAt).toBe(STORED_SYNC_TIME);
    // Join the pending load so no asynchronous work outlives this test.
    const failed = await service.getDashboard(undefined, true);
    expect(failed.month).toBe('2026-10');
    expect(failed.syncedAt).toBe(STORED_SYNC_TIME);
  });

  it('reports background failure without automatic retry storms, then recovers on explicit refresh', async () => {
    installStoredSources();
    jest
      .mocked(fetchBitableRecords)
      .mockRejectedValue(new Error('private upstream token'));
    const service = new TrainingDashboardService({ axiosRef: {} } as never);
    const pending = await service.getDashboard('2026-07');
    expect(pending.sourceStatus).toBe('refreshing');
    await new Promise<void>((resolve) => setImmediate(resolve));
    const failed = await service.getDashboard('2026-07');
    expect(failed.sourceStatus).toBe('stale');
    expect(failed.syncedAt).toBe(STORED_SYNC_TIME);
    expect(failed.summary).toEqual(pending.summary);
    await service.getDashboard('2026-06');
    expect(fetchBitableRecords).toHaveBeenCalledTimes(7);
    expect(writeTrainingDashboardSourceSnapshot).not.toHaveBeenCalled();
    installLiveSources();
    const [first, second] = await Promise.all([
      service.getDashboard('2026-07', true),
      service.getDashboard('2026-07', true),
    ]);
    expect(first).toBe(second);
    expect(first.sourceStatus).toBe('fresh');
    expect(first.errorMessage).toBeUndefined();
    expect(fetchBitableRecords).toHaveBeenCalledTimes(14);
  });

  it('retries on the first read after cooldown even if a failed manual sync had a recent good bundle', async () => {
    jest.useFakeTimers({ doNotFake: ['setImmediate'] });
    const service = new TrainingDashboardService({ axiosRef: {} } as never);
    const first = await service.refresh('2026-07');
    jest.mocked(fetchBitableRecords).mockRejectedValue(new Error('unavailable'));
    expect((await service.refresh('2026-07')).sourceStatus).toBe('stale');
    installLiveSources();
    jest.advanceTimersByTime(299_000);
    expect((await service.getDashboard('2026-07')).sourceStatus).toBe('stale');
    expect(fetchBitableRecords).toHaveBeenCalledTimes(14);
    jest.advanceTimersByTime(1_000);
    await Promise.all([service.getDashboard('2026-07'), service.getDashboard('2026-06')]);
    await new Promise<void>(resolve => setImmediate(resolve));
    const recovered = await service.getDashboard('2026-07');
    expect(recovered.sourceStatus).toBe('fresh');
    expect(recovered.syncedAt).not.toBe(first.syncedAt);
    expect(fetchBitableRecords).toHaveBeenCalledTimes(21);
  });

  it('strictly reads only the seven visible-dashboard tables and caches both latest and resolved-month keys', async () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-07-18T03:00:00.000Z'));

    const service = new TrainingDashboardService({
      axiosRef: {},
    } as never);

    const first = await service.getDashboard(undefined, true);
    const cachedLatest = await service.getDashboard(undefined, false);
    const cachedResolvedMonth = await service.getDashboard('2026-07', false);

    expect(resolveBitableAppToken).toHaveBeenCalledTimes(1);
    expect(resolveBitableAppToken).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ wikiToken: DEFAULT_TRAINING_WIKI_TOKEN }),
    );
    expect(fetchBitableRecords).toHaveBeenCalledTimes(7);
    for (const config of TRAINING_DASHBOARD_TABLE_CONFIGS) {
      const matchingCall = jest
        .mocked(fetchBitableRecords)
        .mock.calls.find(
          ([, options]) => options.tableId === config.defaultTableId,
        );
      expect(matchingCall).toBeDefined();
      expect(matchingCall?.[1]).toEqual(
        expect.objectContaining({
          appToken: 'resolved-training-app-token',
          tableId: config.defaultTableId,
          tableName: config.tableName,
          fieldNames: [...config.fieldNames],
          cacheTtlMs: 3_600_000,
          forceRefresh: true,
          strict: true,
          validateRecords: expect.any(Function),
        }),
      );
    }
    expect(
      jest
        .mocked(fetchBitableRecords)
        .mock.calls.some(([, options]) =>
          ['tbluLOjtntNXxNvI', 'tbl4gx4y0Z29qj2H'].includes(options.tableId),
        ),
    ).toBe(false);
    expect(first.month).toBe('2026-07');
    expect(first.sourceStatus).toBe('fresh');
    expect(first.dataStatus).toBe('ready');
    expect(first.sharing.categories).toEqual([
      expect.objectContaining({
        label: '技术交流',
        sessions: 1,
        percentage: 100,
      }),
    ]);
    expect(cachedLatest).toBe(first);
    expect(cachedResolvedMonth).toBe(first);
    expect(writeTrainingDashboardSourceSnapshot).toHaveBeenCalledTimes(1);
    expect(writeTrainingDashboardSourceSnapshot).toHaveBeenCalledWith(
      expect.objectContaining({
        activeStats: expect.any(Array),
        activeScores: expect.any(Array),
        activePlans: expect.any(Array),
        newHireScores: expect.any(Array),
        newHireCourses: expect.any(Array),
        newHirePlans: expect.any(Array),
        sharingSessions: expect.any(Array),
        sharingScores: expect.any(Array),
        sharingInterests: expect.any(Array),
      }),
      first.syncedAt,
    );
    expect(readLatestPersistedBitableRecords).not.toHaveBeenCalled();
  });

  it('uses the same eligible detail rates for the patrol card and training dashboard', async () => {
    const sources = validSources();
    sources.activeStats = ['B楼', 'D楼', 'E楼'].map((楼栋) => sourceRecord('activeStats', {
      年份: '2026', 月份: '09', 楼栋, 培训完成率: 1, 考核达标率: 1,
    }));
    const score = (楼栋: string, employee: string, 签到: boolean, 考试分数: number | null, month = '2026-09') =>
      sourceRecord('activeScores', { '员工 （文本）': employee, 楼栋, 课程: '安全培训', 签到, 考试分数, '月份（计划）': month });
    sources.activeScores = [
      score('B楼', '普通员工甲', true, 95),
      score('B楼', '普通员工乙', false, null),
      score('B楼', '同名员工', true, 99),
      score('D楼', '同名员工', false, null),
      score('E楼', 'E楼工程师', true, 95),
      score('B楼', '普通员工乙', true, 90, '2026-08'),
    ];
    sources.activePlans = [sourceRecord('activePlans', {
      培训课程名称: '安全培训', 培训年份: '2026', 培训月份: '09', '楼栋/专业': 'B楼',
      在岗员工培训对应人员: '普通员工甲、普通员工乙、同名员工、计划未登记',
    })];
    const service = new TrainingDashboardService({ axiosRef: {} } as never);
    installLiveSources({ ...sources, activeScores: [score('B楼', '普通员工甲', true, 95)] });
    const cachedPage = buildParticipationRows(await service.refresh('2026-09'));
    expect(cachedPage.find(row => row.building === 'B楼')?.attendance.rate).toBe(100);

    installLiveSources(sources);
    jest.mocked(fetchBitableRecords).mockClear();
    const card = await service.getMonthlyPatrolParticipation('2026-09');
    const tableCalls = jest.mocked(fetchBitableRecords).mock.calls;
    expect(tableCalls.map(([, options]) => configForTableId(options.tableId).key)).toEqual(['activeScores', 'activePlans']);
    expect(tableCalls.every(([, options]) => options.forceRefresh && options.strict)).toBe(true);

    const page = buildParticipationRows(await service.getDashboard('2026-09'));
    expect(card.map(({ building, trainingCompletionRate, assessmentPassRate }) => [building, trainingCompletionRate, assessmentPassRate]))
      .toEqual([['B楼', 50, 50], ['D楼', 0, 0]]);
    expect(page.filter(row => row.assessment.rate !== null)
      .map(row => [row.building, row.attendance.rate, row.assessment.rate]))
      .toEqual(card.map(row => [row.building, row.trainingCompletionRate, row.assessmentPassRate]));
    expect(page.find(row => row.building === 'E楼')?.attendance.rate).toBeNull();
  });

  it('does not use last-month scores or summary percentages for an empty current month', async () => {
    const service = new TrainingDashboardService({ axiosRef: {} } as never);
    await expect(service.getMonthlyPatrolParticipation('2026-09')).resolves.toEqual([]);
    await expect(service.getMonthlyPatrolProgress('2026-09')).resolves.toEqual({
      summary: '本月无应训人次', rows: [],
    });
  });

  it('weights both monthly rates by person-course assignments and includes a building with only attendance incomplete', async () => {
    const service = new TrainingDashboardService({ axiosRef: {} } as never);
    jest.spyOn(service, 'getMonthlyPatrolParticipation').mockResolvedValue([
      { building: 'A楼', people: 2, target: 2, trainingCompletionRate: 100, assessmentPassRate: 100, assignments: 6, signedIn: 6, passed: 6 },
      { building: 'B楼', people: 1, target: 1, trainingCompletionRate: 0, assessmentPassRate: 100, assignments: 2, signedIn: 0, passed: 2 },
      { building: 'H楼', people: 1, target: 1, trainingCompletionRate: 100, assessmentPassRate: 50, assignments: 2, signedIn: 2, passed: 1 },
    ]);
    await expect(service.getMonthlyPatrolProgress('2026-09')).resolves.toEqual({
      summary: '签到 80%，考核通过 90%',
      rows: [
        { building: 'B楼', text: '签到 0%，考核通过 100%' },
        { building: 'H楼', text: '签到 100%，考核通过 50%' },
      ],
    });
  });

  it('does not publish percentages when the personnel directory cannot be verified', async () => {
    jest.mocked(readCachedActivePersonnel).mockRejectedValue(new Error('unavailable'));
    const service = new TrainingDashboardService({ axiosRef: {} } as never);
    await expect(service.getMonthlyPatrolParticipation('2026-07')).rejects.toThrow('人员岗位数据暂不可用');
    const dashboard = await service.refresh('2026-07');
    expect(dashboard.details.participationRolesUnavailable).toBe(true);
    expect(buildParticipationRows(dashboard).every(row => row.attendance.rate === null && row.assessment.rate === null)).toBe(true);
  });

  it.each(['人员', '新员工'])('reads new hires using %s without requesting the retired text field', async field => {
    const sources = validSources();
    sources.newHireScores[0].fields = {
      [field]: [{ id: 'ou-new', name: '新员工' }],
      入职日期: '2026-07-01',
    };
    installLiveSources(sources);
    const dashboard = await new TrainingDashboardService({ axiosRef: {} } as never).refresh('2026-07');
    const query = jest.mocked(fetchBitableRecords).mock.calls.find(
      ([, options]) => configForTableId(options.tableId).key === 'newHireScores',
    )![1];
    expect(query.fieldNames).toEqual(expect.arrayContaining(['人员', '新员工']));
    expect(query.fieldNames).not.toContain('人员（文本）');
    expect(dashboard.sourceStatus).toBe('fresh');
    expect(dashboard.summary.monthlyNewHires).toBe(1);
  });

  it('projects the current legacy final-score field from the new-hire score table', () => {
    const newHireScoreConfig = TRAINING_DASHBOARD_TABLE_CONFIGS.find(
      ({ key }) => key === 'newHireScores',
    );

    expect(newHireScoreConfig?.fieldNames).toContain('最终考核成绩（旧）');
    expect(newHireScoreConfig?.fieldNames).not.toContain('最终考核成绩');
  });

  it('uses a finite configured assessment pass score and rejects out-of-range values', async () => {
    const sources = validSources();
    sources.activeScores[0] = sourceRecord('activeScores', {
      员工: [{ id: 'ou-active', name: '在岗员工' }],
      课程: '安全培训',
      考试分数: 85,
      签到: true,
      楼栋: 'A楼',
      月份: '07',
      '月份（计划）': '2026-07',
    });
    installLiveSources(sources);

    const missing = await new TrainingDashboardService({
      axiosRef: {},
    } as never).getDashboard('2026-07', true);
    expect(missing.details.assessmentPassScore).toBe(80);

    process.env.FEISHU_TRAINING_PASS_SCORE = '   ';
    const blank = await new TrainingDashboardService({
      axiosRef: {},
    } as never).getDashboard('2026-07', true);
    expect(blank.details.assessmentPassScore).toBe(80);

    process.env.FEISHU_TRAINING_PASS_SCORE = '90';

    const configured = await new TrainingDashboardService({
      axiosRef: {},
    } as never).getDashboard('2026-07', true);

    expect(configured.details.assessmentPassScore).toBe(90);
    expect(configured.details.participants[0]?.assessments[0]?.status).toBe(
      'failed',
    );

    process.env.FEISHU_TRAINING_PASS_SCORE = '101';
    const invalid = await new TrainingDashboardService({
      axiosRef: {},
    } as never).getDashboard('2026-07', true);

    expect(invalid.details.assessmentPassScore).toBe(80);
    expect(invalid.details.participants[0]?.assessments[0]?.status).toBe(
      'passed',
    );

    process.env.FEISHU_TRAINING_PASS_SCORE = 'Infinity';
    const nonFinite = await new TrainingDashboardService({
      axiosRef: {},
    } as never).getDashboard('2026-07', true);

    expect(nonFinite.details.assessmentPassScore).toBe(80);
  });

  it('projects the current sharing-session category field name', () => {
    const sharingConfig = TRAINING_DASHBOARD_TABLE_CONFIGS.find(
      ({ key }) => key === 'sharingSessions',
    );

    expect(sharingConfig?.fieldNames).toContain('分享类型');
    expect(sharingConfig?.fieldNames).not.toContain('类型');
  });

  it.each([false, true])('reads the dashboard with only compatible summary fields (legacy=%s)', async legacy => {
    const sources = validSources();
    const completedField = legacy ? '已完成考核的课程数量' : '已完成考核数量';
    const removedFields = legacy ? ['已完成考核数量'] : [
      '已完成考核的课程数量', '考试人数（2026）', '已完成培训课程数量', '培训人数（2026）',
    ];
    sources.activeStats[0].fields![completedField] = 2;
    sources.activeStats[0].fields!['本月需考核课程数量'] = 4;
    const statsReads: (readonly string[])[] = [];
    jest.mocked(fetchBitableRecords).mockImplementation(async (_, options) => {
      const { key } = configForTableId(options.tableId);
      if (key === 'activeStats') {
        const projection = options.fieldNames ?? [];
        statsReads.push(projection);
        if (projection.some(field => removedFields.includes(field))) {
          throw Object.assign(new Error('FieldNameNotFound'), { feishuCode: 1254045 });
        }
        expect(projection).toContain(completedField);
      }
      options.validateRecords?.(sources[key]);
      return sources[key];
    });
    const dashboard = await new TrainingDashboardService({ axiosRef: {} } as never).refresh('2026-07');
    expect(statsReads).toHaveLength(legacy ? 2 : 1);
    expect(dashboard.sourceStatus).toBe('fresh');
    expect(dashboard.progress.find(row => row.building === 'A楼')).toMatchObject({ completed: 2, planned: 4 });
    expect(dashboard.details.reconciliationNotes.join(' ')).toContain('统计表楼栋完成合计=2');
  });

  it('reuses the synchronized source bundle for the daily window and refreshes it after expiry', async () => {
    const now = jest.spyOn(Date, 'now').mockReturnValue(1_000_000);
    try {
      const service = new TrainingDashboardService({
        axiosRef: {},
      } as never);

      const first = await service.getDashboard('2026-07', true);
      now.mockReturnValue(1_000_000 + 60_000);
      const cached = await service.getDashboard('2026-07', false);

      expect(cached).not.toBe(first);
      expect(fetchBitableRecords).toHaveBeenCalledTimes(7);

      now.mockReturnValue(1_000_000 + 24 * 60 * 60 * 1000);
      const refreshed = await service.getDashboard('2026-07', false);
      await new Promise<void>((resolve) => setImmediate(resolve));

      expect(refreshed).not.toBe(first);
      expect(fetchBitableRecords).toHaveBeenCalledTimes(14);
    } finally {
      now.mockRestore();
    }
  });

  it('uses a configured app token without resolving the Wiki node', async () => {
    process.env.FEISHU_TRAINING_APP_TOKEN = 'configured-training-app-token';
    const service = new TrainingDashboardService({
      axiosRef: {},
    } as never);

    await service.getDashboard('2026-07', true);

    expect(resolveBitableAppToken).not.toHaveBeenCalled();
    expect(fetchBitableRecords).toHaveBeenCalledTimes(7);
    for (const [, options] of jest.mocked(fetchBitableRecords).mock.calls) {
      expect(options.appToken).toBe('configured-training-app-token');
    }
  });

  it('keeps a successful live response fresh when the whole-bundle write fails', async () => {
    jest
      .mocked(writeTrainingDashboardSourceSnapshot)
      .mockRejectedValueOnce(new Error('disk path=secret'));
    const service = new TrainingDashboardService({
      axiosRef: {},
    } as never);

    const fresh = await service.getDashboard('2026-07', true);

    expect(fresh.sourceStatus).toBe('fresh');
    expect(fresh.errorMessage).toBeUndefined();
    expect(writeTrainingDashboardSourceSnapshot).toHaveBeenCalledTimes(1);
  });

  it('returns a renderable cold-start response before the Feishu refresh completes', async () => {
    const sources = validSources();
    let releaseFetch!: () => void;
    const fetchGate = new Promise<void>((resolve) => {
      releaseFetch = resolve;
    });
    jest
      .mocked(fetchBitableRecords)
      .mockImplementation(
        async (_httpService, options: FetchBitableRecordsOptions) => {
          await fetchGate;
          const config = configForTableId(options.tableId);
          const records = sources[config.key];
          options.validateRecords?.(records);
          return records;
        },
      );
    const service = new TrainingDashboardService({
      axiosRef: {},
    } as never);
    let settled = false;
    const request = service.getDashboard('2026-07', false).then((result) => {
      settled = true;
      return result;
    });

    try {
      await new Promise<void>((resolve) => setImmediate(resolve));

      expect(settled).toBe(true);
      const response = await request;
      expect(response.month).toBe('2026-07');
      expect(response.sourceStatus).toBe('refreshing');
      expect(response.syncedAt).toBe('');
      expect(response.dataStatus).toBe('empty');
      expect(readTrainingDashboardSourceSnapshot).toHaveBeenCalledTimes(1);
      expect(fetchBitableRecords).toHaveBeenCalledTimes(7);
    } finally {
      releaseFetch();
      await Promise.allSettled([request]);
    }
  });

  it('shares one in-flight seven-table source load across different requested months', async () => {
    const sources = validSources();
    let releaseFetch!: () => void;
    const fetchGate = new Promise<void>((resolve) => {
      releaseFetch = resolve;
    });
    jest
      .mocked(fetchBitableRecords)
      .mockImplementation(
        async (_httpService, options: FetchBitableRecordsOptions) => {
          await fetchGate;
          const config = configForTableId(options.tableId);
          const records = sources[config.key];
          options.validateRecords?.(records);
          return records;
        },
      );
    const service = new TrainingDashboardService({
      axiosRef: {},
    } as never);

    const first = service.getDashboard('2026-07', false);
    const concurrent = service.getDashboard('2026-06', false);
    await Promise.resolve();
    await Promise.resolve();
    releaseFetch();

    const [firstResult, concurrentResult] = await Promise.all([
      first,
      concurrent,
    ]);
    expect(firstResult.month).toBe('2026-07');
    expect(concurrentResult.month).toBe('2026-06');
    expect(fetchBitableRecords).toHaveBeenCalledTimes(7);
    expect(
      jest
        .mocked(fetchBitableRecords)
        .mock.calls.every(([, options]) => options.forceRefresh === true),
    ).toBe(true);
  });

  it('reuses one background-refreshed source bundle for month switching and only bypasses it on forced refresh', async () => {
    const service = new TrainingDashboardService({
      axiosRef: {},
    } as never);

    await service.getDashboard('2026-07', false);
    await service.getDashboard('2026-06', false);
    await new Promise<void>((resolve) => setImmediate(resolve));

    expect(fetchBitableRecords).toHaveBeenCalledTimes(7);
    expect(
      jest
        .mocked(fetchBitableRecords)
        .mock.calls.every(([, options]) => options.forceRefresh === true),
    ).toBe(true);

    await service.getDashboard('2026-06', true);

    expect(fetchBitableRecords).toHaveBeenCalledTimes(14);
    expect(
      jest
        .mocked(fetchBitableRecords)
        .mock.calls.slice(7)
        .every(([, options]) => options.forceRefresh === true),
    ).toBe(true);
  });

  it('exposes freshly synchronized data on the next normal request', async () => {
    const service = new TrainingDashboardService({
      axiosRef: {},
    } as never);

    const initial = await service.getDashboard('2026-07', false);
    expect(initial.sourceStatus).toBe('refreshing');
    expect(initial.dataStatus).toBe('empty');

    await new Promise<void>((resolve) => setImmediate(resolve));
    const synchronized = await service.getDashboard('2026-07', false);

    expect(synchronized.sourceStatus).toBe('fresh');
    expect(synchronized.dataStatus).toBe('ready');
    expect(synchronized.summary.monthlyPlannedCourses).toBeGreaterThan(0);
    expect(fetchBitableRecords).toHaveBeenCalledTimes(7);
  });

  it('returns an immutable whole stale snapshot with redacted errors when any live table fails', async () => {
    const service = new TrainingDashboardService({
      axiosRef: {},
    } as never);
    const fresh = await service.getDashboard(undefined, true);
    const untouchedFresh = JSON.parse(JSON.stringify(fresh)) as typeof fresh;
    const sources = validSources();
    jest
      .mocked(fetchBitableRecords)
      .mockImplementation(
        async (_httpService, options: FetchBitableRecordsOptions) => {
          const config = configForTableId(options.tableId);
          if (config.key === 'activePlans') {
            throw new Error('upstream token=secret');
          }
          const records = sources[config.key];
          options.validateRecords?.(records);
          return records;
        },
      );

    const stale = await service.getDashboard(undefined, true);
    const {
      sourceStatus: _freshStatus,
      errorMessage: _freshError,
      ...freshPayload
    } = fresh;
    const {
      sourceStatus: _staleStatus,
      errorMessage: _staleError,
      ...stalePayload
    } = stale;

    const cachedLatest = await service.getDashboard(undefined, false);
    const cachedResolvedMonth = await service.getDashboard(stale.month, false);

    expect(stale).not.toBe(fresh);
    expect(stalePayload).toEqual(freshPayload);
    expect(stale.syncedAt).toBe(fresh.syncedAt);
    expect(stale.sourceStatus).toBe('stale');
    expect(stale.errorMessage).toBe(STALE_ERROR_MESSAGE);
    expect(JSON.stringify(stale)).not.toContain('secret');
    expect(fresh).toEqual(untouchedFresh);
    expect(fresh.sourceStatus).toBe('fresh');
    expect(fresh.errorMessage).toBeUndefined();
    expect(cachedLatest).toBe(stale);
    expect(cachedResolvedMonth).toBe(stale);
    expect(writeTrainingDashboardSourceSnapshot).toHaveBeenCalledTimes(1);
  });

  it('loads one complete stored source bundle as a stale snapshot after a cold live failure', async () => {
    jest
      .mocked(fetchBitableRecords)
      .mockRejectedValue(new Error('live token=secret'));
    installStoredSources();
    const service = new TrainingDashboardService({
      axiosRef: {},
    } as never);

    const pending = await service.getDashboard('2026-07', false);
    expect(pending.sourceStatus).toBe('refreshing');
    expect(pending.syncedAt).toBe(STORED_SYNC_TIME);
    await new Promise<void>((resolve) => setImmediate(resolve));
    const stale = await service.getDashboard('2026-07', false);

    expect(readTrainingDashboardSourceSnapshot).toHaveBeenCalledTimes(1);
    expect(readLatestPersistedBitableRecords).not.toHaveBeenCalled();
    expect(writeTrainingDashboardSourceSnapshot).not.toHaveBeenCalled();
    expect(stale.month).toBe('2026-07');
    expect(stale.sourceStatus).toBe('stale');
    expect(stale.errorMessage).toBe(STALE_ERROR_MESSAGE);
    expect(stale.sharing.interests).toEqual([]);
    expect(JSON.stringify(stale)).not.toContain('secret');
  });

  it('returns one redacted empty fallback when a cold bundle is missing, incomplete, or dirty', async () => {
    const invalidCases = ['missing', 'incomplete', 'dirty'] as const;

    for (const invalidCase of invalidCases) {
      jest.clearAllMocks();
      jest
        .mocked(resolveBitableAppToken)
        .mockResolvedValue('resolved-training-app-token');
      jest
        .mocked(fetchBitableRecords)
        .mockRejectedValue(new Error('upstream token=secret'));
      const sources = validSources();
      if (invalidCase === 'missing') {
        jest
          .mocked(readTrainingDashboardSourceSnapshot)
          .mockResolvedValue(null);
      } else if (invalidCase === 'incomplete') {
        const { activeStats: _missing, ...incomplete } = sources;
        jest.mocked(readTrainingDashboardSourceSnapshot).mockResolvedValue({
          sources: incomplete as unknown as TrainingSourcesFixture,
          savedAt: STORED_SYNC_TIME,
        });
      } else {
        sources.activeStats = [
          sourceRecord('activeStats', {
            年份: '2026',
          }),
        ];
        jest
          .mocked(readTrainingDashboardSourceSnapshot)
          .mockResolvedValue({ sources, savedAt: STORED_SYNC_TIME });
      }
      const service = new TrainingDashboardService({
        axiosRef: {},
      } as never);

      const fallback = await service.getDashboard('2026-07', true);

      expect(fallback.sourceStatus).toBe('stale');
      expect(fallback.dataStatus).toBe('empty');
      expect(fallback.errorMessage).toContain('同步失败');
      expect(fallback.syncedAt).toBe('');
      expect(JSON.stringify(fallback)).not.toContain('secret');
      expect(readTrainingDashboardSourceSnapshot).toHaveBeenCalledTimes(1);
      expect(readLatestPersistedBitableRecords).not.toHaveBeenCalled();
      expect(writeTrainingDashboardSourceSnapshot).not.toHaveBeenCalled();
    }
  });

  it('accepts an empty interest table as fresh but rejects an empty core table without replacing last good', async () => {
    const service = new TrainingDashboardService({
      axiosRef: {},
    } as never);

    const fresh = await service.getDashboard('2026-07', true);
    expect(fresh.sourceStatus).toBe('fresh');
    expect(fresh.sharing.interests).toEqual([]);

    const sources = validSources();
    jest
      .mocked(fetchBitableRecords)
      .mockImplementation(
        async (_httpService, options: FetchBitableRecordsOptions) => {
          const config = configForTableId(options.tableId);
          const records =
            config.key === 'activeStats' ? [] : sources[config.key];
          options.validateRecords?.(records);
          return records;
        },
      );

    const stale = await service.getDashboard('2026-07', true);

    expect(stale.sourceStatus).toBe('stale');
    expect(stale.errorMessage).toBe(STALE_ERROR_MESSAGE);
    expect(stale.syncedAt).toBe(fresh.syncedAt);
    expect(stale.summary).toEqual(fresh.summary);
    expect(stale.progress).toEqual(fresh.progress);
    expect(stale.participation).toEqual(fresh.participation);
    expect(stale.newHirePlans).toEqual(fresh.newHirePlans);
    expect(stale.sharing).toEqual(fresh.sharing);
    expect(stale.courses).toEqual(fresh.courses);
    expect(writeTrainingDashboardSourceSnapshot).toHaveBeenCalledTimes(1);
  });

  it('rejects a partially projected live core record and keeps the whole baseline stale', async () => {
    const service = new TrainingDashboardService({
      axiosRef: {},
    } as never);
    const fresh = await service.getDashboard('2026-07', true);
    const sources = validSources();
    sources.activeStats = [
      sourceRecord('activeStats', {
        年份: '2026',
      }),
    ];
    installLiveSources(sources);

    const stale = await service.getDashboard('2026-07', true);

    expect(stale.sourceStatus).toBe('stale');
    expect(stale.errorMessage).toBe(STALE_ERROR_MESSAGE);
    expect(stale.syncedAt).toBe(fresh.syncedAt);
    expect(stale.summary).toEqual(fresh.summary);
    expect(writeTrainingDashboardSourceSnapshot).toHaveBeenCalledTimes(1);
  });

  it('returns the redacted empty fallback for a cold partially projected core record', async () => {
    jest
      .mocked(fetchBitableRecords)
      .mockRejectedValue(new Error('upstream token=secret'));
    const sources = validSources();
    sources.activeStats = [
      sourceRecord('activeStats', {
        年份: '2026',
      }),
    ];
    installStoredSources(sources);
    const service = new TrainingDashboardService({
      axiosRef: {},
    } as never);

    const fallback = await service.getDashboard('2026-07', true);

    expect(fallback.sourceStatus).toBe('stale');
    expect(fallback.dataStatus).toBe('empty');
    expect(fallback.errorMessage).toContain('同步失败');
    expect(JSON.stringify(fallback)).not.toContain('secret');
    expect(readLatestPersistedBitableRecords).not.toHaveBeenCalled();
    expect(writeTrainingDashboardSourceSnapshot).not.toHaveBeenCalled();
  });

  it('rejects non-empty live interests without any projected field and keeps the baseline stale', async () => {
    const service = new TrainingDashboardService({
      axiosRef: {},
    } as never);
    const fresh = await service.getDashboard('2026-07', true);
    const sources = validSources();
    sources.sharingInterests = [
      sourceRecord('sharingInterests', {
        unknownProjection: 'must not pass quality validation',
      }),
    ];
    installLiveSources(sources);

    const stale = await service.getDashboard('2026-07', true);

    expect(stale.sourceStatus).toBe('stale');
    expect(stale.errorMessage).toBe(STALE_ERROR_MESSAGE);
    expect(stale.syncedAt).toBe(fresh.syncedAt);
    expect(stale.sharing).toEqual(fresh.sharing);
    expect(writeTrainingDashboardSourceSnapshot).toHaveBeenCalledTimes(1);
  });

  it('returns the redacted empty fallback for stored interests without any projected field', async () => {
    jest
      .mocked(fetchBitableRecords)
      .mockRejectedValue(new Error('upstream token=secret'));
    const sources = validSources();
    sources.sharingInterests = [
      sourceRecord('sharingInterests', {
        unknownProjection: 'must not pass quality validation',
      }),
    ];
    installStoredSources(sources);
    const service = new TrainingDashboardService({
      axiosRef: {},
    } as never);

    const fallback = await service.getDashboard('2026-07', true);

    expect(fallback.sourceStatus).toBe('stale');
    expect(fallback.dataStatus).toBe('empty');
    expect(fallback.errorMessage).toContain('同步失败');
    expect(JSON.stringify(fallback)).not.toContain('secret');
    expect(readLatestPersistedBitableRecords).not.toHaveBeenCalled();
    expect(writeTrainingDashboardSourceSnapshot).not.toHaveBeenCalled();
  });
});
