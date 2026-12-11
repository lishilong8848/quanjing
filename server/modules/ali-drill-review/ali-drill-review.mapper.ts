import { hasAliDrillContent, normalizeAliDrillPeople, resolveAliDrillScene, type AliDrillIssue } from '../../../shared/ali-drill-review.interface';
import { normalizedBusinessBuildings } from '../../../shared/business-permissions';
import {
  extractDisplayValues,
  extractNumberValue,
  getRecordId,
  type BitableRecordItem,
} from '../../common/feishu/bitable-direct-read';

const ALI_ISSUE = '风险&问题内容描述（阿里侧）';
const VNET_ISSUE = '风险&问题内容描述（互联侧）';
const DIRECTORY_PEOPLE = '第一个人 副本 (人员 )';

export const ALI_DRILL_FIELDS = [
  '问题编码', '演练场景', '演练场景提取', '演练日期', '演练机楼', '专业',
  '风险等级', ALI_ISSUE, VNET_ISSUE, DIRECTORY_PEOPLE, '人员提取', '阿里打分',
  '评分（数值）', '合格分（数值）', '演练评分等级', '总结回溯', 'EOP附件',
] as const;

const shanghaiDate = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
});

function plainObject(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function sourceText(value: unknown): string {
  if (typeof value === 'string' || typeof value === 'number') return String(value);
  if (Array.isArray(value)) return value.map(sourceText).join('');
  const field = plainObject(value);
  return field ? sourceText(field.text ?? field.name ?? field.value) : '';
}

function readDate(value: unknown): string | null {
  if (value == null || value === '') return null;
  const raw = sourceText(value).trim();
  const plain = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:$|[ T])/u.exec(raw);
  const timestamp = typeof value === 'number' || /^\d{13}$/u.test(raw);
  if (plain) {
    const [, year, month, day] = plain;
    const iso = `${year}-${month.padStart(2, '0')}-${day.padStart(2, '0')}`;
    const check = new Date(`${iso}T00:00:00Z`);
    if (!Number.isFinite(check.getTime()) || check.toISOString().slice(0, 10) !== iso) return null;
    if (!/(?:Z|[+-]\d{2}:?\d{2})$/iu.test(raw)) return iso;
  }
  if (!plain && !timestamp) return null;
  const date = new Date(timestamp ? Number(raw) : raw);
  if (!Number.isFinite(date.getTime())) return null;
  const parts = shanghaiDate.formatToParts(date);
  return ['year', 'month', 'day'].map(type => parts.find(part => part.type === type)?.value).join('-');
}

function readPeople(value: unknown): string[] {
  return normalizeAliDrillPeople(extractDisplayValues(value));
}

export function aliDrillFeishuLink(raw: string): URL | undefined {
  try {
    const url = new URL(raw);
    if (url.protocol === 'https:' && !url.port && !url.username && !url.password &&
      /^(?:[a-z0-9-]+\.)*(?:feishu\.cn|larksuite\.com)$/iu.test(url.hostname) &&
      /^\/(?:wiki|base|bitable|doc|docx|sheets|minutes|record)\/[A-Za-z0-9_-]+\/?$/u.test(url.pathname)) {
      for (const key of [...url.searchParams.keys()]) {
        if (!['table', 'view', 'record', 'block_id'].includes(key)) url.searchParams.delete(key);
      }
      if (url.hash && !/^#[A-Za-z0-9_-]{1,120}$/u.test(url.hash)) url.hash = '';
      return url;
    }
  } catch { /* A Bitable link may contain only text. */ }
  return undefined;
}

function recapLink(value: unknown): string {
  const candidates = Array.isArray(value) ? value : [value];
  for (const candidate of candidates) {
    const field = plainObject(candidate);
    const raw = typeof candidate === 'string' ? candidate : field?.link ?? field?.url;
    if (typeof raw !== 'string') continue;
    const url = aliDrillFeishuLink(raw);
    if (url) return url.href;
  }
  return '';
}

function hasLinkedRecord(value: unknown): boolean {
  if (typeof value === 'string') return /^rec[a-z0-9]+$/i.test(value);
  if (Array.isArray(value)) return value.some(hasLinkedRecord);
  const field = plainObject(value);
  return !!field && hasLinkedRecord(field.link_record_ids ?? field.record_ids ?? field.record_id ?? field.value);
}

function readBuilding(value: unknown): string {
  const raw = extractDisplayValues(value).join('、') || sourceText(value).trim();
  const parts = raw.normalize('NFKC').split(/[、,，;；/]/u).map(part => part.trim().replace(/^南通(?:基地)?/u, '')
    .replace(/^([A-EH])(?:栋|楼)?$/iu, (_, letter: string) => letter.toUpperCase() + '楼')
    .replace(/^110(?:kV)?(?:变电)?站$/iu, '110站'));
  return normalizedBusinessBuildings(parts).join('、') || raw;
}

export function mapAliDrillRecord(record: BitableRecordItem, source = ''): AliDrillIssue | null {
  const recordId = getRecordId(record);
  const fields = record.fields ?? {};
  const get = (field: string) => sourceText(fields[field]).trim();
  const aliIssue = get(ALI_ISSUE);
  const vnetIssue = get(VNET_ISSUE);
  if (!recordId || (!aliIssue && !vnetIssue)) return null;
  const scene = [get('演练场景'), get('演练场景提取')].find(hasAliDrillContent) ?? '';
  if (!scene && ![aliIssue, vnetIssue].some(hasAliDrillContent)) return null;

  const directoryPeople = readPeople(fields[DIRECTORY_PEOPLE]);
  const people = directoryPeople.length ? directoryPeople : readPeople(fields['人员提取']);
  const sourceUrl = aliDrillFeishuLink(source);
  sourceUrl?.searchParams.set('record', recordId);

  return {
    recordId,
    code: get('问题编码'),
    ...resolveAliDrillScene(scene, aliIssue),
    date: readDate(fields['演练日期']),
    building: readBuilding(fields['演练机楼']),
    specialty: extractDisplayValues(fields['专业']).join('、') || get('专业'),
    risk: get('风险等级'),
    aliIssue,
    vnetIssue,
    people,
    peopleSource: directoryPeople.length ? 'directory' : people.length ? 'extracted' : 'missing',
    aliScore: extractNumberValue(fields['阿里打分']),
    score: extractNumberValue(fields['评分（数值）']),
    passingScore: extractNumberValue(fields['合格分（数值）']),
    grade: get('演练评分等级'),
    reviewUrl: recapLink(fields['总结回溯']),
    hasEopLink: hasLinkedRecord(fields['EOP附件']),
    sourceUrl: sourceUrl?.href || '',
  };
}
