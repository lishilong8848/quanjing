import { WAREHOUSE_BUILDINGS } from '../../../shared/inventory-management.interface';
import type { NantongAssistantBusinessQuery } from '../../../shared/nantong-assistant.interface';

// Even an allowlisted name can contain an embedded link, private ID or contact details.
const privateLabels = [
  /[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2066-\u2069<>@\\]/u,
  /(?:https?|file|javascript|data|mailto|tel):|\/\/|www\.|(?:feishu|larksuite)\.(?:cn|com)|\b[\w.-]+\.[a-z]{2,}\//iu,
  /(?:密码|密钥|令牌|bearer|password|api[-_ ]?key|secret|token)\s*[:= ]/iu,
  /(?:^|[^a-z0-9])(?:sk-|ou_|oc_|cli_|file_|eyJ|rec|tbl|fld|vew)[a-z0-9_-]{5,}|[a-z0-9_-]{32,}/iu,
  /1[3-9]\d[ -]?\d{4}[ -]?\d{4}|\d{17}[\dx]/iu,
];

export function assistantOperationText(value: unknown): string | undefined {
  if (typeof value !== 'string') return;
  const text = value.trim();
  if (!text || text.length > 120) return;
  const normalized = text.normalize('NFKC');
  if (!privateLabels.some(pattern => pattern.test(normalized))) return text;
}

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('业务数据格式异常');
  return value as Record<string, unknown>;
}

function list(value: unknown, limit: number) {
  if (!Array.isArray(value) || value.length > limit) throw new Error('业务清单格式异常');
  return value.map(object);
}

export function projectAssistantOperations(sourceId: string, data: unknown, query: NantongAssistantBusinessQuery) {
  switch (sourceId) {
    case 'work-calendar': {
      const years = list(object(object(data).snapshot).years, 50);
      const available = new Set(years.map(year => year.year));
      const start = query.year || Number((query.start || query.date || query.month)?.slice(0,4));
      const end = Number(query.end?.slice(0,4)) || start;
      const unknownYear = start && Array.from({length:end-start+1},(_,i) => i+start).some(year => !available.has(year));
      const assistantOperations = years.flatMap(year => {
        if (!Array.isArray(year.adjustedWorkdays)) throw new Error('工作日历缺失');
        return [
          ...Object.entries(object(year.holidays)).map(([date,name]) => ({date, name:assistantOperationText(name),category:'节假日'})),
          ...year.adjustedWorkdays.map(date => ({date, category:'调休上班'})),
        ];
      });
      if (assistantOperations.some(row => typeof row.date !== 'string' || !/^\d{4}-\d\d-\d\d$/u.test(row.date)))
        throw new Error('日历日期无效');
      return {assistantOperations:assistantOperations.sort((a,b) => a.date.localeCompare(b.date)), partial:!!unknownYear};
    }
    case 'weather-now':
    case 'weather-hourly':
    case 'weather-warning': {
      const forecast = object(data);
      const items = sourceId === 'weather-now' ? [object(forecast.now)] :
        list(sourceId === 'weather-warning' ? forecast.warning : forecast.hourly, 100);
      // The business endpoint also uses [] when warning retrieval is down. It cannot prove no warning.
      if (!items.length) throw new Error('未取得可核对的天气信息');
      return {assistantOperations:items.map(row => {
        const date = assistantOperationText(row.fxTime ?? row.obsTime ?? row.pubTime ?? forecast.updateTime);
        if (sourceId === 'weather-warning') return {date,title:assistantOperationText(row.title),level:assistantOperationText(row.level)};
        const temp = String(row.temp);
        if (!/^-?\d{1,2}(?:\.\d+)?$/u.test(temp)) throw new Error('没有有效气温');
        return {date, name:assistantOperationText(row.text),summaryText:temp+'℃',category:assistantOperationText(row.windDir)};
      })};
    }
    case 'inventory-storage-locations': {
      if (!WAREHOUSE_BUILDINGS.some(building => building === query.building)) throw new Error('请选择有效楼栋');
      const locations = list(data, 100);
      const assistantOperations = locations.map(row => {
        const location = assistantOperationText(row.name);
        if (!location || row.building !== query.building || (row.category !== '库内' && row.category !== '库外')) {
          throw new Error('库位或楼栋无法核实');
        }
        return { building: row.building, location, category: row.category };
      });
      // The location API caps the result without returning a count or cursor.
      return { assistantOperations, hasMore: locations.length === 100 };
    }
    case 'equipment-unbound-repairs': {
      const { items, total, page, totalPages } = object(data);
      const rows = list(items, 20);
      if (typeof total !== 'number' || !Number.isSafeInteger(total) || total < rows.length ||
          typeof totalPages !== 'number' || totalPages !== Math.max(1, Math.ceil(total / 20)) ||
          typeof page !== 'number' || !Number.isInteger(page) || page < 1 || page > totalPages) {
        throw new Error('未关联维修单分页无法核实');
      }
      const assistantOperations = rows.map(row => ({
        repairNumber: assistantOperationText(row.repairNumber),
        building: assistantOperationText(row.building),
        deviceName: assistantOperationText(row.deviceName),
        deviceCode: assistantOperationText(row.deviceCode),
        status: assistantOperationText(row.status),
        ...(row.needsClosure === true && { needsClosure: '是' }),
        faultAt: typeof row.faultAt === 'string' && /^\d{4}-\d\d-\d\dT[\d:.+Z-]+$/u.test(row.faultAt) ? row.faultAt : null,
      }));
      return { assistantOperations, total, page, totalPages, pageSize: 20 };
    }
    case 'ali-report': {
      const { reportTypes, defaultYear, defaultMonth } = object(data);
      if (typeof defaultYear !== 'number' || !/^20\d{2}$/u.test(String(defaultYear)) ||
          typeof defaultMonth !== 'number' || !Number.isInteger(defaultMonth) || defaultMonth < 1 || defaultMonth > 12) {
        throw new Error('报告默认月份无法核实');
      }
      return { assistantOperations: list(reportTypes, 40).map(row => ({
        name: assistantOperationText(row.name), category: '报告类型',
        summaryText: `默认统计期 ${defaultYear}年${defaultMonth}月，非生成记录`,
      })) };
    }
    case 'publication-presets': {
      const { canPublish, canManagePresets, sources } = object(data);
      if (canPublish !== true && canManagePresets !== true) throw new Error('当前账号不可选择预存台账');
      const presets = list(sources, 40);
      const assistantOperations = presets.flatMap(row => {
        const name = assistantOperationText(row.label);
        return name ? [{ name, category: '预存台账' }] : [];
      });
      return { assistantOperations, ...(assistantOperations.length < presets.length && { partial: true }) };
    }
    default: return data;
  }
}
