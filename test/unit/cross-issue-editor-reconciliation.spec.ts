import type { CrossIssueEditField } from '../../shared/risk-inspection.interface';
import { changedRiskIssueFields, mergeRiskIssueEditDraft } from '../../client/src/pages/RiskInspectionDashboard/CrossIssueEditorDialog';

jest.mock('@lark-apaas/client-toolkit/utils/getAxiosForBackend', () => ({ axiosForBackend: jest.fn() }), { virtual: true });
jest.mock('../../client/src/access/AccessProvider', () => ({ useAccess: jest.fn() }));
jest.mock('../../client/src/api/csrf-token', () => ({ getCurrentCsrfToken: () => 'synthetic' }));

const fields: CrossIssueEditField[] = [
  { key: 'description', type: 'textarea', label: '问题描述' },
  { key: 'rectification', type: 'textarea', label: '整改措施' },
  { key: 'owner', type: 'person', label: '提出人' },
];

test('fast input requires review only where the original field also changed during loading', () => {
  const values = { description: '他人刚修改', rectification: '他人补充', owner: ['two', 'one'] };
  const baseline = { description: '旧内容', rectification: '未填写', owner: ['one', 'two'] };
  const touched = new Set(['description', 'owner']);
  expect(changedRiskIssueFields({ fields, values }, baseline, touched)).toEqual([fields[0]]);
  expect(mergeRiskIssueEditDraft({ fields, values }, { description: '我的草稿' }, [...touched]))
    .toEqual({ ...values, description: '我的草稿' });
  expect(changedRiskIssueFields({ fields, values }, values, touched)).toEqual([]);
});

test('losing a detail link drops its draft while retaining independent changes on the original summary', () => {
  const touched = new Set(['description', 'rectification']);
  const editor = { fields: [fields[0]], values: { description: '原内容' } };
  const baseline = { ...editor.values, rectification: '旧整改' };
  expect(changedRiskIssueFields(editor, baseline, touched)).toEqual([]);
  expect(mergeRiskIssueEditDraft(editor, { description: '新内容', rectification: '不可提交' }, [...touched]))
    .toEqual({ description: '新内容' });
});
