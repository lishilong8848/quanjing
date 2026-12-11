import type { HttpService } from '@nestjs/axios';
import { BadRequestException, ConflictException, ForbiddenException, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import type { AccessPrincipal } from '../../../shared/access-control.interface';
import type { BitableRecordItem } from '../../common/feishu/bitable-direct-read';
import { invalidateBitableRecordCache } from '../../common/feishu/bitable-direct-read';
import { AliRiskIssueWriter, canEditAliRiskIssue } from './ali-risk-issue-writer';

jest.mock('../../common/feishu/bitable-direct-read', () => ({
  ...jest.requireActual('../../common/feishu/bitable-direct-read'),
  invalidateBitableRecordCache: jest.fn(),
}));

const admin: AccessPrincipal = { role: 'admin', purchaseBuilding: null };
const buildingAdmin: AccessPrincipal = { role: 'building_admin', purchaseBuilding: 'A楼' };
const engineer: AccessPrincipal = { role: 'professional_engineer', purchaseBuilding: 'A楼', buildings: ['A楼'], specialties: ['电气'] };
const base = 'https://open.feishu.cn/open-apis/bitable/v1/apps/syntheticBase/tables/tblFixture';
const mutation = '00000000-0000-4000-8000-000000000001';
const entry = (field_name: string, type: number, options?: string[]) =>
  ({ field_name, type, ...(options && { property: { options: options.map(name => ({ name })) } }) });
const record = (record_id: string, building = '南通A楼', specialty = '电气专业'): BitableRecordItem => ({ record_id,
  fields: { 楼栋: building, 专业: specialty, '风险&问题内容描述': '原问题', 风险状态: '整改中', 备注: '原备注', '是否完成（现场填写）': false },
});
const ok = (data: object) => ({ data: { code: 0, data } });
function harness() {
  const items = [record('recOriginal'), record('recOtherBuilding', '南通B楼'), record('recOtherSpecialty', '南通A楼', '暖通专业')];
  const rows = new Map(items.map(item => [item.record_id!, item]));
  const changed = jest.fn();
  const schema = [entry('风险&问题内容描述', 1), entry('风险状态', 3, ['整改中','已完成']), entry('风险等级', 20),
    entry('当前状态', 1), entry('备注', 1), entry('截止日期', 5), entry('实际关闭日期', 5),
    entry('完成情况', 3, ['未整改','已整改']), entry('是否完成（现场填写）', 7), entry('楼栋',3,['南通A楼','南通B楼'])];
  const get = jest.fn(async (url: string) => url === base + '/fields' ? ok({ items: schema, has_more: false }) :
    url.startsWith(base + '/records/') && rows.has(url.split('/').at(-1)!) ? ok({ record: structuredClone(rows.get(url.split('/').at(-1)!)) }) :
      { data: { code: 1254043 } });
  const put = jest.fn(async (url: string, body: { fields: Record<string, unknown> }) => {
    const id = url.split('/').at(-1)!, previous = rows.get(id);
    if (!previous) throw new Error('Attempted to update a fake nonexisting record');
    const result = { ...previous, fields: { ...previous.fields, ...body.fields } };
    rows.set(id, result);
    return ok({ record: { record_id: id, fields: body.fields } });
  });
  const post = jest.fn(() => { throw new Error('Ali existing record edits must never use POST'); });
  const http = { axiosRef: { get, put, post } } as unknown as HttpService;
  const source = jest.fn(async () => ({ appToken: 'syntheticBase', tableId: 'tblFixture', tenant: 'synthetic' }));
  return { writer: new AliRiskIssueWriter(http, source, changed), rows, changed, get, put, post, source };
}

describe('Ali risk edits preserve the original target and its authority', () => {
  it('reads one record and caches metadata, then validates and patches only allowed changed values in that original record', async () => {
    const { writer, rows, changed, get, put, post } = harness();
    const [editor, again] = await Promise.all([writer.editor('recOriginal', buildingAdmin), writer.editor('recOriginal', buildingAdmin)]);
    expect(again).toEqual(editor);
    expect(editor.fields.map(field => field.key)).toEqual(['description','status','currentStatus','completionState','completed','dueAt','closedAt','notes']);
    expect(editor).toMatchObject({ recordId: 'recOriginal', values: { description: '原问题', status: '整改中', completed: false } });
    expect(get.mock.calls.filter(call => call[0].endsWith('/fields'))).toHaveLength(1);
    get.mockClear();
    const input = { revision: editor.revision, clientMutationId: mutation, values: { description: '更新问题', status: '已完成',
      notes: '已复查', completed: true, completionState: '已整改', closedAt: '2026-12-10' } };
    const saved = await writer.save('recOriginal', input, buildingAdmin);
    expect(saved).toMatchObject({ recordId: 'recOriginal', issue: { id: 'recOriginal', description: '更新问题', status: 'completed', closedAt: '2026-12-10' } });
    expect(get.mock.calls.map(call => call[0])).toEqual([base + '/records/recOriginal']);
    expect(put).toHaveBeenCalledWith(base + '/records/recOriginal', { fields: { '风险&问题内容描述': '更新问题', 风险状态: '已完成',
      备注: '已复查', '是否完成（现场填写）': true, 完成情况: '已整改', 实际关闭日期: Date.parse('2026-12-10T00:00:00+08:00') } }, expect.any(Object));
    await expect(writer.save('recOriginal', input, buildingAdmin)).resolves.toEqual(saved);
    expect(put).toHaveBeenCalledTimes(1);
    expect(post).not.toHaveBeenCalled();
    expect(rows.size).toBe(3);
    expect(rows.get('recOtherBuilding')).toEqual(record('recOtherBuilding', '南通B楼'));
    expect(changed).toHaveBeenCalledWith(expect.objectContaining({ record_id: 'recOriginal' }));
    expect(invalidateBitableRecordCache).toHaveBeenCalledWith({ appToken: 'syntheticBase', tableId: 'tblFixture', deletePersisted: true });
  });

  it('blocks unknown records, stale editors, out-of-scope rows and unknown or read-only fields before writing', async () => {
    const { writer, rows, put, post, source } = harness();
    await expect(writer.editor('recOriginal', { role: 'guest', purchaseBuilding: null })).rejects.toBeInstanceOf(ForbiddenException);
    expect(source).not.toHaveBeenCalled();
    await expect(writer.editor('recOtherBuilding', buildingAdmin)).rejects.toBeInstanceOf(ForbiddenException);
    await expect(writer.editor('recOtherSpecialty', engineer)).rejects.toBeInstanceOf(ForbiddenException);
    expect(canEditAliRiskIssue(engineer, rows.get('recOriginal')!)).toBe(true);
    const editor = await writer.editor('recOriginal', admin);
    const input = { clientMutationId: mutation, revision: editor.revision, values: { notes: '不应保存' } };
    await expect(writer.save('recMissing', input, admin)).rejects.toBeInstanceOf(NotFoundException);
    for (const values of [{ building: '南通B楼' }, { level: '高风险' }, { closedAt: '2026-02-30' }, { status: '其它状态' }]) {
      await expect(writer.save('recOriginal', { ...input, values }, admin)).rejects.toBeInstanceOf(BadRequestException);
    }
    rows.get('recOriginal')!.fields!['备注'] = '另一位已更新';
    await expect(writer.save('recOriginal', input, admin)).rejects.toBeInstanceOf(ConflictException);
    expect(put).not.toHaveBeenCalled();
    expect(post).not.toHaveBeenCalled();
  });
  it('rechecks the original row and refreshes the listing cache when Feishu wrote but did not acknowledge', async () => {
    const { writer, changed, put, post } = harness();
    const send = put.getMockImplementation()!;
    put.mockImplementationOnce(async (...args) => { await send(...args); throw new Error('synthetic lost reply'); });
    const editor = await writer.editor('recOriginal', admin);
    const input = { clientMutationId: mutation, revision: editor.revision, values: { description:'已改' } };
    await expect(writer.save('recOriginal', input, admin)).rejects.toBeInstanceOf(ServiceUnavailableException);
    await expect(writer.save('recOriginal', input, admin)).resolves.toMatchObject({ recordId:'recOriginal',issue:{ description:'已改' } });
    expect(put).toHaveBeenCalledTimes(1);
    expect(post).not.toHaveBeenCalled();
    expect(changed).toHaveBeenCalledTimes(1);
  });
});
