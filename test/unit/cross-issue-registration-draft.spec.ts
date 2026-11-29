import { readCrossIssueRegistrationDraft, saveCrossIssueRegistrationDraft } from '../../client/src/pages/RiskInspectionDashboard/cross-issue-registration-draft';

test('restores the exact create request after a page reload without sharing it across sessions', () => {
  const entries = new Map<string, string>();
  const storage = {
    getItem: (key: string) => entries.get(key) ?? null,
    setItem: (key: string, value: string) => { entries.set(key, value); },
  };
  const request = {
    kind: 'drill' as const,
    input: {
      values: { building: '南通A楼', month: '11月', description: '隔离提交', issueLevel: null },
      clientMutationId: '00000000-0000-4000-8000-000000000001',
    },
  };
  const key = 'vnet-cross-issue-registration:synthetic-session';
  saveCrossIssueRegistrationDraft(storage, key, request);
  expect(readCrossIssueRegistrationDraft({ getItem: storage.getItem }, key)).toEqual(request);
  expect(readCrossIssueRegistrationDraft(storage, 'vnet-cross-issue-registration:other-session')).toBeUndefined();
  storage.setItem(key, JSON.stringify({ ...request, input: { ...request.input, clientMutationId: 'invalid' } }));
  expect(readCrossIssueRegistrationDraft(storage, key)).toBeUndefined();
});
