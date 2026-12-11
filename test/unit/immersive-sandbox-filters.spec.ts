import { filterSandboxScenes, sceneDisciplines } from '../../client/src/pages/ImmersiveSandbox/scene-filters';

const scenes = [
  { id: 'ups', title: 'UPS 维修旁路仿真', category: '电气 · 3D 模拟', description: '' },
  { id: 'room', title: '低压配电切换', category: '电气专业线', description: '' },
  { id: 'pump', title: '冷冻泵巡检', category: '暖通', description: '对比 UPS 断电时的异常' },
  { id: 'unclassified', title: '弱电告警排查', category: '网页仿真', description: '' },
  { id: 'ehs', title: '应急演练', category: 'ＥＨＳ ＆ 消防', description: '' },
];

describe('sandbox catalog filters', () => {
  it('groups legacy category labels by profession and keeps unclassified uploads visible', () => {
    const options = sceneDisciplines(scenes);
    expect(options.map(item => item.label)).toEqual(expect.arrayContaining(['电气', '暖通', 'EHS & 消防', '未分类']));
    expect(options).toHaveLength(4);
    expect(filterSandboxScenes(scenes, '电气', '').map(item => item.id)).toEqual(['ups', 'room']);
    expect(filterSandboxScenes(scenes, '未分类', '').map(item => item.id)).toEqual(['unclassified']);
  });

  it('combines profession and keyword search, with matching limited to the name', () => {
    expect(filterSandboxScenes(scenes, '电气', '  ＵＰＳ 维修 ').map(item => item.id)).toEqual(['ups']);
    expect(filterSandboxScenes(scenes, '', 'ups维修').map(item => item.id)).toEqual(['ups']);
    expect(filterSandboxScenes(scenes, ' ＥＨＳ ＆ 消防 ', '应急').map(item => item.id)).toEqual(['ehs']);
    expect(filterSandboxScenes(scenes, '暖通', 'ups')).toEqual([]);
    expect(filterSandboxScenes(scenes, '', '   ')).toEqual(scenes);
  });
});
