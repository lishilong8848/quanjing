import type {
  MaintenanceResponse,
  MaintenanceRow,
  MaintenanceType,
} from '../../../shared/monthly-operations-maintenance.interface';
import {
  extractDisplayText,
  getRecordId,
  type BitableRecordItem,
} from '../../common/feishu/bitable-direct-read';
import { assessmentDate } from './monthly-operations-assessment.model';
import {
  MONTHLY_OPERATION_BUILDINGS,
  unavailableMonthlyPatrolProgress,
  type MonthlyPatrolException,
  type MonthlyPatrolProgressSection,
} from '../../../shared/monthly-patrol-progress';
const text = (v: unknown) => extractDisplayText(v).trim();
const day = (v: string | null) =>
  v ? new Date(Date.parse(v) + 8 * 3600000).toISOString().slice(0, 10) : null;
// 计划表的编号、两个状态及更新时间即使在空白行也会自动生成。
export const maintenanceBusinessFields = [
  '维护总项', '维护项目', '专业类别', '类别', '楼栋', '维护周期',
  '计划开始维护时间', '计划结束维护时间', '实际开始时间', '实际结束时间', '备注',
];
export function mapMaintenance(
  kind: MaintenanceType,
  input: BitableRecordItem[],
  range?: { start: string; end: string },
) {
  const records: MaintenanceRow[] = [];
  let invalid = 0;
  const seen = new Set<string>();
  for (const item of input) {
    const f = item.fields ?? {},
      t = (n: string) => text(f[n]),
      id = getRecordId(item);
    if (id && seen.has(id)) continue;
    const plannedStart = assessmentDate(f['计划开始维护时间']),
      plannedEnd = assessmentDate(f['计划结束维护时间']),
      actualStart = assessmentDate(f['实际开始时间']),
      actualEnd = assessmentDate(f['实际结束时间']);
    const execution = t(kind === 'planned' ? '维护实施状态' : '维护状态'),
      status = t('维护实施状态（新）') || execution || '状态待核对';
    const date = day(plannedStart ?? (kind === 'unplanned' ? actualStart : null));
    if (range && date && (date < range.start || date > range.end)) continue;
    if (!date && !maintenanceBusinessFields.some(name => t(name)) &&
        !(kind === 'unplanned' && execution)) continue;
    if (!id) {
      invalid++;
      continue;
    }
    seen.add(id);
    if (!date || !execution) invalid++;
    if (range && !date) continue;
    const tags: string[] = [];
    if (!execution) tags.push('执行状态待核对');
    if (/延期未开始|延迟结束|超时结束|异常/.test(execution))
      tags.push(execution);
    if (
      actualStart &&
      actualEnd &&
      Date.parse(actualEnd) <= Date.parse(actualStart) &&
      !tags.includes('结束时间异常')
    )
      tags.push('结束时间异常');
    if (/记录单/.test(status)) tags.push('记录待补充');
    if (/确认中/.test(status)) tags.push(status);
    const abnormal = tags.some((t) => /延期|延迟|超时|异常/.test(t));
    const done =
      !!execution &&
      !tags.includes('结束时间异常') &&
      (['正常结束', '延迟结束', '超时结束'].includes(execution) ||
        !!(actualStart && actualEnd));
    const detail = [
      ['维护编号', t('维护编号')],
      ['维护项目', t('维护项目')],
      ['专业类别', t('专业类别')],
      ['执行状态', execution],
      ['流转状态', status],
      ['计划开始', plannedStart],
      ['计划结束', plannedEnd],
      ['实际开始', actualStart],
      ['实际结束', actualEnd],
      ['维护周期', t('维护周期')],
      ['类别', t('类别')],
      ['备注', t('备注')],
    ]
      .filter((d): d is [string, string] => !!d[1])
      .map(([label, value]) => ({ label, value }));
    records.push({
      id,
      code: t('维护编号') || '',
      title: t('维护总项') || t('维护项目') || '未填写维护名称',
      building: t('楼栋') || '未标注',
      date,
      status,
      tags,
      done,
      planned: null,
      checked: null,
      approved: null,
      detail,
      planType: kind,
      specialty: t('专业类别') || '未标注',
      abnormal,
      running: !!execution && !done && (execution === '进行中' || !!actualStart),
    });
  }
  return { records, invalid };
}

export function summarizeMonthlyMaintenance(
  source: MaintenanceResponse,
  businessDate: string,
  includeCompleted = false,
): MonthlyPatrolProgressSection {
  if (source.status !== 'ready' && source.status !== 'empty')
    return unavailableMonthlyPatrolProgress();
  const asOf = Date.parse(`${businessDate}T09:30:00+08:00`);
  const planned = source.kind === 'planned';
  const metrics = (records: MaintenanceRow[], collectDetails = false) => {
    const exceptions: MonthlyPatrolException[] = [];
    let done = 0, running = 0, notStarted = 0, overdue = 0, overdueUnknown = 0, missingStatus = 0;
    for (const row of records) {
      if (row.done) {
        done++;
        continue;
      }
      if (row.running) running++;
      const execution = row.detail.find(detail => detail.label === '执行状态')?.value;
      if (!execution) missingStatus++;
      else if (!row.running && execution.includes('未开始')) notStarted++;
      if (!planned) continue;
      const end = row.detail.find(detail => detail.label === '计划结束')?.value;
      const endTime = end ? Date.parse(end) : NaN;
      const expired = endTime < asOf;
      if (row.tags.includes('延期未开始') || (expired && execution)) {
        overdue++;
        if (collectDetails) {
          const deadline = Number.isFinite(endTime)
            ? new Date(endTime + 8 * 3600000).toISOString().slice(0, 16).replace('T', ' ')
            : null;
          exceptions.push({
            title: row.title,
            code: row.code,
            detail: [deadline ? `计划截止 ${deadline}` : '截止时间待核对', execution].filter(Boolean).join(' · '),
          });
        }
      } else if (!Number.isFinite(endTime) || expired) {
        overdueUnknown++;
      }
    }
    const progress = planned
      ? `计划 ${records.length} 项，已完成 ${done} 项（${(100 * done / records.length).toFixed(1)}%）`
      : `共 ${records.length} 项，已完成 ${done} 项`;
    const parts = [progress, `进行中 ${running} 项`];
    if (notStarted) parts.push(`未开始 ${notStarted} 项`);
    if (planned) parts.push(`逾期未完成 ${overdue} 项${overdueUnknown ? `（另 ${overdueUnknown} 项待核对）` : ''}`);
    if (missingStatus) parts.push(`${missingStatus} 项执行状态待核对`);
    return {
      complete: done === records.length,
      done,
      running,
      overdue,
      missingStatus,
      progress,
      exceptions,
      text: parts.join('，'),
    };
  };
  const rows: MonthlyPatrolProgressSection['rows'] = [];
  const compact = planned && includeCompleted;
  const addBuilding = (records: MaintenanceRow[], building?: string) => {
    if (!records.length) return;
    const m = metrics(records, compact);
    if (m.complete && !includeCompleted) return;
    rows.push({
      ...(building ? { building } : {}),
      text: compact ? m.progress : m.text,
      ...(m.exceptions.length ? { exceptions: m.exceptions } : {}),
    });
  };
  for (const building of MONTHLY_OPERATION_BUILDINGS) {
    addBuilding(source.records.filter(row => row.building === building), building);
  }
  const totals = source.records.length ? metrics(source.records) : undefined;
  const summary = totals ? [totals.text] : [];
  const excluded = source.invalid - (totals?.missingStatus ?? 0);
  if (excluded > 0) summary.push(`另有 ${excluded} 条记录未计入，归属日期或记录标识待核对`);
  const unassigned = source.records.filter(row =>
    !MONTHLY_OPERATION_BUILDINGS.some(building => building === row.building));
  const missingBuilding = unassigned.length;
  // Keep the same records as the total, even if the sheet has no usable building.
  if (compact) addBuilding(unassigned);
  if (missingBuilding) summary.push(`已计入的 ${missingBuilding} 项楼栋待核对`);
  return {
    summary: summary.join('；') || (planned ? '本月无维护计划' : '本月无非计划性维护'),
    rows,
    ...(includeCompleted && totals ? {
      counts: {
        total: source.records.length,
        completed: totals.done,
        running: totals.running,
        overdue: totals.overdue,
        missingBuilding,
      },
    } : {}),
  };
}
