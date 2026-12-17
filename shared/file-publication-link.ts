export interface FilePublicationTableLink {
  key: string;
  url: string;
  kind: 'base' | 'wiki';
  token: string;
  tableId: string;
}

export const FILE_PUBLICATION_RECORD_ID = /^rec[\w-]{1,120}$/u;

export function filePublicationRecordId(value: string, table: FilePublicationTableLink): string | null {
  const input = value.trim();
  if (FILE_PUBLICATION_RECORD_ID.test(input)) return input;
  if (parseFilePublicationTableLink(input)?.key !== table.key) return null;
  const ids = new URL(input).searchParams.getAll('record');
  return ids.length === 1 && FILE_PUBLICATION_RECORD_ID.test(ids[0]) ? ids[0] : null;
}

export function filePublicationRecordUrl(table: FilePublicationTableLink, recordId: string): string {
  const url = new URL(table.url);
  url.searchParams.set('record', recordId);
  return url.toString();
}

export function parseFilePublicationTableLink(raw: unknown): FilePublicationTableLink | null {
  if (typeof raw !== 'string' || raw.length > 1000 || /[\\\u0000-\u001f\u007f]/u.test(raw)) return null;
  try {
    const url = new URL(raw.trim());
    if (url.protocol !== 'https:' || url.username || url.password || url.port ||
      !/^(?:[a-z0-9-]+\.)*feishu\.cn$/u.test(url.hostname)) return null;
    const match = /^\/(base|wiki|bitable)\/([A-Za-z0-9_-]{1,160})\/?$/u.exec(url.pathname);
    const tableIds = url.searchParams.getAll('table');
    if (!match || tableIds.length !== 1 || !/^tbl[A-Za-z0-9_-]{1,100}$/u.test(tableIds[0])) return null;
    const kind = match[1] === 'wiki' ? 'wiki' : 'base';
    const tableId = tableIds[0];
    const key = `${url.hostname}/${kind}/${match[2]}?table=${tableId}`;
    return { key, url: `https://${key}`, kind, token: match[2], tableId };
  } catch {
    return null;
  }
}

export function findFilePublicationTableLinks(text: string, hrefs: readonly string[] = []): string[] {
  const links = new Set<string>();
  const textUrls = text.match(/https?:\/\/[^\s<>"'()[\]{}，。；、！？）》】」』]+/giu) ?? [];
  for (const candidate of [...hrefs, ...textUrls]) {
    const link = parseFilePublicationTableLink(candidate.replace(/&amp;/gi, '&').replace(/[.,;]+$/u, ''));
    if (link) links.add(link.url);
  }
  return [...links];
}
