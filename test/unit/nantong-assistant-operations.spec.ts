import { BadRequestException, ConflictException, ForbiddenException } from '@nestjs/common';
import type { AccessPrincipal } from '../../shared/access-control.interface';
import { projectAssistantOperations } from '../../server/modules/bitable-sync/nantong-assistant-operations';
import { FilePublicationRecordsController } from '../../server/modules/file-publication/file-publication-records.controller';
import { FilePublicationRecordsService } from '../../server/modules/file-publication/file-publication-records.service';
import type { FilePublicationGateway, FilePublicationRecordSchema } from '../../server/modules/file-publication/file-publication.gateway';
import type { FilePublicationStore } from '../../server/modules/file-publication/file-publication.store';

const query = { question: '隔离测试' };
const reader: AccessPrincipal = { role: 'editor', accountId: 'fixture-reader', purchaseBuilding: null,
  personalRules: [{ id: 'fixture-table-read', module: 'file_publication_table', effect: 'allow',
    actions: ['read'], buildings: null, specialties: null }] };
const link = 'https://example.feishu.cn/base/fixture?table=tblFixture';
const name = '巡检文件台账';

function publication() {
  const schema: FilePublicationRecordSchema = {
    tableName: name, sourceUrl: link, appToken: 'fixture', tableId: 'tblFixture',
    fields: [
      { key: 'fldTitle', name: '资料名称', type: 1 }, { key: 'fldCode', name: '文件编号', type: 1 },
      { key: 'fldPhone', name: '手机', type: 13 }, { key: 'fldFile', name: '附件', type: 17 },
      { key: 'fldNote', name: '资料名称（备注）', type: 1 }, { key: 'fldActor', name: '发布人', type: 11 },
    ],
  };
  const recordSources = jest.fn(() => [{ label: name, url: link }]);
  const getRecordSchema = jest.fn(async () => schema);
  const listTableRecords = jest.fn(async () => ({
    records: [
      { id: 'recSample1', fields: { 资料名称: [{ type: 'text', text: '日常' }, { text: '巡检' }], 文件编号: 'NT-0123',
        手机: '13800000000', 附件: [{ url: link }], '资料名称（备注）': '内部备注', 发布人: [{ name: '测试员工' }] } },
      { id: 'recSample2', fields: { 资料名称: [{ type: 'mention', text: '员工', id: 'ou_fixture' }], 文件编号: 'NT-0124' } },
      { id: 'recSample3', fields: { 资料名称: [{ type: 'text', text: '外链', link }], 文件编号: '13800000000' } },
      { id: 'recSample4', fields: { 资料名称: link, 文件编号: 'recFixture' } },
    ], pageToken: 'private-cursor',
  }));
  const gateway = { recordSources, getRecordSchema, listTableRecords };
  const service = new FilePublicationRecordsService(gateway as unknown as FilePublicationGateway, {} as FilePublicationStore);
  return { ...gateway, service, schema, controller: new FilePublicationRecordsController(service) };
}

describe('小助手运维只读业务字段', () => {
  it('limits storage locations to an explicit matching building and discloses the source cap', () => {
    const storage = (data: unknown, building?: string) =>
      projectAssistantOperations('inventory-storage-locations', data, { ...query, building });
    const row = { recordId: 'recFixture', name: 'A-2F-1', category: '库内', company: '内部单位', building: 'A楼' };
    expect(storage([row], 'A楼')).toEqual({ assistantOperations: [{ building: 'A楼', category: '库内', location: 'A-2F-1' }], hasMore: false });
    expect(storage(Array.from({ length: 100 }, (_, i) => ({ ...row, name: '库位' + i })), 'A楼')).toMatchObject({ hasMore: true });
    expect(() => storage([row])).toThrow();
    expect(() => storage([row], 'B楼')).toThrow();
    expect(() => storage([row], '全部楼栋')).toThrow();
  });
  it('projects only the allowed repair columns with original pagination', () => {
    const data = { page: 2, total: 21, totalPages: 2, items: [{ id: 'recFixture', repairNumber: '20261101-1', deviceName: '水泵',
      deviceCode: 'A-02', status: '维修中', needsClosure: true, building: 'A楼', faultAt: '2026-11-01T04:00:00.000Z', fault: '内部描述' }] };
    expect(projectAssistantOperations('equipment-unbound-repairs', data, query)).toEqual({
      page: 2, total: 21, totalPages: 2, pageSize: 20, assistantOperations: [{ repairNumber: '20261101-1', deviceName: '水泵',
        deviceCode: 'A-02', status: '维修中', needsClosure: '是', building: 'A楼', faultAt: '2026-11-01T04:00:00.000Z' }] });
    expect(() => projectAssistantOperations('equipment-unbound-repairs', { ...data, page: 3 }, query)).toThrow();
    expect(projectAssistantOperations('other-source', data, query)).toBe(data);
  });
  it('does not present report settings or delivery details as generated reports', () => {
    const config = { defaultMonth: 11, defaultYear: 2026, reportTypes: [{ name: '月度告警分析', key: 'alarm_analysis', description: link }],
      defaultEmailRecipient: 'private@example.invalid', defaultFeishuChatId: 'oc_fixture', outputDir: 'private', missingConfigKeys: ['private'] };
    expect(projectAssistantOperations('ali-report', config, query)).toEqual({ assistantOperations: [
      { name: '月度告警分析', category: '报告类型', summaryText: '默认统计期 2026年11月，非生成记录' },
    ] });
  });
  it('separates manually preset publication targets from the authorized record directory', () => {
    const options = { groups: [{ id: 'private' }], sources: [{ label: '共享台账', url: link }], recordSources: [{ label: name, url: link }] };
    expect(projectAssistantOperations('publication-presets', { ...options, canPublish: true }, query))
      .toEqual({ assistantOperations: [{ name: '共享台账', category: '预存台账' }] });
    const hidden = [link, '公司.例子 / https：//example.invalid', '巡检 １３８００００００００', '内部 ou_fixture', 'test@example.invalid'];
    expect(projectAssistantOperations('publication-presets', { canManagePresets: true, sources: hidden.map(label => ({ label })) }, query))
      .toEqual({ assistantOperations: [], partial: true });
    expect(() => projectAssistantOperations('publication-presets', { ...options, canManageRecords: true }, query)).toThrow();
  });
});

describe('文件发布台账助手只读接口', () => {
  it('requires table read even if a user may publish, before accessing any configured table', async () => {
    const { service, recordSources } = publication();
    const publisher: AccessPrincipal = { ...reader, personalRules: [{ id: 'publish-only', module: 'file_publication',
      effect: 'allow', actions: ['read', 'create'], buildings: null, specialties: null }] };
    for (const actor of [undefined, publisher, { ...reader, personalRules: [] }, { ...reader, requiresPasswordChange: true }]) {
      await expect(service.assistant(actor, {})).rejects.toBeInstanceOf(ForbiddenException);
    }
    expect(recordSources).not.toHaveBeenCalled();
  });
  it('returns a directory even for a single table and never accepts arbitrary targets', async () => {
    const { controller, getRecordSchema, recordSources } = publication();
    const req = { accessPrincipal: reader } as Parameters<typeof controller.assistant>[0];
    await expect(controller.assistant(req, {})).resolves.toEqual({ items: [{ category: '可查询台账', name }], hasMore: false });
    for (const input of [{ table: link }, { link }, { table: '共享台账' }, { table: name, pageToken: 'token' },
      { table: name, fieldKey: 'fldTitle' }, { table: [name] }, { table: '' }]) {
      await expect(controller.assistant(req, input)).rejects.toBeInstanceOf(BadRequestException);
    }
    recordSources.mockReturnValue([{ label: name, url: link }, { label: name, url: link + 'duplicate' }]);
    await expect(controller.assistant(req, { table: name })).rejects.toBeInstanceOf(BadRequestException);
    expect(getRecordSchema).not.toHaveBeenCalled();
  });
  it('projects text title and business number, not id, token, URL, attachment, protected column or person data', async () => {
    const { service, getRecordSchema, listTableRecords, schema } = publication();
    await expect(service.assistant(reader, { table: name })).resolves.toEqual({
      items: [{ title: '日常巡检', code: 'NT-0123' }, { code: 'NT-0124' }], hasMore: true, partial: true,
    });
    expect(getRecordSchema).toHaveBeenCalledWith(link);
    expect(listTableRecords).toHaveBeenCalledWith(link, undefined, schema);
    expect(listTableRecords).toHaveBeenCalledTimes(1);
  });
  it('rejects a switched target or a changed schema before reading rows', async () => {
    const { service, schema, listTableRecords } = publication();
    schema.sourceUrl += 'changed';
    await expect(service.assistant(reader, { table: name })).rejects.toBeInstanceOf(ConflictException);
    schema.sourceUrl = link;
    schema.fields.forEach(column => { column.type = 17; });
    await expect(service.assistant(reader, { table: name })).rejects.toBeInstanceOf(BadRequestException);
    expect(listTableRecords).not.toHaveBeenCalled();
  });
});

it('only projects published calendar entries, never unverified dates or maintenance metadata', () => {
  const data = {snapshot:{years:[{year:2026,holidays:{'2026-01-01':'元旦'},adjustedWorkdays:['2026-01-04']}]},status:{lastError:'私密错误'}};
  expect(projectAssistantOperations('work-calendar',data,{...query,year:2026})).toEqual({
    assistantOperations:[{date:'2026-01-01',name:'元旦',category:'节假日'},{date:'2026-01-04',category:'调休上班'}],partial:false,
  });
  expect(projectAssistantOperations('work-calendar',data,{...query,year:2027})).toMatchObject({partial:true});
});

it('returns weather fields without raw diagnostics and treats empty warnings as unverified', () => {
  const now = {temp:'12',text:'晴',obsTime:'2026-12-01T10:00:00+08:00',windDir:'北风',url:'https://example.invalid'};
  for (const source of ['weather-now','weather-hourly']) {
    const result = projectAssistantOperations(source,{now,hourly:[now]},query);
    expect(JSON.stringify(result)).toContain('12℃');
    expect(JSON.stringify(result)).not.toContain('example.invalid');
  }
  expect(() => projectAssistantOperations('weather-warning',{warning:[]},query)).toThrow();
  expect(() => projectAssistantOperations('weather-now',{now:{temp:'--'}},query)).toThrow();
});
