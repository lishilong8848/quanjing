import { axiosForBackend } from '@lark-apaas/client-toolkit/utils/getAxiosForBackend';
import type { AliRiskIssue, AliRiskInspectionDashboard, CrossInspectionDashboard, CrossInspectionIssue, CrossIssueEditField } from '../../shared/risk-inspection.interface';
import { getRiskAliIssueEditor, updateRiskAliIssue } from '../../client/src/api/risk-ali-issues';
import { getRiskCrossIssueEditor, registerRiskCrossIssue, updateRiskCrossIssue } from '../../client/src/api/risk-cross-issues';
import { createAliIssueDetail, createCrossIssueDetail } from '../../client/src/pages/RiskInspectionDashboard/detail-model';
import { mergeRiskIssueEditDraft, riskIssueQuickDraft } from '../../client/src/pages/RiskInspectionDashboard/CrossIssueEditorDialog';
import { patchAliRiskIssue, patchCrossRiskIssue } from '../../client/src/pages/RiskInspectionDashboard/model';

jest.mock('@lark-apaas/client-toolkit/utils/getAxiosForBackend', () => ({ axiosForBackend: jest.fn() }), { virtual: true });
jest.mock('../../client/src/access/AccessProvider', () => ({ useAccess: jest.fn() }));
jest.mock('../../client/src/api/csrf-token', () => ({ getCurrentCsrfToken: () => 'fixture-csrf' }));

const request = axiosForBackend as unknown as jest.Mock;
const signal = new AbortController().signal;
const id = 'recExistingFixture';
const originalRevision = 'revision-original';
const fields: CrossIssueEditField[] = [{ key: 'description', label: '问题描述', type: 'textarea' }];
const payloadWithForbiddenTarget = { values: { description: '新增的文字' }, revision: originalRevision, clientMutationId: 'fixture-edit-1', targetKind: 'change' as const };
const payload = { values: payloadWithForbiddenTarget.values, revision: originalRevision, clientMutationId: 'fixture-edit-1' };
const crossIssue: CrossInspectionIssue = { id, sourceKind: 'drill', canEdit: true, building: 'A楼', month: '2026年11月', tag: '模拟', type: '演练', description: '原演练问题', owner: '隔离甲', rectification: '原内容', status: 'pending', createdAt: '2026-11-04' };
const aliIssue: AliRiskIssue = { id, canEdit: true, building: 'A楼', specialty: '电气', level: 'low', levelLabel: '低风险', description: '原现场风险', discoveredAt: '2026-12-03', dueAt: '2026-12-04', closedAt: null, owner: '隔离乙', status: 'rectifying', statusLabel: '整改中', overdueDays: 4, recordedInArk: true };

afterEach(() => request.mockReset());

test.each([
  ['交叉互查', '/api/risk-inspection/cross/issues/drill', () => getRiskCrossIssueEditor('drill', id, signal), () => updateRiskCrossIssue('drill', id, payloadWithForbiddenTarget), crossIssue, { kind: 'drill' }],
  ['现场风险', '/api/risk-inspection/ali/issues', () => getRiskAliIssueEditor(id, signal), () => updateRiskAliIssue(id, payloadWithForbiddenTarget), aliIssue, {}],
] as const)('%s reads and PATCHes only the exact original ID, without sending a new kind', async (_label, base, read, save, issue, extra) => {
  request.mockResolvedValueOnce({ data: { ...extra, recordId: id, revision: originalRevision, fields, values: { description: issue.description } } });
  request.mockResolvedValueOnce({ data: { recordId: id, issue } });
  await expect(read()).resolves.toMatchObject({ recordId: id, revision: originalRevision });
  await expect(save()).resolves.toEqual({ recordId: id, issue });
  expect(request.mock.calls.map(([config]) => [config.method, config.url])).toEqual([['GET', `${base}/${id}/editor`], ['PATCH', `${base}/${id}`]]);
  if (_label === '交叉互查') expect(request.mock.calls[0][0]).toMatchObject({ params: { people: '0' } });
  expect(request.mock.calls[1][0]).toMatchObject({ data: payload, headers: { 'X-Suda-Csrf-Token': 'fixture-csrf' } });
  expect(request.mock.calls[1][0].data).not.toHaveProperty('targetKind');
});

test('missing/wrong existing ID fails closed, while explicitly registering uses POST', async () => {
  expect(() => updateRiskCrossIssue('drill', '', payload)).toThrow('原问题记录编号无效');
  expect(() => updateRiskAliIssue('../editor', payload)).toThrow('原问题记录编号无效');
  expect(request).not.toHaveBeenCalled();
  request.mockResolvedValueOnce({ data: { kind: 'drill', recordId: 'recWrong', revision: originalRevision, fields, values: {} } });
  request.mockResolvedValueOnce({ data: { recordId: 'recWrong', issue: { ...aliIssue, id: 'recWrong' } } });
  request.mockResolvedValueOnce({ data: { recordId: 'recNew', issue: { ...crossIssue, id: 'recNew' } } });
  await expect(getRiskCrossIssueEditor('drill', id, signal)).rejects.toThrow('未确认原问题记录及版本');
  await expect(updateRiskAliIssue(id, payload)).rejects.toThrow('未确认原问题记录的保存结果');
  await expect(registerRiskCrossIssue('drill', payload)).resolves.toMatchObject({ recordId: 'recNew' });
  expect(request.mock.calls[2][0]).toMatchObject({ method: 'POST', url: '/api/risk-inspection/cross/issues/drill' });
});

test('cross issue owner directory is requested explicitly and still validates record identity', async () => {
  request.mockResolvedValueOnce({ data: { kind: 'drill', recordId: 'recWrong', revision: originalRevision, fields, values: {} } });
  await expect(getRiskCrossIssueEditor('drill', id, signal, true)).rejects.toThrow('未确认原问题记录及版本');
  expect(request.mock.calls[0][0]).toMatchObject({ params: { people: '1' } });
});

test('list preview is instant, then only compatible typed changes survive authoritative metadata', () => {
  expect(createAliIssueDetail({ ...aliIssue, canEdit: false }).issueToEdit).toBeUndefined();
  expect(createCrossIssueDetail({ ...crossIssue, sourceKind: undefined }).issueToEdit).toBeUndefined();
  expect(riskIssueQuickDraft(createAliIssueDetail(aliIssue).issueToEdit!)).toEqual({ description: aliIssue.description, dueAt: aliIssue.dueAt, closedAt: '' });
  expect(riskIssueQuickDraft(createCrossIssueDetail({ ...crossIssue, canDraftRectification: true }).issueToEdit!)).toEqual({ description: crossIssue.description, rectification: crossIssue.rectification });
  expect(riskIssueQuickDraft(createCrossIssueDetail(crossIssue).issueToEdit!)).toEqual({ description: crossIssue.description });
  for (const target of [createAliIssueDetail(aliIssue).issueToEdit!, createCrossIssueDetail(crossIssue).issueToEdit!]) {
    const editor = { fields, values: { description: '权威当前值', closedAt: null } };
    expect(mergeRiskIssueEditDraft(editor, { description: target.issue.description }, [])).toEqual(editor.values);
    expect(mergeRiskIssueEditDraft(editor, { description: '已开始修改', rectification: '明细无安全关联' }, ['description', 'rectification']))
      .toEqual({ description: '已开始修改', closedAt: null });
  }
});

test('saving completion in a Cross row updates its closure rate once and keeps other completed work out of legacy', () => {
  const awaiting = { ...crossIssue, id: 'recAwaiting', status: 'closed' as const, rectificationComplete: true, rectificationReviewed: false };
  const data: CrossInspectionDashboard = {
    selectedMonth: '2026年12月', summary: { historyTotal: 2, monthlyTotal: 0, legacyTotal: 1, closureRate: 50 },
    buildingRectification: [], issues: [crossIssue, awaiting], legacyIssues: [crossIssue],
    options: { buildings: ['A楼'], months: ['2026年11月'], types: ['演练'] }, syncedAt: '', sourceUpdatedAt: null, sourceStatus: 'fresh', warnings: [],
  };
  const saved = { ...crossIssue, description: '已编辑同一单', status: 'closed' as const, rectificationComplete: true, rectificationReviewed: false };
  const patched = patchCrossRiskIssue(data, id, saved);
  expect(patched.issues).toEqual([saved, awaiting]);
  expect(patched.legacyIssues).toEqual([]);
  expect(patched.summary).toMatchObject({ historyTotal: 2, legacyTotal: 0, closureRate: 100 });
  expect(patchCrossRiskIssue(data, 'recMissing', { ...saved, id: 'recMissing' })).toBe(data);
  expect(patchCrossRiskIssue(data, id, awaiting)).toBe(data);
  expect(patchCrossRiskIssue(data, 'recNew', { ...saved, id: 'recNew' }, true).issues.map(row => row.id)).toEqual(['recNew', id, 'recAwaiting']);
});

test('closing an Ali issue refreshes its statistics without appending or altering an unrelated row', () => {
  const unchanged = { ...aliIssue, id: 'recUnchanged' };
  const data: AliRiskInspectionDashboard = {
    month: '2026-12', summary: { historyTotal: 2, unrecorded: 0, monthlyAdded: 2, rectificationRate: 0, monthlyClosed: 0 },
    severityDistribution: [], statusDistribution: [], issues: [aliIssue, unchanged], unresolvedIssues: [aliIssue, unchanged], overdueIssues: [aliIssue, unchanged],
    completionTrend: [{ label: '12/1', value: 0 }], categoryDistribution: [{ label: '电气', normal: 0, overdue: 2 }],
    options: { specialties: ['电气'], levels: ['low'], statuses: ['rectifying'] }, syncedAt: '', sourceUpdatedAt: null, sourceStatus: 'fresh', warnings: [],
  };
  const saved: AliRiskIssue = { ...aliIssue, status: 'completed', statusLabel: '已完成', closedAt: '2026-12-05', overdueDays: 0 };
  const patched = patchAliRiskIssue(data, id, saved);
  expect(patched.issues).toEqual([saved, unchanged]);
  expect(patched.unresolvedIssues).toEqual([unchanged]);
  expect(patched.overdueIssues).toEqual([unchanged]);
  expect(patched.summary).toMatchObject({ historyTotal: 2, monthlyClosed: 1, rectificationRate: 50 });
  expect(patched.completionTrend).toEqual([{ label: '12/1', value: 50 }]);
  expect(patchAliRiskIssue(data, 'recMissing', { ...saved, id: 'recMissing' })).toBe(data);
});

test('Ali history month does not re-anchor current trend or change it for a description-only edit', () => {
  const current = { ...aliIssue, discoveredAt: '2027-01-01' };
  const old = { ...aliIssue, id: 'recHistory', discoveredAt: '2026-01-01' };
  const data: AliRiskInspectionDashboard = {
    month: '2026-01', summary: { historyTotal: 2, unrecorded: 0, monthlyAdded: 1, rectificationRate: 0, monthlyClosed: 0 },
    severityDistribution: [], statusDistribution: [], issues: [current, old], unresolvedIssues: [current, old], overdueIssues: [current, old],
    completionTrend: [{ label: '12/27', value: 0 }], categoryDistribution: [],
    options: { specialties: ['电气'], levels: ['low'], statuses: ['rectifying'] }, syncedAt: '2026-12-31T16:45:00Z', sourceUpdatedAt: null, sourceStatus: 'fresh', warnings: [],
  };
  expect(patchAliRiskIssue(data, id, { ...current, description: '只改文字' }).completionTrend).toBe(data.completionTrend);
  expect(patchAliRiskIssue(data, id, { ...current, status: 'completed', overdueDays: 0 }).completionTrend).toEqual([{ label: '12/27', value: 100 }]);
});
