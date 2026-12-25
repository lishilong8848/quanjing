export const EMERGENCY_CONTACTS_SOURCE_URL = 'https://vnet.feishu.cn/wiki/G7oUwGdwaiTmimk8i2ecGTWOn4d?table=tbl7Cao0DwxZ3CjO&view=vewhm93dro';

export const EMERGENCY_CONTACT_FIELDS = {
  group: '组别',
  role: '角色',
  position: '岗位',
  name: '联系人',
  phone: '电话',
  backupName: '第二联系人（B角）',
  backupPhone: '电话 (1)',
} as const;

export type ContactField = keyof typeof EMERGENCY_CONTACT_FIELDS;
export type ContactValues = Record<ContactField, string>;
export const EMERGENCY_DUTY_BUILDINGS = ['H楼', 'A楼', 'B楼', 'C楼', 'D楼', 'E楼', '110站'] as const;
export const EMERGENCY_DUTY_SHIFTS = ['A班', 'B班', 'C班', 'D班', '长白'] as const;

export interface EmergencyDutyAssignment {
  building: typeof EMERGENCY_DUTY_BUILDINGS[number];
  shift: typeof EMERGENCY_DUTY_SHIFTS[number];
  position: string;
}

export interface EmergencyContact extends ContactValues {
  id: string;
  revision: string;
  dutyAssignment?: EmergencyDutyAssignment;
}

export interface DirectoryGroup {
  id: string;
  name: string;
}

export interface EmergencyDirectorySnapshot {
  groups: DirectoryGroup[];
  roles: string[];
  contacts: EmergencyContact[];
  syncedAt: string;
  month: string;
  updater: string;
  dutyRosterState?: 'fresh' | 'stale' | 'unavailable';
  permissions: {
    create: boolean;
    update: boolean;
    delete: boolean;
    export: boolean;
    refresh: boolean;
  };
}

export interface SaveContactRequest {
  values: ContactValues;
}

export interface CreateContactRequest extends SaveContactRequest {
  requestId: string;
}

export interface UpdateContactRequest extends SaveContactRequest {
  revision: string;
}

export interface RenameGroupRequest {
  previousName: string;
  name: string;
}

export interface RenamePositionRequest {
  group: string;
  previousName: string;
  name: string;
  records: Pick<EmergencyContact, 'id' | 'revision'>[];
}

export function emergencyContactValues(contact: ContactValues): ContactValues {
  return {
    group: contact.group,
    role: contact.role,
    position: contact.position,
    name: contact.name,
    phone: contact.phone,
    backupName: contact.backupName,
    backupPhone: contact.backupPhone,
  };
}

export function beijingDirectoryMonth(date = new Date()): string {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit',
  }).formatToParts(date);
  return `${parts.find(part => part.type === 'year')?.value}.${parts.find(part => part.type === 'month')?.value}`;
}

export function hasContactValue(value: string): boolean {
  return !!value.trim() && !/^(?:[-—–/]+|无|未配置|暂无|N\/?A)$/iu.test(value.trim());
}

export function backupFirst(contact: ContactValues): boolean {
  return contact.position.replace(/\s+/gu, '').toUpperCase() === '园区ECC设施运维主管'
    && (hasContactValue(contact.backupName) || hasContactValue(contact.backupPhone));
}

export const CONTACT_CATEGORIES = [
  { id: 'management', label: '管理与主管', badge: '管理' },
  { id: 'electrical', label: '电气专业', badge: '电气' },
  { id: 'hvac', label: '暖通专业', badge: '暖通' },
  { id: 'weak', label: '弱电专业', badge: '弱电' },
  { id: 'fire', label: '消防专业', badge: '消防' },
  { id: 'safety', label: '安全专业', badge: '安全' },
  { id: 'duty', label: '值班值守', badge: '值班' },
  { id: 'technical', label: '技术与运营支持', badge: '支持' },
  { id: 'company', label: '公司部门', badge: '公司' },
  { id: 'external', label: '外部部门', badge: '外部' },
  { id: 'other', label: '其他岗位', badge: '其他' },
] as const;

export const EXTERNAL_CONTACT_CATEGORIES = [
  { id: 'external-electrical', label: '电气', badge: '电气' },
  { id: 'external-hvac', label: '暖通', badge: '暖通' },
  { id: 'external-weak', label: '弱电', badge: '弱电' },
  { id: 'external-fire', label: '消防', badge: '消防' },
  { id: 'external-other', label: '其他外部联系', badge: '外部' },
] as const;
export type ExternalContactCategory = typeof EXTERNAL_CONTACT_CATEGORIES[number];
export type ContactCategory = typeof CONTACT_CATEGORIES[number] | ExternalContactCategory;

export function externalContactCategory(position: string): ExternalContactCategory['id'] {
  const name = position.normalize('NFKC');
  // Device-specific descriptions take precedence over suppliers with multiple product lines.
  if (/消防|火警/u.test(name)) return 'external-fire';
  if (/弱电|动环|BA(?:设备|系统)?\b|楼宇自控|共济/iu.test(name)) return 'external-weak';
  if (/暖通|供水|供冰|冷气|冷机|冷塔|水泵|空调|制冷|水处理/u.test(name)) return 'external-hvac';
  if (/电气|强电|供电|供油|柴发|柴油|UPS|HVDC|配电|开关柜|蓄电池|电力/iu.test(name)) return 'external-electrical';
  if (/中恒|台达|ABB|施耐德|圣阳|双登|川开|康明斯|天勤/iu.test(name)) return 'external-electrical';
  if (/开利|格力|依米康|艾特网能|赫飞|纳尔科|润弘/u.test(name)) return 'external-hvac';
  if (/江森|西门子/u.test(name)) return 'external-weak';
  return 'external-other';
}

export function contactCategory(contact: ContactValues): typeof CONTACT_CATEGORIES[number]['id'] {
  if (contact.role === '公司部门') return 'company';
  if (contact.role === '外部部门') return 'external';
  const job = contact.position;
  if (/(总经理|经理|总监|主管|管理员)/u.test(job) && !/值班/u.test(job)) return 'management';
  if (/值班|值守|白班/u.test(job)) return 'duty';
  if (/电气|强电/u.test(job)) return 'electrical';
  if (/暖通|空调|制冷/u.test(job)) return 'hvac';
  if (/弱电/u.test(job)) return 'weak';
  if (/消防/u.test(job)) return 'fire';
  if (/安全/u.test(job)) return 'safety';
  if (/技术|系统|集控|运营|体系/u.test(job)) return 'technical';
  return 'other';
}

export function dutyContactMatrix(contacts: readonly EmergencyContact[]) {
  const buildings = EMERGENCY_DUTY_BUILDINGS.map(building => {
    const assigned = contacts.filter(contact => contact.dutyAssignment?.building === building
      && EMERGENCY_DUTY_SHIFTS.includes(contact.dutyAssignment.shift));
    return {
      building,
      count: assigned.length,
      shifts: EMERGENCY_DUTY_SHIFTS.map(shift => ({
        shift,
        contacts: assigned.filter(contact => contact.dutyAssignment?.shift === shift)
          .sort((a, b) => Number(/长|主管/u.test(b.dutyAssignment!.position)) - Number(/长|主管/u.test(a.dutyAssignment!.position))),
      })),
    };
  }).filter(building => building.count > 0);
  const unmatched = contacts.filter(contact => !contact.dutyAssignment
    || !EMERGENCY_DUTY_BUILDINGS.includes(contact.dutyAssignment.building)
    || !EMERGENCY_DUTY_SHIFTS.includes(contact.dutyAssignment.shift));
  return { buildings, unmatched };
}

/** A group may be empty, and real records may have no group selected yet. */
export function directoryGroups(groups: readonly DirectoryGroup[], contacts: readonly EmergencyContact[]) {
  const result = groups.map(group => ({ ...group, contacts: contacts.filter(contact => contact.group === group.name) }));
  const knownNames = new Set(groups.map(group => group.name));
  const remaining = contacts.filter(contact => !knownNames.has(contact.group));
  for (const name of new Set(remaining.map(contact => contact.group))) {
    result.push({ id: '', name: name || '未分组', contacts: remaining.filter(contact => contact.group === name) });
  }
  return result;
}
