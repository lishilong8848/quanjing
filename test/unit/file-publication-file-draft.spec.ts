import type { PublicationPreview } from '../../client/src/pages/FilePublication/api';
import { fileKey, remainingPublicationDraft, restorePublicationFileEdits,
  type PublicationDraft } from '../../client/src/pages/FilePublication/publication-draft';
import { publicationFileRow } from '../../client/src/pages/FilePublication/publication-files';

const first = new File(['first'], '开机规程.pdf', { lastModified: 1 });
const second = new File(['second'], '巡检表.xlsx', { lastModified: 2 });
const preview: PublicationPreview = {
  tableName: '演练台账', sourceUrl: 'https://example.feishu.cn/base/fixture?table=tblTest',
  code: '共享旧编号', codeFieldKey: 'fldCode',
  fields: [
    { key: 'fldTitle', name: '文件名称', required: true, value: '共享旧名称' },
    { key: 'fldCode', name: '文件编号', value: '共享旧编号' },
  ],
  fileDefaults: [
    { name: first.name, size: first.size, code: 'OPS-010', values: { fldTitle: '开机规程', fldCode: 'OPS-010' } },
    { name: second.name, size: second.size, code: 'OPS-011', values: { fldTitle: '巡检表', fldCode: 'OPS-011' } },
  ],
};

function draft(): PublicationDraft {
  return {
    link: preview.sourceUrl, files: [first, second], groupIds: ['oc_fixture'], recipientText: '', preview,
    fieldEdits: {}, schemaStale: false, pendingRequestId: 'original-request', pendingMode: 'release',
    fileEdits: {
      [fileKey(first)]: { notice: { nature: 'new' } },
      [fileKey(second)]: {
        fields: { fldTitle: { name: '文件名称', value: '巡检表新版' } }, notice: { nature: 'update', version: 'V2.1' },
      },
    },
  };
}

it('keeps each filename, code and edit linked to its own attachment', () => {
  const edits = draft().fileEdits!;
  expect(publicationFileRow(first, preview, edits[fileKey(first)])).toMatchObject({
    title: '开机规程', code: 'OPS-010', publicationNotice: { nature: 'new' },
  });
  expect(publicationFileRow(second, preview, edits[fileKey(second)])).toMatchObject({
    title: '巡检表新版', code: 'OPS-011', publicationNotice: { nature: 'update', version: 'V2.1' },
  });
});

it('keeps blank ledger fields optional while validating populated values', () => {
  const source: PublicationPreview = {
    ...preview,
    fields: [...preview.fields,
      { key: 'fldDays', name: '保留天数', value: '', manual: { type: 2 } },
      { key: 'fldFlag', name: '是否有历史版本', value: '', manual: { type: 7 } },
    ],
    fileDefaults: [{ ...preview.fileDefaults![0], recognizedCode: false }, preview.fileDefaults![1]],
  };
  expect(publicationFileRow(first, source)).toMatchObject({ code: '', invalidLedgerFields: [] });
  expect(publicationFileRow(first, source, { fields: {
    fldDays: { name: '保留天数', value: 'invalid' },
  } })).toMatchObject({ invalidLedgerFields: [{ key: 'fldDays' }] });
  expect(publicationFileRow(first, source, { fields: {
    fldCode: { name: '文件编号', value: 'OPS-010' }, fldDays: { name: '保留天数', value: '0' }, fldFlag: { name: '是否有历史版本', value: false },
  } })).toMatchObject({ code: 'OPS-010', invalidLedgerFields: [] });
});

it('removes only the confirmed file and keeps the other attachment and edits after recovery', () => {
  const value = draft();
  const remaining = remainingPublicationDraft(value)!;
  expect(remaining).toMatchObject({ files: [second], groupIds: ['oc_fixture'], pendingRequestId: null });
  expect(remaining.fileEdits).toEqual({ [fileKey(second)]: value.fileEdits![fileKey(second)] });
  expect(publicationFileRow(remaining.files[0], remaining.preview, remaining.fileEdits![fileKey(second)]).title).toBe('巡检表新版');
  expect(remainingPublicationDraft(remaining)).toBeNull();
});

it('opens a legacy grouped draft without applying its title or version to every file', () => {
  const legacy = { ...draft(), fileEdits: undefined, pendingRequestId: null,
    fieldEdits: { fldTitle: { name: '文件名称', value: '原整批名称' } }, notice: { nature: 'update', version: 'V1' } } as const;
  const edits = restorePublicationFileEdits(legacy);
  expect(publicationFileRow(first, preview, edits[fileKey(first)])).toMatchObject({ title: '开机规程', version: '' });
  expect(publicationFileRow(second, preview, edits[fileKey(second)])).toMatchObject({ title: '巡检表', version: '' });
});
