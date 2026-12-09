import {
  BadRequestException, ConflictException, ForbiddenException, Injectable,
  NotFoundException, ServiceUnavailableException,
} from '@nestjs/common';
import type { AccessPrincipal } from '../../../shared/access-control.interface';
import { createBusinessPermissionEvaluator, type BusinessPermissionTarget } from '../../../shared/business-permissions';
import type {
  EquipmentRepairInspectionCandidate, EquipmentRepairInspectionPage, EquipmentRepairInspectionResult,
} from '../../../shared/equipment-history.interface';
import type { LedgerAsset } from '../../../shared/equipment-ledger.interface';
import { assertBusinessOperation } from '../../common/access/assert-business-operation';
import {
  extractDateTimeIso, extractDisplayText, getRecordId, type BitableRecordItem,
} from '../../common/feishu/bitable-direct-read';
import {
  EQUIPMENT_HISTORY_RECORD_ID, equipmentRepairAssetIds, equipmentRepairInspectionIds, mapEquipmentRepair, matchEquipmentRepair,
  readCompletedEquipmentInspection, withCompletedEquipmentInspections,
} from './equipment-history.model';
import { EquipmentLedgerService } from './equipment-ledger.service';
import { EquipmentRepairLinkGateway, EQUIPMENT_REPAIR_TABLE } from './equipment-repair-link.gateway';
import { EquipmentRepairSourceService } from './equipment-repair-source.service';

const LINK_FIELD = '设备检修关联';
const PAGE_SIZE = 20;
const permission = { module: 'equipment_ledger', action: 'update' } as const;
const fieldsToFill = [
  ['维修开始时间-L', ['维修开始时间'], (item: EquipmentRepairInspectionCandidate) => Date.parse(item.startedAt)],
  ['维修结束时间（2026）-L', ['维修结束时间', '维修结束时间（2026）'], (item: EquipmentRepairInspectionCandidate) => Date.parse(item.endedAt)],
  ['故障维修原因-L', ['故障维修原因'], (item: EquipmentRepairInspectionCandidate) => item.cause],
  ['维修进展描述-L', ['维修进展描述'], (item: EquipmentRepairInspectionCandidate) => item.result],
] as const;

const display = (value: unknown) => extractDisplayText(value).trim();
const searchText = (value: string) => value.normalize('NFKC').trim().toLowerCase();
const blank = (value: unknown) => value == null || (typeof value === 'string' && !value.trim()) ||
  (Array.isArray(value) && value.every(blank));

function plainText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map(plainText).join('');
  if (value && typeof value === 'object' && 'text' in value) return plainText(value.text);
  return display(value);
}

function recordId(value: unknown): string {
  if (typeof value !== 'string' || !EQUIPMENT_HISTORY_RECORD_ID.test(value)) {
    throw new BadRequestException('设备、维修单或检修记录标识无效');
  }
  return value;
}

function repairUrl(id: string): string {
  const url = new URL('https://vnet.feishu.cn/wiki/AnEBwJlvGiJfDdkOB32cUPuknzg');
  url.searchParams.set('table', EQUIPMENT_REPAIR_TABLE);
  url.searchParams.set('record', id);
  return url.href;
}

function inspectionIds(repair: BitableRecordItem): string[] {
  const ids = equipmentRepairInspectionIds(repair.fields?.[LINK_FIELD]);
  if (!ids) throw new ConflictException('飞书返回的设备检修关联格式异常，请先核对原记录');
  return ids;
}

function repairWriteConfirmed(
  repair: BitableRecordItem,
  requiredLinks: readonly string[],
  fields: Record<string, string | number | string[]>,
): boolean {
  const links = inspectionIds(repair);
  return requiredLinks.every(id => links.includes(id)) && Object.entries(fields).every(([name, value]) =>
    name === LINK_FIELD || (typeof value === 'number'
      ? Date.parse(extractDateTimeIso(repair.fields?.[name]) || '') === value
      : plainText(repair.fields?.[name]).trim() === value));
}

function toCandidate(
  row: BitableRecordItem,
  asset: LedgerAsset,
  allowed: (target: BusinessPermissionTarget) => boolean,
  linkedIds: readonly string[],
  legacyTitle: string,
): EquipmentRepairInspectionCandidate | null {
  const fields = row.fields || {};
  const detail = readCompletedEquipmentInspection(row);
  if (!detail || !detail.buildings.includes(asset.building) ||
      !allowed({ ...permission, building: detail.buildings, specialty: detail.specialty })) return null;
  const { id, title, startedAt, endedAt, buildings } = detail;
  const equipment = display(fields['维修设备']);
  const code = searchText(asset.sourceCode || '');
  const progress = plainText(fields['进度（完成情况）']).trim();
  const solution = plainText(fields['解决方案']).trim();
  return {
    id, title, building: buildings.join('、'), equipment, startedAt, endedAt,
    cause: plainText(fields['故障原因']).trim(),
    result: progress || solution,
    linked: linkedIds.includes(id),
    suggested: Boolean(legacyTitle && searchText(legacyTitle) === searchText(title) || code && searchText(equipment) === code),
  };
}

@Injectable()
export class EquipmentRepairLinkService {
  private readonly writes = new Map<string, Promise<EquipmentRepairInspectionResult>>();

  constructor(
    private readonly ledger: EquipmentLedgerService,
    private readonly gateway: EquipmentRepairLinkGateway,
    private readonly source: EquipmentRepairSourceService,
  ) {}

  async list(principal: AccessPrincipal | undefined, query: Record<string, unknown>): Promise<EquipmentRepairInspectionPage> {
    if (query.search !== undefined && (typeof query.search !== 'string' || query.search.length > 160)) {
      throw new BadRequestException('检修搜索条件无效');
    }
    const page = query.page === undefined ? 1 : Number(query.page);
    if (typeof query.page === 'object' || !Number.isInteger(page) || page < 1 || page > 1000) {
      throw new BadRequestException('检修分页参数无效');
    }
    const id = recordId(query.repairId);
    const { actor, asset } = await this.authorize(principal, recordId(query.assetId));
    const repair = await this.targetRepair(id, asset, actor);
    const links = inspectionIds(repair);
    const legacyTitle = plainText(repair.fields?.['设备检修关联-L']).trim();
    const search = searchText((query.search as string | undefined) || '');
    const records = await this.gateway.listInspections();
    const decide = createBusinessPermissionEvaluator(actor);
    const candidates = records
      .map(row => toCandidate(row, asset, target => decide(target).allowed, links, legacyTitle))
      .filter((row): row is EquipmentRepairInspectionCandidate => row !== null)
      .filter(row => !search || searchText([row.title, row.equipment, row.cause, row.result, row.endedAt, row.building].join(' ')).includes(search))
      .sort((a, b) => Number(b.linked) - Number(a.linked) || Number(b.suggested) - Number(a.suggested) ||
        b.endedAt.localeCompare(a.endedAt) || a.id.localeCompare(b.id));
    const total = candidates.length;
    const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));
    const currentPage = Math.min(page, totalPages);
    return {
      items: candidates.slice((currentPage - 1) * PAGE_SIZE, currentPage * PAGE_SIZE),
      total, totalPages, page: currentPage, repairUrl: repairUrl(id),
    };
  }

  async link(
    principal: AccessPrincipal | undefined,
    body: Record<string, unknown> | undefined,
  ): Promise<EquipmentRepairInspectionResult> {
    const assetId = recordId(body?.assetId);
    const repairId = recordId(body?.repairId);
    const inspectionId = recordId(body?.inspectionId);
    const { actor, asset } = await this.authorize(principal, assetId);
    const task = Promise.resolve(this.writes.get(repairId)).catch(() => undefined)
      .then(() => this.save(actor, asset, repairId, inspectionId));
    this.writes.set(repairId, task);
    return task.finally(() => {
      if (this.writes.get(repairId) === task) this.writes.delete(repairId);
    });
  }

  private async authorize(principal: AccessPrincipal | undefined, assetId: string) {
    if (!principal) throw new ForbiddenException('无设备台账操作权限');
    const page = await this.ledger.getItems({ id: assetId, pageSize: 1 }, principal);
    const asset = page.items.find(item => item.id === assetId && item.kind === 'detail' && item.quantity === 1);
    if (!asset) throw new NotFoundException('设备不存在或无查看权限');
    if (page.stale) throw new ServiceUnavailableException('设备身份暂时无法确认，请刷新后重试');
    assertBusinessOperation(principal, { ...permission, building: asset.building, specialty: asset.specialty });
    return { actor: principal, asset };
  }

  private async targetRepair(repairId: string, asset: LedgerAsset, actor: AccessPrincipal): Promise<BitableRecordItem> {
    const repair = await this.gateway.readRepair(repairId);
    if (getRecordId(repair) !== repairId || !matchEquipmentRepair([asset], [repair]).get(repairId)?.assetId) {
      throw new NotFoundException('维修单不属于当前设备或台账关联已变化');
    }
    const status = display(repair.fields?.['流程']);
    if (!['未开始', '维修中', '维修完成'].includes(status)) {
      throw new ConflictException('维修单已终止或流程无法确认，请先核对原记录');
    }
    const ids = equipmentRepairAssetIds(repair.fields?.['关联台账记录ID']);
    if (ids && ids.length > 1) {
      const snapshot = await this.ledger.getHistoryAssets(actor);
      if (snapshot.stale) throw new ServiceUnavailableException('设备身份暂时无法确认，请刷新后重试');
      const linked = new Set(ids);
      const members = snapshot.assets.filter(row => linked.has(row.id));
      const matched = matchEquipmentRepair(members, [repair]).get(repairId)?.assetIds;
      const decide = createBusinessPermissionEvaluator(actor);
      // An inspection edits the shared repair record, so each linked device must be writable.
      if (matched?.length !== ids.length || members.some(row => row.building !== asset.building ||
        !decide({ ...permission, building: row.building, specialty: row.specialty }).allowed)) {
        throw new ForbiddenException('当前账号无权修改此多设备维修单的检修关联');
      }
    }
    return repair;
  }

  private async save(
    actor: AccessPrincipal,
    asset: LedgerAsset,
    repairId: string,
    inspectionId: string,
  ): Promise<EquipmentRepairInspectionResult> {
    const repair = await this.targetRepair(repairId, asset, actor);
    const existing = inspectionIds(repair);
    const inspection = await this.gateway.readInspection(inspectionId);
    const decide = createBusinessPermissionEvaluator(actor);
    const item = toCandidate(inspection, asset, target => decide(target).allowed, existing, '');
    if (!item || item.id !== inspectionId) throw new ConflictException('检修未结束或不在该设备的楼栋及授权范围内');

    const requiredLinks = item.linked ? existing : [...existing, inspectionId];
    const fields: Record<string, string | number | string[]> = item.linked ? {} : { [LINK_FIELD]: requiredLinks };
    // A later visit must not donate dates or conclusions to the earlier visit's repair order.
    for (const [name, related, value] of requiredLinks.length === 1 ? fieldsToFill : []) {
      if (!blank(repair.fields?.[name]) || related.some(field => !blank(repair.fields?.[field]))) continue;
      const next = value(item);
      if (next !== '') fields[name] = next;
    }
    const previousNotices = requiredLinks.length > 1 ? (await this.gateway.listInspections().catch(() => []))
      .filter(row => existing.includes(getRecordId(row)) && getRecordId(row) !== inspectionId)
      .map(row => toCandidate(row, asset, target => decide(target).allowed, requiredLinks, ''))
      .filter((row): row is EquipmentRepairInspectionCandidate => row !== null) : [];

    let confirmed = repair;
    const fieldsWritten = Object.keys(fields);
    if (fieldsWritten.length) {
      let writeFailed = false;
      try {
        await this.gateway.updateRepair(repairId, fields);
      } catch {
        // A write can reach Feishu even if its response is lost.
        writeFailed = true;
      }
      try {
        confirmed = await this.targetRepair(repairId, asset, actor);
        if (!repairWriteConfirmed(confirmed, requiredLinks, fields)) {
          // Re-read once before inviting the user to retry a potentially successful write.
          confirmed = await this.targetRepair(repairId, asset, actor);
        }
        if (!repairWriteConfirmed(confirmed, requiredLinks, fields)) {
          throw new ServiceUnavailableException(writeFailed
            ? '飞书未确认保存结果，请使用同一条检修重新核对'
            : '飞书关联或回填字段尚未确认，请使用同一条检修重新核对');
        }
      } catch (error) {
        if (error instanceof ServiceUnavailableException) throw error;
        throw new ServiceUnavailableException('写入结果待核对，请使用同一条检修重试');
      }
    }
    this.source.applyConfirmedRepair(confirmed, [LINK_FIELD, ...fieldsWritten.filter(name => name !== LINK_FIELD)]);
    return {
      repair: withCompletedEquipmentInspections(mapEquipmentRepair(confirmed), [...previousNotices, item]), repairUrl: repairUrl(repairId),
      alreadyLinked: item.linked, fieldsWritten,
    };
  }
}
