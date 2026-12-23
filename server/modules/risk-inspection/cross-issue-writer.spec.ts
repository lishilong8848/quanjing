import type { HttpService } from '@nestjs/axios';
import { BadRequestException, ConflictException, ForbiddenException, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AccessPrincipal } from '../../../shared/access-control.interface';
import { hasBusinessPermissionSomewhere } from '../../../shared/business-permissions';
import type { CrossIssueKind } from '../../../shared/risk-inspection.interface';
import type { AccessConfigurationDirectory } from '../../common/access/access-configuration.directory';
import { feishuIdentityFingerprint } from '../../common/access/feishu-access-approved-grants';
import { getTenantAccessToken, invalidateBitableRecordCache, type BitableRecordItem } from '../../common/feishu/bitable-direct-read';
import { CROSS_ISSUE_APP_TOKEN, CROSS_ISSUE_SOURCES, CROSS_ISSUE_SUMMARY_TABLE, crossIssueLinks, emptyCrossIssueLink } from './cross-issue-editor';
import { canDraftCrossIssueRectification, canEditCrossIssue, canManageCrossIssues, type CrossIssuePrincipal, CrossIssueWriter } from './cross-issue-writer';
import { mapCrossInspectionDashboard } from './risk-inspection.mapper';
import { RiskInspectionService } from './risk-inspection.service';

jest.mock('../../common/feishu/bitable-direct-read', () => ({
  ...jest.requireActual('../../common/feishu/bitable-direct-read'),
  getTenantAccessToken: jest.fn(),
  invalidateBitableRecordCache: jest.fn(),
}));

const ADMIN = { role: 'admin', purchaseBuilding: null } as const;
const BUILDING_ADMIN = { role: 'building_admin', purchaseBuilding: 'A楼' } as const;
const MEMBER = { role: 'site_member', purchaseBuilding: null } as const;
const MUTATION = '00000000-0000-4000-8000-000000000001';
const KIND_CASES = [
  ['drill', 'tblA9o8L4eiAdCMU', '演练', '问题和意见'],
  ['other', 'tblVtDhdsRW4wKRr', '其他', '问题和建议'],
  ['change', 'tblD7RfQMIpu5LqA', '变更', '问题和意见'],
] as const;
const API = `https://open.feishu.cn/open-apis/bitable/v1/apps/${CROSS_ISSUE_APP_TOKEN}/tables`;

test('rectification content or completion closes an issue independently of review', () => {
  const issue = { record_id: 'rec_summary', fields: { 楼栋: '南通A楼', 月份: '11月', 类型: '演练', 演练: ['rec_detail'], 整改情况: '' } };
  const statuses = [
    [{ 整改措施: '已回收' }, 'closed', 100],
    [{ 整改措施: '已回收', 整改完成: false, 整改复核: false }, 'closed', 100],
    [{ 整改措施: '已处理', 整改完成: true }, 'closed', 100],
    [{ 整改措施: '已处理', 整改完成: true, 整改复核: false }, 'closed', 100],
    [{ 整改措施: '已处理', 整改完成: true, 整改复核: true }, 'closed', 100],
    [{ 整改完成: true }, 'closed', 100],
    [{ 整改措施: '重新培训演练', 整改完成: false, 整改复核: true }, 'closed', 100],
    [{ 整改措施: '   ', 整改完成: false }, 'unresolved', 0],
    [{ 整改完成: false, 整改复核: true }, 'unresolved', 0],
  ] as const;
  for (const [fields, status, closureRate] of statuses) {
    const data = mapCrossInspectionDashboard([issue], {
      syncedAt: '2026-11-28T00:00:00Z', details: new Map([['drill:rec_detail', { fields }]]),
    });
    expect(data.issues[0].status).toBe(status);
    expect(data.summary.closureRate).toBe(closureRate);
  }
});

const select = (field_name: string, ...values: string[]) => ({
  field_name,
  type: 3,
  property: { options: values.map(name => ({ name })) },
});

function harness() {
  const rows = new Map<string, BitableRecordItem>();
  const created = new Map<string, string>();
  const onChange = jest.fn();
  const read = (table: string, id: string) => structuredClone(rows.get(`${table}/${id}`));
  const seed = (table: string, id: string, fields: Record<string, unknown>) => {
    rows.set(`${table}/${id}`, { record_id: id, fields: structuredClone(fields) });
  };
  const seedDetail = (table: string, id: string, owner: string, fields: Record<string, unknown>) =>
    seed(table, id, { 汇总表: { link_record_ids: [owner] }, ...fields });
  const success = (data: object) => ({ data: { code: 0, data } });
  const path = (url: string) => {
    if (!url.startsWith(API + '/')) throw new Error(`Unexpected Feishu mock URL ${url}`);
    return url.slice(API.length + 1).split('/');
  };
  const get = jest.fn(async (url: string) => {
    const [table, resource, id] = path(url);
    if (resource === 'fields') {
      const source = Object.values(CROSS_ISSUE_SOURCES).find(item => item.tableId === table);
      const items = source
        ? [select(source.item, '记录检查'), select('问题等级', '一般')]
        : [select('楼栋', '南通A楼', '南通B楼'), select('月份', '10月', '11月', '2025年10月')];
      return success({ items, has_more: false });
    }
    const record = read(table, id);
    return record ? success({ record }) : { data: { code: 1254043 } };
  });
  const post = jest.fn(async (url: string, body: { fields: Record<string, unknown> }, config: { params: { client_token: string } }) => {
    const [table] = path(url);
    const key = `${table}/${config.params.client_token}`;
    let id = created.get(key);
    if (!id) {
      id = `recNew${created.size + 1}`;
      created.set(key, id);
      seed(table, id, body.fields);
      if (table === CROSS_ISSUE_SUMMARY_TABLE) {
        for (const source of Object.values(CROSS_ISSUE_SOURCES)) {
          for (const detailId of crossIssueLinks(body.fields[source.label])) {
            const detail = rows.get(`${source.tableId}/${detailId}`);
            if (detail?.fields) detail.fields['汇总表'] = { link_record_ids: [id] };
          }
        }
      }
    }
    return success({ record: read(table, id) });
  });
  const put = jest.fn(async (url: string, body: { fields: Record<string, unknown> }) => {
    const [table, , id] = path(url);
    const record = read(table, id);
    if (!record) throw new Error(`Mock update targets a missing record ${id}`);
    seed(table, id, { ...record.fields, ...body.fields });
    return success({ record: read(table, id) });
  });
  const http = { axiosRef: { get, post, put } } as unknown as HttpService;
  const restart = () => new CrossIssueWriter(
    http,
    () => undefined,
    async () => [{ value: 'ou_synthetic_person', label: '测试人员' }],
    () => true,
    onChange,
  );
  return { writer: restart(), restart, http, seed, seedDetail, read, get, post, put, onChange, rows };
}

function summary(kind: CrossIssueKind, detailId?: string, building = '南通A楼') {
  const { label } = CROSS_ISSUE_SOURCES[kind];
  return {
    楼栋: building, 月份: '10月', 类型: label, 问题: '测试原问题',
    ...(detailId ? { [label]: [{ record_ids: [detailId] }] } : {}),
  };
}

test('recognizes empty Feishu relationships while retaining malformed relationship checks', () => {
  for (const value of [{}, [{}], null, [], { link_record_ids: [] }, { record_ids: [] }]) {
    expect(emptyCrossIssueLink(value)).toBe(true);
  }
  for (const value of [{ link_record_ids: null }, { unknown: [] }, { link_record_ids: ['recDetail'] }, new Date()]) {
    expect(emptyCrossIssueLink(value)).toBe(false);
  }
});

test('only the same-building, exclusively owned linked detail permits drafting rectification', () => {
  const record = { record_id: 'recSummary', fields: { ...summary('drill', 'recDetail'), 其他: {}, 变更: {} } };
  const detail = { record_id: 'recDetail', fields: { 飞检楼栋: '南通A楼', 汇总表: { link_record_ids: ['recSummary'] }, 整改措施: '测试整改' } };
  expect(canDraftCrossIssueRectification(ADMIN, 'drill', record, detail)).toBe(true);
  expect(canDraftCrossIssueRectification(ADMIN, 'drill', record, { ...detail, fields: { ...detail.fields, 汇总表: {} } })).toBe(false);
  expect(canDraftCrossIssueRectification(BUILDING_ADMIN, 'drill', record, { ...detail, fields: { ...detail.fields, 飞检楼栋: '南通B楼' } })).toBe(false);
  expect(canDraftCrossIssueRectification(ADMIN, 'drill', record, { ...detail, fields: { ...detail.fields, 汇总表: ['recSummary', 'recShared'] } })).toBe(false);
  expect(canDraftCrossIssueRectification(ADMIN, 'drill', record, { ...detail, fields: { ...detail.fields, 汇总表: ['recSummary', 'invalid'] } })).toBe(false);
  expect(canDraftCrossIssueRectification(ADMIN, 'drill', { ...record, fields: { ...record.fields, 演练: { link_record_ids: ['recDetail', 'bad'] } } }, detail)).toBe(false);
  expect(canDraftCrossIssueRectification(ADMIN, 'drill', { ...record, fields: { ...record.fields, 其他: ['recUnrelated'] } }, detail)).toBe(false);
});

describe('cross-inspection issue Bitable writes', () => {
  it('opens and saves text without loading the people directory and retains existing owners', async () => {
    const { http, seed, seedDetail, read, put, post, onChange } = harness();
    const people = jest.fn(async () => [{ value: 'ou_candidate', label: '可选人员' }]);
    const writer = new CrossIssueWriter(http, () => undefined, people, () => true, onChange);
    seed(CROSS_ISSUE_SUMMARY_TABLE, 'recOpenFast', { ...summary('drill', 'recFastDetail'), 整改情况: '原整改内容', 问题提交人: [{ id: 'ou_existing', name: '原提出人' }] });
    seedDetail(CROSS_ISSUE_SOURCES.drill.tableId, 'recFastDetail', 'recOpenFast', { 飞检楼栋: '南通A楼', 整改措施: '原整改内容' });
    const fast = await writer.editor('drill', 'recOpenFast', ADMIN, undefined, false);
    expect(people).not.toHaveBeenCalled();
    expect(fast.values).toMatchObject({ owner: ['ou_existing'], rectification: '原整改内容' });
    expect(fast.fields.find(field => field.key === 'owner')?.options).toEqual([{ value: 'ou_existing', label: '原提出人' }]);
    const full = await writer.editor('drill', 'recOpenFast', ADMIN);
    expect(people).toHaveBeenCalledTimes(1);
    expect(full.fields.find(field => field.key === 'owner')?.options?.map(option => option.value)).toEqual(['ou_candidate', 'ou_existing']);
    expect(full.revision).toBe(fast.revision);
    const saved = await writer.save('drill', 'recOpenFast', { clientMutationId: MUTATION, revision: fast.revision, values: { rectification: '变更后的整改' } }, ADMIN);
    expect(saved.issue).toMatchObject({ status: 'closed', rectification: '变更后的整改' });
    expect(people).toHaveBeenCalledTimes(1);
    expect(post).not.toHaveBeenCalled();
    expect(put).toHaveBeenCalledTimes(1);
    expect(read(CROSS_ISSUE_SOURCES.drill.tableId, 'recFastDetail')?.fields?.['整改措施']).toBe('变更后的整改');
    const current = await writer.editor('drill', 'recOpenFast', ADMIN, undefined, false);
    const cleared = await writer.save('drill', 'recOpenFast', { clientMutationId: '00000000-0000-4000-8000-000000000002', revision: current.revision, values: { rectification: '' } }, ADMIN);
    expect(cleared.issue).toMatchObject({ status: 'unresolved', rectification: '' });
    expect(read(CROSS_ISSUE_SUMMARY_TABLE, 'recOpenFast')?.fields?.['整改情况']).toBe('原整改内容');
  });
  const originalReceiptDir = process.env.RISK_CROSS_ISSUE_REGISTRATION_DIR;
  let receiptDir: string;

  beforeEach(() => {
    jest.clearAllMocks();
    jest.mocked(getTenantAccessToken).mockResolvedValue('synthetic-token');
    receiptDir = mkdtempSync(join(tmpdir(), 'cross-issue-receipts-'));
    process.env.RISK_CROSS_ISSUE_REGISTRATION_DIR = receiptDir;
  });

  afterEach(() => {
    if (originalReceiptDir === undefined) delete process.env.RISK_CROSS_ISSUE_REGISTRATION_DIR;
    else process.env.RISK_CROSS_ISSUE_REGISTRATION_DIR = originalReceiptDir;
    rmSync(receiptDir, { recursive: true, force: true });
  });

  it.each(KIND_CASES)('registers %s in its own detail table and binds the summary with reusable create tokens', async (kind, table, label, descriptionField) => {
    const { writer, post, read, onChange } = harness();
    const editor = await writer.editor(kind, undefined, ADMIN);
    expect(editor.kind).toBe(kind);
    expect(editor.fields).toContainEqual(expect.objectContaining({ key: 'owner', options: [{ value: 'ou_synthetic_person', label: '测试人员' }] }));
    const payload = { clientMutationId: MUTATION, values: {
      building: '南通A楼', year: '2026', month: '11月', owner: ['ou_synthetic_person'], description: '测试问题',
      inspectionItem: '记录检查', rectification: '处理完毕', complete: true, reviewed: true,
    } };

    const [first, second] = await Promise.all([
      writer.save(kind, undefined, payload, ADMIN), writer.save(kind, undefined, payload, ADMIN),
    ]);

    expect(second).toEqual(first);
    const [[detailUrl, detailBody, detailRequest], [summaryUrl, summaryBody, summaryRequest]] = post.mock.calls;
    expect(detailUrl).toBe(`${API}/${table}/records`);
    expect(detailBody.fields).toMatchObject({ [descriptionField]: '测试问题', 飞检楼栋: '南通A楼', 月份: '11月', 整改措施: '处理完毕', 整改完成: true, 整改复核: true });
    expect(summaryUrl).toBe(`${API}/${CROSS_ISSUE_SUMMARY_TABLE}/records`);
    expect(summaryBody.fields).toMatchObject({ 类型: label, 问题: '测试问题', 问题提交人: [{ id: 'ou_synthetic_person' }] });
    const [detailId] = summaryBody.fields[label] as string[];
    expect(read(table, detailId)?.fields).toMatchObject(detailBody.fields);
    expect(read(CROSS_ISSUE_SUMMARY_TABLE, first.recordId)?.fields).toEqual(summaryBody.fields);
    expect(detailRequest.params.client_token).not.toBe(summaryRequest.params.client_token);
    expect(post).toHaveBeenCalledTimes(2);
    expect(onChange).toHaveBeenCalledWith(expect.objectContaining({ record_id: first.recordId }));
    expect(invalidateBitableRecordCache).toHaveBeenCalledWith({ appToken: CROSS_ISSUE_APP_TOKEN, tableId: table, deletePersisted: true });
  });

  it.each([false, true])('recovers a summary timeout after restarting the writer (Feishu committed=%s)', async committed => {
    const { writer, restart, post, rows } = harness();
    const send = post.getMockImplementation()!;
    post.mockImplementationOnce(send).mockImplementationOnce(async (...args) => {
      if (committed) await send(...args);
      throw new Error('synthetic summary timeout');
    });
    const payload = { clientMutationId: MUTATION, values: { building: '南通A楼', year: '2026', month: '11月', description: '隔离重试' } };
    await expect(writer.save('drill', undefined, payload, ADMIN)).rejects.toBeInstanceOf(ServiceUnavailableException);
    expect(rows.size).toBe(committed ? 2 : 1);

    const result = await restart().save('drill', undefined, payload, ADMIN);
    await expect(restart().save('drill', undefined, payload, ADMIN)).resolves.toEqual(result);
    expect(rows.size).toBe(2);
    expect(post).toHaveBeenCalledTimes(committed ? 2 : 3);
    if (!committed) expect(post.mock.calls[1]).toEqual(post.mock.calls[2]);
    expect(rows.get(`${CROSS_ISSUE_SUMMARY_TABLE}/${result.recordId}`)?.fields?.['演练']).toEqual(['recNew1']);
    await expect(restart().save('drill', undefined, { ...payload, values: { ...payload.values, description: '不同请求' } }, ADMIN)).rejects.toBeInstanceOf(ConflictException);
    expect(post).toHaveBeenCalledTimes(committed ? 2 : 3);
  });

  it.each([['recSummary', 'recOther'], ['recSummary', 'invalid'], ['recSummary']])(
    'never posts another summary on uncertain recovery with ambiguous or changed ownership %#', async (...owners) => {
      const { writer, restart, post, rows, seed } = harness();
      const send = post.getMockImplementation()!;
      post.mockImplementationOnce(send).mockImplementationOnce(async () => {
        throw new Error('synthetic timeout');
      });
      const payload = { clientMutationId: MUTATION, values: { building: '南通A楼', month: '11月', description: '测试' } };
      await expect(writer.save('drill', undefined, payload, ADMIN)).rejects.toBeInstanceOf(ServiceUnavailableException);
      const detail = rows.get(CROSS_ISSUE_SOURCES.drill.tableId + '/recNew1')!;
      detail.fields!['汇总表'] = { link_record_ids: owners };
      seed(CROSS_ISSUE_SUMMARY_TABLE, 'recSummary', { ...summary('drill', 'recNew1'), 月份: '11月', 问题: '另一张单' });
      await expect(restart().save('drill', undefined, payload, ADMIN)).rejects.toBeInstanceOf(ServiceUnavailableException);
      expect(post).toHaveBeenCalledTimes(2);
    },
  );

  it('rejects invalid explicit years without blocking rectification of legacy issues', async () => {
    const { writer, post, put, seed, seedDetail } = harness();
    const values = { building: '南通A楼', month: '10月', description: '问题' };
    for (const year of ['0000', '', '20266', '去年']) {
      await expect(writer.save('drill', undefined, { clientMutationId: MUTATION, values: { ...values, year } }, ADMIN))
        .rejects.toThrow('四位年度');
    }
    await expect(writer.save('drill', undefined, { clientMutationId: MUTATION,
      values: { ...values, year: '2026', month: '2025年10月' } }, ADMIN)).rejects.toThrow('年度与月份不一致');
    expect(post).not.toHaveBeenCalled();
    seed(CROSS_ISSUE_SUMMARY_TABLE, 'recOld', { ...summary('drill', 'recOldDetail'), 年度: '2025-10' });
    seedDetail(CROSS_ISSUE_SOURCES.drill.tableId, 'recOldDetail', 'recOld', { 飞检楼栋: '南通A楼' });
    const { revision } = await writer.editor('drill', 'recOld', ADMIN);
    await writer.save('drill', 'recOld', { clientMutationId: MUTATION, revision, values: { rectification: '已整改' } }, ADMIN);
    expect(put).toHaveBeenCalledTimes(1);
  });

  it('resends the same token when Feishu commits a detail but the response is lost', async () => {
    const { writer, restart, post, rows } = harness();
    const send = post.getMockImplementation()!;
    post.mockImplementationOnce(async (...args) => {
      await send(...args);
      throw new Error('synthetic detail timeout');
    });
    const payload = { clientMutationId: MUTATION, values: { building: '南通A楼', month: '11月', description: '隔离重试' } };
    await expect(writer.save('change', undefined, payload, ADMIN)).rejects.toBeInstanceOf(ServiceUnavailableException);
    await restart().save('change', undefined, payload, ADMIN);
    expect(post.mock.calls[0]).toEqual(post.mock.calls[1]);
    expect(rows.size).toBe(2);
  });

  it.each(KIND_CASES)('clears both optional selects for %s and preserves required selects', async (kind, table, _label, descriptionField) => {
    const { writer, seed, seedDetail, put, read } = harness();
    const item = CROSS_ISSUE_SOURCES[kind].item;
    seed(CROSS_ISSUE_SUMMARY_TABLE, 'recEdit', summary(kind, 'recDetail'));
    seedDetail(table, 'recDetail', 'recEdit', { 飞检楼栋: '南通A楼', 月份: '10月', [descriptionField]: '测试原问题', [item]: '记录检查', 问题等级: '一般' });
    const { revision } = await writer.editor(kind, 'recEdit', ADMIN);
    const payload = { revision, clientMutationId: MUTATION, values: { inspectionItem: null, issueLevel: null } };
    await expect(writer.save(kind, 'recEdit', { ...payload, values: { building: null } }, ADMIN)).rejects.toThrow('不能更改楼栋');
    await expect(writer.save(kind, 'recEdit', { ...payload, values: { issueLevel: '无效选项' } }, ADMIN)).rejects.toThrow('问题等级选项已变更');
    expect(put).not.toHaveBeenCalled();
    await writer.save(kind, 'recEdit', payload, ADMIN);
    expect(read(table, 'recDetail')?.fields).toMatchObject({ [item]: null, 问题等级: null, 飞检楼栋: '南通A楼', 月份: '10月' });
    expect((await writer.editor(kind, 'recEdit', ADMIN)).values).toMatchObject({ inspectionItem: '', issueLevel: '' });
  });

  it('protects write access for editors before token acquisition and fences individual records and target buildings', async () => {
    const { writer, seed, post, put } = harness();
    const payload = { clientMutationId: MUTATION, values: { building: '南通A楼', month: '11月', description: '测试问题' } };
    await expect(writer.editor('drill', undefined, MEMBER)).rejects.toBeInstanceOf(ForbiddenException);
    await expect(writer.save('drill', undefined, payload, MEMBER)).rejects.toBeInstanceOf(ForbiddenException);
    expect(getTenantAccessToken).not.toHaveBeenCalled();

    seed(CROSS_ISSUE_SUMMARY_TABLE, 'recRestricted', summary('drill', undefined, '南通B楼'));
    await expect(writer.editor('drill', 'recRestricted', BUILDING_ADMIN)).rejects.toBeInstanceOf(ForbiddenException);
    await expect(writer.save('drill', 'recRestricted', { ...payload, revision: 'a'.repeat(32) + ':' + 'b'.repeat(32) }, BUILDING_ADMIN)).rejects.toBeInstanceOf(ForbiddenException);

    seed(CROSS_ISSUE_SUMMARY_TABLE, 'recInScope', summary('drill'));
    const editor = await writer.editor('drill', 'recInScope', BUILDING_ADMIN);
    expect(editor.fields.find(field => field.key === 'building')).toBeUndefined();
    await expect(writer.save('drill', 'recInScope', {
      ...payload, revision: editor.revision, values: { building: '南通B楼' },
    }, BUILDING_ADMIN)).rejects.toBeInstanceOf(ConflictException);
    expect(post).not.toHaveBeenCalled();
    expect(put).not.toHaveBeenCalled();
  });

  it.each(['feishu', 'personnel-password'])('checks the real %s account building for registration and rectification', async login => {
    const { http, read, seed, post, put } = harness();
    const source = { appId: 'cli_synthetic', appToken: 'synthetic-base', tableId: 'tblSynthetic' };
    const employee = { recordId: 'recEmployee', name: '测试楼栋员工', openId: 'ou_synthetic_person', active: true, type: 'employee', buildings: ['A楼'] };
    const employeeId = 'local-external-' + createHash('sha256').update(JSON.stringify([
      source.appId, source.appToken, source.tableId, employee.recordId,
    ])).digest('hex');
    const principal: AccessPrincipal = {
      role: 'site_member', purchaseBuilding: null, displayName: employee.name,
      accountId: login === 'feishu' ? `feishu-${feishuIdentityFingerprint(source.appId, employee.openId)}` : employeeId,
      effectiveAuthorization: {
        mode: 'follow', templateId: 'builtin-site_member', templateVersion: 1,
        baseline: { nativeRole: 'site_member', pages: ['/monthly-schedule', '/risk-inspection-dashboard/cross'], rules: [{
          id: 'legacy-site-risk-read-deny', module: 'risk', actions: ['read'], effect: 'deny', buildings: null, specialties: null,
        }] },
        overrides: { allowPages: [], denyPages: [], rules: [] },
      },
    };
    const snapshot = { appId: source.appId, personnelComplete: true, activeMembersComplete: true,
      personnelAuthority: { source, people: [{ ...employee, id: employeeId }] },
      activeMembers: [{ name: employee.name, openId: employee.openId, passwordAccountId: employeeId }],
      employmentState: { entries: [{ personnelIdentity: employeeId, openId: employee.openId, inactive: false }] },
    };
    const directory = { read: jest.fn(async () => snapshot) } as unknown as AccessConfigurationDirectory;
    const service = new RiskInspectionService(http, undefined, directory);
    expect(hasBusinessPermissionSomewhere(principal, { module: 'risk', action: 'read' })).toBe(false);
    jest.spyOn(service as unknown as { fetchRecords(): Promise<BitableRecordItem[]> }, 'fetchRecords').mockResolvedValue([
      { record_id: 'recOwnDashboard', fields: summary('drill') },
      { record_id: 'recOtherDashboard', fields: summary('drill', undefined, '南通B楼') },
      { record_id: 'recMismatched', fields: { ...summary('drill', 'recBDetail'), 整改情况: '不能通过汇总公式看到异楼整改' } },
      { record_id: 'recUnavailableDetail', fields: { ...summary('drill', 'recUnavailable'), 整改情况: '不能通过汇总公式看到未核实整改' } },
      { record_id: 'recRectificationOwner', fields: summary('drill', 'recOwnDetail') },
    ]);
    jest.spyOn(service as unknown as {
      readCrossRectification(): Promise<{ details: Map<string, BitableRecordItem>; hasFailures: boolean }>;
    }, 'readCrossRectification').mockResolvedValue({
      details: new Map([
        ['drill:recBDetail', { record_id: 'recBDetail', fields: { 飞检楼栋: '南通B楼', 整改措施: 'B楼整改', 汇总表: ['recMismatched'] } }],
        ['drill:recOwnDetail', { record_id: 'recOwnDetail', fields: { 飞检楼栋: '南通A楼', 整改措施: '本楼原整改', 汇总表: ['recRectificationOwner'] } }],
      ]),
      hasFailures: false,
    });
    const dashboard = await service.getCrossDashboard({ month: '10月' }, principal);
    expect(dashboard.canManageIssues).toBe(true);
    expect(dashboard.issues).toHaveLength(4);
    expect(dashboard.issues.find(issue => issue.id === 'recOwnDashboard')?.canEdit).toBe(true);
    expect(dashboard.issues.find(issue => issue.id === 'recMismatched')).toBeDefined();
    expect(dashboard.issues.find(issue => issue.id === 'recMismatched')?.canEdit).toBeFalsy();
    expect(dashboard.issues.find(issue => issue.id === 'recMismatched')?.canDraftRectification).toBeUndefined();
    expect(dashboard.issues.find(issue => issue.id === 'recMismatched')?.rectification).toBe('');
    expect(dashboard.issues.find(issue => issue.id === 'recUnavailableDetail')).toMatchObject({ canEdit: false, rectification: '' });
    expect(dashboard.issues.find(issue => issue.id === 'recRectificationOwner')).toMatchObject({ canEdit: true, canDraftRectification: true, rectification: '本楼原整改' });
    expect(JSON.stringify(dashboard)).not.toContain('B楼整改');
    const editor = await service.getCrossIssueEditor('drill', undefined, principal);
    expect(editor.values.building).toBe('南通A楼');
    expect(editor.fields.find(field => field.key === 'building')?.options?.map(option => option.value)).toEqual(['南通A楼']);
    const payload = { clientMutationId: MUTATION, values: { building: '南通A楼', month: '11月', description: '测试登记' } };
    await expect(service.saveCrossIssue('drill', undefined, { ...payload, values: { ...payload.values, building: '南通B楼' } }, principal))
      .rejects.toBeInstanceOf(ForbiddenException);

    const drill = CROSS_ISSUE_SOURCES.drill;
    seed(CROSS_ISSUE_SUMMARY_TABLE, 'recOtherBuilding', summary('drill', undefined, '南通B楼'));
    seed(CROSS_ISSUE_SUMMARY_TABLE, 'recMismatched', summary('drill', 'recBDetail'));
    seed(drill.tableId, 'recBDetail', { 飞检楼栋: '南通B楼' });
    const fixtureRevision = 'a'.repeat(32) + ':' + 'b'.repeat(32);
    await expect(service.saveCrossIssue('drill', 'recOtherBuilding', { ...payload, revision: fixtureRevision }, principal)).rejects.toBeInstanceOf(ForbiddenException);
    const restricted = await service.getCrossIssueEditor('drill', 'recMismatched', principal);
    expect(restricted.warning).toBeDefined();
    await expect(service.saveCrossIssue('drill', 'recMismatched', { ...payload, revision: restricted.revision, values: { rectification: '越权改写' } }, principal)).rejects.toBeInstanceOf(ConflictException);
    expect(post).not.toHaveBeenCalled();
    expect(put).not.toHaveBeenCalled();

    const { recordId } = await service.saveCrossIssue('drill', undefined, payload, principal);
    const saved = await service.getCrossIssueEditor('drill', recordId, principal);
    const rectification = { clientMutationId: MUTATION, revision: saved.revision, values: { rectification: '本楼整改完成', complete: true } };
    await expect(service.saveCrossIssue('drill', recordId, {
      ...rectification, values: { ...rectification.values, building: '南通B楼' },
    }, principal)).rejects.toBeInstanceOf(ForbiddenException);
    const completed = await service.saveCrossIssue('drill', recordId, rectification, principal);
    expect(completed.issue).toMatchObject({ status: 'closed', rectificationComplete: true });
    const [detailId] = read(CROSS_ISSUE_SUMMARY_TABLE, recordId)?.fields?.[drill.label] as string[];
    expect(read(drill.tableId, detailId)?.fields).toMatchObject({ 整改措施: '本楼整改完成', 整改完成: true, 飞检楼栋: '南通A楼' });

    snapshot.employmentState.entries[0].inactive = true;
    const writes = put.mock.calls.length;
    await expect(service.saveCrossIssue('drill', recordId, rectification, principal)).rejects.toBeInstanceOf(ForbiddenException);
    expect(put).toHaveBeenCalledTimes(writes);
  });

  it('shows edit for the member building only and preserves both administrator roles across buildings', async () => {
    const member = { ...MEMBER, purchaseBuilding: null, crossIssueMemberBuildings: ['A楼'] as const };
    expect(canEditCrossIssue(member, { fields: summary('drill') })).toBe(true);
    expect(canEditCrossIssue(member, { fields: summary('drill', undefined, '南通B楼') })).toBe(false);
    expect(canEditCrossIssue({ ...member, personalRules: [{
      id: 'risk-a-deny', effect: 'deny', module: 'risk', actions: ['update'], buildings: ['A楼'], specialties: ['电气'],
    }] }, { fields: summary('drill') })).toBe(false);
    const { writer, seed, read } = harness();
    seed(CROSS_ISSUE_SUMMARY_TABLE, 'recB', summary('drill', undefined, '南通B楼'));
    for (const role of ['admin', 'editor'] as const) {
      const principal = { role, purchaseBuilding: null };
      const editor = await writer.editor('drill', 'recB', principal);
      expect(editor.fields.find(field => field.key === 'building')).toBeUndefined();
      await writer.save('drill', 'recB', { clientMutationId: MUTATION, revision: editor.revision, values: { description: role } }, principal);
      expect(read(CROSS_ISSUE_SUMMARY_TABLE, 'recB')?.fields?.['问题']).toBe(role);
    }
  });

  it('lets signed-in custom roles register and edit within their grant but not as an anonymous guest', async () => {
    const { writer, seed, read, post, put } = harness();
    const anonymous = { role: 'guest', purchaseBuilding: null } as const;
    const actor: AccessPrincipal = {
      ...anonymous, accountId: 'local-custom-cross',
      effectiveAuthorization: {
        mode: 'independent',
        baseline: { nativeRole: null, pages: [], rules: [{
          id: 'risk-a', module: 'risk', effect: 'allow', actions: ['read', 'update'], buildings: ['A楼'], specialties: null,
        }] },
        overrides: { allowPages: [], denyPages: [], rules: [] },
      },
    };
    seed(CROSS_ISSUE_SUMMARY_TABLE, 'recOtherBuilding', summary('drill', undefined, '南通B楼'));
    await expect(writer.editor('drill', undefined, anonymous)).rejects.toBeInstanceOf(ForbiddenException);
    await expect(writer.editor('drill', undefined, { ...actor, accountId: undefined })).rejects.toBeInstanceOf(ForbiddenException);
    await expect(writer.editor('drill', undefined, { ...actor, requiresPasswordChange: true })).rejects.toBeInstanceOf(ForbiddenException);
    await expect(writer.editor('drill', 'recOtherBuilding', actor)).rejects.toBeInstanceOf(ForbiddenException);
    const form = await writer.editor('drill', undefined, actor);
    expect(form.fields.find(field => field.key === 'building')?.options?.map(option => option.value)).toEqual(['南通A楼']);

    const payload = { clientMutationId: MUTATION, values: { building: '南通A楼', month: '11月', description: '测试授权登记' } };
    await expect(writer.save('drill', undefined, { ...payload, values: { ...payload.values, building: '南通B楼' } }, actor))
      .rejects.toBeInstanceOf(BadRequestException);
    expect(post).not.toHaveBeenCalled();
    expect(put).not.toHaveBeenCalled();
    const saved = await writer.save('drill', undefined, payload, actor);
    const edit = await writer.editor('drill', saved.recordId, actor);
    await writer.save('drill', saved.recordId, { clientMutationId: MUTATION, revision: edit.revision, values: { description: '测试授权编辑' } }, actor);
    expect(read(CROSS_ISSUE_SUMMARY_TABLE, saved.recordId)?.fields).toMatchObject({ 楼栋: '南通A楼', 问题: '测试授权编辑' });

    actor.effectiveAuthorization!.baseline.rules[0].specialties = ['电气'];
    expect(canManageCrossIssues(actor)).toBe(false);
    await expect(writer.editor('drill', undefined, actor)).rejects.toBeInstanceOf(ForbiddenException);
    seed(CROSS_ISSUE_SUMMARY_TABLE, 'recElectrical', { ...summary('drill'), 专业: '电气' });
    await expect(writer.editor('drill', 'recElectrical', actor)).resolves.toMatchObject({ recordId: 'recElectrical' });
    expect(canEditCrossIssue(actor, { fields: { ...summary('drill'), 专业: '电气' } })).toBe(true);
    expect(canEditCrossIssue(actor, { fields: { ...summary('drill'), 专业: '暖通' } })).toBe(false);
    expect(canEditCrossIssue(actor, { fields: summary('drill') })).toBe(false);
  });

  it('checks a member’s actual issue specialty separately from the unclassified registration form', async () => {
    const { writer, seed, put, post } = harness();
    const member: CrossIssuePrincipal = { ...MEMBER, crossIssueMemberPage: true, crossIssueMemberBuildings: ['A楼'],
      personalRules: [{ id: 'no-power', module: 'risk', actions: ['update'], effect: 'deny', buildings: ['A楼'], specialties: ['电气'] }],
    };
    expect(canManageCrossIssues(member)).toBe(false);
    seed(CROSS_ISSUE_SUMMARY_TABLE, 'recCooling', { ...summary('other'), 专业: '暖通' });
    seed(CROSS_ISSUE_SUMMARY_TABLE, 'recPower', { ...summary('other'), 专业: '电气' });
    const editor = await writer.editor('other', 'recCooling', member);
    const input = { clientMutationId: MUTATION, values: { description: '修改本楼暖通问题' }, revision: editor.revision };
    await writer.save('other', 'recCooling', input, member);
    await expect(writer.editor('other', 'recPower', member)).rejects.toBeInstanceOf(ForbiddenException);
    await expect(writer.save('other', 'recPower', input, member)).rejects.toBeInstanceOf(ForbiddenException);
    expect(put).toHaveBeenCalledTimes(1);
    expect(post).not.toHaveBeenCalled();
  });

  it('does not load the people directory to clear the owner or register without one', async () => {
    const { http, seed, onChange, read, rows } = harness();
    const people = jest.fn(async () => { throw new Error('directory unavailable'); });
    const writer = new CrossIssueWriter(http, () => undefined, people, () => true, onChange);
    seed(CROSS_ISSUE_SUMMARY_TABLE, 'recOwner', { ...summary('other'), 问题提交人: [{ id: 'ou_previous', name: '原提出人' }] });
    const editor = await writer.editor('other', 'recOwner', ADMIN, undefined, false);
    await writer.save('other', 'recOwner', {
      clientMutationId: MUTATION, revision: editor.revision, values: { owner: [] },
    }, ADMIN);
    expect(read(CROSS_ISSUE_SUMMARY_TABLE, 'recOwner')?.fields?.['问题提交人']).toEqual([]);
    await writer.save('other', undefined, { clientMutationId: MUTATION,
      values: { building: '南通A楼', month: '11月', description: '登记', owner: [] } }, ADMIN);
    expect(people).not.toHaveBeenCalled();
    expect(rows.size).toBe(3);
  });

  it('only patches independent summary fields of a shared detail, without creating or relinking anything', async () => {
    const { writer, seed, read, post, put } = harness();
    const { tableId, label } = CROSS_ISSUE_SOURCES.drill;
    const original = {
      汇总表: [{ record_ids: ['recFirst', 'recSecond'] }], 飞检楼栋: '南通A楼', 月份: '10月',
      问题和意见: '测试原问题', 整改措施: '共用原措施', 检查项: '记录检查', 整改完成: true,
    };
    seed(tableId, 'recShared', original);
    seed(CROSS_ISSUE_SUMMARY_TABLE, 'recFirst', summary('drill', 'recShared'));
    seed(CROSS_ISSUE_SUMMARY_TABLE, 'recSecond', summary('drill', 'recShared'));

    let editor = await writer.editor('drill', 'recFirst', ADMIN);
    expect(editor.warning).toMatch(/共用/);
    expect(editor.fields.some(field => field.key === 'rectification')).toBe(false);
    const saved = await writer.save('drill', 'recFirst', {
      values: { tag: '仅修改汇总标签' }, revision: editor.revision, clientMutationId: MUTATION,
    }, ADMIN);
    expect(saved.issue?.rectification).toBe('');
    expect(post).not.toHaveBeenCalled();
    expect(put).toHaveBeenCalledTimes(1);

    editor = await writer.editor('drill', 'recFirst', ADMIN);
    await expect(writer.save('drill', 'recFirst', {
      values: { rectification: '第一条独立措施' }, revision: editor.revision, clientMutationId: MUTATION,
    }, ADMIN)).rejects.toBeInstanceOf(ConflictException);
    expect(post).not.toHaveBeenCalled();
    expect(put).toHaveBeenCalledTimes(1);
    expect(crossIssueLinks(read(CROSS_ISSUE_SUMMARY_TABLE, 'recFirst')?.fields?.[label])).toEqual(['recShared']);
    expect(read(tableId, 'recShared')?.fields).toEqual(original);
    expect(read(CROSS_ISSUE_SUMMARY_TABLE, 'recSecond')?.fields).toEqual(summary('drill', 'recShared'));
  });

  it('confirms a blank field returned by an incomplete save receipt against the actual record', async () => {
    const { writer, seed, seedDetail, post, put, get } = harness();
    const table = CROSS_ISSUE_SOURCES.other.tableId;
    seed(CROSS_ISSUE_SUMMARY_TABLE, 'recClear', summary('other', 'recClearDetail'));
    seedDetail(table, 'recClearDetail', 'recClear', { 飞检楼栋: '南通A楼', 问题等级: '一般' });
    const { revision } = await writer.editor('other', 'recClear', ADMIN);
    put.mockResolvedValueOnce({ data: { code: 0, data: { record: { record_id: 'recClearDetail', fields: {} } } } });
    const input = { revision, clientMutationId: MUTATION, values: { issueLevel: null } };
    await expect(writer.save('other', 'recClear', input, ADMIN)).rejects.toBeInstanceOf(ServiceUnavailableException);
    expect(get.mock.calls.at(-1)?.[0]).toBe(`${API}/${table}/records/recClearDetail`);
    await writer.save('other', 'recClear', input, ADMIN);
    expect(post).not.toHaveBeenCalled();
    expect(put).toHaveBeenCalledTimes(2);
  });

  it('rejects a changed type before any request and never creates a new issue on a stale editor payload', async () => {
    const { writer, seed, read, get, post, put } = harness();
    const old = CROSS_ISSUE_SOURCES.drill;
    const original = {
      汇总表: [{ record_ids: ['recMove', 'recStay'] }], 飞检楼栋: '南通A楼', 月份: '10月',
      问题和意见: '测试原问题', 整改措施: '原整改措施', 整改完成: true,
    };
    seed(old.tableId, 'recOldDetail', original);
    seed(CROSS_ISSUE_SUMMARY_TABLE, 'recMove', summary('drill', 'recOldDetail'));
    seed(CROSS_ISSUE_SUMMARY_TABLE, 'recStay', summary('drill', 'recOldDetail'));
    await expect(writer.editor('drill', 'recMove', ADMIN, 'other')).rejects.toBeInstanceOf(ConflictException);
    const payload = {
      targetKind: 'other', values: { inspectionItem: '记录检查', rectification: '重新分类后更新整改' },
      revision: 'a'.repeat(32) + ':' + 'b'.repeat(32), clientMutationId: MUTATION,
    };

    await expect(writer.save('drill', 'recMove', payload, ADMIN)).rejects.toBeInstanceOf(ConflictException);
    await expect(writer.save('drill', undefined, { ...payload, targetKind: undefined }, ADMIN)).rejects.toBeInstanceOf(BadRequestException);
    expect(get).not.toHaveBeenCalled();
    expect(post).not.toHaveBeenCalled();
    expect(put).not.toHaveBeenCalled();
    expect(read(old.tableId, 'recOldDetail')?.fields).toEqual(original);
    expect(read(CROSS_ISSUE_SUMMARY_TABLE, 'recMove')?.fields).toEqual(summary('drill', 'recOldDetail'));
    expect(read(CROSS_ISSUE_SUMMARY_TABLE, 'recStay')?.fields).toEqual(summary('drill', 'recOldDetail'));
  });

  it.each(['drill', 'other', 'change'] as const)('rejects rectification on an existing unlinked %s row without creating a replacement', async (kind) => {
    const { writer, seed, read, post, put } = harness();
    const id = 'recUnlinked';
    seed(CROSS_ISSUE_SUMMARY_TABLE, id, summary(kind));
    const editor = await writer.editor(kind, id, ADMIN);
    expect(editor.values.rectification).toBeUndefined();
    expect(editor.warning).toMatch(/关联整改明细缺失/);
    await expect(writer.save(kind, id, {
      values: { rectification: '补登整改', complete: true }, revision: editor.revision, clientMutationId: MUTATION,
    }, ADMIN)).rejects.toBeInstanceOf(ConflictException);
    expect(post).not.toHaveBeenCalled();
    expect(put).not.toHaveBeenCalled();
    expect(read(CROSS_ISSUE_SUMMARY_TABLE, id)?.fields).toEqual(summary(kind));
  });

  it('rejects a stale edit when another writer has changed the detail', async () => {
    const { writer, seed, seedDetail, read, post, put } = harness();
    const { tableId } = CROSS_ISSUE_SOURCES.change;
    seed(CROSS_ISSUE_SUMMARY_TABLE, 'recStale', summary('change', 'recDetail'));
    seedDetail(tableId, 'recDetail', 'recStale', { 飞检楼栋: '南通A楼', 整改措施: '原措施' });
    const editor = await writer.editor('change', 'recStale', ADMIN);
    seedDetail(tableId, 'recDetail', 'recStale', { 飞检楼栋: '南通A楼', 整改措施: '他人新措施' });

    await expect(writer.save('change', 'recStale', {
      values: { rectification: '旧页面覆盖' }, revision: editor.revision, clientMutationId: MUTATION,
    }, ADMIN)).rejects.toBeInstanceOf(ConflictException);
    expect(read(tableId, 'recDetail')?.fields?.['整改措施']).toBe('他人新措施');
    expect(post).not.toHaveBeenCalled();
    expect(put).not.toHaveBeenCalled();
  });

  it('preserves raw rich text and recognizes punctuation-only changes and concurrent edits', async () => {
    const { writer, seed, seedDetail, read, put } = harness();
    const source = CROSS_ISSUE_SOURCES.change;
    const rich = [{ text: '检查，确认；' }, { text: '\n检查，确认；' }, { text: '已完成' }];
    seed(CROSS_ISSUE_SUMMARY_TABLE, 'recText', { ...summary('change', 'recTextDetail'), 问题: rich });
    seedDetail(source.tableId, 'recTextDetail', 'recText', { 飞检楼栋: '南通A楼', [source.description]: rich, 整改措施: rich });
    const editor = await writer.editor('change', 'recText', ADMIN);
    expect(editor.values).toMatchObject({ description: '检查，确认；\n检查，确认；已完成', rectification: '检查，确认；\n检查，确认；已完成' });
    const modified = '检查，确认；\n检查，确认，已完成';
    const request = { revision: editor.revision, clientMutationId: MUTATION, values: { rectification: modified } };
    await writer.save('change', 'recText', request, ADMIN);
    expect(put).toHaveBeenCalledTimes(1);
    expect(read(source.tableId, 'recTextDetail')?.fields?.['整改措施']).toBe(modified);
    await expect(writer.save('change', 'recText', { ...request, values: { rectification: '冲突修改' } }, ADMIN))
      .rejects.toBeInstanceOf(ConflictException);
    expect(put).toHaveBeenCalledTimes(1);
  });

  it('does not write the summary after the detail response has switched buildings', async () => {
    const { writer, seed, seedDetail, put, read, onChange } = harness();
    seed(CROSS_ISSUE_SUMMARY_TABLE, 'recMoved', summary('drill', 'recMovedDetail'));
    seedDetail(CROSS_ISSUE_SOURCES.drill.tableId, 'recMovedDetail', 'recMoved', { 飞检楼栋: '南通A楼' });
    const editor = await writer.editor('drill', 'recMoved', BUILDING_ADMIN);
    put.mockResolvedValueOnce({ data: { code: 0, data: { record: { record_id: 'recMovedDetail',
      fields: { 飞检楼栋: '南通B楼', 问题和意见: '修改后', 整改措施: '异楼内容' } } } } });
    await expect(writer.save('drill', 'recMoved', { revision: editor.revision, clientMutationId: MUTATION,
      values: { description: '修改后' } }, BUILDING_ADMIN)).rejects.toBeInstanceOf(ConflictException);
    expect(put).toHaveBeenCalledTimes(1);
    expect(read(CROSS_ISSUE_SUMMARY_TABLE, 'recMoved')?.fields?.['问题']).toBe('测试原问题');
    expect(onChange).not.toHaveBeenCalled();
  });

  it('returns the original edited row and uses only two exact reads and one confirmed PUT for a rectification edit', async () => {
    const { writer, seed, seedDetail, get, post, put, rows } = harness();
    const source = CROSS_ISSUE_SOURCES.drill;
    seed(CROSS_ISSUE_SUMMARY_TABLE, 'recExact', { ...summary('drill'), 演练: { link_record_ids: ['recSingle'] } });
    seedDetail(source.tableId, 'recSingle', 'recExact', { 飞检楼栋: '南通A楼', 整改措施: '原整改' });
    const [editor, second] = await Promise.all([writer.editor('drill', 'recExact', ADMIN), writer.editor('drill', 'recExact', ADMIN)]);
    expect(editor.recordId).toBe('recExact');
    expect(editor.values.building).toBe('南通A楼');
    expect(editor.fields.some(field => field.key === 'building')).toBe(false);
    expect(second.revision).toBe(editor.revision);
    expect(get.mock.calls.filter(call => call[0].endsWith('/fields'))).toHaveLength(2);
    get.mockClear();
    const result = await writer.save('drill', 'recExact', { values: { rectification: '编辑后整改' }, revision: editor.revision, clientMutationId: MUTATION }, ADMIN);
    expect(result).toMatchObject({ recordId: 'recExact', issue: { id: 'recExact', rectification: '编辑后整改' } });
    expect(get.mock.calls.map(call => call[0])).toEqual([
      `${API}/${CROSS_ISSUE_SUMMARY_TABLE}/records/recExact`, `${API}/${source.tableId}/records/recSingle`,
    ]);
    expect(put.mock.calls).toEqual([[ `${API}/${source.tableId}/records/recSingle`, { fields: { 整改措施: '编辑后整改' } }, expect.any(Object) ]]);
    expect(post).not.toHaveBeenCalled();
    expect(rows.size).toBe(2);
  });
  it('never re-registers a syntactically valid existing record ID that Feishu no longer knows', async () => {
    const { writer, post, put } = harness();
    const input = { values: { description: '不应登记' }, clientMutationId: MUTATION, revision: 'a'.repeat(32) + ':' + 'b'.repeat(32) };
    await expect(writer.save('drill', 'recMissing', input, ADMIN)).rejects.toBeInstanceOf(NotFoundException);
    expect(post).not.toHaveBeenCalled();
    expect(put).not.toHaveBeenCalled();
  });

  it.each([false, true])('reconciles both original records after a lost second write response (summary committed=%s)', async committed => {
    const { writer, seed, seedDetail, read, post, put, onChange } = harness();
    const source = CROSS_ISSUE_SOURCES.drill;
    seed(CROSS_ISSUE_SUMMARY_TABLE, 'recBoth', summary('drill', 'recDetail'));
    seedDetail(source.tableId, 'recDetail', 'recBoth', { 飞检楼栋: '南通A楼', [source.description]: '测试原问题' });
    const { revision } = await writer.editor('drill', 'recBoth', ADMIN);
    const send = put.getMockImplementation()!;
    put.mockImplementationOnce(send).mockImplementationOnce(async (...args) => {
      if (committed) await send(...args);
      throw new Error('synthetic lost response');
    });
    const input = { values: { description: '双表更新' }, clientMutationId: MUTATION, revision };
    await expect(writer.save('drill','recBoth',input,ADMIN)).rejects.toBeInstanceOf(ServiceUnavailableException);
    const saved = await writer.save('drill','recBoth',input,ADMIN);
    expect(saved).toMatchObject({ recordId: 'recBoth', issue: { id: 'recBoth', description: '双表更新' } });
    expect(read(source.tableId, 'recDetail')?.fields?.[source.description]).toBe('双表更新');
    expect(read(CROSS_ISSUE_SUMMARY_TABLE, 'recBoth')?.fields?.['问题']).toBe('双表更新');
    expect(crossIssueLinks(read(CROSS_ISSUE_SUMMARY_TABLE, 'recBoth')?.fields?.['演练'])).toEqual(['recDetail']);
    expect(post).not.toHaveBeenCalled();
    expect(put).toHaveBeenCalledTimes(committed ? 2 : 3);
    expect(onChange).toHaveBeenCalledTimes(1);
  });
});
