
import { BadRequestException, ConflictException, ForbiddenException, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import type { HttpService } from '@nestjs/axios';
import { createHash } from 'node:crypto';
import type { AccessPrincipal, BuildingAdminBuilding } from '../../../shared/access-control.interface';
import { canPerformBusinessAction, decideBusinessPermission, hasBusinessPermissionSomewhere, type BusinessPermissionTarget } from '../../../shared/business-permissions';
import { normalizeProfessionalScope, PROFESSIONAL_SPECIALTIES } from '../../../shared/professional-access';
import type { CrossIssueEditField, CrossIssueEditor, CrossIssueKind } from '../../../shared/risk-inspection.interface';
import { recordProfessionalSpecialty } from '../../common/access/professional-record-scope';
import {
  getTenantAccessToken, invalidateBitableRecordCache, type BitableRecordItem, type FeishuBitableAuthConfig,
} from '../../common/feishu/bitable-direct-read';
import { extractDisplayText } from '../../common/feishu/bitable-direct-read';
import {
  CROSS_ISSUE_APP_TOKEN, CROSS_ISSUE_SOURCES, CROSS_ISSUE_SUMMARY_TABLE, copyCrossIssueDetail,
  crossIssueClientToken, crossIssueDetailId, crossIssueEditorValues, crossIssueFieldBindings, crossIssueKind,
  crossIssueLinks, crossIssueMutation, crossIssuePeople, crossIssueRevision, matchesCrossIssueFields,
} from './cross-issue-editor';
import { CrossIssueRegistrationReceipts } from './cross-issue-registration-receipts';

type Options = NonNullable<CrossIssueEditField['options']>;
type Fields = Record<string, unknown>;
type EditableIssue = { kind: CrossIssueKind; summary: BitableRecordItem; detail?: BitableRecordItem };

const riskWrite = { module: 'risk', action: 'update' } as const;

export type CrossIssuePrincipal = AccessPrincipal & {
  crossIssueMemberBuildings?: readonly BuildingAdminBuilding[];
  crossIssueMemberPage?: boolean;
};

export function canManageCrossIssues(principal?: CrossIssuePrincipal): boolean {
  if (!principal || principal.role === 'guest' || principal.requiresPasswordChange) return false;
  if (principal.role === 'site_member') {
    return !!principal.crossIssueMemberBuildings?.some(building => canWriteCrossIssueBuilding(principal, building));
  }
  return hasBusinessPermissionSomewhere(principal, riskWrite);
}

export function crossIssuePermissionBuilding(value: unknown): string {
  return extractDisplayText(value).trim().replace(/^南通([A-EH]楼|110站)$/u, '$1');
}

function canWriteCrossIssueBuilding(principal: CrossIssuePrincipal | undefined, building: string, record?: BitableRecordItem): boolean {
  if (!principal || principal.role === 'guest' || principal.requiresPasswordChange) return false;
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

export class CrossIssueWriter {
  private metadata = new Map<string, { expiresAt: number; options: Map<string, Options> }>();
  private saves = new Map<string, Promise<{ recordId: string }>>();
  private readonly registrations = new CrossIssueRegistrationReceipts();

  constructor(
    private readonly http: HttpService,
    private readonly auth: () => FeishuBitableAuthConfig | undefined,
    private readonly people: () => Promise<Options>,
    private readonly enabled: () => boolean,
    private readonly onChange: (record: BitableRecordItem) => void,
  ) {}

  async editor(kindValue: string, recordId: string | undefined, principal?: CrossIssuePrincipal, targetKind?: string): Promise<CrossIssueEditor> {
    const originalKind = this.authorize(kindValue, principal);
    const kind = this.targetKind(originalKind, recordId, targetKind);
    const token = await getTenantAccessToken(this.http, this.auth());
    const issue = recordId ? await this.readIssue(originalKind, recordId, token, principal!) : undefined;
    const bindings = await this.bindings(kind, token, principal!, issue?.summary);
    const values = crossIssueEditorValues(bindings, issue?.summary.fields, issue?.detail?.fields);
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
      ...(issue ? { revision: crossIssueRevision(bindings, issue.summary, issue.detail) } : {}),
    };
  }

  async save(
    kindValue: string, recordId: string | undefined,
    input: { values?: unknown; revision?: unknown; clientMutationId?: unknown; targetKind?: unknown } | undefined,
    principal?: CrossIssuePrincipal,
  ): Promise<{ recordId: string }> {
    const kind = this.authorize(kindValue, principal);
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

  private authorize(kindValue: string, principal?: CrossIssuePrincipal): CrossIssueKind {
    if (!canManageCrossIssues(principal)) throw new ForbiddenException('无权登记或修改交叉互查问题');
    if (!this.enabled()) throw new ServiceUnavailableException('当前看板数据源未配置问题编辑');
    const kind = crossIssueKind(kindValue);
    if (!kind || kind !== kindValue) throw new BadRequestException('请选择演练、其他或变更问题');
    return kind;
  }

  private targetKind(originalKind: CrossIssueKind, recordId: string | undefined, value: unknown): CrossIssueKind {
    if (value === undefined || value === originalKind) return originalKind;
    const kind = crossIssueKind(value);
    if (!recordId || !kind || kind !== value) throw new BadRequestException('请选择有效的问题类型');
    return kind;
  }

  private async saveIssue(
    originalKind: CrossIssueKind, recordId: string | undefined,
    input: { values?: unknown; revision?: unknown; targetKind?: unknown } | undefined,
    clientToken: string, principal: CrossIssuePrincipal,
  ): Promise<{ recordId: string }> {
    const auth = this.auth();
    const token = await getTenantAccessToken(this.http, auth);
    const kind = this.targetKind(originalKind, recordId, input?.targetKind);
    const moving = kind !== originalKind;
    const source = CROSS_ISSUE_SOURCES[kind];
    const issue = recordId ? await this.readIssue(originalKind, recordId, token, principal, moving ? kind : undefined) : undefined;
    if (principal.role === 'site_member' && input?.values && typeof input.values === 'object' &&
      'building' in input.values && typeof input.values.building === 'string' && input.values.building &&
      !canWriteCrossIssueBuilding(principal, crossIssuePermissionBuilding(input.values.building), issue?.summary)) {
      throw new ForbiddenException('无权在所选楼栋登记或修改问题');
    }
    const bindings = await this.bindings(kind, token, principal, issue?.summary);
    const current = issue && crossIssueEditorValues(bindings, issue.summary.fields, issue.detail?.fields);
    const { summary, detail, values } = crossIssueMutation(input?.values, bindings, current);
    if (!canWriteCrossIssueBuilding(principal, crossIssuePermissionBuilding(values.building), issue?.summary)) {
      throw new ForbiddenException('无权在所选楼栋登记或修改问题');
    }

    if (!issue) {
      if (!summary['检查范围'] && values.inspectionItem) summary['检查范围'] = values.inspectionItem;
      return this.registerIssue(kind, summary, detail, clientToken, principal, token);
    }

    const summaryChanged = !matchesCrossIssueFields(issue?.summary.fields, summary);
    const detailChanged = !matchesCrossIssueFields(issue?.detail?.fields, detail);
    if (issue && moving && issue.kind === kind) {
      if (summaryChanged || detailChanged || !issue.detail || crossIssueDetailId(issue.summary, originalKind)) {
        throw new ConflictException('此问题类型已变化，请重新打开核对后保存');
      }
      return this.finish(issue.summary, kind, originalKind);
    }
    if (issue) {
      if (typeof input?.revision !== 'string' || !/^[a-f0-9]{32}:[a-f0-9]{32}$/u.test(input.revision)) {
        throw new BadRequestException('问题已更新，请重新打开编辑');
      }
      const [expectedSummary, expectedDetail] = input.revision.split(':');
      const [latestSummary, latestDetail] = crossIssueRevision(bindings, issue.summary, issue.detail).split(':');
      if ((expectedSummary !== latestSummary && (summaryChanged || moving)) || (expectedDetail !== latestDetail && (detailChanged || moving))) {
        throw new ConflictException('此问题已有更新，请重新打开核对后保存');
      }
    }

    // A shared detail must never be edited for another aggregate row as a side effect.
    const shared = crossIssueLinks(issue?.detail?.fields?.['汇总表']).filter(id => id !== recordId).length > 0;
    let detailId = issue?.detail?.record_id;
    if (moving || (detailChanged && (!detailId || shared))) {
      const baseDetail = {
        ...copyCrossIssueDetail(kind, issue?.detail?.fields),
        飞检楼栋: values.building, 月份: values.month, [source.description]: values.description,
        ...detail,
      };
      const created = await this.create(source.tableId, baseDetail, crossIssueClientToken(clientToken, 'detail'), token);
      detailId = created.record_id;
      if (!matchesCrossIssueFields(created.fields, baseDetail)) {
        const verified = await this.read(source.tableId, detailId!, token);
        if (!matchesCrossIssueFields(verified.fields, baseDetail)) {
          throw new ServiceUnavailableException('整改明细创建结果尚未确认，请使用原表单重试');
        }
      }
      summary[source.label] = [detailId];
      if (moving) {
        summary['类型'] = source.label;
        summary[CROSS_ISSUE_SOURCES[originalKind].label] = [];
      }
    } else if (detailChanged && detailId) {
      await this.update(source.tableId, detailId, detail, token);
    }

    if (summaryChanged || Array.isArray(summary[source.label])) {
      await this.update(CROSS_ISSUE_SUMMARY_TABLE, recordId!, summary, token);
    }
    let saved = await this.read(CROSS_ISSUE_SUMMARY_TABLE, recordId!, token);
    if (detailId && crossIssueDetailId(saved, kind) !== detailId) {
      saved = await this.read(CROSS_ISSUE_SUMMARY_TABLE, saved.record_id!, token);
      if (crossIssueDetailId(saved, kind) !== detailId) {
        throw new ServiceUnavailableException('整改明细关联尚未确认，请使用原表单重试');
      }
    }
    if (crossIssueKind(extractDisplayText(saved.fields?.['类型'])) !== kind) {
      throw new ServiceUnavailableException('问题类型写入结果尚未确认，请使用原表单重试');
    }
    if (moving && crossIssueDetailId(saved, originalKind)) {
      throw new ServiceUnavailableException('新类型已写入，原明细关联尚待核对，请重新打开记录');
    }
    const expected = this.withoutLinks(summary);
    if (!matchesCrossIssueFields(saved.fields, expected)) {
      throw new ServiceUnavailableException('问题保存结果尚未确认，请使用原表单重试');
    }
    return this.finish(saved, kind, originalKind);
  }

  private async registerIssue(kind: CrossIssueKind, summary: Fields, detail: Fields, clientToken: string,
    principal: CrossIssuePrincipal, token: string) {
    const actor = principal.accountId ?? [principal.role, principal.purchaseBuilding, principal.displayName];
    const ordered = (fields: Fields) => Object.entries(fields).sort(([left], [right]) => left.localeCompare(right));
    const fingerprint = createHash('sha256').update(JSON.stringify([
      actor, principal.impersonation?.actorAccountId, kind, ordered(summary), ordered(detail),
    ])).digest('hex');
    const existing = await this.registrations.read(clientToken, fingerprint);
    if (existing?.completed) return { recordId: existing.summaryId! };

    const receipt = existing || { fingerprint };
    if (!existing) await this.registrations.save(clientToken, receipt);
    const source = CROSS_ISSUE_SOURCES[kind];
    let savedDetail = receipt.detailId
      ? await this.read(source.tableId, receipt.detailId, token)
      : await this.create(source.tableId, detail, crossIssueClientToken(clientToken, 'detail'), token);
    if (!receipt.detailId) {
      receipt.detailId = savedDetail.record_id!;
      await this.registrations.save(clientToken, receipt);
      if (!matchesCrossIssueFields(savedDetail.fields, detail)) {
        savedDetail = await this.read(source.tableId, receipt.detailId, token);
      }
    }
    if (!matchesCrossIssueFields(savedDetail.fields, detail)) {
      throw new ServiceUnavailableException('整改明细创建结果尚未确认，请使用原请求核对');
    }
    const summaryFields = { ...summary, 类型: source.label };
    let savedSummary = receipt.summaryId
      ? await this.read(CROSS_ISSUE_SUMMARY_TABLE, receipt.summaryId, token)
      : await this.create(CROSS_ISSUE_SUMMARY_TABLE, { ...summaryFields, [source.label]: [receipt.detailId] },
        crossIssueClientToken(clientToken, 'summary'), token);
    if (!receipt.summaryId) {
      receipt.summaryId = savedSummary.record_id!;
      await this.registrations.save(clientToken, receipt);
      if (crossIssueDetailId(savedSummary, kind) !== receipt.detailId || !matchesCrossIssueFields(savedSummary.fields, summaryFields)) {
        savedSummary = await this.read(CROSS_ISSUE_SUMMARY_TABLE, receipt.summaryId, token);
      }
    }
    if (crossIssueDetailId(savedSummary, kind) !== receipt.detailId || !matchesCrossIssueFields(savedSummary.fields, summaryFields)) {
      throw new ServiceUnavailableException('问题登记结果尚未确认，请使用原请求核对');
    }
    await this.registrations.save(clientToken, { ...receipt, completed: true });
    return this.finish(savedSummary, kind, kind);
  }

  private finish(record: BitableRecordItem, kind: CrossIssueKind, originalKind: CrossIssueKind) {
    for (const tableId of new Set([CROSS_ISSUE_SUMMARY_TABLE, CROSS_ISSUE_SOURCES[kind].tableId, CROSS_ISSUE_SOURCES[originalKind].tableId])) {
      invalidateBitableRecordCache({ appToken: CROSS_ISSUE_APP_TOKEN, tableId, deletePersisted: true });
    }
    this.onChange(record);
    return { recordId: record.record_id! };
  }

  private async bindings(kind: CrossIssueKind, token: string, principal: CrossIssuePrincipal, summary?: BitableRecordItem) {
    const [common, local, active] = await Promise.all([
      this.readMetadata(CROSS_ISSUE_SUMMARY_TABLE, token),
      this.readMetadata(CROSS_ISSUE_SOURCES[kind].tableId, token),
      this.people(),
    ]);
    const building = (common.get('楼栋') || []).filter(option =>
      canWriteCrossIssueBuilding(principal, crossIssuePermissionBuilding(option.value), summary));
    const people = [...new Map([...active, ...crossIssuePeople(summary?.fields?.['问题提交人'])]
      .map(person => [person.value, person])).values()];
    // Aggregate options supply all months, including the first quarter before a detail table has its first entry.
    const metadata = new Map([...local, ['月份', common.get('月份') || []]]);
    return crossIssueFieldBindings(kind, metadata, building, people);
  }

  private async readIssue(originalKind: CrossIssueKind, recordId: string, token: string, principal: CrossIssuePrincipal, destination?: CrossIssueKind): Promise<EditableIssue> {
    if (!/^rec[a-z0-9_-]{1,125}$/iu.test(recordId)) throw new BadRequestException('交叉互查问题记录 ID 无效');
    const summary = await this.read(CROSS_ISSUE_SUMMARY_TABLE, recordId, token);
    if (!canEditCrossIssue(principal, summary)) throw new ForbiddenException('无权修改该楼栋的问题');
    const kind = crossIssueKind(extractDisplayText(summary.fields?.['类型']));
    if (!kind || (kind !== originalKind && kind !== destination)) {
      throw new ConflictException('问题类型已变化，请重新打开记录');
    }
    const detailId = crossIssueDetailId(summary, kind);
    if (!detailId) return { kind, summary };
    const detail = await this.read(CROSS_ISSUE_SOURCES[kind].tableId, detailId, token);
    const building = crossIssuePermissionBuilding(detail.fields?.['飞检楼栋']);
    if ((!building && principal.role === 'site_member') ||
      (building && !canWriteCrossIssueBuilding(principal, building, summary))) {
      throw new ForbiddenException('无权修改关联楼栋的整改明细');
    }
    return { kind, summary, detail };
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

  private async readMetadata(table: string, token: string): Promise<Map<string, Options>> {
    const cached = this.metadata.get(table);
    if (cached && cached.expiresAt > Date.now()) return cached.options;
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
    if (result.data?.code !== 0 || record?.record_id !== id) throw new ServiceUnavailableException('问题记录读取失败');
    return record;
  }

  private async create(table: string, fields: Fields, clientToken: string, token: string): Promise<BitableRecordItem> {
    const result = await this.http.axiosRef.post(this.baseUrl(table) + '/records', { fields }, {
      ...this.request(token), params: { client_token: clientToken, user_id_type: 'open_id' },
    }).catch(() => { throw new ServiceUnavailableException('飞书创建结果尚未确认，请使用原表单重试'); });
    const record = result.data?.data?.record as BitableRecordItem | undefined;
    if (result.data?.code !== 0 || !record?.record_id) throw new ServiceUnavailableException('飞书暂时无法创建问题记录');
    return record;
  }

  private async update(table: string, id: string, fields: Fields, token: string): Promise<void> {
    const result = await this.http.axiosRef.put(this.baseUrl(table) + '/records/' + encodeURIComponent(id), { fields }, {
      ...this.request(token), params: { user_id_type: 'open_id' },
    }).catch(() => { throw new ServiceUnavailableException('飞书保存结果尚未确认，请使用原表单重试'); });
    if (result.data?.code !== 0) throw new ServiceUnavailableException('飞书暂时无法保存问题记录');
    const expected = table === CROSS_ISSUE_SUMMARY_TABLE ? this.withoutLinks(fields) : fields;
    if (!matchesCrossIssueFields(result.data?.data?.record?.fields, expected)) {
      const confirmed = await this.read(table, id, token);
      if (!matchesCrossIssueFields(confirmed.fields, expected)) throw new ServiceUnavailableException('飞书保存结果尚未确认，请使用原表单重试');
    }
  }
}

