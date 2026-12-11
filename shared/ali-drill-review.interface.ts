export const ALI_DRILL_REVIEW_PAGE = '/ali-drill-review';
export const ALI_DRILL_REVIEW_API = '/api/risk-inspection/ali-drill-review';
export const ALI_DRILL_REVIEW_TITLE = '演练复盘';

export interface AliDrillIssue {
  recordId: string;
  code: string;
  scene: string;
  originalScene?: string;
  groupScene?: string;
  date: string | null;
  building: string;
  specialty: string;
  risk: string;
  aliIssue: string;
  vnetIssue: string;
  people: string[];
  peopleSource: 'directory' | 'extracted' | 'missing';
  aliScore: number | null;
  score: number | null;
  passingScore: number | null;
  grade: string;
  reviewUrl: string;
  hasEopLink: boolean;
  sourceUrl: string;
}

export interface AliDrillReviewResponse {
  issues: AliDrillIssue[];
  syncedAt: string;
  stale: boolean;
  canRefresh?: boolean;
}

export function aliDrillSceneKey(value: string) {
  return value.normalize('NFKC').replace(/[\s,，、]/gu, '');
}

export function hasAliDrillContent(value: string) {
  const text = value.normalize('NFKC').trim().replace(/[\s。.!！；;]+$/u, '');
  return !/^(?:无|无问题|暂无问题|无异常|无演练场景信息|未记录|[-—–]*)$/u.test(text);
}

export function normalizeAliDrillPeople(values: readonly string[]) {
  return [...new Set(values.flatMap(value => value.split(/[、，,；;@＠\r\n]+/u))
    .map(value => value.trim())
    .flatMap(value => /^\p{Script=Han}+(?:[ \t　]+\p{Script=Han}+)+$/u.test(value) ? value.split(/[ \t　]+/u) : [value])
    .filter(value => hasAliDrillContent(value) && !/^(?:未填写|暂无|未知|未识别|未提取(?:到)?(?:相关)?人员|无相关人员|园区|[A-EH](?:楼|栋)?|110(?:kV)?(?:站|变电站)|(?:ou|on)_[\w]+)$/iu.test(value.normalize('NFKC'))))];
}

const POWER_SCENE = '动力单路供电中断（或变压器故障）低压母联未合闸应急演练';
const POWER_SHORT = '动力单路供电中断应急演练';
const COOLING_SCENE = '制冷系统故障自动切机失败、备用单元电动阀门未动作演练';
const COOLING_COMBINED = '制冷系统故障自动切机失败演练、备用单元电动阀门未动作演练';
const CHILLED_WATER_SCENE = '冷冻系统缺水紧急补水排气应急演练';
const coolingRelatedNames = new Set([
  '制冷系统故障应急演练',
  '制冷系统故障自动切机失败演练',
  `${COOLING_COMBINED}、楼内与ECC沟通断层演练`,
].map(aliDrillSceneKey));
const explicitSceneNames = new Map([
  [POWER_SCENE, POWER_SCENE],
  [COOLING_SCENE, COOLING_SCENE],
  ['制冷系统故障自动切机失败、备用单元电动阀门未动作', COOLING_SCENE],
  [COOLING_COMBINED, COOLING_SCENE],
].map(([source, standard]) => [aliDrillSceneKey(source), standard]));

export function resolveAliDrillScene(source: string, aliIssue: string): Pick<AliDrillIssue, 'scene' | 'originalScene' | 'groupScene'> {
  const key = aliDrillSceneKey(source);
  const firstLine = aliIssue.trimStart().split(/\r?\n/u, 1)[0];
  const firstLineKey = aliDrillSceneKey(firstLine);
  if (!key && firstLineKey === aliDrillSceneKey(CHILLED_WATER_SCENE)) {
    return { scene: source, groupScene: CHILLED_WATER_SCENE };
  }
  if (coolingRelatedNames.has(key) && explicitSceneNames.get(firstLineKey) === COOLING_SCENE) {
    return { scene: source, groupScene: COOLING_SCENE };
  }
  // The short power title does not specify the transfer condition; require the recorded heading.
  const verifiedPowerAlias = key === aliDrillSceneKey(POWER_SHORT) && firstLineKey === aliDrillSceneKey(POWER_SCENE);
  const scene = verifiedPowerAlias ? POWER_SCENE : explicitSceneNames.get(key) ?? source;
  return scene === source ? { scene } : { scene, originalScene: source };
}
