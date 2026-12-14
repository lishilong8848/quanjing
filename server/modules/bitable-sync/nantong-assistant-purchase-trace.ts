import { NANTONG_ASSISTANT_BUSINESS_SOURCES } from '../../../shared/nantong-assistant-business-sources';
import type {
  NantongAssistantBusinessQuery as Query,
  NantongAssistantChatResponse,
  NantongAssistantSourceResult,
} from '../../../shared/nantong-assistant.interface';
import { purchaseOriginKey } from '../inventory-management/inventory-management.mapper';
import { type AuthorizedAssistantData, safeValue } from './nantong-assistant-business-reader';
import { matchesAssistantStatus } from './nantong-assistant-display-fields';

type Row = Record<string, unknown>;
type AuthorizedRead = (sourceId: string, query: Query) =>
  Promise<Pick<AuthorizedAssistantData, 'data' | 'scope'> | { note: string } | null>;
type Source = 'purchase-orders' | 'purchase-inbounds' | 'inventory-inbound' | 'inventory-outbound' | 'inventory-ledger';
type Page = { rows: Row[]; partial: boolean; issue?: string };
const pageSize = 3;
const isRow = (value: unknown): value is Row => !!value && typeof value === 'object' && !Array.isArray(value);
const code = (value: unknown) => typeof value === 'string' ? value.normalize('NFKC').trim().toUpperCase() : '';
const buildingOf = (row: Row) => code(row.building).match(/^(?:南通)?([A-EH]楼|110站)$/u)?.[1] ?? '';
const text = (value: unknown) => typeof value === 'string' && !/rec[A-Za-z0-9_-]{5,}/.test(value) ? safeValue(value) : '';
const quantity = (row: Row) => typeof row.quantity === 'number' && Number.isFinite(row.quantity)
  ? String(row.quantity) + text(row.unit).slice(0, 10) : '数量待核对';

function time(value: unknown) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T.+(?:Z|[+-]\d\d:\d\d)$/i.test(value)) return '';
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? new Date(ms + 8 * 3600000).toISOString().slice(0, 16).replace('T', ' ') : '';
}

function matchOrder(row: Row, number: string, query: Query) {
  if (code(row.requestCode) !== number || (query.building && buildingOf(row) !== query.building)) return false;
  if (query.status && !matchesAssistantStatus('purchase-orders', query.status, row)) return false;
  if (!query.date && !query.month && !query.year && !query.start && !query.end) return true;
  const day = time(row.createdAt).slice(0, 10);
  return day && (!query.date || day === query.date) && (!query.month || day.startsWith(query.month)) &&
    (!query.year || day.startsWith(String(query.year))) && (!query.start || day >= query.start) && (!query.end || day <= query.end);
}

/** Only a purchase execution's exact origin establishes a batch relationship.
 * Subsequent withdrawals and current balances have item-level scope only. */
export async function traceAssistantPurchase(query: Query, authorizedRead: AuthorizedRead): Promise<NantongAssistantChatResponse> {
  const numbers = new Set((code(query.question) + ' ' + code(query.keyword)).match(/\bCG\d{6}-\d{3}\b/gu));
  if (numbers.size !== 1) return { answer: '请提供一张完整的采购单号，例如 CG261120-601。' };
  const number = [...numbers][0];
  const page = query.page ?? 1;
  if (!Number.isSafeInteger(page) || page < 1) return { answer: '请使用从 1 开始的页码。' };
  const sources = new Map<Source, NantongAssistantSourceResult>();
  const reads = new Map<string, Promise<Page>>();

  function read(id: Source, keyword?: string, building?: string): Promise<Page> {
    const key = JSON.stringify([id, keyword, building]);
    const cached = reads.get(key);
    if (cached) return cached;
    const request = (async () => {
      try {
        const response = await authorizedRead(id, { question: query.question, keyword, building });
        if (!response) return { rows: [], partial: true, issue: '当前账号无权查询' };
        if ('note' in response) throw new Error();
        const { data, scope } = response;
        if (!isRow(data)) throw new Error();
        const list = id === 'purchase-orders' ? data.requests : data.items;
        if (!Array.isArray(list) || !list.every(isRow)) throw new Error();
        const rows = scope ? list.filter(scope) : list;
        const stale = data.refreshPending === true || data.stale === true || data.partial === true || data.dataIncomplete === true ||
          [data.refreshState, data.sourceStatus].some(state => ['stale','partial','refreshing','error','loading','unavailable'].includes(String(state)));
        const partial = stale || data.hasMore === true || Number(data.total) > list.length || Number(data.totalPages) > 1;
        const source = NANTONG_ASSISTANT_BUSINESS_SOURCES.find(s => s.id === id)!;
        sources.set(id, { id, title: source.title, pagePath: source.pagePath, readAt: new Date().toISOString(),
          status: partial || sources.get(id)?.status === 'partial' ? 'partial' : 'ok' });
        return { rows, partial, ...(stale && { issue: '数据正在更新或不完整，请稍后重查' }) };
      } catch {
        return { rows: [], partial: true, issue: '暂时无法读取' };
      }
    })();
    reads.set(key, request);
    return request;
  }

  const reply = (answer: string) => ({ answer, ...(sources.size && { sources: [...sources.values()] }) });
  const orders = await read('purchase-orders', number, query.building);
  if (orders.issue) return reply('采购单 · ' + orders.issue + '。');
  if (orders.partial) return reply('采购来源未返回完整明细，暂不追溯。');
  const matches = orders.rows.filter(row => matchOrder(row, number, query));
  if (!matches.length) return reply('当前可见范围内没有与该单号及筛选条件完全匹配的采购记录。');
  const pages = Math.ceil(matches.length / pageSize);
  if (page > pages) return reply('当前可见的采购明细只有 ' + pages + ' 页。');
  const visible = matches.slice((page - 1) * pageSize, page * pageSize);
  const lines = ['采购追踪 · ' + number + ' · 可见 ' + matches.length + ' 项'];
  if (query.date || query.month || query.year || query.start || query.end) lines.push('时间筛选按申请日期，后续环节按该单关联。');
  if (pages > 1) lines.push('第 ' + page + ' / ' + pages + ' 页' + (page < pages ? '，可查询“追踪 ' + number + ' 第 ' + (page + 1) + ' 页”。' : ''));

  for (const row of visible) {
    const building = buildingOf(row);
    const execution = typeof row.executionRecordId === 'string' ? row.executionRecordId : '';
    const origin = purchaseOriginKey(execution);
    const ordered = time(row.orderedAt);
    const received = time(row.receivedAt);
    lines.push('', [building, text(row.title) || '采购物品', text(row.statusLabel), '申请 ' + quantity(row)].filter(Boolean).join(' · '));
    lines.push('下单 ' + (ordered || '未取得时间') + '，签收 ' + (received || '未取得时间'));
    if (!origin || !building || row.pendingSync || ['rejected','approval','application'].includes(String(row.stage))) {
      lines.push('未取得有效的执行单及楼栋关联，未追溯库存。');
      continue;
    }
    if (orders.rows.filter(other => other.executionRecordId === execution).length !== 1) {
      lines.push('执行单对应多条采购明细，暂不归属。');
      continue;
    }
    if (!received && !row.warehouseConfirmed && row.stage !== 'inbound' && row.stage !== 'stocked') {
      lines.push('尚未核实签收，未追溯库存。');
      continue;
    }
    const pending = row.stage === 'inbound' || !row.warehouseConfirmed && row.warehouseRequired;
    const [inbound, waiting] = await Promise.all([
      read('inventory-inbound', origin, building),
      pending ? read('purchase-inbounds', number, building) : undefined,
    ]);
    const linked = inbound.rows.filter(item => item.type === 'inbound' && item.sourceKind === 'purchase' &&
      item.purchaseTraceKey === origin && buildingOf(item) === building);
    const awaiting = waiting && !waiting.issue && waiting.rows.some(item => item.executionRecordId === execution &&
      code(item.requestCode) === number && buildingOf(item) === building);
    if (waiting?.issue) lines.push('待入库清单 · ' + waiting.issue + '。');
    if (awaiting) lines.push('待入库清单已匹配本单。');
    if (inbound.issue || inbound.partial || linked.length !== 1 || awaiting || linked[0].pendingSync) {
      lines.push('入库核对 · ' + (inbound.issue || (linked.length === 0 ? '没有可核实的来源关联' :
        '入库记录重复、不完整或与待入库状态冲突')) + '，未推断后续数量。');
      continue;
    }
    const entry = linked[0];
    const sku = code(entry.sku);
    const at = time(entry.occurredAt);
    lines.push('已关联入库 ' + quantity(entry) + (at ? ' · ' + at : ''));
    if (!/^[A-Z][A-Z0-9-]{2,19}$/.test(sku) || text(sku) !== sku || sku.startsWith('REC') ||
        (code(row.inventorySku) && code(row.inventorySku) !== sku)) {
      lines.push('物品类别号缺失或不一致，未归属出库和库存。');
      continue;
    }
    const [ledger, outbound] = await Promise.all([
      read('inventory-ledger', sku, building), read('inventory-outbound', sku, building),
    ]);
    const same = (item: Row) => buildingOf(item) === building && code(item.sku) === sku;
    const stock = ledger.rows.filter(same);
    const balance = ledger.issue || (ledger.partial || stock.length !== 1 || stock[0].pendingConfirmation
      ? '未核实唯一台账' : quantity(stock[0]));
    lines.push(sku + ' 当前库存 · ' + balance);
    const withdrawals = outbound.rows.filter(item => same(item) && item.type === 'outbound' && item.status === '已出库' &&
      !item.pendingSync && at && time(item.occurredAt) && Date.parse(String(item.occurredAt)) >= Date.parse(String(entry.occurredAt)));
    lines.push('同楼同物品后续出库 · ' + (outbound.issue || (!at ? '缺少入库时间' : withdrawals.length
      ? withdrawals.slice(0, 3).map(item => time(item.occurredAt) + ' ' + quantity(item)).join('、')
      : '当前可见页未找到可核对记录')) + (outbound.partial && !outbound.issue ? '（仅首屏）' : ''));
    lines.push('库存是该物品当前总量。出库无采购批次标识，不能据此计算本单剩余。');
  }
  return reply(lines.join('\n'));
}
