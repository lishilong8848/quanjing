import { HttpService } from '@nestjs/axios';
import {
  BadRequestException,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import {
  extractDisplayText,
  fetchBitableRecords,
  fetchBitableRecordsByIds,
  getTenantAccessToken,
  invalidateBitableRecordCache,
  resolveBitableAppToken,
  type BitableRecordItem,
} from '../../common/feishu/bitable-direct-read';
import { parseFeishuBitableLink, readEnv } from '../../common/config/external-services.config';
import { equipmentRepairAssetIds, EQUIPMENT_HISTORY_RECORD_ID, INSPECTION_REPAIR_FIELD, REPAIR_INSPECTION_FIELD } from './equipment-history.model';

export const EQUIPMENT_REPAIR_BASE = 'RR4Sbm81xaII07sW0kacCb9xnih';
export const EQUIPMENT_REPAIR_TABLE = 'tblschT48zXwigUG';
export const EQUIPMENT_INSPECTION_TABLE = 'tblpaHktT0mn0hwg';
const INSPECTION_WIKI_URL = `https://vnet.feishu.cn/wiki/D01TwFPyXiJBY6kCBDZcMCGLnSe?table=${EQUIPMENT_INSPECTION_TABLE}`;

export const EQUIPMENT_REPAIR_FIELDS = [
  '维修单号',
  '设备编号-L',
  '设备名称-L',
  '所属数据中心/楼栋-使用-L',
  '流程-L',
  '故障发生现象描述-L',
  '故障发生时间-L',
  '维修开始时间-L',
  '维修结束时间（2026）-L',
  '故障维修原因-L',
  '维修进展描述-L',
  '更换备件名称-L',
  '后续整改措施-L',
  '台账关联状态',
  '台账关联说明',
  '关联台账记录ID',
  REPAIR_INSPECTION_FIELD,
  '检修通告名称-L',
] as const;

export const EQUIPMENT_INSPECTION_FIELDS = [
  '名称（标题）',
  '专业',
  '楼栋',
  '检修状态',
  '维修设备',
  '故障原因',
  '解决方案',
  '进度（完成情况）',
  '实际开始时间',
  '实际结束时间',
  INSPECTION_REPAIR_FIELD,
] as const;

const DATE_FIELDS = new Set(['维修开始时间-L', '维修结束时间（2026）-L']);
const TEXT_FIELDS = new Set(['检修通告名称-L', '故障维修原因-L', '维修进展描述-L']);
const ASSET_BINDING_FIELDS = ['台账关联状态', '关联台账记录ID', '台账关联说明'] as const;
const BASE_V3 = `https://open.feishu.cn/open-apis/base/v3/bases/${EQUIPMENT_REPAIR_BASE}/tables`;
const REPAIR_V1 = `https://open.feishu.cn/open-apis/bitable/v1/apps/${EQUIPMENT_REPAIR_BASE}/tables/${EQUIPMENT_REPAIR_TABLE}`;

@Injectable()
export class EquipmentRepairLinkGateway {
  constructor(private readonly http: HttpService) {}

  async listInspections(forceRefresh = false): Promise<BitableRecordItem[]> {
    const records = await fetchBitableRecords(this.http, {
      ...await this.inspectionSource(),
      fieldNames: EQUIPMENT_INSPECTION_FIELDS,
      filter: {
        conjunction: 'and',
        conditions: [{ field_name: '检修状态', operator: 'is', value: ['结束'] }],
      },
      cacheTtlMs: 5 * 60 * 1000,
      forceRefresh,
      allowStale: false,
      strict: true,
    }).catch(() => {
      throw new ServiceUnavailableException('已结束检修记录读取失败，请稍后重试或核对多维表读取权限');
    });
    return records.filter(record => extractDisplayText(record.fields?.['检修状态']).trim() === '结束');
  }

  readRepair(id: string): Promise<BitableRecordItem> {
    return this.readOne(EQUIPMENT_REPAIR_TABLE, id, EQUIPMENT_REPAIR_FIELDS, '维修');
  }

  async readInspection(id: string): Promise<BitableRecordItem> {
    this.assertId(id);
    const source = await this.inspectionSource();
    const rows = await fetchBitableRecordsByIds(this.http, source, [id]).catch(() => {
      throw new ServiceUnavailableException('检修通告读取失败，请稍后重试或核对多维表读取权限');
    });
    if (!rows.length) throw new NotFoundException('检修记录不存在，请刷新后重试');
    return rows[0];
  }

  async updateInspectionRepair(id: string, repairId: string): Promise<void> {
    this.assertId(id);
    this.assertId(repairId);
    const source = await this.inspectionSource();
    const config = await this.requestConfig();
    try {
      const url = `https://open.feishu.cn/open-apis/bitable/v1/apps/${source.appToken}/tables/${source.tableId}/records/${id}`;
      const { data } = await this.http.axiosRef.put(url, { fields: { [INSPECTION_REPAIR_FIELD]: repairId } }, config);
      if (data?.code !== 0) throw new Error('UPDATE_NOT_ACCEPTED');
    } catch {
      throw new ServiceUnavailableException('检修通告反向关联结果未确认，请使用同一张通告重试');
    } finally {
      invalidateBitableRecordCache({ appToken: source.appToken, tableId: source.tableId, deletePersisted: true });
    }
  }

  async updateRepair(id: string, fields: Record<string, unknown>): Promise<void> {
    this.assertId(id);
    const cells = Object.entries(fields);
    if (!cells.length) return;
    const bindsAsset = ASSET_BINDING_FIELDS.some(name => Object.hasOwn(fields, name));
    if (bindsAsset && (cells.length !== ASSET_BINDING_FIELDS.length || !ASSET_BINDING_FIELDS.every(name => Object.hasOwn(fields, name)))) {
      throw new BadRequestException('设备关联必须同时写入关联状态、台账记录ID和说明');
    }
    if (!bindsAsset && !Object.hasOwn(fields, REPAIR_INSPECTION_FIELD)) {
      throw new BadRequestException('检修回填必须与现行检修通告ID同时写入');
    }
    for (const [name, value] of cells) {
      const valid = bindsAsset
        ? name === '台账关联状态' ? value === '已关联' : name === '关联台账记录ID'
          ? typeof value === 'string' && equipmentRepairAssetIds(value)?.join(',') === value && value.length > 0
          : typeof value === 'string' && Boolean(value.trim()) && value.length <= 200
        : name === REPAIR_INSPECTION_FIELD
        ? typeof value === 'string' && EQUIPMENT_HISTORY_RECORD_ID.test(value)
        : DATE_FIELDS.has(name)
          ? typeof value === 'number' && Number.isSafeInteger(value) && value > 0
          : TEXT_FIELDS.has(name) && typeof value === 'string' && Boolean(value.trim());
      if (!valid) throw new BadRequestException('维修关联回填字段无效');
    }
    const config = await this.requestConfig();
    try {
      const { data } = await this.http.axiosRef.put(`${REPAIR_V1}/records/${id}`, { fields }, config);
      if (data?.code !== 0) throw new Error('UPDATE_NOT_ACCEPTED');
    } catch {
      throw new ServiceUnavailableException('维修记录写入结果未确认，请核对原记录后重试');
    } finally {
      invalidateBitableRecordCache({ appToken: EQUIPMENT_REPAIR_BASE, tableId: EQUIPMENT_REPAIR_TABLE, deletePersisted: true });
    }
  }

  private async inspectionSource() {
    const parsed = parseFeishuBitableLink(readEnv('TODAY_OPERATIONS_OVERVIEW_INSPECTION_URL') || INSPECTION_WIKI_URL);
    const tableName = '现行检修通告';
    if (parsed.tableId !== EQUIPMENT_INSPECTION_TABLE) {
      throw new ServiceUnavailableException('现行检修通告表配置不一致');
    }
    const appToken = await resolveBitableAppToken(this.http, {
      appToken: parsed.appToken, wikiToken: parsed.wikiToken, tableName,
    }).catch(() => {
      throw new ServiceUnavailableException('现行检修通告数据源不可用');
    });
    return { appToken, tableId: EQUIPMENT_INSPECTION_TABLE, tableName };
  }

  private async readOne(table: string, id: string, fieldNames: readonly string[], label: string): Promise<BitableRecordItem> {
    this.assertId(id);
    const config = await this.requestConfig();
    // Read the same exact field projection as the paginated repair snapshot.
    const payload = await this.http.axiosRef.post(
      `${BASE_V3}/${table}/records/batch_get`,
      { record_id_list: [id], select_fields: fieldNames },
      config,
    ).then(response => response.data).catch(() => null);
    const data = payload?.data;
    if (payload?.code === 0 && Array.isArray(data?.record_not_found) && data.record_not_found.includes(id)) {
      throw new NotFoundException(`${label}记录不存在，请刷新后重试`);
    }
    if (payload?.code !== 0 || !Array.isArray(data?.record_id_list) ||
        data.record_id_list.length !== 1 || data.record_id_list[0] !== id ||
        !Array.isArray(data.fields) || data.fields.length !== fieldNames.length ||
        !fieldNames.every(name => data.fields.includes(name)) ||
        !Array.isArray(data.data) || data.data.length !== 1 ||
        !Array.isArray(data.data[0]) || data.data[0].length !== data.fields.length) {
      throw new ServiceUnavailableException(`${label}记录读取失败，请稍后重试或核对多维表读取权限`);
    }
    return {
      record_id: id,
      fields: Object.fromEntries(data.fields.map((name: string, index: number) => [name, data.data[0][index]])),
    };
  }

  private assertId(id: string): void {
    if (typeof id !== 'string' || !EQUIPMENT_HISTORY_RECORD_ID.test(id)) throw new BadRequestException('维修或检修记录标识无效');
  }

  private async requestConfig() {
    const token = await getTenantAccessToken(this.http).catch(() => {
      throw new ServiceUnavailableException('飞书多维表授权不可用，请稍后重试');
    });
    return { headers: { Authorization: `Bearer ${token}` }, timeout: 8000, maxRedirects: 0 };
  }
}
