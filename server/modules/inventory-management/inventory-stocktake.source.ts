import { isProfessionalBusinessPrincipal } from '../../../shared/business-permissions';
import type { AccessPrincipal } from '../../../shared/access-control.interface';
import { INVENTORY_MOVEMENT_NATIVE_SKU_FIELD } from '../../../shared/inventory-movement-metadata';
import { assertProfessionalRecordScope } from '../../common/access/professional-record-scope';
import { HttpService } from '@nestjs/axios';
import { BadRequestException, HttpException, Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import type {
  InventoryManagementItem,
  InventorySourceKey,
  WarehouseBuilding,
} from '../../../shared/inventory-management.interface';
import {
  parseFeishuBitableLink,
  readEnv,
} from '../../common/config/external-services.config';
import { getWarehouseInventoryLocationReadFieldNames, INVENTORY_MOVEMENT_LOCATION_FIELD } from '../../common/config/warehouse-inventory-location.config';
import {
  extractDisplayText,
  extractNumberValue,
  fetchBitableRecords,
  getBitableRecordCacheGeneration,
  pickField,
  resolveBitableAppToken,
  type BitableRecordItem,
  type BitableRecordSearchFilter,
  type FetchBitableRecordsOptions,
} from '../../common/feishu/bitable-direct-read';
import { buildInventoryManagementSnapshot } from './inventory-management.mapper';
import {
  offsetStocktakeMonth,
  stocktakeMonth,
  validateStocktakeMonth,
  type StocktakeMovement,
} from './inventory-stocktake.rules';
import { InventoryWorkflowGateway } from './inventory-workflow.gateway';

const SNAPSHOT_TIMEOUT_MS = 180_000;
const BITABLE_READ_CONFLICT = '数据在读取期间已变更，请重新读取';
const STOCKTAKE_READ_RETRY_DELAYS_MS = [250, 800];

function stocktakeMovementFilter(
  field: string,
  month: string,
): BitableRecordSearchFilter {
  const previous = Date.parse(
    `${offsetStocktakeMonth(month, -1)}-01T00:00:00+08:00`,
  );
  const end = Date.parse(`${month}-01T00:00:00+08:00`);
  return {
    conjunction: 'and',
    conditions: [
      // Feishu date comparisons can operate on whole days. Include the first
      // day by comparing with the preceding day and verify the month locally.
      {
        field_name: field,
        operator: 'isGreater',
        value: ['ExactDate', String(previous - 86_400_000)],
      },
      { field_name: field, operator: 'isLess', value: ['ExactDate', String(end)] },
    ],
  };
}

@Injectable()
export class InventoryStocktakeSource {
  private readonly logger = new Logger(InventoryStocktakeSource.name);

  constructor(
    private readonly http: HttpService,
    private readonly gateway: InventoryWorkflowGateway,
  ) {}

  private async config() {
    const url = readEnv('FEISHU_WAREHOUSE_SOURCE_URL');
    const parsed = parseFeishuBitableLink(url);
    const appToken = await resolveBitableAppToken(this.http, {
      appToken: readEnv('FEISHU_WAREHOUSE_APP_TOKEN') || parsed.appToken,
      wikiToken: parsed.wikiToken,
      tableName: '库存盘点',
    });
    return { appToken, url };
  }

  snapshot(building?: WarehouseBuilding, month = stocktakeMonth()) {
    validateStocktakeMonth(month);
    return this.readSnapshot(building, month);
  }

  private async readSnapshot(building?: WarehouseBuilding, month?: string, inventoryIds?: string[], allowMissing = false) {
    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(Object.assign(new Error('读取盘点来源超时'), { code: 'ETIMEDOUT' }));
      }, SNAPSHOT_TIMEOUT_MS);
    });
    try {
      // A shared Feishu page read may still serve other consumers after this job times out.
      return await Promise.race([
        this.readSnapshotSources(building, month, inventoryIds, allowMissing),
        deadline,
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  private async readSnapshotSources(
    building?: WarehouseBuilding,
    month?: string,
    inventoryIds?: string[],
    allowMissing = false,
  ) {
    const config = await this.config();
    const sources = [
      ['inventory', 'FEISHU_WAREHOUSE_INVENTORY_TABLE_ID', '库存台账'],
      ['inbound', 'FEISHU_WAREHOUSE_INBOUND_TABLE_ID', '入库填写', '入库日期'],
      ['outbound', 'FEISHU_WAREHOUSE_OUTBOUND_TABLE_ID', '出库填写', '出库时间'],
    ] as const;
    const records: Record<'inventory' | 'inbound' | 'outbound', BitableRecordItem[]> =
      { inventory: [], inbound: [], outbound: [] };
    if (inventoryIds) {
      const [key, env, name] = sources[0];
      const tableId = readEnv(env);
      if (!tableId)
        throw new BadRequestException(`${name}未配置，无法生成盘点清单`);
      records[key] = await this.gateway.getRecords(config.appToken, tableId, inventoryIds, name, { allowMissing });
    } else {
      const queries = sources.filter(([, , , dateField]) => !dateField || month).map(
        ([key, env, name, dateField]) => {
          const tableId = readEnv(env);
          if (!tableId)
            throw new BadRequestException(`${name}未配置，无法生成盘点清单`);
          return [
            key,
            {
              appToken: config.appToken,
              tableId,
              tableName: name,
              forceRefresh: true,
              strict: true,
              allowStale: false,
              filter: dateField && month
                ? stocktakeMovementFilter(dateField, month)
                : undefined,
            },
          ] as const;
        },
      );
      const rows = await this.readFreshTables(queries.map(([, query]) => query));
      queries.forEach(([key], index) => { records[key] = rows[index]; });
    }
    const status = Object.fromEntries(
      [
        'inventory',
        'catalog',
        'inbound',
        'outbound',
        'borrow',
        'prices',
        'stocktake',
        'managers',
      ].map((key) => [key, { configured: true, count: 0 }]),
    ) as Record<InventorySourceKey, { configured: boolean; count: number }>;
    const snapshot = buildInventoryManagementSnapshot({
      ...records,
      catalog: [],
      borrow: [],
      prices: [],
      managers: [],
      sourceUrl: config.url,
      generatedAt: new Date().toISOString(),
      sectionStatus: status,
    });
    const inventoryById = new Map(
      records.inventory.map((record) => [record.record_id || record.id, record]),
    );
    const inboundById = new Map(
      records.inbound.map((record) => [record.record_id || record.id, record]),
    );
    const outboundById = new Map(
      records.outbound.map((record) => [record.record_id || record.id, record]),
    );
    // Require an explicit source zero before excluding an empty placeholder.
    // Missing quantities and named items still go through the normal checks.
    snapshot.items = snapshot.items.filter(item => {
      const record = inventoryById.get(item.recordId);
      return !record || Boolean(item.sku) || item.name !== '未命名物品' || item.quantity !== 0 ||
        extractNumberValue(pickField(record.fields || {}, ['剩余库存'])) !== 0;
    });
    for (const item of snapshot.items.filter(
      (i) => !building || i.building === building,
    )) {
      const record = inventoryById.get(item.recordId);
      if (
        !record ||
        extractNumberValue(pickField(record.fields || {}, ['剩余库存'])) ===
          null
      )
        throw new BadRequestException(
          `库存条目 ${item.recordId} 缺少有效台账数量`,
        );
    }
    const ledgerIdsByInboundSource = new Map<string, string | null>();
    for (const [recordId, record] of inventoryById) {
      const marker = extractDisplayText(record.fields?.['入库创建标识']).trim();
      if (recordId && /^(?:采购|手工):/.test(marker))
        ledgerIdsByInboundSource.set(marker, ledgerIdsByInboundSource.has(marker) ? null : recordId);
    }
    const movements: StocktakeMovement[] = [
      ...snapshot.movements.inbound,
      ...snapshot.movements.outbound,
    ].flatMap((movement) => {
      const raw = (movement.type === 'inbound' ? inboundById : outboundById)
        .get(movement.recordId);
      // The dashboard may infer a location from SKU. Sampling requires an explicit
      // location or an unambiguous SKU so distinct stock ledger rows cannot merge.
      const location =
        [INVENTORY_MOVEMENT_LOCATION_FIELD, ...getWarehouseInventoryLocationReadFieldNames()]
          .map((name) =>
            extractDisplayText(
              pickField(raw?.fields || {}, [name]),
              ' ',
            ).trim(),
          )
          .find(
            (value) =>
              value &&
              !value
                .split(/[、\s]+/)
                .every((token) => /^opt[A-Za-z0-9_-]+$/.test(token)),
          ) || '';
      const inboundSource = extractDisplayText(raw?.fields?.['入库来源']).trim();
      const ledgerRecordId = movement.type === 'outbound'
        ? extractDisplayText(raw?.fields?.['出库库存记录ID']).trim() || undefined
        : ledgerIdsByInboundSource.get(inboundSource);
      const rawSku = [INVENTORY_MOVEMENT_NATIVE_SKU_FIELD, '物品类别号（单选）', '物品类别号']
        .map((name) =>
          extractDisplayText(pickField(raw?.fields || {}, [name]), ',').trim(),
        )
        .find((value) => value && !/^(?:opt|rec)[A-Za-z0-9_-]+$/.test(value));
      // Historical rows may explicitly contain multiple category codes.
      // Each code must independently resolve to one stock row in the rules layer.
      const skus = [
        ...new Set(
          (rawSku || movement.sku || '')
            .split(/[,，、;；\n]+/)
            .map((value) => value.trim())
            .filter(Boolean),
        ),
      ];
      return (skus.length ? skus : ['']).map((sku) => ({
        ...movement,
        sku,
        location,
        ...(ledgerRecordId !== undefined ? { ledgerRecordId } : {}),
      }));
    });
    return { items: snapshot.items, movements };
  }

  private async readFreshTables(queries: FetchBitableRecordsOptions[]): Promise<BitableRecordItem[][]> {
    const verified = new Map<number, { generation: number; rows: BitableRecordItem[] }>();
    const revision = ({ appToken, tableId }: FetchBitableRecordsOptions) =>
      getBitableRecordCacheGeneration(appToken, tableId);
    for (let attempt = 0; ; attempt++) {
      const generations = queries.map(revision);
      await Promise.all(queries.map(async (query, index) => {
        const generation = generations[index];
        if (verified.get(index)?.generation === generation) return;
        try {
          const rows = await fetchBitableRecords(this.http, query);
          if (revision(query) === generation) verified.set(index, { generation, rows });
        } catch (error) {
          if (error instanceof Error && error.message === BITABLE_READ_CONFLICT) return;
          if (error instanceof HttpException) throw error;
          const upstream = error as {
            code?: unknown;
            feishuCode?: unknown;
            status?: unknown;
            response?: { data?: { code?: unknown }; status?: unknown };
          } | null;
          const code = String(upstream?.feishuCode ?? upstream?.response?.data?.code
            ?? upstream?.code ?? upstream?.response?.status ?? upstream?.status ?? '');
          this.logger.warn(`${query.tableName}读取失败（${/^(?:[A-Z_]{2,32}|\d{3,9})$/.test(code) ? code : '读取异常'}）`);
          if (code === 'ETIMEDOUT' || code === 'ECONNABORTED')
            throw new ServiceUnavailableException(`读取${query.tableName}超时，请重试生成`);
          throw new ServiceUnavailableException(`读取${query.tableName}失败，请稍后重试`);
        }
      }));
      // All tables must still be current before the snapshot becomes a count.
      const changed = queries.filter((query, index) => verified.get(index)?.generation !== revision(query));
      if (!changed.length) return queries.map((_, index) => verified.get(index)!.rows);
      const delay = STOCKTAKE_READ_RETRY_DELAYS_MS[attempt];
      if (delay === undefined)
        throw new ServiceUnavailableException(`${changed.map(query => query.tableName).join('、')}正在更新，请稍后重试生成`);
      await new Promise<void>(resolve => setTimeout(resolve, delay));
    }
  }

  async current(
    previous: InventoryManagementItem,
    principal?: AccessPrincipal,
  ): Promise<InventoryManagementItem> {
    if (isProfessionalBusinessPrincipal(principal)) return (await this.currentMany([previous], principal))[0];
    const { appToken } = await this.config();
    const tableId = readEnv('FEISHU_WAREHOUSE_INVENTORY_TABLE_ID');
    const record = await this.gateway.getRecord(
      appToken,
      tableId,
      previous.recordId,
      '库存台账',
    );
    return this.currentRecord(previous, record);
  }
  async currentMany(
    previous: InventoryManagementItem[],
    principal?: AccessPrincipal,
    options?: { allowMissing?: boolean },
  ): Promise<InventoryManagementItem[]> {
    const ids = previous.map(item => item.recordId);
    const allowMissing = options?.allowMissing === true;
    if (isProfessionalBusinessPrincipal(principal)) {
      const snapshot = await this.readSnapshot(undefined, undefined, ids, allowMissing);
      const byId = new Map(snapshot.items.map(item => [item.recordId, item]));
      return previous.flatMap(item => {
        const current = byId.get(item.recordId);
        if (!current && allowMissing) return [];
        assertProfessionalRecordScope(principal, current?.specialty, current?.building);
        if (!current || current.sku !== item.sku || current.building !== item.building) throw new BadRequestException('库存条目已变化，请核对台账');
        return [current];
      });
    }
    const { appToken } = await this.config();
    const tableId = readEnv('FEISHU_WAREHOUSE_INVENTORY_TABLE_ID');
    if (!tableId) throw new BadRequestException('库存台账未配置');
    const records = await this.gateway.getRecords(appToken, tableId, ids, '库存台账', options);
    const byId = new Map(records.map((r) => [r.record_id || r.id, r]));
    return previous.flatMap((item) => {
      const record = byId.get(item.recordId);
      if (!record && allowMissing) return [];
      if (!record)
        throw new BadRequestException(
          `${item.name}库存条目已不存在，请核对台账`,
        );
      return [this.currentRecord(item, record)];
    });
  }
  private currentRecord(
    previous: InventoryManagementItem,
    record: BitableRecordItem,
  ): InventoryManagementItem {
    const fields = record.fields || {};
    const quantity = extractNumberValue(pickField(fields, ['剩余库存']));
    const building = extractDisplayText(pickField(fields, ['楼栋']), '').trim();
    const sku = extractDisplayText(
      pickField(fields, ['物品类别号']),
      '',
    ).trim();
    const location = extractDisplayText(
      pickField(fields, getWarehouseInventoryLocationReadFieldNames()),
      ' ',
    ).trim();
    if (
      quantity === null ||
      !Number.isFinite(quantity) ||
      building !== previous.building ||
      sku !== previous.sku
    )
      throw new BadRequestException('库存条目已变化或缺少有效数量，请核对台账');
    return { ...previous, quantity, location };
  }
}
