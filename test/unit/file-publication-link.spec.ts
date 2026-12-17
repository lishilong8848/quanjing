import { filePublicationRecordId, filePublicationRecordUrl, findFilePublicationTableLinks,
  parseFilePublicationTableLink } from '../../shared/file-publication-link';

const link = 'https://example.feishu.cn/base/Publishing?table=tblDocs';

describe('file publication table link', () => {
  it.each([
    link,
    `文件发布台账\n${link}&view=vewDaily`,
    `[文件发布台账](${link}&amp;view=vewDaily)`,
    `打开台账：${link}。`,
    `<${link}>`,
  ])('extracts a table link from %s', (text) => {
    expect(findFilePublicationTableLinks(text)).toEqual([link]);
  });

  it('extracts copied anchors and deduplicates different views of the same table', () => {
    expect(findFilePublicationTableLinks('存档多维链接', [link, `${link}&view=vewDaily`])).toEqual([link]);
    expect(findFilePublicationTableLinks(`${link}\n${link.replace('tblDocs', 'tblOther')}`)).toHaveLength(2);
  });

  it('accepts a record ID or a record link within the selected ledger', () => {
    const table = parseFilePublicationTableLink(link)!;
    expect(filePublicationRecordId(' recManual ', table)).toBe('recManual');
    expect(filePublicationRecordId(`${link}&view=vewDaily&record=recManual`, table)).toBe('recManual');
    expect(filePublicationRecordId(`${link}&record=recManual&record=recOther`, table)).toBeNull();
    expect(filePublicationRecordId(`${link.replace('tblDocs', 'tblOther')}&record=recManual`, table)).toBeNull();
    expect(filePublicationRecordUrl(table, 'recManual')).toBe(`${link}&record=recManual`);
  });

  it.each([
    'https://example.feishu.cn/base/Publishing',
    link.replace('feishu.cn', 'feishu.cn.example.com'),
    link.replace('https://', 'https://user@example.com@'),
    `${link}&table=tblOther`,
  ])('does not accept %s as a table target', (url) => {
    expect(parseFilePublicationTableLink(url)).toBeNull();
    expect(findFilePublicationTableLinks(url, [url])).toEqual([]);
  });
});
