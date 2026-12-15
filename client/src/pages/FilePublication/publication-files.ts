import { FILE_PUBLICATION_NATURE } from '@shared/file-publication-notice';
import type { PublicationPreview } from './api';
import { fileKey, type PublicationFileDraft } from './publication-draft';

export function publicationFileRow(file: File, preview: PublicationPreview | null, edits: PublicationFileDraft = {}) {
  const key = fileKey(file);
  const defaults = preview?.fileDefaults?.find(entry => entry.name === file.name.trim().normalize('NFC') && entry.size === file.size);
  const fields = preview?.fields ?? [];
  const metadata = Object.fromEntries(fields.map(field => [field.key,
    edits.fields?.[field.key]?.value ?? (defaults ? defaults.values[field.key] ?? '' : field.value),
  ]));
  const titleField = fields.find(field => field.required);
  const codeFieldKey = preview?.codeFieldKey;
  const notice = edits.notice ?? {};
  const nature = notice.nature && FILE_PUBLICATION_NATURE[notice.nature];
  const title = titleField ? metadata[titleField.key] ?? '' : '';
  const defaultCode = defaults?.code ?? preview?.code ?? '';
  const code = codeFieldKey ? metadata[codeFieldKey] ?? defaultCode : notice.code ?? defaultCode;
  const version = notice.version ?? (preview?.noticeVersionFieldKey ? metadata[preview.noticeVersionFieldKey] : undefined) ?? '';
  return {
    key, file, metadata, title, code, version, notice, nature, hasDefaults: !!defaults,
    oldEdits: Object.entries(edits.fields ?? {}).filter(([field]) => !Object.prototype.hasOwnProperty.call(metadata, field)),
    publicationNotice: notice.nature ? {
      nature: notice.nature,
      ...(version.trim() || notice.nature === 'update' ? { version: version.trim() } : {}),
      ...(!codeFieldKey ? { code: code.trim() } : {}),
    } : undefined,
  };
}
