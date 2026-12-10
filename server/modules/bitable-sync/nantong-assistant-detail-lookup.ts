import { NANTONG_ASSISTANT_BUSINESS_SOURCES } from '../../../shared/nantong-assistant-business-sources';
import type { NantongAssistantBusinessQuery } from '../../../shared/nantong-assistant.interface';

export function assistantDetailDirectory(sourceId: string) {
  const id = sourceId === 'organization-profile-detail' ? 'organization'
    : sourceId === 'equipment-history' ? 'equipment-history-directory' : undefined;
  return id ? NANTONG_ASSISTANT_BUSINESS_SOURCES.find(source => source.id === id) : undefined;
}

type Target = { path: string } | { note: string };
type Row = Record<string, unknown>;
const isRow = (value: unknown): value is Row => typeof value === 'object' && value !== null && !Array.isArray(value);
const normalize = (value: unknown) => typeof value === 'string' ? value.normalize('NFKC').trim().toLowerCase() : '';
const incomplete = { note: '目录尚未完整载入，暂时无法定位唯一记录。' };

/** Both directories are unpaginated. Never infer a unique match from a truncated or stale response. */
export function resolveAssistantDetailTarget(
  sourceId: string, directory: unknown, query: Pick<NantongAssistantBusinessQuery, 'keyword' | 'building'>,
  allowsRow?: (row: Row) => boolean,
): Target {
  if (!assistantDetailDirectory(sourceId)) return { note: '此业务没有按记录查看的入口。' };
  const person = sourceId === 'organization-profile-detail';
  const term = normalize(query.keyword);
  if (!term || term.length > 120 || /[\p{Cc}]/u.test(term))
    return { note: person ? '请提供完整姓名或人员编号。' : '请提供完整的设备名称或设备编号。' };
  if (!isRow(directory)) return incomplete;
  const rows = person ? directory.organizations : directory.devices;
  if (!Array.isArray(rows) || rows.length > 10_000 || directory.stale === true || directory.partial === true ||
      directory.dataIncomplete === true || directory.hasMore === true || directory.has_more === true ||
      Boolean(directory.nextPageToken || directory.page_token) || Number(directory.totalPages) > 1 ||
      (typeof directory.total === 'number' && directory.total !== rows.length) ||
      (!person && directory.status !== 'ready')) return incomplete;
  const building = normalize(query.building);
  const matches: Row[] = [];
  for (const value of rows) {
    if (!isRow(value)) return incomplete;
    const row = person ? value : value.asset;
    if (!isRow(row)) return incomplete;
    if (allowsRow && !allowsRow(row)) continue;
    const id = person ? row.recordId : row.id;
    const publicNames = person ? [row.supervisorText, row.code] : [row.name, row.code, row.sourceCode];
    if (!publicNames.some(name => name !== id && normalize(name) === term)) continue;
    if (building) {
      const places = person && Array.isArray(row.buildingsSpecialties) ? row.buildingsSpecialties : [row.building];
      // The directory may include a site prefix and specialty, e.g. 南通E楼/电气.
      const inBuilding = places.some(place => normalize(place).split(/[^a-z0-9\u4e00-\u9fff]+/u)
        .some(part => part === building || part.replace(/^南通(?:机房)?/u, '') === building));
      if (!inBuilding) continue;
    }
    matches.push(row);
    if (matches.length > 1) return { note: '目录中有多条同名或同编号记录，请补充楼栋或使用唯一编号。' };
  }
  if (!matches.length) return { note: '可见目录中没有精确匹配的记录，请核对完整名称、编号和楼栋。' };
  const id = person ? matches[0].recordId : matches[0].id;
  if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(id)) return incomplete;
  // The path is fixed; its only variable is a validated ID from the authorized directory row.
  return { path: person ? '/api/bitable/organization-person-profile/organization/' + encodeURIComponent(id)
    : '/api/equipment-ledger/history?assetId=' + encodeURIComponent(id) };
}
