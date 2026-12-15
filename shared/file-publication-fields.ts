export type FilePublicationFieldValue = string | number | boolean | string[] | { text: string; link: string } | null;
export type FilePublicationMetadata = Record<string, FilePublicationFieldValue>;

export interface FilePublicationFieldType {
  type: number;
  options?: Array<{ id: string; name: string }>;
}

export interface FilePublicationPreviewField {
  key: string;
  name: string;
  value: string;
  maxLength?: number;
  required?: true;
  manual?: FilePublicationFieldType;
  notice?: 'nature' | 'version';
}

const editableTypes = new Set([1, 2, 3, 4, 5, 7, 13, 15]);
export const FILE_PUBLICATION_BATCH_FIELDS = ['文件发布批次ID', '发布批次ID', '发布批次编号'] as const;

export function isEditableFilePublicationField(field: FilePublicationFieldType & { name: string }): boolean {
  return editableTypes.has(field.type) && !FILE_PUBLICATION_BATCH_FIELDS.some(name => name === field.name.trim()) &&
    ((field.type !== 3 && field.type !== 4) || !!field.options?.length);
}

export function filePublicationWebLink(raw: unknown): string | null {
  if (typeof raw !== 'string' || /[\x00-\x1f\x7f]/u.test(raw) || raw.length > 2_048) return null;
  try {
    const parsed = new URL(raw);
    return ['http:', 'https:'].includes(parsed.protocol) && !parsed.username && !parsed.password ? raw : null;
  } catch {
    return null;
  }
}

function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

export function normalizeFilePublicationField(field: FilePublicationFieldType, raw: unknown, maxTextLength: number): FilePublicationFieldValue | undefined {
  if (raw === null) return field.type === 7 ? false : field.type === 4 ? [] : null;
  switch (field.type) {
    case 1:
    case 13:
      if (typeof raw === 'string' && raw.length <= maxTextLength && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(raw)) return raw || null;
      break;
    case 2:
      if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
      break;
    case 3:
      if (typeof raw === 'string' && field.options?.some(option => option.name === raw)) return raw;
      break;
    case 4: {
      const options = new Set(field.options?.map(option => option.name));
      if (Array.isArray(raw) && raw.length <= options.size && raw.every(value => typeof value === 'string' && options.has(value))) {
        return [...new Set(raw as string[])].sort();
      }
      break;
    }
    case 5:
      if (typeof raw === 'number' && Number.isSafeInteger(raw) && Math.abs(raw) <= 8.64e15) return raw;
      break;
    case 7:
      if (typeof raw === 'boolean') return raw;
      break;
    case 15: {
      const data = object(raw);
      const link = filePublicationWebLink(data?.link);
      if (link && typeof data?.text === 'string' && data.text.length <= 2_048) return { text: data.text || link, link };
      break;
    }
  }
}

export function readEditableFilePublicationField(field: FilePublicationFieldType, raw: unknown): FilePublicationFieldValue {
  const optionLabel = (value: unknown) => {
    const item = object(value);
    const label = typeof value === 'string' ? value : item?.name ?? item?.id;
    if (typeof label !== 'string') return null;
    return field.options?.find(option => option.id === label)?.name ?? label;
  };
  switch (field.type) {
    case 1:
    case 13:
      if (typeof raw === 'string') return raw || null;
      return (Array.isArray(raw) ? raw.map(item => typeof item === 'string' ? item : String(object(item)?.text ?? '')).join('') : '') || null;
    case 2:
    case 5:
      return typeof raw === 'number' && Number.isFinite(raw) ? raw : null;
    case 3:
      return optionLabel(raw) || null;
    case 4:
      return Array.isArray(raw) ? raw.map(optionLabel).filter((item): item is string => !!item).sort() : [];
    case 7:
      return raw === true;
    case 15: {
      const data = object(raw);
      const link = filePublicationWebLink(data?.link ?? raw);
      return link ? { text: typeof data?.text === 'string' ? data.text : link, link } : null;
    }
    default:
      return null;
  }
}

export function completedFilePublicationField(field: FilePublicationPreviewField, value: unknown): FilePublicationFieldValue | undefined {
  if (!field.manual) return undefined;
  // A blank optional field is omitted from the archive; undefined indicates an invalid value.
  if (value == null || (typeof value === 'string' && !value.trim()) ||
      (Array.isArray(value) && !value.length)) return null;
  const raw = typeof value === 'string' && field.manual.type !== 3 ? value.trim() : value;
  const candidate = field.manual.type === 2 && typeof raw === 'string' && /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/iu.test(raw)
    ? Number(raw) : raw;
  return normalizeFilePublicationField(field.manual, candidate, field.maxLength ?? 2_000);
}
