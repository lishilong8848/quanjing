import { HttpService } from '@nestjs/axios';
import { Injectable, Logger } from '@nestjs/common';
import type {
  CampusTrainingDashboardResponse,
  TrainingParticipation,
} from '../../../shared/campus-training-dashboard.interface';
import {
  formatTrainingParticipationPercent,
  summarizeTrainingParticipation,
  trainingParticipationRate,
} from '../../../shared/training-participation-progress';
import type { MonthlyPatrolProgressSection } from '../../../shared/monthly-patrol-progress';
import { readEnv } from '../../common/config/external-services.config';
import {
  type BitableRecordItem,
  fetchBitableRecords,
  resolveBitableAppToken,
} from '../../common/feishu/bitable-direct-read';
import {
  DEFAULT_TRAINING_WIKI_TOKEN,
  LEGACY_ACTIVE_STATS_FIELDS,
  TRAINING_DASHBOARD_TABLE_CONFIGS,
  getTrainingTableId,
  type TrainingSourceKey,
  type TrainingTableConfig,
} from './training-dashboard.fields';
import {
  mapCampusTrainingDashboard,
  type TrainingDashboardSources,
} from './training-dashboard.mapper';
import {
  readTrainingDashboardSourceSnapshot,
  writeTrainingDashboardSourceSnapshot,
} from './training-dashboard.snapshot-store';
import {
  activePersonnelSource,
  buildActivePersonnelDirectory,
  readCachedActivePersonnel,
  type ActivePersonnelDirectoryEntry,
} from './active-personnel-directory';
import { readEmployeeOnboardingConfig } from './employee-onboarding.config';

const LATEST_KEY = 'latest';
const DASHBOARD_CACHE_TTL_MS = 60 * 1000;
const SOURCE_RETRY_DELAY_MS = 5 * 60 * 1000;
const SOURCE_BUNDLE_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const BITABLE_RECORD_CACHE_TTL_MS = 60 * 60 * 1000;
const MAX_SNAPSHOT_CACHE_KEYS = 24;
const SOURCE_NAME = '园区培训进展看板';
const STALE_ERROR_MESSAGE = '源数据同步失败，已展示上次成功结果';
const BACKGROUND_SYNC_MESSAGE = '培训数据正在后台同步，完成后将自动更新';
const DEFAULT_TRAINING_PASS_SCORE = 80;
const PARTICIPATION_SOURCE_KEYS = ['activeScores', 'activePlans'];

function trainingFeishuCode(error: unknown): number | undefined {
  const failure = error as {
    feishuCode?: number;
    response?: { data?: { code?: number } };
  } | null;
  const code = Number(failure?.feishuCode ?? failure?.response?.data?.code);
  return Number.isSafeInteger(code) ? code : undefined;
}

interface CachedDashboardSnapshot {
  snapshot: CampusTrainingDashboardResponse;
  cachedAt: number;
}

interface CachedTrainingSources {
  sources: TrainingDashboardSources;
  cachedAt: number;
  syncedAt: string;
}

@Injectable()
export class TrainingDashboardService {
  private readonly logger = new Logger(TrainingDashboardService.name);
  private readonly lastGoodSnapshots = new Map<
    string,
    CachedDashboardSnapshot
  >();
  private readonly activeRefreshes = new Map<
    string,
    Promise<CampusTrainingDashboardResponse>
  >();
  private lastGoodSources: CachedTrainingSources | null = null;
  private activeSourceRefresh: Promise<TrainingDashboardSources> | null = null;
  private retrySourcesAt: number | null = null;
  private storedSourceLoad: Promise<void> | null = null;
  private appTokenPromise: Promise<string> | null = null;

  constructor(private readonly httpService: HttpService) {}

  getDashboard(
    month?: string,
    forceRefresh = false,
  ): Promise<CampusTrainingDashboardResponse> {
    const requestKey = month || LATEST_KEY;
    const cached = this.lastGoodSnapshots.get(requestKey);
    if (
      !forceRefresh &&
      cached &&
      (this.retrySourcesAt === null || Date.now() < this.retrySourcesAt) &&
      Date.now() - cached.cachedAt < DASHBOARD_CACHE_TTL_MS
    ) {
      return Promise.resolve(cached.snapshot);
    }
    const activeRefresh = this.activeRefreshes.get(requestKey);
    if (activeRefresh) {
      return activeRefresh;
    }

    let refresh!: Promise<CampusTrainingDashboardResponse>;
    refresh = this.loadDashboard(month, requestKey, forceRefresh).finally(
      () => {
        if (this.activeRefreshes.get(requestKey) === refresh) {
          this.activeRefreshes.delete(requestKey);
        }
      },
    );
    this.activeRefreshes.set(requestKey, refresh);
    return refresh;
  }

  refresh(month?: string): Promise<CampusTrainingDashboardResponse> {
    return this.getDashboard(month, true);
  }

  async getMonthlyPatrolParticipation(
    month: string,
  ): Promise<Array<TrainingParticipation & { assignments: number; signedIn: number; passed: number }>> {
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) {
      throw new Error('月度培训月份无效');
    }
    const readStartedAt = Date.now();
    const [entries, personnel] = await Promise.all([
      this.readTrainingTables(
        TRAINING_DASHBOARD_TABLE_CONFIGS.filter(
          ({ key }) => PARTICIPATION_SOURCE_KEYS.includes(key),
        ),
        true,
      ),
      this.readParticipationPersonnel(),
      this.loadStoredSources(),
    ]);
    if (!personnel) throw new Error('人员岗位数据暂不可用');
    const dashboard = mapCampusTrainingDashboard(
      buildTrainingSources(entries),
      month,
      new Date().toISOString(),
      readTrainingPassScore(),
      personnel,
    );
    const progress = summarizeTrainingParticipation(dashboard.details.participants);
    const bundle = this.lastGoodSources;
    if (bundle && Date.parse(bundle.syncedAt) <= readStartedAt) {
      // The next dashboard read should see the same training detail as the card.
      this.lastGoodSources = {
        ...bundle,
        sources: { ...bundle.sources, ...Object.fromEntries(entries) },
      };
      this.lastGoodSnapshots.clear();
    }
    return dashboard.participation.flatMap(item => {
      const counts = progress.get(item.building);
      if (!counts?.total) return [];
      return [{
        ...item,
        trainingCompletionRate: trainingParticipationRate(counts.signedIn, counts.total)!,
        assessmentPassRate: trainingParticipationRate(counts.passed, counts.total),
        assignments: counts.total,
        signedIn: counts.signedIn,
        passed: counts.passed,
      }];
    });
  }

  async getMonthlyPatrolProgress(month: string, includeCompleted = false): Promise<MonthlyPatrolProgressSection> {
    const participation = await this.getMonthlyPatrolParticipation(month);
    const totals = participation.reduce((sum, row) => ({
      assignments: sum.assignments + row.assignments,
      signedIn: sum.signedIn + row.signedIn,
      passed: sum.passed + row.passed,
    }), { assignments: 0, signedIn: 0, passed: 0 });
    const rates = ({ signedIn, passed, assignments }: typeof totals) =>
      `签到 ${formatTrainingParticipationPercent(signedIn, assignments)}，考核通过 ${formatTrainingParticipationPercent(passed, assignments)}`;
    return {
      summary: totals.assignments ? rates(totals) : '本月无应训人次',
      rows: participation
        .filter(row => includeCompleted || row.signedIn < row.assignments || row.passed < row.assignments)
        .map(row => ({ building: row.building, text: rates(row) })),
    };
  }

  private async loadDashboard(
    requestedMonth: string | undefined,
    requestKey: string,
    forceRefresh: boolean,
  ): Promise<CampusTrainingDashboardResponse> {
    if (!forceRefresh) {
      return this.loadDashboardWithoutBlocking(requestedMonth, requestKey);
    }

    try {
      await this.getLiveSources(true);
      const dashboard = await this.buildSourceDashboard(requestedMonth);
      this.cacheSnapshot(requestKey, dashboard);
      return dashboard;
    } catch {
      this.logger.warn('园区培训实时数据同步失败');
    }
    await this.loadStoredSources();
    const dashboard = await this.buildSourceDashboard(requestedMonth);
    this.cacheSnapshot(requestKey, dashboard);
    return dashboard;
  }

  private async loadDashboardWithoutBlocking(
    requestedMonth: string | undefined,
    requestKey: string,
  ): Promise<CampusTrainingDashboardResponse> {
    await this.loadStoredSources();
    const refreshDue = this.retrySourcesAt !== null
      ? Date.now() >= this.retrySourcesAt
      : !this.lastGoodSources ||
        Date.now() - this.lastGoodSources.cachedAt >= SOURCE_BUNDLE_CACHE_TTL_MS;
    if (refreshDue) {
      this.refreshSourcesInBackground();
    }
    const dashboard = await this.buildSourceDashboard(requestedMonth);
    this.cacheSnapshot(requestKey, dashboard);
    return dashboard;
  }

  private loadStoredSources(): Promise<void> {
    if (this.lastGoodSources) return Promise.resolve();
    if (!this.storedSourceLoad) {
      this.storedSourceLoad = readTrainingDashboardSourceSnapshot()
        .then((stored) => {
          if (!stored || this.lastGoodSources) return;
          assertAllSourcesQuality(stored.sources);
          this.lastGoodSources = {
            sources: stored.sources,
            cachedAt: 0,
            syncedAt: stored.savedAt,
          };
        })
        .catch(() => {
          this.logger.warn('园区培训持久快照不可用');
        });
    }
    return this.storedSourceLoad;
  }

  private async buildSourceDashboard(
    requestedMonth: string | undefined,
  ): Promise<CampusTrainingDashboardResponse> {
    const personnel = this.lastGoodSources ? await this.readParticipationPersonnel() : [];
    const bundle = this.lastGoodSources;
    const dashboard = buildCheckedDashboard(
      bundle?.sources ?? emptyTrainingSources(),
      requestedMonth,
      bundle?.syncedAt ?? '',
      personnel,
    );
    if (this.activeSourceRefresh) {
      return {
        ...dashboard,
        sourceStatus: 'refreshing',
        errorMessage: BACKGROUND_SYNC_MESSAGE,
      };
    }
    return this.retrySourcesAt !== null
      ? markSnapshotStale(
          dashboard,
          this.lastGoodSources
            ? STALE_ERROR_MESSAGE
            : '源数据同步失败，请刷新重试',
        )
      : dashboard;
  }

  private refreshSourcesInBackground(): void {
    if (this.activeSourceRefresh) return;
    void this.getLiveSources(true).catch(() => {
      this.logger.warn('园区培训后台数据同步失败');
    });
  }

  private getLiveSources(
    forceRefresh: boolean,
  ): Promise<TrainingDashboardSources> {
    if (
      !forceRefresh &&
      this.lastGoodSources &&
      Date.now() - this.lastGoodSources.cachedAt < SOURCE_BUNDLE_CACHE_TTL_MS
    ) {
      return Promise.resolve(this.lastGoodSources.sources);
    }
    if (this.activeSourceRefresh) {
      return this.activeSourceRefresh;
    }

    this.retrySourcesAt = null;
    this.lastGoodSnapshots.clear();
    let refresh!: Promise<TrainingDashboardSources>;
    refresh = this.loadLiveSources(forceRefresh)
      .then((sources) => {
        const syncedAt = new Date().toISOString();
        this.lastGoodSources = { sources, cachedAt: Date.now(), syncedAt };
        void writeTrainingDashboardSourceSnapshot(sources, syncedAt).catch(
          () => {
            this.logger.warn('园区培训完整源快照写入失败');
          },
        );
        return sources;
      })
      .catch((error: unknown) => {
        this.retrySourcesAt = Date.now() + SOURCE_RETRY_DELAY_MS;
        throw error;
      })
      .finally(() => {
        if (this.activeSourceRefresh === refresh) {
          this.activeSourceRefresh = null;
          this.lastGoodSnapshots.clear();
        }
      });
    this.activeSourceRefresh = refresh;
    return refresh;
  }

  private async loadLiveSources(
    forceRefresh: boolean,
  ): Promise<TrainingDashboardSources> {
    const entries = await this.readTrainingTables(TRAINING_DASHBOARD_TABLE_CONFIGS, forceRefresh);
    const sources = buildTrainingSources(entries);
    assertAllSourcesQuality(sources);
    return sources;
  }

  private async readTrainingTables(configs: readonly TrainingTableConfig[], forceRefresh: boolean) {
    const appToken = await this.resolveAppToken();
    return Promise.all(
      configs.map(async (config) => {
        try {
          const read = (fieldNames: readonly string[]) => fetchBitableRecords(this.httpService, {
            appToken,
            tableId: getTrainingTableId(config),
            tableName: config.tableName,
            fieldNames,
            cacheTtlMs: BITABLE_RECORD_CACHE_TTL_MS,
            forceRefresh,
            strict: true,
            validateRecords: (items) =>
              assertTrainingTableQuality(config, items),
          });
          const records = await read(config.fieldNames).catch((error: unknown) => {
            if (config.key === 'activeStats' && trainingFeishuCode(error) === 1254045) {
              return read(LEGACY_ACTIVE_STATS_FIELDS);
            }
            throw error;
          });
          return [config.key, records] as const;
        } catch (error: unknown) {
          const code = trainingFeishuCode(error);
          const reason = code === undefined ? '' : `（飞书错误码 ${code}）`;
          this.logger.warn(`园区培训来源读取失败：${config.tableName}${reason}`);
          throw error;
        }
      }),
    );
  }

  private async readParticipationPersonnel(): Promise<ActivePersonnelDirectoryEntry[] | null> {
    const source = activePersonnelSource();
    try {
      const cached = await readCachedActivePersonnel(source).catch(() => null);
      const people = cached?.selectablePersonnel ?? cached?.personnel ?? [];
      if (!cached?.snapshot.stale && people.some(person => person.position || person.systemPosition)) return people;

      const configured = readEmployeeOnboardingConfig();
      const appToken = await resolveBitableAppToken(this.httpService, {
        appToken: source.appToken || configured.appToken,
        wikiToken: configured.wikiToken,
        tableName: '在职人员',
      });
      const tableId = source.appToken ? source.tableId : configured.tableId;
      const records = await fetchBitableRecords(this.httpService, {
        appToken,
        tableId,
        viewId: tableId === source.tableId ? source.viewId : undefined,
        tableName: '在职人员',
        fieldNames: ['姓名', '员工姓名', '机楼/专业', '岗位', '体系岗位', '离职/异动情况'],
        cacheTtlMs: BITABLE_RECORD_CACHE_TTL_MS,
        allowStale: false,
        strict: true,
      });
      const directory = buildActivePersonnelDirectory({ records, fetchedAt: Date.now(), expiresAt: Date.now() + BITABLE_RECORD_CACHE_TTL_MS });
      const entries = directory.selectablePersonnel ?? directory.personnel;
      return entries.some(person => person.position || person.systemPosition) ? entries : null;
    } catch {
      this.logger.warn('月度培训暂无法核对人员岗位');
      return null;
    }
  }

  private resolveAppToken(): Promise<string> {
    const configuredAppToken = readEnv('FEISHU_TRAINING_APP_TOKEN');
    if (configuredAppToken) {
      return Promise.resolve(configuredAppToken);
    }
    if (!this.appTokenPromise) {
      const wikiToken =
        readEnv('FEISHU_TRAINING_WIKI_TOKEN') || DEFAULT_TRAINING_WIKI_TOKEN;
      this.appTokenPromise = resolveBitableAppToken(this.httpService, {
        wikiToken,
        tableName: SOURCE_NAME,
      }).catch((error: unknown) => {
        this.appTokenPromise = null;
        throw error;
      });
    }
    return this.appTokenPromise;
  }

  private cacheSnapshot(
    requestKey: string,
    snapshot: CampusTrainingDashboardResponse,
  ): void {
    const cacheEntry: CachedDashboardSnapshot = {
      snapshot,
      cachedAt: Date.now(),
    };
    this.setCacheEntry(requestKey, cacheEntry);
    this.setCacheEntry(snapshot.month, cacheEntry);
    while (this.lastGoodSnapshots.size > MAX_SNAPSHOT_CACHE_KEYS) {
      const oldestKey = this.lastGoodSnapshots.keys().next().value as
        | string
        | undefined;
      if (!oldestKey) break;
      this.lastGoodSnapshots.delete(oldestKey);
    }
  }

  private setCacheEntry(key: string, entry: CachedDashboardSnapshot): void {
    this.lastGoodSnapshots.delete(key);
    this.lastGoodSnapshots.set(key, entry);
  }
}

function buildTrainingSources(
  entries: ReadonlyArray<readonly [TrainingSourceKey, BitableRecordItem[]]>,
): TrainingDashboardSources {
  const sources = emptyTrainingSources();
  for (const [key, records] of entries) {
    sources[key] = records;
  }
  return sources;
}

function emptyTrainingSources(): TrainingDashboardSources {
  return {
    activeStats: [],
    activeScores: [],
    activePlans: [],
    newHireScores: [],
    newHireCourses: [],
    newHirePlans: [],
    sharingSessions: [],
    sharingScores: [],
    sharingInterests: [],
  };
}

function assertAllSourcesQuality(sources: TrainingDashboardSources): void {
  for (const config of TRAINING_DASHBOARD_TABLE_CONFIGS) {
    assertTrainingTableQuality(config, sources[config.key]);
  }
}

function assertTrainingTableQuality(
  config: TrainingTableConfig,
  records: BitableRecordItem[],
): void {
  if (records.length === 0) {
    if (config.allowEmpty) return;
    throw new Error(`training source quality failed: ${config.tableName}`);
  }
  if (
    !records.some((record) =>
      config.qualityFieldGroups.some((fieldGroup) =>
        fieldGroup.every((fieldName) =>
          hasRealValue(record.fields?.[fieldName]),
        ),
      ),
    )
  ) {
    throw new Error(`training source quality failed: ${config.tableName}`);
  }
}

function hasRealValue(value: unknown): boolean {
  if (value === null || value === undefined) return false;
  if (typeof value === 'string') return value.trim().length > 0;
  if (typeof value === 'number') return Number.isFinite(value);
  if (typeof value === 'boolean') return true;
  if (Array.isArray(value)) return value.some(hasRealValue);
  if (typeof value === 'object') {
    return Object.values(value as Record<string, unknown>).some(hasRealValue);
  }
  return false;
}

function buildCheckedDashboard(
  sources: TrainingDashboardSources,
  requestedMonth: string | undefined,
  syncedAt: string,
  personnel: readonly ActivePersonnelDirectoryEntry[] | null,
): CampusTrainingDashboardResponse {
  const dashboard = {
    ...mapCampusTrainingDashboard(
      sources,
      requestedMonth,
      new Date().toISOString(),
      readTrainingPassScore(),
      personnel ?? [],
    ),
    // The selected month follows today's calendar, not an old snapshot's age.
    syncedAt,
  };
  if (!personnel) dashboard.details.participationRolesUnavailable = true;
  assertDashboardQuality(dashboard);
  return dashboard;
}

function readTrainingPassScore(): number {
  const raw = readEnv('FEISHU_TRAINING_PASS_SCORE')?.trim();
  if (!raw) return DEFAULT_TRAINING_PASS_SCORE;
  const configured = Number(raw);
  return Number.isFinite(configured) && configured >= 0 && configured <= 100
    ? configured
    : DEFAULT_TRAINING_PASS_SCORE;
}

function assertDashboardQuality(
  dashboard: CampusTrainingDashboardResponse,
): void {
  if (!/^\d{4}-\d{2}$/.test(dashboard.month)) {
    throw new Error('training dashboard quality failed');
  }
  assertFiniteNumbers(dashboard);
}

function assertFiniteNumbers(value: unknown): void {
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new Error('training dashboard quality failed');
    }
    return;
  }
  if (Array.isArray(value)) {
    value.forEach(assertFiniteNumbers);
    return;
  }
  if (value && typeof value === 'object') {
    Object.values(value as Record<string, unknown>).forEach(
      assertFiniteNumbers,
    );
  }
}

function markSnapshotStale(
  snapshot: CampusTrainingDashboardResponse,
  errorMessage = STALE_ERROR_MESSAGE,
): CampusTrainingDashboardResponse {
  const copy = JSON.parse(
    JSON.stringify(snapshot),
  ) as CampusTrainingDashboardResponse;
  return {
    ...copy,
    sourceStatus: 'stale',
    errorMessage,
  };
}
