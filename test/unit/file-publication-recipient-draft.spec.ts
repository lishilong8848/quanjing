import {
  publicationRecipientLines, restorePublicationRecipients, type PublicationDraft,
} from '../../client/src/pages/FilePublication/publication-draft';
import {
  EMPTY_PUBLICATION_AUDIENCE, changePublicationAudiencePerson, publicationAudiencePeople, publicationProcedureTypes,
} from '../../client/src/pages/FilePublication/publication-audience';

const draft = (recipientText: string): PublicationDraft => ({
  link: '', files: [], groupIds: ['oc_configured'], recipientText,
  preview: null, fieldEdits: {}, schemaStale: false, pendingRequestId: null,
});

describe('file publication recipient drafts', () => {
  it('separates old manually entered people without changing the pending request recipients', () => {
    const old = { ...draft(' 曾用姓名\r\noc_group\nou_old\n oc_group '), pendingRequestId: 'pending' };
    const restored = restorePublicationRecipients(old);
    expect(restored).toEqual({ groupText: 'oc_group', people: [], legacy: ['曾用姓名', 'ou_old'] });
    expect([...restored.legacy, ...publicationRecipientLines(restored.groupText)].sort())
      .toEqual(publicationRecipientLines(old.recipientText).sort());
    expect(old.groupIds).toEqual(['oc_configured']);
  });

  it('restores selected identities and leaves new invalid group input for explicit correction', () => {
    const recipientPeople = [
      { openId: 'ou_a', name: '测试重名', building: 'A楼', position: '值班员' },
      { openId: 'ou_b', name: '测试重名', building: 'B楼', position: '值班员' },
    ];
    expect(restorePublicationRecipients({ ...draft('无效群号\noc_group'), recipientPeople })).toEqual({
      groupText: '无效群号\noc_group', people: recipientPeople, legacy: [],
    });
  });

  it('recognizes procedure types in file numbers and filenames and uses manual selection for a mixed batch', () => {
    const files = [
      { name: '机房操作规程.xlsx', code: '21V-JSNTFOC-sop-KT-341' },
      { name: 'ＥＯＰ 应急处理.pdf', code: 'OPS-023' },
      { name: '巡检规程.pdf', code: 'MOP-010' },
    ];
    expect(publicationProcedureTypes('auto', files)).toEqual(['SOP', 'EOP', 'MOP']);
    expect(publicationProcedureTypes('auto', [...files, { name: '公告.pdf', code: 'MOPS-2026' }])).toEqual([]);
    expect(publicationProcedureTypes('MOP', [{ name: '公告.pdf', code: '' }])).toEqual(['MOP']);
    expect(publicationProcedureTypes('other', files)).toEqual([]);
    expect(publicationProcedureTypes('auto', [])).toEqual([]);
  });

  it('keeps explicit edits as the roster changes and restores the exact recipients of a pending request', () => {
    const titles = ['制冷工程师', '设施运维主管', '设施运维副经理'];
    const defaultPeople = Array.from({ length: 29 }, (_, i) => ({
      openId: `ou_test_${i}`, name: `测试人员 ${i}`, building: 'B楼', position: titles[i % titles.length],
    }));
    const additional = { openId: 'ou_extra', name: '调度员', building: 'A楼', position: '值班员' };
    const roster = [...defaultPeople, additional];
    expect(publicationAudiencePeople(EMPTY_PUBLICATION_AUDIENCE, true, roster)).toEqual(defaultPeople);
    const excluded = changePublicationAudiencePerson(EMPTY_PUBLICATION_AUDIENCE, defaultPeople[0], false);
    const audience = changePublicationAudiencePerson(excluded, additional, true);
    const people = publicationAudiencePeople(audience, true, roster);
    expect(new Set(people)).toEqual(new Set([additional, ...defaultPeople.slice(1)]));
    expect(publicationAudiencePeople(audience, false, roster)).toEqual([additional]);
    const snapshot = { ...draft('oc_group'), recipientPeople: people, recipientAudience: audience, pendingRequestId: 'pending' };
    const changedRoster = [...roster, { ...defaultPeople[0], openId: 'ou_new' }];
    expect(publicationAudiencePeople(audience, true, changedRoster)).toHaveLength(30);
    expect(restorePublicationRecipients(snapshot).people).toEqual(people);
  });
});
