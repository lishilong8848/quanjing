import type { FormEvent } from 'react';
import { Check, RefreshCw } from 'lucide-react';
import { Sheet, SheetContent, SheetDescription, SheetFooter, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import { emergencyContactValues, type ContactValues, type EmergencyContact, type EmergencyDirectorySnapshot } from '@shared/emergency-contacts';

export type ContactDraft = {
  mode: 'create'; requestId: string; values: ContactValues; uncertain?: boolean;
} | {
  mode: 'edit'; id: string; revision: string; values: ContactValues;
};

export function editContact(contact: EmergencyContact): ContactDraft {
  return { mode: 'edit', id: contact.id, revision: contact.revision, values: emergencyContactValues(contact) };
}

export function ContactEditor({ draft, directory, busy, error, onChange, onClose, onSave }: {
  draft: ContactDraft | null; directory: EmergencyDirectorySnapshot; busy: boolean; error: string;
  onChange: (draft: ContactDraft) => void; onClose: () => void; onSave: () => void;
}) {
  const current = draft?.mode === 'edit' ? directory.contacts.find(contact => contact.id === draft.id) : undefined;
  const changedExternally = draft?.mode === 'edit' && current?.revision !== draft.revision;
  const isCreate = draft?.mode === 'create';
  const locked = busy || !!(isCreate && draft.uncertain);
  const formId = 'emergency-contact-edit-form';
  const values = draft?.values;
  const positions = [...new Set(directory.contacts.filter(contact => contact.group === values?.group).map(contact => contact.position).filter(Boolean))];
  const change = (field: keyof ContactValues, value: string) => { if (draft) onChange({ ...draft, values: { ...draft.values, [field]: value } }); };
  const submit = (event: FormEvent) => { event.preventDefault(); onSave(); };
  const permission = draft?.mode === 'create' ? directory.permissions.create : directory.permissions.update;

  return <Sheet open={!!draft} onOpenChange={open => { if (!open && !busy) onClose(); }}>
    <SheetContent side="right" className="ed-editor w-full gap-0 sm:max-w-[480px]">
      <SheetHeader className="ed-editor-header">
        <SheetTitle className="text-lg">{isCreate ? '新增应急联系人' : '编辑应急联系人'}</SheetTitle>
        <SheetDescription>保存后直接同步至飞书应急通讯录。</SheetDescription>
      </SheetHeader>
      {draft && values && <form id={formId} className="ed-editor-form" onSubmit={submit}>
        {changedExternally && <div className="ed-form-warning" role="status">
          {current ? <>该记录已在飞书更新。<button type="button" onClick={() => onChange(editContact(current))} disabled={busy}><RefreshCw />重新载入原表</button></> : '该记录已在飞书删除。'}
        </div>}
        {error && <div className="ed-form-error" role="alert">{error}</div>}
        {isCreate && draft.uncertain && <div className="ed-form-warning">新增结果暂未确认，可使用原提交内容重试，或关闭后刷新核对通讯录。</div>}
        <fieldset disabled={locked || !permission}>
          <label><span>组别{isCreate && <span className="ed-required"> *</span>}</span>
            <select value={values.group} onChange={event => change('group', event.target.value)} required={isCreate}>
              <option value="">请选择组别</option>
              {values.group && !directory.groups.some(group => group.name === values.group) && <option value={values.group}>{values.group}</option>}
              {directory.groups.map(group => <option key={group.id} value={group.name}>{group.name}</option>)}
            </select>
          </label>
          <label><span>角色{isCreate && <span className="ed-required"> *</span>}</span>
            <select value={values.role} onChange={event => change('role', event.target.value)} required={isCreate}>
              <option value="">请选择角色</option>
              {values.role && !directory.roles.includes(values.role) && <option value={values.role}>{values.role}</option>}
              {directory.roles.map(role => <option key={role} value={role}>{role}</option>)}
            </select>
          </label>
          <label><span>岗位{isCreate && <span className="ed-required"> *</span>}</span>
            <input value={values.position} onChange={event => change('position', event.target.value)} list="emergency-contact-positions" required={isCreate} placeholder="填写实际岗位" maxLength={5000} />
            <datalist id="emergency-contact-positions">{positions.map(position => <option key={position} value={position} />)}</datalist>
          </label>
          <label><span>联系人{isCreate && <span className="ed-required"> *</span>}</span>
            <input value={values.name} onChange={event => change('name', event.target.value)} required={isCreate} placeholder="姓名" maxLength={5000} />
          </label>
          <label>联系电话
            <input value={values.phone} onChange={event => change('phone', event.target.value)} placeholder="手机号码或座机号码" maxLength={5000} />
          </label>
          <div className="ed-editor-divider">B 角联系人</div>
          <label>第二联系人（B角）
            <input value={values.backupName} onChange={event => change('backupName', event.target.value)} placeholder="B 角姓名" maxLength={5000} />
          </label>
          <label>B 角联系电话
            <input value={values.backupPhone} onChange={event => change('backupPhone', event.target.value)} placeholder="B 角电话" maxLength={5000} />
          </label>
        </fieldset>
      </form>}
      <SheetFooter className="ed-editor-footer">
        <button type="button" className="ed-button" onClick={onClose} disabled={busy}>取消</button>
        <button type="submit" form={formId} className="ed-button ed-button--primary" disabled={busy || !!changedExternally || !permission}>
          {busy ? <RefreshCw className="ed-spinner" /> : <Check />}{busy ? '正在同步' : isCreate && draft.uncertain ? '重试原提交' : '保存至飞书'}
        </button>
      </SheetFooter>
    </SheetContent>
  </Sheet>;
}
