import type { ImmersiveSandboxScene } from '@shared/immersive-sandbox';

const key = (text: string) => text.normalize('NFKC').trim().toLowerCase();

export function sceneDiscipline(category: string): string {
  const primary = (category.normalize('NFKC').split(/[·・|]/, 1)[0] ?? '').trim().replace(/专业线?$/, '').trim();
  return !primary || primary === '网页仿真' || primary === '未分类' ? '未分类' : primary;
}

export function sceneDisciplines(scenes: readonly ImmersiveSandboxScene[]): Array<{ key: string; label: string }> {
  const labels = new Map<string, string>();
  for (const scene of scenes) {
    const label = sceneDiscipline(scene.category);
    if (!labels.has(key(label))) labels.set(key(label), label);
  }
  return Array.from(labels, ([key, label]) => ({ key, label })).sort((a, b) =>
    a.label === '未分类' ? 1 : b.label === '未分类' ? -1 : a.label.localeCompare(b.label, 'zh-CN'));
}

export function filterSandboxScenes(scenes: readonly ImmersiveSandboxScene[], discipline: string, query: string): ImmersiveSandboxScene[] {
  const terms = key(query).split(/\s+/).filter(Boolean);
  const selected = key(discipline);
  return scenes.filter(scene => {
    if (selected && key(sceneDiscipline(scene.category)) !== selected) return false;
    const title = key(scene.title).replace(/\s+/g, '');
    return terms.every(term => title.includes(term));
  });
}
