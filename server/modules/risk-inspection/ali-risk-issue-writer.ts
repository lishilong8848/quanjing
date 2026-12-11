import { BadRequestException, ConflictException, ForbiddenException, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import type { HttpService } from '@nestjs/axios';
import { createHash } from 'node:crypto';
import type { AccessPrincipal } from '../../../shared/access-control.interface';
import { canPerformBusinessAction, hasBusinessPermissionSomewhere, isSignedInBusinessPrincipal } from '../../../shared/business-permissions';
import type { AliRiskIssue, AliRiskIssueEditor, CrossIssueEditField, CrossIssueFieldValue } from '../../../shared/risk-inspection.interface';
import { recordProfessionalSpecialty } from '../../common/access/professional-record-scope';
import { extractDateValue, extractDisplayText, invalidateBitableRecordCache, pickField, type BitableRecordItem } from '../../common/feishu/bitable-direct-read';
import { crossIssueClientToken } from './cross-issue-editor';
import { mapAliRiskIssue } from './risk-inspection.mapper';

type WireFields = Record<string, unknown>;
type Source = { appToken: string; tableId: string; tenant: string };
type Binding = CrossIssueEditField & { name: string };
type Metadata = { field_name?: unknown; type?: unknown; property?: { options?: Array<{ name?: unknown }> } };
type Update = { values?: unknown; revision?: unknown; clientMutationId?: unknown };
type Saved = { recordId: string; issue: AliRiskIssue };
const WRITE = { module: 'risk', action: 'update' } as const;
const SHANGHAI_OFFSET = 8 * 60 * 60_000;
const FIELDS = [
  { key:'description', label:'问题描述', type:'textarea', names:['风险&问题内容描述','问题描述','问题'], wire:1, required:true },
  { key:'level', label:'风险等级', type:'select', names:['风险等级','风险级别'], wire:3 },
  { key:'status', label:'风险状态', type:'select', names:['风险状态'], wire:3 },
  { key:'currentStatus', label:'当前状态', type:'text', names:['当前状态'], wire:1 },
  { key:'completionState', label:'完成情况', type:'select', names:['完成情况'], wire:3 },
  { key:'completed', label:'是否完成（现场填写）', type:'checkbox', names:['是否完成（现场填写）'], wire:7 },
  { key:'dueAt', label:'截止日期', type:'date', names:['截止日期','计划完成日期'], wire:5 },
  { key:'closedAt', label:'实际关闭日期', type:'date', names:['实际关闭日期','关闭日期'], wire:5 },
  { key:'notes', label:'备注', type:'textarea', names:['备注'], wire:1 },
] as const;

export function aliRiskRecordAuthority(record: BitableRecordItem) {
  const fields = record.fields || {};
  const building = extractDisplayText(pickField(fields, ['楼栋','机楼']), '、')
    .split(/[、,，;；/]/u).map(part => part.trim().replace(/^南通([A-EH]楼|110站)$/iu, '$1'));
  const specialty = recordProfessionalSpecialty(record).split(/[、,，;；/]/u).map(part => part.trim().replace(/专业$/u, '')).join('、');
  return { building, specialty };
}

export function canEditAliRiskIssue(principal: AccessPrincipal | undefined, record: BitableRecordItem): boolean {
  return isSignedInBusinessPrincipal(principal) &&
    canPerformBusinessAction(principal, { ...WRITE, ...aliRiskRecordAuthority(record) });
}

function value(field: Binding, raw: unknown): CrossIssueFieldValue {
  if (field.type === 'checkbox') return raw === true;
  if (field.type === 'date') return extractDateValue(raw) || '';
  return extractDisplayText(raw);
}

function wire(field: Binding, raw: unknown) {
  if (field.type === 'checkbox') {
    if (typeof raw !== 'boolean') throw new BadRequestException(field.label + '填写无效');
    return raw;
  }
  if (raw === null && !field.required) return null;
  if (typeof raw !== 'string' || raw.length > (field.type === 'textarea' ? 5000 : 250)) throw new BadRequestException(field.label + '填写无效');
  const text = raw.trim();
  if (!text) {
    if (field.required) throw new BadRequestException('请填写' + field.label);
    return null;
  }
  if (field.type === 'select' && !field.options?.some(option => option.value === text)) throw new BadRequestException(field.label + '选项已变更，请重新选择');
  if (field.type !== 'date') return text;
  const epoch = /^\d{4}-\d{2}-\d{2}$/u.test(text) ? Date.parse(text + 'T00:00:00+08:00') : NaN;
  if (!Number.isFinite(epoch) || new Date(epoch + SHANGHAI_OFFSET).toISOString().slice(0, 10) !== text) throw new BadRequestException(field.label + '日期无效');
  return epoch;
}

function revision(record: BitableRecordItem, fields: Binding[]) {
  return createHash('sha256').update(JSON.stringify([record.record_id, aliRiskRecordAuthority(record),
    fields.map(field => [field.name, value(field, record.fields?.[field.name])])])).digest('hex');
}

export class AliRiskIssueWriter {
  private readonly saves = new Map<string, Promise<Saved>>();
  private readonly schema = new Map<string, { expires: number; request: Promise<Binding[]> }>();

  constructor(private readonly http: HttpService, private readonly source: () => Promise<Source>, private readonly changed: (record: BitableRecordItem) => void) {}

  async editor(id: string, principal?: AccessPrincipal): Promise<AliRiskIssueEditor> {
    this.authorize(id, principal);
    const { record, fields } = await this.open(id, principal);
    return { recordId: id, fields: fields.map(({ name: _name, ...field }) => field),
      values: Object.fromEntries(fields.map(field => [field.key, value(field, record.fields?.[field.name])])),
      revision: revision(record, fields) };
  }

  async save(id: string, input: Update | undefined, principal?: AccessPrincipal): Promise<Saved> {
    this.authorize(id, principal);
    if (!input || Object.keys(input).some(key => !['values','revision','clientMutationId'].includes(key)) ||
      !input.values || typeof input.values !== 'object' || Array.isArray(input.values) ||
      typeof input.revision !== 'string' || !/^[0-9a-f]{64}$/u.test(input.revision)) throw new BadRequestException('编辑内容或记录版本无效，请重新打开原问题');
    crossIssueClientToken(input.clientMutationId, 'ali-risk-edit:' + id);
    const pending = (this.saves.get(id)?.catch(() => undefined) || Promise.resolve()).then(() => this.write(id, input, principal));
    this.saves.set(id, pending);
    try { return await pending; } finally { if (this.saves.get(id) === pending) this.saves.delete(id); }
  }

  private authorize(id: string, principal?: AccessPrincipal) {
    if (!isSignedInBusinessPrincipal(principal) || !hasBusinessPermissionSomewhere(principal, WRITE)) throw new ForbiddenException('无权编辑现场风险问题');
    if (typeof id !== 'string' || !/^rec[A-Za-z0-9_-]{1,125}$/u.test(id)) throw new BadRequestException('现场风险记录 ID 无效');
  }

  private async open(id: string, principal?: AccessPrincipal) {
    const source = await this.source();
    const [record, fields] = await Promise.all([this.read(source, id), this.metadata(source)]);
    if (!canEditAliRiskIssue(principal, record)) throw new ForbiddenException('当前问题超出授权楼栋或专业范围');
    return { source, record, fields };
  }

  private async write(id: string, input: Update, principal?: AccessPrincipal): Promise<Saved> {
    const { source, record, fields } = await this.open(id, principal);
    const changes: WireFields = {};
    for (const [key, raw] of Object.entries(input.values as Record<string, unknown>)) {
      const field = fields.find(item => item.key === key);
      if (!field) throw new BadRequestException('保存内容包含不可编辑字段');
      if (value(field, record.fields?.[field.name]) === raw) continue;
      const next = wire(field, raw);
      if (value(field, record.fields?.[field.name]) !== value(field, next)) changes[field.name] = next;
    }
    const matches = (remote: BitableRecordItem) => fields.every(field => !Object.hasOwn(changes, field.name) ||
      value(field, remote.fields?.[field.name]) === value(field, changes[field.name]));
    const currentRevision = revision(record, fields);
    if (!Object.keys(changes).length) return currentRevision === input.revision ? this.result(record) : this.finish(source, record);
    if (currentRevision !== input.revision) throw new ConflictException('原问题已有更新，请重新打开核对后保存');
    let response;
    try { response = await this.http.axiosRef.put(this.recordUrl(source, id), { fields: changes }, this.request(source)); }
    catch { throw new ServiceUnavailableException('原问题写入结果尚未确认，请保留原草稿重试'); }
    if (response.data?.code === 1254043) throw new NotFoundException('原问题已不存在，未创建新的记录');
    if (response.data?.code !== 0) throw new ServiceUnavailableException('现场风险问题暂时无法保存');
    const candidate = response.data?.data?.record as BitableRecordItem | undefined;
    const saved = candidate?.record_id === id && matches(candidate)
      ? { ...record, ...candidate, fields: { ...record.fields, ...candidate.fields, ...changes } } : await this.read(source, id);
    if (!matches(saved)) throw new ServiceUnavailableException('原问题保存结果尚未确认，请保留原草稿重试');
    return this.finish(source, saved);
  }

  private finish(source: Source, saved: BitableRecordItem): Saved {
    invalidateBitableRecordCache({ appToken: source.appToken, tableId: source.tableId, deletePersisted: true });
    this.changed(saved);
    return this.result(saved);
  }

  private result(record: BitableRecordItem): Saved {
    const today = new Date(Date.now() + SHANGHAI_OFFSET).toISOString().slice(0,10);
    return { recordId: record.record_id!, issue: { ...mapAliRiskIssue(record, today), canEdit: true } };
  }

  private metadata(source: Source) {
    const key = source.appToken + '/' + source.tableId;
    const cached = this.schema.get(key);
    if (cached && cached.expires > Date.now()) return cached.request;
    const request = this.readMetadata(source).catch(error => { this.schema.delete(key); throw error; });
    this.schema.set(key, { expires: Date.now() + 5 * 60_000, request });
    return request;
  }

  private async readMetadata(source: Source): Promise<Binding[]> {
    const response = await this.http.axiosRef.get(this.tableUrl(source) + '/fields', { ...this.request(source), params: { page_size: 100 } })
      .catch(() => { throw new ServiceUnavailableException('现场风险表单字段暂时无法核对'); });
    const data = response.data?.data;
    if (response.data?.code !== 0 || !Array.isArray(data?.items) || data.has_more !== false) throw new ServiceUnavailableException('现场风险表单字段暂时无法核对');
    const fields = FIELDS.flatMap(({ names, wire: expected, ...field }) => {
      const match = names.map(name => (data.items as Metadata[]).filter(item => item.field_name === name)).find(rows => rows.length);
      if (!match || match.length !== 1 || match[0].type !== expected) return [];
      const { field_name, property } = match[0];
      const options = field.type === 'select' && Array.isArray(property?.options) ? property.options.flatMap(option =>
        typeof option.name === 'string' && option.name ? [{ value: option.name, label: option.name }] : []) : undefined;
      if (field.type === 'select' && !options?.length) return [];
      return [{ ...field, name: String(field_name), ...(options ? { options } : {}) }];
    });
    if (!fields.length) throw new ServiceUnavailableException('当前现场风险表没有已核验的可编辑字段');
    return fields;
  }

  private async read(source: Source, id: string): Promise<BitableRecordItem> {
    const response = await this.http.axiosRef.get(this.recordUrl(source, id), this.request(source))
      .catch(() => { throw new ServiceUnavailableException('现场风险问题暂时无法读取'); });
    if (response.data?.code === 1254043) throw new NotFoundException('未找到原现场风险问题');
    const record = response.data?.data?.record;
    if (response.data?.code !== 0 || record?.record_id !== id || !record.fields || typeof record.fields !== 'object' || Array.isArray(record.fields)) {
      throw new ServiceUnavailableException('原现场风险问题无法核对');
    }
    return record;
  }

  private request(source: Source) {
    return { headers: { Authorization: 'Bearer ' + source.tenant }, timeout: 8_000, maxRedirects: 0, params: { user_id_type: 'open_id' } };
  }
  private tableUrl(source: Source) {
    return 'https://open.feishu.cn/open-apis/bitable/v1/apps/' + encodeURIComponent(source.appToken) + '/tables/' + encodeURIComponent(source.tableId);
  }
  private recordUrl(source: Source, id: string) {
    return this.tableUrl(source) + '/records/' + encodeURIComponent(id);
  }
}
