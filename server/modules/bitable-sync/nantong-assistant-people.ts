type Row = Record<string, unknown>;
const object = (value: unknown): value is Row => !!value && typeof value === 'object' && !Array.isArray(value);

export const assistantPeopleLabels = {
  shiftLeaveHours: '本班请假工时', shiftTravelHours: '本班差旅工时', leaveStart: '申请开始', leaveEnd: '申请结束',
  actualStart: '实际开始', actualEnd: '实际结束', delayedStart: '延期开始', delayedEnd: '延期结束',
  changeWorkflow: '审核进度', changeType: '变更类型', reportState: '总结报告', executor: '执行人', hourBasis: '工时口径',
};

const attendanceStates = {
  late: '迟到', early: '早退', missing: '未打卡且未补卡', corrected: '补卡后正常', other: '其他异常',
};
const changeStates = { 'not-started': '未开始', 'in-progress': '实施中', finished: '已结束' };
const shiftNames = { white: '白班', night: '夜班', long_white: '长白班' };

function text(value: unknown) {
  if (typeof value !== 'string' || !value.trim() ||
    /(?:\b(?:rec|fld|tbl)[a-z\d]{6,}\b|\b(?:ou|oc|file|cli)_|:\/\/|\b[\da-f]{8}-[\da-f-]{27}\b)/iu.test(value)) return;
  return value.trim();
}
const names = (value: unknown) => Array.isArray(value) ? value.map(text).filter(Boolean) : undefined;
const number = (value: unknown) => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
function label(map: Record<string, string>, key: unknown) {
  return typeof key === 'string' && Object.hasOwn(map, key) ? map[key] : undefined;
}
function localTime(value: unknown) {
  if (typeof value !== 'string') return;
  if (/^\d{4}-\d\d-\d\dT.*(?:Z|[+-]\d\d:?\d\d)$/iu.test(value)) {
    const time = Date.parse(value);
    if (Number.isFinite(time)) return new Date(time + 8 * 3600_000).toISOString().slice(0, 16).replace('T', ' ');
  }
  return /^(\d{4}[-/]\d\d[-/]\d\d(?:[ T]\d\d:\d\d)?)(?::\d\d(?:\.\d+)?)?$/u.exec(value)?.[1]?.replace('T', ' ');
}

function buildingLabel(value: unknown) {
  const raw = text(value)?.normalize('NFKC');
  if (!raw) return;
  if (/^(?:station_110|(?:南通)?110\s*(?:kV)?\s*(?:变电)?站?)$/iu.test(raw)) return '110站';
  const key = /^(?:building_|南通)?([abcdeh])(?:楼|栋)?$/iu.exec(raw)?.[1];
  return key ? key.toUpperCase() + '楼' : undefined;
}

function shiftInfo(row: Row) {
  return {
    scheduleDate: localTime(row.scheduleDate), building: buildingLabel(row.building || row.buildingText),
    shift: label(shiftNames, row.shift) || text(row.shiftText) || text(row.shift),
    team: text(row.teamText) || text(row.team)?.replace(/^shift_([a-d])$/iu, (_, letter: string) => letter.toUpperCase() + '班'),
  };
}

// Input is the result of an already authorized page GET. Preserve only the projected
// fields and query boundaries, never the original records, identifiers or documents.
export function projectAssistantPeople(data: unknown, sourceId: string): Row | undefined {
  if (!object(data)) return;
  const output: Row = {};
  for (const key of ['sourceStatus', 'status', 'stale', 'partial', 'refreshPending', 'refreshState', 'dataIncomplete',
    'sourceUpdatedAt', 'syncedAt', 'updatedAt', 'month']) {
    const value = data[key];
    if (typeof value === 'boolean' || text(value)) output[key] = value;
  }
  if (object(data.sourceSync)) output.sourceSync = { state: text(data.sourceSync.state) };
  if (data.fetchedAt && !output.syncedAt) output.syncedAt = text(data.fetchedAt);
  const period = object(data.range) ? data.range : data;
  output.range = { from: localTime(period.from ?? period.startDate ?? period.start),
    through: localTime(period.through ?? period.endDate ?? period.end) };
  const rows: Row[] = [];
  function records(list: unknown): Row[] {
    if (!Array.isArray(list)) { output.dataIncomplete = true; return []; }
    const items = list.filter(object);
    if (items.length !== list.length) output.dataIncomplete = true;
    return items;
  }
  if (sourceId === 'schedule-month' || sourceId === 'shift-leave-assignments') {
    for (const row of records(data.schedules)) {
      const shift = shiftInfo(row);
      if (sourceId === 'schedule-month') {
        rows.push({ ...shift, actualDutyStaff: names(row.dutyStaffActual) ?? text(row.actualDutyStaff),
          leaveStaff: names(row.leaveStaff), substituteStaff: names(row.substituteStaff), travelStaff: names(row.travelStaff) });
        continue;
      }
      // Parallel lists of absent staff and substitutes do not establish who replaces whom.
      if (!Array.isArray(row.leaveAssignments) || !row.leaveAssignments.length) {
        if (names(row.leaveStaff)?.length || names(row.substituteStaff)?.length) output.dataIncomplete = true;
        continue;
      }
      for (const assignment of records(row.leaveAssignments)) {
        const person = text(assignment.leaveStaffName);
        if (!person) { output.dataIncomplete = true; continue; }
        const hours = number(assignment.leaveHours);
        rows.push({ ...shift, ...(assignment.isBusinessTravel === true
          ? { travelStaff: person, shiftTravelHours: hours } : { leaveStaff: person, shiftLeaveHours: hours }),
          substituteStaff: names(assignment.substituteStaff),
          leaveStart: localTime(assignment.startAt), leaveEnd: localTime(assignment.endAt) });
      }
    }
    output[sourceId === 'schedule-month' ? 'schedules' : 'assistantLeaveAssignments'] = rows;
  } else if (sourceId === 'change-execution' || sourceId === 'change-drill-register') {
    for (const row of records(data.changes)) {
      // Never reduce a partially recognized multi-building change to just one authorized building.
      const buildings = Array.isArray(row.buildings) ? row.buildings.map(buildingLabel) : [];
      const known = buildings.every(Boolean);
      if (!known) output.dataIncomplete = true;
      // Calendar snapshots often have no lifecycle snapshot. Preserve the page's explicit
      // progress, never infer implementation or closure from planned timestamps.
      const progress = text(row.progress);
      const statusLabel = label(changeStates, row.scheduleStatus) ?? progress;
      rows.push({ title: text(row.title), buildings: known ? [...new Set(buildings)] : undefined, startDate: localTime(row.startDate),
        endTime: localTime(row.endDate), statusLabel, progress: progress !== statusLabel ? progress : undefined,
        changeWorkflow: text(row.workflowStatus), actualStart: localTime(row.actualStartDate), actualEnd: localTime(row.actualEndDate),
        delayedStart: localTime(row.plannedDelayStartDate), delayedEnd: localTime(row.plannedDelayEndDate),
        reportState: typeof row.hasSummaryReport === 'boolean' ? row.hasSummaryReport ? '已提交' : '未见报告' : undefined,
        executor: text(row.executor), level: text(row.level), changeType: text(row.type) });
    }
    output[sourceId === 'change-execution' ? 'assistantChanges' : 'changes'] = rows;
  } else if (sourceId === 'attendance-history') {
    for (const row of records(data.items)) {
      rows.push({ date: localTime(row.date), businessDate: localTime(row.businessDate), building: buildingLabel(row.building),
        name: text(row.name), shiftLabel: text(row.shiftLabel), expectedAt: localTime(row.expectedAt),
        pointLabel: label({ OnDuty: '上班', OffDuty: '下班' }, row.direction),
        statusLabel: label(attendanceStates, row.category) });
    }
    output.items = rows;
  } else if (['leave-hour-details', 'travel-hour-details', 'overtime-hour-details'].includes(sourceId)) {
    const overtime = sourceId === 'overtime-hour-details';
    const travel = sourceId === 'travel-hour-details';
    for (const person of records(data.people)) {
      if (!object(person.details)) { output.dataIncomplete = true; continue; }
      for (const key of overtime ? ['overtime', 'pendingOvertime'] : ['leave']) {
        if (key === 'pendingOvertime' && person.details[key] === undefined) continue;
        for (const row of records(person.details[key])) {
          if (!overtime && (row.travel === true || row.leaveType === '差旅') !== travel) continue;
          rows.push({ name: text(person.name), building: buildingLabel(person.building), date: localTime(row.date),
            startAt: localTime(row.startAt), endAt: localTime(row.endAt), hours: number(row.hours),
            ...(overtime ? { statusLabel: key === 'pendingOvertime' ? '待确认加班' : '已确认加班',
              disposition: key === 'overtime' ? text(row.disposition) : undefined,
              hourBasis: key === 'pendingOvertime' ? '计划工时' : row.legacyDefaultedDisposition === true ? '历史记录默认调休' : undefined }
              : { leaveType: text(row.leaveType), hourBasis: row.legacyStartDateFallback === true ? '历史记录按开始日计' : undefined }) });
        }
      }
    }
    output[overtime ? 'assistantOvertimeDetails' : travel ? 'assistantTravelDetails' : 'assistantLeaveDetails'] = rows;
  } else return;
  return output;
}
