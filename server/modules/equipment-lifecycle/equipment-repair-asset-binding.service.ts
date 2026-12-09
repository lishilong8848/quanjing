import {
  BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException, ServiceUnavailableException,
} from '@nestjs/common';
import type { AccessPrincipal } from '../../../shared/access-control.interface';
import { createBusinessPermissionEvaluator } from '../../../shared/business-permissions';
import {
  EQUIPMENT_REPAIR_ASSET_BINDING_LIMIT,
  type EquipmentRepairAssetBindingResult, type EquipmentRepairAssetCandidatePage, type EquipmentUnboundRepair, type EquipmentUnboundRepairPage,
} from '../../../shared/equipment-history.interface';
import { extractDisplayText, extractDisplayValues, getRecordId, type BitableRecordItem } from '../../common/feishu/bitable-direct-read';
import { EQUIPMENT_HISTORY_RECORD_ID, equipmentRepairAssetIds, mapEquipmentRepair, matchEquipmentRepair, type HistoryLedgerAsset } from './equipment-history.model';
import { normalizeLedgerBuilding } from './equipment-ledger.model';
import { EquipmentLedgerService } from './equipment-ledger.service';
import { EquipmentRepairLinkGateway } from './equipment-repair-link.gateway';
import { EquipmentRepairSourceService } from './equipment-repair-source.service';

const permission = { module: 'equipment_ledger', action: 'update' } as const;
const bindingFields = ['台账关联状态', '关联台账记录ID', '台账关联说明'] as const;
const pageSize = 20;
const campusFloors = ['A楼', 'B楼', 'C楼', 'D楼', 'E楼'];
const campusBuilding = /^[A-E]楼$/u;
const text = (field: unknown) => extractDisplayText(field).trim();
const searchText = (value: string) => value.normalize('NFKC').trim().toLowerCase();
const codeKey = (value: string) => searchText(value).replace(/[‐‑–—]/gu, '-');
const buildingKey = (value: string) => normalizeLedgerBuilding(value.normalize('NFKC').toUpperCase());
const codeIndexKey = (building: string, code: string) => building + ':' + codeKey(code);
const sourceCode = (record: BitableRecordItem) => text(record.fields?.['设备编号']) || text(record.fields?.['设备编号-L']);

function recordId(value: unknown): string {
  if (typeof value !== 'string' || !EQUIPMENT_HISTORY_RECORD_ID.test(value)) {
    throw new BadRequestException('设备或维修记录标识无效');
  }
  return value;
}

function requestedAssets(body: Record<string, unknown> | undefined): { ids: string[]; multiple: boolean } {
  if (!body || !Object.hasOwn(body, 'assetIds')) return { ids: [recordId(body?.assetId)], multiple: false };
  const values = body.assetIds;
  if (Object.hasOwn(body, 'assetId') || !Array.isArray(values) || values.length < 1 || values.length > EQUIPMENT_REPAIR_ASSET_BINDING_LIMIT) {
    throw new BadRequestException(`请选择 1 至 ${EQUIPMENT_REPAIR_ASSET_BINDING_LIMIT} 台设备`);
  }
  const ids = Array.from(values, recordId);
  if (new Set(ids).size !== ids.length) throw new BadRequestException('所选设备有重复，请重新核对');
  return { ids: ids.sort(), multiple: true };
}

function emptyTextFragment(value: unknown): boolean {
  if (typeof value === 'string') return !value.trim();
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const part = value as { text?: unknown; type?: unknown };
  return typeof part.text === 'string' && !part.text.trim()
    && (part.type === undefined || part.type === 'text')
    && Object.keys(part).every(key => key === 'text' || key === 'type');
}

function blankTextCell(value: unknown): boolean {
  return value == null || (Array.isArray(value) ? value.every(emptyTextFragment) : emptyTextFragment(value));
}

function sourceLocation(record: BitableRecordItem) {
  const values = ['所属数据中心/楼栋-使用', '所属数据中心/楼栋-使用-L'].map(name => record.fields?.[name]);
  const buildings = new Set<string>();
  let unreadable = false;
  const collect = (value: unknown) => {
    if (blankTextCell(value)) return;
    if (Array.isArray(value)) {
      value.forEach(collect);
      return;
    }
    const parsed = extractDisplayValues(value).map(buildingKey);
    if (!parsed.length) unreadable = true;
    for (const building of parsed) buildings.add(building);
  };
  values.forEach(collect);
  const names = [...buildings];
  const outOfScope = unreadable || names.some(building => !campusBuilding.test(building));
  return { names, outOfScope, label: outOfScope
    ? '楼栋范围外' + (names.length ? ' · ' + names.join(' / ') : '')
    : names.length > 1 ? '楼栋冲突 · ' + names.join(' / ') : names[0] || '楼栋未填写' };
}

function isPending(record: BitableRecordItem): boolean {
  return Boolean(record.fields && blankTextCell(record.fields['关联台账记录ID']));
}

function isBoundTo(record: BitableRecordItem, reference: string): boolean {
  return text(record.fields?.['台账关联状态']) === '已关联'
    && equipmentRepairAssetIds(record.fields?.['关联台账记录ID'])?.join(',') === reference;
}

function listQuery(query: Record<string, unknown>) {
  if (query.search !== undefined && (typeof query.search !== 'string' || query.search.length > 160)) {
    throw new BadRequestException('搜索条件无效');
  }
  const rawPage = query.page ?? 1;
  const page = typeof rawPage === 'number' || (typeof rawPage === 'string' && /^\d+$/u.test(rawPage)) ? Number(rawPage) : NaN;
  if (!Number.isInteger(page) || page < 1 || page > 1000) throw new BadRequestException('分页参数无效');
  return { page, search: searchText(typeof query.search === 'string' ? query.search : '') };
}

function pageOf<T>(items: T[], page: number) {
  const totalPages = Math.max(1, Math.ceil(items.length / pageSize));
  const currentPage = Math.min(page, totalPages);
  return { items: items.slice((currentPage - 1) * pageSize, currentPage * pageSize), total: items.length, page: currentPage, totalPages };
}

function isSingleDevice(asset: HistoryLedgerAsset | null | undefined): asset is HistoryLedgerAsset {
  return Boolean(asset && EQUIPMENT_HISTORY_RECORD_ID.test(asset.id) && asset.kind === 'detail' && asset.quantity === 1
    && campusBuilding.test(asset.building) && (!asset.buildingAlias || buildingKey(asset.buildingAlias) === asset.building));
}

@Injectable()
export class EquipmentRepairAssetBindingService {
  private readonly writes = new Map<string, Promise<unknown>>();
  private readonly awaitingReadback = new Map<string, string>();

  constructor(
    private readonly ledger: EquipmentLedgerService,
    private readonly gateway: EquipmentRepairLinkGateway,
    private readonly source: EquipmentRepairSourceService,
  ) {}

  async list(principal: AccessPrincipal | undefined, query: Record<string, unknown>): Promise<EquipmentUnboundRepairPage> {
    const { page, search } = listQuery(query);
    const assetId = query.assetId === undefined ? undefined : recordId(query.assetId);
    const scope = await this.scope(principal);
    const asset = assetId ? scope.assetForWrite(assetId) : undefined;
    const records = await this.records();
    const items: EquipmentUnboundRepair[] = [];
    for (const record of records) {
      const id = getRecordId(record);
      if (typeof id !== 'string' || !EQUIPMENT_HISTORY_RECORD_ID.test(id) || !isPending(record)) continue;
      const allowed = scope.repairScope(record);
      if (!allowed || (asset && !allowed.permits(asset))) continue;
      const repair = mapEquipmentRepair(record);
      const row = {
        id, repairNumber: repair.repairNumber, status: repair.status, faultAt: repair.faultAt, fault: repair.fault,
        deviceName: text(record.fields?.['设备名称']) || text(record.fields?.['设备名称-L']),
        deviceCode: sourceCode(record),
        building: allowed.place.label,
      };
      if (!search || searchText([row.repairNumber, row.deviceCode, row.deviceName, row.fault, row.building].join(' ')).includes(search)) items.push(row);
    }
    items.sort((a, b) => (b.faultAt || '').localeCompare(a.faultAt || '') || b.repairNumber.localeCompare(a.repairNumber) || a.id.localeCompare(b.id));
    return pageOf(items, page);
  }

  async candidates(principal: AccessPrincipal | undefined, query: Record<string, unknown>): Promise<EquipmentRepairAssetCandidatePage> {
    const { search, page } = listQuery(query);
    const repairId = recordId(query.repairId);
    const scope = await this.scope(principal);
    const record = (await this.records()).find(row => getRecordId(row) === repairId);
    const allowed = record && isPending(record) ? scope.repairScope(record) : undefined;
    // Do not disclose whether a record is already bound when the caller cannot access it.
    if (!allowed) throw new NotFoundException('未找到可关联的维修记录，请刷新后核对');
    const choices = scope.devices
      .filter(asset => allowed.permits(asset))
      .map(asset => ({
        id: asset.id, building: asset.building, name: asset.name, model: asset.model,
        location: asset.location || undefined, serial: asset.serial || undefined,
        code: asset.sourceCode || asset.code, suggested: asset.id === allowed.suggested,
      }))
      .filter(asset => !search || searchText([asset.building, asset.code, asset.name, asset.model, asset.location, asset.serial].join(' ')).includes(search));
    choices.sort((a, b) => Number(b.suggested) - Number(a.suggested) || a.building.localeCompare(b.building)
      || a.code.localeCompare(b.code) || a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
    return pageOf(choices, page);
  }

  async bind(principal: AccessPrincipal | undefined, body: Record<string, unknown> | undefined): Promise<EquipmentRepairAssetBindingResult> {
    const { ids, multiple } = requestedAssets(body);
    const repairId = recordId(body?.repairId);
    const task = Promise.resolve(this.writes.get(repairId)).catch(() => undefined)
      .then(async () => {
        const scope = await this.scope(principal);
        const assets = ids.map(id => scope.assetForWrite(id));
        if (assets.some(asset => asset.building !== assets[0].building)) {
          throw new BadRequestException('同一张维修单只能关联同楼栋的设备');
        }
        const result = await this.save(repairId, ids.join(','), record => {
          const allowed = scope.repairScope(record);
          return Boolean(allowed && assets.every(asset => allowed.permits(asset)));
        });
        return multiple ? { ...result, assetIds: ids } : result;
      });
    this.writes.set(repairId, task);
    return task.finally(() => {
      if (this.writes.get(repairId) === task) this.writes.delete(repairId);
    });
  }

  private async records() {
    const source = await this.source.getState();
    if (!source.snapshot || source.stale) throw new ServiceUnavailableException('维修项目清单暂不可用，请稍后重试');
    return source.snapshot.records;
  }

  private async scope(principal: AccessPrincipal | undefined) {
    if (!principal) throw new ForbiddenException('无设备台账操作权限');
    const ledger = await this.ledger.getHistoryAssets(principal);
    if (ledger.stale) throw new ServiceUnavailableException('设备身份暂时无法确认，请刷新后重试');
    const decide = createBusinessPermissionEvaluator(principal);
    const fullAdmin = principal.role === 'admin' && decide(permission).allowed;
    const byId = new Map<string, HistoryLedgerAsset | null>();
    const byCode = new Map<string, HistoryLedgerAsset | null>();
    for (const asset of ledger.assets) {
      byId.set(asset.id, byId.has(asset.id) ? null : asset);
      if (asset.sourceCode) {
        const key = codeIndexKey(asset.building, asset.sourceCode);
        byCode.set(key, byCode.has(key) ? null : asset);
      }
    }
    const allowedByBuilding = new Map(campusFloors.map(building => [building, decide({ ...permission, building }).allowed]));
    const devices = [...byId.values()].filter(isSingleDevice)
      .filter(asset => decide({ ...permission, building: asset.building, specialty: asset.specialty }).allowed);
    const writable = new Set(devices.map(asset => asset.id));
    const assetForWrite = (id: string) => {
      const asset = byId.get(id);
      if (!isSingleDevice(asset)) throw new NotFoundException('设备不存在、不是单台设备或无查看权限');
      if (!writable.has(id)) throw new ForbiddenException('当前账号未获此操作权限');
      return asset;
    };
    const repairScope = (record: BitableRecordItem) => {
      if (!record.fields) return undefined;
      const place = sourceLocation(record);
      if (place.outOfScope || place.names.length !== 1) {
        if (!fullAdmin) return undefined;
        return { place, suggested: undefined, permits: (asset: HistoryLedgerAsset) => !place.outOfScope
          && (!place.names.length || place.names.includes(asset.building)) };
      }
      const [building] = place.names;
      const candidate = byCode.get(codeIndexKey(building, sourceCode(record)));
      const suggested = candidate && writable.has(candidate.id)
        ? matchEquipmentRepair([candidate], [record], false).get(getRecordId(record))?.assetId : undefined;
      if (!allowedByBuilding.get(building) && !suggested) return undefined;
      return { place, suggested, permits: (asset: HistoryLedgerAsset) => asset.building === building
        && (allowedByBuilding.get(building) === true || asset.id === suggested) };
    };
    return { assetForWrite, devices, repairScope };
  }

  private async save(repairId: string, reference: string, accepts: (record: BitableRecordItem) => boolean): Promise<EquipmentRepairAssetBindingResult> {
    const read = async () => {
      const record = await this.gateway.readRepair(repairId);
      if (!record || getRecordId(record) !== repairId || !accepts(record)) throw new NotFoundException('维修记录不在该设备的楼栋及授权范围内');
      return record;
    };
    const current = await read();
    if (isBoundTo(current, reference)) {
      this.awaitingReadback.delete(repairId);
      this.source.applyConfirmedRepair(current, bindingFields);
      return { repair: mapEquipmentRepair(current), alreadyLinked: true };
    }
    if (!isPending(current)) throw new ConflictException('维修记录已关联或关联状态异常，请刷新后核对');
    const attemptedReference = this.awaitingReadback.get(repairId);
    if (attemptedReference && attemptedReference !== reference) {
      throw new ConflictException('该维修记录的上次关联尚未确认，请先用原设备核对');
    }
    const fields = { 台账关联状态: '已关联', 关联台账记录ID: reference, 台账关联说明: '设备台账前端人工确认' };
    // A stale Feishu read after a lost response must not admit a different target.
    this.awaitingReadback.set(repairId, reference);
    try {
      await this.gateway.updateRepair(repairId, fields);
    } catch (error) {
      if (error instanceof BadRequestException) {
        this.awaitingReadback.delete(repairId);
        throw error;
      }
      // The save may have reached Feishu before the response was lost.
    }
    const confirmed = (record: BitableRecordItem) => isBoundTo(record, reference) && text(record.fields?.['台账关联说明']) === fields.台账关联说明;
    try {
      let record = await read();
      if (!confirmed(record)) record = await read();
      if (confirmed(record)) {
        this.awaitingReadback.delete(repairId);
        this.source.applyConfirmedRepair(record, bindingFields);
        return { repair: mapEquipmentRepair(record), alreadyLinked: false };
      }
    } catch {
      // Only a confirmed readback can be published to the history cache.
    }
    throw new ServiceUnavailableException('飞书关联结果尚未确认，请用原维修单和原设备选择重试');
  }
}
