/**
 * Run against the configured warehouse Base with ts-node --project tsconfig.node.json.
 * Default is read-only. --apply <schema-backup.json> validates and enables adjustment accounting.
 * Install the adjustment-compatible application first. Removing the formula term after posting an adjustment changes stock.
 */
import { HttpService } from '@nestjs/axios';
import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { parseFeishuBitableLink, readEnv } from '../server/common/config/external-services.config';
import { getTenantAccessToken, resolveBitableAppToken } from '../server/common/feishu/bitable-direct-read';
import {
  BORROW_FIELDS,
  INVENTORY_ADJUSTMENT_FIELDS,
  NATIVE_OUTBOUND_STOCK_FIELDS,
  borrowStockFormula,
  inventoryStockFormulaVariant,
  nativeOutboundStockFormula,
  originalStockFormula,
  withInventoryAdjustmentFormula,
} from '../shared/inventory-borrow-schema';

interface FieldDescription { text?: string; disable_sync?: boolean }
interface FormulaSettings {
  field_name: string;
  type: number;
  property?: { formula_expression?: string; [key: string]: unknown };
  ui_type?: string;
  is_hidden?: boolean;
  is_primary?: boolean;
  description?: FieldDescription;
}
interface Field extends Omit<FormulaSettings, 'description'> {
  field_id: string;
  description?: FieldDescription | string;
}
interface TableIds { ledger: string; borrow?: string; outbound?: string }
interface FieldApi {
  list(id: string): Promise<Field[]>;
  create(id: string, name: string, type: number): Promise<void>;
  formula(id: string, fieldId: string, update: FormulaSettings): Promise<void>;
  hasAdjustmentValues(id: string, fieldNames: readonly string[]): Promise<boolean>;
}
interface FormulaBackup { tableId: string; fieldId: string; previous: FormulaSettings; candidate: FormulaSettings }
const requiredFields = [
  { name: INVENTORY_ADJUSTMENT_FIELDS.delta, type: 2 },
  { name: INVENTORY_ADJUSTMENT_FIELDS.audit, type: 1 },
];

function field(rows: Field[], name: string, type: number, optional = false): Field | undefined {
  const matches = rows.filter(item => item.field_name === name);
  if (!matches.length && optional) return undefined;
  if (matches.length !== 1 || matches[0].type !== type || !/^fld[A-Za-z0-9]+$/.test(matches[0].field_id)) {
    throw new Error(`请核对字段名称、类型和标识：${name}`);
  }
  return matches[0];
}

function formulaSettings(row: Field, expression: string): FormulaSettings {
  const { field_name, type, property, ui_type, is_hidden, is_primary, description } = row;
  return { field_name, type, ui_type, is_hidden, is_primary,
    description: typeof description === 'string' ? { text: description } : description,
    property: { ...property, formula_expression: expression },
  };
}

export async function configureInventoryAdjustment(
  api: FieldApi,
  tables: TableIds,
  saveBackup?: (backup: FormulaBackup) => void,
) {
  const tableIds = [tables.ledger, tables.borrow, tables.outbound].filter((id): id is string => Boolean(id));
  if (!tables.ledger || new Set(tableIds).size !== tableIds.length || tableIds.some(id => !/^tbl[A-Za-z0-9]+$/.test(id))) {
    throw new Error('请核对库存台账、借调填写和出库填写表配置');
  }
  const inspect = async () => {
    const ledger = await api.list(tables.ledger);
    const balance = field(ledger, '剩余库存', 20)!;
    const actual = balance.property?.formula_expression;
    if (!actual) throw new Error('库存台账未返回完整的剩余库存公式');
    const missing = requiredFields.filter(({ name, type }) => !field(ledger, name, type, true));
    const deltaId = field(ledger, INVENTORY_ADJUSTMENT_FIELDS.delta, 2, true)?.field_id;
    const stock = {
      ledgerTable: tables.ledger,
      inboundTotal: field(ledger, '当前累积入库数量', 19)!.field_id,
      outboundTotal: field(ledger, '当前累积出库数量', 19)!.field_id,
      initial: field(ledger, '初始化库存数量', 2)!.field_id,
    };
    let base = originalStockFormula(stock);
    const match = () => inventoryStockFormulaVariant(actual, base, tables.ledger, deltaId);
    if (!match() && tables.borrow) {
      const borrow = await api.list(tables.borrow);
      const borrowIds = {
        ...stock, borrowTable: tables.borrow,
        ledgerKey: field(ledger, BORROW_FIELDS.ledgerKey, 1)!.field_id,
        sourceId: field(borrow, BORROW_FIELDS.sourceId, 1)!.field_id,
        destinationId: field(borrow, BORROW_FIELDS.destinationId, 1)!.field_id,
        quantity: field(borrow, '借调数量', 2)!.field_id,
      };
      base = borrowStockFormula(borrowIds);
      if (!match() && tables.outbound) {
        const outbound = await api.list(tables.outbound);
        const names = NATIVE_OUTBOUND_STOCK_FIELDS;
        base = nativeOutboundStockFormula({
          ...borrowIds, outboundTable: tables.outbound,
          outboundLedgerId: field(outbound, names.ledgerRecordId, 1)!.field_id,
          outboundLegacyLink: field(outbound, names.legacyLink, 18)!.field_id,
          outboundQuantity: field(outbound, names.quantity, 2)!.field_id,
          outboundProgramStatus: field(outbound, names.status, 1)!.field_id,
        });
      }
    }
    const variant = match();
    if (!variant) throw new Error('剩余库存原公式不属于已确认的记账口径，已停止');
    if (variant === 'adjusted' && missing.length) throw new Error('库存调整公式已启用，但调整记录字段缺失');
    return { balance, actual, variant, missing, deltaId };
  };

  const initial = await inspect();
  if (!saveBackup || initial.variant === 'adjusted') {
    return { ready: initial.variant === 'adjusted', addedFields: [], fieldsNeeded: initial.missing.map(item => item.name) };
  }
  const existingFields = requiredFields.filter(item => !initial.missing.includes(item)).map(item => item.name);
  if (existingFields.length && await api.hasAdjustmentValues(tables.ledger, existingFields)) {
    throw new Error('发现已有调整字段值，请先核对原记录，已停止');
  }
  for (const { name, type } of initial.missing) await api.create(tables.ledger, name, type);
  const prepared = await inspect();
  if (prepared.missing.length || !prepared.deltaId || prepared.variant !== 'original' ||
      !isDeepStrictEqual(initial.balance, prepared.balance)) throw new Error('配置期间库存公式或字段发生变化，已停止');
  if (await api.hasAdjustmentValues(tables.ledger, requiredFields.map(item => item.name))) {
    throw new Error('发现已有调整字段值，请先核对原记录，已停止');
  }
  const expression = withInventoryAdjustmentFormula(prepared.actual, tables.ledger, prepared.deltaId);
  const candidate = formulaSettings(prepared.balance, expression);
  saveBackup({ tableId: tables.ledger, fieldId: prepared.balance.field_id, previous: formulaSettings(initial.balance, initial.actual), candidate });
  const latest = await inspect();
  if (latest.deltaId !== prepared.deltaId || latest.missing.length || !isDeepStrictEqual(latest.balance, prepared.balance)) {
    throw new Error('启用前库存公式或字段已变化，已停止');
  }
  await api.formula(tables.ledger, latest.balance.field_id, candidate);
  const after = await inspect();
  if (after.variant !== 'adjusted' || after.balance.field_id !== latest.balance.field_id ||
      !isDeepStrictEqual(formulaSettings(after.balance, expression), candidate)) throw new Error('库存调整公式或字段设置回读未确认');
  return { ready: true, addedFields: initial.missing.map(item => item.name), fieldsNeeded: [] };
}

async function main() {
  const args = process.argv.slice(2);
  if (args.length && (args.length !== 2 || args[0] !== '--apply')) throw new Error('请使用只读模式或 --apply <schema-backup.json>');
  const http = new HttpService();
  const link = parseFeishuBitableLink(readEnv('FEISHU_WAREHOUSE_SOURCE_URL'));
  const appToken = await resolveBitableAppToken(http, {
    appToken: readEnv('FEISHU_WAREHOUSE_APP_TOKEN') || link.appToken, wikiToken: link.wikiToken, tableName: '库房管理',
  });
  if (!appToken) throw new Error('未配置库房多维表');
  const token = await getTenantAccessToken(http);
  const tableUrl = (id: string) => `https://open.feishu.cn/open-apis/bitable/v1/apps/${encodeURIComponent(appToken)}/tables/${id}`;
  const call = async (method: 'GET' | 'POST' | 'PUT', url: string, data?: unknown, params?: Record<string, unknown>) => {
    const response = await http.axiosRef.request({ method, url, data, params,
      timeout: 15000, maxRedirects: 0, headers: { Authorization: `Bearer ${token}` },
    });
    if (response.data?.code !== 0) throw new Error(`飞书库存配置请求未确认（${response.data?.code}）`);
    return response.data.data;
  };
  const api: FieldApi = {
    async list(id) {
      const fields: Field[] = [], seen = new Set<string>();
      let cursor: string | undefined;
      do {
        const page = await call('GET', `${tableUrl(id)}/fields`, undefined, { page_size: 100, page_token: cursor });
        if (!Array.isArray(page?.items) || typeof page.has_more !== 'boolean') throw new Error('飞书字段清单不完整');
        fields.push(...page.items);
        if (!page.has_more) break;
        cursor = page.page_token;
        if (!cursor || seen.has(cursor)) throw new Error('飞书字段分页异常');
        seen.add(cursor);
      } while (cursor);
      return fields;
    },
    async create(id, name, type) {
      await call('POST', `${tableUrl(id)}/fields`, { field_name: name, type });
    },
    async formula(id, fieldId, settings) {
      await call('PUT', `${tableUrl(id)}/fields/${fieldId}`, settings);
    },
    async hasAdjustmentValues(id, fields) {
      const page = await call('POST', `${tableUrl(id)}/records/search`, {
        field_names: fields,
        filter: { conjunction: 'or', conditions: fields.map(field_name => ({ field_name, operator: 'isNotEmpty', value: [] })) },
      }, { page_size: 1 });
      if (!Array.isArray(page?.items) || !Number.isSafeInteger(page.total) || page.total < page.items.length || typeof page.has_more !== 'boolean') {
        throw new Error('未能确认库存调整字段为空');
      }
      return page.total > 0 || page.has_more;
    },
  };
  const result = await configureInventoryAdjustment(api, {
    ledger: readEnv('FEISHU_WAREHOUSE_INVENTORY_TABLE_ID'),
    borrow: readEnv('FEISHU_WAREHOUSE_BORROW_TABLE_ID'),
    outbound: readEnv('FEISHU_WAREHOUSE_OUTBOUND_TABLE_ID'),
  }, args[0] === '--apply' ? backup => {
    const baseFingerprint = createHash('sha256').update(appToken).digest('hex');
    writeFileSync(args[1], JSON.stringify({ ...backup, baseFingerprint }, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  } : undefined);
  console.log(JSON.stringify(result));
}

if (require.main === module) {
  require('../server/runtime-env');
  main().catch(error => {
    console.error(error.isAxiosError ? `飞书字段请求失败（${error.response?.status || '网络异常'}）` : error.message);
    process.exitCode = 1;
  });
}
