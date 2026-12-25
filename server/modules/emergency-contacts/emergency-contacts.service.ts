import { BadGatewayException, BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { AccessPrincipal } from '../../../shared/access-control.interface';
import { hasBusinessPermissionSomewhere, isSignedInBusinessPrincipal, type BusinessAction } from '../../../shared/business-permissions';
import {
  beijingDirectoryMonth, contactCategory, emergencyContactValues, EMERGENCY_CONTACT_FIELDS,
  type ContactField, type ContactValues, type EmergencyContact, type EmergencyDirectorySnapshot, type EmergencyDutyAssignment,
} from '../../../shared/emergency-contacts';
import { getRecordId } from '../../common/feishu/bitable-direct-read';
import { resolveDutyDailyReportStateFilePath } from '../duty-schedule/duty-daily-report-state-path';
import { dutyNameKey, EmergencyContactsGateway, valuesFromBitable } from './emergency-contacts.gateway';
import { buildEmergencyContactsWorkbook } from './emergency-contacts.workbook';

const DEFAULT_UPDATER = '刘小杏';
const READ_TTL_MS = 15000;
type Source = Awaited<ReturnType<EmergencyContactsGateway['read']>>;
interface SourceSnapshot extends Source {
  contacts: EmergencyContact[];
  syncedAt: string;
  fetchedAt: number;
}

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new BadRequestException('请求内容不正确');
  return value as Record<string, unknown>;
}

function requiredText(value: unknown, label: string, maxLength = 100): string {
  if (typeof value !== 'string' || !value.trim() || value.length > maxLength) throw new BadRequestException(`请填写有效的${label}`);
  return value.trim();
}

function parseValues(value: unknown): ContactValues {
  const input = object(value);
  const values = {} as ContactValues;
  for (const key of Object.keys(EMERGENCY_CONTACT_FIELDS) as ContactField[]) {
    const text = input[key];
    if (typeof text !== 'string' || text.length > 5000 || /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/u.test(text)) {
      throw new BadRequestException(`字段「${EMERGENCY_CONTACT_FIELDS[key]}」内容不正确`);
    }
    values[key] = text;
  }
  return values;
}

function revision(values: ContactValues): string {
  return createHash('sha256').update(JSON.stringify(emergencyContactValues(values))).digest('hex');
}

function expectedRevision(value: unknown): string {
  if (typeof value !== 'string' || !/^[a-f0-9]{64}$/u.test(value)) throw new BadRequestException('请刷新通讯录后重新操作');
  return value;
}

function conflict(): ConflictException {
  return new ConflictException('飞书原表内容已更新，请刷新后核对并重新修改');
}

function can(principal: AccessPrincipal | undefined, action: BusinessAction): boolean {
  return isSignedInBusinessPrincipal(principal) && hasBusinessPermissionSomewhere(principal, { module: 'emergency_contacts', action });
}

function authorize(principal: AccessPrincipal | undefined, action: BusinessAction): void {
  if (!can(principal, 'read') || !can(principal, action)) throw new ForbiddenException('无应急通讯录操作权限');
}

@Injectable()
export class EmergencyContactsService {
  private cached: SourceSnapshot | undefined;
  private dutyRoster: Map<string, EmergencyDutyAssignment> | undefined;
  private queue: Promise<void> = Promise.resolve();

  constructor(private readonly gateway: EmergencyContactsGateway) {}

  list(principal: AccessPrincipal | undefined, refresh = false): Promise<EmergencyDirectorySnapshot> {
    authorize(principal, refresh ? 'refresh' : 'read');
    return this.serial(async () => this.toDirectory(await this.read(refresh), principal))
      .then(directory => this.withDutyRoster(directory, refresh));
  }

  private async withDutyRoster(directory: EmergencyDirectorySnapshot, refresh: boolean): Promise<EmergencyDirectorySnapshot> {
    if (!directory.contacts.some(contact => contactCategory(contact) === 'duty')) return directory;
    let dutyRosterState: EmergencyDirectorySnapshot['dutyRosterState'] = 'fresh';
    try {
      this.dutyRoster = await this.gateway.readDutyRoster(refresh);
    } catch {
      // The contact directory remains usable when its supplementary personnel source is unavailable.
      dutyRosterState = this.dutyRoster ? 'stale' : 'unavailable';
    }
    const roster = this.dutyRoster;
    return {
      ...directory,
      dutyRosterState,
      contacts: directory.contacts.map(contact => {
        if (contactCategory(contact) !== 'duty') return contact;
        const dutyAssignment = roster?.get(dutyNameKey(contact.name));
        return dutyAssignment ? { ...contact, dutyAssignment } : contact;
      }),
    };
  }

  create(principal: AccessPrincipal | undefined, input: unknown): Promise<{ id: string }> {
    authorize(principal, 'create');
    const body = object(input);
    const values = parseValues(body.values);
    const requestId = body.requestId;
    if (typeof requestId !== 'string' || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/iu.test(requestId)) {
      throw new BadRequestException('新增请求标识不正确');
    }
    for (const key of ['group', 'role', 'position', 'name'] as const) {
      requiredText(values[key], EMERGENCY_CONTACT_FIELDS[key], 5000);
    }
    return this.serial(async () => {
      const source = await this.read(true);
      this.validateOptions(source, values);
      this.cached = undefined;
      const id = await this.gateway.create(values, requestId);
      await this.confirm('新增', updated => updated.contacts.some(contact => contact.id === id && contact.revision === revision(values)));
      return { id };
    });
  }

  update(principal: AccessPrincipal | undefined, id: string, input: unknown): Promise<{ id: string }> {
    authorize(principal, 'update');
    const body = object(input);
    const values = parseValues(body.values);
    const expected = expectedRevision(body.revision);
    return this.serial(async () => {
      const source = await this.read(true);
      const current = source.contacts.find(contact => contact.id === id);
      if (!current) throw new NotFoundException('该人员记录已在飞书中删除');
      if (current.revision === revision(values)) return { id };
      if (current.revision !== expected) throw conflict();
      const changes: Partial<ContactValues> = {};
      for (const key of Object.keys(EMERGENCY_CONTACT_FIELDS) as ContactField[]) {
        if (current[key] !== values[key]) changes[key] = values[key];
      }
      this.validateOptions(source, changes);
      this.cached = undefined;
      await this.gateway.update(id, changes);
      await this.confirm('人员修改', updated => updated.contacts.some(contact => contact.id === id &&
        (Object.keys(changes) as ContactField[]).every(key => contact[key] === changes[key])));
      return { id };
    });
  }

  deleteRecord(principal: AccessPrincipal | undefined, id: string, input: unknown): Promise<{ id: string }> {
    authorize(principal, 'delete');
    const expected = expectedRevision(object(input).revision);
    return this.serial(async () => {
      const source = await this.read(true);
      const current = source.contacts.find(contact => contact.id === id);
      if (!current) return { id };
      if (current.revision !== expected) throw conflict();
      this.cached = undefined;
      await this.gateway.deleteRecord(id);
      await this.confirm('人员删除', updated => !updated.contacts.some(contact => contact.id === id));
      return { id };
    });
  }

  renameGroup(principal: AccessPrincipal | undefined, id: string, input: unknown): Promise<{ id: string }> {
    authorize(principal, 'update');
    const body = object(input);
    requiredText(body.previousName, '原组别名称');
    const previousName = body.previousName as string;
    const name = requiredText(body.name, '新组别名称');
    return this.serial(async () => {
      const source = await this.read(true);
      const field = source.schema.groupField;
      const options = field.property!.options!;
      const option = options.find(item => item.id === id);
      if (!option) throw new NotFoundException('该组别已在飞书中删除');
      if (option.name === name) return { id };
      if (option.name !== previousName) throw conflict();
      if (options.some(item => item.name === name)) throw new BadRequestException('已存在同名组别');
      this.cached = undefined;
      await this.gateway.renameGroup(field, id, name);
      // Confirm the option ID and existing members survived the rename in Feishu.
      const affected = new Set(source.contacts.filter(contact => contact.group === previousName).map(contact => contact.id));
      await this.confirm('组别修改', updated => updated.schema.groupField.property!.options!.some(item => item.id === id && item.name === name) &&
        !updated.contacts.some(contact => affected.has(contact.id) && contact.group !== name));
      return { id };
    });
  }

  renamePosition(principal: AccessPrincipal | undefined, input: unknown): Promise<{ count: number }> {
    authorize(principal, 'update');
    const body = object(input);
    if (typeof body.group !== 'string') throw new BadRequestException('请选择组别');
    const group = body.group;
    requiredText(body.previousName, '原岗位名称', 5000);
    const previousName = body.previousName as string;
    const name = requiredText(body.name, '新岗位名称', 5000);
    if (!Array.isArray(body.records) || !body.records.length || body.records.length > 5000) throw new BadRequestException('请选择需要修改的岗位记录');
    const records = new Map<string, string>();
    for (const item of body.records) {
      const entry = object(item);
      const id = requiredText(entry.id, '记录编号');
      if (records.has(id)) throw new BadRequestException('岗位记录重复');
      records.set(id, expectedRevision(entry.revision));
    }
    return this.serial(async () => {
      const source = await this.read(true);
      const oldMatches = source.contacts.filter(contact => contact.group === group && contact.position === previousName);
      if (oldMatches.some(contact => !records.has(contact.id))) throw conflict();
      const toUpdate: string[] = [];
      for (const [id, expected] of records) {
        const contact = source.contacts.find(item => item.id === id);
        if (!contact || contact.group !== group) throw conflict();
        if (contact.position === name) continue;
        if (contact.position !== previousName || contact.revision !== expected) throw conflict();
        toUpdate.push(id);
      }
      if (toUpdate.length) {
        this.cached = undefined;
        await this.gateway.renamePositions(toUpdate, name);
        await this.confirm('岗位修改', updated => [...records.keys()].every(id =>
          updated.contacts.some(contact => contact.id === id && contact.group === group && contact.position === name)));
      }
      return { count: records.size };
    });
  }

  updateUpdater(principal: AccessPrincipal | undefined, input: unknown): Promise<{ updater: string }> {
    authorize(principal, 'update');
    const body = object(input);
    const updater = requiredText(body.updater, '更新人', 80);
    const previousUpdater = requiredText(body.previousUpdater, '原更新人', 80);
    return this.serial(async () => {
      const current = await this.readUpdater();
      if (current === updater) return { updater };
      if (current !== previousUpdater) throw new ConflictException('更新人已被修改，请刷新后再修改');
      const path = this.updaterPath();
      const temporary = `${path}.${randomUUID()}.tmp`;
      await mkdir(dirname(path), { recursive: true });
      try {
        await writeFile(temporary, JSON.stringify({ updater }), { flag: 'wx', mode: 0o600 });
        await rename(temporary, path);
      } finally {
        await unlink(temporary).catch(error => { if (error?.code !== 'ENOENT') throw error; });
      }
      return { updater };
    });
  }

  exportExcel(principal: AccessPrincipal | undefined): Promise<{ content: Buffer; month: string }> {
    authorize(principal, 'export');
    return this.serial(async () => {
      const directory = await this.toDirectory(await this.read(true), principal);
      return { content: buildEmergencyContactsWorkbook(directory), month: directory.month };
    });
  }

  private serial<T>(work: () => Promise<T>): Promise<T> {
    const result = this.queue.then(work);
    this.queue = result.then(() => undefined, () => undefined);
    return result;
  }

  private async read(force: boolean): Promise<SourceSnapshot> {
    if (!force && this.cached && Date.now() - this.cached.fetchedAt < READ_TTL_MS) return this.cached;
    // Do not leave an old successful snapshot available after a failed fresh read.
    this.cached = undefined;
    const source = await this.gateway.read();
    const contacts = source.records.map(record => {
      const values = valuesFromBitable(record);
      return { ...values, id: getRecordId(record), revision: revision(values) };
    });
    if (new Set(contacts.map(contact => contact.id)).size !== contacts.length) throw new BadGatewayException('飞书通讯录分页记录重复，请重试同步');
    const fetchedAt = Date.now();
    this.cached = { ...source, contacts, fetchedAt, syncedAt: new Date(fetchedAt).toISOString() };
    return this.cached;
  }

  private async confirm(operation: string, matches: (snapshot: SourceSnapshot) => boolean): Promise<void> {
    try {
      if (matches(await this.read(true))) return;
    } catch {
      // The write was accepted; a read failure cannot establish the post-write state.
    }
    this.cached = undefined;
    throw new BadGatewayException(`飞书已接收${operation}，暂未确认同步结果，请刷新核对或重试原提交`);
  }

  private validateOptions(source: SourceSnapshot, values: Partial<ContactValues>): void {
    if (values.group && !source.schema.groupField.property!.options!.some(option => option.name === values.group)) throw new BadRequestException('组别已变更，请刷新后选择');
    if (values.role && !source.schema.roleField.property!.options!.some(option => option.name === values.role)) throw new BadRequestException('角色已变更，请刷新后选择');
  }

  private async toDirectory(source: SourceSnapshot, principal: AccessPrincipal | undefined): Promise<EmergencyDirectorySnapshot> {
    return {
      groups: source.schema.groupField.property!.options!.map(({ id, name }) => ({ id, name })),
      roles: source.schema.roleField.property!.options!.map(option => option.name),
      contacts: source.contacts,
      syncedAt: source.syncedAt,
      month: beijingDirectoryMonth(),
      updater: await this.readUpdater(),
      permissions: {
        create: can(principal, 'create'), update: can(principal, 'update'), delete: can(principal, 'delete'),
        export: can(principal, 'export'), refresh: can(principal, 'refresh'),
      },
    };
  }

  private updaterPath(): string {
    return resolveDutyDailyReportStateFilePath({
      explicitPath: process.env.EMERGENCY_CONTACTS_UPDATER_FILE,
      configuredDirectory: process.env.DUTY_DAILY_REPORT_STATE_DIR,
      fileName: 'emergency-contacts-updater.json',
    });
  }

  private async readUpdater(): Promise<string> {
    try {
      const value = JSON.parse(await readFile(this.updaterPath(), 'utf8'));
      if (typeof value?.updater !== 'string' || !value.updater.trim() || value.updater.length > 80) throw new Error('Invalid updater');
      return value.updater;
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return DEFAULT_UPDATER;
      throw new BadGatewayException('应急通讯录更新人信息读取失败');
    }
  }
}
