import {
  publicationRecipientLines, restorePublicationRecipients, type PublicationDraft,
} from '../../client/src/pages/FilePublication/publication-draft';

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
});
