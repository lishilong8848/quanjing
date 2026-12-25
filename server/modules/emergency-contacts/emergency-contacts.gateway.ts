import { HttpService } from '@nestjs/axios';
import { BadGatewayException, Injectable } from '@nestjs/common';
import {
  extractDisplayText,
  fetchBitableRecords,
  getRecordId,
  getTenantAccessToken,
  pickField,
  type BitableRecordItem,
} from '../../common/feishu/bitable-direct-read';
import {
  EMERGENCY_CONTACT_FIELDS, EMERGENCY_DUTY_BUILDINGS, EMERGENCY_DUTY_SHIFTS,
  type ContactField, type ContactValues, type EmergencyDutyAssignment,
} from '../../../shared/emergency-contacts';
import { activePersonnelSource, extractActivePersonnelBuildings, isInactivePersonnelRecord } from '../bitable-sync/active-personnel-directory';

// The wiki link resolves to this one Base/table. All mutations are confined to it.
const APP_TOKEN = 'KdCZbSL5CaTErKsFwFucddA5nYd';
const TABLE_ID = 'tbl7Cao0DwxZ3CjO';
const TABLE_URL = `https://open.feishu.cn/open-apis/bitable/v1/apps/${APP_TOKEN}/tables/${TABLE_ID}`;
const FIELD_DEFINITIONS: Record<ContactField, { id: string; type: number }> = {
  group: { id: 'fldH8jwILd', type: 3 },
  role: { id: 'fldcnzPxFi', type: 3 },
  position: { id: 'fld6eK3xnL', type: 1 },
  name: { id: 'fld2TWSp6G', type: 1 },
  phone: { id: 'fld3rPbvQ2', type: 1 },
  backupName: { id: 'fld62Oth2P', type: 1 },
  backupPhone: { id: 'fldwdqBRDG', type: 1 },
};

interface Option { id: string; name: string; color?: number }
export interface DirectoryField {
  field_id: string;
  field_name: string;
  type: number;
  property?: { options?: Option[] };
  description?: { disable_sync?: boolean; text?: string };
  ui_type?: string;
  is_primary?: boolean;
  is_hidden?: boolean;
}

interface TableSchema {
  groupField: DirectoryField;
  roleField: DirectoryField;
}

interface FeishuResponse<T> { code: number; data?: T }
interface RecordPage { items?: DirectoryField[]; has_more?: boolean; page_token?: string }

function responseCode(error: unknown): number | undefined {
  return (error as { response?: { data?: { code?: number } } })?.response?.data?.code;
}

function failure(operation: string, code?: number): BadGatewayException {
  return new BadGatewayException(`飞书应急通讯录${operation}失败${code !== undefined ? `（${code}）` : ''}，请刷新核对后重试`);
}

function textValue(value: unknown): string {
  if (typeof value === 'string') return value;
  if (Array.isArray(value) && value.every(part => part && typeof part.text === 'string')) {
    return value.map(part => part.text).join('');
  }
  return extractDisplayText(value, '');
}

export function valuesFromBitable(record: BitableRecordItem): ContactValues {
  const fields = record.fields || {};
  const result = {} as ContactValues;
  for (const key of Object.keys(EMERGENCY_CONTACT_FIELDS) as ContactField[]) {
    result[key] = textValue(fields[EMERGENCY_CONTACT_FIELDS[key]]);
  }
  return result;
}

export function contactBitableFields(values: Partial<ContactValues>): Record<string, string | null> {
  const result: Record<string, string | null> = {};
  for (const key of Object.keys(EMERGENCY_CONTACT_FIELDS) as ContactField[]) {
    if (values[key] !== undefined) result[EMERGENCY_CONTACT_FIELDS[key]] = values[key] || null;
  }
  return result;
}

export function dutyNameKey(name: string): string {
  return name.normalize('NFKC').replace(/\s+/gu, '');
}

export function mapDutyRoster(records: readonly BitableRecordItem[]): Map<string, EmergencyDutyAssignment> {
  const matches = new Map<string, EmergencyDutyAssignment | null>();
  for (const record of records) {
    const fields = record.fields || {};
    if (isInactivePersonnelRecord(fields)) continue;
    const name = dutyNameKey(extractDisplayText(pickField(fields, ['姓名']), ' ').trim()
      || extractDisplayText(pickField(fields, ['员工姓名', '员工', '人员']), ' '));
    if (!name) continue;
    if (matches.has(name)) {
      matches.set(name, null);
      continue;
    }
    const personnelBuildings = extractActivePersonnelBuildings(pickField(fields, ['机楼/专业', '机楼专业']));
    const buildingLabel = personnelBuildings[0] === '110' ? '110站' : `${personnelBuildings[0]}楼`;
    const building = personnelBuildings.length === 1 ? EMERGENCY_DUTY_BUILDINGS.find(value => value === buildingLabel) : undefined;
    const team = extractDisplayText(pickField(fields, ['班组', '班别']), ' ').normalize('NFKC').replace(/\s+/gu, '').toUpperCase();
    const shiftLabel = team === '长白班' ? '长白' : /^[ABCD]$/u.test(team) ? `${team}班` : team;
    const shift = EMERGENCY_DUTY_SHIFTS.find(value => value === shiftLabel);
    const position = extractDisplayText(pickField(fields, ['岗位']), ' ').trim();
    matches.set(name, building && shift ? { building, shift, position } : null);
  }
  const assignments = new Map<string, EmergencyDutyAssignment>();
  for (const [name, assignment] of matches) {
    if (assignment) assignments.set(name, assignment);
  }
  return assignments;
}

@Injectable()
export class EmergencyContactsGateway {
  constructor(private readonly http: HttpService) {}

  async read(): Promise<{ schema: TableSchema; records: BitableRecordItem[] }> {
    // Strict direct reads, with a short in-memory cache managed by this module only.
    // A failed source read must never masquerade as an empty directory.
    try {
      const [schema, records] = await Promise.all([
        this.readSchema(),
        fetchBitableRecords(this.http, {
          appToken: APP_TOKEN, tableId: TABLE_ID, tableName: '应急通讯录',
          fieldNames: Object.values(EMERGENCY_CONTACT_FIELDS),
          cacheTtlMs: 0, allowStale: false, strict: true,
        }),
      ]);
      if (records.some(record => !getRecordId(record) || !record.fields)) throw failure('记录读取');
      return { schema, records };
    } catch (error) {
      if (error instanceof BadGatewayException) throw error;
      throw failure('读取', responseCode(error));
    }
  }

  async readDutyRoster(forceRefresh = false): Promise<Map<string, EmergencyDutyAssignment>> {
    const source = activePersonnelSource();
    if (!source.appToken) throw failure('人员班组读取');
    const records = await fetchBitableRecords(this.http, {
      ...source, appToken: source.appToken, tableName: '应急通讯录在职人员班组',
      fieldNames: ['姓名', '员工姓名', '机楼/专业', '离职/异动情况', '班组', '岗位'],
      cacheTtlMs: 15000, forceRefresh, allowStale: false, strict: true,
    });
    if (!records.length) throw failure('人员班组读取');
    return mapDutyRoster(records);
  }

  private async readSchema(): Promise<TableSchema> {
    const fields: DirectoryField[] = [];
    let pageToken: string | undefined;
    do {
      const page: RecordPage = await this.request('GET', '/fields', '字段读取', undefined, {
        page_size: 100, ...(pageToken ? { page_token: pageToken } : {}),
      });
      fields.push(...(page.items || []));
      if (page.has_more && (!page.page_token || page.page_token === pageToken)) throw failure('字段分页读取');
      pageToken = page.has_more ? page.page_token : undefined;
    } while (pageToken);
    for (const key of Object.keys(FIELD_DEFINITIONS) as ContactField[]) {
      const expected = FIELD_DEFINITIONS[key];
      const actual = fields.find(field => field.field_id === expected.id);
      if (!actual || actual.type !== expected.type || actual.field_name !== EMERGENCY_CONTACT_FIELDS[key]) {
        throw new BadGatewayException(`飞书应急通讯录字段「${EMERGENCY_CONTACT_FIELDS[key]}」已变更，请核对表结构`);
      }
    }
    const groupField = fields.find(field => field.field_id === FIELD_DEFINITIONS.group.id)!;
    const roleField = fields.find(field => field.field_id === FIELD_DEFINITIONS.role.id)!;
    for (const field of [groupField, roleField]) {
      const options = field.property?.options;
      if (!Array.isArray(options) || options.some(option => !option.id || !option.name)) throw failure('选项读取');
    }
    return { groupField, roleField };
  }

  async create(values: ContactValues, requestId: string): Promise<string> {
    const result = await this.request<{ record?: BitableRecordItem }>('POST', '/records', '新增', {
      fields: contactBitableFields(values),
    }, { client_token: requestId, ignore_consistency_check: false });
    const id = result.record && getRecordId(result.record);
    if (!id) throw failure('新增结果核对');
    return id;
  }

  async update(id: string, values: Partial<ContactValues>): Promise<void> {
    const result = await this.request<{ record?: BitableRecordItem }>('PUT', `/records/${encodeURIComponent(id)}`, '人员修改', {
      fields: contactBitableFields(values),
    }, { ignore_consistency_check: false });
    if (!result.record || getRecordId(result.record) !== id) throw failure('修改结果核对');
  }

  async deleteRecord(id: string): Promise<void> {
    const result = await this.request<{ deleted?: boolean; record_id?: string }>('DELETE', `/records/${encodeURIComponent(id)}`, '人员删除');
    if (!result.deleted || result.record_id !== id) throw failure('删除结果核对');
  }

  async renameGroup(field: DirectoryField, optionId: string, name: string): Promise<void> {
    const property = { ...field.property, options: field.property!.options!.map(option => option.id === optionId ? { ...option, name } : option) };
    const result = await this.request<{ field?: DirectoryField }>('PUT', `/fields/${encodeURIComponent(field.field_id)}`, '组别修改', {
      field_name: field.field_name,
      type: field.type,
      property,
      ...(field.description ? { description: field.description } : {}),
      ...(field.ui_type ? { ui_type: field.ui_type } : {}),
      ...(field.is_primary !== undefined ? { is_primary: field.is_primary } : {}),
      ...(field.is_hidden !== undefined ? { is_hidden: field.is_hidden } : {}),
    });
    const actual = result.field?.property?.options;
    if (!actual || property.options.some(option => !actual.some(current => current.id === option.id && current.name === option.name))) {
      throw failure('组别修改结果核对');
    }
  }

  async renamePositions(ids: string[], name: string): Promise<void> {
    for (let offset = 0; offset < ids.length; offset += 500) {
      const batch = ids.slice(offset, offset + 500);
      const result = await this.request<{ records?: BitableRecordItem[] }>('POST', '/records/batch_update', '岗位修改', {
        records: batch.map(id => ({ record_id: id, fields: contactBitableFields({ position: name }) })),
      }, { ignore_consistency_check: false });
      const updatedIds = new Set(result.records?.map(getRecordId));
      if (batch.some(id => !updatedIds.has(id))) throw failure('岗位修改结果核对');
    }
  }

  private async request<T>(method: 'GET' | 'POST' | 'PUT' | 'DELETE', path: string, operation: string, data?: unknown, params?: Record<string, unknown>): Promise<T> {
    try {
      const token = await getTenantAccessToken(this.http);
      const response = await this.http.axiosRef.request<FeishuResponse<T>>({
        method, url: TABLE_URL + path, data, params,
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        timeout: 20000,
      });
      if (response.data?.code !== 0 || !response.data.data) throw failure(operation, response.data?.code);
      return response.data.data;
    } catch (error) {
      if (error instanceof BadGatewayException) throw error;
      throw failure(operation, responseCode(error));
    }
  }
}
