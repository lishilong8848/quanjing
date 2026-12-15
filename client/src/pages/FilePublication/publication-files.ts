import { FILE_PUBLICATION_NATURE } from '@shared/file-publication-notice';
import { completedFilePublicationField, type FilePublicationMetadata } from '@shared/file-publication-fields';
import type { PublicationPreview } from './api';
import { fileKey, type PublicationFileDraft } from './publication-draft';

export function publicationFileRow(file: File, preview: PublicationPreview | null, edits: PublicationFileDraft = {}) {
  const key = fileKey(file);
  const defaults = preview?.fileDefaults?.find(entry => entry.name === file.name.trim().normalize('NFC') && entry.size === file.size);
  const fields = preview?.fields ?? [];
  const titleField = fields.find(field => field.required);
  const codeFieldKey = preview?.codeFieldKey;
  const codeNeedsInput = defaults?.recognizedCode === false;
  const notice = edits.notice ?? {};
  const nature = notice.nature && FILE_PUBLICATION_NATURE[notice.nature];
  const metadata: FilePublicationMetadata = Object.fromEntries(fields.map(field => {
    if (field.notice === 'nature') return [field.key, nature?.label ?? ''];
    const edit = edits.fields?.[field.key];
    if (field.notice === 'version') return [field.key, notice.version ?? edit?.value ?? ''];
    if (edit) return [field.key, edit.value];
    if (field.key === codeFieldKey && codeNeedsInput) return [field.key, ''];
    const inferred = defaults ? defaults.values[field.key] : field.value;
    return [field.key, inferred ?? (field.manual ? null : '')];
  }));
  const title = titleField ? String(metadata[titleField.key] ?? '') : '';
  const defaultCode = codeNeedsInput ? '' : defaults?.code ?? preview?.code ?? '';
  const code = codeFieldKey ? String(metadata[codeFieldKey] ?? defaultCode) : notice.code ?? defaultCode;
  const version = notice.version ?? (preview?.noticeVersionFieldKey ? String(metadata[preview.noticeVersionFieldKey] ?? '') : '');
  return {
    key, file, metadata, title, code, version, notice, nature, hasDefaults: !!defaults, codeNeedsInput,
    missingLedgerFields: fields.filter(field => field.manual && completedFilePublicationField(field, metadata[field.key]) === undefined),
    oldEdits: Object.entries(edits.fields ?? {}).filter(([field]) => !Object.prototype.hasOwnProperty.call(metadata, field)),
    publicationNotice: notice.nature ? {
      nature: notice.nature,
      ...(version.trim() || notice.nature === 'update' ? { version: version.trim() } : {}),
      ...(!codeFieldKey ? { code: code.trim() } : {}),
    } : undefined,
  };
}
