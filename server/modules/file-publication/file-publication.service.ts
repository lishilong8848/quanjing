import {
  BadGatewayException, BadRequestException, ConflictException, ForbiddenException, Injectable, Logger,
  NotFoundException, Optional, ServiceUnavailableException, UnprocessableEntityException, type OnModuleDestroy, type OnModuleInit,
} from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';
import { isUtf8 } from 'node:buffer';
import { createReadStream } from 'node:fs';
import { lstat } from 'node:fs/promises';
import { extname } from 'node:path';
import type { AccessPrincipal } from '../../../shared/access-control.interface';
import { FILE_PUBLICATION_LIMITS } from '../../../shared/file-publication-limits';
import { filePublicationRecordId, filePublicationRecordUrl, parseFilePublicationTableLink } from '../../../shared/file-publication-link';
import { FILE_PUBLICATION_CODE_LIMIT, FILE_PUBLICATION_VERSION_LIMIT, MANUAL_PUBLICATION_MESSAGE_LIMIT,
  type FilePublicationNotice } from '../../../shared/file-publication-notice';
import type { FilePublicationMetadata } from '../../../shared/file-publication-fields';
import { canPerformBusinessAction, isSignedInBusinessPrincipal, type BusinessAction } from '../../../shared/business-permissions';
import { AccessConfigurationService } from '../../common/access/access-configuration.service';
import { cancelHotfixInitialization, currentHotfixActivation, runHotfixInitialization } from '../../common/hotfix-runtime-activation';
import { FilePublicationDeliveryRejected, FilePublicationGateway, publicationMetadataValues,
  type FilePublicationFile, type FilePublicationPreview } from './file-publication.gateway';
import {
  FilePublicationStore, publicationIdPattern, type PublicationArchiveRow, type PublicationBatch, type PublicationStatus, type PublicationUpload,
} from './file-publication.store';

const extensions = new Set([
  '.pdf', '.doc', '.docx', '.xls', '.xlsx', '.csv', '.ppt', '.pptx', '.txt', '.md',
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.tif', '.tiff', '.zip', '.rar', '.7z',
]);
const TABLE_RETRY_WINDOW_MS = 5 * 60_000;
const NOTIFICATION_RETRY_WINDOW_MS = 55 * 60_000;
const HISTORY_STATUSES = new Set<PublicationStatus>(['syncing', 'pending', 'publishing', 'published', 'archived', 'rejected', 'failed']);
export interface PublicationHistoryQuery {
  page?: unknown;
  pageSize?: unknown;
  status?: unknown;
  q?: unknown;
  from?: unknown;
  to?: unknown;
  focus?: unknown;
}

export interface ManualPublicationInput {
  link?: unknown;
  documents?: unknown;
  message?: unknown;
  verification?: unknown;
  requestId?: unknown;
  recipientInputs?: unknown;
}

function historyInteger(value: unknown, fallback: number, max: number): number {
  if (value === undefined) return fallback;
  if (typeof value !== 'string' || !/^\d{1,8}$/u.test(value) || Number(value) < 1 || Number(value) > max) {
    throw new BadRequestException('发布历史分页参数无效');
  }
  return Number(value);
}

function historyDay(value: unknown, end: boolean): number | undefined {
  if (value === undefined || value === '') return undefined;
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/u.test(value)) {
    throw new BadRequestException('发布历史日期无效');
  }
  const raw = new Date(`${value}T00:00:00.000Z`);
  if (!Number.isFinite(raw.getTime()) || raw.toISOString().slice(0, 10) !== value) {
    throw new BadRequestException('发布历史日期无效');
  }
  return Date.parse(`${value}T${end ? '23:59:59.999' : '00:00:00.000'}+08:00`);
}

function manualRecipients(value: unknown): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some(input =>
    typeof input !== 'string' || input.trim().length > 128 || /[\u0000-\u001f\u007f]/u.test(input))) {
    throw new BadRequestException('请核对通知对象格式，每项不超过 128 个字符');
  }
  return [...new Set((value as string[]).map(input => input.trim().normalize('NFC')).filter(Boolean))].sort();
}

function identify(principal: AccessPrincipal): string {
  if (principal.accountId) return principal.accountId;
  if (principal.role === 'admin') return 'legacy-admin';
  throw new ForbiddenException('文件发布需要可识别的平台账号');
}

function allowed(principal: AccessPrincipal | undefined, action: BusinessAction): principal is AccessPrincipal {
  return isSignedInBusinessPrincipal(principal) &&
    canPerformBusinessAction(principal, { module: 'file_publication', action });
}

function canArchive(principal: AccessPrincipal | undefined): boolean {
  return allowed(principal, 'create') &&
    canPerformBusinessAction(principal, { module: 'file_publication_table', action: 'create' });
}

export function canManagePublicationPresets(principal: AccessPrincipal | undefined): principal is AccessPrincipal {
  return principal?.role === 'admin' && !principal.impersonation && !principal.requiresPasswordChange;
}

function requirePermission(principal: AccessPrincipal | undefined, action: BusinessAction): AccessPrincipal {
  if (!allowed(principal, action)) throw new ForbiddenException('当前账号无权办理该文件发布操作');
  return principal;
}

function requireManualPublisher(principal: AccessPrincipal | undefined): AccessPrincipal {
  const publisher = requirePermission(principal, 'create');
  if (!canPerformBusinessAction(publisher, { module: 'file_publication_table', action: 'read' })) {
    throw new ForbiddenException('手动发布需要对应的多维表记录读取权限');
  }
  return publisher;
}

function submitterName(principal: AccessPrincipal): string {
  return principal.displayName?.trim().slice(0, 100) || (principal.role === 'admin' ? '平台管理员' : '发布人');
}

export function publicationFilename(value: unknown, multipart = false): string {
  if (typeof value !== 'string') throw new BadRequestException('附件名称无效');
  let name = value;
  if (multipart && /^[\u0000-\u00ff]*$/u.test(name)) {
    const bytes = Buffer.from(name, 'latin1');
    if (isUtf8(bytes)) name = bytes.toString('utf8');
  }
  name = name.trim().normalize('NFC');
  if (!name || /[\\/\u0000-\u001f\u007f]/u.test(name) || Array.from(name).length > 180 ||
      !extensions.has(extname(name).toLowerCase())) {
    throw new BadRequestException('附件格式或文件名不受支持');
  }
  return name;
}

function validateFileList(value: unknown, required: boolean): FilePublicationFile[] {
  if (!Array.isArray(value) || (required && value.length === 0) || value.length > FILE_PUBLICATION_LIMITS.maxFiles) {
    throw new BadRequestException('每批请上传 1 至 10 个附件');
  }
  const files = value.map(file => {
    const name = publicationFilename(file?.name);
    if (!Number.isSafeInteger(file.size) || file.size < 1 || file.size > FILE_PUBLICATION_LIMITS.maxFileBytes) {
      throw new BadRequestException('附件必须非空，单个文件最多 50 MB');
    }
    return { name, size: file.size as number };
  });
  if (files.reduce((total, file) => total + file.size, 0) > FILE_PUBLICATION_LIMITS.maxTotalBytes) {
    throw new BadRequestException('一批附件总大小最多 100 MB');
  }
  return files;
}

function validateLink(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || value.length > 1_000) {
    throw new BadRequestException('请填写获准使用的飞书多维表链接');
  }
  return value.trim();
}

function parseMetadata(value: unknown): FilePublicationMetadata {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new BadRequestException('发布资料字段无效');
  }
  const entries = Object.entries(value);
  if (entries.some(([key]) => !/^fld[A-Za-z0-9_-]{1,100}$/u.test(key))) {
    throw new BadRequestException('发布资料字段无效');
  }
  // Types and limits are checked against the live schema before admitting the submission.
  return Object.fromEntries(entries.map(([key, raw]) => [key, typeof raw === 'string' ? raw.trim() : raw]));
}

function parseNotice(value: unknown, requireVersion = false): FilePublicationNotice {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new BadRequestException('请选择发布文件性质');
  const { nature, version, code } = value as Partial<FilePublicationNotice>;
  if (nature !== 'new' && nature !== 'update') throw new BadRequestException('请选择发布文件性质');
  const excerpt = (input: unknown, limit: number, name: string) => {
    if (input === undefined) return '';
    if (typeof input !== 'string' || /[\u0000-\u001f\u007f]/u.test(input) || Array.from(input.trim()).length > limit) {
      throw new BadRequestException(`请检查${name}，最多 ${limit} 个字符`);
    }
    return input.trim();
  };
  const fileCode = excerpt(code, FILE_PUBLICATION_CODE_LIMIT, '文件编号');
  const releaseVersion = requireVersion || nature === 'update' ? excerpt(version, FILE_PUBLICATION_VERSION_LIMIT, '发布版本号') : '';
  if (nature === 'update' && !releaseVersion) throw new BadRequestException('更新文件时请填写更新的版本号');
  if (requireVersion && !releaseVersion) throw new BadRequestException('请填写发布版本号');
  return { nature, ...(releaseVersion ? { version: releaseVersion } : {}), ...(fileCode ? { code: fileCode } : {}) };
}

function manualText(value: unknown, maxLength: number, field: string, multiline = false): string {
  const controlCharacters = multiline ? /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u : /[\u0000-\u001f\u007f]/u;
  if (typeof value !== 'string' || Array.from(value).length > maxLength || controlCharacters.test(value)) {
    throw new BadRequestException(`请检查${field}的内容和字数`);
  }
  return value.trim().normalize('NFC');
}

function manualPublication(input: ManualPublicationInput | undefined) {
  const table = parseFilePublicationTableLink(input?.link);
  if (!table) throw new BadRequestException('请选择已配置的飞书发布台账');
  const entries = input?.documents;
  if (!Array.isArray(entries) || !entries.length || entries.length > FILE_PUBLICATION_LIMITS.maxFiles) {
    throw new BadRequestException('每批请选择 1 至 10 个已存档文件');
  }
  const documents = entries.map((entry, index) => {
    try {
      const recordId = filePublicationRecordId(manualText(entry?.record, 1000, '台账记录链接'), table);
      if (!recordId) throw new BadRequestException('请填写所选台账的记录链接或记录 ID');
      const fileName = manualText(entry?.fileName, 180, '附件原名');
      if (!fileName || /[\\/]/u.test(fileName)) throw new BadRequestException('请填写附件原名（含扩展名）');
      const title = manualText(entry?.title, 180, '文件名称');
      if (!title) throw new BadRequestException('请填写文件名称');
      const notice = parseNotice(entry?.notice, true);
      if (!notice.code) throw new BadRequestException('请填写文件编号');
      return { recordId, fileName, title, code: notice.code, notice };
    } catch (error) {
      if (error instanceof BadRequestException) throw new BadRequestException(`第 ${index + 1} 个文件：${error.message}`);
      throw error;
    }
  });
  const references = documents.map(({ recordId, fileName }) => ({ recordId, fileName }));
  if (new Set(references.map(({ recordId, fileName }) => `${recordId}/${fileName}`)).size !== documents.length) {
    throw new BadRequestException('同一台账附件不能在一个批次内重复发布');
  }
  const message = manualText(input?.message ?? '', MANUAL_PUBLICATION_MESSAGE_LIMIT, '通知说明', true);
  return { sourceUrl: table.url, documents, references, message };
}

function publicationFields(
  preview: FilePublicationPreview, metadata: FilePublicationMetadata, notice?: FilePublicationNotice,
  defaults?: NonNullable<FilePublicationPreview['fileDefaults']>[number],
) {
  const values = publicationMetadataValues(preview.fields, metadata);
  const titleField = preview.fields.find(field => field.required);
  const title = String(titleField ? values[titleField.key] ?? defaults?.values[titleField.key] ?? titleField.value : preview.title).trim();
  if (!title) throw new BadRequestException('请填写文件名称');
  const defaultCode = defaults?.recognizedCode === false ? '' : defaults?.code ?? preview.code;
  const code = String(preview.codeFieldKey ? values[preview.codeFieldKey] ?? defaultCode : notice?.code ?? defaultCode).trim();
  if (notice && !code) throw new BadRequestException('请填写文件编号');
  return { title, code, metadata, notice };
}

async function fileHash(file: PublicationUpload): Promise<string> {
  const stat = await lstat(file.path);
  if (!stat.isFile() || stat.size !== file.size) throw new BadRequestException('附件没有完整上传');
  const hash = createHash('sha256');
  for await (const bytes of createReadStream(file.path)) hash.update(bytes);
  return hash.digest('hex');
}

function batchIdFor(publisherId: string, requestId: string): string {
  const bytes = createHash('sha256').update(JSON.stringify(['file-publication', publisherId, requestId])).digest();
  // Feishu requires the same UUIDv4-shaped client token on each retry.
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.subarray(0, 16).toString('hex');
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-');
}

@Injectable()
export class FilePublicationService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(FilePublicationService.name);
  private timer?: NodeJS.Timeout;
  private pending?: Promise<void>;
  private admissions: Promise<unknown> = Promise.resolve();
  private readonly deliveryLanes = new Map<string, Promise<unknown>>();
  private stopped = false;

  constructor(
    private readonly store: FilePublicationStore,
    private readonly gateway: FilePublicationGateway,
    @Optional() private readonly access?: AccessConfigurationService,
  ) {}

  onModuleInit(): Promise<void> {
    return runHotfixInitialization(this, () => {
      try {
        this.gateway.tables();
      } catch {
        this.logger.error('文件发布台账配置不可用，后台同步未启动');
        return;
      }
      this.stopped = false;
      this.timer = setInterval(() => this.wake(), 15_000);
      this.timer.unref();
      this.wake();
    });
  }

  async onModuleDestroy(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    await cancelHotfixInitialization(this);
    await this.pending;
  }

  getOptions(principal: AccessPrincipal | undefined, verifiedPresetAdministrator = false) {
    const canReadPublication = allowed(principal, 'read');
    const canPublish = allowed(principal, 'create');
    const canManageRecords = isSignedInBusinessPrincipal(principal) &&
      canPerformBusinessAction(principal, { module: 'file_publication_table', action: 'read' });
    if (!canReadPublication && !canPublish && !canManageRecords) requirePermission(principal, 'read');
    const canManagePresets = verifiedPresetAdministrator && canManagePublicationPresets(principal);
    return {
      groups: canReadPublication || canPublish ? this.gateway.groups() : [],
      ...(canManagePresets ? this.gateway.presetOptions() : {
        sources: canPublish ? this.gateway.tables().map(table => ({ label: table.label, url: table.link })) : [],
      }),
      recordSources: canManageRecords ? this.gateway.recordSources() : [],
      canReadPublication,
      canPublish,
      canPublishManually: canPublish && canManageRecords,
      canArchive: canArchive(principal),
      canReview: canReadPublication && allowed(principal, 'approve'),
      canManageRecords,
      limits: FILE_PUBLICATION_LIMITS,
    };
  }

  async searchRecipientPeople(principal: AccessPrincipal | undefined, input: unknown) {
    requirePermission(principal, 'create');
    if (input === undefined) return { people: await this.gateway.listRecipientPeople() };
    if (typeof input !== 'string' || input.length > 64 || /[\u0000-\u001f\u007f]/u.test(input)) {
      throw new BadRequestException('通知人员搜索词无效');
    }
    const query = input.trim().normalize('NFC').toLowerCase();
    return { people: query ? await this.gateway.searchRecipientPeople(query) : [] };
  }

  async changePresets(principal: AccessPrincipal | undefined, input: unknown) {
    if (!canManagePublicationPresets(principal)) throw new ForbiddenException('只有平台管理员可以维护共享预存台账');
    const change = await this.gateway.planPresetChange(input);
    return this.serialAdmission(async () => {
      if (change.retiredUrl && (await this.store.list()).some(batch =>
        batch.sourceUrl === change.retiredUrl &&
        (batch.status === 'syncing' || (batch.mode === 'publish' && batch.status === 'publishing')))) {
        throw new ConflictException('该台账有发布或存档任务正在处理，请等任务结束后再更换链接或删除');
      }
      return this.gateway.savePresetChange(change);
    });
  }

  parse(principal: AccessPrincipal | undefined, input: { link?: unknown; files?: unknown }) {
    requirePermission(principal, 'create');
    return this.gateway.parse(validateLink(input?.link), validateFileList(input?.files ?? [], false));
  }

  async verifyManualPublication(principal: AccessPrincipal | undefined, input: ManualPublicationInput) {
    requireManualPublisher(principal);
    const draft = manualPublication(input);
    const { files, revision } = await this.gateway.verifyArchivedFiles(draft.sourceUrl, draft.references);
    return { files, verification: this.manualVerification(draft, revision) };
  }

  async submitManualPublication(principal: AccessPrincipal | undefined, input: ManualPublicationInput) {
    const publisher = requireManualPublisher(principal);
    const publisherId = identify(publisher);
    const { requestId, verification } = input ?? {};
    if (typeof requestId !== 'string' || !publicationIdPattern.test(requestId)) {
      throw new BadRequestException('发布申请标识无效');
    }
    if (typeof verification !== 'string' || !/^[0-9a-f]{64}$/u.test(verification)) {
      throw new BadRequestException('请先校验台账附件');
    }
    const draft = manualPublication(input);
    const recipients = manualRecipients(input.recipientInputs);
    if (!recipients.length) throw new BadRequestException('请选择至少一个通知人员或群');
    const batchId = batchIdFor(publisherId, requestId);
    const fingerprint = createHash('sha256').update(JSON.stringify(['manual', draft, recipients, verification])).digest('hex');
    const existing = await this.findSubmission(batchId, fingerprint);
    if (existing) return this.present(existing, publisher);

    const groups = await this.resolveRecipients(recipients);
    const { files, revision } = await this.gateway.verifyArchivedFiles(draft.sourceUrl, draft.references);
    if (this.manualVerification(draft, revision) !== verification) {
      throw new ConflictException('台账附件或通知内容已变化，请重新校验后发送');
    }
    return this.serialAdmission(async () => {
      const duplicate = await this.findSubmission(batchId, fingerprint);
      if (duplicate) return this.present(duplicate, publisher);
      if (!this.gateway.tables().some(table => table.link === draft.sourceUrl)) {
        throw new BadRequestException('该台账已不再可选，请重新选择台账');
      }
      const documents = draft.documents.map(({ recordId, title, code, notice }) => ({
        id: randomUUID(), recordId, title, code, notice, metadata: {},
      }));
      const { title, code } = documents[0];
      const batch: PublicationBatch = {
        id: batchId, requestId, publisherId, fingerprint, publisher: submitterName(publisher),
        sourceUrl: draft.sourceUrl, title, code, metadata: {}, groups, documents,
        manualMessage: draft.message, mode: 'manual', status: 'publishing', submittedAt: new Date().toISOString(),
        supervisorRegistration: { failures: 0, nextAttemptAt: 0 },
        files: files.map((file, index) => ({ ...file, id: documents[index].id })),
        deliveries: [], failures: 0, nextAttemptAt: 0,
      };
      await this.store.create(batch, []);
      this.wake();
      return this.present(batch, publisher);
    });
  }

  private manualVerification(draft: ReturnType<typeof manualPublication>, revision: string): string {
    return createHash('sha256').update(JSON.stringify([draft, revision])).digest('hex');
  }

  async list(principal: AccessPrincipal | undefined, query?: PublicationHistoryQuery) {
    const viewer = requirePermission(principal, 'read');
    if (!query || Object.keys(query).length === 0) {
      const batches = (await this.store.list()).filter(batch => this.visible(batch, viewer));
      return { batches: batches.flatMap(batch => this.historyEntries(batch, viewer)) };
    }
    const requestedPage = historyInteger(query.page, 1, 1_000_000);
    const pageSize = historyInteger(query.pageSize, 20, 100);
    const { q, status, focus } = query;
    if ((q !== undefined && (typeof q !== 'string' || q.length > 150)) ||
        (status !== undefined && status !== '' && !HISTORY_STATUSES.has(status as PublicationStatus)) ||
        (focus !== undefined && (typeof focus !== 'string' || !publicationIdPattern.test(focus)))) {
      throw new BadRequestException('发布历史筛选参数无效');
    }
    const needle = typeof q === 'string' ? q.trim().toLocaleLowerCase() : '';
    const from = historyDay(query.from, false);
    const to = historyDay(query.to, true);
    if (from !== undefined && to !== undefined && from > to) throw new BadRequestException('开始日期不能晚于结束日期');
    const batches = (await this.store.list()).filter(batch => {
      if (!this.visible(batch, viewer) || (status && batch.status !== status)) return false;
      const time = Date.parse(batch.submittedAt);
      if ((from !== undefined && !(time >= from)) || (to !== undefined && !(time <= to))) return false;
      return true;
    }).flatMap(batch => this.historyEntries(batch, viewer)).filter(entry =>
      !needle || [entry.id, entry.title, entry.code, entry.publisher, ...entry.files.map(file => file.name)]
        .some(value => value?.toLocaleLowerCase().includes(needle)),
    );
    const focused = focus ? batches.findIndex(batch => batch.id === focus) : -1;
    const page = focused >= 0 ? Math.floor(focused / pageSize) + 1 :
      Math.min(requestedPage, Math.max(1, Math.ceil(batches.length / pageSize)));
    return { batches: batches.slice((page - 1) * pageSize, page * pageSize), total: batches.length, page, pageSize };
  }

  private historyEntries(batch: PublicationBatch, viewer: AccessPrincipal) {
    return batch.documents?.filter(document => !document.deletedAt)
      .map(document => this.present(batch, viewer, document)) ?? [this.present(batch, viewer)];
  }

  async detail(principal: AccessPrincipal | undefined, batchId: string) {
    const viewer = requirePermission(principal, 'read');
    const batch = await this.getBatch(batchId);
    if (!this.visible(batch, viewer)) throw new NotFoundException('文件发布记录不存在');
    return { batch: this.present(batch, viewer) };
  }

  async deleteHistoryEntry(principal: AccessPrincipal | undefined, batchId: string, documentId?: unknown) {
    const actor = requirePermission(principal, 'read');
    if (!canPerformBusinessAction(actor, { module: 'file_publication_table', action: 'delete' })) {
      throw new ForbiddenException('当前账号无权删除文件发布存档');
    }
    if (!publicationIdPattern.test(batchId) || (documentId !== undefined &&
      (typeof documentId !== 'string' || !publicationIdPattern.test(documentId)))) {
      throw new BadRequestException('发布记录编号无效');
    }

    return this.serialDelivery(batchId, async () => {
      const batch = await this.store.read(batchId);
      const row = batch?.documents
        ? batch.documents.find(document => document.id === documentId)
        : documentId === undefined ? batch : undefined;
      if (!batch || !row) throw new NotFoundException('文件发布记录不存在');
      if (row.deletedAt) return { deleted: true };
      if (!this.visible(batch, actor)) throw new NotFoundException('文件发布记录不存在');
      if (!this.isDeletable(batch, row)) {
        throw new ConflictException('当前记录未完成存档或通知，请刷新后重试');
      }

      await this.gateway.deleteArchivedRecord(row.prepared!, row.recordId!);
      row.deletedAt = new Date().toISOString();
      await this.store.save(batch);
      return { deleted: true };
    });
  }

  async submission(principal: AccessPrincipal | undefined, requestId: string) {
    const publisher = requirePermission(principal, 'create');
    if (!publicationIdPattern.test(requestId)) throw new BadRequestException('发布申请标识无效');
    const publisherId = identify(publisher);
    const batch = await this.store.read(batchIdFor(publisherId, requestId));
    return { batch: batch?.publisherId === publisherId && batch.requestId === requestId && !this.isDeleted(batch)
      ? this.present(batch, publisher) : null };
  }

  async retryDeliveries(principal: AccessPrincipal | undefined, batchId: string, input: {
    requestId?: unknown;
    recipientIds?: unknown;
  }) {
    if (!allowed(principal, 'approve') && !allowed(principal, 'create')) {
      throw new ForbiddenException('当前账号无权办理该文件发布操作');
    }
    const actor = principal!;
    const requestId = input?.requestId;
    const recipientIds = input?.recipientIds;
    if (typeof requestId !== 'string' || !publicationIdPattern.test(requestId) ||
        !Array.isArray(recipientIds) || !recipientIds.length ||
        recipientIds.some(id => typeof id !== 'string' || !/^o[uc]_[A-Za-z0-9_-]{1,125}$/u.test(id))) {
      throw new BadRequestException('请选择发送失败的通知对象');
    }
    const ids: string[] = [...new Set(recipientIds as string[])].sort();
    const saved = await this.serialDelivery(batchId, async () => {
      const batch = await this.getBatch(batchId);
      if (!this.canRetry(batch, actor)) throw new ForbiddenException('当前账号无权补发该文件');
      const previous = batch.retryReceipts?.[requestId];
      if (previous) {
        if (ids.join(',') !== previous.join(',')) throw new ConflictException('该补发请求已用于其他通知对象');
        return batch;
      }
      if (!this.isDeliverable(batch)) throw new ConflictException('当前发布批次不能补发');
      const byRecipient = new Map(batch.deliveries.map(item => [item.groupId, item]));
      const deliveries = ids.map(id => byRecipient.get(id));
      if (deliveries.some(item => item?.phase !== 'failed' || item.messageId || item.needsCheck)) {
        throw new ConflictException('只有已确认发送失败的通知可以补发，请刷新批次状态');
      }
      for (const item of deliveries) {
        item!.phase = 'queued';
        item!.firstAttemptAt = 0;
        delete item!.message;
      }
      (batch.retryReceipts ??= {})[requestId] = ids;
      batch.status = 'publishing';
      batch.nextAttemptAt = 0;
      await this.store.save(batch);
      return batch;
    });
    this.wake();
    return { batch: this.present(saved, actor) };
  }

  async submit(
    principal: AccessPrincipal | undefined,
    input: {
      requestId?: unknown; link?: unknown; metadata?: unknown; groupIds?: unknown;
      recipientInputs?: unknown; schemaVersion?: unknown; mode?: unknown; notice?: unknown; documents?: unknown;
    },
    uploads: PublicationUpload[],
  ) {
    const publisher = requirePermission(principal, 'create');
    const publisherId = identify(publisher);
    if (input.mode !== undefined && input.mode !== 'archive' && input.mode !== 'publish') {
      throw new BadRequestException('文件保存方式无效');
    }
    const archive = input.mode === 'archive';
    if (archive && !canArchive(publisher)) throw new ForbiddenException('当前账号没有直接新增多维表记录的权限');
    const { requestId } = input;
    if (typeof requestId !== 'string' || !publicationIdPattern.test(requestId)) {
      throw new BadRequestException('发布申请标识无效，请重新选择文件');
    }
    const batchId = batchIdFor(publisherId, requestId);
    const link = validateLink(input.link);
    const metadata = input.documents === undefined ? parseMetadata(input.metadata) : {};
    const notice = !archive && input.notice !== undefined ? parseNotice(input.notice) : undefined;
    const files = validateFileList(uploads, true);
    let details: Array<{ metadata: FilePublicationMetadata; notice: FilePublicationNotice }> | undefined;
    if (input.documents !== undefined) {
      const values = input.documents;
      if (archive || !Array.isArray(values) || values.length !== files.length) {
        throw new BadRequestException('请为每个发布文件填写独立的发布信息');
      }
      details = values.map((value, index) => {
        try {
          return { metadata: parseMetadata(value?.metadata), notice: parseNotice(value?.notice, true) };
        } catch (error) {
          if (error instanceof BadRequestException) throw new BadRequestException(`第 ${index + 1} 个文件：${error.message}`);
          throw error;
        }
      });
    }
    const manual = manualRecipients(input.recipientInputs);
    const schemaVersion = input.schemaVersion;
    if (schemaVersion !== undefined && (typeof schemaVersion !== 'string' || !/^[0-9a-f]{64}$/u.test(schemaVersion))) {
      throw new BadRequestException('台账字段核对信息无效，请重新解析后提交');
    }
    const groups = this.gateway.groups();
    if (!Array.isArray(input.groupIds) || input.groupIds.length > groups.length ||
        input.groupIds.some(id => !groups.some(group => group.id === id))) {
      throw new BadRequestException('请选择已配置的通知群组');
    }
    const selected = new Set(input.groupIds);
    if (selected.size !== input.groupIds.length) throw new BadRequestException('通知群组不能重复');
    if (archive && (selected.size || manual.length)) throw new BadRequestException('直接保存台账时不能指定通知对象');
    const assignedGroups = groups.filter(group => selected.has(group.id));
    const hashes = await Promise.all(uploads.map(fileHash));
    const fingerprint = createHash('sha256').update(JSON.stringify([
      link, Object.entries(metadata).sort(), assignedGroups.map(group => group.id).sort(),
      files.map((file, i) => [file.name, file.size, hashes[i]]),
      ...(manual.length || schemaVersion ? [manual, schemaVersion ?? null] : []),
      ...(archive ? ['archive'] : []),
      ...(notice ? [notice] : []),
      ...(details ? [details.map(item => [Object.entries(item.metadata).sort(), item.notice])] : []),
    ])).digest('hex');
    const existing = await this.findSubmission(batchId, fingerprint);
    if (existing) return this.present(existing, publisher);

    // Already admitted multi-file records can still be recovered by their original request ID.
    if (!details && files.length !== 1) {
      throw new BadRequestException({
        code: 'PUBLICATION_FILE_DETAILS_REQUIRED', message: '每个文件需要独立发布或存入台账，请刷新页面后逐文件填写。',
      });
    }

    if (!archive && !notice && !details) throw new BadRequestException('请选择发布文件性质');
    const preview = await this.gateway.parse(link, files);
    if (schemaVersion && schemaVersion !== preview.schemaVersion) {
      throw new BadRequestException({
        code: 'PUBLICATION_SCHEMA_CHANGED', message: '多维表写入字段已变化，请重新解析后提交',
      });
    }
    const documents = details?.map((item, index) => {
      try {
        return { id: uploads[index].id, ...publicationFields(preview, item.metadata, item.notice, preview.fileDefaults?.[index]) };
      } catch (error) {
        if (error instanceof BadRequestException) throw new BadRequestException(`第 ${index + 1} 个文件：${error.message}`);
        throw error;
      }
    });
    const { title, code } = documents?.[0] ?? publicationFields(preview, metadata, notice);
    const added = await this.resolveRecipients(manual);
    const recipientsById = new Map(added.map(recipient => [recipient.id, recipient]));
    for (const group of assignedGroups) recipientsById.set(group.id, group);
    if (!archive && !recipientsById.size) throw new BadRequestException('请选择至少一个通知人员或群');
    const publisherFeishuAccountId = archive || publisher.impersonation ? undefined :
      /^feishu-[a-f0-9]{64}$/u.test(publisherId) ? publisherId : this.access?.verifiedPersonnelFeishuAccountId(publisher);
    return this.serialAdmission(async () => {
      const duplicate = await this.findSubmission(batchId, fingerprint);
      if (duplicate) return this.present(duplicate, publisher);
      if (!this.gateway.tables().some(table => table.link === preview.sourceUrl)) {
        throw new BadRequestException({ code: 'PUBLICATION_SCHEMA_CHANGED', message: '该台账已不再可选，请重新选择台账' });
      }
      const batch: PublicationBatch = {
        id: batchId, requestId, publisherId, fingerprint, publisher: submitterName(publisher),
        sourceUrl: preview.sourceUrl, title, code,
        status: archive ? 'syncing' : 'publishing',
        submittedAt: new Date().toISOString(), metadata, groups: [...recipientsById.values()],
        mode: archive ? 'archive' : 'publish',
        ...(!archive ? { supervisorRegistration: { failures: 0, nextAttemptAt: 0 } } : {}),
        ...(notice ? { notice } : {}),
        ...(documents ? { documents } : {}),
        ...(publisherFeishuAccountId ? { publisherFeishuAccountId } : {}),
        ...(preview.schemaVersion ? { schemaVersion: preview.schemaVersion } : {}),
        files: files.map((file, i) => ({ ...file, id: uploads[i].id })),
        deliveries: [], failures: 0, nextAttemptAt: 0,
      };
      await this.store.create(batch, uploads);
      this.wake();
      return this.present(batch, publisher);
    });
  }

  private async resolveRecipients(inputs: string[]) {
    if (!inputs.length) return [];
    try {
      const recipients = await this.gateway.resolveManualRecipients(inputs);
      return [...new Map(recipients.map(recipient => [recipient.id, recipient])).values()];
    } catch (error) {
      if (error instanceof BadGatewayException || error instanceof ServiceUnavailableException) {
        throw new UnprocessableEntityException(error.message);
      }
      throw error;
    }
  }

  async review(principal: AccessPrincipal | undefined, batchId: string, input: { decision?: unknown; reason?: unknown }) {
    const reviewer = requirePermission(principal, 'approve');
    const actorId = identify(reviewer);
    const decision = input?.decision;
    if (decision !== 'approve' && decision !== 'reject') throw new BadRequestException('请选择审核结果');
    if (input.reason !== undefined && (typeof input.reason !== 'string' || input.reason.length > 500)) {
      throw new BadRequestException('驳回原因最多 500 字');
    }
    const reason = decision === 'reject' ? (input.reason as string | undefined)?.trim() : undefined;
    return this.serialAdmission(async () => {
      const batch = await this.getBatch(batchId);
      if (batch.mode) throw new ConflictException('该文件发布批次无需审核');
      if (batch.reviewed?.decision === decision) return this.present(batch, reviewer);
      if (batch.status !== 'pending' || !batch.recordId || batch.reviewed) {
        throw new ConflictException('该批次当前不可审核，请刷新状态');
      }
      const at = new Date().toISOString();
      batch.reviewed = { decision, actorId, actor: submitterName(reviewer), at, reason };
      if (decision === 'reject') batch.status = 'rejected';
      else if (batch.groups.length) batch.status = 'publishing';
      else {
        batch.status = 'published';
        batch.publishedAt = at;
      }
      batch.nextAttemptAt = 0;
      delete batch.error;
      await this.store.save(batch);
      this.wake();
      return this.present(batch, reviewer);
    });
  }

  async download(principal: AccessPrincipal | undefined, batchId: string, fileId: string) {
    const viewer = requirePermission(principal, 'export');
    const batch = await this.getBatch(batchId);
    const file = batch.files.find(item => item.id === fileId);
    if (batch.mode === 'manual' || !file || batch.documents?.some(document => document.id === fileId && document.deletedAt) ||
      !this.visible(batch, viewer)) throw new NotFoundException('附件不存在或无权下载');
    const path = this.store.filePath(batch.id, file.id);
    const stat = await lstat(path).catch(() => null);
    if (!stat?.isFile() || stat.size !== file.size) throw new ServiceUnavailableException('附件暂不可读取');
    return { ...file, stream: createReadStream(path) };
  }

  async processPending(now = Date.now()): Promise<void> {
    const started = Date.now();
    const batches = await this.store.list();
    const ready = batches.filter(batch => this.publicationWorkReady(batch, now) || this.supervisorRegistrationReady(batch, now)).reverse();
    for (const batch of ready.slice(0, 10)) {
      if (!this.mayProcess()) return;
      const batchTime = now + Math.max(0, Date.now() - started);
      await this.serialDelivery(batch.id, async () => {
        const current = await this.store.read(batch.id);
        if (!current) return;
        if (this.publicationWorkReady(current, batchTime)) {
          if (current.status === 'publishing') await this.publish(current, batchTime);
          else if (current.status === 'syncing') await this.register(current, batchTime);
          if (this.receiptPending(current) && current.nextAttemptAt <= batchTime) await this.sendPublisherReceipt(current, batchTime);
        }
        if (this.supervisorRegistrationReady(current, batchTime)) await this.registerWithSupervisor(current);
      });
    }
  }

  private publicationWorkReady(batch: PublicationBatch, now: number): boolean {
    return !this.isDeleted(batch) && batch.nextAttemptAt <= now &&
      (batch.status === 'syncing' || batch.status === 'publishing' || this.receiptPending(batch));
  }

  private supervisorRegistrationReady(batch: PublicationBatch, now: number): boolean {
    return batch.status === 'published' && !!batch.supervisorRegistration && batch.supervisorRegistration.nextAttemptAt <= now &&
      (batch.documents ?? [batch]).some(row => !row.supervisorRecordId);
  }

  private async registerWithSupervisor(batch: PublicationBatch) {
    const registration = batch.supervisorRegistration!;
    for (const row of batch.documents ?? [batch]) {
      if (row.supervisorRecordId) continue;
      if (!this.mayProcess()) return;
      // Reuse the same registration token even if the process restarts after Feishu received the write.
      const registrationId = batchIdFor('supervisor-registration', row.id);
      try {
        row.supervisorRecordId = await this.gateway.registerSupervisorPublication(batch, row, registrationId);
      } catch {
        if (!registration.failures) this.logger.warn('主管多维文件发布登记暂未确认，将自动重试');
        registration.nextAttemptAt = Date.now() + this.backoff(++registration.failures);
        await this.store.save(batch);
        return;
      }
      await this.store.save(batch);
    }
  }

  private async register(batch: PublicationBatch, now: number): Promise<void> {
    const started = Date.now();
    let row: PublicationArchiveRow | undefined;
    try {
      for (row of batch.documents ?? [batch]) {
        if (row.recordId) continue;
        if (!this.mayProcess()) return;
        const prepared = await this.prepare(batch, row);
        const previousAttempt = row.commitStartedAt;
        if (previousAttempt === undefined) {
          if (!this.mayProcess()) return;
          row.commitStartedAt = now + Math.max(0, Date.now() - started);
          await this.store.save(batch);
        }
        if (!this.mayProcess()) return;
        const recovered = previousAttempt !== undefined && prepared.batchField
          ? await this.gateway.findCommittedBatch(prepared, row.id)
          : null;
        if (recovered) {
          row.recordId = recovered;
        } else if (previousAttempt !== undefined &&
          now + Math.max(0, Date.now() - started) - previousAttempt >= TABLE_RETRY_WINDOW_MS) {
          batch.status = 'failed';
          batch.error = '多维表写入结果待核对，请联系管理员检查原批次';
          await this.store.save(batch);
          return;
        } else if (this.mayProcess()) {
          row.recordId = await this.gateway.commitBatch(prepared, row.id);
        } else return;
        if (batch.documents) await this.store.save(batch);
      }
      batch.recordId ??= batch.documents?.[0]?.recordId;
      batch.status = batch.mode === 'publish' ? 'published' : batch.mode === 'archive' ? 'archived' : 'pending';
      batch.failures = 0;
      batch.nextAttemptAt = 0;
      delete batch.error;
    } catch (error) {
      batch.failures += 1;
      if (row?.commitStartedAt === undefined && (error instanceof BadRequestException || batch.failures >= 5)) {
        batch.status = 'failed';
        batch.error = error instanceof BadRequestException ? error.message : '多维表资料或附件同步失败，请核对本批次';
      } else {
        batch.nextAttemptAt = now + this.backoff(batch.failures);
        batch.error = '多维表同步待确认，系统将按原批次重试';
      }
    }
    await this.store.save(batch);
  }

  private async prepare(batch: PublicationBatch, row: PublicationArchiveRow) {
    if (row.prepared) return row.prepared;
    const files = row === batch ? batch.files : batch.files.filter(file => file.id === row.id);
    const prepared = await this.gateway.prepareBatch({
      batchId: row.id, link: batch.sourceUrl, metadata: row.metadata, schemaVersion: batch.schemaVersion,
      notice: row.notice,
      files: files.map(file => ({ ...file, path: this.store.filePath(batch.id, file.id) })),
    });
    row.prepared = prepared;
    row.title = prepared.title;
    row.code = prepared.code;
    await this.store.save(batch);
    return prepared;
  }

  private async publish(batch: PublicationBatch, now: number): Promise<void> {
    if (batch.mode === 'publish') {
      try {
        for (const row of batch.documents ?? [batch]) {
          if (!this.mayProcess()) return;
          await this.prepare(batch, row);
        }
      } catch (error) {
        batch.failures += 1;
        if (error instanceof BadRequestException || batch.failures >= 5) {
          batch.status = 'failed';
          batch.error = error instanceof BadRequestException ? error.message : '发布资料或附件准备失败，请核对本批次';
        } else {
          batch.nextAttemptAt = now + this.backoff(batch.failures);
          batch.error = '正在准备发布资料和附件，系统将按原批次重试';
        }
        await this.store.save(batch);
        return;
      }
    }
    let retry = false;
    const started = Date.now();
    const byRecipient = new Map(batch.deliveries.map(entry => [entry.groupId, entry]));
    for (const group of batch.groups) {
      if (!this.mayProcess()) return;
      let delivery = byRecipient.get(group.id);
      if (delivery?.messageId || delivery?.needsCheck || delivery?.phase === 'failed') continue;
      if (!delivery) {
        delivery = { groupId: group.id, firstAttemptAt: 0 };
        batch.deliveries.push(delivery);
        byRecipient.set(group.id, delivery);
      }
      retry = (await this.deliver(batch, group, delivery, now + Math.max(0, Date.now() - started))) || retry;
      if (!this.mayProcess()) return;
    }
    if (retry) {
      batch.nextAttemptAt = now + this.backoff(++batch.failures);
      batch.error = '部分通知待确认，系统将按原通知重试';
    } else if (batch.mode === 'publish' || batch.mode === 'manual') {
      const allDelivered = batch.groups.every(group => !!byRecipient.get(group.id)?.messageId);
      batch.status = allDelivered ? (batch.mode === 'manual' ? 'published' : 'syncing') : 'failed';
      if (allDelivered) {
        batch.publishedAt = new Date(now).toISOString();
        batch.failures = 0;
        batch.nextAttemptAt = 0;
        delete batch.error;
      } else {
        batch.error = batch.mode === 'manual' ? '有通知未送达或结果待核对，请在发布详情查看' :
          '有通知未送达或结果待核对，存档将在送达后继续';
      }
    } else {
      batch.status = 'published';
      batch.publishedAt = new Date(now).toISOString();
      if (batch.deliveries.some(delivery => delivery.needsCheck)) {
        batch.error = '有通知投递结果待核对，请联系管理员';
      } else if (batch.deliveries.some(delivery => delivery.phase === 'failed')) {
        batch.error = '部分通知发送失败，可在批次详情按对象补发';
      } else {
        delete batch.error;
      }
    }
    await this.store.save(batch);
    if (batch.mode === 'publish' && batch.status === 'syncing' && this.mayProcess()) {
      await this.register(batch, now + Math.max(0, Date.now() - started));
    }
  }

  private async deliver(
    batch: PublicationBatch, recipient: PublicationBatch['groups'][number],
    delivery: PublicationBatch['deliveries'][number], now: number, receipt = false,
  ): Promise<boolean> {
    const previouslyAttempted = !!delivery.firstAttemptAt;
    if (previouslyAttempted && now - delivery.firstAttemptAt >= NOTIFICATION_RETRY_WINDOW_MS) {
      delivery.needsCheck = true;
      await this.store.save(batch);
      return false;
    }
    delivery.firstAttemptAt ||= now;
    delivery.phase = 'sending';
    await this.store.save(batch);
    if (!this.mayProcess()) return true;
    try {
      delivery.messageId = receipt
        ? await this.gateway.notifyRecipient(batch, recipient, true)
        : await this.gateway.notifyRecipient(batch, recipient);
      delete delivery.message;
    } catch (error) {
      if (previouslyAttempted || !(error instanceof FilePublicationDeliveryRejected)) return true;
      delivery.phase = 'failed';
      delivery.message = error.message;
    }
    await this.store.save(batch);
    return false;
  }

  private receiptPending(batch: PublicationBatch): boolean {
    const receipt = batch.publisherReceipt;
    return batch.mode === 'publish' && batch.status === 'published' && !!batch.recordId &&
      !!batch.publisherFeishuAccountId && !receipt?.messageId && !receipt?.needsCheck && receipt?.phase !== 'failed';
  }

  private async sendPublisherReceipt(batch: PublicationBatch, now: number) {
    if (!this.mayProcess()) return;
    let retry = false;
    try {
      if (!batch.publisherReceipt) {
        const accountId = batch.publisherFeishuAccountId!;
        const directory = this.access?.snapshot();
        const account = directory?.accounts.find(entry => entry.id === accountId && entry.kind === 'feishu' &&
          entry.appId === directory.appId && entry.enabled && !entry.deleted && !entry.permissionsRevoked);
        const openId = account?.openId || await this.gateway.resolvePublisherOpenId(accountId);
        if (!openId) {
          batch.publisherReceipt = { groupId: '', firstAttemptAt: 0, phase: 'failed', message: '未找到发布人的飞书绑定，可在发布历史查看存档结果' };
        } else batch.publisherReceipt = { groupId: openId, firstAttemptAt: 0 };
      }
    } catch {
      if (batch.failures >= 4) {
        batch.publisherReceipt = { groupId: '', firstAttemptAt: 0, phase: 'failed', message: '暂时无法核对发布人的飞书绑定，可在发布历史查看存档结果' };
      } else retry = true;
    }
    const receipt = batch.publisherReceipt;
    if (receipt?.groupId) {
      retry = await this.deliver(batch, { id: receipt.groupId, name: batch.publisher, kind: 'person' }, receipt, now, true);
    }
    batch.nextAttemptAt = retry ? now + this.backoff(++batch.failures) : 0;
    if (!retry) batch.failures = 0;
    await this.store.save(batch);
  }

  private wake(): void {
    if (!this.timer || this.pending || !this.mayProcess()) return;
    this.pending = this.processPending().catch(() => {
      this.logger.error('文件发布后台任务未完成，将继续核对原批次');
    }).finally(() => { this.pending = undefined; });
  }

  private mayProcess(): boolean {
    return !this.stopped && (this.timer === undefined || currentHotfixActivation().isAcceptingNewWork());
  }

  private backoff(attempts: number): number {
    return Math.min(5 * 60_000, 15_000 * (2 ** Math.min(5, attempts - 1)));
  }

  private async getBatch(id: string): Promise<PublicationBatch> {
    const batch = publicationIdPattern.test(id) ? await this.store.read(id) : null;
    if (!batch || this.isDeleted(batch)) throw new NotFoundException('文件发布记录不存在');
    return batch;
  }

  private isDeleted(batch: PublicationBatch): boolean {
    return !!batch.deletedAt || !!batch.documents?.every(document => !!document.deletedAt);
  }

  private isDeletable(batch: PublicationBatch, row: PublicationArchiveRow): boolean {
    return batch.mode !== 'manual' && !!row.recordId && !!row.prepared && !row.deletedAt && !this.receiptPending(batch) &&
      (batch.status === 'published' || batch.status === 'archived' || batch.status === 'rejected');
  }

  private visible(batch: PublicationBatch, principal: AccessPrincipal): boolean {
    return !this.isDeleted(batch) && (batch.status === 'published' || (batch.mode === 'publish' || batch.mode === 'manual'
      ? batch.deliveries.some(delivery => !!delivery.firstAttemptAt)
      : batch.status === 'publishing') ||
      this.isPublisher(batch, principal) ||
      allowed(principal, 'approve'));
  }

  private present(batch: PublicationBatch, principal: AccessPrincipal, document?: PublicationArchiveRow) {
    const { id, groups, publisher, submittedAt, status, mode, publishedAt, error, reviewed } = batch;
    const documents = batch.documents?.filter(item => !item.deletedAt);
    const { title, code, notice } = document ?? documents?.[0] ?? batch;
    const files = batch.files.filter(file => document ? file.id === document.id :
      !documents || documents.some(item => item.id === file.id));
    const canApprove = allowed(principal, 'approve');
    const canRetry = this.canRetry(batch, principal);
    const receipt = batch.publisherReceipt;
    const byRecipient = new Map(batch.deliveries.map(entry => [entry.groupId, entry]));
    const supervisorRegistered = (document ? [document] : documents ?? [batch]).every(row => !!row.supervisorRecordId);
    const manualTable = mode === 'manual' && canPerformBusinessAction(principal, { module: 'file_publication_table', action: 'read' })
      ? parseFilePublicationTableLink(batch.sourceUrl) : null;
    return {
      id, title, code, groups, publisher, submittedAt, status, mode, notice, files, publishedAt, error,
      ...(mode === 'manual' ? { manualMessage: batch.manualMessage } : {}),
      ...(batch.supervisorRegistration && status === 'published' ? {
        supervisorRegistrationStatus: supervisorRegistered ? 'registered' :
          batch.supervisorRegistration.failures ? 'retrying' : 'pending',
      } : {}),
      ...(document ? { documentId: document.id } : {}),
      ...(documents && !document ? { documents: documents.map(({ id: fileId, title, code, notice, recordId }) =>
        ({ fileId, title, code, notice, archived: !!recordId,
          ...(manualTable && recordId ? { archiveUrl: filePublicationRecordUrl(manualTable, recordId) } : {}) })) } : {}),
      ...(mode === 'publish' && status === 'published' && this.isPublisher(batch, principal) ? {
        receiptStatus: receipt?.messageId ? 'sent' : receipt?.needsCheck ? 'uncertain' :
          receipt?.phase === 'failed' || !batch.publisherFeishuAccountId ? 'unavailable' : 'pending',
        receiptMessage: receipt?.message,
      } : {}),
      deliveries: groups.map(group => {
        const entry = byRecipient.get(group.id);
        const status = entry?.messageId ? 'sent' : entry?.needsCheck ? 'uncertain' :
          entry?.phase === 'failed' ? 'failed' : entry?.phase === 'sending' || entry?.firstAttemptAt ? 'sending' :
          reviewed?.decision === 'reject' ? 'not_applicable' : 'pending';
        return { recipientId: group.id, status, ...(entry?.message ? { message: entry.message } : {}),
          canRetry: status === 'failed' && this.isDeliverable(batch) && canRetry };
      }),
      reason: reviewed?.reason,
      canReview: !mode && status === 'pending' && canApprove,
      canDownload: mode !== 'manual' && allowed(principal, 'export') && this.visible(batch, principal),
      canDelete: canPerformBusinessAction(principal, { module: 'file_publication_table', action: 'delete' }) &&
        (document ? this.isDeletable(batch, document) : !documents && this.isDeletable(batch, batch)),
    };
  }

  private isDeliverable(batch: PublicationBatch) {
    return batch.mode === 'publish' || batch.mode === 'manual' || batch.reviewed?.decision === 'approve';
  }

  private canRetry(batch: PublicationBatch, principal: AccessPrincipal) {
    const ownsBatch = this.isPublisher(batch, principal);
    return allowed(principal, 'approve') || ((batch.mode === 'publish' || batch.mode === 'manual') &&
      ownsBatch && allowed(principal, 'create'));
  }

  private isPublisher(batch: PublicationBatch, principal: AccessPrincipal) {
    return batch.publisherId === (principal.accountId || (principal.role === 'admin' ? 'legacy-admin' : undefined));
  }

  private async findSubmission(batchId: string, fingerprint: string) {
    const batch = await this.store.read(batchId);
    if (batch && batch.fingerprint !== fingerprint) {
      throw new ConflictException('该申请已受理，变更文件或资料时请使用新申请标识');
    }
    if (batch && this.isDeleted(batch)) throw new ConflictException('该发布记录已删除，请使用新申请标识');
    return batch;
  }

  private serialAdmission<T>(operation: () => Promise<T>): Promise<T> {
    const next = this.admissions.then(operation);
    this.admissions = next.catch(() => undefined);
    return next;
  }

  private serialDelivery<T>(batchId: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.deliveryLanes.get(batchId) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(operation);
    this.deliveryLanes.set(batchId, next);
    return next.finally(() => { if (this.deliveryLanes.get(batchId) === next) this.deliveryLanes.delete(batchId); });
  }
}
