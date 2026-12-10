import { Agent, createServer, get, type IncomingMessage } from 'node:http';
import { Duplex, PassThrough } from 'node:stream';
import type { Socket } from 'node:net';
import type { Request } from 'express';
import { BUILDING_ADMIN_BUILDINGS, type AccessPrincipal } from '../../../shared/access-control.interface';
import { businessAuthorizationIdentityKey, businessModuleDefinition, businessModulesForPage, createBusinessPermissionEvaluator, hasBusinessPermissionSomewhere, isProfessionalBusinessPrincipal, isSignedInBusinessPrincipal, personalPermissionPagePaths } from '../../../shared/business-permissions';
import { accessBuildings } from '../../../shared/building-access';
import { classifyBusinessRequest } from '../../../shared/business-request-permission';
import { canReadPage, pageApiBinding } from '../../../shared/page-access';
import { normalizeProfessionalScope, PROFESSIONAL_SPECIALTIES } from '../../../shared/professional-access';
import { NANTONG_ASSISTANT_BUSINESS_SOURCES, type NantongAssistantBusinessSource } from '../../../shared/nantong-assistant-business-sources';
import type { NantongAssistantBusinessQuery, NantongAssistantSourceResult } from '../../../shared/nantong-assistant.interface';
import { FIRST_PARTY_ACCESS_COOKIE_NAME, readAccessCookie } from '../../common/access/unified-access.guard';
import type { UnifiedAccessService } from '../../common/access/unified-access.service';
import { assistantBusinessFieldLabels, formatAssistantBusinessMetric, matchesAssistantStatus, prioritizeAssistantFields,
  projectAssistantBusinessDetails } from './nantong-assistant-display-fields';
import { assistantDetailDirectory, resolveAssistantDetailTarget } from './nantong-assistant-detail-lookup';

interface GuardIdentity {
  accessPrincipalFingerprint?: string;
  accessPrincipal?: AccessPrincipal;
}
export interface AssistantBusinessReadResult {
  text: string;
  source: NantongAssistantSourceResult;
}
type Source = NantongAssistantBusinessSource;
type Query = NantongAssistantBusinessQuery;
type ObjectRow = Record<string, unknown>;
const maxBytes = 2 * 1024 * 1024;
const maxDisplay = 12;
const isObject = (v: unknown): v is ObjectRow => v !== null && typeof v === 'object' && !Array.isArray(v);
const unavailable = () => new Error('业务数据读取未完成');

function validIdentity(session: GuardIdentity, cookie: string, access: UnifiedAccessService) {
  if (!access.isAccessControlEnabled() || !isSignedInBusinessPrincipal(session.accessPrincipal) ||
      !session.accessPrincipalFingerprint || session.accessPrincipalFingerprint === access.getUnrestrictedPrincipalFingerprint()) return false;
  const selected = readAccessCookie(cookie, access);
  if (!selected.value || selected.diagnostic) return false;
  const actual = access.readSessionIdentity(selected.value);
  return actual.principalFingerprint === session.accessPrincipalFingerprint && isSignedInBusinessPrincipal(actual.principal) &&
    businessAuthorizationIdentityKey(actual.principal) === businessAuthorizationIdentityKey(session.accessPrincipal);
}

export function hasVerifiedAssistantIdentity(request: Request & GuardIdentity, access: UnifiedAccessService): boolean {
  return validIdentity(request, request.headers?.cookie || '', access);
}

/** Catalog visibility is necessary, not sufficient. The original guarded GET still authorizes every read. */
export function assistantSourceAuthorizer(request: Request & GuardIdentity, access: UnifiedAccessService): (source: Source) => boolean {
  if (!hasVerifiedAssistantIdentity(request, access)) return () => false;
  const principal = request.accessPrincipal!;
  const inherited = access.pagePermissions(principal.role, principal.accountId, principal.authorizationVersion);
  const pages = personalPermissionPagePaths(principal, inherited.paths);
  return source => {
    if (!source.read) return false;
    const target = source.read.path.replace(/:year\b/g, '2026').replace(/:[\w-]+/g, '1');
    if (!readRouteMatches(target, source)) return false;
    if (principal.role === 'admin') return true;
    const definition = businessModuleDefinition(source.module);
    const context = { module: source.module, action: 'read' as const };
    const canReadModule = hasBusinessPermissionSomewhere(principal, context);
    const canReadSourcePage = [definition.page, source.pagePath, ...(pageApiBinding(target)?.pages ?? [])]
      .some(page => canReadPage(principal.role, page.split('?')[0], pages));
    if (target === '/api/attendance/corrections') {
      return !principal.impersonation && principal.role !== 'guest' && !!principal.accountId &&
        (canReadSourcePage || !inherited.configured);
    }
    if (principal.role === 'site_member' && source.pagePath === '/risk-inspection-dashboard/cross') {
      return pages.includes(source.pagePath);
    }
    if (principal.effectiveAuthorization || isProfessionalBusinessPrincipal(principal) ||
        ['organization_profile','personnel_profile','personnel_time_insights','schedule_diagnostics','file_publication_table'].includes(source.module)) {
      return canReadModule && canReadSourcePage;
    }
    // Legacy explicit page grants can stand for a module only when that page uniquely identifies it.
    return canReadSourcePage && (canReadModule || inherited.configured &&
      businessModulesForPage(definition.page).length === 1 && canReadPage(principal.role, definition.page, pages));
  };
}

function readRouteMatches(path: string, source: Source): boolean {
  const route = classifyBusinessRequest(path, 'GET');
  return route.kind === 'business' && route.declared &&
    route.permission?.action === 'read' && route.permission.module === source.module &&
    (route.permissions ?? []).every(permission => permission.action === 'read') &&
    (route.candidatePermissions ?? []).every(permission => permission.action === 'read');
}

function sessionHeaders(request: Request, access: UnifiedAccessService): Record<string, string> {
  const names = new Set([access.cookieName, FIRST_PARTY_ACCESS_COOKIE_NAME, 'suda-csrf-token', '__Host-suda-csrf-token']);
  const cookies = (request.headers.cookie || '').split(';').map(part => part.trim()).filter(part => {
    const sep = part.indexOf('=');
    return sep > 0 && names.has(part.slice(0, sep));
  }).join('; ');
  const csrf = request.headers['x-suda-csrf-token'];
  return { accept: 'application/json', cookie: cookies, ...(typeof csrf === 'string' ? { 'x-suda-csrf-token': csrf } : {}) };
}

// Both ends of the HTTP connection are in-memory streams. The kernel never
// opens a listener or resolves a host. Express and Nest see a new raw GET
// and populate its identity themselves, including the route permission context.
function appGet(path: string, parent: Request, headers: Record<string, string>): Promise<{
  status: number; body?: unknown; guarded?: GuardIdentity;
}> {
  const requestBytes = new PassThrough();
  const responseBytes = new PassThrough();
  const client = Duplex.from({writable:requestBytes, readable:responseBytes});
  const backend = Duplex.from({writable:responseBytes, readable:requestBytes});
  for (const side of [client, backend]) {
    Object.assign(side, {
      remoteAddress: parent.socket.remoteAddress,
      encrypted: Boolean((parent.socket as Socket & { encrypted?: boolean }).encrypted),
      setTimeout() { return side; }, setNoDelay() { return side; }, setKeepAlive() { return side; },
      destroySoon() { side.end(); },
    });
  }
  let guarded: (IncomingMessage & GuardIdentity) | undefined;
  const server = createServer((req, res) => {
    guarded = req;
    try { parent.app(req, res); } catch { res.destroy(); }
  });
  server.emit('connection', backend);
  const agent = new Agent({ keepAlive: false });
  agent.createConnection = () => client as Socket;
  return new Promise<{ status: number; body?: unknown; guarded?: GuardIdentity }>((resolve, reject) => {
    const req = get({ hostname: 'in-memory.invalid', path, headers, agent }, res => {
      const status = res.statusCode ?? 500;
      res.once('error', reject);
      // Redirects, HTML, file downloads and upstream error bodies are never followed or shown.
      if (status !== 200) { resolve({ status, guarded }); return; }
      if (!/^application\/json\b/i.test(String(res.headers['content-type'])) || res.headers['content-encoding'] ||
          Number(res.headers['content-length'] || 0) > maxBytes) { reject(unavailable()); return; }
      const chunks: Buffer[] = [];
      let length = 0;
      res.on('data', (chunk: Buffer) => {
        length += chunk.length;
        if (length > maxBytes) { req.destroy(); reject(unavailable()); return; }
        chunks.push(chunk);
      });
      res.on('end', () => {
        try { resolve({ status, guarded, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) }); }
        catch { reject(unavailable()); }
      });
    });
    req.once('error', reject);
    const timer = setTimeout(() => req.destroy(unavailable()), 6000);
    req.on('close', () => clearTimeout(timer));
  }).finally(() => { agent.destroy(); client.destroy(); backend.destroy(); });
}

const codes = ['sku', 'requestCode', 'orderNo', 'purchaseNo', 'materialCode', 'equipmentCode', 'deviceCode', 'assetCode',
  'toolCode', 'changeNo', 'eventNo', 'planCode', 'code', 'number', 'serial', 'sourceCode', 'inventorySku', '物品类别号', '采购单号', '设备编号', '工单编号'];
const buildings = ['building', 'buildingName', 'buildingText', 'buildings', 'participantBuildings', 'sourceBuilding', 'destinationBuilding', 'area', '楼栋', '机楼'];
const resolvedBuildings = (row: ObjectRow) => [...new Set(buildings.flatMap(key => {
  const value = valueText(row[key]).normalize('NFKC');
  return [...value.matchAll(/([ABCDEH])\s*[楼栋]|110\s*(?:kV)?\s*(?:变电)?站/gi)]
    .map(match => match[1] ? match[1].toUpperCase() + '楼' : '110站');
}))];

function rowScope(source: Source, principal: AccessPrincipal) {
  // Participant-owned corrections and the personal cross-inspection handler filter with a stronger identity than a building label.
  if (principal.role === 'admin' || source.id === 'attendance-corrections' ||
      principal.role === 'site_member' && source.pagePath === '/risk-inspection-dashboard/cross') return undefined;
  const nativeBuildings = accessBuildings({ ...principal, permissionContext: { module: source.module, action: 'read' } });
  const definition = businessModuleDefinition(source.module);
  if (!definition.scoped) return nativeBuildings
    ? (row: ObjectRow) => { const values = resolvedBuildings(row); return values.length > 0 && values.every(value => nativeBuildings.some(building => building === value)); }
    : undefined;
  if (!nativeBuildings && !principal.effectiveAuthorization &&
      !isProfessionalBusinessPrincipal({ ...principal, permissionContext: { module: source.module, action: 'read' } })) return undefined;
  const policy = createBusinessPermissionEvaluator(principal);
  const context = { module: source.module, action: 'read' as const };
  const everySpecialty = (building: typeof BUILDING_ADMIN_BUILDINGS[number]) =>
    PROFESSIONAL_SPECIALTIES.every(specialty => policy({ ...context, building, specialty }).allowed);
  if (BUILDING_ADMIN_BUILDINGS.every(everySpecialty) && (!nativeBuildings || principal.effectiveAuthorization)) return undefined;
  return (row: ObjectRow) => {
    const rowPlaces = resolvedBuildings(row);
    const sourceSpecialties = ['specialty','specialties','discipline','professional','profession','专业','所属专业'].flatMap(key => valueText(row[key]).split(/[、,，;；/\s]+/)).filter(Boolean);
    const specialties = normalizeProfessionalScope(sourceSpecialties);
    const identified = specialties.length > 0 && sourceSpecialties.every(value => normalizeProfessionalScope(value).length === 1);
    return rowPlaces.length > 0 && rowPlaces.every(place => {
      const building = BUILDING_ADMIN_BUILDINGS.find(value => value === place);
      if (!building) return false;
      return identified
        ? specialties.every(specialty => policy({ ...context, building, specialty }).allowed)
        : everySpecialty(building);
    });
  };
}
const dates = ['date', 'scheduleDate', 'dutyDate', 'businessDate', 'occurredAt', 'requestDate', 'trainingDate', 'startDate', 'startTime', 'startAt',
  'plannedDate', 'inspectionDate', 'faultAt', 'startedAt', 'workDate', 'month', '日期', '排班日期', '业务日期'];
const labels: Record<string, string> = {
  ...assistantBusinessFieldLabels,
  sku: '物品类别号', requestCode: '采购单号', code: '编号', number: '编号', orderNo: '单号', purchaseNo: '采购单号',
  materialCode: '物料编号', equipmentCode: '设备编号', deviceCode: '设备编号', assetCode: '资产编号', toolCode: '工具编号',
  changeNo: '变更编号', eventNo: '事件编号', planCode: '计划编号',
  title: '名称', name: '名称', itemName: '物品', materialName: '物料', equipmentName: '设备', deviceName: '设备',
  courseName: '课程', courseTitle: '课程', planName: '计划', taskName: '任务', toolName: '工具', specification: '规格',
  building: '楼栋', buildingName: '楼栋', buildings: '楼栋', sourceBuilding: '来源楼栋', destinationBuilding: '去向楼栋',
  area: '区域', specialty: '专业', shift: '班次', shiftName: '班次', shiftType: '班次', category: '类别',
  statusLabel: '状态', status: '状态', currentStatus: '当前状态', inspectionStatus: '排查状态', stage: '阶段',
  quantity: '数量', unit: '单位', count: '数量', balance: '余量', remaining: '剩余', progress: '进度', rate: '比例',
  date: '日期', scheduleDate: '排班日期', businessDate: '业务日期', occurredAt: '发生时间', requestDate: '申请日期',
  month: '月份', trainingDate: '培训日期', startDate: '开始日期', startTime: '开始时间', endTime: '结束时间',
  plannedDate: '计划日期', inspectionDate: '排查日期', level: '等级', purchaseMethod: '采购方式',
  requester: '申请人', purchaser: '采购人', applicant: '申请人', operator: '经办人', employeeName: '姓名',
  staffName: '人员', actualStaff: '实际值班', dutyStaff: '值班人员', substituteStaff: '替班人员',
  total: '总数', totalRequests: '采购总数', inventoryLines: '库存记录', totalQuantity: '总数量', completed: '完成',
  completedCount: '完成数', pending: '待处理', pendingCount: '待处理数', totalCount: '总数',
};
const knownChineseFields = new Set(['名称','物品名称','设备名称','工单名称','采购单号','设备编号','工单编号','物品类别号',
  '楼栋','机楼','类别','状态','数量','计数单位','日期','业务日期','排班日期','班次','专业','采购方式']);
function safeValue(input: unknown): string {
  if (typeof input === 'number') return Number.isFinite(input) ? String(input) : '';
  if (typeof input !== 'string' || !input.trim() || /(?:[a-z][a-z0-9+.-]*:\/\/|www\.|(?:bearer|password|api[-_ ]?key|secret|token|密码|密钥|令牌)\s*[:= ]|\b(?:sk-|ou_|oc_|cli_|file_|eyJ)[A-Za-z0-9_-]+|[\w.+-]+@[\w.-]+\.[a-z]{2,}|(?<!\d)1[3-9]\d[\s-]?\d{4}[\s-]?\d{4}(?!\d)|\d{17}[\dXx]|[A-Za-z0-9_.-]{42,})/i.test(input)) return '';
  return input.trim().replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, ' ')
    .replace(/[<>\[\]`*|]/g, '').slice(0, 96);
}
function valueText(value: unknown): string {
  if (!Array.isArray(value)) return safeValue(value);
  return value.slice(0, 12).map(item => safeValue(isObject(item) ? item.name ?? item.text : item)).filter(Boolean).join('、');
}
function fieldPairs(row: ObjectRow): [string, string][] {
  const entries: [string, string][] = [];
  for (const key of Object.keys(row)) {
    if (!Object.hasOwn(labels, key) && !knownChineseFields.has(key)) continue;
    const value = formatAssistantBusinessMetric(key, row[key]) ?? valueText(row[key]);
    if (value) entries.push([key, value]);
  }
  return entries;
}
function at(value: unknown, path?: string): unknown {
  if (!path) return undefined;
  if (path === '$') return value;
  for (const key of path.split('.')) {
    if (!isObject(value) || !Object.hasOwn(value, key) || ['__proto__', 'constructor', 'prototype'].includes(key)) return undefined;
    value = value[key];
  }
  return value;
}
function unwrapResponse(raw: unknown) {
  if (isObject(raw) && raw.success === false) throw unavailable();
  return isObject(raw) && raw.success === true && Object.hasOwn(raw, 'data') ? raw.data : raw;
}
function formatResult(source: Source, query: Query, actual: Map<string,string>, raw: unknown, detail: boolean, scope?: (row: ObjectRow) => boolean) {
  const schema = source.read!.result;
  let data = unwrapResponse(raw);
  if (source.id === 'attendance-corrections' && isObject(data) && Array.isArray(data.records)) {
    const statuses: Record<string, string> = {
      validating: '校验中', pending: '待审批', processing: '处理中', approved_sync: '已审批，考勤同步中',
      completed: '已完成', rejected: '已驳回', cancelled: '已撤回', review: '待核对', invalid: '未提交',
    };
    data = {records: data.records.filter(isObject).map(({applicantName, workDate, pointLabel, expectedAt, actualAt, status, statusLabel}) =>
      ({applicantName, workDate, pointLabel, expectedAt, actualAt, status: typeof status === 'string' ? statuses[status] ?? status : undefined, statusLabel}))};
  }
  data = projectAssistantBusinessDetails(data, source.id) ?? data;
  if (!isObject(data) && !Array.isArray(data)) throw unavailable();
  if (isObject(data) && [data.status, data.sourceStatus].some(v => ['error','unavailable','loading'].includes(String(v)))) throw unavailable();
  if (actual.has('month') && isObject(data) && typeof data.month === 'string' && data.month !== actual.get('month')) {
    const note = '接口回读月份与查询月份不一致。';
    return {text: note, notes:[note]};
  }
  const lists = schema.rows.map(key => at(data, key)).filter(Array.isArray);
  const repairStats = source.id === 'equipment-repair-status' && !query.keyword && !query.date && !query.month && !query.start && !query.end && !query.year;
  // This specific endpoint deduplicates repair IDs after applying the original user's asset permission in the service.
  const summary = repairStats && query.building ? at(data, 'repairCounts.byBuilding.' + query.building) : at(data, schema.summary);
  if (!lists.length && !isObject(summary)) throw unavailable();
  const items: ObjectRow[] = [];
  let count = 0;
  for (const list of new Set(lists)) {
    count += list.length;
    for (const row of list) {
      if (isObject(row)) items.push(['equipment-history-directory','equipment-repair-status'].includes(source.id) && isObject(row.asset) ? {...row.asset, ...row} : row);
    }
  }
  const total = scope ? undefined : at(data, schema.total);
  const more = scope ? undefined : at(data, schema.more);
  const range: string[] = [];
  const notes: string[] = [];
  if (scope) notes.push(repairStats ? '明细仅列出已核实范围，维修单统计按当前来源权限去重' :
    '只列出已核实权限范围的记录，不提供来源全量统计');
  const reportedRange = at(data, 'range');
  if (actual.has('start') && actual.has('end')) {
    const value = isObject(reportedRange) ? reportedRange : {};
    const start = value.start ?? value.startDate ?? value.from;
    const end = value.end ?? value.endDate ?? value.through;
    if (start !== undefined && start !== actual.get('start') || end !== undefined && end !== actual.get('end')) {
      const note = '接口实际返回的日期区间与查询区间不一致。';
      return {text: note, notes:[note]};
    }
    if (start === undefined || end === undefined) notes.push('已按所选区间请求，来源未回传完整起止日期');
  }
  if (lists.length < schema.rows.length) notes.push('部分约定的数据集合未返回');
  const bounds = [['start','开始'],['end','结束'],['date','日期'],['year','年'],['monthNumber','月'],['month','月份'],['building','楼栋'],['keyword','检索']] as const;
  for (const [key, label] of bounds) if (actual.has(key)) range.push(label + ' ' + actual.get(key));
  const exactCode = Boolean(query.keyword && /^(?=[\w-]*\d)(?=[\w-]*[A-Za-z])[A-Za-z0-9][A-Za-z0-9_-]{1,64}$/.test(query.keyword));
  const localKeyword = Boolean(!detail && query.keyword && (!actual.has('keyword') || exactCode));
  const localBuilding = Boolean(!detail && query.building);
  const serverRange = actual.has('start') && actual.has('end');
  const serverMonth = actual.has('month') || actual.has('year') && actual.has('monthNumber');
  const requestedPeriod = query.date ? 'date' : query.start || query.end ? 'range' : query.month ? 'month' : query.year ? 'year' : '';
  let localDate = !serverRange && (requestedPeriod === 'date' && !actual.has('date') ||
    requestedPeriod === 'range' || requestedPeriod === 'month' && !serverMonth || requestedPeriod === 'year' && !actual.has('year') && !serverMonth);
  if (['inventory-ledger','equipment-ledger'].includes(source.id) && requestedPeriod) {
    const today = new Date(Date.now() + 8 * 3600_000).toISOString().slice(0,10);
    if (query.date !== today) {
      const note = '该台账接口仅提供当前快照，无法核对所选历史或未来日期的台账。';
      return { text: note, notes:[note] };
    }
    range.push('当前台账快照 ' + today);
    localDate = false;
  }
  if (localKeyword) range.push((exactCode ? '编号精确匹配 ' : '明细检索 ') + query.keyword);
  if (query.status) range.push('状态 ' + query.status);
  if (localBuilding && !actual.has('building')) range.push('明细楼栋 ' + query.building);
  if (localDate) range.push('明细业务日期 ' + (query.date || [query.start, query.end].filter(Boolean).join(' 至 ') || query.month || query.year));
  if (query.year && !query.month && !query.date && !query.start && !query.end &&
      (actual.has('month') || actual.has('monthNumber') || actual.has('date'))) notes.push('所选接口仅核对了指定年份内的部分日期');
  if (actual.has('date') && (query.month || query.start || query.end) && !query.date) notes.push('所选接口仅返回该时段内的一天');
  if (query.start && query.end && query.start.slice(0, 7) !== query.end.slice(0, 7) &&
      (actual.has('month') || actual.has('monthNumber')) && !actual.has('end')) notes.push('跨月范围仅核对了首月');
  const local = localKeyword || localBuilding || localDate || Boolean(query.status && !repairStats);
  let missingFilterData = false;
  let wrongServerBuilding = false;
  const matches = items.filter(row => {
    if (scope && !scope(row)) return false;
    if (localBuilding) {
      const values = resolvedBuildings(row);
      if (!values.length) missingFilterData = true;
      if (!values.includes(query.building!)) {
        if (actual.has('building')) wrongServerBuilding = true;
        return false;
      }
    }
    if (localDate) {
      const sourceDates = source.id === 'purchase-orders' ? ['createdAt'] : dates;
      const day = sourceDates.map(key => businessDay(row[key])).find(Boolean);
      if (!day || day.length === 7 && (query.start || query.end || query.date)) { missingFilterData = true; return false; }
      if (query.date && day !== query.date || query.month && !day.startsWith(query.month) || query.year && !day.startsWith(String(query.year)) ||
          query.start && day < query.start || query.end && day > query.end) return false;
    }
    if (query.status && !repairStats) {
      const match = matchesAssistantStatus(source.id, query.status, row);
      if (match === undefined) missingFilterData = true;
      if (!match) return false;
    }
    if (localKeyword) {
      const wanted = query.keyword!.trim().toLowerCase();
      if (exactCode) {
        const identifiers = codes.map(key => valueText(row[key]).toLowerCase()).filter(Boolean);
        if (!identifiers.length) missingFilterData = true;
        return identifiers.includes(wanted);
      }
      return fieldPairs(row).some(([,v]) => v.toLowerCase().includes(wanted));
    }
    return true;
  });
  if (missingFilterData) notes.push('部分记录缺少可核对的筛选字段');
  if (wrongServerBuilding) notes.push('接口返回的楼栋与查询条件未完全对应，仅列出已核实的匹配记录');
  if (!lists.length && local) notes.push('此接口仅提供汇总，无法核对此筛选');
  if (items.length < count) notes.push('部分记录缺少结构化明细');
  if (isObject(data) && (data.dataIncomplete === true || data.partial === true || data.stale === true || data.refreshPending === true ||
      [data.status, data.sourceStatus, data.refreshState, at(data,'sourceSync.state')]
        .some(v => ['stale','partial','refreshing','error','loading','unavailable'].includes(String(v))))) notes.push('来源标记为不完整或非最新数据');
  const lines = [range.length ? range.join('，') : '接口默认范围'];
  const updated = isObject(data) && (data.sourceUpdatedAt || data.syncedAt || data.updatedAt);
  if (typeof updated === 'string' && /^\d{4}-\d\d-\d\d(?:[ T][\d:.+Z-]+)?$/i.test(updated) && businessDay(updated)) lines.push('来源更新时间 ' + updated);
  let displayed = matches;
  if (lists.length) {
    const returned = scope || localBuilding && (!actual.has('building') || wrongServerBuilding) ? '' :
      (lists.length > 1 ? '接口各集合合计返回 ' : '接口返回 ') + count + ' 条';
    const matched = local || scope ? `本次筛选匹配 ${matches.length} 条` : '';
    const scopeVerified = !query.status && !localKeyword && !localDate && !wrongServerBuilding &&
      (!localBuilding || actual.has('building') && items.length > 0 && items.length === count);
    const reported = scopeVerified && typeof total === 'number' && Number.isSafeInteger(total) && total >= 0 && total !== count ?
      `接口报告总数 ${total} 条` : '';
    lines.push([returned, matched, reported].filter(Boolean).join('，'));
    const wantedPage = query.page ?? 1;
    if (actual.has('page')) {
      // Native APIs paginate the source before applying any extra assistant filters.
      const pageMeta = isObject(data) && isObject(data.page) ? data.page : data;
      const size = positiveInt(at(pageMeta,'pageSize')) ?? Math.max(maxDisplay,count);
      const knownPages = scope || wrongServerBuilding ? undefined : positiveInt(at(pageMeta,'totalPages')) ??
        (typeof total === 'number' && Number.isSafeInteger(total) && total >= 0 ? Math.max(1,Math.ceil(total/size)) : undefined);
      const reportedPage = positiveInt(at(pageMeta,'page'));
      if (reportedPage && reportedPage !== wantedPage || knownPages && wantedPage > knownPages) {
        const note = knownPages && wantedPage > knownPages ? `第 ${wantedPage} 页超出范围，末页为第 ${knownPages} 页。` :
          '接口回读页码与请求不一致。';
        return {text:note,notes:[note]};
      }
      if (count > 100 || count > size) throw unavailable();
      const canContinue = !scope && (knownPages ? wantedPage < knownPages : more === true || more !== false && count === size);
      const moreThanThisPage = wantedPage > 1 || canContinue;
      lines.push(`来源第 ${wantedPage} 页` + (knownPages ? ` / 共 ${knownPages} 页` : '') +
        (canContinue ? '，可查询下一页。' : '。'));
      if (moreThanThisPage || !knownPages && more !== false) {
        notes.push('仅核对当前返回页' + (local ? '，全源匹配数未核对' : ''));
      }
    } else {
      const pages = Math.max(1,Math.ceil(matches.length/maxDisplay));
      if (wantedPage > pages) {
        const note = `第 ${wantedPage} 页超出范围，末页为第 ${pages} 页。`;
        return {text:note,notes:[note]};
      }
      displayed = matches.slice((wantedPage-1)*maxDisplay,wantedPage*maxDisplay);
      lines.push(`筛选结果第 ${wantedPage} 页 / 共 ${pages} 页` + (wantedPage < pages ? '，可查询下一页。' : '。'));
      if (pages > 1) notes.push('本页展示 ' + displayed.length + ' 条');
      if (more === true || typeof total === 'number' && total > count) notes.push('当前接口未返回全部记录');
    }
  }
  if (isObject(summary) && (repairStats || !scope && !local)) {
    const values = prioritizeAssistantFields(fieldPairs(summary), query.question, labels);
    if (values.length) lines.push(values.slice(0,10).map(([k,v]) =>
      (repairStats && k === 'pending' ? '待维修' : labels[k] ?? k) + ' ' + v).join('，').slice(0,720));
    else if (!lists.length) notes.push('无可安全展示的汇总字段');
  }
  const perRow = Math.min(1200,Math.floor((3600 - lines.join('\n').length - displayed.length) / Math.max(1,displayed.length)));
  let shortened = false;
  for (const row of displayed) {
    const values = prioritizeAssistantFields(fieldPairs(row), query.question, labels);
    if (values.length) {
      const line = values.slice(0, 12).map(([k,v]) => (labels[k] ?? k) + ' ' + v).join('，');
      shortened ||= line.length > perRow;
      lines.push(line.length > perRow ? line.slice(0,Math.max(1,perRow-1)) + '…' : line);
    }
    else if (!notes.includes('部分明细没有可展示字段')) notes.push('部分明细没有可展示字段');
  }
  const text = lines.join('\n');
  if (shortened || text.length > 3600) notes.push('已截短展示字段');
  return { text: text.slice(0, 3600), notes };
}
function positiveInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

// A timestamp with an explicit offset is an instant. Offset-free business
// dates are already in the page's time zone and must not use the host locale.
function businessDay(value: unknown): string {
  if (typeof value === 'string') {
    const date = value.trim();
    if (/^\d{4}-(?:0[1-9]|1[0-2])$/.test(date)) return date;
    if (!/T.*(?:Z|[+-]\d\d:?\d\d)$/i.test(date)) {
      const match = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:$|[ T])/.exec(date);
      if (!match) return '';
      const day = [match[1], match[2].padStart(2,'0'), match[3].padStart(2,'0')].join('-');
      return validDay(day) ? day : '';
    }
    value = Date.parse(date);
  }
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 8e15) return '';
  return new Date(value + 8 * 3600_000).toISOString().slice(0,10);
}

function validDay(value: string) {
  return /^\d{4}-\d{2}-\d{2}$/.test(value) && Number.isFinite(Date.parse(value)) &&
    new Date(value).toISOString().slice(0, 10) === value;
}

function requestTarget(source: Source, query: Query) {
  const read = source.read!;
  const today = new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10);
  const month = query.month ?? query.date?.slice(0, 7) ?? query.start?.slice(0, 7) ?? query.end?.slice(0, 7) ??
    (query.year === undefined ? today.slice(0, 7) : query.year + '-01');
  if ([query.building, query.keyword, query.status].some(value => value !== undefined &&
    (typeof value !== 'string' || !value || safeValue(value) !== value.trim()))) throw unavailable();
  if (!/^\d{4}-(?:0[1-9]|1[0-2])$/.test(month) || [query.start, query.end, query.date].some(v => v && !validDay(v)) ||
      query.start && query.end && query.start > query.end || query.year !== undefined && (!Number.isInteger(query.year) || query.year < 1900 || query.year > 2200) ||
      query.page !== undefined && (!Number.isInteger(query.page) || query.page < 1 || query.page > 10000)) throw unavailable();
  const lastDay = new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5)), 0)).toISOString().slice(0, 10);
  const yearOnly = query.year !== undefined && !query.month && !query.date && !query.start && !query.end;
  const values = {
    month, monthNumber: String(Number(month.slice(5))), year: String(query.year ?? Number(month.slice(0, 4))),
    date: query.date ?? query.start ?? query.end ?? (query.month || query.year ? month + '-01' : today),
    start: query.start ?? query.date ?? (yearOnly ? query.year + '-01-01' : month + '-01'),
    end: query.end ?? query.date ?? (yearOnly ? query.year + '-12-31' : lastDay),
    building: query.building, keyword: query.keyword, page: String(query.page ?? 1), pageSize: String(maxDisplay),
  };
  let path = read.path;
  const params = new URLSearchParams();
  const actual = new Map<string, string>();
  for (const [key, value] of Object.entries(read.defaults ?? {})) params.set(key, String(value));
  for (const [semantic, name] of Object.entries(read.params)) {
    const value = values[semantic as keyof typeof values];
    if (!value || !name) continue;
    if (value.length > 100 || /[\u0000-\u001f]/.test(value)) throw unavailable();
    if (path.split('/').includes(':' + name)) {
      if (!/^[\d-]+$/.test(value)) throw unavailable();
      path = path.split('/').map(segment => segment === ':' + name ? value : segment).join('/');
    } else params.set(name, value);
    actual.set(semantic, value);
  }
  if (!/^\/api\/[\w-]+(?:\/[\w-]+)*$/.test(path) || /\/nantong-assistant(?:\/|$)/.test(path)) throw unavailable();
  const encoded = params.toString();
  return { path: path + (encoded ? '?' + encoded : ''), actual };
}

export async function readAssistantBusinessSource(source: Source, query: Query, request: Request & GuardIdentity,
    access: UnifiedAccessService): Promise<AssistantBusinessReadResult> {
  const registered = NANTONG_ASSISTANT_BUSINESS_SOURCES.find(entry => entry.id === source?.id);
  const result = (status: NantongAssistantSourceResult['status'], text: string, note?: string): AssistantBusinessReadResult => ({
    text, source: { id: registered?.id ?? 'unknown', title: registered?.title ?? '业务数据', pagePath: registered?.pagePath ?? '/',
      status, readAt: new Date().toISOString(), ...(note && {note}) },
  });
  const denied = () => result('denied', '当前登录身份无法读取此项业务数据。');
  if (!registered?.read) return result('unavailable', registered?.reason || '此项业务数据暂无可用的只读接口。');
  try {
    const headers = sessionHeaders(request, access);
    if (!assistantSourceAuthorizer(request, access)(registered)) return denied();
    const callerKey = businessAuthorizationIdentityKey(request.accessPrincipal!);
    const scope = rowScope(registered, request.accessPrincipal!);
    if (query.building && scope && !scope({ building: query.building })) {
      // A scoped professional may have a grant for this building and specific specialties only.
      if (!PROFESSIONAL_SPECIALTIES.some(specialty => scope({ building: query.building, specialty }))) return denied();
    }
    const prefix = (process.env.CLIENT_BASE_PATH || '').trim().replace(/^\/+|\/+$/g, '');
    if (prefix && !/^[\w-]+(?:\/[\w-]+)*$/.test(prefix)) throw unavailable();
    const forbidden = Symbol('denied');
    async function authorizedGet(path:string) {
      const {status, body, guarded} = await appGet((prefix ? '/' + prefix : '') + path, request, headers);
      if (status === 401 || status === 403) return forbidden;
      if (status !== 200) throw unavailable();
      if (!guarded?.accessPrincipal || guarded.accessPrincipalFingerprint !== request.accessPrincipalFingerprint ||
          businessAuthorizationIdentityKey(guarded.accessPrincipal) !== callerKey ||
          !validIdentity(guarded, headers.cookie, access)) return forbidden;
      return body;
    }
    const directory = assistantDetailDirectory(registered.id);
    let path: string;
    let actual: Map<string,string>;
    if (directory) {
      const lookup = requestTarget(directory, query);
      const rawDirectory = await authorizedGet(lookup.path);
      if (rawDirectory === forbidden) return denied();
      const target = resolveAssistantDetailTarget(registered.id, unwrapResponse(rawDirectory), query, scope);
      if ('note' in target) return result('partial', target.note, target.note);
      const pattern = registered.id === 'equipment-history' ? /^\/api\/equipment-ledger\/history\?assetId=[\w-]{1,128}$/ :
        /^\/api\/bitable\/organization-person-profile\/organization\/[\w-]{1,128}$/;
      if (!pattern.test(target.path)) throw unavailable();
      path = target.path;
      actual = new Map([['keyword',query.keyword!], ...(query.building ? [['building',query.building] as [string,string]] : [])]);
    } else ({ path, actual } = requestTarget(registered, query));
    if (!readRouteMatches(path, registered)) return denied();
    const body = await authorizedGet(path);
    if (body === forbidden) return denied();
    if (directory) {
      const detail = unwrapResponse(body);
      const expected = registered.id === 'equipment-history' ? path.split('assetId=')[1] : path.split('/').at(-1);
      const returnedId = registered.id === 'equipment-history' ? at(detail,'assetId') : at(detail,'profile.recordId');
      if (!expected || returnedId !== expected) throw unavailable();
    }
    // Child rows do not repeat their parent asset's building. The verified directory row and
    // returned parent ID above establish their scope before they can be formatted.
    const { text, notes } = formatResult(registered, query, actual, body, Boolean(directory), directory ? undefined : scope);
    return result(notes.length ? 'partial' : 'ok', text, notes.length ? notes.join('；') : undefined);
  } catch {
    return result('unavailable', '业务接口未返回可核对的数据。');
  }
}
