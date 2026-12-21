import { businessAuthorizationIdentityKey, businessAuthorizationSnapshot, createBusinessPermissionEvaluator, hasPersonalCrossInspectionPage, isProfessionalBusinessPrincipal } from '../../../shared/business-permissions';
import { buildingScopeKey, roleBuildingOptions } from '../../../shared/building-access';
import { AccessConfigurationDirectory } from '../../common/access/access-configuration.directory';
import { normalizeAccessDisplayName } from '../../common/access/access-display-name';
import { matchesSelfServicePersonnelIdentity } from '../../common/access/self-service-applicant';
import { assertProfessionalRecordScope, filterProfessionalRecords, recordProfessionalSpecialty, scopeProfessionalBitableRecords } from '../../common/access/professional-record-scope';
import { HttpService } from '@nestjs/axios';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleDestroy,
  OnModuleInit,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import { existsSync, readFileSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import type {
  AliMonthlyQualityDataset,
  AliRiskInspectionDashboard,
  CrossInspectionGuide,
  CrossInspectionGuidePage,
  CrossInspectionGuideSource,
  CrossInspectionDashboard,
} from '../../../shared/risk-inspection.interface';
import type { AccessPrincipal } from '../../../shared/access-control.interface';
import type { MonthlyAlarmOverviewResponse } from '../../../shared/monthly-alarm-overview.interface';
import {
  parseFeishuBitableLink,
  readEnv,
} from '../../common/config/external-services.config';
import {
  type BitableRecordItem,
  type FeishuBitableAuthConfig,
  fetchBitableRecords,
  getBitableRecordsFetchedAt,
  getBitableSyncTime,
  isBitableRecordReadStale,
  extractDisplayText,
  getRecordId,
  getTenantAccessToken,
  invalidateBitableRecordCache,
  readLatestPersistedBitableRecordSnapshot,
  resolveBitableAppToken,
} from '../../common/feishu/bitable-direct-read';
import {
  buildActivePersonnelDirectory,
  DEFAULT_ACTIVE_PERSONNEL_TABLE_ID,
  DEFAULT_ACTIVE_PERSONNEL_VIEW_ID,
} from '../bitable-sync/active-personnel-directory';
import {
  mapAliMonthlyQualityDataset,
  qualityRecordBuildings,
  mapAliRiskInspectionDashboard,
  mapCrossInspectionGuides,
  mapCrossInspectionDashboard,
} from './risk-inspection.mapper';
import { mapMonthlyAlarmOverview } from './monthly-alarm-overview.mapper';
import { AliRiskIssueWriter, aliRiskRecordAuthority, canEditAliRiskIssue } from './ali-risk-issue-writer';
import { QualityFollowUpTaskStore, type QualityFollowUpTask } from './quality-follow-up-task.store';
import { qualitySupplementalText } from '../../../shared/quality-supplemental';
import { canDraftCrossIssueRectification, canEditCrossIssue, canManageCrossIssues, canReadCrossIssueAsMember, crossIssuePermissionBuilding, type CrossIssuePrincipal, CrossIssueWriter } from './cross-issue-writer';
import { CROSS_ISSUE_APP_TOKEN, CROSS_ISSUE_SOURCES, CROSS_ISSUE_SUMMARY_TABLE, crossIssueKind, crossIssueLinks, crossIssuePeople, ownsCrossIssueDetail } from './cross-issue-editor';

const ALI_TABLE_NAME = '现场风险检查-Ali';
const CROSS_TABLE_NAME = '交叉互查互纠';
const CROSS_GUIDE_TABLES = [
  {
    source: 'system',
    tableName: '风险排查标准-体系',
    sourceUrl:
      'https://vnet.feishu.cn/base/E8bybwfd6a3kAKsBPmCc2WA0nch?table=tblaK4n3JtsWDV3V',
  },
  {
    source: 'ali',
    tableName: '风险排查标准-阿里',
    sourceUrl:
      'https://vnet.feishu.cn/base/E8bybwfd6a3kAKsBPmCc2WA0nch?table=tblZkw7z0DmCnMGl',
  },
  {
    source: 'environment',
    tableName: '环境检查标准',
    sourceUrl:
      'https://vnet.feishu.cn/base/E8bybwfd6a3kAKsBPmCc2WA0nch?table=tblPqIuib8UjoNMp',
  },
] as const satisfies ReadonlyArray<{
  source: CrossInspectionGuideSource;
  tableName: string;
  sourceUrl: string;
}>;
const CACHE_TTL_MS = 5 * 60 * 1000;
const ALI_DEFAULT_SOURCE_URL =
  'https://vnet.feishu.cn/wiki/SOwsw315aiBJjgkl48ccoxIPntc?table=tblcTPsC1Z057ic8&view=vewD2Rmoz3';
const ALI_MONTHLY_QUALITY_TABLE_NAME = '阿里月度质量检查清单';
const ALI_MONTHLY_QUALITY_DEFAULT_SOURCE_URL =
  'https://vnet.feishu.cn/wiki/SOwsw315aiBJjgkl48ccoxIPntc?table=tbl2ukkCV1Fjh149&view=vewPxuzNcN';
const ALI_MONTHLY_QUALITY_RATING_TABLE_NAME = '阿里月度质量评级';
const ALI_MONTHLY_QUALITY_RATING_DEFAULT_SOURCE_URL =
  'https://vnet.feishu.cn/wiki/SOwsw315aiBJjgkl48ccoxIPntc?table=tblNXLt8mIDaaB2e&view=vewtVt4UKI';
const MONTHLY_ALARM_OVERVIEW_SOURCE_URL =
  'https://vnet.feishu.cn/wiki/SOwsw315aiBJjgkl48ccoxIPntc?table=tblqTFdVQNjRWKOK&view=vew8OzP7Nc';
const CROSS_DEFAULT_SOURCE_URL =
  'https://vnet.feishu.cn/base/E8bybwfd6a3kAKsBPmCc2WA0nch?table=tblskUG3o7nbJAoJ&view=vewRaApGY9';

function configuredCrossIssueSource(): boolean {
  try {
    const source = parseFeishuBitableLink(readEnv('FEISHU_RISK_INSPECTION_CROSS_SOURCE_URL') || CROSS_DEFAULT_SOURCE_URL);
    return source.appToken === CROSS_ISSUE_APP_TOKEN && source.tableId === CROSS_ISSUE_SUMMARY_TABLE;
  } catch {
    return false;
  }
}
const LOCAL_MONTHLY_REPORT_CONFIG =
  'D:\\ai\\codex\\阿里月报下载及邮件发送\\config.json';
const STALE_WARNING =
  '飞书实时数据暂时不可用，当前展示最近一次成功同步的数据。';
const MAX_QUALITY_EVIDENCE_BYTES = 20 * 1024 * 1024;

export interface RiskInspectionAliQuery {
  month?: string;
  refresh?: string;
}

export interface RiskInspectionAliMonthlyQualityQuery {
  refresh?: string;
}

export interface AliMonthlyQualityEvidenceFile {
  buffer: Buffer;
  contentType: string;
  fileName: string;
}

type MonthlyQualitySnapshot = {
  records: BitableRecordItem[];
  fetchedAt: number | null;
};

type MonthlyQualitySourceResult = MonthlyQualitySnapshot & {
  status: 'fresh' | 'stale' | 'error';
  warning: string;
};

// Quality ratings and issues both use 楼栋. Check every location before the
// display mapper reduces the label to one building.
function qualityScope(principal: AccessPrincipal | undefined, action: 'read' | 'update') {
  if (!principal || principal.role === 'admin' ||
      (!roleBuildingOptions(principal.role) && !isProfessionalBusinessPrincipal(principal))) return;
  const decide = createBusinessPermissionEvaluator(principal);
  const required = new Set([action, ...(principal.permissionRequirements || [])
    .filter(item => item.module === 'quality').map(item => item.action)]);
  if (principal.permissionContext?.module === 'quality') required.add(principal.permissionContext.action);
  const actions = [...required];
  return (record: BitableRecordItem) => {
    const buildings = qualityRecordBuildings(record);
    if (!buildings.length) return false;
    const specialty = recordProfessionalSpecialty(record);
    return buildings.every(building => actions.every(operation =>
      decide({ module: 'quality', action: operation, building, specialty }).allowed));
  };
}

export interface RiskInspectionCrossQuery {
  includeDetails?: string;
  month?: string;
  refresh?: string;
}

export interface RiskInspectionCrossGuideQuery {
  source?: string;
  query?: string;
  page?: string;
  pageSize?: string;
  refresh?: string;
}

@Injectable()
export class RiskInspectionService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(RiskInspectionService.name);
  private readonly processingQualityTaskIds = new Set<string>();
  private qualityTaskTimer: NodeJS.Timeout | null = null;
  private lastGoodAliRecords: BitableRecordItem[] | null = null;
  private lastGoodAliSyncedAt: string | null = null;
  private lastGoodAliMonthlyQualityIssues: MonthlyQualitySnapshot | null =
    null;
  private lastGoodAliMonthlyQualityRatings: MonthlyQualitySnapshot | null =
    null;
  private lastGoodCross: { source: string; records: BitableRecordItem[]; fetchedAt: number | null } | null = null;
  private readonly crossReads = new Map<string, Promise<BitableRecordItem[]>>();
  private readonly lastGoodCrossGuides = new Map<CrossInspectionGuideSource, {
    records: BitableRecordItem[]; guides: CrossInspectionGuide[]; syncedAt: string;
  }>();
  private lastGoodMonthlyAlarmRecords: BitableRecordItem[] | null = null;
  private lastGoodMonthlyAlarmReadAt: string | null = null;

  private readonly crossIssueWriter: CrossIssueWriter;
  private readonly aliRiskIssueWriter: AliRiskIssueWriter;

  constructor(
    private readonly httpService: HttpService,
    @Optional() private readonly qualityTaskStore?: QualityFollowUpTaskStore,
    @Optional() private readonly personnelDirectory?: AccessConfigurationDirectory,
  ) {
    this.aliRiskIssueWriter = new AliRiskIssueWriter(httpService, async () => {
      const source = parseFeishuBitableLink(readEnv('FEISHU_RISK_INSPECTION_ALI_SOURCE_URL') || ALI_DEFAULT_SOURCE_URL);
      const auth = resolveRiskInspectionAuth();
      const [appToken, tenant] = await Promise.all([
        resolveBitableAppToken(this.httpService, { appToken: source.appToken, wikiToken: source.wikiToken, tableName: ALI_TABLE_NAME, auth }),
        getTenantAccessToken(this.httpService, auth),
      ]);
      return { appToken, tableId: source.tableId, tenant };
    }, record => {
      const index = this.lastGoodAliRecords?.findIndex(item => item.record_id === record.record_id) ?? -1;
      if (index >= 0 && this.lastGoodAliRecords) this.lastGoodAliRecords[index] = record;
    });
    this.crossIssueWriter = new CrossIssueWriter(httpService, resolveRiskInspectionAuth, async () => {
      const directory = await this.loadActivePersonnelDirectory();
      const known = (this.lastGoodCross?.records || []).flatMap(record => crossIssuePeople(record.fields?.['问题提交人']));
      const active = (directory?.personnel || []).filter(person => person.openId)
        .map(person => ({ value: person.openId, label: person.name }));
      return [...known, ...active];
    }, configuredCrossIssueSource, record => {
      // An old in-flight read must not replace the record the user just saved.
      for (const key of this.crossReads.keys()) {
        if (!CROSS_GUIDE_TABLES.some(table => key.endsWith(table.sourceUrl))) this.crossReads.delete(key);
      }
      if (!this.lastGoodCross || this.lastGoodCross.source !== this.crossSource()) return;
      const records = this.lastGoodCross.records;
      const index = records.findIndex(item => item.record_id === record.record_id);
      if (index >= 0) records[index] = record;
      else records.push(record);
    });
  }

  onModuleInit(): void {
    if (!this.qualityTaskStore) return;
    this.qualityTaskTimer = setInterval(() => void this.runReadyQualityTasks(), 5_000);
    void this.runReadyQualityTasks();
  }

  onModuleDestroy(): void {
    if (this.qualityTaskTimer) clearInterval(this.qualityTaskTimer);
  }

  async acceptAliMonthlyQualitySupplemental(
    recordId: string,
    input: { supplemental?: unknown; expectedSupplemental?: unknown; clientMutationId?: unknown },
    principal?: AccessPrincipal,
  ) {
    if (!this.qualityTaskStore) throw new ServiceUnavailableException('问题跟进同步台账未配置');
    if (!principal || (!['admin', 'editor', 'building_admin', 'professional_admin', 'professional_engineer'].includes(principal.role) && !isProfessionalBusinessPrincipal(principal))) {
      throw new ForbiddenException('无权跟进质量问题');
    }
    if (!/^[a-z0-9_-]{1,128}$/iu.test(recordId)) {
      throw new BadRequestException('质量问题记录 ID 无效');
    }
    const supplemental = typeof input?.supplemental === 'string' ? qualitySupplementalText(input.supplemental) : '';
    const expectedSupplemental = typeof input?.expectedSupplemental === 'string'
      ? qualitySupplementalText(input.expectedSupplemental) : null;
    const clientMutationId = typeof input?.clientMutationId === 'string'
      ? input.clientMutationId.trim() : '';
    if (!supplemental || supplemental.length > 3000 || expectedSupplemental === null ||
      !/^[a-z0-9_-]{8,128}$/iu.test(clientMutationId)) {
      throw new BadRequestException('问题跟进内容或提交标识无效');
    }
    if (principal.role === 'building_admin' || (principal.role !== 'admin' && isProfessionalBusinessPrincipal(principal))) {
      await this.qualityRecordSource(recordId, principal, 'update');
    }
    const task = this.qualityTaskStore.create({
      recordId, supplemental, expectedSupplemental, clientMutationId,
      principal: businessAuthorizationSnapshot(principal),
    });
    setImmediate(() => void this.runReadyQualityTasks());
    return this.qualityTaskResponse(task);
  }

  getAliMonthlyQualitySupplementalTask(taskId: string, principal?: AccessPrincipal) {
    const task = this.qualityTaskStore?.get(taskId);
    if (task && principal && (principal.accountId || task.principal.accountId || isProfessionalBusinessPrincipal(principal) || isProfessionalBusinessPrincipal(task.principal)) &&
      businessAuthorizationIdentityKey(principal) !== businessAuthorizationIdentityKey(task.principal)) throw new NotFoundException('问题跟进任务不存在');
    if (!task || !principal || (!['admin', 'editor', 'building_admin', 'professional_admin', 'professional_engineer'].includes(principal.role) && !isProfessionalBusinessPrincipal(principal)) ||
      (principal.role !== 'admin' &&
        (principal.role !== task.principal.role || principal.purchaseBuilding !== task.principal.purchaseBuilding || buildingScopeKey(principal) !== buildingScopeKey(task.principal)))) {
      throw new NotFoundException('问题跟进任务不存在');
    }
    return this.qualityTaskResponse(task);
  }

  private qualityTaskResponse(task: QualityFollowUpTask) {
    return {
      taskId: task.id,
      recordId: task.recordId,
      clientMutationId: task.clientMutationId,
      supplemental: task.supplemental,
      syncStatus: task.status,
      message: task.message,
      ...(typeof task.currentSupplemental === 'string' ? { currentSupplemental: task.currentSupplemental } : {}),
    };
  }

  private async runReadyQualityTasks(): Promise<void> {
    if (!this.qualityTaskStore) return;
    try {
      for (const task of this.qualityTaskStore.listReady()) {
        void this.runQualityTask(task);
      }
    } catch (error) {
      this.logger.error(`问题跟进同步台账读取失败: ${String(error)}`);
    }
  }

  private async runQualityTask(task: QualityFollowUpTask): Promise<void> {
    if (!this.qualityTaskStore || this.processingQualityTaskIds.has(task.id)) return;
    this.processingQualityTaskIds.add(task.id);
    try {
      const running = this.qualityTaskStore.update(task.id, (current) => ({
        ...current,
        status: 'running',
        attempts: current.attempts + 1,
        nextRetryAt: null,
        message: '正在同步飞书多维表',
      }));
      await this.updateAliMonthlyQualitySupplemental(running.recordId, {
        supplemental: running.supplemental,
        expectedSupplemental: running.expectedSupplemental,
        clientMutationId: running.clientMutationId,
      }, running.principal);
      this.qualityTaskStore.update(task.id, (current) => ({
        ...current, status: 'success', message: '问题跟进已同步', nextRetryAt: null,
      }));
    } catch (error) {
      const permanent = error instanceof BadRequestException ||
        error instanceof ForbiddenException || error instanceof ConflictException;
      const retry = !permanent && task.attempts < 2;
      const message = error instanceof Error ? error.message : '问题跟进同步失败';
      const conflict = error instanceof ConflictException ? error.getResponse() : null;
      const currentSupplemental = conflict && typeof conflict === 'object' && 'currentSupplemental' in conflict &&
        typeof conflict.currentSupplemental === 'string' ? conflict.currentSupplemental : undefined;
      try {
        this.qualityTaskStore.update(task.id, (current) => ({
          ...current,
          status: retry ? 'pending' : 'error',
          message: retry ? '飞书同步暂时失败，正在重试' : message,
          nextRetryAt: retry ? new Date(Date.now() + 1_000 * (current.attempts + 1)).toISOString() : null,
          ...(currentSupplemental !== undefined ? { currentSupplemental } : {}),
        }));
      } catch (storeError) {
        this.logger.error(`问题跟进任务状态保存失败: ${String(storeError)}`);
      }
      this.logger.warn(`问题跟进同步失败: task=${task.id}, message=${message}`);
    } finally {
      this.processingQualityTaskIds.delete(task.id);
    }
  }

  async getMonthlyAlarmOverview(
    forceRefresh = false,
    principal?: AccessPrincipal,
  ): Promise<MonthlyAlarmOverviewResponse> {
    let records: BitableRecordItem[];
    let sourceStatus: MonthlyAlarmOverviewResponse['sourceStatus'] = 'ready';
    let warning = '';
    try {
      records = await this.fetchRecords(
        MONTHLY_ALARM_OVERVIEW_SOURCE_URL,
        '预期外告警跟进（来源阿里数据）',
        forceRefresh,
        false,
      );
      this.lastGoodMonthlyAlarmRecords = records;
      this.lastGoodMonthlyAlarmReadAt = new Date().toISOString();
    } catch {
      if (!this.lastGoodMonthlyAlarmRecords) {
        return {
          records: [],
          months: [],
          sourceStatus: 'error',
          syncedAt: null,
          warning: '月度告警数据读取失败，请重试。',
        };
      }
      records = this.lastGoodMonthlyAlarmRecords;
      sourceStatus = 'stale';
      warning = STALE_WARNING;
    }
    const mapped = mapMonthlyAlarmOverview(scopeProfessionalBitableRecords(principal, records));
    return {
      records: mapped,
      months: [...new Set(mapped.map((record) => record.month))]
        .sort()
        .reverse(),
      sourceStatus:
        sourceStatus === 'ready' && mapped.length === 0
          ? 'empty'
          : sourceStatus,
      syncedAt: this.lastGoodMonthlyAlarmReadAt,
      warning,
    };
  }

  async getMonthlyAlarmEvidence(
    recordId: string,
    index: string,
    principal?: AccessPrincipal,
  ): Promise<AliMonthlyQualityEvidenceFile> {
    if (!/^[a-z0-9_-]{1,128}$/iu.test(recordId)) {
      throw new BadRequestException('告警记录 ID 无效');
    }
    const evidenceIndex = Number(index);
    if (!Number.isSafeInteger(evidenceIndex) || evidenceIndex < 0) {
      throw new BadRequestException('告警截图序号无效');
    }
    const records =
      this.lastGoodMonthlyAlarmRecords ||
      (await this.fetchRecords(
        MONTHLY_ALARM_OVERVIEW_SOURCE_URL,
        '预期外告警跟进（来源阿里数据）',
        false,
        false,
      ));
    this.lastGoodMonthlyAlarmRecords = records;
    const record = records.find((item) => item.record_id === recordId);
    const images = record?.fields?.['备注截图'];
    const raw = Array.isArray(images) ? images[evidenceIndex] : null;
    if (!raw || typeof raw !== 'object')
      throw new NotFoundException('告警截图不存在');
    const image = raw as Record<string, unknown>;
    const fileToken = String(image.file_token || '').trim();
    if (!fileToken) throw new NotFoundException('告警截图不可用');
    try {
      const tenantAccessToken = await getTenantAccessToken(
        this.httpService,
        resolveRiskInspectionAuth(),
      );
      const file = await this.downloadQualityEvidence(
        fileToken,
        tenantAccessToken,
        String(image.url || '').trim(),
        String(image.tmp_url || '').trim(),
      );
      const contentType = normalizeEvidenceContentType(
        file.contentType,
        String(image.type || ''),
      );
      if (!contentType.startsWith('image/'))
        throw new BadRequestException('告警截图格式无效');
      return {
        ...file,
        contentType,
        fileName: normalizeEvidenceFileName(String(image.name || ''), 'image'),
      };
    } catch (error) {
      if (
        error instanceof BadRequestException ||
        error instanceof NotFoundException ||
        error instanceof ServiceUnavailableException
      ) {
        throw error;
      }
      throw new ServiceUnavailableException('告警截图暂时无法读取');
    }
  }

  async getAliDashboard(
    query: RiskInspectionAliQuery,
    principal?: AccessPrincipal,
  ): Promise<AliRiskInspectionDashboard> {
    const month = normalizeAliMonth(query.month);
    try {
      const records = await this.fetchRecords(
        readEnv('FEISHU_RISK_INSPECTION_ALI_SOURCE_URL') ||
          ALI_DEFAULT_SOURCE_URL,
        ALI_TABLE_NAME,
        isForceRefresh(query.refresh),
      );
      this.lastGoodAliRecords = records;
      this.lastGoodAliSyncedAt = getBitableSyncTime([getBitableRecordsFetchedAt(records)]);
      const dashboard = this.mapAliDashboard(records, month, this.lastGoodAliSyncedAt, principal);
      return isBitableRecordReadStale(records)
        ? { ...dashboard, sourceStatus: 'stale', warnings: [STALE_WARNING] }
        : dashboard;
    } catch {
      if (this.lastGoodAliRecords) {
        return {
          ...this.mapAliDashboard(this.lastGoodAliRecords, month, this.lastGoodAliSyncedAt, principal),
          sourceStatus: 'stale',
          warnings: [STALE_WARNING],
        };
      }
      throw new ServiceUnavailableException(
        '现场风险检查-Ali 数据暂时不可用，请稍后重试。',
      );
    }
  }

  private mapAliDashboard(records: BitableRecordItem[], month: string, syncedAt: string | null, principal?: AccessPrincipal) {
    const scoped = filterProfessionalRecords(principal, records, record => aliRiskRecordAuthority(record).specialty,
      record => aliRiskRecordAuthority(record).building);
    const dashboard = mapAliRiskInspectionDashboard(scoped, { month, syncedAt });
    if (principal) {
      const allowed = new Set(scoped.filter(record => canEditAliRiskIssue(principal, record)).map(record => record.record_id));
      for (const issues of [dashboard.issues, dashboard.unresolvedIssues, dashboard.overdueIssues]) {
        for (const issue of issues) issue.canEdit = allowed.has(issue.id);
      }
    }
    return dashboard;
  }

  getAliIssueEditor(recordId: string, principal?: AccessPrincipal) {
    return this.aliRiskIssueWriter.editor(recordId, principal);
  }

  updateAliIssue(recordId: string, input: { values?: unknown; revision?: unknown; clientMutationId?: unknown }, principal?: AccessPrincipal) {
    return this.aliRiskIssueWriter.save(recordId, input, principal);
  }

  async getAliMonthlyQuality(
    query: RiskInspectionAliMonthlyQualityQuery,
    principal?: AccessPrincipal,
  ): Promise<AliMonthlyQualityDataset> {
    const forceRefresh = isForceRefresh(query.refresh);
    const [issues, ratings, personnelDirectory] = await Promise.all([
      this.loadMonthlyQualitySource({
        sourceUrl:
          readEnv('FEISHU_RISK_INSPECTION_ALI_MONTHLY_QUALITY_SOURCE_URL') ||
          ALI_MONTHLY_QUALITY_DEFAULT_SOURCE_URL,
        tableName: ALI_MONTHLY_QUALITY_TABLE_NAME,
        forceRefresh,
        lastGood: this.lastGoodAliMonthlyQualityIssues,
        staleWarning:
          '问题清单实时数据暂时不可用，当前展示最近一次成功同步的数据。',
        errorWarning: '问题清单数据暂时不可用。',
        onSuccess: (snapshot) => {
          this.lastGoodAliMonthlyQualityIssues = snapshot;
        },
      }),
      this.loadMonthlyQualitySource({
        sourceUrl:
          readEnv(
            'FEISHU_RISK_INSPECTION_ALI_MONTHLY_QUALITY_RATING_SOURCE_URL',
          ) || ALI_MONTHLY_QUALITY_RATING_DEFAULT_SOURCE_URL,
        tableName: ALI_MONTHLY_QUALITY_RATING_TABLE_NAME,
        forceRefresh,
        lastGood: this.lastGoodAliMonthlyQualityRatings,
        staleWarning:
          '评级表实时数据暂时不可用，当前展示最近一次成功同步的数据。',
        errorWarning: '评级表数据暂时不可用。',
        onSuccess: (snapshot) => {
          this.lastGoodAliMonthlyQualityRatings = snapshot;
        },
      }),
      this.loadActivePersonnelDirectory(),
    ]);

    if (issues.status === 'error' && ratings.status === 'error') {
      throw new ServiceUnavailableException(
        '阿里月度质量评级与问题清单数据暂时不可用，请稍后重试。',
      );
    }

    // The complete view is only as recent as its oldest available source.
    const fetchedTimes = [issues, ratings]
      .filter((source) => source.status !== 'error')
      .map((source) => source.fetchedAt);
    const syncedAt = getBitableSyncTime(fetchedTimes);
    const allowed = qualityScope(principal, 'read');
    return mapAliMonthlyQualityDataset(allowed ? issues.records.filter(allowed) : issues.records,
      allowed ? ratings.records.filter(allowed) : ratings.records, {
      syncedAt,
      personnelDirectory,
      sources: {
        issues: {
          status: issues.status,
          sourceUpdatedAt: null,
          warning: issues.warning,
        },
        ratings: {
          status: ratings.status,
          sourceUpdatedAt: null,
          warning: ratings.warning,
        },
      },
    });
  }

  private async qualityRecordSource(recordId: string, principal: AccessPrincipal | undefined, action: 'read' | 'update') {
    if (!principal || (action === 'update' && !['admin', 'editor', 'building_admin', 'professional_admin', 'professional_engineer'].includes(principal.role) && !isProfessionalBusinessPrincipal(principal))) {
      throw new ForbiddenException('无权跟进质量问题');
    }
    if (!/^[a-z0-9_-]{1,128}$/iu.test(recordId)) {
      throw new BadRequestException('质量问题记录 ID 无效');
    }
    const source = parseFeishuBitableLink(
      readEnv('FEISHU_RISK_INSPECTION_ALI_MONTHLY_QUALITY_SOURCE_URL') ||
        ALI_MONTHLY_QUALITY_DEFAULT_SOURCE_URL,
    );
    const auth = resolveRiskInspectionAuth();
    const appToken = await resolveBitableAppToken(this.httpService, {
      appToken: source.appToken,
      wikiToken: source.wikiToken,
      tableName: ALI_MONTHLY_QUALITY_TABLE_NAME,
      auth,
    });
    const token = await getTenantAccessToken(this.httpService, auth);
    const url = `https://open.feishu.cn/open-apis/bitable/v1/apps/${encodeURIComponent(appToken)}/tables/${encodeURIComponent(source.tableId)}/records/${encodeURIComponent(recordId)}`;
    const allowed = qualityScope(principal, action);
    const readRecord = async (): Promise<BitableRecordItem> => {
      const response = await this.httpService.axiosRef.get(url, {
        headers: { Authorization: `Bearer ${token}` }, timeout: 20_000,
      });
      if (response.data?.code !== 0 || !response.data?.data?.record) {
        throw new ServiceUnavailableException('质量问题记录读取失败');
      }
      const record = response.data.data.record as BitableRecordItem;
      if (getRecordId(record) !== recordId || (allowed && !allowed(record)))
        throw new ForbiddenException('无权访问该质量问题，请核对楼栋及专业归属');
      return record;
    };
    const current = await readRecord();
    return { source, appToken, token, url, readRecord, current };
  }

  async getAliMonthlyQualitySupplemental(recordId: string, principal?: AccessPrincipal) {
    const { current } = await this.qualityRecordSource(recordId, principal, 'update');
    return { recordId, supplemental: qualitySupplementalText(current.fields?.['问题补充描述']) };
  }

  async updateAliMonthlyQualitySupplemental(
    recordId: string,
    input: {
      supplemental?: unknown;
      expectedSupplemental?: unknown;
      clientMutationId?: unknown;
    },
    principal?: AccessPrincipal,
  ): Promise<{ recordId: string; supplemental: string; clientMutationId: string; syncStatus: 'success' }> {
    if (!principal || (!['admin', 'editor', 'building_admin', 'professional_admin', 'professional_engineer'].includes(principal.role) && !isProfessionalBusinessPrincipal(principal))) {
      throw new ForbiddenException('无权跟进质量问题');
    }
    if (!/^[a-z0-9_-]{1,128}$/iu.test(recordId)) {
      throw new BadRequestException('质量问题记录 ID 无效');
    }
    const supplemental = typeof input?.supplemental === 'string'
      ? qualitySupplementalText(input.supplemental)
      : '';
    const expected = typeof input?.expectedSupplemental === 'string'
      ? qualitySupplementalText(input.expectedSupplemental)
      : null;
    const clientMutationId = typeof input?.clientMutationId === 'string'
      ? input.clientMutationId.trim()
      : '';
    if (!supplemental || supplemental.length > 3000 || expected === null ||
      !/^[a-z0-9_-]{8,128}$/iu.test(clientMutationId)) {
      throw new BadRequestException('问题跟进内容或提交标识无效');
    }

    const { source, appToken, token, url, readRecord, current } =
      await this.qualityRecordSource(recordId, principal, 'update');
    try {
      const currentText = qualitySupplementalText(current.fields?.['问题补充描述']);
      let confirmedText = currentText;
      if (currentText !== supplemental) {
        if (currentText !== expected) {
          throw new ConflictException({
            message: '该记录已有新的跟进内容，请核对最新内容后提交；你的草稿已保留',
            currentSupplemental: currentText,
          });
        }
        const response = await this.httpService.axiosRef.put(url, {
          fields: { 问题补充描述: supplemental },
        }, {
          headers: { Authorization: `Bearer ${token}` }, timeout: 30_000,
        });
        if (response.data?.code !== 0) {
          throw new ServiceUnavailableException('问题跟进写入飞书失败');
        }
        const confirmed = await readRecord();
        confirmedText = qualitySupplementalText(confirmed.fields?.['问题补充描述']);
      }
      if (confirmedText !== supplemental) {
        throw new ServiceUnavailableException('问题跟进回读未确认，请稍后重试');
      }
      if (this.lastGoodAliMonthlyQualityIssues) {
        this.lastGoodAliMonthlyQualityIssues = {
          ...this.lastGoodAliMonthlyQualityIssues,
          records: this.lastGoodAliMonthlyQualityIssues.records.map((item) =>
            item.record_id === recordId
              ? { ...item, fields: { ...item.fields, 问题补充描述: supplemental } }
              : item,
          ),
        };
      }
      invalidateBitableRecordCache({ appToken, tableId: source.tableId, deletePersisted: true });
      return { recordId, supplemental: confirmedText, clientMutationId, syncStatus: 'success' };
    } catch (error) {
      if (error instanceof BadRequestException || error instanceof ForbiddenException ||
        error instanceof ConflictException || error instanceof ServiceUnavailableException) {
        throw error;
      }
      throw new ServiceUnavailableException('问题跟进同步失败，请稍后重试');
    }
  }

  async getAliMonthlyQualityEvidence(
    recordId: string,
    kind: string,
    index: string,
    principal?: AccessPrincipal,
  ): Promise<AliMonthlyQualityEvidenceFile> {
    const normalizedRecordId = recordId.trim();
    if (!/^[a-z0-9_-]{1,128}$/iu.test(normalizedRecordId)) {
      throw new BadRequestException('质量问题记录 ID 无效');
    }
    if (kind !== 'image' && kind !== 'attachment') {
      throw new BadRequestException('质量问题证据类型无效');
    }
    const evidenceIndex = Number(index);
    if (!Number.isSafeInteger(evidenceIndex) || evidenceIndex < 0) {
      throw new BadRequestException('质量问题证据序号无效');
    }

    const records =
      this.lastGoodAliMonthlyQualityIssues?.records ||
      (await this.fetchRecords(
        readEnv('FEISHU_RISK_INSPECTION_ALI_MONTHLY_QUALITY_SOURCE_URL') ||
          ALI_MONTHLY_QUALITY_DEFAULT_SOURCE_URL,
        ALI_MONTHLY_QUALITY_TABLE_NAME,
        false,
      ));
    this.lastGoodAliMonthlyQualityIssues ??= {
      records,
      fetchedAt: getBitableRecordsFetchedAt(records) ?? null,
    };
    const listed = records.find(
      (candidate) => getRecordId(candidate) === normalizedRecordId,
    );
    const allowed = qualityScope(principal, 'read');
    if (allowed && (!listed || !allowed(listed))) throw new ForbiddenException('无权查看该质量问题证据');
    // A cached list must not authorize an attachment after its row was reassigned.
    const verified = allowed ? await this.qualityRecordSource(normalizedRecordId, principal, 'read') : undefined;
    const record = verified?.current ?? listed;
    const fieldName = kind === 'image' ? '问题图片' : '附件';
    const evidenceItems = record?.fields?.[fieldName];
    const rawEvidence = Array.isArray(evidenceItems)
      ? evidenceItems[evidenceIndex]
      : undefined;
    if (!rawEvidence || typeof rawEvidence !== 'object') {
      throw new NotFoundException('质量问题证据不存在');
    }
    const evidence = rawEvidence as Record<string, unknown>;
    const fileToken = String(evidence.file_token || '').trim();
    if (!fileToken) {
      throw new NotFoundException('质量问题证据文件不可用');
    }

    try {
      const tenantAccessToken = verified?.token ?? await getTenantAccessToken(
        this.httpService,
        resolveRiskInspectionAuth(),
      );
      const file = await this.downloadQualityEvidence(
        fileToken,
        tenantAccessToken,
        String(evidence.url || '').trim(),
        String(evidence.tmp_url || '').trim(),
      );
      return {
        ...file,
        contentType: normalizeEvidenceContentType(
          file.contentType,
          String(evidence.type || ''),
        ),
        fileName: normalizeEvidenceFileName(String(evidence.name || ''), kind),
      };
    } catch (error) {
      if (
        error instanceof BadRequestException ||
        error instanceof NotFoundException ||
        error instanceof ServiceUnavailableException
      ) {
        throw error;
      }
      throw new ServiceUnavailableException('质量问题证据暂时无法读取');
    }
  }

  private crossSource() {
    return readEnv('FEISHU_RISK_INSPECTION_CROSS_SOURCE_URL') || CROSS_DEFAULT_SOURCE_URL;
  }

  // Only share the raw reads. Each request still checks the caller's current scope.
  private readCrossTable(key: string, refresh: boolean, read: () => Promise<BitableRecordItem[]>) {
    const slot = (refresh ? 'refresh:' : 'read:') + key;
    const pending = this.crossReads.get('refresh:' + key) || this.crossReads.get(slot);
    if (pending) return pending;
    if (refresh) this.crossReads.delete('read:' + key);
    const request: Promise<BitableRecordItem[]> = read().then(rows => {
      if (this.crossReads.get(slot) === request) return rows;
      const newer = this.crossReads.get('refresh:' + key) || this.crossReads.get(slot);
      if (newer) return newer;
      throw new ServiceUnavailableException('互查数据已更新，请刷新后重试。');
    }).finally(() => {
      if (this.crossReads.get(slot) === request) this.crossReads.delete(slot);
    });
    this.crossReads.set(slot, request);
    return request;
  }

  async getCrossDashboard(
    query: RiskInspectionCrossQuery,
    principal?: AccessPrincipal,
  ): Promise<CrossInspectionDashboard> {
    const month = normalizeCrossMonth(query.month);
    const source = this.crossSource();
    const enabled = configuredCrossIssueSource();
    const refresh = isForceRefresh(query.refresh);
    const memberOnly = principal?.role === 'site_member';
    const issuePrincipal = this.resolveCrossIssuePrincipal(principal).catch(() => undefined);
    const warnings: string[] = [];
    let snapshot;
    try {
      const records = await this.readCrossTable(source, refresh, () =>
        this.fetchRecords(source, CROSS_TABLE_NAME, refresh, false));
      // An overlapping page can repeat a row. Use its latest version before checking the caller's scope.
      const byId = new Map<string, BitableRecordItem>();
      for (const record of records) {
        const id = getRecordId(record);
        if (!id) throw new ServiceUnavailableException('互查记录缺少标识。');
        const previous = byId.get(id);
        if (!previous || (previous.last_modified_time || 0) <= (record.last_modified_time || 0)) byId.set(id, record);
      }
      snapshot = { source, records: [...byId.values()], fetchedAt: getBitableRecordsFetchedAt(records) ?? null };
      this.lastGoodCross = snapshot;
    } catch {
      if (this.lastGoodCross?.source !== source) {
        throw new ServiceUnavailableException('交叉互查互纠数据暂时不可用，请稍后重试。');
      }
      snapshot = this.lastGoodCross;
      warnings.push(STALE_WARNING);
    }
    const stale = warnings.length > 0;
    const actor = await issuePrincipal;
    const needsSpecialty = !memberOnly && principal?.role !== 'admin' && isProfessionalBusinessPrincipal(principal);
    const decide = principal && !memberOnly && (roleBuildingOptions(principal.role) || needsSpecialty)
      ? createBusinessPermissionEvaluator(principal) : undefined;
    const canRead = (record: BitableRecordItem, building: string, summary?: BitableRecordItem) => {
      if (memberOnly) return canReadCrossIssueAsMember(actor, building, record);
      if (!decide) return true;
      const specialty = recordProfessionalSpecialty(record) || recordProfessionalSpecialty(summary);
      return decide({ module: 'risk', action: 'read', building, specialty }).allowed;
    };
    const scoped = snapshot.records.filter(record => canRead(record, crossIssuePermissionBuilding(record.fields?.['楼栋'])));
    const rectification = enabled ? await this.readCrossRectification(scoped, refresh && !stale, needsSpecialty || query.includeDetails === '1') : undefined;
    const dashboard = mapCrossInspectionDashboard(scoped, {
      month, syncedAt: new Date().toISOString(), details: rectification?.details,
      canReadDetail: (record, kind, detail) => {
        const building = crossIssuePermissionBuilding(record.fields?.['楼栋']);
        return !!building && building === crossIssuePermissionBuilding(detail.fields?.['飞检楼栋']) &&
          ownsCrossIssueDetail(kind, record, detail, true) && canRead(detail, building, record);
      },
      canEdit: record => enabled && canEditCrossIssue(actor, record),
      canDraftRectification: (record, kind, detail) => canDraftCrossIssueRectification(actor, kind, record, detail),
    });
    if (memberOnly && !actor?.crossIssueMemberBuildings?.length) warnings.push('暂无法核对当前账号的在职楼栋，请稍后重试或联系管理员。');
    if (rectification?.failedKinds?.length) warnings.push(`${rectification.failedKinds.join('、')}整改明细读取失败，请刷新重试。`);
    return {
      ...dashboard,
      syncedAt: getBitableSyncTime([snapshot.fetchedAt, ...(rectification?.sourceRecords || []).map(getBitableRecordsFetchedAt)]),
      sourceStatus: stale || rectification?.failedKinds?.length ? 'stale' : 'fresh',
      canManageIssues: enabled && canManageCrossIssues(actor),
      warnings: [...warnings, ...dashboard.warnings],
    };
  }

  async getCrossIssueEditor(kind: string, recordId: string | undefined, principal?: AccessPrincipal, targetKind?: string, includePeople = true) {
    return this.crossIssueWriter.editor(kind, recordId, await this.resolveCrossIssuePrincipal(principal), targetKind, includePeople);
  }

  async saveCrossIssue(kind: string, recordId: string | undefined, input: { values?: unknown; revision?: unknown; clientMutationId?: unknown; targetKind?: unknown }, principal?: AccessPrincipal) {
    return this.crossIssueWriter.save(kind, recordId, input, await this.resolveCrossIssuePrincipal(principal));
  }

  private async resolveCrossIssuePrincipal(principal?: AccessPrincipal): Promise<CrossIssuePrincipal | undefined> {
    if (principal?.role !== 'site_member') return principal;
    if (principal.requiresPasswordChange || !/^(?:feishu-|local-external-)[a-f0-9]{64}$/u.test(principal.accountId || '')) return undefined;
    const snapshot = await this.personnelDirectory?.read().catch(() => {
      throw new ServiceUnavailableException('人员楼栋暂时无法核对，请稍后重试');
    });
    const authority = snapshot?.personnelAuthority;
    if (!snapshot?.personnelComplete || !snapshot.activeMembersComplete || !authority || authority.source.appId !== snapshot.appId) return undefined;
    const matches = authority.people.filter(person => matchesSelfServicePersonnelIdentity(principal, {
      ...authority.source, recordId: person.recordId, openId: person.openId,
    }));
    const [person] = matches;
    const feishuLogin = principal.accountId?.startsWith('feishu-');
    if (matches.length !== 1 || person.type === 'duty_account' || !person.active || !person.buildings.length ||
      person.name !== normalizeAccessDisplayName(principal.displayName) ||
      !snapshot.activeMembers?.some(member => member.passwordAccountId === person.id && (!feishuLogin || !!member.openId && member.openId === person.openId)) ||
      !snapshot.employmentState?.entries.some(entry => entry.personnelIdentity === person.id && entry.inactive === false &&
        (!feishuLogin || entry.openId === person.openId))) return undefined;
    const crossIssueMemberPage = hasPersonalCrossInspectionPage(principal);
    return { ...principal, crossIssueMemberBuildings: person.buildings, crossIssueMemberPage };
  }

  private async readCrossRectification(records: BitableRecordItem[], forceRefresh: boolean, needsSpecialty = false) {
    const used = [...new Set(records.flatMap(record => {
      const kind = crossIssueKind(extractDisplayText(record.fields?.['类型']));
      return kind && crossIssueLinks(record.fields?.[CROSS_ISSUE_SOURCES[kind].label]).length === 1 ? [kind] : [];
    }))];
    const groups = await Promise.allSettled(used.map(kind => {
      const source = CROSS_ISSUE_SOURCES[kind];
      // Specialty columns vary between the three tables. Don't ask Feishu for a non-existent column.
      const fields = needsSpecialty ? undefined : ['飞检楼栋', '整改措施', '整改完成', '整改复核', '汇总表'];
      return this.readCrossTable(source.tableId + (fields ? ':projected' : ':full'), forceRefresh, () => fetchBitableRecords(this.httpService, {
        appToken: CROSS_ISSUE_APP_TOKEN, tableId: source.tableId, tableName: source.label + '问题整改',
        fieldNames: fields, cacheTtlMs: CACHE_TTL_MS, forceRefresh,
        strict: true, allowStale: false, auth: resolveRiskInspectionAuth(),
      }));
    }));
    const details = new Map<string, BitableRecordItem>();
    const failedKinds: string[] = [];
    const sourceRecords: BitableRecordItem[][] = [];
    groups.forEach((result, i) => {
      const kind = used[i];
      if (result.status === 'rejected') failedKinds.push(CROSS_ISSUE_SOURCES[kind].label);
      else {
        sourceRecords.push(result.value);
        for (const row of result.value) details.set(kind + ':' + getRecordId(row), row);
      }
    });
    return { details, failedKinds, sourceRecords };
  }

  async getCrossGuides(
    query: RiskInspectionCrossGuideQuery,
  ): Promise<CrossInspectionGuidePage> {
    const source = normalizeCrossGuideSource(query.source);
    const page = normalizePositiveInteger(query.page, 1, 'page');
    const pageSize = normalizePositiveInteger(
      query.pageSize,
      20,
      'pageSize',
      50,
    );
    const refresh = isForceRefresh(query.refresh);
    const tables = CROSS_GUIDE_TABLES.filter(table => source === 'all' || table.source === source);
    const reads = await Promise.allSettled(tables.map(table =>
      this.readCrossTable(table.sourceUrl, refresh, () => this.fetchRecords(table.sourceUrl, table.tableName, refresh, false))));
    const warnings: string[] = [];
    const guides: CrossInspectionGuide[] = [];
    let syncedAt = new Date().toISOString();
    let available = false;
    reads.forEach((read, index) => {
      const table = tables[index];
      let snapshot = this.lastGoodCrossGuides.get(table.source);
      if (read.status === 'rejected') {
        warnings.push(table.tableName + (snapshot ? '读取失败，显示上次同步数据。' : '暂不可用。'));
      } else if (snapshot?.records !== read.value) {
        const records = read.value;
        const items = mapCrossInspectionGuides({ system: [], ali: [], environment: [], [table.source]: records });
        snapshot = { records, guides: items, syncedAt: new Date().toISOString() };
        this.lastGoodCrossGuides.set(table.source, snapshot);
      }
      if (!snapshot) return;
      available = true;
      if (snapshot.syncedAt < syncedAt) syncedAt = snapshot.syncedAt;
      guides.push(...snapshot.guides);
    });
    if (!available) throw new ServiceUnavailableException('互查互纠标准与指引数据暂时不可用，请稍后重试。');
    return buildCrossGuidePage(guides, {
      query: query.query?.trim() || '', page, pageSize, syncedAt, warnings, sourceStatus: warnings.length ? 'stale' : 'fresh',
    });
  }

  private async fetchRecords(
    sourceUrl: string,
    tableName: string,
    forceRefresh: boolean,
    applySourceView = true,
  ): Promise<BitableRecordItem[]> {
    const source = parseFeishuBitableLink(sourceUrl);
    const auth = resolveRiskInspectionAuth();
    const appToken = await resolveBitableAppToken(this.httpService, {
      appToken: source.appToken,
      wikiToken: source.wikiToken,
      tableName,
      auth,
    });

    return fetchBitableRecords(this.httpService, {
      appToken,
      tableId: source.tableId,
      ...(applySourceView && source.viewId ? { viewId: source.viewId } : {}),
      ...(tableName === CROSS_TABLE_NAME || CROSS_GUIDE_TABLES.some(table => table.tableName === tableName)
        ? { allowStale: false } : {}),
      tableName,
      cacheTtlMs: CACHE_TTL_MS,
      forceRefresh,
      strict: true,
      auth,
    });
  }

  private async loadMonthlyQualitySource(options: {
    sourceUrl: string;
    tableName: string;
    forceRefresh: boolean;
    lastGood: MonthlyQualitySnapshot | null;
    staleWarning: string;
    errorWarning: string;
    onSuccess: (snapshot: MonthlyQualitySnapshot) => void;
  }): Promise<MonthlyQualitySourceResult> {
    try {
      const records = await this.fetchRecords(
        options.sourceUrl,
        options.tableName,
        options.forceRefresh,
      );
      const fetchedAt = getBitableRecordsFetchedAt(records) ?? null;
      const snapshot = { records, fetchedAt };
      options.onSuccess(snapshot);
      if (isBitableRecordReadStale(records) || (fetchedAt !== null && Date.now() - fetchedAt >= CACHE_TTL_MS)) {
        return {
          ...snapshot,
          status: 'stale',
          warning: `${options.tableName}缓存已到期，当前展示最近一次成功同步的数据。`,
        };
      }
      return { ...snapshot, status: 'fresh', warning: '' };
    } catch {
      if (options.lastGood) {
        return {
          ...options.lastGood,
          status: 'stale',
          warning: options.staleWarning,
        };
      }
      return { records: [], fetchedAt: null, status: 'error', warning: options.errorWarning };
    }
  }

  private async loadActivePersonnelDirectory() {
    try {
      const snapshot = await readLatestPersistedBitableRecordSnapshot({
        tableId: DEFAULT_ACTIVE_PERSONNEL_TABLE_ID,
        viewId: DEFAULT_ACTIVE_PERSONNEL_VIEW_ID,
        tableName: '在职人员',
      });
      return snapshot ? buildActivePersonnelDirectory(snapshot) : undefined;
    } catch {
      return undefined;
    }
  }

  private async downloadQualityEvidence(
    fileToken: string,
    tenantAccessToken: string,
    sourceDownloadUrl = '',
    sourceBatchUrl = '',
  ): Promise<{ buffer: Buffer; contentType: string }> {
    let downloadUrl = isAllowedFeishuEvidenceUrl(sourceDownloadUrl)
      ? sourceDownloadUrl
      : '';
    if (!downloadUrl) {
      const defaultBatchUrl =
        'https://open.feishu.cn/open-apis/drive/v1/medias/batch_get_tmp_download_url' +
        `?file_tokens=${encodeURIComponent(fileToken)}`;
      const batchUrl = isAllowedFeishuEvidenceUrl(sourceBatchUrl)
        ? sourceBatchUrl
        : defaultBatchUrl;
      try {
        const batchResponse = await this.httpService.axiosRef.get(batchUrl, {
          headers: { Authorization: `Bearer ${tenantAccessToken}` },
          timeout: 20_000,
        });
        downloadUrl = extractFeishuTmpDownloadUrl(batchResponse.data);
      } catch {
        downloadUrl = '';
      }
    }
    const resolvedUrl =
      downloadUrl ||
      `https://open.feishu.cn/open-apis/drive/v1/medias/${encodeURIComponent(fileToken)}/download`;
    if (!isAllowedFeishuEvidenceUrl(resolvedUrl)) {
      throw new ServiceUnavailableException('质量问题证据下载地址无效');
    }

    const response = await this.httpService.axiosRef.get<ArrayBuffer>(
      resolvedUrl,
      {
        responseType: 'arraybuffer',
        headers: resolvedUrl.includes('open.feishu.cn/open-apis/')
          ? { Authorization: `Bearer ${tenantAccessToken}` }
          : undefined,
        timeout: 20_000,
        maxContentLength: MAX_QUALITY_EVIDENCE_BYTES,
        maxBodyLength: MAX_QUALITY_EVIDENCE_BYTES,
      },
    );
    const buffer = Buffer.from(response.data);
    if (buffer.length > MAX_QUALITY_EVIDENCE_BYTES) {
      throw new BadRequestException('质量问题证据超过 20MB 限制');
    }
    const headerContentType = response.headers?.['content-type'];
    return {
      buffer,
      contentType:
        typeof headerContentType === 'string' ? headerContentType : '',
    };
  }
}

interface CrossGuidePageOptions {
  query: string;
  page: number;
  pageSize: number;
  syncedAt: string;
  sourceStatus: 'fresh' | 'stale';
  warnings: string[];
}

function buildCrossGuidePage(
  guides: readonly CrossInspectionGuide[],
  options: CrossGuidePageOptions,
): CrossInspectionGuidePage {
  const query = options.query.toLocaleLowerCase('zh-CN');
  const filtered = !query ? guides : guides.filter((guide) =>
    [
      guide.code,
      guide.category,
      guide.subcategory,
      guide.item,
      guide.standard,
      guide.method,
      guide.level,
      guide.cycle,
      guide.applicability,
    ]
      .join(' ')
      .toLocaleLowerCase('zh-CN')
      .includes(query));
  const totalPages = Math.max(1, Math.ceil(filtered.length / options.pageSize));
  const page = Math.min(options.page, totalPages);
  const start = (page - 1) * options.pageSize;

  return {
    items: filtered.slice(start, start + options.pageSize),
    total: filtered.length,
    page,
    pageSize: options.pageSize,
    totalPages,
    sourceStatus: options.sourceStatus,
    syncedAt: options.syncedAt,
    warnings: options.warnings,
  };
}

function extractFeishuTmpDownloadUrl(value: unknown): string {
  if (!value || typeof value !== 'object') return '';
  const payload = value as Record<string, unknown>;
  const data =
    payload.data && typeof payload.data === 'object'
      ? (payload.data as Record<string, unknown>)
      : payload;
  const urls = data.tmp_download_urls;
  if (Array.isArray(urls)) {
    for (const item of urls) {
      if (typeof item === 'string' && item.startsWith('https://')) return item;
      if (!item || typeof item !== 'object') continue;
      const candidate = item as Record<string, unknown>;
      const url = String(
        candidate.tmp_download_url ||
          candidate.tmpDownloadUrl ||
          candidate.url ||
          '',
      ).trim();
      if (url.startsWith('https://')) return url;
    }
  }
  const single = String(data.tmp_download_url || '').trim();
  return single.startsWith('https://') ? single : '';
}

function isAllowedFeishuEvidenceUrl(value: string): boolean {
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:') return false;
    const host = url.hostname.toLowerCase();
    return [
      'feishu.cn',
      'feishucdn.com',
      'larksuite.com',
      'larksuitecdn.com',
    ].some((suffix) => host === suffix || host.endsWith(`.${suffix}`));
  } catch {
    return false;
  }
}

function normalizeEvidenceContentType(
  responseType: string,
  sourceType: string,
): string {
  const candidate = (responseType || sourceType)
    .split(';', 1)[0]
    .trim()
    .toLowerCase();
  if (/^image\/(?:jpeg|png|webp|gif|bmp)$/u.test(candidate)) return candidate;
  if (candidate === 'application/pdf') return candidate;
  return 'application/octet-stream';
}

function normalizeEvidenceFileName(value: string, kind: string): string {
  const normalized = value
    .replace(/[\u0000-\u001f\u007f/\\]/gu, '_')
    .trim()
    .slice(0, 180);
  return normalized || (kind === 'image' ? '现场证据' : '问题附件');
}

function resolveRiskInspectionAuth(): FeishuBitableAuthConfig | undefined {
  const riskAuth = createCompleteAuth(
    readEnv('FEISHU_RISK_INSPECTION_APP_ID'),
    readEnv('FEISHU_RISK_INSPECTION_APP_SECRET'),
  );
  if (riskAuth) return riskAuth;

  const monthlyReportAuth = createCompleteAuth(
    readEnv('ALI_MONTHLY_REPORT_FEISHU_APP_ID'),
    readEnv('ALI_MONTHLY_REPORT_FEISHU_APP_SECRET'),
  );
  if (monthlyReportAuth) return monthlyReportAuth;

  for (const configPath of getRiskInspectionCredentialPaths()) {
    const fileAuth = readAuthFromConfig(configPath);
    if (fileAuth) return fileAuth;
  }

  return undefined;
}

function createCompleteAuth(
  appId: string,
  appSecret: string,
): FeishuBitableAuthConfig | undefined {
  const normalizedAppId = appId.trim();
  const normalizedAppSecret = appSecret.trim();
  if (!normalizedAppId || !normalizedAppSecret) return undefined;
  return {
    appId: normalizedAppId,
    appSecret: normalizedAppSecret,
  };
}

function getRiskInspectionCredentialPaths(): string[] {
  const emailAppDir = readEnv('ALI_MONTHLY_REPORT_EMAIL_APP_DIR');
  const candidates = [
    readEnv('FEISHU_RISK_INSPECTION_CREDENTIALS_CONFIG'),
    readEnv('ALI_MONTHLY_REPORT_CONFIG', ['ALI_REPORT_CONFIG']),
    join(process.cwd(), 'tools', 'ali-monthly-report', 'config.json'),
    emailAppDir ? join(resolveConfigPath(emailAppDir), 'config.json') : '',
    LOCAL_MONTHLY_REPORT_CONFIG,
  ];
  return [
    ...new Set(
      candidates
        .filter(Boolean)
        .map(resolveConfigPath)
        .filter((candidate) => existsSync(candidate)),
    ),
  ];
}

function resolveConfigPath(value: string): string {
  return isAbsolute(value) ? value : resolve(process.cwd(), value);
}

function readAuthFromConfig(
  configPath: string,
): FeishuBitableAuthConfig | undefined {
  try {
    const parsed = JSON.parse(readFileSync(configPath, 'utf8')) as Record<
      string,
      unknown
    >;
    return createCompleteAuth(
      String(parsed.feishu_app_id || ''),
      String(parsed.feishu_app_secret || ''),
    );
  } catch {
    return undefined;
  }
}

function normalizeAliMonth(value: string | undefined): string {
  const month = value?.trim() || currentShanghaiMonth();
  if (!/^\d{4}-(?:0[1-9]|1[0-2])$/u.test(month)) {
    throw new BadRequestException('month 必须使用 YYYY-MM 格式');
  }
  return month;
}

function normalizeCrossMonth(value: string | undefined): string | undefined {
  const month = value?.trim();
  if (!month) return undefined;
  if (!/^(?!0000)(?:(?:[1-9]|1[0-2])月|\d{4}-(?:0[1-9]|1[0-2])|\d{4}年(?:[1-9]|1[0-2])月)$/u.test(month)) {
    throw new BadRequestException('month 必须使用 YYYY-MM 或 YYYY年M月 格式');
  }
  return month;
}

function normalizeCrossGuideSource(
  value: string | undefined,
): 'all' | CrossInspectionGuideSource {
  const source = value?.trim() || 'all';
  if (!['all', 'system', 'ali', 'environment'].includes(source)) {
    throw new BadRequestException(
      'source 必须是 all、system、ali 或 environment',
    );
  }
  return source as 'all' | CrossInspectionGuideSource;
}

function normalizePositiveInteger(
  value: string | undefined,
  fallback: number,
  fieldName: string,
  max = Number.MAX_SAFE_INTEGER,
): number {
  if (!value?.trim()) return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > max) {
    throw new BadRequestException(`${fieldName} 必须是 1 到 ${max} 之间的整数`);
  }
  return parsed;
}

function currentShanghaiMonth(): string {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
  }).formatToParts(new Date());
  const values = Object.fromEntries(
    parts.map((part) => [part.type, part.value]),
  );
  return `${values.year}-${values.month}`;
}

function isForceRefresh(value: string | undefined): boolean {
  return value === '1' || value?.toLowerCase() === 'true';
}
