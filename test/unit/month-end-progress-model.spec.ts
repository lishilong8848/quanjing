import {
  summarizeMonthlyDrills,
  summarizeMonthlyRisk,
} from '../../server/modules/bitable-sync/month-end-progress.model';

const lines = ({ rows }: ReturnType<typeof summarizeMonthlyRisk>) => rows.map(
  ({ building, text }) => building ? `${building}　${text}` : text,
);
const monthEndRiskProgress = (...args: Parameters<typeof summarizeMonthlyRisk>) => lines(summarizeMonthlyRisk(...args));
const monthEndDrillProgress = (...args: Parameters<typeof summarizeMonthlyDrills>) => lines(summarizeMonthlyDrills(...args));

const month = '2026-11';
const row = (id: string, fields: Record<string, unknown>) => ({
  record_id: id,
  fields,
});
const rollup = (place: string, planned = 1, checked = 1, approved = 1) =>
  row(place, {
    楼栋: place + '楼',
    审核截止时间: '2026/11/30',
    应完成条目: planned,
    排查完成数量: checked,
    审核完成数量: approved,
  });
const detail = (place: string, id: string, checked: string, approved: string) =>
  row(id, {
    楼栋: place + '楼',
    风险编号: id,
    排查时间: checked,
    审核时间: approved,
  });
const places = ['A', 'B', 'C', 'D', 'E'];
const completeDetails = places.map((b) =>
  detail(b, 'r' + b, '2026/11/18', '2026/11/19'),
);
const drill = (id: string, overrides: Record<string, unknown> = {}) =>
  row(id, {
    计划ID: id,
    演练年份: '2026',
    演练月份: 'Nov',
    计划演练时间: '2026-10-21',
    演练状态: '待评估',
    实施区域: 'A楼',
    ...overrides,
  });

describe('月底巡视进度的智航数据', () => {
  it('实际公式序号和文本都按北京时间还原，790条五栋明细与汇总核对', () => {
    const completed = [12, 89, 83, 158, 0];
    const summaries = places.map((place, index) =>
      row(place, {
        楼栋: place + '楼',
        应完成条目: 158,
        排查完成数量: completed[index],
        审核完成数量: completed[index],
        审核截止时间: { type: 2, value: [46355.375] },
        '审核截止时间-文本': [{ text: '2026-11-29 09:00:00', type: 'text' }],
      }),
    );
    const details = places.flatMap((place, index) =>
      Array.from({ length: 158 }, (_, n) =>
        row(place + n, {
          楼栋: place + '楼',
          风险编号: String(n),
          排查时间: n < completed[index] ? 46345.9 : '',
          审核时间: n < completed[index] ? { value: [46346.125] } : '',
        }),
      ),
    );
    expect(monthEndRiskProgress(month, summaries, details)).toEqual([
      'A楼　未排查 146 项，待审核 0 项',
      'B楼　未排查 69 项，待审核 0 项',
      'C楼　未排查 75 项，待审核 0 项',
      'E楼　未排查 158 项，待审核 0 项',
    ]);
    expect(summarizeMonthlyRisk(month, summaries, details).summary).toBe('未排查 448 项，待审核 0 项');
    expect(
      monthEndRiskProgress(
        month,
        summaries.map((s) =>
          s.record_id === 'D'
            ? {
                ...s,
                fields: { ...s.fields, '审核截止时间-文本': '2026-12-29' },
              }
            : s,
        ),
        details,
      ),
    ).toContain('D楼　排查数据待核对');
    const lastNight = drill('x', {
      演练年份: '',
      演练月份: '',
      计划演练时间: 46356.99,
    });
    expect(monthEndDrillProgress(month, [lastNight])).toEqual([
      'A楼　完成 0/1 项，剩余 1 项',
    ]);
  });
  it('核对按业务月份归属的汇总和已排查明细，历史空白排查及跨月审核不能算进当前月份', () => {
    const totals = places.map((b) =>
      b === 'A' ? rollup(b, 4, 2, 1) : rollup(b),
    );
    const details = [
      ...completeDetails,
      detail('A', 'new', '2026-11-25', ''),
      detail('A', 'older', '', ''),
      detail('A', 'oct', '2026-10-30', '2026-11-01'),
      detail('A', 'only-review', '', '2026-11-26'),
      detail('历史未标注', 'archived', '2025-10-30', '2025-10-31'),
    ];
    expect(monthEndRiskProgress(month, totals, details)).toEqual([
      'A楼　未排查 2 项，待审核 1 项',
    ]);
    expect(
      monthEndRiskProgress(
        month,
        places.map((b) => rollup(b)),
        completeDetails,
      ),
    ).toEqual([]);
  });

  it('12 月五栋 1170 项按当期任务和长周期核对，11 月已查且已审核的 400 项仍有效', () => {
    const cycles: [string, number, number][] = [
      ['月度', 78, 0], ['季度', 94, 50], ['半年度', 39, 17], ['年度', 23, 13],
    ];
    const summaries = places.map(place => row(place, {
      楼栋: place + '楼', 审核截止时间: '2026-12-30', 应完成条目: 234, 排查完成数量: 80, 审核完成数量: 80,
    }));
    const details = places.flatMap(place => cycles.flatMap(([cycle, count, complete]) =>
      Array.from({ length: count }, (_, i) => row(place + cycle + i, {
        楼栋: place + '楼', 风险编号: cycle + i, 排查周期: [{ type: 'text', text: cycle }],
        排查时间: i < complete ? '2026-11-19' : '', 审核时间: i < complete ? '2026-11-20' : '',
      }))));
    expect(summarizeMonthlyRisk('2026-12', summaries, details)).toEqual({
      summary: '未排查 770 项，待审核 0 项',
      rows: places.map(place => ({ building: place + '楼', text: '未排查 154 项，待审核 0 项' })),
    });
    // Counts of completed dates alone cannot prove that the current list was read in full.
    const incomplete = summarizeMonthlyRisk('2026-12', summaries, details.slice(1));
    expect(incomplete.rows[0]).toEqual({ building: 'A楼', text: '排查数据待核对' });
    expect(incomplete.rows[1]).toEqual({ building: 'B楼', text: '未排查 154 项，待审核 0 项' });
  });

  it.each([
    ['月度', '2026-11-30'], ['', '2026-11-30'], ['季度', '2026-09-30'],
    ['半年度', '2026-06-30'], ['年度', '2025-12-31'], ['年度', '2027-01-01'],
  ])('不把周期 %s 的 %s 历史或未来排查当作 12 月完成', (cycle, checked) => {
    const summary = row('A', { ...rollup('A').fields, 审核截止时间: '2026-12-30' });
    const old = row('risk', { ...detail('A', 'risk', checked, checked).fields, 排查周期: cycle });
    expect(monthEndRiskProgress('2026-12', [summary], [old])).toContain('A楼　排查数据待核对');
  });

  it('跨月排查有审核才算完成，跨周期记录额外混入时不得报完成', () => {
    const summary = row('A', { ...rollup('A', 1, 1, 0).fields, 审核截止时间: '2026-12-30' });
    const checked = row('risk', { ...detail('A', 'risk', '2026-11-01', '').fields, 排查周期: '季度' });
    expect(monthEndRiskProgress('2026-12', [summary], [checked])).toContain('A楼　未排查 0 项，待审核 1 项');
    expect(monthEndRiskProgress('2026-12', [summary], [checked, detail('A', 'old', '2025-11-01', '')]))
      .toContain('A楼　排查数据待核对');
  });

  it('汇总缺失、两张表计数不一致、无效时间和重复明细都保留待核对楼栋', () => {
    const totals = [
      rollup('A'),
      rollup('B'),
      rollup('C', 0, 1, 0),
      rollup('D'),
    ];
    const details = [
      detail('A', 'rA', '2026-10-20', '2026-11-25'),
      detail('B', 'rB', '2026-11-20', '无效时间'),
      detail('D', 'rD', '2026-11-20', '2026-11-21'),
      detail('D', 'rD', '2026-11-20', '2026-11-22'),
    ];
    expect(monthEndRiskProgress(month, totals, details)).toEqual(
      places.map((b) => b + '楼　排查数据待核对'),
    );
  });

  it('历史占位审核时间算待审核，只有零条汇总的楼栋保留待核对', () => {
    const totals = [
      rollup('A', 3, 3, 0),
      rollup('B', 0, 0, 0),
      ...['C', 'D', 'E'].map((b) => rollup(b)),
    ];
    const details = ['-', 'null', 'undefined'].map((audit, i) =>
      detail('A', String(i), '2026-11-24T20:00:00+08:00', audit),
    );
    expect(
      monthEndRiskProgress(month, totals, [
        ...details,
        ...completeDetails.slice(2),
      ]),
    ).toEqual(['A楼　未排查 0 项，待审核 3 项', 'B楼　排查数据待核对']);
  });

  it('月份优先，联合演练每楼一次，排除终止项，已执行和审批完成各自不代表演练完成', () => {
    expect(
      monthEndDrillProgress(month, [
        drill('joint', {
          实施区域: [{ name: 'A楼' }, { name: 'B栋' }, { name: 'A楼' }],
          执行状态: '已完成',
          审批状态: '审批完成',
        }),
        drill('finished', { 演练状态: '完成', 实施区域: 'A楼、C楼' }),
        drill('stopped', { 演练状态: '终止' }),
        drill('elsewhere', { 实施区域: 'H楼' }),
        drill('old', { 演练月份: 'Oct', 计划演练时间: '2026-11-26' }),
      ]),
    ).toEqual(['A楼　完成 1/2 项，剩余 1 项', 'B楼　完成 0/1 项，剩余 1 项']);
    expect(summarizeMonthlyDrills(month, [
      drill('joint', { 实施区域: 'A楼、B楼、A楼', 演练状态: '完成' }),
      drill('stopped', { 演练状态: '终止' }),
      drill('pending', { 实施区域: 'C楼' }),
    ])).toEqual({
      summary: '完成 2/3 项，剩余 1 项',
      rows: [{ building: 'C楼', text: '完成 0/1 项，剩余 1 项' }],
    });
  });

  it('显式年月缺失可回落至北京时间计划日期；只保留同一计划最后一次更新', () => {
    const date = Date.parse('2026-10-31T16:05:00Z');
    const pending = {
      演练年份: '',
      演练月份: '',
      计划演练时间: date,
      计划ID: '',
      计划编号: 'J1',
    };
    expect(
      monthEndDrillProgress(month, [
        drill('old', { ...pending, 最后更新: '2026-11-23' }),
        drill('new', { ...pending, 演练状态: '完成', 最后更新: '2026-11-24' }),
        drill('later', { 演练月份: '', 计划演练时间: '2026-12-01' }),
      ]),
    ).toEqual([]);
    expect(
      monthEndDrillProgress(month, [drill('none', { 演练状态: '已终止' })]),
    ).toEqual([]);
  });

  it('计划日期缺失时使用实际演练时间，其次使用创建时间；历史记录不会因跨月创建而计入', () => {
    const empty = {
      演练年份: '',
      演练月份: '',
      计划演练时间: '',
      创建时间: '2026-11-22',
    };
    expect(
      monthEndDrillProgress(month, [
        drill('actual', { ...empty, 实际演练时间: '2026-11-21' }),
        drill('created', empty),
        drill('old', { ...empty, 实际演练时间: '2026-10-31' }),
      ]),
    ).toEqual(['A楼　完成 0/2 项，剩余 2 项']);
  });

  it('已读计划可归月但无本月记录时显示暂未登记；当月全终止不计入', () => {
    expect(summarizeMonthlyDrills('2026-12', [drill('nov'), drill('jan', { 演练年份: '2027', 演练月份: '01' })]))
      .toEqual({ summary: '本月暂未登记演练计划', rows: [] });
    expect(summarizeMonthlyDrills(month, [drill('stop', { 演练状态: '已终止' })]))
      .toEqual({ summary: '本月无演练计划', rows: [] });
  });

  it('空来源、归月不明、缺失实施区域、缺失状态均不能报全部完成', () => {
    for (const plans of [
      [],
      [drill('old', { 演练月份: 'October' }), drill('unscoped', { 演练月份: '未知' })],
      [drill('unknown', { 实施区域: '' })],
      [drill('unknown', { 演练状态: '', 执行状态: '已完成' })],
    ]) {
      expect(monthEndDrillProgress(month, plans)).toContain(
        '演练计划数据待核对',
      );
    }
    expect(monthEndRiskProgress(month, [], [])).toHaveLength(5);
  });

  it('同计划同更新时间状态冲突与非法显式月份均须核对，不能用计划日期静默排除', () => {
    const one = drill('conflict', { 演练状态: '完成' }),
      two = drill('conflict');
    for (const rows of [
      [one, two],
      [two, one],
      [drill('invalid', { 演练月份: '未知月' })],
    ]) {
      expect(
        monthEndDrillProgress(month, [
          drill('ok', { 演练状态: '完成' }),
          ...rows,
        ]),
      ).toEqual(['演练计划数据待核对']);
    }
  });
});
