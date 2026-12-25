import { axiosForBackend } from '@lark-apaas/client-toolkit/utils/getAxiosForBackend';
import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate';
import * as XLSX from 'xlsx-js-style';
import type {
  InventoryExportResponse, InventoryItemsQuery, InventoryManagementItem,
  InventoryMovementItem, InventoryMovementsQuery, InventoryMovementType,
} from '@shared/inventory-management.interface';
import { formatInventoryMovementStatusLabel } from './inventory-movement-status';
import { formatInventoryOutboundStatusLabel } from './inventory-outbound-confirmation';

export type InventoryRecordExportQuery =
  | ({ type: 'ledger' } & Pick<InventoryItemsQuery, 'search' | 'building' | 'category' | 'risk' | 'sort'>)
  | Pick<InventoryMovementsQuery, 'type' | 'search' | 'building' | 'status'>;

const labels = { ledger: '库存台账', inbound: '入库记录', outbound: '出库记录', borrow: '借调记录' };
const sortLabels = { risk: '风险优先', quantityAsc: '库存从少到多', quantityDesc: '库存从多到少', usageAsc: '使用频次从低到高', valueDesc: '库存价值从高到低' };
const riskLabels = { all: '全部状态', low: '低库存', negative: '负库存', idle: '长期未用' };
type Column = [label: string, width: number];
type ExportCell = string | number | null | XLSX.CellObject;
const ledgerColumns: Column[] = [
  ['楼栋', 10], ['物品类别号', 16], ['物品名称', 27], ['规格型号', 26], ['品牌', 16],
  ['一级分类', 16], ['二级分类', 19], ['所属设备', 20], ['库内外', 10], ['存放位置', 24],
  ['库存数量', 13], ['计数单位', 10], ['最小库存', 13], ['库存差额', 13], ['年度使用频次', 15],
  ['库存价值', 15], ['负责人', 19], ['库存状态', 22], ['管理备注', 36],
];
const movementColumns: Column[] = [
  ['业务时间（北京时间）', 24], ['楼栋', 10], ['物品类别号', 16], ['物品名称', 27], ['规格型号', 26],
  ['所属设备', 20], ['数量', 12], ['计数单位', 10], ['存放位置', 24], ['状态', 18],
  ['经办人', 19], ['申请人', 19], ['事由', 36], ['管理备注', 36],
];
const detailColumns: Record<InventoryMovementType, Column[]> = {
  inbound: [['入库来源', 16]],
  outbound: [['驳回原因', 32]],
  borrow: [['去向楼栋', 13], ['是否需要归还', 16], ['预计归还（北京时间）', 24], ['是否逾期', 13]],
};

function excelDate(value: string | null): XLSX.CellObject | null {
  if (!value) return null;
  const time = Date.parse(value);
  if (!Number.isFinite(time)) throw new Error('记录中存在无效时间，请核对后导出');
  // Excel 日期不带时区。按北京时间的墙上时间写入序列值，避免受浏览器本机时区影响。
  return { t: 'n', v: (time + 8 * 3_600_000) / 86_400_000 + 25569, z: 'yyyy-mm-dd hh:mm:ss' };
}

function ledgerRow(item: InventoryManagementItem): ExportCell[] {
  const risks = [item.negativeStock ? '负库存' : item.lowStock ? '低库存' : '', item.idle && '长期未用', item.pendingConfirmation && '待确认'];
  return [item.building, item.sku, item.name, item.specification, item.brand, item.primaryCategory,
    item.secondaryCategory, item.equipment ?? item.specialty ?? '', item.storageType, item.location, item.quantity,
    item.unit, item.minimumQuantity, item.difference, item.annualUsage, item.value,
    item.owners.join('、'), risks.filter(Boolean).join('、') || '正常', item.managementNote ?? ''];
}

function movementRow(item: InventoryMovementItem): ExportCell[] {
  const noReturn = item.type === 'borrow' && item.requiresReturn === false;
  const status = item.type === 'outbound'
    ? formatInventoryOutboundStatusLabel(item.status) : formatInventoryMovementStatusLabel(item.type, item.status);
  const detail = item.type === 'inbound' ? [item.sourceKind === 'purchase' ? '采购入库' : item.sourceKind === 'manual' ? '手工入库' : '']
    : item.type === 'outbound' ? [item.approvalRejectionReason || '']
    : [item.destinationBuilding, item.requiresReturn == null ? '' : noReturn ? '否' : '是',
        noReturn ? null : excelDate(item.expectedReturnAt), !noReturn && item.overdue ? '是' : '否'];
  return [excelDate(item.occurredAt), item.building, item.sku, item.name, item.specification, item.equipment ?? item.specialty ?? '',
    item.quantity, item.unit, item.location, status, item.operator, item.applicant, item.reason, item.managementNote ?? '', ...detail];
}

function filterDescription(query: InventoryRecordExportQuery) {
  const parts = [query.building && query.building !== 'all' ? query.building : '全部楼栋'];
  if (query.search) parts.push(`搜索“${query.search}”`);
  if (query.type === 'ledger') {
    parts.push(query.category && query.category !== 'all' ? query.category : '全部分类',
      riskLabels[query.risk ?? 'all'], sortLabels[query.sort ?? 'risk']);
  } else {
    parts.push(query.status && query.status !== 'all' ? formatInventoryMovementStatusLabel(query.type, query.status) : '全部状态');
  }
  return parts.join(' · ');
}

export async function prepareInventoryRecordExport(query: InventoryRecordExportQuery, signal: AbortSignal) {
  const { type, search, building } = query;
  let columns: Column[];
  let values: ExportCell[][];
  let updatedAt: string;
  const config = { method: 'GET' as const, signal, timeout: 120_000 };
  if (query.type === 'ledger') {
    const { data }: { data: InventoryExportResponse<InventoryManagementItem> } = await axiosForBackend({
      ...config, url: '/api/inventory-management/items/export', params: { search, building, category: query.category, risk: query.risk, sort: query.sort },
    });
    columns = ledgerColumns;
    values = data.items.map(ledgerRow);
    updatedAt = data.updatedAt;
  } else {
    const { data }: { data: InventoryExportResponse<InventoryMovementItem> } = await axiosForBackend({
      ...config, url: '/api/inventory-management/movements/export', params: { type, search, building, status: query.status },
    });
    if (data.items.some(item => item.type !== query.type)) throw new Error('导出记录类型不一致，请刷新后重试');
    columns = [...movementColumns, ...detailColumns[query.type]];
    values = data.items.map(movementRow);
    updatedAt = data.updatedAt;
  }
  if (signal.aborted) throw new Error('导出已取消');
  if (!values.length) throw new Error('当前筛选下没有可导出的记录');
  const title = labels[type];
  const scope = type === 'inbound' ? '当前筛选下有权导出的全部入库流水，采购入库待办另行办理' : `当前筛选下有权导出的全部${title}`;
  const rows = [[title], [scope], [filterDescription(query)], ['数据时间（北京时间）', excelDate(updatedAt), '记录数', values.length], columns.map(([label]) => label), ...values];
  const sheet = XLSX.utils.aoa_to_sheet(rows);
  sheet['!merges'] = [0, 1, 2].map(r => ({ s: { r, c: 0 }, e: { r, c: columns.length - 1 } }));
  sheet['!cols'] = columns.map(([, width], index) => ({ wch: Math.max(width, index < 2 ? 24 : 0) }));
  sheet['!rows'] = [{ hpt: 30 }, { hpt: 23 }, { hpt: 22 }, { hpt: 22 }, { hpt: 27 }];
  sheet['!autofilter'] = { ref: XLSX.utils.encode_range({ s: { r: 4, c: 0 }, e: { r: rows.length - 1, c: columns.length - 1 } }) };
  Object.keys(sheet).filter(key => !key.startsWith('!')).forEach(key => {
    const cell = sheet[key], row = XLSX.utils.decode_cell(key).r;
    const header = row === 0 || row === 4;
    cell.s = {
      font: { name: '微软雅黑', sz: row === 0 ? 16 : 10, bold: header, color: { rgb: header ? 'FFFFFF' : '334155' } },
      fill: { fgColor: { rgb: header ? '174EA6' : row > 4 && row % 2 ? 'F1F5F9' : 'FFFFFF' } },
      alignment: { vertical: 'center', wrapText: true },
    };
  });
  const book = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(book, sheet, title);
  // xlsx-js-style 没有冻结窗格接口，在已生成的 sheetView 写入标准 OOXML pane。
  const files = unzipSync(new Uint8Array(XLSX.write(book, { type: 'array', bookType: 'xlsx' })));
  const path = 'xl/worksheets/sheet1.xml';
  const xml = strFromU8(files[path]);
  const frozen = xml.replace(/(<sheetView\b[^>]*?)\s*\/>/, '$1><pane ySplit="5" topLeftCell="A6" activePane="bottomLeft" state="frozen"/></sheetView>');
  if (frozen === xml) throw new Error('生成 Excel 冻结标题时失败');
  files[path] = strToU8(frozen);
  const bytes = zipSync(files, { level: 3 });
  const stamp = new Date(Date.now() + 8 * 3_600_000).toISOString().slice(0, 19).replace(/[-:T]/g, '');
  return { bytes, filename: `${title}_${stamp}.xlsx`, count: values.length };
}
