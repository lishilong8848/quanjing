import { HttpService } from '@nestjs/axios';
import { BadGatewayException, BadRequestException, ConflictException, ForbiddenException, GatewayTimeoutException, Injectable, ServiceUnavailableException } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { createReadStream, readFileSync } from 'node:fs';
import { lstat, mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import FormData = require('form-data');
import { FILE_PUBLICATION_LIMITS } from '../../../shared/file-publication-limits';
import { FILE_PUBLICATION_RECORD_ID, filePublicationRecordUrl, parseFilePublicationTableLink,
  type FilePublicationTableLink } from '../../../shared/file-publication-link';
import {
  completedFilePublicationField, FILE_PUBLICATION_BATCH_FIELDS, isEditableFilePublicationField,
  readEditableFilePublicationField, type FilePublicationFieldType, type FilePublicationFieldValue,
  type FilePublicationMetadata, type FilePublicationPreviewField,
} from '../../../shared/file-publication-fields';
import { FILE_PUBLICATION_NATURE, type FilePublicationNotice } from '../../../shared/file-publication-notice';
import { feishuIdentityFingerprint } from '../../common/access/feishu-access-approved-grants';
import { withPersonnelDirectoryDeadline } from '../../common/access/personnel-directory-deadline';
import { readEnv } from '../../common/config/external-services.config';
import { readPublicApplicationUrl } from '../../common/config/public-application-url';
import { extractDisplayText, fetchBitableRecords, getTenantAccessToken, pickField, resolveBitableAppToken } from '../../common/feishu/bitable-direct-read';
import type { BitableRecordSearchFilterCondition } from '../../common/feishu/bitable-direct-read';
import { activePersonnelSource, buildActivePersonnelDirectory, readCachedActivePersonnel } from '../bitable-sync/active-personnel-directory';
import { readEmployeeOnboardingConfig } from '../bitable-sync/employee-onboarding.config';
import { filePublicationStateRoot, writeFilePublicationJson } from './file-publication.store';

const FEISHU = 'https://open.feishu.cn/open-apis';
const FEISHU_DIRECT_UPLOAD_BYTES = 20 * 1024 * 1024;
const UPLOAD_PART_INTERVAL_MS = 210;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const TOKEN = /^[\w-]{1,160}$/u;
const RECORD_ID = FILE_PUBLICATION_RECORD_ID;
const CONTROL = /[\u0000-\u001f\u007f]/u;
const CHAT_ID = /^oc_[A-Za-z0-9_-]{1,125}$/u;
const OPEN_ID = /^ou_[A-Za-z0-9_-]{1,125}$/u;
const RECIPIENT_NAME_FIELDS = ['姓名', '员工姓名', '员工', '人员'];
const RECIPIENT_OPEN_ID_FIELDS = ['飞书 open_id', 'open_id', 'Open ID'];
const RECIPIENT_PERSONNEL_FIELDS = [
  ...RECIPIENT_NAME_FIELDS, ...RECIPIENT_OPEN_ID_FIELDS, '机楼/专业', '机楼专业', '岗位', '离职/异动情况',
];
const RECIPIENT_PERSONNEL_TTL_MS = 5 * 60_000;
const RECIPIENT_PERSONNEL_WAIT_MS = 20_000;
const RESERVED_FIELDS = new Set(['__proto__', 'constructor', 'prototype']);
const RECORD_MISSING_CODE = 1254043;
const RECORD_PAGE_SIZE = 50;
const RECORD_FIELD_ERRORS = new Set([1254015, 1254044, 1254045, 1254060, 1254061, 1254062, 1254063, 1254064, 1254065, 1254130]);
const SUPERVISOR_PUBLICATION_TABLE = { appToken: 'MliKbC3fXa8PXrsndKscmxjdn1g', tableId: 'tblL5N6TdeDS7I80' };
const SUPERVISOR_PUBLICATION_TEXT_FIELD = 'fldphuVsCk';
const PUBLICATION_CARD_TITLE = '文件发布通知';
const deliveryRejections = new Map([
  [230001, '飞书拒绝了通知参数'],
  [230002, '机器人未加入目标群'],
  [230006, '飞书应用未启用机器人'],
  [230013, '此人员不在机器人的可用范围'],
  [230027, '机器人没有发送权限'],
  [230038, '飞书不允许向该跨租户单聊发送'],
  [230053, '该人员已停止接收机器人消息'],
  [230054, '该会话不支持此通知类型'],
  [230099, '飞书拒绝生成通知卡片'],
  [232009, '目标群已解散'],
]);

export class FilePublicationDeliveryRejected extends Error {}

export interface FilePublicationFile {
  name: string;
  size: number;
}

export interface FilePublicationGroup {
  id: string;
  name: string;
  kind?: 'person' | 'group';
}

export interface FilePublicationPreview {
  tableName: string;
  sourceUrl: string;
  fields: FilePublicationPreviewField[];
  title: string;
  code: string;
  attachmentField: { key: string; name: string };
  batchField?: { key: string; name: string };
  codeFieldKey?: string;
  noticeVersionFieldKey?: string;
  noticeNatureFieldKey?: string;
  schemaVersion: string;
  fileDefaults?: Array<FilePublicationFile & { code: string; recognizedCode?: boolean; values: Record<string, string> }>;
}

export interface PreparedFilePublication {
  tableName: string;
  sourceUrl: string;
  title: string;
  code: string;
  appToken: string;
  tableId: string;
  batchField?: string;
  fields: Record<string, FilePublicationFieldValue | Array<{ file_token: string }>>;
  manualFields?: Record<string, FilePublicationFieldType>;
}

export function publicationMetadataValues(fields: FilePublicationPreviewField[], metadata: FilePublicationMetadata): FilePublicationMetadata {
  const known = new Set(fields.map(field => field.key));
  if (Object.keys(metadata).some(key => !known.has(key))) {
    throw new BadRequestException('多维表资料字段已变化，请重新解析后提交');
  }
  const values: FilePublicationMetadata = {};
  for (const field of fields) {
    const raw = metadata[field.key];
    if (field.manual) {
      const value = completedFilePublicationField(field, raw);
      if (value === undefined) throw new BadRequestException(`请检查台账字段「${field.name}」的填写格式`);
      if (value !== null) values[field.key] = value;
    } else if (raw !== undefined) {
      if (typeof raw !== 'string' || (field.required && !raw.trim()) ||
          Array.from(raw).length > (field.maxLength ?? 2_000) || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(raw)) {
        throw new BadRequestException(`请检查「${field.name}」的内容和字数`);
      }
      values[field.key] = raw.trim();
    }
  }
  return values;
}

export interface FilePublicationRecordTarget {
  appToken: string;
  tableId: string;
}

export interface FilePublicationRecordColumn {
  key: string;
  name: string;
  type: number;
  options?: Array<{ id: string; name: string }>;
}

export interface FilePublicationRecordSchema extends FilePublicationRecordTarget {
  tableName: string;
  sourceUrl: string;
  fields: FilePublicationRecordColumn[];
}

export interface FilePublicationTableRecord {
  id: string;
  fields: Record<string, unknown>;
}

interface ConfiguredTable extends FilePublicationTableLink {
  label: string;
  extraFields: string[];
}

interface TableField {
  id: string;
  name: string;
  type: number;
  primary: boolean;
  options?: FilePublicationRecordColumn['options'];
}

const METADATA_NAMES = {
  title: ['资料名称', '文件名称', '文档名称', '文件名', '发布名称', '名称', '标题'],
  code: ['文件编号', '资料编号', '文档编号', '文件编码', '编号'],
  nature: ['发布文件性质', '发布性质', '文件性质'],
  version: ['发布版本号', '更新的版本号', '更新版本号', '文件版本号', '版本号'],
  notes: ['备注', '文件备注', '发布说明', '备注说明', '说明', '摘要'],
  batch: FILE_PUBLICATION_BATCH_FIELDS,
  attachment: ['发布文件', '文件附件', '附件', '上传文件', '文件', '资料'],
} as const;

function object(input: unknown): Record<string, unknown> {
  return input !== null && typeof input === 'object' && !Array.isArray(input)
    ? input as Record<string, unknown>
    : {};
}

function label(input: unknown): string {
  return typeof input === 'string' && input.trim().length <= 120 && !CONTROL.test(input)
    ? input.trim()
    : '';
}

function configuration<T>(name: string, parse: (row: Record<string, unknown>) => T | null, defaultRows = ''): T[] {
  const raw = readEnv(name) || defaultRows;
  if (!raw) return [];
  try {
    const rows: unknown = JSON.parse(raw);
    if (!Array.isArray(rows) || rows.length > 40) throw new Error();
    return rows.map(row => {
      const value = parse(object(row));
      if (!value) throw new Error();
      return value;
    });
  } catch {
    throw new ServiceUnavailableException('文件发布配置无效，请联系平台管理员');
  }
}

function parseConfiguredTable(row: Record<string, unknown>): ConfiguredTable | null {
  const link = parseFilePublicationTableLink(row.url);
  const name = label(row.label);
  const extras = row.extraFields ?? [];
  if (!link || !name || !Array.isArray(extras) || extras.length > 12 || extras.some(value => !label(value))) return null;
  return { ...link, label: name, extraFields: extras.map(label) };
}

function configuredTables(): ConfiguredTable[] {
  const tables = configuration('FILE_PUBLICATION_TABLES_JSON', parseConfiguredTable, JSON.stringify([{
    label: '文件发布台账',
    url: 'https://vnet.feishu.cn/base/MliKbC3fXa8PXrsndKscmxjdn1g?table=tblzKmM9oQrtJwIw',
  }]));
  if (new Set(tables.map(table => table.key)).size !== tables.length) {
    throw new ServiceUnavailableException('文件发布台账配置重复');
  }
  return tables;
}

function presetSources(tables: ConfiguredTable[]) {
  return tables.map(({ label, url }) => ({ label, url }));
}

interface PublicationPresetChange {
  revision: string;
  next: ConfiguredTable[];
  retiredUrl?: string;
}

function checkFiles(files: readonly FilePublicationFile[], allowEmpty: boolean): void {
  if (!Array.isArray(files) || (!allowEmpty && files.length === 0) || files.length > FILE_PUBLICATION_LIMITS.maxFiles) {
    throw new BadRequestException('请选择 1 至 10 个文件');
  }
  let bytes = 0;
  for (const file of files) {
    if (typeof file?.name !== 'string' || !file.name.trim() || Array.from(file.name).length > 180 ||
      CONTROL.test(file.name) || /[\\/]/u.test(file.name) ||
      !Number.isSafeInteger(file.size) || file.size < 1 || file.size > FILE_PUBLICATION_LIMITS.maxFileBytes) {
      throw new BadRequestException('文件名或文件大小无效，每个文件最多 50 MB');
    }
    bytes += file.size;
  }
  if (bytes > FILE_PUBLICATION_LIMITS.maxTotalBytes) throw new BadRequestException('每批文件合计最多 100 MB');
}

function inferMetadata(files: readonly FilePublicationFile[]) {
  if (!files.length) return { title: '', code: '', notes: '', recognizedCode: false };
  const stem = files[0].name.trim().replace(/\.[^.]+$/u, '');
  const prefix = /^(?<code>(?=[A-Za-z0-9]*[A-Za-z])[A-Za-z0-9]+(?:[-_][A-Za-z0-9]+)*[-_]\d{2,})(?=$|[\s_\-—·：:]|[\u3400-\u9fff])/u.exec(stem);
  const code = prefix?.groups?.code || `FP-${createHash('sha256').update(JSON.stringify(files.map(file => [file.name, file.size]))).digest('hex').slice(0, 10).toUpperCase()}`;
  const title = stem.slice(prefix?.[0].length || 0).replace(/^[\s_\-—·：:]+/u, '') || stem || files[0].name;
  const notes = `附件 ${files.length} 个：${files.map(file => file.name).join('、')}`;
  return { title, code, notes: Array.from(notes).slice(0, 2000).join(''), recognizedCode: !!prefix?.groups?.code };
}

function namedField(fields: TableField[], names: readonly string[], type: number): TableField | undefined {
  return names.map(name => fields.find(field => field.type === type && field.name === name)).find(Boolean);
}

function publicationAttachmentField(fields: TableField[]): TableField | undefined {
  const attachments = fields.filter(field => field.type === 17);
  return namedField(attachments, METADATA_NAMES.attachment, 17) ??
    (attachments.length === 1 ? attachments[0] : undefined);
}

function recordText(value: unknown): string {
  if (typeof value === 'string') return value;
  return Array.isArray(value) ? value.map(item => object(item).text ?? '').join('') : '';
}

function recordsUrl(target: { appToken: string; tableId: string }): string {
  return `${FEISHU}/bitable/v1/apps/${target.appToken}/tables/${target.tableId}/records`;
}

function recordUrl(target: FilePublicationRecordTarget, id: string): string {
  if (!RECORD_ID.test(id)) throw new BadRequestException('台账记录编号无效');
  return `${recordsUrl(target)}/${id}`;
}

function isPageToken(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= 4096 && !CONTROL.test(value);
}

function recordApiError(label: string, code: unknown) {
  if (code === 1254302 || code === 1254304) {
    return new ForbiddenException(`${label}失败，请检查飞书应用对该表的权限`);
  }
  if (typeof code === 'number' && RECORD_FIELD_ERRORS.has(code)) {
    return new BadRequestException(`${label}失败，飞书拒绝了字段或其值，请刷新字段后检查内容`);
  }
  const detail = typeof code === 'number' ? `（飞书 ${code}）` : '';
  return new BadGatewayException(`${label}失败${detail}，请稍后核对结果`);
}

function tableRecord(value: unknown, expectedId?: string): FilePublicationTableRecord {
  const { record_id: id, fields } = object(value);
  if (typeof id !== 'string' || !RECORD_ID.test(id) || (expectedId !== undefined && id !== expectedId) ||
      fields === null || typeof fields !== 'object' || Array.isArray(fields)) {
    throw new BadGatewayException('台账记录回执无效');
  }
  return { id, fields: object(fields) };
}

function selectOptions(value: unknown): NonNullable<TableField['options']> {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new BadGatewayException('台账选项回执无效');
  const options = value.flatMap(item => {
    const { id, name } = object(item);
    if (typeof id !== 'string' || !TOKEN.test(id) || typeof name !== 'string' || CONTROL.test(name)) {
      throw new BadGatewayException('台账选项回执无效');
    }
    // A Feishu select field may contain an empty label. Do not offer it as a choice.
    return name.trim() ? [{ id, name }] : [];
  });
  if (new Set(options.map(option => option.id)).size !== options.length ||
      new Set(options.map(option => option.name)).size !== options.length) {
    throw new BadGatewayException('台账选项无法唯一识别');
  }
  return options;
}

type FilePublicationCardDocument = { title: string; code: string; notice?: FilePublicationNotice; recordId?: string };
type FilePublicationCardData = FilePublicationCardDocument & {
  files: readonly FilePublicationFile[];
  sourceUrl?: string;
  mode?: 'archive' | 'publish' | 'manual';
  manualMessage?: string;
  documents?: readonly FilePublicationCardDocument[];
};

function publicationDocumentCopy(document: FilePublicationCardDocument) {
  const nature = document.notice && FILE_PUBLICATION_NATURE[document.notice.nature];
  const lines = [
    nature ? `文件名称：${document.title}` : document.title,
    ...(document.code ? [`文件编号：${document.code}`] : []),
    ...(nature ? [`更新的版本号：${document.notice?.version || '—'}`] : []),
  ];
  return { nature, lines };
}

function manualPublicationAttachmentUrl(document: FilePublicationCardDocument, archiveLink: FilePublicationTableLink | null) {
  return archiveLink && document.recordId && RECORD_ID.test(document.recordId)
    ? filePublicationRecordUrl(archiveLink, document.recordId) : '';
}

function publicationPageUrl(batch: Omit<FilePublicationCardData, 'files'> & { id: string }): string {
  try {
    if (batch.mode === 'manual') {
      const table = parseFilePublicationTableLink(batch.sourceUrl);
      if (!table) throw new Error();
      return table.url;
    }
    const page = new URL(readPublicApplicationUrl(['FEISHU_PUBLIC_BASE_URL', 'APP_PUBLIC_URL']));
    if (page.protocol !== 'https:' || page.username || page.password || page.search || page.hash) throw new Error();
    page.pathname = `${page.pathname.replace(/\/+$/u, '')}/file-publication`;
    page.searchParams.set('batch', batch.id);
    return page.toString();
  } catch {
    throw new FilePublicationDeliveryRejected('文件发布通知链接未配置');
  }
}

export function buildFilePublicationCard(batch: Omit<FilePublicationCardData, 'files'>, pageUrl: string): Record<string, unknown> {
  const line = (content: string) => ({ tag: 'div', text: { tag: 'plain_text', content } });
  const button = (content: string, url: string, type: 'default' | 'primary') => ({
    tag: 'button', type, text: { tag: 'plain_text', content },
    behaviors: [{ type: 'open_url', default_url: url }],
  });
  const archiveLink = parseFilePublicationTableLink(batch.sourceUrl);
  const downloadButton = button('查看并下载文件', pageUrl, 'primary');
  const actions = batch.mode === 'manual' && archiveLink ? button('存档多维链接', archiveLink.url, 'primary') : archiveLink ? {
    tag: 'column_set', flex_mode: 'flow', horizontal_spacing: '8px',
    columns: [downloadButton, button('存档多维链接', archiveLink.url, 'default')]
      .map(action => ({ tag: 'column', width: 'auto', elements: [action] })),
  } : downloadButton;
  const entries = (batch.documents ?? [batch]).flatMap((document, index) => {
    const { nature, lines } = publicationDocumentCopy(document);
    const attachmentUrl = batch.mode === 'manual' ? manualPublicationAttachmentUrl(document, archiveLink) : '';
    return [
      ...(index > 0 ? [{ tag: 'hr' }] : []),
      ...(nature ? [{
        tag: 'markdown',
        content: `${batch.documents ? `${index + 1}.` : ''}发布文件性质：<font color='${nature.color}'>${nature.label}</font>`,
      }] : []),
      ...lines.map(line),
      ...(attachmentUrl ? [button('查看台账附件', attachmentUrl, 'default')] : []),
    ];
  });
  return {
    schema: '2.0',
    header: { template: 'blue', title: { tag: 'plain_text', content: PUBLICATION_CARD_TITLE } },
    body: { elements: [...(batch.manualMessage ? [line(batch.manualMessage)] : []), ...entries, actions] },
  };
}

@Injectable()
export class FilePublicationGateway {
  private readonly presetPath = join(filePublicationStateRoot(), 'shared-table-presets.json');
  private recipientFields?: { key: string; deadline: number; fields: Promise<string[]> };

  constructor(private readonly http: HttpService) {}

  groups(): FilePublicationGroup[] {
    const groups = configuration('FILE_PUBLICATION_GROUPS_JSON', row => {
      const id = typeof row.id === 'string' && /^oc_[\w-]{1,120}$/u.test(row.id) ? row.id : '';
      const name = label(row.name);
      return id && name ? { id, name } : null;
    });
    if (new Set(groups.map(group => group.id)).size !== groups.length) {
      throw new ServiceUnavailableException('文件发布接收群组配置重复');
    }
    return groups;
  }

  tables(): Array<{ key: string; label: string; link: string }> {
    return this.publicationTables().map(table => ({ key: table.key, label: table.label, link: table.url }));
  }

  recordSources() {
    return presetSources(configuredTables());
  }

  presetOptions() {
    const tables = this.publicationTables();
    return { sources: presetSources(tables), presetRevision: this.presetRevision(tables) };
  }

  async planPresetChange(input: unknown): Promise<PublicationPresetChange> {
    const { revision, action, currentUrl, label: name, url } = object(input);
    if (typeof revision !== 'string' || !/^[a-f0-9]{64}$/u.test(revision) ||
        (action !== 'add' && action !== 'update' && action !== 'delete')) {
      throw new BadRequestException('台账维护参数无效，请刷新后重试');
    }
    const tables = this.publicationTables();
    this.assertPresetRevision(tables, revision);
    const index = action === 'add' ? -1 : tables.findIndex(table => table.url === currentUrl);
    const current = tables[index];
    if (action !== 'add' && !current) throw new BadRequestException('找不到要维护的预存台账');
    if (action === 'delete') {
      return { revision, next: tables.filter((_, row) => row !== index), retiredUrl: current.url };
    }
    const candidate = parseConfiguredTable({ label: name, url });
    if (!candidate) throw new BadRequestException('请输入台账名称和包含数据表的飞书多维表链接');
    if (tables.some((table, row) => row !== index && table.key === candidate.key)) {
      throw new ConflictException('这个飞书多维表链接已预存');
    }
    if (!current && tables.length >= 40) throw new BadRequestException('最多预存 40 张台账');
    if (current?.key === candidate.key) candidate.extraFields = current.extraFields;
    else await this.inspectTarget(await this.resolveTarget(candidate), []);
    return {
      revision,
      next: current ? tables.map((table, row) => row === index ? candidate : table) : [...tables, candidate],
      ...(current && current.key !== candidate.key ? { retiredUrl: current.url } : {}),
    };
  }

  async savePresetChange(change: PublicationPresetChange) {
    this.assertPresetRevision(this.publicationTables(), change.revision);
    const rows = change.next.map(({ label, url, extraFields }) => ({ label, url, extraFields }));
    await mkdir(dirname(this.presetPath), { recursive: true });
    await writeFilePublicationJson(this.presetPath, { schema: 1, tables: rows });
    return { sources: presetSources(change.next), presetRevision: this.presetRevision(change.next) };
  }

  private publicationTables(): ConfiguredTable[] {
    let content: string;
    try {
      content = readFileSync(this.presetPath, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return configuredTables();
      throw new ServiceUnavailableException('共享预存台账不可读取，请联系平台管理员');
    }
    try {
      const { schema, tables } = object(JSON.parse(content));
      if (schema !== 1 || !Array.isArray(tables) || tables.length > 40) throw new Error();
      const rows = tables.map(row => {
        const parsed = parseConfiguredTable(object(row));
        if (!parsed) throw new Error();
        return parsed;
      });
      if (new Set(rows.map(row => row.key)).size !== rows.length) throw new Error();
      return rows;
    } catch {
      throw new ServiceUnavailableException('共享预存台账配置损坏，请联系平台管理员');
    }
  }

  private presetRevision(tables: ConfiguredTable[]) {
    return createHash('sha256').update(JSON.stringify(tables)).digest('hex');
  }

  private assertPresetRevision(tables: ConfiguredTable[], revision: string) {
    if (revision !== this.presetRevision(tables)) {
      throw new ConflictException({ code: 'PUBLICATION_PRESETS_CHANGED', message: '共享台账已被更新，请刷新后重试' });
    }
  }

  async getRecordSchema(link: string): Promise<FilePublicationRecordSchema> {
    const target = await this.target(link, true);
    const auth = await this.tenantToken();
    const fields = await this.listFields(target, auth, true);
    return {
      tableName: target.label,
      sourceUrl: target.url,
      appToken: target.appToken,
      tableId: target.tableId,
      fields: fields.map(({ id, name, type, options }) => ({ key: id, name, type, ...(options ? { options } : {}) })),
    };
  }

  async listTableRecords(
    link: string, pageToken?: string, expectedTarget?: FilePublicationRecordTarget,
    search?: { keyword: string; fieldNames: readonly string[] },
  ): Promise<{
    records: FilePublicationTableRecord[];
    pageToken?: string;
    total?: number;
  }> {
    if (pageToken !== undefined && !isPageToken(pageToken)) throw new BadRequestException('台账分页参数无效');
    const target = await this.recordTarget(link, expectedTarget);
    const auth = await this.tenantToken();
    const config = {
      ...this.request(auth), params: { page_size: RECORD_PAGE_SIZE, ...(pageToken ? { page_token: pageToken } : {}) },
    };
    const url = recordsUrl(target);
    const data = search
      ? await this.api('搜索台账记录', () => this.http.axiosRef.post(`${url}/search`, {
        filter: { conjunction: 'or', conditions: search.fieldNames.map(field_name => ({
          field_name, operator: 'contains', value: [search.keyword],
        })) },
      }, config), 'table')
      : await this.api('读取台账记录', () => this.http.axiosRef.get(url, {
        ...config, params: { ...config.params, text_field_as_array: true },
      }), 'table');
    const explicitEmptyFirstPage = pageToken === undefined && !Object.hasOwn(data, 'items') &&
      data.has_more === false && data.total === 0 && (data.page_token === undefined || data.page_token === '');
    const items = explicitEmptyFirstPage ? [] : data.items;
    if (!Array.isArray(items) || items.length > RECORD_PAGE_SIZE ||
        (data.has_more !== undefined && typeof data.has_more !== 'boolean')) {
      throw new BadGatewayException('台账记录分页回执无效');
    }
    const records = items.map(item => tableRecord(item));
    if (new Set(records.map(record => record.id)).size !== records.length) {
      throw new BadGatewayException('台账记录无法唯一识别');
    }
    const total = typeof data.total === 'number' && Number.isSafeInteger(data.total) && data.total >= records.length
      ? data.total : undefined;
    const page = { records, ...(total !== undefined ? { total } : {}) };
    if (!data.has_more) return page;
    if (!isPageToken(data.page_token) || data.page_token === pageToken) {
      throw new BadGatewayException('台账记录分页回执无效');
    }
    return { ...page, pageToken: data.page_token };
  }

  async getTableRecord(link: string, id: string, expectedTarget?: FilePublicationRecordTarget): Promise<FilePublicationTableRecord | null> {
    const target = await this.recordTarget(link, expectedTarget);
    return this.getRecordAtTarget(target, id, await this.tenantToken());
  }

  private async getRecordAtTarget(target: FilePublicationRecordTarget, id: string, auth: string) {
    const url = recordUrl(target, id);
    const data = await this.api('核对台账记录', () => this.http.axiosRef.get(url, {
      ...this.request(auth), params: { text_field_as_array: true },
    }), 'table-or-missing');
    return data === null ? null : tableRecord(data.record, id);
  }

  async verifyArchivedFiles(link: string, references: ReadonlyArray<{ recordId: string; fileName: string }>) {
    const target = await this.target(link);
    const auth = await this.tenantToken();
    const attachment = publicationAttachmentField(await this.listFields(target, auth));
    if (!attachment) throw new BadRequestException('台账没有可唯一识别的附件列');
    const records = new Map(await Promise.all([...new Set(references.map(file => file.recordId))].map(async id =>
      [id, await this.getRecordAtTarget(target, id, auth)] as const)));
    const files = references.map(({ recordId, fileName }, index) => {
      const record = records.get(recordId);
      if (!record) throw new BadRequestException(`第 ${index + 1} 个文件的台账记录不存在，请核对记录链接`);
      const raw = record.fields[attachment.name];
      const matches = (Array.isArray(raw) ? raw : []).map(object).filter(item =>
        typeof item.name === 'string' && item.name.trim().normalize('NFC') === fileName);
      const match = matches[0];
      if (matches.length !== 1 || typeof match.file_token !== 'string' || !TOKEN.test(match.file_token) ||
          typeof match.size !== 'number' || !Number.isSafeInteger(match.size) || match.size <= 0) {
        throw new BadRequestException(`第 ${index + 1} 个文件未找到唯一有效的附件，请核对附件原名（含扩展名）`);
      }
      return { name: fileName, size: match.size, token: match.file_token };
    });
    const revision = createHash('sha256').update(JSON.stringify([
      target.appToken, target.tableId, attachment.id, references, files,
    ])).digest('hex');
    return { files: files.map(({ name, size }) => ({ name, size })), revision };
  }

  async createTableRecord(
    link: string, clientToken: string, fields: Record<string, unknown>, expectedTarget?: FilePublicationRecordTarget,
  ): Promise<FilePublicationTableRecord> {
    if (!UUID.test(clientToken)) throw new BadRequestException('台账新增请求编号无效');
    const target = await this.recordTarget(link, expectedTarget);
    const auth = await this.tenantToken();
    const data = await this.api('新增台账记录', () => this.http.axiosRef.post(recordsUrl(target), { fields }, {
      ...this.request(auth), params: { client_token: clientToken, ignore_consistency_check: false },
    }), 'table');
    return tableRecord(data.record);
  }

  async updateTableRecord(
    link: string, id: string, fields: Record<string, unknown>, expectedTarget?: FilePublicationRecordTarget,
  ): Promise<FilePublicationTableRecord> {
    const target = await this.recordTarget(link, expectedTarget);
    const url = recordUrl(target, id);
    const auth = await this.tenantToken();
    const data = await this.api('修改台账记录', () => this.http.axiosRef.put(url, { fields }, {
      ...this.request(auth), params: { ignore_consistency_check: false },
    }), 'table');
    return tableRecord(data.record, id);
  }

  async deleteTableRecord(link: string, id: string, expectedTarget?: FilePublicationRecordTarget): Promise<void> {
    const target = await this.recordTarget(link, expectedTarget);
    await this.deleteRecordAtTarget(target, id);
  }

  async deleteArchivedRecord(target: FilePublicationRecordTarget, id: string): Promise<void> {
    if (!TOKEN.test(target.appToken) || !/^tbl[\w-]{1,120}$/u.test(target.tableId)) {
      throw new ServiceUnavailableException('文件发布记录缺少有效的存档位置');
    }
    await this.deleteRecordAtTarget(target, id);
  }

  private async deleteRecordAtTarget(target: FilePublicationRecordTarget, id: string): Promise<void> {
    const url = recordUrl(target, id);
    const auth = await this.tenantToken();
    const data = await this.api('删除台账记录', () => this.http.axiosRef.delete(url, {
      ...this.request(auth), params: { ignore_consistency_check: false },
    }), 'table-or-missing');
    if (data === null) return; // A previous attempt may have already removed this exact record.
    if (data.deleted !== true || data.record_id !== id) throw new BadGatewayException('删除台账记录结果待核对');
  }

  async parse(link: string, files: readonly FilePublicationFile[]): Promise<FilePublicationPreview> {
    checkFiles(files, true);
    const { preview, title, code, notes } = await this.inspect(link, files);
    return { ...preview, fileDefaults: files.map(file => {
      const inferred = inferMetadata([file]);
      return { name: file.name, size: file.size, code: inferred.code, recognizedCode: inferred.recognizedCode, values: {
        [title.id]: inferred.title,
        ...(code ? { [code.id]: inferred.code } : {}),
        ...(notes ? { [notes.id]: inferred.notes } : {}),
      } };
    }) };
  }

  async prepareBatch(input: {
    batchId: string; link: string; metadata: FilePublicationMetadata;
    files: readonly (FilePublicationFile & { path: string })[];
    schemaVersion?: string;
    notice?: FilePublicationNotice;
  }): Promise<PreparedFilePublication> {
    this.assertBatchId(input.batchId);
    checkFiles(input.files, false);
    const { target, preview, attachment, title, code, batch, nature, version, legacy } = await this.inspect(input.link, input.files);
    const currentSchema = input.schemaVersion === preview.schemaVersion;
    if (input.schemaVersion && !currentSchema && input.schemaVersion !== legacy.version &&
        (input.notice || input.schemaVersion !== legacy.versionWithoutNotice)) {
      throw new BadRequestException('多维表写入字段已变化，请重新解析后提交');
    }
    const writeFields = currentSchema ? preview.fields : legacy.fields;
    const metadata = publicationMetadataValues(writeFields, input.metadata);
    const populatedFields = writeFields.filter(field => !field.manual || Object.hasOwn(metadata, field.key));
    const fields: PreparedFilePublication['fields'] = Object.fromEntries(populatedFields.map(field => [
      field.name, metadata[field.key] ?? field.value,
    ]));
    const manualFields = Object.fromEntries(populatedFields.flatMap(field => field.manual ? [[field.name, field.manual]] : []));
    const selectedTitle = String(fields[title.name] || '');
    if (!selectedTitle) throw new BadRequestException('请填写资料名称');
    const selectedCode = code ? String(fields[code.name] || '') : input.notice?.code || preview.code;
    if (input.notice) {
      if (!selectedCode) throw new BadRequestException('请填写文件编号');
      if (nature) fields[nature.name] = FILE_PUBLICATION_NATURE[input.notice.nature].label;
      if (version) fields[version.name] = input.notice.version || '';
    }
    if (batch) fields[batch.name] = input.batchId;

    const configured = await this.target(input.link);
    if (target.appToken !== configured.appToken || target.tableId !== configured.tableId) {
      throw new ServiceUnavailableException('文件发布台账刚刚发生变化，请重新解析');
    }
    const token = await this.tenantToken();
    const attachments: Array<{ file_token: string }> = [];
    for (const file of input.files) {
      attachments.push({ file_token: await this.uploadAttachment(target.appToken, file, token) });
    }
    fields[attachment.name] = attachments;
    return {
      tableName: preview.tableName, sourceUrl: preview.sourceUrl, title: selectedTitle,
      code: selectedCode,
      appToken: target.appToken, tableId: target.tableId,
      ...(batch ? { batchField: batch.name } : {}),
      ...(Object.keys(manualFields).length ? { manualFields } : {}),
      fields,
    };
  }

  async commitBatch(prepared: PreparedFilePublication, batchId: string): Promise<string> {
    this.assertBatchId(batchId);
    const target = await this.assertPreparedTarget(prepared, batchId);
    const auth = await this.tenantToken();
    try {
      const data = await this.api('写入文件发布台账', () => this.http.axiosRef.post(
        recordsUrl(target), { fields: prepared.fields },
        { ...this.request(auth), params: { client_token: batchId, ignore_consistency_check: false } },
      ));
      const id = object(data.record).record_id;
      if (typeof id === 'string' && /^rec[\w-]{1,120}$/u.test(id)) return id;
    } catch (error) {
      const recovered = await this.findCommittedBatch(prepared, batchId).catch(() => null);
      if (recovered) return recovered;
      throw error;
    }
    const recovered = await this.findCommittedBatch(prepared, batchId);
    if (recovered) return recovered;
    throw new BadGatewayException('文件发布台账写入结果待核对，请保留原批次重试');
  }

  async findCommittedBatch(prepared: PreparedFilePublication, batchId: string): Promise<string | null> {
    this.assertBatchId(batchId);
    if (!prepared.batchField) return null;
    const target = await this.assertPreparedTarget(prepared, batchId);
    const auth = await this.tenantToken();
    const data = await this.api('核对文件发布台账', () => this.http.axiosRef.post(`${recordsUrl(target)}/search`, {
      field_names: Object.keys(prepared.fields),
      filter: { conjunction: 'and', conditions: [{ field_name: prepared.batchField, operator: 'is', value: [batchId] }] },
    }, { ...this.request(auth), params: { page_size: 10 } }));
    if (!Array.isArray(data.items) || data.has_more || data.items.length > 1) {
      throw new BadGatewayException('文件发布台账批次无法唯一核对');
    }
    if (!data.items.length) return null;
    const row = object(data.items[0]);
    const stored = object(row.fields);
    const matches = Object.entries(prepared.fields).every(([name, expected]) => {
      const actual = stored[name];
      const manualField = prepared.manualFields && Object.hasOwn(prepared.manualFields, name) ? prepared.manualFields[name] : undefined;
      if (manualField) return JSON.stringify(readEditableFilePublicationField(manualField, actual)) === JSON.stringify(expected);
      if (typeof expected === 'string') return recordText(actual) === expected;
      return Array.isArray(expected) && Array.isArray(actual) && actual.length === expected.length &&
        expected.every((file, index) => typeof file === 'object' && file.file_token === object(actual[index]).file_token);
    });
    if (!matches || recordText(stored[prepared.batchField]) !== batchId ||
      typeof row.record_id !== 'string' || !/^rec[\w-]{1,120}$/u.test(row.record_id)) {
      throw new BadGatewayException('文件发布台账批次回执无效');
    }
    return row.record_id;
  }

  async registerSupervisorPublication(batch: Omit<FilePublicationCardData, 'files'> & { id: string },
    document: FilePublicationCardDocument, registrationId: string): Promise<string> {
    this.assertBatchId(batch.id);
    this.assertBatchId(registrationId);
    const target = SUPERVISOR_PUBLICATION_TABLE;
    const auth = await this.tenantToken();
    const field = (await this.listFields(target, auth, true)).find(item => item.id === SUPERVISOR_PUBLICATION_TEXT_FIELD && item.type === 1);
    if (!field) throw new BadGatewayException('主管多维表缺少文件发布登记文本字段');
    const marker = `登记编号：${registrationId}`;
    const url = recordsUrl(target);
    const data = await this.api('核对主管多维文件发布登记', () => this.http.axiosRef.post(`${url}/search`, {
      field_names: [field.name],
      filter: { conjunction: 'and', conditions: [{ field_name: field.name, operator: 'contains', value: [marker] }] },
    }, { ...this.request(auth), params: { page_size: 10 } }), 'table');
    const rows = data.items ?? (data.total === 0 ? [] : undefined);
    if (!Array.isArray(rows) || data.has_more || rows.length > 1) {
      throw new BadGatewayException('主管多维文件发布登记无法唯一核对');
    }
    if (rows.length) {
      const row = object(rows[0]);
      if (typeof row.record_id !== 'string' || !RECORD_ID.test(row.record_id) ||
        !recordText(object(row.fields)[field.name]).split(/\r?\n/u).includes(marker)) {
        throw new BadGatewayException('主管多维文件发布登记回执无效');
      }
      return row.record_id;
    }

    const archiveLink = parseFilePublicationTableLink(batch.sourceUrl);
    if (!archiveLink) throw new BadGatewayException('文件发布存档多维链接无效');
    const attachmentUrl = batch.mode === 'manual' ? manualPublicationAttachmentUrl(document, archiveLink) : '';
    const { nature, lines } = publicationDocumentCopy(document);
    const content = [
      PUBLICATION_CARD_TITLE,
      ...(batch.manualMessage ? [batch.manualMessage] : []),
      ...(nature ? [`发布文件性质：${nature.label}`] : []),
      ...lines,
      ...(attachmentUrl ? [`查看台账附件：${attachmentUrl}`] : []),
      `存档多维链接：${archiveLink.url}`,
      ...(batch.mode === 'manual' ? [] : [`查看并下载文件：${publicationPageUrl(batch)}`]),
      marker,
    ].join('\n');
    const created = await this.api('登记主管多维文件发布记录', () => this.http.axiosRef.post(url, {
      fields: { [field.name]: content },
    }, { ...this.request(auth), params: { client_token: registrationId, ignore_consistency_check: false } }), 'table');
    const recordId = object(created.record).record_id;
    if (typeof recordId !== 'string' || !RECORD_ID.test(recordId)) {
      throw new BadGatewayException('主管多维文件发布登记结果待核对');
    }
    return recordId;
  }

  private async recipientRoster(criteria?: { query?: string; publisherId?: string }) {
    try {
      return await withPersonnelDirectoryDeadline(this.loadRecipientRoster(criteria), RECIPIENT_PERSONNEL_WAIT_MS);
    } catch (error: unknown) {
      let message = '暂时无法读取在职人员表，请稍后重试';
      if (error instanceof ForbiddenException) message = '飞书应用无法读取在职人员表，请联系管理员核对多维表访问权限';
      if (error instanceof GatewayTimeoutException) message = '在职人员表读取超时，请稍后重试';
      throw new ServiceUnavailableException(message);
    }
  }

  private async loadRecipientRoster(criteria?: { query?: string; publisherId?: string }) {
    const source = activePersonnelSource();
    let { appToken, tableId } = source;
    if (!appToken) {
      const configured = readEmployeeOnboardingConfig();
      tableId = configured.tableId;
      appToken = await resolveBitableAppToken(this.http, {
        appToken: configured.appToken,
        wikiToken: configured.wikiToken,
        tableName: '在职人员',
        requestTimeoutMs: () => RECIPIENT_PERSONNEL_WAIT_MS,
      });
    }
    const viewId = tableId === source.tableId ? source.viewId : '';
    const cached = await readCachedActivePersonnel({ appToken, tableId, viewId }).catch(() => null);
    const cachedPeople = cached?.selectablePersonnel ?? cached?.personnel ?? [];
    if (cached && !cached.snapshot.stale && Date.now() - cached.snapshot.fetchedAt < RECIPIENT_PERSONNEL_TTL_MS) {
      if (cachedPeople.some(person => OPEN_ID.test(person.openId))) return cachedPeople;
    }

    // 部分人员表使用别名或没有配置选填列。按实际存在的列读取。
    const fieldNames = await this.loadRecipientFields(appToken, tableId);
    const directIdField = RECIPIENT_OPEN_ID_FIELDS.find(field => fieldNames.includes(field));
    const nameAvailable = fieldNames.includes('姓名');
    const appId = readEnv('FEISHU_APP_ID');
    const publisherId = criteria?.publisherId;
    const cachedPublisher = publisherId && appId ? cachedPeople.find(person =>
      OPEN_ID.test(person.openId) && `feishu-${feishuIdentityFingerprint(appId, person.openId)}` === publisherId) : undefined;
    const conditions: BitableRecordSearchFilterCondition[] = [];
    if (criteria?.query && nameAvailable) {
      conditions.push({ field_name: '姓名', operator: 'contains', value: [criteria.query] });
    }
    if (cachedPublisher) {
      if (nameAvailable) conditions.push({ field_name: '姓名', operator: 'is', value: [cachedPublisher.name] });
      if (directIdField) conditions.push({ field_name: directIdField, operator: 'is', value: [cachedPublisher.openId] });
    }
    const records = await fetchBitableRecords(this.http, {
      appToken,
      tableId,
      viewId: viewId || undefined,
      tableName: '在职人员',
      fieldNames,
      ...(conditions.length ? { filter: { conjunction: 'or', conditions } } : {}),
      cacheTtlMs: RECIPIENT_PERSONNEL_TTL_MS,
      strict: true,
      allowStale: false,
    });
    const now = Date.now();
    const identityRecords = records.map(record => {
      const fields = record.fields ?? {};
      const explicitId = extractDisplayText(pickField(fields, RECIPIENT_OPEN_ID_FIELDS), '').trim();
      return OPEN_ID.test(explicitId)
        ? { ...record, fields: { ...fields, 员工姓名: [{ id: explicitId, name: extractDisplayText(pickField(fields, RECIPIENT_NAME_FIELDS), '').trim() }] } }
        : record;
    });
    const directory = buildActivePersonnelDirectory({ records: identityRecords, fetchedAt: now, expiresAt: now + RECIPIENT_PERSONNEL_TTL_MS }, now);
    return directory.selectablePersonnel ?? directory.personnel;
  }

  private loadRecipientFields(appToken: string, tableId: string): Promise<string[]> {
    const key = `${appToken}:${tableId}`;
    if (this.recipientFields?.key === key && Date.now() < this.recipientFields.deadline) return this.recipientFields.fields;
    const fields = this.tenantToken().then(auth => this.listFields({ appToken, tableId }, auth, true)).then(schema => {
      const available = new Set(schema.map(field => field.name));
      const names = RECIPIENT_PERSONNEL_FIELDS.filter(name => available.has(name));
      if (!RECIPIENT_NAME_FIELDS.some(name => available.has(name))) {
        throw new ServiceUnavailableException('在职人员表没有可用的姓名字段，请核对人员表配置');
      }
      return names;
    }).catch(error => {
      if (this.recipientFields?.fields === fields) this.recipientFields = undefined;
      throw error;
    });
    this.recipientFields = { key, deadline: Date.now() + RECIPIENT_PERSONNEL_TTL_MS, fields };
    return fields;
  }

  async resolvePublisherOpenId(accountId: string): Promise<string | undefined> {
    const appId = readEnv('FEISHU_APP_ID');
    if (!appId) return;
    return (await this.recipientRoster({ publisherId: accountId })).find(person => OPEN_ID.test(person.openId) &&
      `feishu-${feishuIdentityFingerprint(appId, person.openId)}` === accountId)?.openId;
  }

  async searchRecipientPeople(query: string) {
    // Keep the old search response available for clients that have not refreshed yet.
    return (await this.listRecipientPeople(query)).slice(0, 20);
  }

  async listRecipientPeople(query?: string) {
    const seen = new Set<string>();
    const people: Array<{ openId: string; name: string; building: string; position: string }> = [];
    for (const { openId, name, buildings, position } of await this.recipientRoster(query ? { query } : undefined)) {
      if (!OPEN_ID.test(openId) || seen.has(openId)) continue;
      seen.add(openId);
      if (query && !name.normalize('NFC').toLowerCase().includes(query)) continue;
      people.push({ openId, name, building: buildings.map(value => value === '110' ? '110站' : `${value}楼`).join('、'), position });
    }
    return people;
  }

  async resolveManualRecipients(inputs: readonly string[]): Promise<FilePublicationGroup[]> {
    if (inputs.some(input => /^o[cu]_/iu.test(input) && !CHAT_ID.test(input) && !OPEN_ID.test(input))) {
      throw new BadRequestException('请核对通知对象中的飞书人员 Open ID 或群会话 ID');
    }
    const groups = new Map(this.groups().map(group => [group.id, group]));
    const peopleInputs = inputs.filter(input => !CHAT_ID.test(input));
    const people = new Map<string, FilePublicationGroup>();
    if (peopleInputs.length) {
      const roster = await this.recipientRoster();
      const byId = new Map<string, (typeof roster)[number]>();
      const byName = new Map<string, typeof roster>();
      for (const person of roster) {
        if (!byId.has(person.openId)) byId.set(person.openId, person);
        const name = person.name.trim().normalize('NFC');
        const existing = byName.get(name);
        if (existing) existing.push(person);
        else byName.set(name, [person]);
      }
      for (const input of peopleInputs) {
        const directId = OPEN_ID.test(input);
        const matches = byName.get(input);
        const person = directId ? byId.get(input) : matches?.[0];
        if (!person) throw new BadRequestException(`未找到通知人员“${input}”，请核对姓名或本应用 Open ID`);
        if (!directId && matches && matches.length > 1 && !matches.every(match => match.openId === person.openId && OPEN_ID.test(match.openId))) {
          throw new BadRequestException(`通知人员“${input}”重名，请填写对应的飞书 Open ID`);
        }
        if (!OPEN_ID.test(person.openId)) throw new BadRequestException(`“${person.name}”尚未绑定可接收通知的飞书账号`);
        people.set(input, { id: person.openId, name: person.name, kind: 'person' });
      }
    }
    const customChatIds = inputs.filter(input => CHAT_ID.test(input) && !groups.has(input));
    if (customChatIds.length) {
      const auth = await this.tenantToken();
      const concurrency = 8;
      for (let start = 0; start < customChatIds.length; start += concurrency) {
        await Promise.all(customChatIds.slice(start, start + concurrency).map(async id => {
          const data = await this.api('核对文件发布通知群', () => this.http.axiosRef.get(
            `${FEISHU}/im/v1/chats/${id}`, this.request(auth),
          ));
          const name = label(data.name);
          if (!name || (data.chat_mode !== 'group' && data.chat_mode !== 'topic')) {
            throw new BadRequestException(`无法核对群“${id}”，请确认会话 ID 正确且机器人已加入该群`);
          }
          groups.set(id, { id, name, kind: 'group' });
        }));
      }
    }
    return inputs.map(input => (CHAT_ID.test(input) ? groups.get(input) : people.get(input))!);
  }

  async notifyRecipient(batch: FilePublicationCardData & { id: string }, group: FilePublicationGroup, receipt = false): Promise<string> {
    this.assertBatchId(batch.id);
    if (batch.mode !== 'manual') checkFiles(batch.files, false);
    const idType = group.kind === 'person' ? 'open_id' : 'chat_id';
    if (idType === 'open_id' ? !OPEN_ID.test(group.id) : !CHAT_ID.test(group.id)) {
      throw new FilePublicationDeliveryRejected('文件发布通知对象编号无效');
    }
    if (!group.kind && !this.groups().some(configured => configured.id === group.id)) {
      throw new FilePublicationDeliveryRejected('文件发布接收群组未在允许名单中');
    }
    const card = buildFilePublicationCard(batch, publicationPageUrl(batch));
    const content = JSON.stringify(receipt ? {
      ...card,
      header: { template: 'green', title: { tag: 'plain_text', content: '文件已发布并存档' } },
    } : card);
    if (Buffer.byteLength(content) > 30 * 1024) throw new FilePublicationDeliveryRejected('文件发布通知内容过长');
    const uuid = createHash('sha256').update(`file-publication:${batch.id}:${group.id}${receipt ? ':archive-receipt' : ''}`).digest('hex').slice(0, 45);
    const auth = await this.tenantToken().catch(() => {
      throw new FilePublicationDeliveryRejected('文件发布飞书应用认证失败');
    });
    let reply: Record<string, unknown>;
    try {
      reply = object((await this.http.axiosRef.post(`${FEISHU}/im/v1/messages`, {
        receive_id: group.id, msg_type: 'interactive', content, uuid,
      }, { ...this.request(auth), params: { receive_id_type: idType } })).data);
    } catch (error) {
      const rejected = object(object(object(error).response).data).code;
      const reason = typeof rejected === 'number' ? deliveryRejections.get(rejected) : undefined;
      if (reason) throw new FilePublicationDeliveryRejected(reason);
      throw new BadGatewayException('文件发布通知结果待核对');
    }
    const rejected = typeof reply.code === 'number' ? deliveryRejections.get(reply.code) : undefined;
    if (rejected) throw new FilePublicationDeliveryRejected(rejected);
    if (reply.code !== 0) throw new BadGatewayException('文件发布通知结果待核对');
    const data = object(reply.data);
    if (typeof data.message_id !== 'string' || !/^om_[\w-]+$/u.test(data.message_id)) {
      throw new BadGatewayException('文件发布通知结果待核对');
    }
    return data.message_id;
  }

  private async inspect(link: string, files: readonly FilePublicationFile[]) {
    return this.inspectTarget(await this.target(link), files);
  }

  private async inspectTarget(target: ConfiguredTable & { appToken: string }, files: readonly FilePublicationFile[]) {
    const auth = await this.tenantToken();
    const fields = await this.listFields(target, auth);
    const batch = namedField(fields, METADATA_NAMES.batch, 1);
    const code = namedField(fields, METADATA_NAMES.code, 1);
    const nature = namedField(fields, METADATA_NAMES.nature, 1);
    const version = namedField(fields, METADATA_NAMES.version, 1);
    const notes = namedField(fields, METADATA_NAMES.notes, 1);
    const title = namedField(fields, METADATA_NAMES.title, 1) ??
      fields.find(field => field.primary && field.type === 1 &&
        field !== batch && field !== code && field !== notes && field !== nature && field !== version);
    const attachment = publicationAttachmentField(fields);
    if (!title || !attachment) throw new BadRequestException('台账需要资料名称文本列和可唯一识别的附件列');

    const inferred = inferMetadata(files);
    const displayField = (field: TableField, value: string): FilePublicationPreview['fields'][number] => ({
      key: field.id, name: field.name, value, maxLength: field === title || field === code ? 180 : 2000,
      ...(field === title ? { required: true } : {}),
    });
    const baseFields = [displayField(title, inferred.title)];
    if (code) baseFields.push(displayField(code, inferred.code));
    if (notes) baseFields.push(displayField(notes, inferred.notes));
    const legacyFields = [...baseFields];
    for (const name of new Set(target.extraFields)) {
      const field = fields.find(row => row.name === name && row.type === 1);
      if (field && field !== batch && !legacyFields.some(row => row.key === field.id)) {
        legacyFields.push(displayField(field, ''));
      }
    }
    const manualFields = fields.filter(field => ![title, code, notes, nature, version].includes(field) && isEditableFilePublicationField(field))
      .map(field => ({ ...displayField(field, ''), manual: { type: field.type, ...(field.options ? { options: field.options } : {}) } }));
    const previewFields: FilePublicationPreviewField[] = [
      ...baseFields,
      ...(nature ? [{ ...displayField(nature, ''), notice: 'nature' as const }] : []),
      ...(version ? [{ ...displayField(version, ''), notice: 'version' as const }] : []),
      ...manualFields,
    ];
    const mapping = (field: TableField) => ({ key: field.id, name: field.name });
    const commonIdentity = [
      target.appToken, target.tableId, mapping(title), code && mapping(code),
      mapping(attachment), batch && mapping(batch),
    ];
    const hashSchema = (identity: unknown[]) => createHash('sha256').update(JSON.stringify(identity)).digest('hex');
    const legacyIdentity = [...commonIdentity, legacyFields.map(({ key, name }) => [key, name])];
    const noticeIdentity = [nature && mapping(nature), version && mapping(version)];
    const versionWithoutNotice = hashSchema(legacyIdentity);
    const legacy = { fields: legacyFields, versionWithoutNotice,
      version: nature || version ? hashSchema([...legacyIdentity, noticeIdentity]) : versionWithoutNotice };
    const schemaVersion = hashSchema([...commonIdentity, noticeIdentity, 'manual-fields',
      [...previewFields].sort((left, right) => left.key.localeCompare(right.key)).map(({ key, name, manual }) =>
        [key, name, manual?.type, manual?.options && [...manual.options].sort((left, right) => left.id.localeCompare(right.id))]),
    ]);
    return { target, attachment, title, code, batch, nature, version, notes, legacy, preview: {
      tableName: target.label, sourceUrl: target.url,
      title: inferred.title, code: inferred.code, fields: previewFields,
      attachmentField: mapping(attachment), schemaVersion,
      ...(code ? { codeFieldKey: code.id } : {}),
      ...(nature ? { noticeNatureFieldKey: nature.id } : {}),
      ...(version ? { noticeVersionFieldKey: version.id } : {}),
      ...(batch ? { batchField: mapping(batch) } : {}),
    } };
  }

  private async target(link: string, recordAccess = false): Promise<ConfiguredTable & { appToken: string }> {
    const parsed = parseFilePublicationTableLink(link);
    if (!parsed) throw new BadRequestException('请输入包含数据表的飞书多维表链接');
    const table = (recordAccess ? configuredTables() : this.publicationTables()).find(entry => entry.key === parsed.key);
    if (!table) throw new BadRequestException('该多维表尚未配置为文件发布台账');
    return this.resolveTarget(table);
  }

  private async resolveTarget(table: ConfiguredTable): Promise<ConfiguredTable & { appToken: string }> {
    if (table.kind === 'base') return { ...table, appToken: table.token };
    const auth = await this.tenantToken();
    const data = await this.api('解析飞书知识库链接', () => this.http.axiosRef.get(`${FEISHU}/wiki/v2/spaces/get_node`, {
      ...this.request(auth), params: { token: table.token },
    }));
    const node = object(data.node);
    if (node.obj_type !== 'bitable' || typeof node.obj_token !== 'string' || !TOKEN.test(node.obj_token)) {
      throw new BadRequestException('选择的知识库链接不是有效多维表');
    }
    return { ...table, appToken: node.obj_token };
  }

  private async assertPreparedTarget(prepared: PreparedFilePublication, batchId: string) {
    const target = await this.target(prepared.sourceUrl);
    if (target.appToken !== prepared.appToken || target.tableId !== prepared.tableId ||
      (prepared.batchField && prepared.fields[prepared.batchField] !== batchId)) {
      throw new ServiceUnavailableException('已准备的文件发布批次与当前台账配置不一致');
    }
    return target;
  }

  private async recordTarget(link: string, expected?: FilePublicationRecordTarget) {
    const target = await this.target(link, true);
    if (expected && (target.appToken !== expected.appToken || target.tableId !== expected.tableId)) {
      throw new ConflictException('链接对应的多维表已变化，请重新加载');
    }
    return target;
  }

  private async listFields(target: FilePublicationRecordTarget, auth: string, recordSchema = false): Promise<TableField[]> {
    const fields: TableField[] = [];
    const seen = new Set<string>();
    let token = '';
    do {
      const data = await this.api('读取台账字段', () => this.http.axiosRef.get(
        `${FEISHU}/bitable/v1/apps/${target.appToken}/tables/${target.tableId}/fields`, {
          ...this.request(auth), params: { page_size: 100, ...(token ? { page_token: token } : {}) },
        },
      ), recordSchema ? 'table' : undefined);
      if (!Array.isArray(data.items)) throw new BadGatewayException('台账字段回执无效');
      for (const item of data.items) {
        const row = object(item);
        const name = row.field_name;
        const validName = typeof name === 'string' && !!name.trim() && !CONTROL.test(name) &&
          !RESERVED_FIELDS.has(name) && (recordSchema || name === label(name));
        if (typeof row.field_id === 'string' && /^fld[\w-]{1,100}$/u.test(row.field_id) && validName && typeof row.type === 'number' &&
          (!recordSchema || (Number.isSafeInteger(row.type) && row.type > 0))) {
          const field: TableField = { id: row.field_id, name, type: row.type, primary: row.is_primary === true };
          if (row.type === 3 || row.type === 4) field.options = selectOptions(object(row.property).options);
          fields.push(field);
        } else if (recordSchema) {
          throw new BadGatewayException('台账字段回执无效');
        }
      }
      if (!data.has_more) break;
      if (typeof data.page_token !== 'string' || !data.page_token || seen.has(data.page_token) || seen.size >= 20) {
        throw new BadGatewayException('台账字段分页结果异常');
      }
      seen.add(data.page_token);
      token = data.page_token;
    } while (token);
    if (new Set(fields.map(field => field.id)).size !== fields.length ||
      new Set(fields.map(field => field.name)).size !== fields.length) {
      throw new BadGatewayException('台账字段无法唯一识别，请重新配置');
    }
    return fields;
  }

  private async uploadAttachment(appToken: string, file: FilePublicationFile & { path: string }, auth: string): Promise<string> {
    const stat = await lstat(file.path);
    if (!stat.isFile() || stat.size !== file.size) throw new BadRequestException('批次附件已变化，请重新上传');
    const fields = { file_name: file.name, parent_type: 'bitable_file', parent_node: appToken, size: file.size };
    let data: Record<string, unknown>;
    if (file.size > FEISHU_DIRECT_UPLOAD_BYTES) {
      data = await this.uploadAttachmentInParts(file, fields, auth);
    } else {
      const form = new FormData();
      for (const [name, value] of Object.entries(fields)) form.append(name, String(value));
      data = await this.uploadAttachmentRange('upload_all', form, file, auth, 0, file.size);
    }
    if (typeof data.file_token !== 'string' || !/^[\w-]{1,256}$/u.test(data.file_token)) {
      throw new BadGatewayException('上传附件回执无效');
    }
    return data.file_token;
  }

  private async uploadAttachmentInParts(
    file: FilePublicationFile & { path: string },
    fields: { file_name: string; parent_type: string; parent_node: string; size: number },
    auth: string,
  ) {
    const url = `${FEISHU}/drive/v1/medias`;
    const request = { ...this.request(auth), timeout: 60_000 };
    const prepared = await this.api('准备分片上传发布附件', () =>
      this.http.axiosRef.post(`${url}/upload_prepare`, fields, request));
    const { upload_id: uploadId, block_size: size, block_num: count } = prepared;
    if (typeof uploadId !== 'string' || !TOKEN.test(uploadId) ||
      typeof size !== 'number' || !Number.isSafeInteger(size) || size < 1 || size > FEISHU_DIRECT_UPLOAD_BYTES ||
      typeof count !== 'number' || count < 1 || count > 1_000 || count !== Math.ceil(file.size / size)) {
      throw new BadGatewayException('飞书返回的附件分片信息无效');
    }
    for (let index = 0; index < count; index += 1) {
      if (index > 0) await delay(UPLOAD_PART_INTERVAL_MS);
      const start = index * size;
      const length = Math.min(size, file.size - start);
      const form = new FormData();
      form.append('upload_id', uploadId);
      form.append('seq', String(index));
      form.append('size', String(length));
      await this.uploadAttachmentRange('upload_part', form, file, auth, start, length);
    }
    return this.api('完成发布附件分片上传', () =>
      this.http.axiosRef.post(`${url}/upload_finish`, { upload_id: uploadId, block_num: count }, request));
  }

  private async uploadAttachmentRange(
    endpoint: 'upload_all' | 'upload_part', form: FormData,
    file: FilePublicationFile & { path: string }, auth: string, start: number, length: number,
  ) {
    const stream = createReadStream(file.path, { start, end: start + length - 1 });
    try {
      form.append('file', stream, { filename: file.name, contentType: 'application/octet-stream', knownLength: length });
      return await this.api('上传文件发布附件', () => this.http.axiosRef.post(`${FEISHU}/drive/v1/medias/${endpoint}`, form, {
        ...this.request(auth), timeout: 60_000, maxBodyLength: length + 1024 * 1024,
        headers: { ...form.getHeaders(), Authorization: `Bearer ${auth}` },
      }));
    } finally {
      stream.destroy();
    }
  }

  private assertBatchId(id: string): void {
    if (!UUID.test(id)) throw new BadRequestException('文件发布批次编号无效');
  }

  private request(token: string) {
    return { headers: { Authorization: `Bearer ${token}` }, timeout: 20_000, maxRedirects: 0 };
  }

  private async tenantToken(): Promise<string> {
    try {
      return await getTenantAccessToken(this.http);
    } catch {
      throw new ServiceUnavailableException('文件发布飞书应用认证失败');
    }
  }

  private api(label: string, request: () => Promise<{ data: unknown }>, mode?: 'table'): Promise<Record<string, unknown>>;
  private api(label: string, request: () => Promise<{ data: unknown }>, mode: 'table-or-missing'): Promise<Record<string, unknown> | null>;
  private async api(label: string, request: () => Promise<{ data: unknown }>, mode?: 'table' | 'table-or-missing'): Promise<Record<string, unknown> | null> {
    let response: Record<string, unknown>;
    try {
      response = object((await request()).data);
    } catch (error) {
      const rejected = object(object(error).response);
      const code = object(rejected.data).code;
      if (mode === 'table-or-missing' && code === RECORD_MISSING_CODE) return null;
      if (mode) throw recordApiError(label, code);
      throw new BadGatewayException(`${label}失败，请使用原批次重试`);
    }
    if (mode === 'table-or-missing' && response.code === RECORD_MISSING_CODE) return null;
    if (response.code !== 0) {
      if (mode) throw recordApiError(label, response.code);
      const code = typeof response.code === 'number' ? `（飞书 ${response.code}）` : '';
      throw new BadGatewayException(`${label}失败${code}`);
    }
    return object(response.data);
  }
}
