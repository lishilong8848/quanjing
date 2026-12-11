import {
  drillDateRange, drillFacetOptions, drillFacetValue, drillIssueExcerpt, drillIssueMonths, drillMetrics, filterDrillIssues, sortDrillIssues,
  groupDrillIssues, parseIssueNotes, prepareAliDrillIssues,
} from '../../client/src/pages/AliDrillReview/model';
import { indexDrillRoster, drillRosterKey, resolveDrillDayRoster } from '../../client/src/pages/AliDrillReview/roster';
import type { AliDrillIssue } from '../../shared/ali-drill-review.interface';

function issue(patch: Partial<AliDrillIssue>): AliDrillIssue {
  return {
    recordId: 'recExample', code: '', scene: '', date: null, building: '', specialty: '', risk: '',
    aliIssue: '', vnetIssue: '', people: [], peopleSource: 'missing', aliScore: null, score: null,
    passingScore: null, grade: '', reviewUrl: '', hasEopLink: false, sourceUrl: '', ...patch,
  };
}

const rows = [
  issue({ code: 'Q2', scene: '通知演练', date: '2026-12-02', people: ['演练员甲'], risk: '低', building: 'B楼' }),
  issue({ code: 'Q1', scene: '通知演练', date: '2026-12-01', aliIssue: '记录未确认', risk: '高', building: 'B楼' }),
  issue({ code: 'Q3', vnetIssue: '待补充', risk: '中' }),
];

describe('Ali drill review filters and counts', () => {
  it('uses inclusive business dates, searches personnel and both sides, and keeps undated issues visible by default', () => {
    expect(filterDrillIssues(rows, { start: '2026-12-01', end: '2026-12-02', search: '' })).toEqual(rows.slice(0, 2));
    expect(filterDrillIssues(rows, { start: '', end: '', search: '演练员甲' })).toEqual([rows[0]]);
    expect(filterDrillIssues(rows, { start: '', end: '', search: '待补充' })).toEqual([rows[2]]);
  });

  it('counts unique scene/building values and ranks only actual grouped records', () => {
    expect(drillMetrics(rows)).toEqual({ total: 3, scenes: 1, highRisk: 1, buildings: 1 });
    expect(drillFacetOptions(rows, 'risk')).toEqual([
      { value: '高', count: 1 }, { value: '中', count: 1 }, { value: '低', count: 1 },
    ]);
    expect(drillFacetOptions(rows, 'scene')).toEqual([
      { value: '通知演练', label: '通知演练', count: 2 }, { value: '', label: '其他问题', count: 1 },
    ]);
  });

  it('retains zero-risk filters and does not count a campus-wide issue as a building', () => {
    const campus = issue({ building: '园区', risk: '低' });
    expect(drillMetrics([campus]).buildings).toBe(0);
    expect(drillFacetOptions([campus], 'risk')).toEqual([
      { value: '高', count: 0 }, { value: '中', count: 0 }, { value: '低', count: 1 },
    ]);
    expect(drillFacetOptions([campus], 'building')).toEqual([{ value: '园区', count: 1 }]);
  });

  it('uses Shanghai calendar boundaries and lists only months with recorded dates', () => {
    const now = new Date('2026-12-02T16:05:00Z');
    expect(drillDateRange({ kind: 'week' }, now)).toEqual({ start: '2026-11-27', end: '2026-12-03' });
    expect(drillDateRange({ kind: 'recent' }, now)).toEqual({ start: '2026-11-04', end: '2026-12-03' });
    expect(drillDateRange({ kind: 'thisMonth' }, now)).toEqual({ start: '2026-12-01', end: '2026-12-31' });
    expect(drillDateRange({ kind: 'month', month: '2024-02' }, now)).toEqual({ start: '2024-02-01', end: '2024-02-29' });
    expect(drillIssueMonths([...rows, issue({ date: '2026-11-30' })])).toEqual(['2026-12', '2026-11']);
  });

  it('sorts by either date direction or severity without changing the underlying rows', () => {
    expect(sortDrillIssues(rows, 'newest').map(row => row.code)).toEqual(['Q2', 'Q1', 'Q3']);
    expect(sortDrillIssues(rows, 'oldest').map(row => row.code)).toEqual(['Q1', 'Q2', 'Q3']);
    expect(sortDrillIssues(rows, 'risk').map(row => row.code)).toEqual(['Q1', 'Q3', 'Q2']);
    expect(rows.map(row => row.code)).toEqual(['Q2', 'Q1', 'Q3']);
  });

  it('only asks users to expand records when part of the text is hidden', () => {
    expect(drillIssueExcerpt('短记录')).toEqual({ text: '短记录', trimmed: false });
    expect(drillIssueExcerpt('甲\n乙\n丙\n丁\n戊')).toEqual({ text: '甲\n乙\n丙\n丁…', trimmed: true });
    expect(drillIssueExcerpt('长'.repeat(131))).toEqual({ text: '长'.repeat(130) + '…', trimmed: true });
  });

  it('groups matching scenes and gives unrelated unclassified records one numbered section', () => {
    const input = [
      issue({ recordId: 'a', scene: '动力中断（母联 未合闸）' }),
      issue({ recordId: 'b', scene: '动力中断' }),
      issue({ recordId: 'c', scene: '动力中断(母联未合闸)' }),
      issue({ recordId: 'd' }), issue({ recordId: 'e' }),
    ];
    const groups = groupDrillIssues(input);
    expect(groups.map(group => group.number)).toEqual([1, 2, null]);
    expect(groups.map(group => group.rows.map(({ issue, number }) => [issue.recordId, number]))).toEqual([
      [['a', 1], ['c', 2]], [['b', 1]], [['d', 1], ['e', 2]],
    ]);
    expect(groups[0].scene).toBe(input[0].scene);
  });

  it('assigns a missing scene by the confirmed complete water-supply heading only', () => {
    const category = '冷冻系统缺水紧急补水排气应急演练';
    const prepared = prepareAliDrillIssues([
      issue({ recordId: 'a', aliIssue: `${category}\n1、排气检查` }),
      issue({ recordId: 'b', scene: category, aliIssue: '有复盘问题' }),
      issue({ recordId: 'c', aliIssue: `仅作为例子提到${category}` }),
    ]);
    expect(groupDrillIssues(prepared).map(group => [group.scene, group.rows.map(({ number }) => number)])).toEqual([
      [category, [1, 2]], ['', [1]],
    ]);
    expect(prepared[0].scene).toBe('');
    expect(drillRosterKey(issue({ building: '园区', date: '2026-02-13', scene: '110kV变电站故障演练' }))).toBeNull();
  });

  it('drops only confirmed placeholders and keeps issues with substantive source text', () => {
    expect(prepareAliDrillIssues([
      issue({ recordId: 'placeholder', scene: '无', aliIssue: '无问题。', vnetIssue: '未记录' }),
      issue({ recordId: 'side', scene: '无', aliIssue: '无', vnetIssue: '未记录复核结果' }),
      issue({ recordId: 'named', scene: '设备演练', aliIssue: '无' }),
    ]).map(({ recordId, scene }) => [recordId, scene])).toEqual([['side', ''], ['named', '设备演练']]);
  });

  it('uses a verified shared category in the scene list, count and filter without renaming detail', () => {
    const category = '制冷系统故障自动切机失败、备用单元电动阀门未动作演练';
    const related = issue({ recordId: 'recVerified', scene: '制冷系统故障应急演练', aliIssue: category });
    const prepared = prepareAliDrillIssues([related, issue({ recordId: 'recCanonical', scene: category })]);
    expect(prepared[0].scene).toBe(related.scene);
    expect(groupDrillIssues(prepared).map(group => [group.scene, group.rows.length])).toEqual([[category, 2]]);
    expect(drillMetrics(prepared).scenes).toBe(1);
    expect(drillFacetOptions(prepared, 'scene')).toEqual([{
      value: '制冷系统故障自动切机失败备用单元电动阀门未动作演练', label: category, count: 2,
    }]);
  });

  it('counts and filters spelling variants with the same identity as the numbered scene groups', () => {
    const label = '极端低温天气，叠加室外设备受损应急处置';
    const input = [
      issue({ recordId: 'a', scene: label }),
      issue({ recordId: 'b', aliIssue: '补充检查' }),
      issue({ recordId: 'c', scene: '极端低温天气 叠加室外设备受损应急处置' }),
      issue({ recordId: 'd', scene: '通知演练' }),
    ];
    const groups = groupDrillIssues(input);
    const options = drillFacetOptions(input, 'scene');
    expect(drillMetrics(input).scenes).toBe(2);
    expect(groups.map(({ number }) => number)).toEqual([1, null, 2]);
    expect(options[0]).toMatchObject({ label, count: 2 });
    expect(input.filter(row => drillFacetValue(row, 'scene') === options[0].value).map(row => row.recordId)).toEqual(['a', 'c']);
  });

  it('uses only exact date and confirmed building, accumulating separate day shift assignments without H fallback', () => {
    const drill = issue({ date: '2026-12-03', building: 'B楼' });
    const row = (building: string, shift: string, names: string[], scheduleDate = '2026-12-03', teamText = '') => ({
      building, shift, scheduleDate, buildingText: '', shiftText: '', team: '', teamText, dutyStaffActual: names, personText: '',
    });
    const available = [row('building_h', 'white', ['H楼白班甲', '值班员甲']), row('building_b', 'white', ['值班员甲']),
      row('南通B楼', '白班', ['值班员乙'], '2026-12-02T16:00:00Z'), row('B栋', 'night', ['值班员丙']), row('B楼', 'long_white', ['长白班']),
      row('building_c', 'white', ['其他楼栋']), row('building_h', 'white', ['其他日期'], '2026-12-04'),
      row('building_h', 'white', ['不取长白班'], '2026-12-03', '长白班')];
    const key = drillRosterKey(drill)!;
    const roster = indexDrillRoster(available);
    expect(resolveDrillDayRoster(roster, key)).toEqual(['值班员甲', '值班员乙']);
    expect(resolveDrillDayRoster(roster, drillRosterKey({ ...drill, building: 'H楼' })!)).toEqual(['H楼白班甲', '值班员甲']);
    expect(drillRosterKey({ ...drill, people: ['演练原表人员'] })).toBeNull();
    expect(drillRosterKey({ ...drill, building: '园区' })).toBeNull();
  });

  it('cleans future snapshots and separates known mentions without changing meaningful prose or email addresses', () => {
    const source = '演练说明\n３、UPS放电未反馈@演练员甲@演练员乙\n5. 母联尚未核对\n补充日志@未匹配\n6、邮箱 test@example.com';
    expect(parseIssueNotes(source, ['演练员甲', '演练员乙'])).toEqual([
      { text: '演练说明', people: [] },
      { number: '3', text: 'UPS放电未反馈', people: ['演练员甲', '演练员乙'] },
      { number: '5', text: '母联尚未核对\n补充日志 未匹配', people: [] },
      { number: '6', text: '邮箱 test@example.com', people: [] },
    ]);
    expect(parseIssueNotes('温度14.5℃', [])).toEqual([{ text: '温度14.5℃', people: [] }]);
    expect(parseIssueNotes('1、未反馈 @演练员甲，等待回复。', ['演练员甲'])).toEqual([{ number: '1', text: '未反馈，等待回复。', people: ['演练员甲'] }]);
    expect(parseIssueNotes('未反馈@演练员甲、@演练员乙，等待回复。', ['演练员甲', '演练员乙'])).toEqual([{ text: '未反馈，等待回复。', people: ['演练员甲', '演练员乙'] }]);
    expect(prepareAliDrillIssues([issue({ scene: '新演练', people: ['@演练员甲＠演练员乙', '演练员甲', '未记录', 'H'], aliIssue: '缺确认' })])[0].people).toEqual(['演练员甲', '演练员乙']);
  });
});
