import type { LedgerAsset } from '../../../shared/equipment-ledger.interface';
import { EQUIPMENT_REPAIR_ASSET_BINDING_LIMIT } from '../../../shared/equipment-history.interface';
import type { EquipmentRepairHistory, EquipmentRepairInspection } from '../../../shared/equipment-history.interface';
import {
  extractDisplayText,
  extractDisplayValues,
  extractDateTimeIso,
  getRecordId,
  type BitableRecordItem,
} from '../../common/feishu/bitable-direct-read';
import { normalizeLedgerBuilding } from './equipment-ledger.model';

export type HistoryLedgerAsset = LedgerAsset & { buildingAlias?: string };
export interface RepairAssociation {
  assetId: string | null;
  assetIds?: string[];
  reason: string;
  issue?: string;
}
export const EQUIPMENT_HISTORY_RECORD_ID = /^rec[A-Za-z0-9_]{1,124}$/u;
export const REPAIR_INSPECTION_FIELD = '设备检修关联-L';
export const INSPECTION_REPAIR_FIELD = '维修汇总记录ID-L';

export function equipmentRepairTextCell(value: unknown): string | null {
  if (value == null) return '';
  const parts = Array.isArray(value) ? value : [value];
  let result = '';
  for (const part of parts) {
    if (typeof part === 'string') result += part;
    else if (part && typeof part === 'object' && (part.type === undefined || part.type === 'text') &&
      typeof part.text === 'string' && Object.keys(part).every(key => key === 'text' || key === 'type')) result += part.text;
    else return null;
  }
  return result.trim();
}

export function equipmentRepairText(value: unknown): string {
  return equipmentRepairTextCell(value) ?? extractDisplayText(value, '').trim();
}

export function equipmentRepairAssetIds(value: unknown): string[] | null {
  if (value == null) return [];
  const fragments = Array.isArray(value) ? value : [value];
  const parts: string[] = [];
  for (const fragment of fragments) {
    if (typeof fragment === 'string') {
      parts.push(fragment);
      continue;
    }
    if (!fragment || typeof fragment !== 'object' || Array.isArray(fragment)) return null;
    const part = fragment as { text?: unknown; type?: unknown };
    if (typeof part.text !== 'string' || (part.type !== undefined && part.type !== 'text') ||
        Object.keys(part).some(key => key !== 'text' && key !== 'type')) return null;
    parts.push(part.text);
  }
  // Feishu may split a single text cell into multiple rich-text fragments.
  const cell = parts.join('').trim();
  if (!cell) return [];
  const ids = cell.split(',').map(id => id.trim());
  if (ids.length > EQUIPMENT_REPAIR_ASSET_BINDING_LIMIT || new Set(ids).size !== ids.length ||
      ids.some(id => !EQUIPMENT_HISTORY_RECORD_ID.test(id))) return null;
  return ids.sort();
}

export function equipmentRepairInspectionIds(value: unknown): string[] | null {
  return equipmentRepairAssetIds(value);
}

const text = equipmentRepairText;
const norm = (v: unknown) =>
  text(v)
    .normalize('NFKC')
    .toUpperCase()
    .replace(/[‐‑–—]/gu, '-');
const floor = (v: unknown) =>
  norm(v).match(/^(?:南通)?([A-E])(?:楼|机楼|栋)?$/u)?.[1] || '';
const compound = (v: string) => /[,，、;；\n]|\d+#.*\d+#/u.test(v);

function family(v: unknown): string {
  const n = norm(v);
  if (!n || compound(n)) return '';
  const aliases: [RegExp, string][] = [
    [/^(?:高压|低压)?(?:柴油发电机|柴发)$/u, '柴发'],
    [/^(?:水冷|风冷)?(?:型)?(?:精密)?空调$/u, '空调'],
    [/^(?:水冷)?冷水机组$/u, '冷水机组'],
    [/^(?:铅酸阀控)?蓄电池$/u, '蓄电池'],
    [/^(?:三相)?UPS$/u, 'UPS'],
    [/^(?:HVDC|高压直流)$/u, 'HVDC'],
    [/^(?:高压|低压)?配电柜$/u, '配电柜'],
    [/^(?:开式|闭式)?冷却塔$/u, '冷却塔'],
    [/^(?:冷却泵|冷却水泵)$/u, '冷却泵'],
    [
      /^(?:冷冻泵|冷冻水泵|冷冻一次泵|冷冻二次泵|冷冻一次水泵|冷冻二次水泵)$/u,
      '冷冻泵',
    ],
    [/^(?:开式|闭式)?蓄冷罐$/u, '蓄冷罐'],
    [/^(?:三相)?ATS(?:_|-)?STS$/u, 'ATS/STS'],
    [/^(?:水冷型)?AHU$/u, 'AHU'],
    [/^(?:预作用装置|预作用阀组)$/u, '预作用'],
  ];
  return aliases.find(([pattern]) => pattern.test(n))?.[1] || n;
}
function compatible(a: unknown, b: unknown): boolean {
  if (!family(a) || family(a) !== family(b)) return false;
  return ![
    ['水冷', '风冷'],
    ['高压', '低压'],
    ['开式', '闭式'],
  ].some(
    ([x, y]) =>
      (norm(a).includes(x) && norm(b).includes(y)) ||
      (norm(a).includes(y) && norm(b).includes(x)),
  );
}

function matchConfirmedRepairBindings(
  assets: readonly HistoryLedgerAsset[],
  records: readonly BitableRecordItem[],
): Map<string, RepairAssociation> {
  const byId = new Map<string, HistoryLedgerAsset | null>();
  for (const asset of assets) {
    if (asset.id) byId.set(asset.id, byId.has(asset.id) ? null : asset);
  }
  return new Map(records.map((record) => {
    const fields = record.fields || {};
    const ids = equipmentRepairAssetIds(fields['关联台账记录ID']);
    if (!ids?.length || text(fields['台账关联状态']) !== '已关联') {
      const issue = ids === null ? '关联台账记录ID格式无效' : ids?.length ? '已填设备ID但关联状态未确认' : undefined;
      return [getRecordId(record), { assetId: null, assetIds: [], reason: issue || '关联待确认或未填写台账记录ID', issue }];
    }
    const found = ids.flatMap(id => {
      const asset = byId.get(id);
      // An existing binding to a grouped equipment record belongs to that row, not to invented individual devices.
      return asset && floor(asset.building) && asset.kind === 'detail' && (asset.quantity ?? 0) > 0 ? [id] : [];
    });
    const issue = found.length === ids.length ? undefined : found.length ? '部分关联设备未进入机历'
      : ids.some(id => byId.get(id)) ? '关联对象不是有效的设备明细' : '关联台账记录不存在或不唯一';
    return [getRecordId(record), { assetId: found[0] ?? null, assetIds: found, reason: found.length ? '' : issue!, issue }];
  }));
}

export function matchEquipmentRepair(
  assets: readonly HistoryLedgerAsset[],
  records: readonly BitableRecordItem[],
  requireBinding = true,
): Map<string, RepairAssociation> {
  if (requireBinding) return matchConfirmedRepairBindings(assets, records);
  const index = new Map<string, HistoryLedgerAsset[]>();
  for (const asset of assets) {
    const key = `${floor(asset.building)}|${norm(asset.sourceCode)}`;
    index.set(key, [...(index.get(key) || []), asset]);
  }
  const numbers = new Map<string, number>();
  for (const row of records) {
    const number = text(row.fields?.['维修单号']);
    if (number) numbers.set(number, (numbers.get(number) || 0) + 1);
  }
  const result = new Map<string, RepairAssociation>();
  for (const record of records) {
    const f = record.fields || {};
    const b = floor(f['所属数据中心/楼栋-使用-L']);
    const code = text(f['设备编号-L']);
    const name = text(f['设备名称-L']);
    const candidates = index.get(`${b}|${norm(code)}`) || [];
    const asset = candidates.length === 1 ? candidates[0] : null;
    let reason = '';
    if (!b) reason = '楼栋异常或不属于A–E';
    else if (!code || /^(?:\/|无|未填写|待确认|未知|-|—)$/u.test(norm(code)))
      reason = '缺少完整设备编号';
    else if ((numbers.get(text(f['维修单号'])) || 0) > 1)
      reason = '维修单号重复';
    else if (compound(code) || compound(name))
      reason = '多设备或部件编号需核查';
    else if (norm(code).match(/^([A-E])[-_]/u)?.[1] && norm(code)[0] !== b)
      reason = '设备编号与业务楼栋冲突';
    else if (!candidates.length) reason = '完整编号未命中台账';
    else if (candidates.length > 1) reason = '台账同楼同编号不唯一';
    else if (asset?.kind !== 'detail' || asset.quantity !== 1)
      reason = '集合或非单台条目';
    else if (asset.buildingAlias && floor(asset.buildingAlias) !== b)
      reason = '台账楼栋字段冲突';
    else if (!compatible(name, asset.name))
      reason = '设备名称或类别不能确认一致';
    else {
      const descriptions = norm(f['故障发生现象描述-L']);
      const tags = [
        ...descriptions.matchAll(
          /([A-E])\s*-\s*(\d{3})\s*-\s*(HVDC|UPS|CRAH|CRAC|GPS|TRB|AD|AH|SVG|CWP|SCHWP|PCHWP|CFE|CHL)\s*-\s*(\d+)/gu,
        ),
      ];
      if (tags.some((m) => `${m[1]}-${m[2]}-${m[3]}-${m[4]}` !== norm(code)))
        reason = '故障描述出现其他设备编号';
    }
    result.set(getRecordId(record), {
      assetId: reason ? null : asset!.id,
      reason,
    });
  }
  return result;
}

export function mapEquipmentRepair(
  record: BitableRecordItem,
): EquipmentRepairHistory {
  const f = record.fields || {};
  const status = text(f['流程-L']) || '待确认';
  const startedAt = extractDateTimeIso(f['维修开始时间-L']);
  const rawEnd = extractDateTimeIso(f['维修结束时间（2026）-L']);
  const endedAt = rawEnd && Date.parse(rawEnd) > 0 && (!startedAt || Date.parse(rawEnd) >= Date.parse(startedAt)) ? rawEnd : null;
  const inspectionIds = equipmentRepairInspectionIds(f[REPAIR_INSPECTION_FIELD]);
  return {
    id: getRecordId(record),
    repairNumber: text(f['维修单号']),
    status,
    faultAt: extractDateTimeIso(f['故障发生时间-L']),
    startedAt,
    endedAt,
    fault: text(f['故障发生现象描述-L']),
    cause: text(f['故障维修原因-L']),
    result: text(f['维修进展描述-L']),
    parts: text(f['更换备件名称-L']),
    actions: text(f['后续整改措施-L']),
    ...(endedAt && status !== '维修完成' ? { needsClosure: true } : {}),
    ...(inspectionIds?.length ? { inspectionIds } : {}),
  };
}

export function readCompletedEquipmentInspection(record: BitableRecordItem) {
  const f = record.fields || {};
  const id = getRecordId(record);
  const title = text(f['名称（标题）']);
  const startedAt = extractDateTimeIso(f['实际开始时间']);
  const endedAt = extractDateTimeIso(f['实际结束时间']);
  const buildings = [...new Set(extractDisplayValues(f['楼栋']).flatMap(value =>
    value.split(/[\/+、,，和及\s]+/u).filter(Boolean).map(name => {
      const place = name.normalize('NFKC').toUpperCase();
      return floor(place) ? `${floor(place)}楼` : normalizeLedgerBuilding(place);
    })))];
  if (!EQUIPMENT_HISTORY_RECORD_ID.test(id) || !title || text(f['检修状态']) !== '结束' || !startedAt || !endedAt ||
      Date.parse(startedAt) <= 0 || endedAt < startedAt || !buildings.length || buildings.some(building => !/^[A-E]楼$/u.test(building))) return null;
  const reverse = equipmentRepairInspectionIds(f[INSPECTION_REPAIR_FIELD]);
  return { id, title, startedAt, endedAt, buildings, specialty: extractDisplayValues(f['专业']), repairId: reverse?.length === 1 ? reverse[0] : '' };
}

export function withCompletedEquipmentInspections(history: EquipmentRepairHistory, details: readonly EquipmentRepairInspection[]): EquipmentRepairHistory {
  if (!history.inspectionIds?.length || !details.length) return history;
  const linked = new Set(history.inspectionIds);
  const inspections = [...new Map(details.filter(detail => linked.has(detail.id)).map(({ id, title, startedAt, endedAt }) =>
    [id, { id, title, startedAt, endedAt }])).values()].sort((a, b) => b.endedAt.localeCompare(a.endedAt) || a.id.localeCompare(b.id));
  if (!inspections.length) return history;
  // A notice can prove the work ended, but only the repair workflow can say it was closed.
  const allEnded = inspections.length === linked.size;
  return { ...history, inspections, ...(allEnded && history.status !== '维修完成' ? { needsClosure: true } : {}) };
}
