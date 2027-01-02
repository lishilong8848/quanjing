import { buildAttendanceMorningBrief } from '../../server/modules/duty-schedule/attendance-morning-brief.card';
import {
  getNextAttendanceAutomationRun,
  buildLiveAttendanceWindow,
} from '../../server/modules/duty-schedule/attendance-automation.scheduler';
import { getTodayAttendanceFinalTasks } from '../../server/modules/duty-schedule/today-attendance.tasks';
import { summarizeMonthlyDrills } from '../../server/modules/bitable-sync/month-end-progress.model';
import { mapMaintenance, summarizeMonthlyMaintenance } from '../../server/modules/bitable-sync/monthly-operations-maintenance.model';

const input = {
  reportDate: '2026-09-08',
  fetchedAt: '2026-09-08 09:35',
  scheduleUrl: 'https://example.test/monthly-schedule',
  dashboardUrl: 'https://example.test/today-operations-panorama',
  followUpCardId: 'b'.repeat(32),
  archiveRecordCount: 40_000,
  sections: [
    {
      title: '昨日白班' as const,
      date: '2026-09-07',
      normalCount: 2,
      anomalies: [
        {
          key: 'one',
          name: '测试甲',
          building: 'H楼',
          shiftLabel: '白班',
          direction: 'OnDuty' as const,
          expectedAt: '2026-09-07 09:00:00',
          status: 'on_duty' as const,
          reason: '未打卡' as const,
        },
        {
          key: 'two',
          name: '测试甲',
          building: 'H楼',
          shiftLabel: '白班',
          direction: 'OffDuty' as const,
          expectedAt: '2026-09-07 18:00:00',
          status: 'on_duty' as const,
          reason: '未打卡' as const,
        },
      ],
    },
  ],
  patrol: null,
};

it('includes yesterday alarm tagging anomalies with a direct date link, but omits zero', () => {
  const alarmTagAnomalies = {
    date: '2026-09-07',
    count: 3,
    detailsUrl: 'https://example.test/alarm-tag-anomalies?date=2026-09-07',
  };
  const card = buildAttendanceMorningBrief(Object.assign({}, input, { alarmTagAnomalies }));
  const text = JSON.stringify(card);
  expect(text).toContain('昨日告警异常打标 3 项，需要跟踪处理');
  expect(text).toContain('2026-09-07');
  expect(text).toContain('查看告警异常');
  expect(text).toContain(alarmTagAnomalies.detailsUrl);
  expect(text).toContain('open_url');
  const zero = JSON.stringify(buildAttendanceMorningBrief(Object.assign({}, input, {
    alarmTagAnomalies: { ...alarmTagAnomalies, count: 0 },
  })));
  expect(zero).not.toContain('昨日告警异常');
  expect(zero).not.toContain('查看告警异常');
});

it('keeps the blue heading and highlights alarm counts in red', () => {
  const normal = {
    ...input,
    sections: [], archiveRecordCount: undefined,
    patrol: { businessDate: input.reportDate, startDate: input.reportDate, endDate: '2026-09-15', generatedAt: '2026-09-08T01:35:00Z', evaluatedFacilityPoints: 3, checks: [], totalIssues: 0, hasAlerts: false },
    alarmTagAnomalies: { date: '2026-09-07', count: 1, detailsUrl: 'https://example.test/alarm-tag-anomalies?date=2026-09-07' },
  };
  const card = buildAttendanceMorningBrief(normal);
  expect(card.header.template).toBe('blue');
  expect(card.body.elements[0]).toMatchObject({
    header: { title: { content: expect.stringContaining('<font color="red">昨日告警 1 项</font>') } },
  });
  expect(buildAttendanceMorningBrief({ ...normal, alarmTagAnomalies: { ...normal.alarmTagAnomalies, count: 0 } }).header.template).toBe('green');
});

it('moves only the morning final boundary to 09:35', () => {
  expect(
    getNextAttendanceAutomationRun(
      new Date('2026-09-08T01:34:59Z'),
    ).scheduledAt.toISOString(),
  ).toBe('2026-09-08T01:35:00.000Z');
  expect(
    buildLiveAttendanceWindow('morning-off-duty-check', '2026-09-08').end,
  ).toBe('2026-09-08 09:35:59');
  expect(
    getTodayAttendanceFinalTasks(new Date('2026-09-08T01:35:00Z')),
  ).toEqual(['morning-off-duty-check']);
});

it('groups by building and person, distinguishes directions, dates and capacity warning', () => {
  const card = buildAttendanceMorningBrief(input);
  const text = JSON.stringify(card);
  expect(text).toContain('南通每日运维巡视同步');
  expect(text).not.toContain('每日运维简报');
  expect(text).toContain('昨日白班');
  expect(text).toContain('2026-09-07');
  expect(text.match(/H楼/g)).toHaveLength(1);
  expect(text.match(/测试甲/g)).toHaveLength(1);
  expect(text).toContain('上班');
  expect(text).toContain('下班');
  expect(text).toContain('40,000');
  expect(text).toContain('备份');
  expect(text).toContain('巡视数据暂不可用');
  expect(card.header.template).toBe('orange');
  expect(card.body.elements.length).toBeLessThanOrEqual(5);
  expect(card.body.elements[0]).toMatchObject({
    tag: 'collapsible_panel', element_id: 'daily_alerts', expanded: false,
    header: { padding: '6px 0px 6px 0px' },
  });
  expect(text).toContain('text_tag');
  expect(text).toContain('异常跟进');
  const button = findButton(card, '异常跟进');
  expect(button.behaviors).toEqual([{ type: 'callback', value: {
    workflowType: 'today_operations_followup', version: 1, batchId: input.followUpCardId, action: 'list', page: 0,
  } }]);
  expect(text).not.toContain('attendance-anomaly-follow-up');
  expect(findButton(card, '查看实际排班')?.behaviors).toEqual([{ type: 'open_url', default_url: input.scheduleUrl }]);
});

it('counts late and early punches without listing their names or hiding a different missing direction', () => {
  const [section] = input.sections;
  const [onDuty, offDuty] = section.anomalies;
  const late = { ...onDuty, reason: '迟到' as const };
  const early = { ...offDuty, key: 'early', name: '已打下班卡甲', reason: '早退' as const };
  const card = buildAttendanceMorningBrief({
    ...input,
    sections: [{ ...section, anomalies: [late, offDuty, early, offDuty] }],
  });
  const text = JSON.stringify(card);
  expect(text).toContain('考勤异常 3 项');
  expect(text).toContain('已打卡 · 迟到 1 项 · 早退 1 项');
  expect(text).not.toContain('已打下班卡甲');
  expect(text).not.toContain('>上班</text_tag>');
  expect(text.match(/测试甲/g)).toHaveLength(1);
  expect(text).toContain('>下班</text_tag> 未打卡');
});

it('does not warn below capacity threshold and never labels uncollected data normal', () => {
  const text = JSON.stringify(
    buildAttendanceMorningBrief({
      ...input,
      archiveRecordCount: 39_999,
      sections: [],
      followUpCardId: '',
    }),
  );
  expect(text).not.toContain('请备份');
  expect(text).toContain('暂无核验记录');
  expect(text).not.toContain('未发现异常');
  expect(text).not.toContain('异常跟进');
});

it('labels attendance unavailable without hiding available patrol checks', () => {
  const card = buildAttendanceMorningBrief({
    ...input,
    archiveRecordCount: undefined,
    sections: [],
    attendanceUnavailableReason: '钉钉考勤数据拉取失败',
    patrol: {
      businessDate: '2026-09-08',
      startDate: '2026-09-08',
      endDate: '2026-09-15',
      generatedAt: '2026-09-08T01:35:00.000Z',
      evaluatedFacilityPoints: 21,
      checks: [
        {
          check: 'facility',
          label: '用电 / PUE / 水耗',
          status: 'normal',
          count: 0,
          issues: [],
        },
        {
          check: 'weather',
          label: '天气告警',
          status: 'normal',
          count: 0,
          issues: [],
        },
      ],
      totalIssues: 0,
      hasAlerts: false,
    },
  });
  const text = JSON.stringify(card);

  expect(text).toContain('考勤数据暂不可用');
  expect(text).toContain('钉钉考勤数据拉取失败');
  expect(text).toContain('用电 / PUE / 水耗');
  expect(text).toContain('天气告警');
  expect(text).not.toContain('考勤异常 0 项');
  expect(card.header.template).toBe('orange');
});

const monthlyProgress = {
  maintenance: { summary: '计划 8 项，已完成 5 项（62.5%），进行中 2 项，逾期未完成 1 项',
    counts: { total: 8, completed: 5, running: 2, overdue: 1, missingBuilding: 0 },
    rows: [{ building: 'A楼', text: '计划 3 项，已完成 1 项，进行中 1 项，逾期未完成 1 项' }] },
  training: { summary: '签到 83%，考核通过 72%',
    rows: [{ building: 'B楼', text: '签到 75%，考核通过 50%' }] },
  risk: { summary: '未排查 2 项，待审核 1 项',
    rows: [{ building: 'A楼', text: '未排查 2 项，待审核 1 项' }] },
  drill: { summary: '完成 1/3 项，剩余 2 项',
    counts: { total: 3, completed: 1 },
    rows: [{ building: 'C楼', text: '完成 1/3 项，剩余 2 项' }] },
  stocktake: { summary: '已确认 1/2 项，待盘点 1 项，账实差异 1 项',
    counts: { total: 2, completed: 1, differences: 1 },
    rows: [{ building: 'D楼', text: '已确认 1/2 项，待盘点 1 项，账实差异 1 项' }] },
};
const monthlyProgressLinks = {
  monthlyOperations: 'https://example.test/monthly-operations',
  training: 'https://example.test/campus-training-dashboard',
};
describe('unified monthly morning progress', () => {
  const build = (reportDate: string) =>
    buildAttendanceMorningBrief({ ...input, reportDate, monthlyProgress, monthlyProgressLinks });

  const plannedCard = (extra: Record<string, unknown>[] = []) => {
    const range = { start: '2026-12-01', end: '2026-12-31', asOf: '2026-12-29' };
    const records = [
      ...Array.from({ length: 47 }, (_, i) => ({ 楼栋: 'A楼', 维护实施状态: i < 45 ? '正常结束' : '未开始' })),
      ...extra,
    ].map((fields, i) => ({
      record_id: String(i), fields: {
        计划开始维护时间: range.start, 计划结束维护时间: '2026-12-29 09:30',
        维护总项: '未逾期任务', 维护编号: `WH-${i}`, ...fields,
      },
    }));
    const maintenance = summarizeMonthlyMaintenance({
      kind: 'planned', status: 'ready', syncedAt: null, range, ...mapMaintenance('planned', records, range),
    }, range.asOf, true);
    return buildAttendanceMorningBrief({ ...input, reportDate: range.asOf,
      monthlyProgress: { ...monthlyProgress, maintenance }, monthlyProgressLinks });
  };

  it('shows only plan and completion per building without overdue detail at the exact cutoff', () => {
    const card = plannedCard();
    const panel = JSON.stringify(card.body.elements.find(e => e.element_id === 'month_maintenance'));
    expect(panel).toContain('计划 47 项，已完成 45 项（95.7%）');
    expect(panel).not.toMatch(/逾期|未逾期任务|WH-|楼栋待核对/);
  });

  it('lists overdue work once under the right building or a separate unassigned group', () => {
    const card = plannedCard([
      { 楼栋: 'B楼', 维护实施状态: '进行中', 计划结束维护时间: '2026-12-29 09:29', 维护总项: '水泵维护' },
      { 楼栋: 'B楼', 维护实施状态: '正常结束', 计划结束维护时间: '2026-12-02' },
      { 楼栋: '', 维护实施状态: '延期未开始', 计划结束维护时间: null, 维护总项: 'EA118_C01机房空调维护' },
      { 楼栋: '未知', 维护实施状态: '延期未开始', 维护总项: '监控主机维护' },
      { 楼栋: 'C楼', 维护实施状态: '', 计划结束维护时间: '2026-12-01' },
    ]);
    const panel = card.body.elements.find(e => e.element_id === 'month_maintenance')!;
    expect(JSON.stringify(panel.header)).toContain('逾期 3 项');
    const body = JSON.stringify(panel.elements);
    expect(body).toMatch(/A楼.*B楼.*逾期明细 · 1 项.*水泵维护.*WH-47.*2026-12-29 09:29.*C楼.*楼栋待核对.*逾期明细 · 2 项.*EA118_C01机房空调维护.*截止时间待核对.*监控主机维护/);
    expect(body.match(/WH-/g)).toHaveLength(3);
    expect(body).not.toMatch(/未逾期任务|building=undefined/);
  });

  it('lists stock discrepancies only for affected buildings and treats item names as text', () => {
    const stocktake = { ...monthlyProgress.stocktake, rows: [
      { building: 'A楼', text: '已确认 1/1 项，待盘点 0 项，账实差异 0 项' },
      { building: 'D楼', text: '已确认 1/1 项，待盘点 0 项，账实差异 1 项',
        exceptions: [{ title: '<at id=all>滤网</at>', code: 'A2044', detail: '盘亏 2片' }] },
    ] };
    const card = buildAttendanceMorningBrief({ ...input, monthlyProgress: { ...monthlyProgress, stocktake } });
    const body = JSON.stringify(card.body.elements.find(e => e.element_id === 'month_stocktake'));
    expect(body).toMatch(/D楼.*差异明细 · 1 项.*滤网.*A2044.*盘亏 2片/);
    expect(body).not.toMatch(/<at |差异明细 · 0 项/);
  });

  it('keeps the totals, the other panels and follow-up actions when exception details exceed the budget', () => {
    const card = plannedCard(Array.from({ length: 260 }, () => ({
      楼栋: 'B楼', 维护实施状态: '延期未开始', 维护总项: '冷水机组季度维护'.repeat(12),
    })));
    const text = JSON.stringify(card);
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(30 * 1024);
    expect(text).toContain('逾期 260 项');
    expect(text).toMatch(/另有 \d+ 项明细/);
    expect(text).toContain('month_training');
    expect(findButton(card, '异常跟进')).toBeDefined();
  });

  it('labels the monthly drill count and counts a joint plan for each included building', () => {
    const drill = summarizeMonthlyDrills('2026-11', [
      { record_id: 'joint', fields: { 计划ID: 'joint', 演练年份: '2026', 演练月份: '11', 演练状态: '未开始', 实施区域: 'A楼、B楼' } },
      { record_id: 'other-area', fields: { 计划ID: 'other-area', 演练年份: '2026', 演练月份: '11', 演练状态: '未开始', 实施区域: 'H楼' } },
    ]);
    const card = JSON.stringify(buildAttendanceMorningBrief({
      ...input, reportDate: '2026-11-25', monthlyProgress: { ...monthlyProgress, drill }, monthlyProgressLinks,
    }));
    expect(card).toContain('演练（A–E 楼按实施楼栋计）');
    expect(card).toContain('完成 0/2 项，剩余 2 项');
    expect(drill.rows.map(row => row.building)).toEqual(['A楼', 'B楼']);
  });

  it('separates completed, recorded, pending review and pending drill counts with expandable details', () => {
    const plan = (id: string, status: string, area: string, title: string, actual?: string) => ({
      record_id: id,
      fields: {
        计划ID: id, 演练年份: '2026', 演练月份: '12', 实施区域: area,
        演练状态: status, 演练场景: title, 实际演练时间: actual,
      },
    });
    const drill = summarizeMonthlyDrills('2026-12', [
      ...Array.from({ length: 86 }, (_, i) => plan(String(i), '完成', 'A楼', '已完成项目', '2026-12-20')),
      plan('101', '待评估', 'C楼', '单路停电', '2026-12-24 18:40'),
      plan('102', '待评估', 'C楼', '单路停电', '2026-12-27 19:16'),
      plan('103', '待评估', 'C楼、E楼', '市政断水', '2026-12-26T07:02:15Z'),
      plan('104', '待评估', 'C楼', '燃油不足', '2026-12-26 18:39'),
      plan('105', '待演练', 'B楼', '制冷故障'),
      plan('106', '待演练', 'H楼', '其他楼栋'),
      plan('107', '已终止', 'C楼', '终止项目'),
    ], true);
    const card = buildAttendanceMorningBrief({
      ...input, reportDate: '2026-12-31', monthlyProgress: { ...monthlyProgress, drill }, monthlyProgressLinks,
    });
    const panel = card.body.elements.find(e => e.element_id === 'month_drill')!;
    const header = JSON.stringify(panel.header);
    expect(header).toContain('已完成 86/92 项');
    expect(header).toContain('93.5%');
    expect(header).toContain('已登记实际演练时间 91/92 项（98.9%）');
    expect(header).toContain('待评估 5 项');
    expect(header).toContain('待演练 1 项');
    const [summary, review, pending] = panel.elements as any[];
    expect(summary.content).toContain('kind=drill&building=C%E6%A5%BC');
    expect(review).toMatchObject({ tag: 'collapsible_panel', element_id: 'month_drill_review', expanded: false });
    expect(pending).toMatchObject({ tag: 'collapsible_panel', element_id: 'month_drill_pending', expanded: false });
    const body = review.elements[0].content;
    expect(body).toMatch(/C楼.*单路停电\n.*计划 ID 101 · 实际 2026-12-24 18:40/);
    expect(body).toContain('计划 ID 102 · 实际 2026-12-27 19:16');
    expect(body).toContain('实际 2026-12-26 15:02');
    expect(body.match(/市政断水/g)).toHaveLength(2);
    expect(pending.elements[0].content).toMatch(/B楼.*制冷故障\n.*计划 ID 105 · 未登记演练时间/);
    expect(JSON.stringify(panel)).not.toMatch(/已完成项目|其他楼栋|终止项目/);
  });

  it('keeps the two drill totals and other projects when long drill lists exceed the card budget', () => {
    const drill = summarizeMonthlyDrills('2026-12', Array.from({ length: 260 }, (_, i) => ({
      record_id: String(i), fields: {
        计划ID: String(i), 演练年份: '2026', 演练月份: '12', 实施区域: 'B楼',
        演练状态: i % 2 ? '待评估' : '待演练', 演练场景: '单路市电停电'.repeat(20),
      },
    })), true);
    const card = buildAttendanceMorningBrief({
      ...input, reportDate: '2026-12-31', monthlyProgress: { ...monthlyProgress, drill }, monthlyProgressLinks,
    });
    const text = JSON.stringify(card);
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(30 * 1024);
    expect(text).toContain('待评估 130 项');
    expect(text).toContain('待演练 130 项');
    expect(text).toMatch(/另有 \d+ 项明细/);
    expect(text).toContain('month_training');
    expect(findButton(card, '异常跟进')).toBeDefined();
  });

  it.each(['2026-11-01', '2026-11-24', '2026-12-01'])('includes collapsed project details from the first day on %s', date => {
    const card = build(date);
    const text = JSON.stringify(card);
    expect(text.match(/本月任务进展/g)).toHaveLength(1);
    expect(text).toContain(`本月任务进展 · ${date.slice(0, 7)}`);
    for (const section of Object.values(monthlyProgress)) expect(text).toContain(section.summary);
    const panels = card.body.elements.filter(element => String(element.element_id).startsWith('month_'));
    expect(panels.map(panel => panel.element_id)).toEqual([
      'month_maintenance', 'month_drill', 'month_training', 'month_risk', 'month_stocktake',
    ]);
    for (const panel of panels) {
      expect(panel).toMatchObject({
        tag: 'collapsible_panel', expanded: false,
        header: { title: { tag: 'markdown' }, padding: '6px 0px 6px 0px', icon_position: 'right' },
        elements: [expect.objectContaining({ tag: 'markdown' })],
      });
      expect(JSON.stringify(panel.header)).not.toContain('building=');
    }
    expect(text).toContain('维护逾期 1 项');
    expect(text).toContain('盘点差异 1 项');
    expect(text).toContain('building=');
    expect(text).toContain(monthlyProgress.training.rows[0].text);
    expect(text).not.toContain('月度培训进展');
    expect(text).not.toContain('风险排查与演练推进');
    expect(findButton(card, '异常跟进')).toBeDefined();
  });

  it('omits unplanned maintenance even when rebuilding a saved brief that contains it', () => {
    const unplanned = {
      summary: '共 37 项，已完成 15 项，进行中 22 项',
      counts: { total: 37, completed: 15, running: 22 },
      rows: [{ building: 'B楼', text: '共 6 项，已完成 2 项，进行中 4 项' }],
    };
    const card = buildAttendanceMorningBrief({
      ...input, reportDate: '2026-12-31', monthlyProgress: { ...monthlyProgress, unplanned }, monthlyProgressLinks,
    });
    const text = JSON.stringify(card);
    expect(text).not.toMatch(/非计划性维护|month_unplanned|kind=unplanned/);
    expect(text).not.toContain(unplanned.summary);
    expect(text).not.toContain(unplanned.rows[0].text);
    expect(text).toContain('month_maintenance');
  });

  it.each(['2026-11-25', '2026-11-30', '2026-12-31'])('links incomplete buildings to their business month and category on %s', date => {
    const card = build(date);
    const text = JSON.stringify(card);
    expect(card.header.title.content).toBe(`南通每日运维巡视同步 · ${date}`);
    expect(text).toContain(monthlyProgress.training.rows[0].text);
    expect(text).toContain(`https://example.test/monthly-operations?month=${date.slice(0, 7)}&topic=assessment&kind=drill&building=C%E6%A5%BC`);
    expect(text).toContain(`https://example.test/campus-training-dashboard?month=${date.slice(0, 7)}&building=B%E6%A5%BC`);
    expect(findButton(card, '异常跟进')).toBeDefined();
  });

  it('retains partial results and attendance when source data or links are unavailable', () => {
    const card = buildAttendanceMorningBrief({
      ...input, reportDate: '2026-11-25',
      monthlyProgressLinks: { monthlyOperations: 'https://[', training: 'https://user:secret@example.test' },
      monthlyProgress: { ...monthlyProgress, risk: { summary: '风险排查数据待核对', rows: [] } },
    });
    const text = JSON.stringify(card);
    expect(text).toContain('风险排查数据待核对');
    expect(text).toContain(monthlyProgress.drill.rows[0].text);
    expect(text).toContain('测试甲');
    expect(text).not.toContain('user:secret');
    expect(text).not.toContain('https://[');
  });

  it('keeps the original attendance and actions at the card-size limit', () => {
    const base = { ...input, reportDate: '2026-11-25' };
    const spareBytes = 30 * 1024 - Buffer.byteLength(JSON.stringify(buildAttendanceMorningBrief(base)));
    const dashboardUrl = base.dashboardUrl + '?q=' + 'x'.repeat(spareBytes - 3);
    const card = buildAttendanceMorningBrief({ ...base, dashboardUrl, monthlyProgress, monthlyProgressLinks });
    const text = JSON.stringify(card);
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(30 * 1024);
    expect(text).toContain('测试甲');
    expect(text).toContain('上班');
    expect(findButton(card, '异常跟进')).toBeDefined();
    expect(findButton(card, '查看全景看板').behaviors[0].default_url).toBe(dashboardUrl);
  });
});

function findButton(value: any, label: string): any {
  if (!value || typeof value !== 'object') return undefined;
  if (value.tag === 'button' && value.text?.content === label) return value;
  return Object.values(value).map(child => findButton(child, label)).find(Boolean);
}
