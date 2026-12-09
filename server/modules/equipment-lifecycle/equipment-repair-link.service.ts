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
  extractDateTimeIso, getRecordId, type BitableRecordItem,
} from '../../common/feishu/bitable-direct-read';
import {
  EQUIPMENT_HISTORY_RECORD_ID, equipmentRepairAssetIds, equipmentRepairInspectionIds, equipmentRepairText, equipmentRepairTextCell, mapEquipmentRepair, matchEquipmentRepair,
  INSPECTION_REPAIR_FIELD, REPAIR_INSPECTION_FIELD, readCompletedEquipmentInspection, withCompletedEquipmentInspections,
} from './equipment-history.model';
import { EquipmentLedgerService } from './equipment-ledger.service';
import { EquipmentRepairLinkGateway, EQUIPMENT_REPAIR_TABLE } from './equipment-repair-link.gateway';
import { EquipmentRepairSourceService } from './equipment-repair-source.service';

const PAGE_SIZE = 20;
const permission = { module: 'equipment_ledger', action: 'update' } as const;
const fieldsToFill = [
  ['检修通告名称-L', (item: EquipmentRepairInspectionCandidate) => item.title],
  ['维修开始时间-L', (item: EquipmentRepairInspectionCandidate) => Date.parse(item.startedAt)],
  ['维修结束时间（2026）-L', (item: EquipmentRepairInspectionCandidate) => Date.parse(item.endedAt)],
  ['故障维修原因-L', (item: EquipmentRepairInspectionCandidate) => item.cause],
  ['维修进展描述-L', (item: EquipmentRepairInspectionCandidate) => item.result],
] as const;

const display = equipmentRepairText;
const searchText = (value: string) => value.normalize('NFKC').trim().toLowerCase();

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
  const ids = equipmentRepairInspectionIds(repair.fields?.[REPAIR_INSPECTION_FIELD]);
  if (!ids) throw new ConflictException('飞书返回的设备检修关联格式异常，请先核对原记录');
  return ids;
}

function repairWriteConfirmed(
  repair: BitableRecordItem,
  inspectionId: string,
  fields: Record<string, string | number>,
): boolean {
  const links = inspectionIds(repair);
  return links.includes(inspectionId) && (!Object.hasOwn(fields, REPAIR_INSPECTION_FIELD) || links.length === 1) &&
    Object.entries(fields).every(([name, value]) =>
    name === REPAIR_INSPECTION_FIELD || (typeof value === 'number'
      ? Date.parse(extractDateTimeIso(repair.fields?.[name]) || '') === value
      : display(repair.fields?.[name]) === value));
}

function toCandidate(
  row: BitableRecordItem,
  asset: LedgerAsset,
  allowed: (target: BusinessPermissionTarget) => boolean,
  repairId: string,
  linkedIds: readonly string[],
): EquipmentRepairInspectionCandidate | null {
  const fields = row.fields || {};
  const detail = readCompletedEquipmentInspection(row);
  if (!detail || !detail.buildings.includes(asset.building) ||
      !allowed({ ...permission, building: detail.buildings, specialty: detail.specialty })) return null;
  const { id, title, startedAt, endedAt, buildings } = detail;
  const backlinks = equipmentRepairInspectionIds(fields[INSPECTION_REPAIR_FIELD]);
  if (!backlinks || (backlinks.length && (backlinks.length !== 1 || backlinks[0] !== repairId)) ||
      (linkedIds.length && !linkedIds.includes(id))) return null;
  const owned = backlinks[0] === repairId;
  const equipment = display(fields['维修设备']);
  const code = searchText(asset.sourceCode || '');
  const progress = display(fields['进度（完成情况）']);
  const solution = display(fields['解决方案']);
  return {
    id, title, building: buildings.join('、'), equipment, startedAt, endedAt,
    cause: display(fields['故障原因']),
    result: progress || solution,
    linked: owned && linkedIds.includes(id),
    suggested: owned || Boolean(code && searchText(equipment) === code),
  };
}

@Injectable()
export class EquipmentRepairLinkService {
  private readonly writes = new Map<string, Promise<EquipmentRepairInspectionResult>>();
  // A lost reply must not permit an incompatible choice while a write is unconfirmed.
  private readonly awaitingRepair = new Map<string, string>();
  private readonly awaitingNotice = new Map<string, string>();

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
    const search = searchText((query.search as string | undefined) || '');
    const records = await this.gateway.listInspections();
    const decide = createBusinessPermissionEvaluator(actor);
    const candidates = records
      .map(row => toCandidate(row, asset, target => decide(target).allowed, id, links))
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
    const keys = [`repair:${repairId}`, `notice:${inspectionId}`];
    const task = Promise.allSettled(keys.map(key => this.writes.get(key)))
      .then(() => this.save(actor, asset, repairId, inspectionId));
    for (const key of keys) this.writes.set(key, task);
    return task.finally(() => {
      for (const key of keys) if (this.writes.get(key) === task) this.writes.delete(key);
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
    const status = display(repair.fields?.['流程-L']);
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
      if (matched?.length !== ids.length || members.some(row => row.kind !== 'detail' || row.quantity !== 1 || row.building !== asset.building ||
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
    const waitingNotice = this.awaitingRepair.get(repairId);
    const waitingRepair = this.awaitingNotice.get(inspectionId);
    if ((waitingNotice && waitingNotice !== inspectionId) || (waitingRepair && waitingRepair !== repairId)) {
      throw new ConflictException('上次关联结果尚未确认，请使用同一张维修单和检修通告核对');
    }
    const readRepair = () => this.targetRepair(repairId, asset, actor);
    const repair = await readRepair();
    const existing = inspectionIds(repair);
    const readInspection = () => this.gateway.readInspection(inspectionId);
    const inspection = await readInspection();
    const decide = createBusinessPermissionEvaluator(actor);
    const candidate = (row: BitableRecordItem, ids: readonly string[]) =>
      toCandidate(row, asset, target => decide(target).allowed, repairId, ids);
    const item = candidate(inspection, existing);
    if (!item || item.id !== inspectionId) {
      throw new ConflictException('维修单或检修通告已有其他关联，或通告未结束、不在授权范围内');
    }
    if (!item.linked && existing.length > 1) {
      throw new ConflictException('已有多个检修关联，请先在原表核对，不会覆盖已有记录');
    }

    let confirmed = repair;
    let confirmedItem = item;
    let reverseWritten = false;
    const fields: Record<string, string | number> = {};
    if (!item.linked) {
      this.awaitingRepair.set(repairId, inspectionId);
      this.awaitingNotice.set(inspectionId, repairId);
      if (!existing.length) {
        fields[REPAIR_INSPECTION_FIELD] = inspectionId;
        for (const [name, value] of fieldsToFill) {
          if (equipmentRepairTextCell(repair.fields?.[name]) !== '') continue;
          const next = value(item);
          if (next !== '') fields[name] = next;
        }
        confirmed = await this.writeAndVerify(() => this.gateway.updateRepair(repairId, fields), readRepair,
          row => repairWriteConfirmed(row, inspectionId, fields));
      }
      // Anchor the selection in the summary first. A retry can finish the same reverse link.
      const latest = await readInspection().catch(() => {
        throw new ServiceUnavailableException('检修通告反向关联待核对，请使用同一张通告重试');
      });
      const ids = inspectionIds(confirmed);
      const current = candidate(latest, ids);
      if (!current || current.id !== inspectionId) throw new ConflictException('检修通告归属已变化，请核对原表');
      confirmedItem = current;
      if (!current.linked) {
        const verified = await this.writeAndVerify(
          () => this.gateway.updateInspectionRepair(inspectionId, repairId), readInspection,
          row => getRecordId(row) === inspectionId && candidate(row, ids)?.linked === true,
        );
        confirmedItem = candidate(verified, ids)!;
        reverseWritten = true;
      }
      // Verify the forward side still agrees after the reverse write.
      confirmed = await this.writeAndVerify(undefined, readRepair, row => repairWriteConfirmed(row, inspectionId, fields));
    }
    this.awaitingRepair.delete(repairId);
    this.awaitingNotice.delete(inspectionId);
    const summaryFields = Object.keys(fields);
    this.source.applyConfirmedRepair(confirmed, [REPAIR_INSPECTION_FIELD, ...summaryFields.filter(name => name !== REPAIR_INSPECTION_FIELD)]);
    const allIds = inspectionIds(confirmed);
    const previousNotices = allIds.length > 1 ? (await this.gateway.listInspections().catch(() => []))
      .filter(row => getRecordId(row) !== inspectionId && allIds.includes(getRecordId(row)))
      .map(row => candidate(row, allIds))
      .filter((row): row is EquipmentRepairInspectionCandidate => row?.linked === true) : [];
    return {
      repair: withCompletedEquipmentInspections(mapEquipmentRepair(confirmed), [...previousNotices, confirmedItem]), repairUrl: repairUrl(repairId),
      alreadyLinked: item.linked, fieldsWritten: [...summaryFields, ...(reverseWritten ? [INSPECTION_REPAIR_FIELD] : [])],
    };
  }

  private async writeAndVerify(
    write: (() => Promise<void>) | undefined, read: () => Promise<BitableRecordItem>, accept: (row: BitableRecordItem) => boolean,
  ): Promise<BitableRecordItem> {
    // An unsuccessful HTTP response does not prove Feishu failed to commit a write.
    if (write) await write().catch(() => undefined);
    for (let i = 0; i < 2; i += 1) {
      const row = await read().catch(() => undefined);
      if (row && accept(row)) return row;
    }
    throw new ServiceUnavailableException('飞书尚未确认双向关联，请使用同一张维修单和检修通告重试');
  }
}
