/**
 * Run with ts-node --project tsconfig.node.json scripts/configure-inventory-borrow.ts.
 * Default mode reads field definitions. --fields-only adds and verifies missing fields.
 * --formula-only updates the stock formula after the fields are ready.
 * --formula-snapshot <file> captures the exact original metadata.
 * --restore-formula <file> restores it only from the expected candidate with no posted transfers.
 */
import { HttpService } from '@nestjs/axios';
import { isDeepStrictEqual } from 'node:util';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { getTenantAccessToken, resolveBitableAppToken } from '../server/common/feishu/bitable-direct-read';
import { parseFeishuBitableLink, readEnv } from '../server/common/config/external-services.config';
import { BORROW_FIELDS, borrowStockFormula, originalStockFormula } from '../shared/inventory-borrow-schema';
import { BORROW_RETURN_FIELDS } from '../shared/inventory-borrow-return';
import { INVENTORY_MOVEMENT_NATIVE_SKU_FIELD } from '../shared/inventory-movement-metadata';
import { skuWarehouseBorrowAccounting } from '../server/modules/inventory-management/inventory-warehouse-accounting';

interface FieldDescription { text?: string; disable_sync?: boolean }
interface Field {
  field_id: string;
  field_name: string;
  type: number;
  property?: { formula_expression?: string; table_id?: string; [key: string]: unknown };
  description?: FieldDescription | string;
  ui_type?: string;
  is_hidden?: boolean;
  is_primary?: boolean;
}
type FormulaUpdate = Omit<Field, 'field_id' | 'description'> & { description?: FieldDescription };
type FieldApi = {
  list(id: string): Promise<Field[]>;
  create(id: string, name: string, type: number): Promise<void>;
  formula(id: string, fieldId: string, update: FormulaUpdate): Promise<void>;
  hasBorrowPostings?(id: string): Promise<boolean>;
};
type BorrowFormulaSnapshot = {
  version: 1;
  ledgerTable: string;
  borrowTable: string;
  fieldId: string;
  previous: FormulaUpdate;
  candidate: string;
};
type Mode = boolean | 'fields-only' | 'formula-only' | 'formula-snapshot' | { restore: BorrowFormulaSnapshot };

const normalize = (value: string) => value.replace(/\s+/g, '');
// The field update API replaces metadata. Only the expression is meant to change.
function formulaUpdate(field: Field, expression: string): FormulaUpdate {
  const { field_name, type, description, ui_type, is_hidden, is_primary } = field;
  const text = typeof description === 'string' ? description : description?.text;
  const descriptionSetting = typeof description === 'object' && description?.disable_sync === true
    ? { text, disable_sync: true } : text !== undefined ? { text } : undefined;
  return { field_name, type, description: descriptionSetting, ui_type, is_hidden, is_primary,
    property: { ...field.property, formula_expression: expression } };
}
function required(rows: Field[], name: string, type: number) {
  const matches = rows.filter(f => f.field_name === name);
  if (matches.length !== 1 || matches[0].type !== type || !/^fld[A-Za-z0-9]+$/.test(matches[0].field_id)) throw new Error(`字段需核对：${name}`);
  return matches[0];
}

function workflowFields(rows: Field[]) {
  return rows.map(row => ({
    fieldName: row.field_name, fieldId: row.field_id, type: row.type, uiType: row.ui_type || '',
    writable: [1, 2, 3, 4, 5, 11].includes(row.type), formulaExpression: row.property?.formula_expression,
  }));
}

export async function configureBorrow(api: FieldApi, ledgerTable: string, borrowTable: string, catalogTable: string, apply: Mode) {
  const tables = [ledgerTable, borrowTable, ...(catalogTable ? [catalogTable] : [])];
  if (new Set(tables).size !== tables.length || !tables.every(id=>/^tbl[a-zA-Z0-9]+$/.test(id)))
    throw new Error('请配置正确的库存台账、物品类别和借调填写表');
  const inspect = async () => {
    const [ledger, borrow] = await Promise.all([api.list(ledgerTable), api.list(borrowTable)]);
    required(ledger, '入库创建标识', 1);
    required(ledger, '入库请求指纹', 1);
    const ids = {
      ledgerTable, borrowTable,
      inboundTotal: required(ledger, '当前累积入库数量', 19).field_id,
      outboundTotal: required(ledger, '当前累积出库数量', 19).field_id,
      initial: required(ledger, '初始化库存数量', 2).field_id,
      quantity: required(borrow, '借调数量', 2).field_id,
    };
    required(borrow, '借出楼栋', 3);
    for (const [name, type] of Object.entries({
      '借调时间': 5, '预期归还时间': 5, '物品申请人': 11, '经办人': 11, '借调原因': 1, '物品状态': 3,
    })) required(borrow, name, type);
    const balance = required(ledger, '剩余库存', 20);
    if (ledger.some(row => row.field_name === '当前累积借调数量') &&
        borrow.some(row => row.field_name === INVENTORY_MOVEMENT_NATIVE_SKU_FIELD)) {
      const accounting = skuWarehouseBorrowAccounting(ledgerTable, workflowFields(ledger), borrowTable, workflowFields(borrow));
      if (!accounting) throw new Error('借调数量查找引用或剩余库存公式与当前物品类别号、楼栋不匹配');
      required(borrow, BORROW_FIELDS.fingerprint, 1);
      required(borrow, BORROW_RETURN_FIELDS.returnedAt, 5);
      required(borrow, BORROW_RETURN_FIELDS.confirmedAt, 5);
      return {
        balance, expected: accounting.candidate, missing: [], ready: accounting.enabled,
        formulaReady: accounting.enabled, original: accounting.original,
      };
    }
    if (!catalogTable) throw new Error('原借调关联模式需要配置物品类别表');
    const catalog = await api.list(catalogTable);
    required(catalog, '入库创建标识', 1);
    required(catalog, '入库请求指纹', 1);
    const link = required(borrow, '物品类别号', 18);
    if (link.property?.table_id && link.property.table_id !== catalogTable) throw new Error('借调物品类别号关联的不是所选物品类别表');
    for (const rows of [ledger, catalog]) {
      required(rows, '楼栋', 3);
      required(rows, '物品类别号', 1);
    }
    const missing: Array<{ table: string; name: string; type: number }> = [];
    for (const [key,name] of Object.entries(BORROW_FIELDS)) {
      const ledgerField = key === 'ledgerKey';
      const rows = ledgerField ? ledger : borrow;
      if (rows.some(f=>f.field_name===name)) required(rows,name,1);
      else missing.push({table:ledgerField ? ledgerTable : borrowTable,name,type:1});
    }
    const bindingMissing = missing.some(f => [BORROW_FIELDS.ledgerKey, BORROW_FIELDS.sourceId, BORROW_FIELDS.destinationId].some(name => name === f.name));
    const expected = bindingMissing ? undefined : borrowStockFormula({ ...ids,
      ledgerKey: required(ledger,BORROW_FIELDS.ledgerKey,1).field_id,
      sourceId: required(borrow,BORROW_FIELDS.sourceId,1).field_id,
      destinationId: required(borrow,BORROW_FIELDS.destinationId,1).field_id,
    });
    for (const [key, name] of Object.entries(BORROW_RETURN_FIELDS)) {
      const type = key === 'returnedAt' || key === 'confirmedAt' ? 5 : 1;
      if (borrow.some(f => f.field_name === name)) required(borrow, name, type);
      else missing.push({table:borrowTable,name,type});
    }
    const current = normalize(balance.property?.formula_expression || '');
    const original = originalStockFormula(ids);
    const formulaReady = !!expected && normalize(expected) === current;
    if (!formulaReady && normalize(original) !== current) throw new Error('剩余库存公式已变化，请先核对原有计算规则');
    return { balance, expected, missing, ready: formulaReady && !missing.length, formulaReady, original };
  };
  const initial = await inspect();
  if (apply === 'formula-snapshot') {
    if (!initial.expected || initial.missing.length || initial.formulaReady)
      throw new Error('仅在原库存公式和借调字段齐全时可记录回退快照');
    const snapshot: BorrowFormulaSnapshot = {
      version: 1, ledgerTable, borrowTable, fieldId: initial.balance.field_id,
      previous: formulaUpdate(initial.balance, initial.balance.property!.formula_expression!),
      candidate: initial.expected,
    };
    return { snapshot };
  }
  if (typeof apply === 'object') {
    const { restore } = apply;
    if (restore?.version !== 1 || restore.ledgerTable !== ledgerTable || restore.borrowTable !== borrowTable ||
        restore.fieldId !== initial.balance.field_id || restore.previous?.field_name !== '剩余库存' || restore.previous.type !== 20 ||
        restore.candidate !== initial.expected || normalize(restore.previous.property?.formula_expression || '') !== normalize(initial.original))
      throw new Error('回退快照与当前库存台账不匹配');
    const oldExpression = restore.previous.property!.formula_expression!;
    const originalMetadata = formulaUpdate({ ...restore.previous, field_id: restore.fieldId }, oldExpression);
    if (!initial.formulaReady && isDeepStrictEqual(formulaUpdate(initial.balance, oldExpression), originalMetadata))
      return { restored: false, verified: true };
    if (!initial.ready || initial.balance.property?.formula_expression !== restore.candidate ||
        !api.hasBorrowPostings || await api.hasBorrowPostings(borrowTable))
      throw new Error('须核对当前借调公式且无已入账借调后才能回退');
    const beforeRestore = await inspect();
    if (!isDeepStrictEqual(beforeRestore.balance, initial.balance)) throw new Error('剩余库存字段已变化，已停止回退');
    await api.formula(ledgerTable, initial.balance.field_id, originalMetadata);
    const after = await inspect();
    if (after.formulaReady || after.balance.field_id !== restore.fieldId ||
        !isDeepStrictEqual(formulaUpdate(after.balance, oldExpression), originalMetadata))
      throw new Error('原库存公式或字段设置回读未确认');
    return { restored: true, verified: true };
  }
  if (apply === 'formula-only' && initial.missing.length)
    throw new Error('借调字段尚未齐全，已停止更新库存公式');
  if (apply && !initial.ready) {
    for (const f of initial.missing) await api.create(f.table,f.name,f.type);
    const beforeWrite = await inspect();
    if (!beforeWrite.expected || beforeWrite.missing.length) throw new Error('借调字段尚未创建完整');
    if (apply === 'fields-only') {
      if (!isDeepStrictEqual(initial.balance, beforeWrite.balance)) throw new Error('补字段期间剩余库存公式或属性变化，请核对');
      return { ready: beforeWrite.ready, fieldsReady: true, addedFields: initial.missing.map(f => f.name), formulaUpdatePlanned: !beforeWrite.ready };
    }
    if (!beforeWrite.ready) {
      const expected = formulaUpdate(beforeWrite.balance, beforeWrite.expected);
      await api.formula(ledgerTable, beforeWrite.balance.field_id, expected);
      const after = await inspect();
      if (!after.ready || after.balance.field_id !== beforeWrite.balance.field_id) throw new Error('剩余库存公式回读未确认');
      const actual = formulaUpdate(after.balance, beforeWrite.expected);
      if (!isDeepStrictEqual(expected, actual)) throw new Error('剩余库存字段设置回读不一致，请核对显示格式及字段说明');
    }
  }
  if (apply === 'fields-only') return { ready: initial.ready, fieldsReady: true, addedFields: [], formulaUpdatePlanned: !initial.ready };
  return { ready: apply || initial.ready, addedFieldsPlanned: initial.missing.map(f=>f.name), formulaUpdatePlanned: !initial.formulaReady };
}

async function main() {
  const args = process.argv.slice(2);
  const [flag, argument] = args;
  const snapshotOperation = flag === '--formula-snapshot' || flag === '--restore-formula';
  if (args.length > 2 || (flag && !['--apply', '--fields-only', '--formula-only', '--formula-snapshot', '--restore-formula'].includes(flag)) ||
      (snapshotOperation && !argument) || (!snapshotOperation && argument && flag !== '--fields-only'))
    throw new Error('请选择 --fields-only [借调表链接]、--formula-only、--formula-snapshot <文件> 或 --restore-formula <文件>');
  const http = new HttpService(), link = parseFeishuBitableLink(readEnv('FEISHU_WAREHOUSE_SOURCE_URL'));
  const base = await resolveBitableAppToken(http, { appToken: readEnv('FEISHU_WAREHOUSE_APP_TOKEN') || link.appToken,
    wikiToken: link.wikiToken, tableName: '库房管理' });
  if (!base) throw new Error('未配置库房多维表');
  const borrowTable = readEnv('FEISHU_WAREHOUSE_BORROW_TABLE_ID');
  if (flag === '--fields-only' && argument) {
    const target = parseFeishuBitableLink(argument);
    if (!target.tableId || target.tableId !== borrowTable || target.appToken !== base)
      throw new Error('指定借调表与库房配置不一致，已停止');
  }
  const token = await getTenantAccessToken(http);
  const baseFingerprint = createHash('sha256').update(base).digest('hex');
  const fieldsUrl = (id: string) => `https://open.feishu.cn/open-apis/bitable/v1/apps/${encodeURIComponent(base)}/tables/${id}/fields`;
  const call = async (method: 'GET'|'POST'|'PUT', url: string, data?: unknown, params?: Record<string,unknown>) => {
    const res = await http.axiosRef.request({method,url,data,params,headers:{Authorization:`Bearer ${token}`},timeout:15_000,maxRedirects:0});
    if (res.data?.code !== 0) throw new Error(`飞书字段操作未确认（${res.data?.code}）`);
    return res.data.data;
  };
  const api: FieldApi = {
    async list(id) {
      const rows: Field[] = [], seen = new Set<string>();
      let page: string|undefined;
      do {
        const data = await call('GET',fieldsUrl(id),undefined,{page_size:100,page_token:page});
        if (!Array.isArray(data?.items)) throw new Error('飞书字段清单不完整');
        rows.push(...data.items);
        if (!data.has_more) break;
        if (typeof data.page_token !== 'string' || !data.page_token || seen.has(data.page_token)) throw new Error('飞书字段分页未完成');
        page = data.page_token; seen.add(data.page_token);
      } while (page);
      return rows;
    },
    create: (id,name,type) => {
      if (flag === '--fields-only' && argument && id !== borrowTable) throw new Error('此操作只允许补齐指定借调表的字段');
      return call('POST',fieldsUrl(id),{field_name:name,type,...(type === 5 ? {property:{date_formatter:'yyyy-MM-dd HH:mm'}} : {})});
    },
    formula: (id,fieldId,update) => call('PUT', fieldsUrl(id)+'/'+fieldId, update),
    async hasBorrowPostings(id) {
      const names = [BORROW_FIELDS.sourceId, BORROW_FIELDS.destinationId];
      const url = fieldsUrl(id).replace(/\/fields$/, '/records/search');
      const records = await call('POST', url, { field_names: names, filter: { conjunction: 'or',
        conditions: names.map(field_name => ({ field_name, operator: 'isNotEmpty', value: [] })) } }, { page_size: 1 });
      if (!Array.isArray(records?.items) || !Number.isInteger(records.total) || records.total < records.items.length)
        throw new Error('借调绑定检查未确认');
      return records.total > 0 || Boolean(records.has_more);
    },
  };
  let mode: Mode = flag === '--apply';
  if (flag === '--fields-only' || flag === '--formula-only' || flag === '--formula-snapshot') mode = flag.slice(2) as Mode;
  if (flag === '--restore-formula') {
    const backup = JSON.parse(readFileSync(argument, 'utf8'));
    if (backup?.baseFingerprint !== baseFingerprint || !backup.snapshot) throw new Error('回退快照与当前多维表不符');
    mode = { restore: backup.snapshot };
  }
  const result = await configureBorrow(api, readEnv('FEISHU_WAREHOUSE_INVENTORY_TABLE_ID'),
    borrowTable, readEnv('FEISHU_WAREHOUSE_CATALOG_TABLE_ID'), mode);
  if (result.snapshot) {
    writeFileSync(argument, JSON.stringify({ baseFingerprint, snapshot: result.snapshot }, null, 2) + '\n', { flag:'wx', mode:0o600 });
    console.log(JSON.stringify({ saved: true, field: result.snapshot.previous.field_name, fieldId: result.snapshot.fieldId }));
  } else console.log(JSON.stringify(result));
}
if (require.main === module) {
  require('../server/runtime-env');
  main().catch(error => {
    console.error(error.isAxiosError ? `飞书字段请求失败（${error.response?.status || '网络异常'}）` : error.message);
    process.exitCode = 1;
  });
}
