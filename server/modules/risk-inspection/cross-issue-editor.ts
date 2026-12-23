
import { BadRequestException } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { qualitySupplementalText } from '../../../shared/quality-supplemental';
import type { CrossIssueEditField, CrossIssueFieldValue, CrossIssueKind } from '../../../shared/risk-inspection.interface';
import type { BitableRecordItem } from '../../common/feishu/bitable-direct-read';
import { extractDisplayText } from '../../common/feishu/bitable-direct-read';

export const CROSS_ISSUE_APP_TOKEN = 'E8bybwfd6a3kAKsBPmCc2WA0nch';
export const CROSS_ISSUE_SUMMARY_TABLE = 'tblskUG3o7nbJAoJ';
export const CROSS_ISSUE_SOURCES = {
  drill: { label: '演练', tableId: 'tblA9o8L4eiAdCMU', description: '问题和意见', item: '检查项' },
  other: { label: '其他', tableId: 'tblVtDhdsRW4wKRr', description: '问题和建议', item: '检查范围-三级分类' },
  change: { label: '变更', tableId: 'tblD7RfQMIpu5LqA', description: '问题和意见', item: '检查范围' },
} as const;

type Options = NonNullable<CrossIssueEditField['options']>;
type Fields = Record<string, unknown>;
type Values = Record<string, CrossIssueFieldValue>;
type FieldBinding = CrossIssueEditField & { summary?: string; detail?: string };

export function crossIssueKind(value: unknown): CrossIssueKind | undefined {
  return (Object.keys(CROSS_ISSUE_SOURCES) as CrossIssueKind[])
    .find(kind => kind === value || CROSS_ISSUE_SOURCES[kind].label === value);
}

export function crossIssueLinks(value: unknown): string[] {
  // Don't collapse a partially malformed relation to a single, apparently writable ID.
  const ids = (Array.isArray(value) ? value : [value]).flatMap(item => {
    if (!item || typeof item !== 'object') return [item];
    const relation = item as { link_record_ids?: unknown; record_ids?: unknown };
    // Bitable search returns DuplexLink as an object; older snapshots and writes can use arrays.
    const lists = [relation.link_record_ids, relation.record_ids].filter(list => list !== undefined);
    return lists.length && lists.every(Array.isArray) ? lists.flat() : [undefined];
  });
  return ids.every((id): id is string => typeof id === 'string' && /^rec[a-z0-9_-]{1,125}$/iu.test(id))
    ? [...new Set(ids)] : [];
}

// An unreadable relation is not evidence of an empty link or exclusive ownership.
export function emptyCrossIssueLink(value: unknown): boolean {
  if (value == null || value === '') return true;
  if (Array.isArray(value)) return value.every(emptyCrossIssueLink);
  if (typeof value !== 'object') return false;
  // Feishu also returns an empty JSON object for an unpopulated DuplexLink.
  if (Object.getPrototypeOf(value) === Object.prototype && Object.keys(value).length === 0) return true;
  const links = value as { link_record_ids?: unknown; record_ids?: unknown };
  const lists = [links.link_record_ids, links.record_ids].filter(list => list !== undefined);
  return !!lists.length && lists.every(list => Array.isArray(list) && !list.length);
}

export function ownsCrossIssueDetail(
  kind: CrossIssueKind, summary: BitableRecordItem, detail: BitableRecordItem, allowMissingOwner = false,
): boolean {
  if (!summary.record_id || !detail.record_id) return false;
  const reverse = detail.fields?.['汇总表'];
  const owners = crossIssueLinks(reverse);
  if (!(allowMissingOwner && emptyCrossIssueLink(reverse)) &&
    (owners.length !== 1 || owners[0] !== summary.record_id)) return false;
  return Object.entries(CROSS_ISSUE_SOURCES).every(([other, source]) => {
    const value = summary.fields?.[source.label];
    if (other !== kind) return emptyCrossIssueLink(value);
    const ids = crossIssueLinks(value);
    return ids.length === 1 && ids[0] === detail.record_id;
  });
}

export function crossIssuePeople(value: unknown): Options {
  if (!Array.isArray(value)) return [];
  return value.flatMap((person) => {
    const id = typeof person?.id === 'string' ? person.id : '';
    return id ? [{ value: id, label: String(person.name || person.en_name || id) }] : [];
  });
}

// Free text must survive rich-text runs, newlines, punctuation and repeated instructions.
export function crossIssueText(value: unknown): string {
  return qualitySupplementalText(value) || extractDisplayText(value);
}

export function crossIssueFieldBindings(
  kind: CrossIssueKind,
  metadata: Map<string, Options>,
  buildings: Options,
  people: Options,
): FieldBinding[] {
  const source = CROSS_ISSUE_SOURCES[kind];
  return [
    { key: 'building', label: '楼栋', type: 'select', options: buildings, summary: '楼栋', detail: '飞检楼栋', required: true },
    { key: 'year', label: '年度', type: 'text', summary: '年度' },
    { key: 'month', label: '月份', type: 'select', options: metadata.get('月份') || [], summary: '月份', detail: '月份', required: true },
    { key: 'owner', label: '问题提出人', type: 'person', options: people, summary: '问题提交人' },
    { key: 'tag', label: '标签', type: 'text', summary: '检查范围' },
    { key: 'inspectionItem', label: source.item, type: 'select', options: metadata.get(source.item) || [], detail: source.item },
    { key: 'issueLevel', label: '问题等级', type: 'select', options: metadata.get('问题等级') || [], detail: '问题等级' },
    { key: 'description', label: '问题描述', type: 'textarea', summary: '问题', detail: source.description, required: true },
    { key: 'rectification', label: '整改措施', type: 'textarea', detail: '整改措施' },
    { key: 'complete', label: '整改完成', type: 'checkbox', detail: '整改完成' },
    { key: 'reviewed', label: '整改复核', type: 'checkbox', detail: '整改复核' },
  ];
}

export function crossIssueEditorValues(bindings: FieldBinding[], summary?: Fields, detail?: Fields): Values {
  return Object.fromEntries(bindings.map((field) => {
    const raw = field.summary ? summary?.[field.summary] : field.detail ? detail?.[field.detail] : undefined;
    const value = field.type === 'checkbox' ? raw === true
      : field.type === 'person' ? crossIssuePeople(raw).map(person => person.value)
      : crossIssueText(raw);
    return [field.key, value];
  }));
}

export function crossIssueMutation(
  input: unknown,
  bindings: FieldBinding[],
  current: Values | undefined,
): { summary: Fields; detail: Fields; values: Values } {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new BadRequestException('问题登记内容无效');
  const incoming = input as Record<string, unknown>;
  const fields = new Map(bindings.map(field => [field.key, field]));
  const values = { ...current };
  const summary: Fields = {};
  const detail: Fields = {};
  for (const [key, raw] of Object.entries(incoming)) {
    const field = fields.get(key);
    if (!field) throw new BadRequestException('问题表单包含无效字段');
    let value: CrossIssueFieldValue;
    if (field.type === 'checkbox') {
      if (typeof raw !== 'boolean') throw new BadRequestException(field.label + '选择无效');
      value = raw;
    } else if (field.type === 'person') {
      if (!Array.isArray(raw) || raw.length > 20 || raw.some(id => typeof id !== 'string' || !field.options?.some(option => option.value === id))) {
        throw new BadRequestException('请选择有效的问题提出人');
      }
      value = [...new Set(raw as string[])];
    } else if (field.type === 'select' && raw === null) {
      value = '';
    } else {
      if (typeof raw !== 'string' || raw.length > (field.type === 'textarea' ? 5000 : 250)) {
        throw new BadRequestException(field.label + '内容无效');
      }
      value = field.type === 'select' ? raw : raw.trim();
      if (key === 'year' && value !== current?.year && !/^(?!0000)\d{4}年?$/u.test(value)) {
        throw new BadRequestException('请填写四位年度，例如 2026');
      }
      if (field.type === 'select' && value && !field.options?.some(option => option.value === value)) {
        throw new BadRequestException(field.label + '选项已变更，请重新选择');
      }
    }
    if (current && JSON.stringify(current[key]) === JSON.stringify(value)) continue;
    values[key] = value;
    const wire = field.type === 'person' ? (value as string[]).map(id => ({ id }))
      : field.type === 'checkbox' ? value : value || null;
    if (field.summary) summary[field.summary] = wire;
    if (field.detail) detail[field.detail] = wire;
  }
  for (const field of bindings) {
    if (field.required && !values[field.key]) throw new BadRequestException('请填写' + field.label);
  }
  if (values.year && (values.year !== current?.year || values.month !== current?.month)) {
    const monthYear = /^(\d{4})[-/年]/u.exec(String(values.month))?.[1];
    if (monthYear && monthYear !== String(values.year).slice(0, 4)) throw new BadRequestException('年度与月份不一致，请重新核对');
  }
  if (values.reviewed === true && values.complete !== true) throw new BadRequestException('请先确认整改完成，再登记复核');
  return { summary, detail, values };
}

function compareValue(value: unknown): unknown {
  if (typeof value === 'boolean') return value;
  if (Array.isArray(value) && value.some(item => typeof item?.id === 'string')) return crossIssuePeople(value).map(person => person.value).sort();
  return crossIssueText(value);
}

export function matchesCrossIssueFields(actual: Fields | undefined, expected: Fields): boolean {
  return Object.entries(expected).every(([key, value]) => {
    const other = actual?.[key];
    if (typeof value === 'boolean') return (other === true) === value;
    if (Array.isArray(value)) {
      if (value.some(item => typeof item?.file_token === 'string')) {
        const tokens = (items: unknown) => Array.isArray(items)
          ? items.map(item => item?.file_token).filter(token => typeof token === 'string').sort()
          : [];
        return JSON.stringify(tokens(other)) === JSON.stringify(tokens(value));
      }
      const ids = crossIssuePeople(value).map(person => person.value).sort();
      return JSON.stringify(crossIssuePeople(other).map(person => person.value).sort()) === JSON.stringify(ids);
    }
    return compareValue(other) === compareValue(value);
  });
}

export function crossIssueRevision(bindings: FieldBinding[], record: BitableRecordItem, detail?: BitableRecordItem): string {
  const summary = bindings.filter(field => field.summary).map(field => compareValue(record.fields?.[field.summary!]));
  const values = bindings.filter(field => field.detail).map(field => compareValue(detail?.fields?.[field.detail!]));
  const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 32);
  const links = Object.values(CROSS_ISSUE_SOURCES).map(source => crossIssueLinks(record.fields?.[source.label]));
  return hash([record.record_id, extractDisplayText(record.fields?.['类型']), links, summary]) + ':' +
    hash([detail?.record_id, crossIssueLinks(detail?.fields?.['汇总表']), values]);
}

export function crossIssueClientToken(mutationId: unknown, binding: string): string {
  if (typeof mutationId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(mutationId)) {
    throw new BadRequestException('问题保存标识无效，请重新打开表单');
  }
  const hex = createHash('sha256').update(mutationId.toLowerCase() + ':' + binding).digest('hex');
  return hex.slice(0, 8) + '-' + hex.slice(8, 12) + '-4' + hex.slice(13, 16) + '-a' + hex.slice(17, 20) + '-' + hex.slice(20, 32);
}

