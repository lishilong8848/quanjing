
import { BadRequestException, ConflictException, ForbiddenException, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import type { HttpService } from '@nestjs/axios';
import { createHash } from 'node:crypto';
import { BUILDING_ADMIN_BUILDINGS, type AccessPrincipal, type BuildingAdminBuilding } from '../../../shared/access-control.interface';
import { canPerformBusinessAction, decideBusinessPermission, hasBusinessPermissionSomewhere, isSignedInBusinessPrincipal, type BusinessPermissionTarget } from '../../../shared/business-permissions';
import { normalizeProfessionalScope, PROFESSIONAL_SPECIALTIES } from '../../../shared/professional-access';
import type { CrossInspectionIssue, CrossIssueEditField, CrossIssueEditor, CrossIssueKind } from '../../../shared/risk-inspection.interface';
import { recordProfessionalSpecialty } from '../../common/access/professional-record-scope';
import {
  getTenantAccessToken, invalidateBitableRecordCache, type BitableRecordItem, type FeishuBitableAuthConfig,
} from '../../common/feishu/bitable-direct-read';
import { extractDisplayText } from '../../common/feishu/bitable-direct-read';
import {
  CROSS_ISSUE_APP_TOKEN, CROSS_ISSUE_SOURCES, CROSS_ISSUE_SUMMARY_TABLE,
  crossIssueClientToken, crossIssueEditorValues, crossIssueFieldBindings, crossIssueKind,
  crossIssueLinks, crossIssueMutation, crossIssuePeople, crossIssueRevision, emptyCrossIssueLink,
  matchesCrossIssueFields, ownsCrossIssueDetail,
} from './cross-issue-editor';
import { CrossIssueRegistrationReceipts } from './cross-issue-registration-receipts';
import { mapCrossInspectionDashboard } from './risk-inspection.mapper';

type Options = NonNullable<CrossIssueEditField['options']>;
type Fields = Record<string, unknown>;
type EditableIssue = { summary: BitableRecordItem; detail?: BitableRecordItem; detailWritable: boolean; linked: boolean };
type SavedIssue = { recordId: string; issue?: CrossInspectionIssue };
const CHOSEN_DETAIL_WARNING = '关联整改明细缺失、共用或归属待核对，只能修改表单列出的汇总字段，不能修改整改。';

const riskWrite = { module: 'risk', action: 'update' } as const;

export type CrossIssuePrincipal = AccessPrincipal & {
  crossIssueMemberBuildings?: readonly BuildingAdminBuilding[];
  crossIssueMemberPage?: boolean;
};

export function canManageCrossIssues(principal?: CrossIssuePrincipal): boolean {
  if (!isSignedInBusinessPrincipal(principal)) return false;
  // New issues have no specialty. The registration button must reflect the building selector.
  const buildings = principal.role === 'site_member' ? principal.crossIssueMemberBuildings : BUILDING_ADMIN_BUILDINGS;
  return !!buildings?.some(building => canWriteCrossIssueBuilding(principal, building));
}

function canOpenExistingIssue(principal?: CrossIssuePrincipal): boolean {
  if (!isSignedInBusinessPrincipal(principal)) return false;
  if (principal.role === 'site_member') {
    return !!principal.crossIssueMemberBuildings?.some(building => canReadCrossIssueAsMember(principal, building) &&
      PROFESSIONAL_SPECIALTIES.some(specialty => memberRiskDecision(principal, { ...riskWrite, building, specialty }).source !== 'deny'));
  }
  return hasBusinessPermissionSomewhere(principal, riskWrite);
}

export function crossIssuePermissionBuilding(value: unknown): string {
  return extractDisplayText(value).trim().replace(/^南通([A-EH]楼|110站)$/u, '$1');
}

function canWriteCrossIssueBuilding(principal: CrossIssuePrincipal | undefined, building: string, record?: BitableRecordItem): boolean {
  if (!isSignedInBusinessPrincipal(principal)) return false;
  const target = { ...riskWrite, building, specialty: recordProfessionalSpecialty(record) };
  if (principal.role !== 'site_member') return canPerformBusinessAction(principal, target);
  return canReadCrossIssueAsMember(principal, building, record) && memberRiskDecision(principal, target).source !== 'deny';
}

export function canReadCrossIssueAsMember(principal: CrossIssuePrincipal | undefined, building: string, record?: BitableRecordItem): boolean {
  if (!principal?.crossIssueMemberBuildings?.some(assigned => assigned === building)) return false;
  // The dedicated page authorizes this table's own-building reads independently of the old risk dashboard.
  if (principal.crossIssueMemberPage !== undefined) return principal.crossIssueMemberPage;
  const read = memberRiskDecision(principal, { module: 'risk', action: 'read', building, specialty: recordProfessionalSpecialty(record) });
  return read.source !== 'deny' && (read.allowed || !principal.effectiveAuthorization);
}

function memberRiskDecision(principal: CrossIssuePrincipal, target: BusinessPermissionTarget) {
  const decision = decideBusinessPermission(principal, target);
  // Legacy rules need an explicit specialty to match a deny on an unclassified record.
  if (decision.source === 'none' && !principal.effectiveAuthorization && principal.personalRules?.length &&
    !normalizeProfessionalScope(target.specialty).length && PROFESSIONAL_SPECIALTIES.some(specialty =>
      decideBusinessPermission(principal, { ...target, specialty }).source === 'deny')) {
    return { allowed: false, source: 'deny' } as const;
  }
  return decision;
}

export function canEditCrossIssue(principal: CrossIssuePrincipal | undefined, record: BitableRecordItem): boolean {
  return canWriteCrossIssueBuilding(principal, crossIssuePermissionBuilding(record.fields?.['楼栋']), record);
}

function canWriteDetailBuilding(principal: CrossIssuePrincipal | undefined, summary: BitableRecordItem, detail: BitableRecordItem) {
  const building = crossIssuePermissionBuilding(detail.fields?.['飞检楼栋']);
  return !!building && building === crossIssuePermissionBuilding(summary.fields?.['楼栋']) &&
    canWriteCrossIssueBuilding(principal, building, recordProfessionalSpecialty(detail) ? detail : summary);
}

export function canDraftCrossIssueRectification(principal: CrossIssuePrincipal | undefined, kind: CrossIssueKind, summary: BitableRecordItem, detail: BitableRecordItem) {
  return canEditCrossIssue(principal, summary) && canWriteDetailBuilding(principal, summary, detail) &&
    ownsCrossIssueDetail(kind, summary, detail);
}

export class CrossIssueWriter {
  private metadata = new Map<string, { expiresAt: number; options: Map<string, Options> }>();
  private metadataReads = new Map<string, Promise<Map<string, Options>>>();
  private saves = new Map<string, Promise<SavedIssue>>();
  private readonly registrations = new CrossIssueRegistrationReceipts();

  constructor(
    private readonly http: HttpService,
    private readonly auth: () => FeishuBitableAuthConfig | undefined,
    private readonly people: () => Promise<Options>,
    private readonly enabled: () => boolean,
    private readonly onChange: (record: BitableRecordItem) => void,
  ) {}

  async editor(kindValue: string, recordId: string | undefined, principal?: CrossIssuePrincipal, targetKind?: string, includePeople = true): Promise<CrossIssueEditor> {
    const kind = this.authorize(kindValue, recordId, principal);
    this.validateOperation(kind, recordId, targetKind);
    const token = await getTenantAccessToken(this.http, this.auth());
    const [issue, options] = await Promise.all([
      recordId === undefined ? undefined : this.readIssue(kind, recordId, token, principal!),
      this.bindingOptions(kind, token, recordId && !includePeople ? { month: true, inspectionItem: true, issueLevel: true } : undefined),
    ]);
    const bindings = this.bindings(kind, principal!, options, issue);
    const values = crossIssueEditorValues(bindings, issue?.summary.fields, issue?.detail?.fields);
    if (issue) values.building = extractDisplayText(issue.summary.fields?.['楼栋']);
    if (!issue) {
      const now = new Date(Date.now() + 8 * 60 * 60_000);
      values.year = String(now.getUTCFullYear());
      values.month = String(now.getUTCMonth() + 1) + '月';
      const building = bindings.find(field => field.key === 'building');
      if (building?.options?.length === 1) values.building = building.options[0].value;
    }
    return {
      kind,
      fields: bindings.map(({ summary: _summary, detail: _detail, ...field }) => field),
      values,
      ...(issue ? { recordId: issue.summary.record_id, revision: crossIssueRevision(this.fingerprintBindings(kind), issue.summary, issue.detail),
        ...(!issue.detailWritable && { warning: CHOSEN_DETAIL_WARNING }) } : {}),
    };
  }

  async save(
    kindValue: string, recordId: string | undefined,
    input: { values?: unknown; revision?: unknown; clientMutationId?: unknown; targetKind?: unknown } | undefined,
    principal?: CrossIssuePrincipal,
  ): Promise<SavedIssue> {
    const kind = this.authorize(kindValue, recordId, principal);
    this.validateOperation(kind, recordId, input?.targetKind);
    if (!input || Object.keys(input).some(key => !['values', 'revision', 'clientMutationId', 'targetKind'].includes(key))) {
      throw new BadRequestException('问题保存内容无效');
    }
    if (recordId === undefined && Object.hasOwn(input, 'revision')) throw new BadRequestException('现有问题请从对应记录进入编辑，不能新增');
    if (recordId !== undefined && (typeof input.revision !== 'string' || !/^[a-f0-9]{32}:[a-f0-9]{32}$/u.test(input.revision))) {
      throw new BadRequestException('问题已更新，请重新打开编辑');
    }
    const clientToken = crossIssueClientToken(input?.clientMutationId, kind + ':' + (recordId || 'create'));
    // Serialize edits to the same aggregate row inside this process. Run all checks on the fresh read.
    const key = recordId || 'new:' + clientToken;
    const previous = this.saves.get(key);
    const pending = (previous?.catch(() => undefined) || Promise.resolve()).then(() =>
      this.saveIssue(kind, recordId, input, clientToken, principal!));
    this.saves.set(key, pending);
    try {
      return await pending;
    } finally {
      if (this.saves.get(key) === pending) this.saves.delete(key);
    }
  }

  private authorize(kindValue: string, recordId: string | undefined, principal?: CrossIssuePrincipal): CrossIssueKind {
    const allowed = recordId === undefined ? canManageCrossIssues(principal) : canOpenExistingIssue(principal);
    if (!allowed) throw new ForbiddenException('无权登记或修改交叉互查问题');
    if (!this.enabled()) throw new ServiceUnavailableException('当前看板数据源未配置问题编辑');
    const kind = crossIssueKind(kindValue);
    if (!kind || kind !== kindValue) throw new BadRequestException('请选择演练、其他或变更问题');
    return kind;
  }

  private validateOperation(kind: CrossIssueKind, recordId: string | undefined, targetKind: unknown) {
    if (recordId !== undefined && !/^rec[a-z0-9_-]{1,125}$/iu.test(recordId)) throw new BadRequestException('交叉互查问题记录 ID 无效');
    if (targetKind !== undefined && (recordId === undefined || targetKind !== kind)) {
      throw new ConflictException('编辑原记录不能更改分类或重建关联，请核对原表记录');
    }
  }

  private async saveIssue(
    kind: CrossIssueKind, recordId: string | undefined,
    input: { values?: unknown; revision?: unknown; targetKind?: unknown } | undefined,
    clientToken: string, principal: CrossIssuePrincipal,
  ): Promise<SavedIssue> {
    const token = await getTenantAccessToken(this.http, this.auth());
    const source = CROSS_ISSUE_SOURCES[kind];
    const validValues = input?.values && typeof input.values === 'object' && !Array.isArray(input.values);
    const incoming: Record<string, unknown> = validValues ? { ...input!.values as Record<string, unknown> } : {};
    const [issue, options] = await Promise.all([
      recordId === undefined ? undefined : this.readIssue(kind, recordId, token, principal),
      this.bindingOptions(kind, token, incoming),
    ]);
    if (principal.role === 'site_member' && input?.values && typeof input.values === 'object' &&
      'building' in input.values && typeof input.values.building === 'string' && input.values.building &&
      !canWriteCrossIssueBuilding(principal, crossIssuePermissionBuilding(input.values.building), issue?.summary)) {
      throw new ForbiddenException('无权在所选楼栋登记或修改问题');
    }
    if (issue && Object.hasOwn(incoming, 'building')) {
      const originalBuilding = extractDisplayText(issue.summary.fields?.['楼栋']);
      if (incoming.building !== originalBuilding) throw new ConflictException('编辑原记录不能更改楼栋，请核对原表归属');
      delete incoming.building;
    }
    const bindings = this.bindings(kind, principal, options, issue);
    if (issue && !issue.detailWritable) {
      const blocked = this.fingerprintBindings(kind).filter(field => !bindings.some(allowed => allowed.key === field.key));
      if (blocked.some(field => Object.hasOwn(incoming, field.key))) throw new ConflictException(CHOSEN_DETAIL_WARNING);
    }
    const current = issue && crossIssueEditorValues(bindings, issue.summary.fields, issue.detail?.fields);
    const { summary, detail, values } = crossIssueMutation(validValues ? incoming : input?.values, bindings, current);
    if (!canWriteCrossIssueBuilding(principal, crossIssuePermissionBuilding(values.building ?? issue?.summary.fields?.['楼栋']), issue?.summary)) {
      throw new ForbiddenException('无权在所选楼栋登记或修改问题');
    }

    if (!issue) {
      if (!summary['检查范围'] && values.inspectionItem) summary['检查范围'] = values.inspectionItem;
      return this.registerIssue(kind, summary, detail, clientToken, principal, token);
    }

    const summaryChanged = !matchesCrossIssueFields(issue.summary.fields, summary);
    const detailChanged = !matchesCrossIssueFields(issue.detail?.fields, detail);
    const [expectedSummary, expectedDetail] = String(input?.revision).split(':');
    const [latestSummary, latestDetail] = crossIssueRevision(this.fingerprintBindings(kind), issue.summary, issue.detail).split(':');
    // A second identical update remains safe after the first write, but a changed value with an old revision does not.
    // If editing detail, the summary revision anchors the original record and its current link.
    if (expectedSummary !== latestSummary && (summaryChanged || detailChanged) || expectedDetail !== latestDetail && detailChanged) {
      throw new ConflictException('此问题已有更新，请重新打开核对后保存');
    }
    if (detailChanged && (!issue.detailWritable || !issue.detail?.record_id)) throw new ConflictException(CHOSEN_DETAIL_WARNING);
    if (!summaryChanged && !detailChanged) {
      return expectedSummary !== latestSummary || expectedDetail !== latestDetail
        ? this.finish(issue.summary, kind, issue.detail, issue.detailWritable) : this.result(issue.summary, kind, issue.detail, issue.detailWritable);
    }
    const savedDetail = detailChanged ? await this.update(source.tableId, issue.detail!.record_id!, detail, token, issue.detail!) : issue.detail;
    if (detailChanged && !canDraftCrossIssueRectification(principal, kind, issue.summary, savedDetail!)) {
      throw new ConflictException('整改明细归属已变化，请重新核对原记录');
    }
    const savedSummary = summaryChanged
      ? await this.update(CROSS_ISSUE_SUMMARY_TABLE, recordId!, summary, token, issue.summary) : issue.summary;
    if (summaryChanged && (!canEditCrossIssue(principal, savedSummary) ||
      crossIssueKind(extractDisplayText(savedSummary.fields?.['类型'])) !== kind ||
      (savedDetail && (!canWriteDetailBuilding(principal, savedSummary, savedDetail) ||
        !ownsCrossIssueDetail(kind, savedSummary, savedDetail, !issue.detailWritable))))) {
      throw new ConflictException('问题归属或关联已变化，请重新核对原记录');
    }
    return this.finish(savedSummary, kind, savedDetail, issue.detailWritable);
  }

  private async registerIssue(kind: CrossIssueKind, summary: Fields, detail: Fields, clientToken: string,
    principal: CrossIssuePrincipal, token: string) {
    const actor = principal.accountId ?? [principal.role, principal.purchaseBuilding, principal.displayName];
    const ordered = (fields: Fields) => Object.entries(fields).sort(([left], [right]) => left.localeCompare(right));
    const fingerprint = createHash('sha256').update(JSON.stringify([
      actor, principal.impersonation?.actorAccountId, kind, ordered(summary), ordered(detail),
    ])).digest('hex');
    const existing = await this.registrations.read(clientToken, fingerprint);
    if (existing?.completed) {
      const issue = await this.readIssue(kind, existing.summaryId!, token, principal);
      return this.result(issue.summary, kind, issue.detail);
    }

    const receipt = existing || { fingerprint };
    if (!existing) await this.registrations.save(clientToken, receipt);
    const source = CROSS_ISSUE_SOURCES[kind];
    const recover = async (table: string, id: string) => this.read(table, id, token).catch((error: unknown) => {
      if (error instanceof NotFoundException) throw new ServiceUnavailableException('暂未查到原登记记录，请核对原请求，未重复创建');
      throw error;
    });
    let savedDetail = receipt.detailId
      ? await recover(source.tableId, receipt.detailId)
      : await this.create(source.tableId, detail, crossIssueClientToken(clientToken, 'detail'), token);
    if (!receipt.detailId) {
      receipt.detailId = savedDetail.record_id!;
      await this.registrations.save(clientToken, receipt);
      if (!matchesCrossIssueFields(savedDetail.fields, detail)) {
        savedDetail = await recover(source.tableId, receipt.detailId);
      }
    }
    if (!matchesCrossIssueFields(savedDetail.fields, detail) ||
      !canWriteCrossIssueBuilding(principal, crossIssuePermissionBuilding(savedDetail.fields?.['飞检楼栋']), savedDetail)) {
      throw new ServiceUnavailableException('整改明细创建结果尚未确认，请使用原请求核对');
    }
    const summaryFields = { ...summary, 类型: source.label };
    // The summary POST may have committed before its response (and receipt) was lost.
    // Recover through the unique reverse link even after Feishu's token window expires.
    const reverse = savedDetail.fields?.['汇总表'];
    const owners = crossIssueLinks(reverse);
    if (!emptyCrossIssueLink(reverse) && (owners.length !== 1 || (receipt.summaryId && receipt.summaryId !== owners[0]))) {
      throw new ServiceUnavailableException('整改明细已有关联，请核对原登记，未重复创建');
    }
    const summaryId = receipt.summaryId || owners[0];
    let savedSummary = summaryId
      ? await recover(CROSS_ISSUE_SUMMARY_TABLE, summaryId)
      : await this.create(CROSS_ISSUE_SUMMARY_TABLE, { ...summaryFields, [source.label]: [receipt.detailId] },
        crossIssueClientToken(clientToken, 'summary'), token);
    const matches = (record: BitableRecordItem) => ownsCrossIssueDetail(kind, record, savedDetail, true) &&
      matchesCrossIssueFields(record.fields, summaryFields);
    if (!summaryId) {
      receipt.summaryId = savedSummary.record_id!;
      await this.registrations.save(clientToken, receipt);
      if (!matches(savedSummary)) savedSummary = await recover(CROSS_ISSUE_SUMMARY_TABLE, receipt.summaryId);
    }
    if (!matches(savedSummary) || !canEditCrossIssue(principal, savedSummary) ||
      !canWriteDetailBuilding(principal, savedSummary, savedDetail)) {
      throw new ServiceUnavailableException('问题登记结果尚未确认，请使用原请求核对');
    }
    await this.registrations.save(clientToken, { ...receipt, summaryId: savedSummary.record_id, completed: true });
    return this.finish(savedSummary, kind, savedDetail);
  }

  private finish(record: BitableRecordItem, kind: CrossIssueKind, detail?: BitableRecordItem, detailWritable = false) {
    for (const tableId of [CROSS_ISSUE_SUMMARY_TABLE, CROSS_ISSUE_SOURCES[kind].tableId]) {
      invalidateBitableRecordCache({ appToken: CROSS_ISSUE_APP_TOKEN, tableId, deletePersisted: true });
    }
    this.onChange(record);
    return this.result(record, kind, detail, detailWritable);
  }

  private result(record: BitableRecordItem, kind: CrossIssueKind, detail?: BitableRecordItem, detailWritable = false): SavedIssue {
    const details = detail?.record_id ? new Map([[kind + ':' + detail.record_id, detail]]) : new Map<string, BitableRecordItem>();
    // Use the verified saved detail for the immediate result, including when its measures were cleared.
    const currentRecord = detailWritable && detail
      ? { ...record, fields: { ...record.fields, 整改情况: detail.fields?.['整改措施'] } }
      : record;
    const issue = mapCrossInspectionDashboard([currentRecord], {
      syncedAt: new Date().toISOString(), details, canEdit: () => true, canDraftRectification: () => detailWritable,
    }).issues[0];
    return { recordId: record.record_id!, issue };
  }

  private async bindingOptions(kind: CrossIssueKind, token: string, changed?: Record<string, unknown>) {
    const has = (...keys: string[]) => !changed || keys.some(key => Object.hasOwn(changed, key));
    const [common, local, active] = await Promise.all([
      has('building', 'month') ? this.readMetadata(CROSS_ISSUE_SUMMARY_TABLE, token) : new Map<string, Options>(),
      has('inspectionItem', 'issueLevel') ? this.readMetadata(CROSS_ISSUE_SOURCES[kind].tableId, token) : new Map<string, Options>(),
      !changed || (Array.isArray(changed.owner) && changed.owner.length) ? this.people() : [] as Options,
    ]);
    return { common, local, active };
  }

  private fingerprintBindings(kind: CrossIssueKind) {
    return crossIssueFieldBindings(kind, new Map(), [], []);
  }

  private bindings(kind: CrossIssueKind, principal: CrossIssuePrincipal, { common, local, active }: Awaited<ReturnType<CrossIssueWriter['bindingOptions']>>, issue?: EditableIssue): ReturnType<typeof crossIssueFieldBindings> {
    const summary = issue?.summary;
    const building = (common.get('楼栋') || []).filter(option =>
      canWriteCrossIssueBuilding(principal, crossIssuePermissionBuilding(option.value), summary));
    const people = [...new Map([...active, ...crossIssuePeople(summary?.fields?.['问题提交人'])]
      .map(person => [person.value, person])).values()];
    // Aggregate options supply all months, including the first quarter before a detail table has its first entry.
    const metadata = new Map([...local, ['月份', common.get('月份') || []]]);
    const fields = crossIssueFieldBindings(kind, metadata, building, people).filter(field => !issue || field.key !== 'building');
    if (!issue || issue.detailWritable) return fields;
    // For an unlinked summary its description is independent. Do not diverge from an existing linked detail.
    return fields.flatMap(field => field.summary && (!field.detail || (!issue.linked && field.key === 'description'))
      ? [{ ...field, detail: undefined }] : []);
  }

  private async readIssue(kind: CrossIssueKind, recordId: string, token: string, principal: CrossIssuePrincipal): Promise<EditableIssue> {
    const summary = await this.read(CROSS_ISSUE_SUMMARY_TABLE, recordId, token);
    if (!canEditCrossIssue(principal, summary)) throw new ForbiddenException('无权修改该楼栋的问题');
    if (crossIssueKind(extractDisplayText(summary.fields?.['类型'])) !== kind) {
      throw new ConflictException('问题类型已变化，请重新打开记录');
    }
    const raw = summary.fields?.[CROSS_ISSUE_SOURCES[kind].label];
    const ids = crossIssueLinks(raw);
    const linked = Object.values(CROSS_ISSUE_SOURCES).some(source => !emptyCrossIssueLink(summary.fields?.[source.label]));
    const limited = { summary, linked, detailWritable: false };
    if (ids.length !== 1) return limited;
    const detail = await this.read(CROSS_ISSUE_SOURCES[kind].tableId, ids[0], token)
      .catch((error: unknown) => { if (error instanceof NotFoundException) return undefined; throw error; });
    if (!detail) return limited;
    if (!canWriteDetailBuilding(principal, summary, detail) || !ownsCrossIssueDetail(kind, summary, detail, true)) return limited;
    return { ...limited, detail, detailWritable: ownsCrossIssueDetail(kind, summary, detail) };
  }

  private baseUrl(table: string) {
    return 'https://open.feishu.cn/open-apis/bitable/v1/apps/' + CROSS_ISSUE_APP_TOKEN + '/tables/' + table;
  }

  private withoutLinks(fields: Fields): Fields {
    const links = Object.values(CROSS_ISSUE_SOURCES).map(source => source.label as string);
    return Object.fromEntries(Object.entries(fields).filter(([key]) => !links.includes(key)));
  }

  private request(token: string) {
    return { headers: { Authorization: 'Bearer ' + token }, timeout: 15_000, maxRedirects: 0 };
  }

  private readMetadata(table: string, token: string): Promise<Map<string, Options>> {
    const cached = this.metadata.get(table);
    if (cached && cached.expiresAt > Date.now()) return Promise.resolve(cached.options);
    const current = this.metadataReads.get(table);
    if (current) return current;
    const pending = this.fetchMetadata(table, token).finally(() => this.metadataReads.delete(table));
    this.metadataReads.set(table, pending);
    return pending;
  }

  private async fetchMetadata(table: string, token: string): Promise<Map<string, Options>> {
    const result = await this.http.axiosRef.get(this.baseUrl(table) + '/fields', {
      ...this.request(token), params: { page_size: 100 },
    }).catch(() => { throw new ServiceUnavailableException('问题表单选项暂时无法读取'); });
    const items = result.data?.data?.items;
    if (result.data?.code !== 0 || !Array.isArray(items) || result.data.data.has_more) {
      throw new ServiceUnavailableException('问题表单字段暂时无法核对');
    }
    const options = new Map<string, Options>();
    for (const field of items) {
      if (Array.isArray(field.property?.options)) {
        options.set(field.field_name, field.property.options.flatMap((option: { name?: string }) =>
          typeof option.name === 'string' && option.name ? [{ value: option.name, label: option.name }] : []));
      }
    }
    this.metadata.set(table, { options, expiresAt: Date.now() + 5 * 60_000 });
    return options;
  }

  private async read(table: string, id: string, token: string): Promise<BitableRecordItem> {
    const result = await this.http.axiosRef.get(this.baseUrl(table) + '/records/' + encodeURIComponent(id), {
      ...this.request(token), params: { user_id_type: 'open_id' },
    }).catch(() => { throw new ServiceUnavailableException('问题记录暂时无法读取'); });
    if (result.data?.code === 1254043) throw new NotFoundException('问题记录或整改明细已不存在');
    const record = result.data?.data?.record as BitableRecordItem | undefined;
    if (result.data?.code !== 0 || record?.record_id !== id || !record.fields || typeof record.fields !== 'object' ||
      Array.isArray(record.fields)) throw new ServiceUnavailableException('问题记录读取失败');
    return record;
  }

  private async create(table: string, fields: Fields, clientToken: string, token: string): Promise<BitableRecordItem> {
    const result = await this.http.axiosRef.post(this.baseUrl(table) + '/records', { fields }, {
      ...this.request(token), params: { client_token: clientToken, user_id_type: 'open_id' },
    }).catch(() => { throw new ServiceUnavailableException('飞书创建结果尚未确认，请使用原表单重试'); });
    const record = result.data?.data?.record as BitableRecordItem | undefined;
    if (result.data?.code !== 0 || !record?.record_id || !/^rec[a-z0-9_-]{1,125}$/iu.test(record.record_id)) {
      throw new ServiceUnavailableException('飞书暂时无法创建问题记录');
    }
    return record;
  }

  private async update(table: string, id: string, fields: Fields, token: string, previous: BitableRecordItem): Promise<BitableRecordItem> {
    const result = await this.http.axiosRef.put(this.baseUrl(table) + '/records/' + encodeURIComponent(id), { fields }, {
      ...this.request(token), params: { user_id_type: 'open_id' },
    }).catch(() => { throw new ServiceUnavailableException('飞书保存结果尚未确认，请使用原表单重试'); });
    if (result.data?.code === 1254043) throw new NotFoundException('原问题记录不存在，未创建新记录');
    if (result.data?.code !== 0) throw new ServiceUnavailableException('飞书暂时无法保存问题记录');
    const expected = table === CROSS_ISSUE_SUMMARY_TABLE ? this.withoutLinks(fields) : fields;
    const record = result.data?.data?.record as BitableRecordItem | undefined;
    if (record?.record_id === id && record.fields && Object.keys(expected).every(key => Object.hasOwn(record.fields!, key)) &&
      matchesCrossIssueFields(record.fields, expected)) {
      return { ...previous, ...record, fields: { ...previous.fields, ...record.fields, ...fields } };
    }
    const confirmed = await this.read(table, id, token);
    if (!matchesCrossIssueFields(confirmed.fields, expected)) throw new ServiceUnavailableException('飞书保存结果尚未确认，请使用原表单重试');
    return confirmed;
  }
}

