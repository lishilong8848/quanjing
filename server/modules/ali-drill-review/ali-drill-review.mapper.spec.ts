import { aliDrillFeishuLink, mapAliDrillRecord } from './ali-drill-review.mapper';

const source = 'https://fixture.feishu.cn/wiki/fixture?table=tblFixture&view=vewFixture';

it('normalizes mention delimiters whenever a Feishu snapshot is mapped', () => {
  const result = mapAliDrillRecord({ record_id: 'rec762833c85231c45b', fields: {
    '演练场景': '通知演练', '风险&问题内容描述（阿里侧）': '未反馈@演练员甲',
    '人员提取': '演练员甲@演练员乙、演练员甲、H楼',
  } });
  expect(result?.people).toEqual(['演练员甲', '演练员乙']);
  expect(result?.aliIssue).toBe('未反馈@演练员甲');
});

it('checks both scene fields and both issue fields before excluding a placeholder', () => {
  const fields = { '演练场景': '无', '演练场景提取': '无演练场景信息', '风险&问题内容描述（阿里侧）': '无问题', '风险&问题内容描述（互联侧）': '' };
  const map = (override = {}) => mapAliDrillRecord({ record_id: 'receea154ac83be1d9d', fields: { ...fields, ...override } });
  expect(map()).toBeNull();
  expect(map({ '风险&问题内容描述（互联侧）': '未记录复核结果' })).toMatchObject({ scene: '', vnetIssue: '未记录复核结果' });
  expect(map({ '演练场景提取': '备用电源演练' })).toMatchObject({ scene: '备用电源演练' });
});

it('standardizes only evidenced scene aliases and keeps the original source name', () => {
  const canonical = '动力单路供电中断（或变压器故障）低压母联未合闸应急演练';
  const alias = '动力单路供电中断应急演练';
  const map = (scene: string, description: string) => mapAliDrillRecord({ record_id: 'recb48530188f7eeccc', fields: {
    '演练场景': scene, '风险&问题内容描述（阿里侧）': description,
  } });
  expect(map(alias, canonical + '\n1、确认反馈')).toMatchObject({ scene: canonical, originalScene: alias });
  expect(map(alias, '低压母联已合闸')).toMatchObject({ scene: alias });
  expect(map(alias, '另一演练\n' + canonical)).toMatchObject({ scene: alias });
  const compound = '制冷系统故障自动切机失败演练、备用单元电动阀门未动作演练';
  const cooling = '制冷系统故障自动切机失败、备用单元电动阀门未动作演练';
  expect(map(compound, '确认反馈')).toMatchObject({ scene: cooling, originalScene: compound });
  const extra = compound + '、楼内与ECC沟通断层演练';
  expect(map(extra, cooling)).toMatchObject({ scene: extra, groupScene: cooling });
  expect(map('制冷系统故障应急演练', cooling)).toMatchObject({ scene: '制冷系统故障应急演练', groupScene: cooling });
  expect(map('制冷系统故障自动切机失败演练', cooling)).toMatchObject({ scene: '制冷系统故障自动切机失败演练', groupScene: cooling });
  expect(map('制冷系统故障应急演练', '设备过热')).not.toHaveProperty('groupScene');
});

describe('Ali drill source mapping', () => {
  it('keeps both original sides, distinguishes extracted people, and uses Shanghai dates', () => {
    const item = mapAliDrillRecord({
      record_id: 'recTest01',
      fields: {
        '问题编码': { type: 1, value: [{ text: 'DR-002' }] },
        '演练场景': [{ text: '联动确认演练' }],
        '演练机楼': 'B栋',
        '专业': '暖通',
        '风险等级': '中',
        '演练日期': Date.parse('2026-11-25T17:45:00Z'),
        '风险&问题内容描述（阿里侧）': [
          { text: '确认记录缺少结果。\n' },
          { text: '复核条目未见留痕。' },
        ],
        '人员提取': [{ text: '演练员甲、演练员乙' }],
        '阿里打分': 0,
        '演练评分等级': { type: 1, value: [{ text: '待复核' }] },
        '总结回溯': { text: '总结', link: 'https://fixture.feishu.cn/docx/example?block_id=fixture&access_token=not-for-display' },
        'EOP附件': { link_record_ids: ['recEop01'] },
      },
    }, source);

    expect(item).toMatchObject({
      recordId: 'recTest01',
      code: 'DR-002',
      scene: '联动确认演练',
      date: '2026-11-26',
      building: 'B楼',
      risk: '中',
      aliIssue: '确认记录缺少结果。\n复核条目未见留痕。',
      vnetIssue: '',
      people: ['演练员甲', '演练员乙'],
      peopleSource: 'extracted',
      aliScore: 0,
      grade: '待复核',
      reviewUrl: 'https://fixture.feishu.cn/docx/example?block_id=fixture',
      hasEopLink: true,
    });
    expect(new URL(item!.sourceUrl).searchParams.get('record')).toBe('recTest01');
  });

  it('prefers structured names without returning member IDs, and rejects unsafe URLs', () => {
    const item = mapAliDrillRecord({
      record_id: 'recTest02',
      fields: {
        '演练场景提取': '交接演练',
        '风险&问题内容描述（互联侧）': '交接未核对',
        '第一个人 副本 (人员 )': [{ id: 'ou_demo', name: '演练员甲' }],
        '人员提取': '另一个未确认姓名',
        '总结回溯': { link: 'javascript:alert(1)', text: '不是附件' },
        'EOP附件': {},
      },
    });

    expect(item).toMatchObject({
      scene: '交接演练',
      aliIssue: '',
      vnetIssue: '交接未核对',
      people: ['演练员甲'],
      peopleSource: 'directory',
      aliScore: null,
      grade: '',
      reviewUrl: '',
      hasEopLink: false,
    });
    expect(JSON.stringify(item)).not.toContain('ou_demo');
  });

  it('does not turn extracted placeholders into people or non-issue rows into issues', () => {
    expect(mapAliDrillRecord({
      record_id: 'recTest03',
      fields: { '风险&问题内容描述（阿里侧）': '问题', '人员提取': '未提取到人员' },
    })).toMatchObject({ people: [], peopleSource: 'missing' });
    expect(mapAliDrillRecord({
      record_id: 'recTest04', fields: { '演练场景': '交接演练', '阿里打分': 90 },
    })).toBeNull();
  });

  it('does not treat external URLs, redirect pages or invalid dates as source evidence', () => {
    for (const url of ['https://fixture.feishu.cn.evil.invalid/base/example', 'https://evil.invalid/wiki/example',
      'https://fixture.feishu.cn/client/web_url/open?url=https://evil.invalid', 'https://person:secret@fixture.feishu.cn/wiki/example']) {
      expect(aliDrillFeishuLink(url)).toBeUndefined();
    }
    const make = (date: string) => mapAliDrillRecord({ record_id: 'recD', fields: {
      '演练日期': date, '演练机楼': ['南通B栋', 'C楼'], '风险&问题内容描述（阿里侧）': '问题',
    } });
    expect(make('2026/11/26')).toMatchObject({ date: '2026-11-26', building: 'B楼、C楼', sourceUrl: '' });
    expect(make('2026-02-31')).toMatchObject({ date: null });
    expect(make('2026-12-03T17:00:00Z')).toMatchObject({ date: '2026-12-04' });
  });
});
