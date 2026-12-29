import type { HttpService } from '@nestjs/axios';
import { ServiceUnavailableException } from '@nestjs/common';
import {
  parseFeishuBitableLink,
  readEnv,
} from '../config/external-services.config';
import {
  calculateLeaveRequestImpact,
  getLeaveScheduleDateRange,
  type LeaveRequestImpactSchedule,
} from '../../../shared/leave-request-impact';
import type { MonthlyScheduleLeaveAssignment } from '../../../shared/api.interface';
import type { LeaveOriginalPostBackfill } from '../../../shared/leave-original-post-backfill';
import { readLocalLeaveProjection, resolveLocalLeaveProjection, type LocalLeaveProjectionState } from './leave-local-projection';
import {
  type BitableRecordItem,
  extractDateTimeIso,
  extractDateValue,
  extractDisplayText,
  extractDisplayValues,
  fetchBitableRecords,
  getBitableRecordCacheGeneration,
  getRecordId,
  normalizeBuildingForFrontend,
  normalizeShiftForFrontend,
  normalizeTeamForFrontend,
  pickField,
  readLatestPersistedBitableRecordSnapshot,
  resolveBitableAppToken,
  resolveBitableTableIdByName,
} from './bitable-direct-read';

const DEFAULT_LEAVE_REQUEST_SOURCE_URL =
  'https://vnet.feishu.cn/wiki/G7oUwGdwaiTmimk8i2ecGTWOn4d?table=tblpCzmTT3EapaUY&view=vewHyBE14E';
const LEAVE_APPROVAL_CACHE_TTL_MS = 15 * 60 * 1000;
const DEFAULT_LEAVE_APPROVAL_LOCAL_MAX_AGE_MS = 30 * 60 * 1000;
const LEAVE_APPROVAL_SOURCE_RETRY_DELAYS_MS = [1_000, 3_000];
const shanghaiApprovalDateTime = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});

export const SYSTEM_APPROVED_LEAVE_STAFF_FIELD = '__systemApprovedLeaveStaff';
export const SYSTEM_APPROVED_SUBSTITUTE_STAFF_FIELD =
  '__systemApprovedSubstituteStaff';
export const SYSTEM_APPROVED_TRAVEL_STAFF_FIELD = '__systemApprovedTravelStaff';
export const SYSTEM_APPROVED_LEAVE_ASSIGNMENTS_FIELD =
  '__systemApprovedLeaveAssignments';
export const SYSTEM_LEAVE_APPROVAL_VERIFIED_FIELD =
  '__systemLeaveApprovalVerified';
export const SYSTEM_APPROVED_POST_REPLACEMENTS_FIELD = '__systemApprovedPostReplacements';
export const SYSTEM_LEAVE_APPROVAL_ERROR_FIELD = '__systemLeaveApprovalError';

export interface ApprovedPostReplacement {
  requestRecordId: string;
  removedStaff: string;
  addedStaff: string;
}

type ProjectedLeaveAssignment = MonthlyScheduleLeaveAssignment & { isBusinessTravel?: true };

export const RAW_LEAVE_STAFF_FIELD_CANDIDATES = [
  'fld4xMPICY',
  '请假人员（请假表）',
  '请假人员',
] as const;

export const RAW_SUBSTITUTE_STAFF_FIELD_CANDIDATES = [
  'fldZnstUS3',
  '替班人员（请假表）',
  '替班人员',
  '替岗人员',
  '调岗人员',
] as const;

export const LEAVE_APPROVAL_COMPLETE_FIELD_CANDIDATES = [
  '系统审批完成标记',
  'fld1k05IQ9',
  '审批进度',
] as const;

export const LEAVE_PERSON_FIELD_CANDIDATES = [
  '休假人员姓名（程序）',
  'flduijG0rJ',
  '休假人员（文本）',
  'fldoiQwQuq',
  '休假人员',
] as const;

export const LEAVE_APPROVAL_FIELD_NAMES = [
  '系统审批完成标记',
  '系统影响排班记录ID',
  '休假人员姓名（程序）',
  '休假人员（文本）',
  '休假人员',
  '休假类型',
  '休假开始时间',
  '休假结束时间',
  '机楼',
  '班组',
  '班次（有关联）',
  '替班人员（填姓名）',
  '替班调整版本',
  '替班安排',
  '请假审批时间',
  '替班调整时间',
  '审批来源',
  '请假工作流状态',
] as const;

const LEAVE_SHIFT_DETAIL_FIELD_NAMES = [
  '请假记录ID',
  '班次键',
  '排班记录IDs',
  '替班人员姓名',
  '替班安排版本',
  '调整时间',
  '状态',
] as const;

const SCHEDULE_DATE_FIELD_CANDIDATES = [
  'fldZSaDbGf',
  '排班日期',
  '日期',
  'schedule_date',
  '排班日期（日期）',
] as const;
const SCHEDULE_BUILDING_FIELD_CANDIDATES = [
  'fldnP4gXMn',
  'fldUHstSKX',
  '机楼',
  '楼栋',
  '值守机楼',
] as const;
const SCHEDULE_TEAM_FIELD_CANDIDATES = [
  'fldE9Gwnk7',
  'fld5x9advB',
  '班组',
  '班别',
] as const;
const SCHEDULE_SHIFT_FIELD_CANDIDATES = [
  'fldqPpOgW5',
  '班次',
  '值班班次',
] as const;

export interface ApprovedLeaveRequest {
  recordId: string;
  leaveStaff: string[];
  substituteStaff: string[];
  startAt: string | null;
  endAt: string | null;
  building: string;
  team: string;
  shift: string;
  impactedScheduleRecordIds: string[];
  platformManaged?: boolean;
  manualBaseApproval?: boolean;
  workflowApproved?: boolean;
  isBusinessTravel?: boolean;
  assignmentRevision?: number;
  invalidAssignmentRevision?: boolean;
  requiresOriginalPostMetadata?: boolean;
  approvedAt?: string | null;
  substituteAdjustedAt?: string | null;
  shiftDetails?: ApprovedLeaveShiftDetail[];
  unavailableReason?: string;
  unavailableScheduleRecordIds?: string[];
}

export interface ApprovedLeaveShiftDetail {
  shiftKey: string;
  scheduleRecordIds: string[];
  substituteStaff: string[];
  revision: number;
  updatedAt?: string | null;
  originalPostBackfills?: LeaveOriginalPostBackfill[];
  substitutePersonRecordId?: string;
  substituteOpenId?: string;
}

export interface LeaveApprovalSnapshot {
  verified: boolean;
  requests: ApprovedLeaveRequest[];
}

export interface FetchLeaveApprovalSnapshotOptions {
  forceRefresh?: boolean;
  strict?: boolean;
  requirePersisted?: boolean;
}

interface PersistedLeaveApprovalSnapshot {
  records: BitableRecordItem[];
  fetchedAt: number;
  expiresAt: number;
  contentFingerprint?: string;
}

type LeaveApprovalCacheFailure = 'missing' | 'expired' | 'invalid' | 'persistence' | 'source_changed';

const leaveApprovalCacheMessages: Record<LeaveApprovalCacheFailure, string> = {
  missing: '请休假审批缓存尚未核验：缺少审批或替班明细快照',
  expired: '请休假审批缓存尚未核验：审批或替班明细快照已过期',
  invalid: '请休假审批缓存尚未核验：审批或替班资料读取失败',
  persistence: '请休假审批缓存尚未核验：审批或替班明细保存失败',
  source_changed: '请休假审批缓存尚未核验：审批或替班明细正在更新',
};

export class LeaveApprovalCacheError extends ServiceUnavailableException {
  constructor(readonly kind: LeaveApprovalCacheFailure) {
    super(leaveApprovalCacheMessages[kind]);
    this.name = 'LeaveApprovalCacheError';
  }
}

export interface CachedLeaveApprovalSnapshotState {
  snapshot: LeaveApprovalSnapshot;
  approvalFetchedAt: number | null;
  shiftDetailFetchedAt: number | null;
  failure?: LeaveApprovalCacheFailure;
}

let cachedParsedLeaveApprovalSnapshot: {
  sourceKey: string;
  fetchedAt: number;
  shiftDetailFetchedAt: number | null;
  maxAgeMs: number;
  snapshot: LeaveApprovalSnapshot;
} | null = null;
let resolvedLeaveSource: { key: string; appToken: string; shiftDetailTableId?: string } | undefined;
const verifiedLeaveRefreshes = new Map<string, Promise<LeaveApprovalSnapshot>>();

export function resolveLeaveApprovalSource(): {
  appToken: string;
  wikiToken: string;
  tableId: string;
} {
  const sourceUrl =
    readEnv('FEISHU_LEAVE_SUBSTITUTE_SOURCE_URL', [
      'FEISHU_LEAVE_REQUEST_SOURCE_URL',
    ]) || DEFAULT_LEAVE_REQUEST_SOURCE_URL;
  const parsed = parseFeishuBitableLink(sourceUrl);
  return {
    appToken:
      readEnv('FEISHU_LEAVE_SUBSTITUTE_APP_TOKEN', [
        'FEISHU_LEAVE_REQUEST_APP_TOKEN',
      ]) || parsed.appToken,
    wikiToken:
      readEnv('FEISHU_LEAVE_SUBSTITUTE_WIKI_TOKEN', [
        'FEISHU_LEAVE_REQUEST_WIKI_TOKEN',
      ]) || parsed.wikiToken,
    tableId:
      readEnv('FEISHU_LEAVE_SUBSTITUTE_TABLE_ID', [
        'FEISHU_LEAVE_REQUEST_TABLE_ID',
      ]) || parsed.tableId,
  };
}

export function isResolvedLeaveApprovalCacheScope(appToken: string, tableId: string): boolean {
  const source = resolveLeaveApprovalSource();
  const resolved = resolvedLeaveSource?.key === JSON.stringify(source) ? resolvedLeaveSource : undefined;
  const currentAppToken = source.appToken || resolved?.appToken;
  const detailTableId = readEnv('FEISHU_LEAVE_SHIFT_DETAIL_TABLE_ID') || resolved?.shiftDetailTableId;
  return Boolean(appToken && tableId && currentAppToken === appToken &&
    (source.tableId === tableId || detailTableId === tableId));
}

function getLeaveApprovalLocalMaxAgeMs(): number {
  const configured = Number(process.env.FEISHU_LEAVE_APPROVAL_LOCAL_MAX_AGE_MS);
  return Number.isFinite(configured) && configured > 0
    ? configured
    : DEFAULT_LEAVE_APPROVAL_LOCAL_MAX_AGE_MS;
}

export function buildCachedLeaveApprovalSnapshot(
  snapshot: PersistedLeaveApprovalSnapshot | null,
  nowMs = Date.now(),
  maxAgeMs = getLeaveApprovalLocalMaxAgeMs(),
  shiftDetailSnapshot: PersistedLeaveApprovalSnapshot | null = null,
  localProjection?: LocalLeaveProjectionState,
): LeaveApprovalSnapshot {
  if (
    !snapshot ||
    !Number.isFinite(snapshot.fetchedAt) ||
    snapshot.fetchedAt <= 0 ||
    nowMs - snapshot.fetchedAt > maxAgeMs
  ) {
    return { verified: false, requests: [] };
  }

  try {
    validateLeaveApprovalRecords(snapshot.records);
    const approvalSnapshot = buildLeaveApprovalSnapshot(snapshot.records);
    if (
      !shiftDetailSnapshot ||
      !Number.isFinite(shiftDetailSnapshot.fetchedAt) ||
      shiftDetailSnapshot.fetchedAt <= 0 ||
      nowMs - shiftDetailSnapshot.fetchedAt > maxAgeMs
    ) {
      return attachShiftDetails(approvalSnapshot, [], localProjection);
    }
    return attachShiftDetails(approvalSnapshot, shiftDetailSnapshot.records, localProjection);
  } catch {
    return { verified: false, requests: [] };
  }
}

export async function readCachedLeaveApprovalSnapshot(): Promise<LeaveApprovalSnapshot> {
  const state = await readCachedLeaveApprovalSnapshotState();
  return state.snapshot;
}

export async function readCachedLeaveApprovalSnapshotState(): Promise<CachedLeaveApprovalSnapshotState> {
  try {
    const source = resolveLeaveApprovalSource();
    if (!source.tableId) {
      return {
        snapshot: { verified: false, requests: [] },
        approvalFetchedAt: null,
        shiftDetailFetchedAt: null,
        failure: 'missing',
      };
    }
    const key = JSON.stringify(source);
    const resolved = resolvedLeaveSource?.key === key ? resolvedLeaveSource : undefined;
    const appToken = source.appToken || resolved?.appToken;
    if (!appToken) {
      return {
        snapshot: { verified: false, requests: [] },
        approvalFetchedAt: null,
        shiftDetailFetchedAt: null,
        failure: 'missing',
      };
    }
    const shiftDetailTableId = readEnv('FEISHU_LEAVE_SHIFT_DETAIL_TABLE_ID') || resolved?.shiftDetailTableId;
    const generations = () => [
      getBitableRecordCacheGeneration(appToken, source.tableId),
      shiftDetailTableId ? getBitableRecordCacheGeneration(appToken, shiftDetailTableId) : null,
    ].join(':');
    const before = generations();
    const [snapshot, shiftDetailSnapshot, localProjection] = await Promise.all([
      readCompatibleLeaveRequestSnapshot(appToken, source.tableId),
      shiftDetailTableId
        ? readCompatibleShiftDetailSnapshot(appToken, shiftDetailTableId)
        : Promise.resolve(null),
      readLocalLeaveProjection(),
    ]);
    if (before !== generations()) {
      return {
        snapshot: { verified: false, requests: [] },
        approvalFetchedAt: snapshot?.fetchedAt ?? null,
        shiftDetailFetchedAt: shiftDetailSnapshot?.fetchedAt ?? null,
        failure: 'source_changed',
      };
    }
    const nowMs = Date.now();
    const maxAgeMs = getLeaveApprovalLocalMaxAgeMs();
    const shiftDetailFetchedAt = shiftDetailSnapshot?.fetchedAt ?? null;
    const detailsFresh =
      shiftDetailSnapshot !== null &&
      Number.isFinite(shiftDetailSnapshot.fetchedAt) &&
      shiftDetailSnapshot.fetchedAt > 0 &&
      nowMs - shiftDetailSnapshot.fetchedAt <= maxAgeMs;
    // An empty, freshly verified approval set has no detail rows to depend on.
    const emptyApproval = !detailsFresh ? buildCachedLeaveApprovalSnapshot(snapshot, nowMs, maxAgeMs) : null;
    const shiftDetailIsFresh = detailsFresh || Boolean(emptyApproval?.verified && emptyApproval.requests.length === 0);
    const sourceKey = JSON.stringify([appToken, source.tableId, shiftDetailTableId, before,
      snapshot?.contentFingerprint, shiftDetailSnapshot?.contentFingerprint, localProjection.fingerprint]);
    if (
      snapshot &&
      cachedParsedLeaveApprovalSnapshot &&
      cachedParsedLeaveApprovalSnapshot.sourceKey === sourceKey &&
      cachedParsedLeaveApprovalSnapshot.fetchedAt === snapshot.fetchedAt &&
      cachedParsedLeaveApprovalSnapshot.shiftDetailFetchedAt ===
        shiftDetailFetchedAt &&
      cachedParsedLeaveApprovalSnapshot.maxAgeMs === maxAgeMs &&
      nowMs - snapshot.fetchedAt <= maxAgeMs &&
      shiftDetailIsFresh
    ) {
      return {
        snapshot: cachedParsedLeaveApprovalSnapshot.snapshot,
        approvalFetchedAt: snapshot.fetchedAt,
        shiftDetailFetchedAt,
      };
    }

    const parsedSnapshot: LeaveApprovalSnapshot = shiftDetailIsFresh
      ? buildCachedLeaveApprovalSnapshot(
          snapshot,
          nowMs,
          maxAgeMs,
          shiftDetailSnapshot,
          localProjection,
        )
      : { verified: false, requests: [] };
    if (parsedSnapshot.verified && snapshot) {
      cachedParsedLeaveApprovalSnapshot = {
        sourceKey,
        fetchedAt: snapshot.fetchedAt,
        shiftDetailFetchedAt,
        maxAgeMs,
        snapshot: parsedSnapshot,
      };
    } else {
      cachedParsedLeaveApprovalSnapshot = null;
    }
    return {
      snapshot: parsedSnapshot,
      approvalFetchedAt: snapshot?.fetchedAt ?? null,
      shiftDetailFetchedAt,
      ...(!parsedSnapshot.verified && {
        failure: !snapshot || (!shiftDetailIsFresh && !shiftDetailSnapshot)
          ? 'missing' as const
          : nowMs - snapshot.fetchedAt > maxAgeMs || !shiftDetailIsFresh
            ? 'expired' as const
            : 'invalid' as const,
      }),
    };
  } catch {
    return {
      snapshot: { verified: false, requests: [] },
      approvalFetchedAt: null,
      shiftDetailFetchedAt: null,
      failure: 'invalid',
    };
  }
}

/** A successful source read is only usable here after both required local files read back. */
export function refreshVerifiedLeaveApprovalSnapshot(httpService: HttpService): Promise<LeaveApprovalSnapshot> {
  const source = resolveLeaveApprovalSource();
  const key = JSON.stringify([source.appToken, source.wikiToken, source.tableId, readEnv('FEISHU_LEAVE_SHIFT_DETAIL_TABLE_ID')]);
  const existing = verifiedLeaveRefreshes.get(key);
  if (existing) return existing;

  const refresh = (async () => {
    for (let attempt = 0; ; attempt++) {
      try {
        return await refreshLeaveApprovalSnapshotOnce(httpService);
      } catch (error) {
        const delay = LEAVE_APPROVAL_SOURCE_RETRY_DELAYS_MS[attempt];
        if (!(error instanceof LeaveApprovalCacheError) || error.kind !== 'source_changed' || delay === undefined) {
          throw error;
        }
        // Keep retrying within the shared refresh so another caller cannot
        // start a competing fetch during the backoff.
        await new Promise<void>(resolve => setTimeout(resolve, delay));
      }
    }
  })().finally(() => {
    if (verifiedLeaveRefreshes.get(key) === refresh) verifiedLeaveRefreshes.delete(key);
  });
  verifiedLeaveRefreshes.set(key, refresh);
  return refresh;
}

async function refreshLeaveApprovalSnapshotOnce(httpService: HttpService): Promise<LeaveApprovalSnapshot> {
  const revisions: { appToken: string; tableId: string; generation: number }[] = [];
  const assertSourcesCurrent = () => {
    if (revisions.some(({ appToken, tableId, generation }) =>
      getBitableRecordCacheGeneration(appToken, tableId) !== generation
    )) {
      throw new LeaveApprovalCacheError('source_changed');
    }
  };

  try {
    await readLeaveApprovalSources(
      httpService,
      { forceRefresh: true, requirePersisted: true, includeLocalProjection: false },
      (appToken, tableId) => {
        assertSourcesCurrent();
        revisions.push({ appToken, tableId, generation: getBitableRecordCacheGeneration(appToken, tableId) });
      },
    );
  } catch (error) {
    assertSourcesCurrent();
    const message = error instanceof Error ? error.message : '';
    if (message === '数据在读取期间已变更，请重新读取' || message === 'LOCAL_SYNC_SNAPSHOT_INVALIDATED') {
      throw new LeaveApprovalCacheError('source_changed');
    }
    if (message === '本地数据缓存保存失败，请稍后重试') throw new LeaveApprovalCacheError('persistence');
    throw new LeaveApprovalCacheError('invalid');
  }
  // A main-table write may invalidate its persisted file while the detail
  // table is still being read. Keep the original generations through readback.
  assertSourcesCurrent();
  const state = await readCachedLeaveApprovalSnapshotState();
  assertSourcesCurrent();
  if (!state.snapshot.verified) throw new LeaveApprovalCacheError(state.failure || 'invalid');
  return state.snapshot;
}

export async function waitForLeaveScheduleCacheRecovery<T>(
  refresh: Promise<T>,
  pendingMessage: string,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      refresh,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(pendingMessage)), 30_000);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export function buildLeaveApprovalSnapshot(
  records: BitableRecordItem[],
  verified = true,
): LeaveApprovalSnapshot {
  if (!verified) {
    return { verified: false, requests: [] };
  }

  return {
    verified: true,
    requests: records
      .map(mapApprovedLeaveRequest)
      .filter((request): request is ApprovedLeaveRequest => Boolean(request)),
  };
}

export async function fetchLeaveApprovalSnapshot(
  httpService: HttpService,
  options: FetchLeaveApprovalSnapshotOptions = {},
): Promise<LeaveApprovalSnapshot> {
  try {
    const { records, detailRecords, localProjection } = await readLeaveApprovalSources(httpService, options);
    const snapshot = buildLeaveApprovalSnapshot(records);
    return snapshot.requests.length ? attachShiftDetails(snapshot, detailRecords, localProjection) : snapshot;
  } catch (error) {
    if (options.strict) throw error;
    return { verified: false, requests: [] };
  }
}

async function readLeaveApprovalSources(
  httpService: HttpService,
  options: FetchLeaveApprovalSnapshotOptions & { includeLocalProjection?: boolean },
  onSourceRead?: (appToken: string, tableId: string) => void,
): Promise<{ records: BitableRecordItem[]; detailRecords: BitableRecordItem[]; localProjection?: LocalLeaveProjectionState }> {
  const source = resolveLeaveApprovalSource();
  const appToken = await resolveBitableAppToken(httpService, {
    appToken: source.appToken,
    wikiToken: source.wikiToken,
    tableName: '请休假审批状态',
  });
  const key = JSON.stringify(source);
  if (resolvedLeaveSource?.key !== key || resolvedLeaveSource.appToken !== appToken) {
    resolvedLeaveSource = { key, appToken };
  }
  onSourceRead?.(appToken, source.tableId);
  const records = await fetchBitableRecords(httpService, {
    appToken,
    tableId: source.tableId,
    tableName: '请休假审批状态',
    fieldNames: [...LEAVE_APPROVAL_FIELD_NAMES],
    cacheTtlMs: LEAVE_APPROVAL_CACHE_TTL_MS,
    forceRefresh: Boolean(options.forceRefresh),
    allowStale: false,
    strict: true,
    validateRecords: validateLeaveApprovalRecords,
    requirePersisted: options.requirePersisted,
  });
  if (!Array.isArray(records)) {
    throw new Error('请休假审批状态返回格式无效');
  }
  if (!records.some(record => readApprovedLeaveStaff(record.fields || {}).length > 0)) {
    return { records, detailRecords: [] };
  }
  const detailTableId =
    readEnv('FEISHU_LEAVE_SHIFT_DETAIL_TABLE_ID') ||
    (await resolveBitableTableIdByName(httpService, {
      appToken,
      tableName: '请假替班班次明细',
    }));
  resolvedLeaveSource = { key, appToken, shiftDetailTableId: detailTableId };
  onSourceRead?.(appToken, detailTableId);
  const [detailRecords, localProjection] = await Promise.all([
    fetchBitableRecords(httpService, {
      appToken,
      tableId: detailTableId,
      tableName: '请假替班班次明细',
      cacheTtlMs: LEAVE_APPROVAL_CACHE_TTL_MS,
      requirePersisted: options.requirePersisted,
      forceRefresh: Boolean(options.forceRefresh),
      allowStale: false,
      strict: true,
    }),
    options.includeLocalProjection === false ? undefined : readLocalLeaveProjection(),
  ]);
  if (!Array.isArray(detailRecords)) throw new Error('请假替班班次明细返回格式无效');
  return { records, detailRecords, localProjection };
}

async function readCompatibleShiftDetailSnapshot(appToken: string | undefined, tableId: string): Promise<PersistedLeaveApprovalSnapshot | null> {
  const options = { appToken, tableId, tableName: '请假替班班次明细' };
  // The new column is optional on historical tables; full records do not request missing names.
  const full = await readLatestPersistedBitableRecordSnapshot(options);
  if (full && Date.now() - full.fetchedAt <= getLeaveApprovalLocalMaxAgeMs()) return full;
  const legacy = await readLatestPersistedBitableRecordSnapshot({ ...options, fieldNames: LEAVE_SHIFT_DETAIL_FIELD_NAMES });
  return legacy && (!full || legacy.fetchedAt > full.fetchedAt) ? legacy : full;
}

async function readCompatibleLeaveRequestSnapshot(appToken: string | undefined, tableId: string): Promise<PersistedLeaveApprovalSnapshot | null> {
  const options = { appToken, tableId, tableName: '请休假审批状态' };
  const current = await readLatestPersistedBitableRecordSnapshot({ ...options, fieldNames: LEAVE_APPROVAL_FIELD_NAMES });
  if (current && Date.now() - current.fetchedAt <= getLeaveApprovalLocalMaxAgeMs()) return current;
  const oldNames = LEAVE_APPROVAL_FIELD_NAMES.filter(name => name !== '休假人员姓名（程序）');
  const previousNames = oldNames.filter(name => name !== '休假类型');
  const [old, previous, legacy] = await Promise.all([
    readLatestPersistedBitableRecordSnapshot({ ...options, fieldNames: oldNames }),
    readLatestPersistedBitableRecordSnapshot({ ...options, fieldNames: previousNames }),
    readLatestPersistedBitableRecordSnapshot({ ...options, fieldNames: previousNames.filter((name) => name !== '替班安排') }),
  ]);
  return [old, previous, legacy].reduce(
    (newest, candidate) => candidate && (!newest || candidate.fetchedAt > newest.fetchedAt) ? candidate : newest,
    current,
  );
}

export function enrichScheduleRecordsWithLeaveApproval(
  records: BitableRecordItem[],
  snapshot: LeaveApprovalSnapshot,
): BitableRecordItem[] {
  const replacementsByRecord = new Map<string, ApprovedPostReplacement[]>();
  const errorsByRecord = new Map<string, string>();
  const addReplacement = (recordId: string, replacement: ApprovedPostReplacement) => {
    const current = replacementsByRecord.get(recordId) || [];
    if (current.some((item) => item.removedStaff === replacement.removedStaff && (item.addedStaff !== replacement.addedStaff || item.requestRecordId !== replacement.requestRecordId))) throw new Error('原岗补位安排冲突，请核对审批记录');
    if (!current.some((item) => item.removedStaff === replacement.removedStaff && item.addedStaff === replacement.addedStaff)) current.push(replacement);
    replacementsByRecord.set(recordId, current);
  };
  const requestsByScheduleRecord = new Map<string, ApprovedLeaveRequest[]>();
  const requestsByLeaveStaff = snapshot.verified
    ? indexApprovedRequestsByLeaveStaff(snapshot.requests, requestsByScheduleRecord, (request) => {
      if (request.unavailableReason) {
        for (const id of request.unavailableScheduleRecordIds || request.impactedScheduleRecordIds) errorsByRecord.set(id, request.unavailableReason);
        return;
      }
      for (const detail of request.shiftDetails || []) {
        if (!detail.originalPostBackfills?.length || detail.revision !== (request.assignmentRevision || 0)) continue;
        if (request.leaveStaff.length !== 1 || detail.substituteStaff.length !== 1) throw new Error('原岗补位对应人员不唯一');
        const primary = detail.substituteStaff[0];
        for (const recordId of detail.scheduleRecordIds) addReplacement(recordId, { requestRecordId: request.recordId, removedStaff: request.leaveStaff[0], addedStaff: primary });
        for (const backup of detail.originalPostBackfills) {
          if (!backup.substituteOpenId || !backup.substitutePersonRecordId || !backup.substituteName || !backup.group.scheduleRecordIds.length || backup.substituteName === primary) throw new Error('原岗补位安排不完整');
          for (const recordId of backup.group.scheduleRecordIds) {
            if (detail.scheduleRecordIds.includes(recordId)) throw new Error('原岗与请假岗位不能是同一排班记录');
            addReplacement(recordId, { requestRecordId: request.recordId, removedStaff: primary, addedStaff: backup.substituteName });
          }
        }
      }
    })
    : null;
  return records.map((record) => {
    const recordId = getRecordId(record);
    const error = errorsByRecord.get(recordId);
    const visibility = requestsByLeaveStaff
      ? resolveApprovedVisibilityForSchedule(record, requestsByLeaveStaff, requestsByScheduleRecord.get(recordId) || [])
      : { leaveStaff: [], substituteStaff: [], travelStaff: [], leaveAssignments: [] };
    return {
      ...record,
      fields: {
        ...(record.fields || {}),
        [SYSTEM_LEAVE_APPROVAL_VERIFIED_FIELD]: snapshot.verified && !error,
        [SYSTEM_LEAVE_APPROVAL_ERROR_FIELD]: error || '',
        [SYSTEM_APPROVED_LEAVE_STAFF_FIELD]: visibility.leaveStaff,
        [SYSTEM_APPROVED_SUBSTITUTE_STAFF_FIELD]: visibility.substituteStaff,
        [SYSTEM_APPROVED_TRAVEL_STAFF_FIELD]: visibility.travelStaff,
        [SYSTEM_APPROVED_LEAVE_ASSIGNMENTS_FIELD]: visibility.leaveAssignments,
        [SYSTEM_APPROVED_POST_REPLACEMENTS_FIELD]: replacementsByRecord.get(recordId) || [],
      },
    };
  });
}

export function readApprovedLeaveAssignmentsFromFields(
  fields: Record<string, unknown>,
): ProjectedLeaveAssignment[] {
  if (fields[SYSTEM_LEAVE_APPROVAL_VERIFIED_FIELD] !== true) return [];
  const value = fields[SYSTEM_APPROVED_LEAVE_ASSIGNMENTS_FIELD];
  if (!Array.isArray(value)) return [];

  return value.flatMap((item) => {
    if (!item || typeof item !== 'object') return [];
    const assignment = item as Record<string, unknown>;
    const requestRecordId = String(assignment.requestRecordId || '').trim();
    const leaveStaffName = String(assignment.leaveStaffName || '').trim();
    if (!requestRecordId || !leaveStaffName) return [];
    const leaveHours = assignment.leaveHours;
    return [
      {
        requestRecordId,
        leaveStaffName,
        substituteStaff: dedupeStaffNames(
          Array.isArray(assignment.substituteStaff)
            ? assignment.substituteStaff.map(String)
            : [],
        ),
        startAt:
          typeof assignment.startAt === 'string' ? assignment.startAt : null,
        endAt: typeof assignment.endAt === 'string' ? assignment.endAt : null,
        leaveHours:
          typeof leaveHours === 'number' && Number.isFinite(leaveHours)
            ? leaveHours
            : null,
        ...(assignment.isBusinessTravel === true ? { isBusinessTravel: true as const } : {}),
      },
    ];
  });
}

function validateLeaveApprovalRecords(records: BitableRecordItem[]): void {
  if (records.length === 0) return;
  const hasVisibleMarker = records.some(record => [
    '系统审批完成标记', '请假工作流状态', '审批进度', 'fld1k05IQ9',
  ].some(field => Object.hasOwn(record.fields || {}, field)));
  if (!hasVisibleMarker) {
    throw new Error('请休假审批完成标记不可用');
  }
}

function mapApprovedLeaveRequest(
  record: BitableRecordItem,
): ApprovedLeaveRequest | null {
  const fields = record.fields || {};
  const leaveStaff = readApprovedLeaveStaff(fields);
  if (leaveStaff.length === 0) return null;
  const leaveType = extractDisplayText(pickField(fields, ['休假类型'])).trim();
  const workflowApproved = isWorkflowApproved(fields);
  const platformApproval = isPlatformApproval(fields);
  const revisionText = extractDisplayText(pickField(fields, ['替班调整版本'])).trim();
  const invalidAssignmentRevision = revisionText !== '' && (!Number.isSafeInteger(Number(revisionText)) || Number(revisionText) < 0);

  return {
    recordId: getRecordId(record),
    leaveStaff,
    substituteStaff: extractStaffNames(
      pickField(fields, ['替班人员（填姓名）']),
    ),
    startAt: formatShanghaiLocalDateTime(pickField(fields, ['休假开始时间'])),
    endAt: formatShanghaiLocalDateTime(pickField(fields, ['休假结束时间'])),
    building: extractDisplayText(pickField(fields, ['机楼'])),
    team: extractDisplayText(pickField(fields, ['班组'])),
    shift: extractDisplayText(pickField(fields, ['班次（有关联）', '班次'])),
    impactedScheduleRecordIds: extractStaffNames(
      pickField(fields, ['系统影响排班记录ID']),
    ),
    ...(workflowApproved ? { workflowApproved: true } : {}),
    ...(!platformApproval && (leaveType || workflowApproved) && leaveType !== '差旅'
      ? { manualBaseApproval: true }
      : {}),
    ...(leaveType && platformApproval ? {
      platformManaged: true,
      isBusinessTravel: leaveType === '差旅',
    } : {}),
    assignmentRevision: readNonNegativeInteger(
      pickField(fields, ['替班调整版本']),
    ),
    ...(invalidAssignmentRevision ? { invalidAssignmentRevision: true } : {}),
    approvedAt: extractDateTimeIso(pickField(fields, ['请假审批时间'])) || null,
    substituteAdjustedAt:
      extractDateTimeIso(pickField(fields, ['替班调整时间'])) || null,
    ...(extractDisplayText(pickField(fields, ['替班安排'])).includes('原岗补位 ') ? { requiresOriginalPostMetadata: true } : {}),
  };
}

function readApprovedLeaveStaff(fields: Record<string, unknown>): string[] {
  return isLeaveApprovalComplete(fields)
    ? extractStaffNames(pickField(fields, [...LEAVE_PERSON_FIELD_CANDIDATES]))
    : [];
}

function attachShiftDetails(
  snapshot: LeaveApprovalSnapshot,
  records: BitableRecordItem[],
  localProjection?: LocalLeaveProjectionState,
): LeaveApprovalSnapshot {
  const detailsByLeaveRecordId = new Map<string, ApprovedLeaveShiftDetail[]>();
  const legacyMetadataRequests = new Set<string>();
  for (const record of records) {
    const fields = record.fields || {};
    if (extractDisplayText(pickField(fields, ['状态'])).trim() !== 'active') {
      continue;
    }
    const leaveRecordId = extractDisplayText(
      pickField(fields, ['请假记录ID']),
    ).trim();
    if (extractDisplayText(pickField(fields, ['原岗补位安排']))) legacyMetadataRequests.add(leaveRecordId);
    const shiftKey = extractDisplayText(pickField(fields, ['班次键'])).trim();
    const detailRevisionText = extractDisplayText(pickField(fields, ['替班安排版本'])).trim();
    if (detailRevisionText !== '' && (!Number.isSafeInteger(Number(detailRevisionText)) || Number(detailRevisionText) < 0)) continue;
    const revision = readNonNegativeInteger(
      pickField(fields, ['替班安排版本']),
    );
    const scheduleRecordIds = extractRecordIds(
      pickField(fields, ['排班记录IDs']),
    );
    const substituteStaff = extractStaffNames(
      pickField(fields, ['替班人员姓名']),
    );
    const updatedAt =
      extractDateTimeIso(pickField(fields, ['调整时间'])) || null;
    if (!leaveRecordId || !shiftKey || scheduleRecordIds.length === 0) continue;
    const detail = {
      shiftKey,
      scheduleRecordIds,
      substituteStaff,
      revision,
      updatedAt,
      substitutePersonRecordId: extractDisplayText(pickField(fields, ['替班人员记录ID'])).trim(),
      substituteOpenId: extractDisplayText(pickField(fields, ['替班人员OpenID'])).trim(),
    };
    const current = detailsByLeaveRecordId.get(leaveRecordId) || [];
    current.push(detail);
    detailsByLeaveRecordId.set(leaveRecordId, current);
  }
  return {
    verified: snapshot.verified,
    requests: snapshot.requests.map((request) => {
      const details = detailsByLeaveRecordId.get(request.recordId);
      const revision = request.assignmentRevision || 0;
      const current = details?.filter((detail) => detail.revision === revision);
      const application = localProjection?.applications.get(request.recordId) as {
        status?: string; resolvedAction?: string; snapshot?: { applicantName?: string };
      } | undefined;
      const locallyApproved = application?.resolvedAction === 'approve' &&
        ['approved', 'approved_syncing', 'sync_error'].includes(application.status ?? '') &&
        request.leaveStaff.length === 1 &&
        normalizeStaffName(application.snapshot?.applicantName ?? '') === normalizeStaffName(request.leaveStaff[0]);
      // The cloud workflow status may have been approved directly in Base
      // while no local approval task exists to write back the actual roster.
      const needsBackfill = request.workflowApproved && request.platformManaged &&
        !request.isBusinessTravel && !locallyApproved;
      const candidate = {
        ...request,
        ...(current ? { shiftDetails: current } : {}),
        ...(needsBackfill ? { manualBaseApproval: true } : {}),
      };
      const result = resolveLocalLeaveProjection(localProjection || { fingerprint: 'not-loaded', applications: new Map(), actions: new Map(), updates: new Map(), error: '原岗补位台账尚未读取' }, { ...candidate, ...(legacyMetadataRequests.has(request.recordId) ? { requiresOriginalPostMetadata: true } : {}) });
      if (result.kind === 'unavailable') return { ...candidate, substituteStaff: [], shiftDetails: [], unavailableReason: result.reason, unavailableScheduleRecordIds: result.scheduleRecordIds };
      if (result.kind === 'none') return candidate;
      const byShift = new Map(result.assignments.map(assignment => [assignment.shiftKey, assignment]));
      return { ...candidate, shiftDetails: (current || []).map(detail => ({ ...detail, ...(byShift.get(detail.shiftKey)?.originalPostBackfills?.length ? { originalPostBackfills: byShift.get(detail.shiftKey)!.originalPostBackfills } : {}) })) };
    }),
  };
}

function extractRecordIds(field: unknown): string[] {
  const values = extractDisplayValues(field);
  const result: string[] = [];
  for (const value of values) {
    try {
      const parsed = JSON.parse(value);
      if (Array.isArray(parsed)) {
        result.push(...parsed.map(String));
        continue;
      }
    } catch {
      // Fall through to the legacy delimiter representation.
    }
    result.push(...value.split(/[\s、,，;；/]+/u));
  }
  return [
    ...new Set(
      result
        .map((item) => item.trim().replace(/^[\["']+|[\]"']+$/gu, ''))
        .filter((item) => /^[A-Za-z0-9_-]{1,100}$/u.test(item)),
    ),
  ];
}

function readNonNegativeInteger(field: unknown): number {
  const value = Number(extractDisplayText(field).trim());
  return Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

function indexApprovedRequestsByLeaveStaff(
  requests: ApprovedLeaveRequest[],
  requestsByScheduleRecord: Map<string, ApprovedLeaveRequest[]>,
  visitRequest?: (request: ApprovedLeaveRequest) => void,
): Map<string, ApprovedLeaveRequest[]> {
  const result = new Map<string, ApprovedLeaveRequest[]>();
  for (const request of requests) {
    visitRequest?.(request);
    if (request.unavailableReason) continue;
    if (request.platformManaged && request.impactedScheduleRecordIds.length) {
      for (const recordId of request.impactedScheduleRecordIds) {
        const existing = requestsByScheduleRecord.get(recordId) || [];
        existing.push(request);
        requestsByScheduleRecord.set(recordId, existing);
      }
      continue;
    }
    for (const leaveName of request.leaveStaff) {
      const key = normalizeStaffName(leaveName);
      if (!key) continue;
      const existing = result.get(key);
      if (existing) {
        existing.push(request);
      } else {
        result.set(key, [request]);
      }
    }
  }
  return result;
}

function resolveApprovedVisibilityForSchedule(
  record: BitableRecordItem,
  requestsByLeaveStaff: ReadonlyMap<string, ApprovedLeaveRequest[]>,
  exactRequests: ApprovedLeaveRequest[],
): {
  leaveStaff: string[];
  substituteStaff: string[];
  travelStaff: string[];
  leaveAssignments: ProjectedLeaveAssignment[];
} {
  const fields = record.fields || {};
  const rawLeaveStaff = extractStaffNames(
    pickField(fields, [...RAW_LEAVE_STAFF_FIELD_CANDIDATES]),
  );
  const approvedLeaveStaff: string[] = [];
  const approvedSubstituteStaff: string[] = [];
  const approvedTravelStaff: string[] = [];
  const leaveAssignments: ProjectedLeaveAssignment[] = [];
  const addAssignment = (request: ApprovedLeaveRequest, leaveName: string, isBusinessTravel = false) => {
    const assignment = buildApprovedLeaveAssignment(request, record, leaveName);
    if (!assignment) return;
    if (isBusinessTravel) {
      approvedTravelStaff.push(leaveName);
      if (!assignment.substituteStaff.length) return;
    } else {
      approvedLeaveStaff.push(leaveName);
    }
    approvedSubstituteStaff.push(...assignment.substituteStaff);
    leaveAssignments.push(isBusinessTravel ? { ...assignment, isBusinessTravel: true } : assignment);
  };
  for (const leaveName of rawLeaveStaff) {
    for (const request of requestsByLeaveStaff.get(normalizeStaffName(leaveName)) || []) {
      addAssignment(request, leaveName);
    }
  }
  for (const request of exactRequests) {
    for (const leaveName of request.leaveStaff) addAssignment(request, leaveName, request.isBusinessTravel);
  }

  return {
    leaveStaff: dedupeStaffNames(approvedLeaveStaff),
    substituteStaff: dedupeStaffNames(approvedSubstituteStaff),
    travelStaff: dedupeStaffNames(approvedTravelStaff),
    leaveAssignments: dedupeLeaveAssignments(leaveAssignments),
  };
}

function buildApprovedLeaveAssignment(
  request: ApprovedLeaveRequest,
  record: BitableRecordItem,
  leaveStaffName: string,
): MonthlyScheduleLeaveAssignment | null {
  if (!requestAffectsSchedule(request, record, leaveStaffName)) return null;

  const scheduleRecordId = getRecordId(record);
  const substituteStaff = request.shiftDetails
    ? dedupeStaffNames(
        request.shiftDetails
          .filter((detail) =>
            detail.scheduleRecordIds.includes(scheduleRecordId),
          )
          .flatMap((detail) => detail.substituteStaff),
      )
    : dedupeStaffNames(request.substituteStaff);
  const schedule = buildLeaveImpactSchedule(record, leaveStaffName);
  const impact =
    schedule && request.startAt && request.endAt
      ? calculateLeaveRequestImpact([schedule], {
          leaveStaffName,
          startAt: request.startAt,
          endAt: request.endAt,
        })
      : null;

  return {
    requestRecordId: request.recordId,
    leaveStaffName,
    substituteStaff,
    startAt: request.startAt,
    endAt: request.endAt,
    leaveHours:
      impact?.affectedSchedules.find(
        (affected) => affected.recordId === scheduleRecordId,
      )?.leaveHours ?? null,
  };
}

function dedupeLeaveAssignments(
  assignments: MonthlyScheduleLeaveAssignment[],
): MonthlyScheduleLeaveAssignment[] {
  const seen = new Set<string>();
  return assignments.filter((assignment) => {
    const key = `${assignment.requestRecordId}:${normalizeStaffName(
      assignment.leaveStaffName,
    )}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function readScheduleDate(record: BitableRecordItem): string | null {
  return extractDateValue(pickField(record.fields || {}, [...SCHEDULE_DATE_FIELD_CANDIDATES]));
}

function buildLeaveImpactSchedule(
  scheduleRecord: BitableRecordItem,
  leaveName: string,
): LeaveRequestImpactSchedule | null {
  const recordId = getRecordId(scheduleRecord);
  const fields = scheduleRecord.fields || {};
  const scheduleDate = readScheduleDate(scheduleRecord);
  if (!recordId || !scheduleDate) return null;

  const buildingText = extractDisplayText(
    pickField(fields, [...SCHEDULE_BUILDING_FIELD_CANDIDATES]),
  );
  const teamText = extractDisplayText(
    pickField(fields, [...SCHEDULE_TEAM_FIELD_CANDIDATES]),
  );
  const shiftText = extractDisplayText(
    pickField(fields, [...SCHEDULE_SHIFT_FIELD_CANDIDATES]),
  );
  return {
    recordId,
    scheduleDate,
    building: normalizeBuildingForFrontend(buildingText),
    buildingText,
    team: normalizeTeamForFrontend(teamText),
    teamText,
    shift: normalizeShiftForFrontend(shiftText),
    shiftText,
    dutyStaffActual: [leaveName],
  };
}

function readManualRoster(record: BitableRecordItem) {
  const fields = record.fields || {};
  const rostered = new Set(extractStaffNames(pickField(fields, [
    'fldJi5bxBG', '人员（文本）', '人员文本', '人员', '长白班',
  ])).map(normalizeStaffName));
  const actualField = ['fld2xDxrRH', '值班人员（实际）程序修改', '值班人员(实际)程序修改',
    '值班人员程序修改', '值班人员（实际）手动修改', 'fldgeSx7S1', '值班人员（实际）', '值班人员(实际)']
    .find(field => Object.hasOwn(fields, field));
  const actualNames = new Set(extractStaffNames(actualField === undefined ? undefined : fields[actualField]).map(normalizeStaffName));
  const recordedLeave = new Set(extractStaffNames(pickField(fields, [...RAW_LEAVE_STAFF_FIELD_CANDIDATES])).map(normalizeStaffName));
  return { record, recordId: getRecordId(record), rostered, actualField, actualNames, recordedLeave };
}

type ManualRoster = ReturnType<typeof readManualRoster>;

export function projectManualLeaveMovement(
  record: BitableRecordItem,
  requests: readonly ApprovedLeaveRequest[],
  allowMultipleOnSingleRoster = false,
) {
  return projectManualRosterMovement(readManualRoster(record), requests, allowMultipleOnSingleRoster);
}

function projectManualRosterMovement(
  roster: ManualRoster,
  requests: readonly ApprovedLeaveRequest[],
  allowMultipleOnSingleRoster = false,
): { leave: string[]; substitutes: string[] } {
  const { record, recordId, rostered, actualField, actualNames, recordedLeave } = roster;
  const leave = new Set<string>();
  const substitutes = new Set<string>();
  for (const request of requests) {
    if (!request.manualBaseApproval || request.isBusinessTravel || request.unavailableReason ||
        request.invalidAssignmentRevision || !request.startAt || !request.endAt ||
        (request.impactedScheduleRecordIds.length && !request.impactedScheduleRecordIds.includes(recordId))) continue;
    // A newer program assignment must not fall back to a stale aggregate
    // substitute while its per-shift details are still being synchronized.
    if (request.platformManaged && request.shiftDetails && !request.shiftDetails.length &&
        request.substituteStaff.length) continue;
    const names = request.shiftDetails?.length
      ? request.shiftDetails.filter(detail => detail.scheduleRecordIds.includes(recordId)).flatMap(detail => detail.substituteStaff)
      : request.substituteStaff;
    if (!request.shiftDetails?.length && names.length > 1 && !allowMultipleOnSingleRoster) continue;
    for (const name of request.leaveStaff) {
      const key = normalizeStaffName(name);
      const exactWorkflowScope = request.workflowApproved && request.impactedScheduleRecordIds.length > 0;
      const eligible = request.workflowApproved
        ? actualNames.has(key) || recordedLeave.has(key) ||
          ((exactWorkflowScope || actualField === undefined) && rostered.has(key))
        : rostered.has(key);
      const timeScope = { ...request, impactedScheduleRecordIds: [],
        ...(exactWorkflowScope ? { building: '', team: '', shift: '' } : {}),
      };
      if (!eligible ||
          !requestAffectsSchedule(timeScope, record, name) ||
          names.some(substitute => normalizeStaffName(substitute) === normalizeStaffName(name))) continue;
      leave.add(name);
      names.forEach(substitute => substitutes.add(substitute));
    }
  }
  return { leave: [...leave], substitutes: [...substitutes] };
}

function indexManualLeaveRoster(records: readonly BitableRecordItem[]) {
  type Row = ManualRoster & { date: string };
  const byId = new Map<string, Row>();
  const byStaff = new Map<string, Row[]>();
  const rosterDates = new Set<string>();
  for (const record of records) {
    const date = readScheduleDate(record);
    if (!date) continue;
    const row = { ...readManualRoster(record), date };
    if (!row.recordId) continue;
    rosterDates.add(date);
    byId.set(row.recordId, row);
    // Include all three sources so an actual shift change or an earlier leave
    // write can still be found when the request has no linked roster IDs.
    for (const name of new Set([...row.rostered, ...row.actualNames, ...row.recordedLeave])) {
      const rows = byStaff.get(name) || [];
      rows.push(row);
      byStaff.set(name, rows);
    }
  }
  const dates = [...rosterDates].sort();
  return (request: ApprovedLeaveRequest): ManualRoster[] => {
    if (!request.startAt || !request.endAt || !dates.length) return [];
    const range = getLeaveScheduleDateRange(request.startAt, request.endAt);
    if (!range || range.endDate < dates[0] || range.startDate > dates.at(-1)!) return [];
    const candidates = request.impactedScheduleRecordIds.length
      ? request.impactedScheduleRecordIds.map(id => byId.get(id))
      : request.leaveStaff.flatMap(name => byStaff.get(normalizeStaffName(name)) || []);
    return [...new Set(candidates)].filter((row): row is Row =>
      !!row && row.date >= range.startDate && row.date <= range.endDate,
    );
  };
}

export function projectManualLeaveByRoster(
  records: readonly BitableRecordItem[],
  requests: readonly ApprovedLeaveRequest[],
  range: { startDate: string; endDate: string },
) {
  const result = new Map<string, Map<string, ReturnType<typeof projectManualLeaveMovement>>>();
  if (!requests.length || !records.length) return result;
  const findCandidates = indexManualLeaveRoster(records);
  for (const request of requests) {
    const candidates = findCandidates(request);
    if (!candidates.length) continue;
    let matchingRequest = request;
    const matches = (candidate: ApprovedLeaveRequest) => candidates.filter(row =>
      projectManualRosterMovement(row, [{ ...candidate, substituteStaff: [] }]).leave.length,
    );
    let matched = matches(matchingRequest);
    if (request.workflowApproved && !request.impactedScheduleRecordIds.length && !matched.length) {
      // Formula-derived building/team can still refer to the old personnel
      // column. Where the program name and actual shift are unambiguous, use
      // the actual person's working time to locate the roster.
      matchingRequest = { ...request, building: '', team: '', shift: '' };
      matched = matches(matchingRequest);
      if (!matched.length) {
        // Retain original-roster matching for an employee the operator has
        // already removed manually before marking the leave approved.
        matchingRequest = { ...request, workflowApproved: false };
        matched = matches(matchingRequest);
      }
    }
    if (request.workflowApproved && !request.impactedScheduleRecordIds.length && matched.length > 1) {
      // Without record IDs, avoid writing a leave to overlapping duplicate
      // building/shift rows for the same person.
      if (request.leaveStaff.length !== 1) continue;
      const name = request.leaveStaff[0];
      const schedules = matched.map(row => buildLeaveImpactSchedule(row.record, name))
        .filter((row): row is LeaveRequestImpactSchedule => row !== null);
      const impact = calculateLeaveRequestImpact(schedules, {
        leaveStaffName: name, startAt: request.startAt || '', endAt: request.endAt || '',
      });
      if (impact.affectedSchedules.length !== matched.length ||
          impact.affectedSchedules.some(row => row.leaveHours <= 0 || row.countedHours !== row.leaveHours)) continue;
    }
    if (!request.shiftDetails?.length && request.substituteStaff.length > 1) {
      if (!request.startAt || !request.endAt || request.startAt.slice(0, 10) <= range.startDate ||
          request.endAt.slice(0, 10) > range.endDate) continue;
      if (matched.length !== 1) continue;
    }
    for (const row of matched) {
      const movement = projectManualRosterMovement(row, [matchingRequest], matched.length === 1);
      if (!movement.leave.length) continue;
      const assignments = result.get(row.recordId) || new Map();
      assignments.set(request.recordId, movement);
      result.set(row.recordId, assignments);
    }
  }
  return result;
}

function requestAffectsSchedule(
  request: ApprovedLeaveRequest,
  scheduleRecord: BitableRecordItem,
  leaveName: string,
): boolean {
  const scheduleRecordId = getRecordId(scheduleRecord);
  if (request.impactedScheduleRecordIds.length > 0) {
    return request.impactedScheduleRecordIds.includes(scheduleRecordId);
  }
  if (!request.startAt || !request.endAt || !scheduleRecordId) return false;

  const schedule = buildLeaveImpactSchedule(scheduleRecord, leaveName);
  if (!schedule) return false;

  // The Base leave formula labels long-white staff as 白; the roster uses 长白.
  const manualLongWhite = request.manualBaseApproval &&
    normalizeTeamForFrontend(request.team) === 'long_white' &&
    schedule.team === 'long_white' && schedule.shift === 'long_white' &&
    normalizeShiftForFrontend(request.shift) === 'white';
  if (
    !scopeMatches(
      request.building,
      schedule.buildingText || '',
      normalizeBuildingForFrontend,
    ) ||
    !scopeMatches(
      request.team,
      schedule.teamText || '',
      normalizeTeamForFrontend,
    ) ||
    (!manualLongWhite && !scopeMatches(
      request.shift,
      schedule.shiftText || '',
      normalizeShiftForFrontend,
    ))
  ) {
    return false;
  }

  const impact = calculateLeaveRequestImpact([schedule], {
    leaveStaffName: leaveName,
    startAt: request.startAt,
    endAt: request.endAt,
  });
  return impact.affectedSchedules.some(
    (affected) => affected.recordId === scheduleRecordId,
  );
}

function scopeMatches(
  expected: string,
  actual: string,
  normalize: (value: string) => string,
): boolean {
  if (!expected || !actual) return true;
  return normalize(expected) === normalize(actual);
}

function isPlatformApproval(fields: Record<string, unknown>): boolean {
  return extractDisplayText(pickField(fields, ['审批来源'])).replace(/\s+/g, '') === '程序卡片';
}

function isWorkflowApproved(fields: Record<string, unknown>): boolean {
  return extractDisplayText(pickField(fields, ['请假工作流状态'])).replace(/\s+/g, '') === '已审批';
}

export function isLeaveApprovalComplete(fields: Record<string, unknown>): boolean {
  if (isWorkflowApproved(fields)) return true;
  if (isPlatformApproval(fields)) return false;
  return (
    extractDisplayText(
      pickField(fields, [...LEAVE_APPROVAL_COMPLETE_FIELD_CANDIDATES]),
    )
      .trim()
      .replace(/\s+/g, '') === '审批结束'
  );
}

function formatShanghaiLocalDateTime(field: unknown): string | null {
  const iso = extractDateTimeIso(field);
  if (!iso) return null;
  const date = new Date(iso);
  if (!Number.isFinite(date.getTime())) return null;
  const parts = shanghaiApprovalDateTime.formatToParts(date);
  const get = (type: Intl.DateTimeFormatPartTypes) =>
    parts.find((part) => part.type === type)?.value || '';
  const minute = get('minute');
  if (minute !== '00') return null;
  return `${get('year')}-${get('month')}-${get('day')}T${get('hour')}:${minute}`;
}

function extractStaffNames(field: unknown): string[] {
  return dedupeStaffNames(
    extractDisplayValues(field)
      .flatMap((value) => value.split(/[\s、,，;；/]+/))
      .map((name) => name.trim())
      .filter(Boolean),
  );
}

function dedupeStaffNames(names: string[]): string[] {
  const result: string[] = [];
  const seen = new Set<string>();
  names.forEach((name) => {
    const key = normalizeStaffName(name);
    if (!key || seen.has(key)) return;
    seen.add(key);
    result.push(name.trim());
  });
  return result;
}

function normalizeStaffName(value: string): string {
  return value.trim().replace(/\s+/g, '').toLocaleLowerCase('zh-CN');
}
