import type { AccessPrincipal } from '../../../shared/access-control.interface';
import { createBusinessPermissionEvaluator } from '../../../shared/business-permissions';
import { Injectable, NotFoundException } from '@nestjs/common';
import type {
  EquipmentHistoryState,
  EquipmentRepairHistory,
  EquipmentHistoryDevicesState,
  EquipmentRepairCounts,
} from '../../../shared/equipment-history.interface';
import type { HistoryLedgerAsset } from './equipment-history.model';
import { getRecordId, type BitableRecordItem } from '../../common/feishu/bitable-direct-read';
import { EquipmentLedgerService } from './equipment-ledger.service';
import { EquipmentRepairSourceService } from './equipment-repair-source.service';
import { EquipmentRepairLinkGateway } from './equipment-repair-link.gateway';
import {
  mapEquipmentRepair,
  matchEquipmentRepair,
  readCompletedEquipmentInspection,
  withCompletedEquipmentInspections,
} from './equipment-history.model';

const repairBucket = (repair: EquipmentRepairHistory) =>
  repair.status === '维修完成' ? 'completed' : repair.needsClosure ? 'needsClosure' : 'pending';
type RepairBucket = ReturnType<typeof repairBucket>;
const priority: Record<RepairBucket, number> = { completed: 0, needsClosure: 1, pending: 2 };

function countRepairs(records: Iterable<RepairBucket>): EquipmentRepairCounts {
  const counts = { completed: 0, pending: 0, needsClosure: 0 };
  for (const bucket of records) counts[bucket] += 1;
  return counts;
}

function includeRepair(records: Map<string, RepairBucket>, id: string, bucket: RepairBucket) {
  const previous = records.get(id);
  if (previous === undefined || priority[previous] < priority[bucket]) records.set(id, bucket);
}

@Injectable()
export class EquipmentHistoryService {
  private cache: {
    key: string;
    items: Map<string, EquipmentRepairHistory[]>;
    associationIssues: NonNullable<EquipmentHistoryDevicesState['associationIssues']>;
  } | null = null;
  constructor(
    private readonly ledger: EquipmentLedgerService,
    private readonly repairs: EquipmentRepairSourceService,
    private readonly inspectionGateway: EquipmentRepairLinkGateway,
  ) {}

  async getDevices(
    building: string | null,
    refresh = false,
    principal?: AccessPrincipal,
  ): Promise<EquipmentHistoryDevicesState> {
    const empty: EquipmentHistoryDevicesState = {
      status: 'loading',
      refreshing: false,
      stale: false,
      updatedAt: null,
      devices: [],
      error: '',
    };
    const state = await this.ledger.getDashboardState(refresh, principal);
    if (!state.dashboard || state.dashboard.stale)
      return {
        ...empty,
        status: state.refreshing ? 'loading' : 'error',
        refreshing: state.refreshing,
        error: state.refreshing ? '' : '设备身份暂时无法确认，请刷新重试',
      };
    const ledger = await this.ledger.getHistoryAssets(principal);
    if (ledger.stale)
      return {
        ...empty,
        status: 'error',
        stale: true,
        error: '设备身份暂时无法确认，请刷新重试',
      };
    const source = await this.repairs.getState(refresh);
    if (!source.snapshot)
      return {
        ...empty,
        status: source.refreshing ? 'loading' : 'error',
        refreshing: source.refreshing,
        error: source.error,
      };
    const { items, associationIssues } = this.index(
      `${ledger.snapshotId}|${source.snapshot.version}`,
      ledger.assets,
      source.snapshot.records,
    );
    const devices = ledger.assets.filter(a => (!building || a.building === building) && items.has(a.id));
    const notices = await this.completedInspections(devices.flatMap(asset => items.get(asset.id)!), principal, refresh);
    const all = new Map<string, RepairBucket>();
    const byBuilding = new Map<string, Map<string, RepairBucket>>();
    const summaries = devices.map(asset => {
      const records = items.get(asset.id)!.map(history => notices.apply(history, asset.building));
      const floor = byBuilding.get(asset.building) ?? new Map<string, RepairBucket>();
      byBuilding.set(asset.building, floor);
      const buckets = records.map(repair => {
        const bucket = repairBucket(repair);
        includeRepair(floor, repair.id, bucket);
        includeRepair(all, repair.id, bucket);
        return bucket;
      });
      return { asset, count: records.length, ...countRepairs(buckets),
        lastFaultAt: records[0].faultAt, latestFault: records[0].fault };
    });
    return {
      ...empty,
      status: 'ready',
      refreshing: source.refreshing || state.refreshing,
      stale: source.stale || Boolean(notices.error),
      error: source.error || notices.error,
      updatedAt: new Date(source.snapshot.fetchedAt).toISOString(),
      repairCounts: { all: countRepairs(all.values()), byBuilding: Object.fromEntries([...byBuilding].map(([key, rows]) => [key, countRepairs(rows.values())])) },
      ...(!building && principal?.role === 'admin' && createBusinessPermissionEvaluator(principal)({ module: 'equipment_ledger', action: 'read' }).allowed ? { associationIssues } : {}),
      devices: summaries.sort(
        (a, b) => b.count - a.count || (b.lastFaultAt || '').localeCompare(a.lastFaultAt || '') ||
          a.asset.code.localeCompare(b.asset.code),
      ),
    };
  }
  async getState(
    assetId: string,
    building: string | null,
    refresh = false,
    principal?: AccessPrincipal,
  ): Promise<EquipmentHistoryState> {
    const empty: EquipmentHistoryState = {
      assetId,
      status: 'loading',
      refreshing: false,
      stale: false,
      updatedAt: null,
      items: [],
      error: '',
    };
    // Authorize the requested device before consulting any repair records.
    const page = await this.ledger.getItems({
      id: assetId,
      ...(building ? { building } : {}),
      pageSize: 1,
    }, principal);
    if (!page.items.length)
      throw new NotFoundException('设备不存在或无查看权限');
    const ledgerState = await this.ledger.getDashboardState(false, principal);
    if (ledgerState.refreshing && (!ledgerState.dashboard || ledgerState.dashboard.stale))
      return { ...empty, refreshing: true };
    if (!ledgerState.dashboard || ledgerState.dashboard.stale)
      return {
        ...empty,
        status: 'error',
        stale: true,
        error: '设备身份暂时无法确认，请刷新重试',
      };
    const ledger = await this.ledger.getHistoryAssets(principal);
    const authorized = ledger.assets.find(
      (a) => a.id === assetId && (!building || a.building === building),
    );
    if (!authorized) throw new NotFoundException('设备不存在或无查看权限');
    if (ledger.stale)
      return {
        ...empty,
        status: 'error',
        stale: true,
        error: '设备身份暂时无法确认，请刷新重试',
      };
    const source = await this.repairs.getState(refresh);
    if (!source.snapshot)
      return {
        ...empty,
        status: source.refreshing ? 'loading' : 'error',
        refreshing: source.refreshing,
        error: source.error,
      };
    const key = `${ledger.snapshotId}|${source.snapshot.version}`;
    const { items } = this.index(key, ledger.assets, source.snapshot.records);
    const histories = items.get(assetId) || [];
    const notices = await this.completedInspections(histories, principal, refresh);
    return {
      ...empty,
      status: 'ready',
      refreshing: source.refreshing,
      stale: source.stale || Boolean(notices.error),
      error: source.error || notices.error,
      updatedAt: new Date(source.snapshot.fetchedAt).toISOString(),
      items: histories.map(history => notices.apply(history, authorized.building)),
    };
  }

  private async completedInspections(histories: readonly EquipmentRepairHistory[], principal: AccessPrincipal | undefined, refresh: boolean) {
    const ids = new Set(histories.flatMap(history => history.inspectionIds || []));
    const byId = new Map<string, NonNullable<ReturnType<typeof readCompletedEquipmentInspection>>>();
    let error = '';
    if (principal && ids.size) {
      try {
        const decide = createBusinessPermissionEvaluator(principal);
        for (const row of await this.inspectionGateway.listInspections(refresh)) {
          const id = getRecordId(row);
          if (!ids.has(id)) continue;
          const detail = readCompletedEquipmentInspection(row);
          if (detail && decide({ module: 'equipment_ledger', action: 'read', building: detail.buildings, specialty: detail.specialty }).allowed) {
            byId.set(id, detail);
          }
        }
      } catch {
        error = '检修通告暂未核对，已保留维修单原状态';
      }
    }
    return {
      error,
      apply: (history: EquipmentRepairHistory, building: string) => withCompletedEquipmentInspections(history,
        (history.inspectionIds || []).flatMap(id => {
          const detail = byId.get(id);
          return detail && detail.repairId === history.id && detail.buildings.includes(building) ? [detail] : [];
        })),
    };
  }

  private index(
    key: string,
    assets: readonly HistoryLedgerAsset[],
    records: readonly BitableRecordItem[],
  ) {
    if (this.cache?.key !== key) {
      const matches = matchEquipmentRepair(assets, records);
      const items = new Map<string, EquipmentRepairHistory[]>();
      const associationIssues: NonNullable<EquipmentHistoryDevicesState['associationIssues']> = { total: 0, byReason: {} };
      for (const record of records) {
        const association = matches.get(getRecordId(record));
        const { assetIds: ids, issue } = association ?? {};
        if (issue) {
          associationIssues.total += 1;
          associationIssues.byReason[issue] = (associationIssues.byReason[issue] ?? 0) + 1;
        }
        if (!ids?.length) continue;
        const history = mapEquipmentRepair(record);
        for (const id of ids) {
          const list = items.get(id);
          if (list) list.push(history);
          else items.set(id, [history]);
        }
      }
      for (const list of items.values())
        list.sort(
          (a, b) =>
            (b.faultAt || b.startedAt || '').localeCompare(
              a.faultAt || a.startedAt || '',
            ) || b.repairNumber.localeCompare(a.repairNumber),
        );
      this.cache = { key, items, associationIssues };
    }
    return this.cache;
  }
}
