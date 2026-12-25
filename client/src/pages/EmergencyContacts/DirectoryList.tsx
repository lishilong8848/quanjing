import { Copy, Ellipsis, Pencil, Trash2 } from 'lucide-react';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import {
  backupFirst, CONTACT_CATEGORIES, contactCategory, EMERGENCY_DUTY_BUILDINGS, EXTERNAL_CONTACT_CATEGORIES,
  externalContactCategory, hasContactValue, type DirectoryGroup, type EmergencyContact, type EmergencyDirectorySnapshot,
} from '@shared/emergency-contacts';
import { directoryPhoneLinks } from './contact-numbers';

export type DirectoryListRow = {
  group: DirectoryGroup;
  contact: EmergencyContact;
  specialty: string;
  buildings: readonly string[];
};

export function directoryGroupKey(group: DirectoryGroup): string {
  return group.id || `name:${group.name}`;
}

export function directoryListRows(groups: readonly (DirectoryGroup & { contacts: EmergencyContact[] })[]): DirectoryListRow[] {
  return groups.flatMap(group => group.contacts.map(contact => {
    const specialty = contact.role === '外部部门'
      ? EXTERNAL_CONTACT_CATEGORIES.find(category => category.id === externalContactCategory(contact.position))?.badge
      : CONTACT_CATEGORIES.find(category => category.id === contactCategory(contact))?.badge;
    const position = contact.position.normalize('NFKC').replace(/\s+/gu, '').toUpperCase();
    const buildings = contact.dutyAssignment ? [contact.dutyAssignment.building]
      : EMERGENCY_DUTY_BUILDINGS.filter(building => position.includes(building));
    return { group, contact, specialty: specialty ?? '', buildings };
  }));
}

export function matchesDirectoryKeyword(row: DirectoryListRow, keyword: string): boolean {
  const term = keyword.trim().toLocaleLowerCase();
  if (!term) return true;
  const { contact } = row;
  const fields = [contact.name, contact.position, contact.phone, contact.backupName, contact.backupPhone, row.group.name,
    contact.role, contact.dutyAssignment?.shift ?? '', contact.dutyAssignment?.position ?? '', row.specialty, ...row.buildings];
  if (fields.some(value => value.toLocaleLowerCase().includes(term))) return true;
  const digits = term.replace(/[\s()+-]/gu, '');
  return /^\d+$/u.test(digits) && [contact.phone, contact.backupPhone].some(phone => phone.replace(/\D/gu, '').includes(digits));
}

function ContactNumber({ label, name, phone, onCopy }: {
  label: string; name: string; phone: string; onCopy: (phone: string) => void;
}) {
  const person = hasContactValue(name) ? name.trim() : '';
  const numbers = directoryPhoneLinks(phone);
  return <div className="ed-contact-value">
    <span className="ed-mobile-label" aria-hidden="true">{label}</span>
    {person && <strong>{person}</strong>}
    {numbers.length ? numbers.map(({ number, href }) => <span key={number} className="ed-contact-number">
      {href ? <a className="ed-phone-link" href={href} title="拨打电话" aria-label={`拨打${person || label} ${number}`}>{number}</a>
        : <span>{number}</span>}
      <button type="button" className="ed-icon-button ed-copy-button" title="复制电话号码"
        aria-label={`复制${person || label}的电话${numbers.length > 1 ? ` ${number}` : ''}`} onClick={() => onCopy(number)}><Copy aria-hidden="true" /></button>
    </span>) : <span className="ed-muted">{person ? '电话未填写' : '—'}</span>}
  </div>;
}

export function DirectoryList({ rows, permissions, busy, onCopy, onEdit, onRenamePosition, onRemove }: {
  rows: readonly DirectoryListRow[];
  permissions: EmergencyDirectorySnapshot['permissions'];
  busy: boolean;
  onCopy: (phone: string) => void;
  onEdit: (contact: EmergencyContact) => void;
  onRenamePosition: (contact: EmergencyContact) => void;
  onRemove: (contact: EmergencyContact) => void;
}) {
  const hasActions = permissions.update || permissions.delete;
  return <div className="ed-list-frame">
    <table role="table" className="ed-contact-list" aria-label="应急联系人">
      <thead role="rowgroup">
        <tr role="row">
          <th scope="col">组别</th>
          <th scope="col">岗位 / 楼栋</th>
          <th scope="col">A 角联系人</th>
          <th scope="col">B 角联系人</th>
          {hasActions && <th scope="col" className="ed-actions-heading">操作</th>}
        </tr>
      </thead>
      <tbody role="rowgroup">
        {rows.map(({ group, contact, buildings, specialty }) => {
          const name = contact.name || contact.backupName || '联系人';
          const detail = [buildings.join('、'), contact.dutyAssignment?.shift,
            contact.role === '外部部门' ? specialty : ''].filter(Boolean).join(' · ');
          const canRename = permissions.update && hasContactValue(contact.position);
          return <tr role="row" key={contact.id}>
            <td role="cell" className="ed-list-group">{group.name}</td>
            <td role="cell" className="ed-list-position">
              <span>{contact.position || '岗位未填写'}</span>
              {detail && <small>{detail}</small>}
            </td>
            <td role="cell" className="ed-list-primary"><ContactNumber label="A 角" name={contact.name} phone={contact.phone} onCopy={onCopy} /></td>
            <td role="cell" className={`ed-list-backup${backupFirst(contact) ? ' ed-list-backup--preferred' : ''}`}>
              <ContactNumber label="B 角" name={contact.backupName} phone={contact.backupPhone} onCopy={onCopy} />
            </td>
            {hasActions && <td role="cell" className="ed-list-actions">
              <div>
                {permissions.update && <button type="button" className="ed-icon-button" title="编辑联系人" aria-label={`编辑${name}`}
                  disabled={busy} onClick={() => onEdit(contact)}><Pencil aria-hidden="true" /></button>}
                {(canRename || permissions.delete) && <DropdownMenu modal={false}>
                  <DropdownMenuTrigger asChild>
                    <button type="button" className="ed-icon-button" title="更多操作" aria-label={`${name}的更多操作`} disabled={busy}>
                      <Ellipsis aria-hidden="true" />
                    </button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end">
                    {canRename && <DropdownMenuItem onSelect={() => onRenamePosition(contact)}><Pencil />修改岗位名称</DropdownMenuItem>}
                    {permissions.delete && <DropdownMenuItem variant="destructive" onSelect={() => onRemove(contact)}><Trash2 />删除联系人</DropdownMenuItem>}
                  </DropdownMenuContent>
                </DropdownMenu>}
              </div>
            </td>}
          </tr>;
        })}
      </tbody>
    </table>
  </div>;
}
