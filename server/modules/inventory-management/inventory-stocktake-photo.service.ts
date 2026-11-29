import { BadRequestException, ConflictException, ForbiddenException, HttpException, Injectable, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, fsyncSync, mkdirSync, openSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { AccessPrincipal } from '../../../shared/access-control.interface';
import { isProfessionalBusinessPrincipal } from '../../../shared/business-permissions';
import { canManageProfessionalRecord } from '../../../shared/professional-access';
import type { InventoryManagementItem, WarehouseBuilding } from '../../../shared/inventory-management.interface';
import {
  STOCKTAKE_PHOTO_LIMIT, STOCKTAKE_PHOTO_MAX_BYTES,
  type StocktakePhoto, type StocktakePhotoSource, type StocktakeLine, type StocktakeSheet,
} from '../../../shared/inventory-stocktake.interface';
import { InventoryInboundPhotoService } from './inventory-inbound-photo.service';
import { assertStocktakeScope, stocktakeMonth, validateStocktakeMonth } from './inventory-stocktake.rules';
import { InventoryStocktakeSource } from './inventory-stocktake.source';
import { InventoryStocktakeStore, type StocktakeLedger } from './inventory-stocktake.store';

export interface StocktakePhotoTarget {
  month: string;
  building: WarehouseBuilding;
  recordId: string;
  scope?: string;
}
export interface StocktakePhotoUpload extends StocktakePhotoTarget {
  source: StocktakePhotoSource;
  clientMutationId: string;
}
type UploadFile = { mimetype: string; buffer: Buffer };
type PhotoOwner = { month: string; inventory: InventoryManagementItem };
const sources: StocktakePhotoSource[] = ['camera', 'album', 'paste', 'drop'];
const safeMutationId = /^[a-zA-Z0-9_-]{8,128}$/;
const safePhotoId = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const hash = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');

@Injectable()
export class InventoryStocktakePhotoService {
  private readonly photoDir: string;
  private readonly inFlight = new Map<string, { fingerprint: string; task: Promise<StocktakePhoto> }>();
  private photoIndex?: { revision: string; owners: Map<string, PhotoOwner> };

  constructor(
    private readonly store: InventoryStocktakeStore,
    private readonly source: InventoryStocktakeSource,
    private readonly renderer: InventoryInboundPhotoService,
  ) {
    this.photoDir = join(dirname(store.path), 'inventory-stocktake-photos');
  }

  async upload(request: StocktakePhotoUpload, file: UploadFile | undefined, principal: AccessPrincipal, actor: string): Promise<StocktakePhoto> {
    const scoped = this.authorize(request, principal, 'update');
    if (!file || !Buffer.isBuffer(file.buffer) || !file.buffer.length || file.buffer.length > STOCKTAKE_PHOTO_MAX_BYTES)
      throw new BadRequestException('请上传不超过 10 MB 的照片');
    if (!sources.includes(request.source) || typeof request.clientMutationId !== 'string' || !safeMutationId.test(request.clientMutationId))
      throw new BadRequestException('照片来源或上传请求标识无效');
    const key = 'photo:' + hash(JSON.stringify([principal.accountId || actor, request.clientMutationId]));
    const fingerprint = hash(JSON.stringify([request.month, request.building, request.recordId, request.source, hash(file.buffer)]));
    const state = this.store.read();
    const initial = this.targetLine(state, request, scoped);
    const replay = this.store.replay<StocktakePhoto>(key, fingerprint, state);
    if (replay) return replay;
    this.assertOpen(request.month, initial.sheet, initial.line);
    const active = this.inFlight.get(key);
    if (active) {
      if (active.fingerprint !== fingerprint) throw new ConflictException('同一上传请求的照片内容已变化');
      return active.task;
    }
    if (this.inFlight.size >= 8) throw new ServiceUnavailableException('照片处理中，请稍后重试');
    const task = this.save(request, file, scoped, key, fingerprint, initial.line.inventory);
    this.inFlight.set(key, { fingerprint, task });
    try { return await task; }
    finally { this.inFlight.delete(key); }
  }

  private async save(request: StocktakePhotoUpload, file: UploadFile, principal: AccessPrincipal, key: string, fingerprint: string, inventory: InventoryManagementItem) {
    const uploadedAt = new Date().toISOString();
    if (isProfessionalBusinessPrincipal(principal)) {
      const live = await this.source.current(inventory, principal);
      this.authorizeItem(principal, live);
      if (live.building !== request.building) throw new ConflictException('物品楼栋已变化，请刷新盘点清单');
    }
    const uploadedBy = principal.displayName?.trim() || principal.accountId;
    if (!uploadedBy) throw new ForbiddenException('缺少上传人身份，请重新登录');
    const photo: StocktakePhoto = { id: randomUUID(), source: request.source, uploadedAt, uploadedBy };
    const bytes = await this.renderer.renderStocktakePhoto(file, {
      month: request.month, building: request.building, itemName: inventory.name, sku: inventory.sku,
      uploadedAt, uploadedBy, source: request.source,
    });
    const created: string[] = [];
    try {
      return this.store.mutate(key, fingerprint, state => {
        const { sheet, line } = this.targetLine(state, request, principal);
        this.assertOpen(request.month, sheet, line);
        if (line.inventory.name !== inventory.name || line.inventory.sku !== inventory.sku)
          throw new ConflictException('物品资料已变更，请重新上传核验照片');
        mkdirSync(this.photoDir, { recursive: true, mode: 0o700 });
        for (const variant of ['original', 'thumbnail'] as const) {
          const path = this.path(photo.id, variant);
          const fd = openSync(path, 'wx', 0o600);
          created.push(path);
          try { writeFileSync(fd, bytes[variant]); fsyncSync(fd); }
          finally { closeSync(fd); }
        }
        // Publish evidence without changing the count/draft version or enqueueing a result sync.
        (line.photos ??= []).push(photo);
        return photo;
      });
    } catch (error) {
      // A lock-release error can follow a successful commit. Keep any referenced image.
      if (created.length) {
        try {
          if (!this.store.replay<StocktakePhoto>(key, fingerprint))
            for (const path of created) unlinkSync(path);
        } catch { /* An unreadable ledger cannot establish that files are unreferenced. */ }
      }
      if (error instanceof HttpException) throw error;
      throw new ServiceUnavailableException('核验照片保存失败，请保留照片并使用原请求重试');
    }
  }

  async read(target: StocktakePhotoTarget, id: string, variant: string, principal: AccessPrincipal): Promise<Buffer> {
    const scoped = this.authorize(target, principal, 'read');
    if (typeof id !== 'string' || !safePhotoId.test(id) || (variant !== 'original' && variant !== 'thumbnail'))
      throw new BadRequestException('核验照片标识无效');
    const owner = this.owners().get(id);
    if (!owner || owner.month !== target.month || owner.inventory.building !== target.building || owner.inventory.recordId !== target.recordId)
      throw new NotFoundException('该抽盘记录没有这张照片');
    this.authorizeItem(scoped, owner.inventory);
    try { return await readFile(this.path(id, variant)); }
    catch { throw new ServiceUnavailableException('核验照片文件暂时无法读取'); }
  }

  // The stocktake ledger is replaced atomically. Load its attachment bindings once per revision
  // so opening a sheet does not parse the entire ledger for each visible thumbnail.
  private owners(): Map<string, PhotoOwner> {
    const stat = statSync(this.store.path, { bigint: true, throwIfNoEntry: false });
    const revision = stat ? [stat.ino, stat.size, stat.ctimeNs, stat.mtimeNs].join(':') : 'absent';
    if (this.photoIndex?.revision === revision) return this.photoIndex.owners;
    const owners = new Map<string, PhotoOwner>();
    for (const sheet of this.store.read().sheets)
      for (const { inventory, photos } of sheet.lines)
        for (const photo of photos || [])
          if (inventory.building === sheet.building) owners.set(photo.id, { month: sheet.month, inventory });
    this.photoIndex = { revision, owners };
    return owners;
  }

  private authorize(target: StocktakePhotoTarget, principal: AccessPrincipal, action: 'read' | 'update') {
    if (!target || (target.scope !== undefined && target.scope !== 'sample')) throw new BadRequestException('仅支持重点抽盘核验照片');
    validateStocktakeMonth(target.month);
    if (typeof target.recordId !== 'string' || !target.recordId.trim() || target.recordId.length > 128)
      throw new BadRequestException('盘点条目标识无效');
    const scoped: AccessPrincipal = { ...principal, permissionContext: { module: 'stocktake', action } };
    assertStocktakeScope(scoped, target.building);
    return scoped;
  }

  private targetLine(state: StocktakeLedger, target: StocktakePhotoTarget, principal: AccessPrincipal) {
    const sheet = state.sheets.find(s => s.month === target.month && s.building === target.building);
    const line = sheet?.lines.find(l => l.inventory.recordId === target.recordId);
    if (!sheet || !line || line.inventory.building !== target.building) throw new NotFoundException('找不到重点抽盘条目');
    this.authorizeItem(principal, line.inventory);
    return { sheet, line };
  }

  private authorizeItem(principal: AccessPrincipal, inventory: InventoryManagementItem) {
    if ((principal.effectiveAuthorization || isProfessionalBusinessPrincipal(principal)) &&
        !canManageProfessionalRecord(principal, inventory.specialty, inventory.building))
      throw new ForbiddenException('无此抽盘条目的照片操作权限');
  }

  private assertOpen(month: string, sheet: StocktakeSheet, line: StocktakeLine) {
    if (month !== stocktakeMonth() || sheet.status !== 'open' || line.status !== 'draft')
      throw new ConflictException('仅可为本月待盘的重点抽盘条目上传核验照片');
    if ((line.photos?.length ?? 0) >= STOCKTAKE_PHOTO_LIMIT)
      throw new ConflictException(`每条重点抽盘记录最多上传 ${STOCKTAKE_PHOTO_LIMIT} 张核验照片`);
  }

  private path(id: string, variant: 'original' | 'thumbnail') {
    return join(this.photoDir, id + (variant === 'thumbnail' ? '-thumb.jpg' : '.jpg'));
  }
}
