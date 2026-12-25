import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { read } from 'xlsx';
import { strFromU8, unzipSync } from 'fflate';
import type { AccessPrincipal } from '../../../shared/access-control.interface';
import { backupFirst, beijingDirectoryMonth, contactCategory, directoryGroups, dutyContactMatrix, externalContactCategory, type ContactValues, type EmergencyDutyAssignment } from '../../../shared/emergency-contacts';
import type { BitableRecordItem } from '../../common/feishu/bitable-direct-read';
import * as directRead from '../../common/feishu/bitable-direct-read';
import { contactBitableFields, EmergencyContactsGateway, mapDutyRoster, type DirectoryField } from './emergency-contacts.gateway';
import { EmergencyContactsService } from './emergency-contacts.service';

const admin: AccessPrincipal = { role: 'admin', purchaseBuilding: null };
const editor: AccessPrincipal = { role: 'editor', purchaseBuilding: null };
const guest: AccessPrincipal = { role: 'guest', purchaseBuilding: null };
const groupField: DirectoryField = {
  field_id: 'fldH8jwILd', field_name: '组别', type: 3, ui_type: 'SingleSelect',
  property: { options: [{ id: 'optCommand', name: '应急指挥组', color: 1 }, { id: 'optSite', name: '现场保障组', color: 2 }] },
};
const roleField: DirectoryField = {
  field_id: 'fldcnzPxFi', field_name: '角色', type: 3,
  property: { options: [{ id: 'optLeader', name: '组长' }, { id: 'optMember', name: '成员' }] },
};
const fields = [groupField, roleField, ...[
  ['fld6eK3xnL', '岗位'], ['fld2TWSp6G', '联系人'], ['fld3rPbvQ2', '电话'],
  ['fld62Oth2P', '第二联系人（B角）'], ['fldwdqBRDG', '电话 (1)'],
].map(([field_id, field_name]) => ({ field_id, field_name, type: 1 }))];
const values: ContactValues = { group: '现场保障组', role: '成员', position: 'A楼电气工程师', name: '示例人员', phone: '00101234567', backupName: '示例B角', backupPhone: '010-12345678' };
const row = (id: string, override: Partial<ContactValues> = {}): BitableRecordItem => ({ record_id: id, fields: contactBitableFields({ ...values, ...override }) });

function fixtureGateway() {
  const schema = structuredClone({ groupField, roleField });
  let rows = [row('recA'), row('recB', { name: '示例乙' }), row('recC', { group: '应急指挥组', role: '组长', position: '设施经理', name: '=1+1' })];
  const tokens = new Map<string, string>();
  const gateway = {
    read: jest.fn(async () => structuredClone({ schema, records: rows })),
    readDutyRoster: jest.fn(async () => new Map<string, EmergencyDutyAssignment>()),
    create: jest.fn(async (input: ContactValues, requestId: string) => {
      if (tokens.has(requestId)) return tokens.get(requestId)!;
      const id = `recNew${tokens.size}`;
      tokens.set(requestId, id);
      rows.push({ record_id: id, fields: contactBitableFields(input) });
      return id;
    }),
    update: jest.fn(async (id: string, changes: Partial<ContactValues>) => {
      Object.assign(rows.find(record => record.record_id === id)!.fields!, contactBitableFields(changes));
    }),
    deleteRecord: jest.fn(async (id: string) => { rows = rows.filter(record => record.record_id !== id); }),
    renameGroup: jest.fn(async (_field: DirectoryField, id: string, name: string) => {
      const option = schema.groupField.property!.options!.find(item => item.id === id)!;
      for (const record of rows) if (record.fields?.组别 === option.name) record.fields.组别 = name;
      option.name = name;
    }),
    renamePositions: jest.fn(async (ids: string[], name: string) => {
      for (const record of rows) if (ids.includes(record.record_id!)) record.fields!.岗位 = name;
    }),
  };
  return {
    service: new EmergencyContactsService(gateway as unknown as EmergencyContactsGateway), gateway,
    addExternal: (record: BitableRecordItem) => rows.push(record),
    changeExternal: (id: string, changes: Partial<ContactValues>) => Object.assign(rows.find(record => record.record_id === id)!.fields!, contactBitableFields(changes)),
  };
}

describe('emergency directory Base synchronization and Excel', () => {
  let directory: string;
  let previousPath: string | undefined;
  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'emergency-directory-'));
    previousPath = process.env.EMERGENCY_CONTACTS_UPDATER_FILE;
    process.env.EMERGENCY_CONTACTS_UPDATER_FILE = join(directory, 'updater.json');
  });
  afterEach(() => {
    if (previousPath === undefined) delete process.env.EMERGENCY_CONTACTS_UPDATER_FILE;
    else process.env.EMERGENCY_CONTACTS_UPDATER_FILE = previousPath;
    rmSync(directory, { recursive: true, force: true });
    jest.restoreAllMocks();
  });

  it('reads Feishu changes on periodic and forced refresh, without showing failed reads as a successful empty directory', async () => {
    const { service, gateway, changeExternal } = fixtureGateway();
    const clock = jest.spyOn(Date, 'now');
    const start = Date.now();
    clock.mockReturnValue(start);
    const initial = await service.list(admin);
    expect(initial.contacts).toHaveLength(3);
    expect(directoryGroups(initial.groups, initial.contacts).map(group => group.contacts.length)).toEqual([1, 2]);
    expect(contactCategory(initial.contacts[0])).toBe('electrical');
    changeExternal('recA', { phone: '000222' });
    expect((await service.list(admin)).contacts[0].phone).toBe(values.phone);
    clock.mockReturnValue(start + 16000);
    expect((await service.list(admin)).contacts[0].phone).toBe('000222');
    changeExternal('recA', { name: '飞书修改' });
    expect((await service.list(admin, true)).contacts[0].name).toBe('飞书修改');
    gateway.read.mockRejectedValueOnce(new Error('source unavailable'));
    await expect(service.list(admin, true)).rejects.toThrow('source unavailable');
    expect((await service.list(admin)).contacts[0].name).toBe('飞书修改');
  });

  it('groups duty contacts by roster building and team, retains unassigned contacts, and refreshes roster changes', async () => {
    const { service, gateway, addExternal } = fixtureGateway();
    addExternal(row('dutyA', { position: '运维值班工程师', name: '值班甲' }));
    addExternal(row('dutyB', { position: '运维值班工程师', name: '值班乙' }));
    addExternal(row('dutyUnmatched', { position: '运维值班工程师', name: '未匹配' }));
    const first = mapDutyRoster([
      { fields: { 姓名: '值班甲', '机楼/专业': 'B楼', 班组: 'A班', 岗位: '运维值班员' } },
      { fields: { 姓名: '值班乙', '机楼/专业': 'H楼', 班组: '长白班', 岗位: '园区白班工程师' } },
      { fields: { 姓名: '未匹配', '机楼/专业': 'C楼', 班组: 'B班' } },
      { fields: { 姓名: '未匹配', '机楼/专业': 'D楼', 班组: 'D班' } },
      { fields: { 姓名: '离职人员', '机楼/专业': 'B楼', 班组: 'A班', '离职/异动情况': '离职' } },
    ]);
    expect(first.size).toBe(2);
    gateway.readDutyRoster.mockResolvedValue(first);
    const initial = await service.list(admin);
    const matrix = dutyContactMatrix(initial.contacts.filter(contact => contactCategory(contact) === 'duty'));
    expect(initial.dutyRosterState).toBe('fresh');
    expect(matrix.buildings.map(building => [building.building, building.count])).toEqual([['H楼', 1], ['B楼', 1]]);
    expect(matrix.buildings[0].shifts[4].contacts[0].id).toBe('dutyB');
    expect(matrix.buildings[1].shifts[0].contacts[0].id).toBe('dutyA');
    expect(matrix.unmatched.map(contact => contact.id)).toEqual(['dutyUnmatched']);
    const changed = new Map(first);
    changed.set('值班甲', { building: 'E楼', shift: 'C班', position: '运维值班长' });
    gateway.readDutyRoster.mockResolvedValue(changed);
    const refreshed = await service.list(admin, true);
    expect(refreshed.contacts.find(contact => contact.id === 'dutyA')?.dutyAssignment).toEqual(changed.get('值班甲'));
    expect(gateway.readDutyRoster).toHaveBeenLastCalledWith(true);
    gateway.readDutyRoster.mockRejectedValueOnce(new Error('personnel source unavailable'));
    const stale = await service.list(admin);
    expect(stale.dutyRosterState).toBe('stale');
    expect(stale.contacts.find(contact => contact.id === 'dutyA')?.dutyAssignment).toEqual(changed.get('值班甲'));
    expect(stale.contacts).toHaveLength(6);
  });

  it('emphasizes the ECC backup only and distinguishes vendor specialties by equipment', () => {
    expect(backupFirst({ ...values, position: '园区 ECC 设施运维主管' })).toBe(true);
    expect(backupFirst({ ...values, position: '设施经理' })).toBe(false);
    expect(backupFirst({ ...values, position: '园区ECC设施运维主管', backupName: '', backupPhone: '' })).toBe(false);
    const expected = {
      '开利（BA）': 'external-weak', 江森: 'external-weak', 共济: 'external-weak', 西门子: 'external-weak',
      开利冷机: 'external-hvac', 依米康: 'external-hvac', 艾特网能: 'external-hvac', 润弘: 'external-hvac',
      '康明斯（柴发）': 'external-electrical', 台达: 'external-electrical', '浦盛石油（紧急供油）': 'external-electrical',
      恒吉消防: 'external-fire', 消防大队: 'external-fire', '南京南大（沉降检测）': 'external-other',
    };
    for (const [position, category] of Object.entries(expected)) {
      expect(externalContactCategory(position)).toBe(category);
    }
  });

  it('creates idempotently, updates only changed fields, rejects stale edits/deletes and safely retries successful writes', async () => {
    const { service, gateway, changeExternal } = fixtureGateway();
    const requestId = randomUUID();
    const input = { requestId, values: { ...values, name: '新人员' } };
    const [first, retry] = await Promise.all([service.create(admin, input), service.create(admin, input)]);
    expect(retry.id).toBe(first.id);
    expect((await service.list(admin)).contacts).toHaveLength(4);
    const original = (await service.list(admin)).contacts.find(contact => contact.id === 'recA')!;
    const update = { values: { ...values, backupPhone: '' }, revision: original.revision };
    await service.update(editor, original.id, update);
    expect(gateway.update).toHaveBeenCalledWith('recA', { backupPhone: '' });
    await service.update(editor, original.id, update);
    expect(gateway.update).toHaveBeenCalledTimes(1);
    changeExternal('recA', { phone: '222' });
    await expect(service.update(admin, original.id, { ...update, values: { ...values, name: '旧页面' } })).rejects.toThrow('飞书原表内容已更新');
    await expect(service.deleteRecord(admin, original.id, { revision: original.revision })).rejects.toThrow('飞书原表内容已更新');
    expect(() => service.deleteRecord(editor, original.id, { revision: original.revision })).toThrow('无应急通讯录操作权限');
    expect(() => service.list(guest)).toThrow('无应急通讯录操作权限');
    const latest = (await service.list(admin, true)).contacts.find(contact => contact.id === 'recA')!;
    await service.deleteRecord(admin, latest.id, { revision: latest.revision });
    await service.deleteRecord(admin, latest.id, { revision: latest.revision });
    expect(gateway.deleteRecord).toHaveBeenCalledTimes(1);
    expect((await service.list(admin)).contacts.some(contact => contact.id === 'recA')).toBe(false);
  });

  it('reuses the original create request when Feishu accepted it but post-write confirmation temporarily failed', async () => {
    const { service, gateway } = fixtureGateway();
    const input = { requestId: randomUUID(), values: { ...values, name: '确认失败后重试' } };
    gateway.read.mockImplementationOnce(gateway.read.getMockImplementation()!).mockRejectedValueOnce(new Error('temporary source read failure'));
    await expect(service.create(admin, input)).rejects.toThrow('暂未确认同步结果');
    const retry = await service.create(admin, input);
    const contacts = (await service.list(admin)).contacts;
    expect(contacts).toHaveLength(4);
    expect(contacts.filter(contact => contact.name === input.values.name).map(contact => contact.id)).toEqual([retry.id]);
  });

  it('renames the same select option and only the selected actual position records', async () => {
    const { service, gateway, addExternal } = fixtureGateway();
    await service.renameGroup(admin, 'optSite', { previousName: '现场保障组', name: '现场处置组' });
    const current = await service.list(admin);
    expect(current.groups[1]).toEqual({ id: 'optSite', name: '现场处置组' });
    expect(current.contacts.map(contact => contact.group)).toEqual(['现场处置组', '现场处置组', '应急指挥组']);
    await service.renameGroup(admin, 'optSite', { previousName: '现场保障组', name: '现场处置组' });
    expect(gateway.renameGroup).toHaveBeenCalledTimes(1);
    await expect(service.renameGroup(admin, 'optSite', { previousName: '现场保障组', name: '应急指挥组' })).rejects.toThrow('飞书原表内容已更新');
    const records = current.contacts.filter(contact => contact.group === '现场处置组').map(({ id, revision }) => ({ id, revision }));
    const rename = { group: '现场处置组', previousName: values.position, name: 'A楼高级电气工程师', records };
    addExternal(row('recExternal', { group: '现场处置组' }));
    await expect(service.renamePosition(admin, rename)).rejects.toThrow('飞书原表内容已更新');
    const refreshed = await service.list(admin, true);
    rename.records = refreshed.contacts.filter(contact => contact.group === '现场处置组').map(({ id, revision }) => ({ id, revision }));
    await service.renamePosition(admin, rename);
    await service.renamePosition(admin, rename);
    expect(gateway.renamePositions).toHaveBeenCalledTimes(1);
    expect(gateway.renamePositions).toHaveBeenCalledWith(['recA', 'recB', 'recExternal'], rename.name);
    expect((await service.list(admin)).contacts.find(contact => contact.id === 'recC')?.position).toBe('设施经理');
  });

  it('uses Beijing month, saves updater durably, and exports complete fresh records in the original two-sheet template', async () => {
    const { service, addExternal } = fixtureGateway();
    expect(beijingDirectoryMonth(new Date('2026-12-31T16:00:00Z'))).toBe('2027.01');
    const clock = jest.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-12-31T16:00:00Z'));
    await service.updateUpdater(admin, { updater: '示例更新人', previousUpdater: '刘小杏' });
    expect(JSON.parse(readFileSync(join(directory, 'updater.json'), 'utf8'))).toEqual({ updater: '示例更新人' });
    await service.list(admin);
    addExternal(row('recD', { name: '&<示例>', phone: '00001', backupName: '', backupPhone: '' }));
    const { content, month } = await service.exportExcel(admin);
    const workbook = read(content, { type: 'buffer' });
    expect(workbook.SheetNames).toEqual(['封面', '正文']);
    const sheet = workbook.Sheets.正文;
    expect(sheet.B2.v).toBe('南通机房应急通讯录');
    expect(sheet.C3.v).toBe(month);
    expect(sheet.E3.v).toBe('更新人：示例更新人');
    expect(sheet.B6.v).toBe('应急指挥组');
    expect(sheet.D7.v).toBe('=1+1');
    expect(sheet.D7.f).toBeUndefined();
    expect(sheet.E7.t).toBe('s');
    expect(sheet.E7.v).toBe('00101234567');
    expect(sheet.B8.v).toBe('现场保障组');
    expect(sheet.D11.v).toBe('&<示例>');
    expect(sheet.E11.v).toBe('00001');
    expect(sheet['!merges']).toContainEqual({ s: { r: 8, c: 1 }, e: { r: 10, c: 1 } });
    expect([sheet.C9.v, sheet.C10.v, sheet.C11.v]).toEqual([values.position, values.position, values.position]);
    expect(sheet['!merges']?.some(merge => merge.s.c === 2 && merge.e.c === 2 && merge.s.r >= 5)).toBe(false);
    const template = unzipSync(readFileSync(join(__dirname, 'assets', 'directory-template.xlsx')));
    const exported = unzipSync(content);
    expect(exported['xl/worksheets/sheet1.xml']).toEqual(template['xl/worksheets/sheet1.xml']);
    expect(exported['xl/styles.xml']).toEqual(template['xl/styles.xml']);
    expect(strFromU8(exported['xl/workbook.xml'])).toContain('正文!$B$2:$G$11');
    expect(strFromU8(exported['xl/workbook.xml'])).toContain('正文!$2:$5');
    clock.mockRestore();
  });
});

describe('emergency directory uses only the configured Feishu Base', () => {
  afterEach(() => jest.restoreAllMocks());
  it('preserves option IDs/colors, sends precise field names, and uses the same Feishu table for each mutation', async () => {
    jest.spyOn(directRead, 'getTenantAccessToken').mockResolvedValue('fixture-token');
    const records = jest.spyOn(directRead, 'fetchBitableRecords').mockResolvedValue([row('recA')]);
    const request = jest.fn(async ({ method, url, data }) => {
      if (url.endsWith('/fields')) return { data: { code: 0, data: { items: fields } } };
      if (url.endsWith('/fields/fldH8jwILd')) return { data: { code: 0, data: { field: { ...groupField, property: data.property } } } };
      if (url.endsWith('/batch_update')) return { data: { code: 0, data: { records: data.records } } };
      if (method === 'DELETE') return { data: { code: 0, data: { deleted: true, record_id: 'recA' } } };
      return { data: { code: 0, data: { record: row('recA') } } };
    });
    const gateway = new EmergencyContactsGateway({ axiosRef: { request } } as any);
    const source = await gateway.read();
    expect(records).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ appToken: 'KdCZbSL5CaTErKsFwFucddA5nYd', tableId: 'tbl7Cao0DwxZ3CjO', strict: true, cacheTtlMs: 0 }));
    const token = randomUUID();
    await gateway.create(values, token);
    await gateway.update('recA', { backupPhone: '' });
    await gateway.renameGroup(source.schema.groupField, 'optSite', '新组别');
    await gateway.renamePositions(['recA'], '新岗位');
    await gateway.deleteRecord('recA');
    expect(request.mock.calls.every(([config]) => config.url.includes('/tables/tbl7Cao0DwxZ3CjO/'))).toBe(true);
    expect(request).toHaveBeenCalledWith(expect.objectContaining({ method: 'POST', params: { client_token: token, ignore_consistency_check: false }, data: { fields: expect.objectContaining({ '电话 (1)': values.backupPhone, '第二联系人（B角）': values.backupName }) } }));
    expect(request).toHaveBeenCalledWith(expect.objectContaining({ method: 'PUT', data: { fields: { '电话 (1)': null } } }));
    expect(request).toHaveBeenCalledWith(expect.objectContaining({ method: 'PUT', data: expect.objectContaining({ property: { options: [{ id: 'optCommand', name: '应急指挥组', color: 1 }, { id: 'optSite', name: '新组别', color: 2 }] } }) }));
    expect(request).toHaveBeenCalledWith(expect.objectContaining({ method: 'POST', data: { records: [{ record_id: 'recA', fields: { 岗位: '新岗位' } }] } }));
  });
});
