import {
  clearCrossIssueRegistrationDraft, crossIssueValidationError, readCrossIssueRegistrationDraft,
  registrationValuesForKind, saveCrossIssueRegistrationDraft,
} from '../../client/src/pages/RiskInspectionDashboard/cross-issue-registration-draft';

test('restores the exact create request after a page reload without sharing it across sessions', () => {
  const entries = new Map<string, string>();
  const storage = {
    getItem: (key: string) => entries.get(key) ?? null,
    setItem: (key: string, value: string) => { entries.set(key, value); },
    removeItem: (key: string) => { entries.delete(key); },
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
  clearCrossIssueRegistrationDraft(storage, key, 'late-response-from-previous-request');
  expect(readCrossIssueRegistrationDraft(storage, key)).toEqual(request);
  clearCrossIssueRegistrationDraft(storage, key, request.input.clientMutationId);
  expect(readCrossIssueRegistrationDraft(storage, key)).toBeUndefined();
  storage.setItem(key, JSON.stringify({ ...request, input: { ...request.input, clientMutationId: 'invalid' } }));
  expect(readCrossIssueRegistrationDraft(storage, key)).toBeUndefined();
  storage.setItem(key, JSON.stringify({ ...request, input: { ...request.input, revision: 'original-record' } }));
  expect(readCrossIssueRegistrationDraft(storage, key)).toBeUndefined();
  storage.setItem(key, '{');
  expect(readCrossIssueRegistrationDraft(storage, key)).toBeUndefined();
});

test('restores each category draft and never transfers verification or category-specific fields to a new form', () => {
  const drill = { description: '演练问题', building: '南通A楼', owner: ['one'], reviewed: true,
    complete: true, rectification: '演练整改', inspectionItem: '场景核对', issueLevel: '重要' };
  const change = { description: '变更问题', building: '南通B楼', complete: false };
  expect(registrationValuesForKind(drill)).toEqual({ description: '演练问题', building: '南通A楼', owner: ['one'] });
  expect(registrationValuesForKind(change, drill)).toEqual(drill);
  expect(registrationValuesForKind(drill, change)).toEqual(change);
  expect(registrationValuesForKind(drill, {})).toEqual({});
});

test('validates new or modified years, owner limits and review sequence without blocking unchanged old years', () => {
  for (const year of ['2026', '2026年']) expect(crossIssueValidationError({ year }, { year })).toBe('');
  for (const year of ['202', '0000年', '', '26/12']) expect(crossIssueValidationError({ year }, { year })).toContain('年度');
  expect(crossIssueValidationError({ year: '2026/12' }, { description: '更新一项' })).toBe('');
  expect(crossIssueValidationError({ year: '2026', month: '2025年10月' }, { year: '2026' })).toContain('年度与月份不一致');
  expect(crossIssueValidationError({ year: '2026年', month: '2026/10' }, { month: '2026/10' })).toBe('');
  expect(crossIssueValidationError({ reviewed: true, complete: false }, { reviewed: true })).toContain('整改完成');
  expect(crossIssueValidationError({ reviewed: true, complete: true }, { reviewed: true })).toBe('');
  const owner = Array.from({ length: 21 }, (_, i) => String(i));
  expect(crossIssueValidationError({ owner }, { owner })).toContain('20');
  expect(crossIssueValidationError({ owner: owner.slice(1) }, { owner: owner.slice(1) })).toBe('');
});
