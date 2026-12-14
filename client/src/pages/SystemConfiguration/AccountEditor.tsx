import { DiscardPermissionDraft } from './DiscardPermissionDraft';
import { shouldDetachAuthorization } from '@shared/authorization-auto-detach';
import { useEffect, useMemo, useRef, useState } from 'react';
import { CircleAlert, Loader2, Save, ShieldCheck, Trash2, X } from 'lucide-react';
import { validPersonalRules, type BusinessModule } from '@shared/business-permissions';
import { effectivePagePaths, validPagePaths } from '@shared/page-access';
import { SITE_MEMBER_BACKUP_ACCOUNT_ID } from '@shared/site-member-backup';
import { detachAuthorization, type AuthorizationRoleList, type EffectiveAuthorization } from '@shared/authorization-profile';
import type { AccessConfigurationResponse, AccountMutation, ConfigurationPerson, ManagedAccount, ManagedAccessRole } from '@shared/access-configuration.interface';
import { BUILDING_ADMIN_BUILDINGS, PURCHASE_ACCESS_BUILDINGS, type BuildingAdminBuilding } from '@shared/access-control.interface';
import { PROFESSIONAL_SPECIALTIES, type ProfessionalSpecialty } from '@shared/professional-access';
import { Sheet, SheetContent, SheetHeader, SheetTitle, SheetDescription } from '@/components/ui/sheet';
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from '@/components/ui/alert-dialog';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { ROLE_LABELS } from './model';
import { loadAccountAuthorization, saveAccount } from './api';
import { PersonPicker } from './PersonPicker';
import { PermissionEditor } from './PermissionEditor';
import { emptyAuthorizationOverrides } from './authorization-editing';
import { accountRevisionError } from './account-mutation';
import { accountLoginLabel, followTemplate, isExternalFeishuAccount, synchronizedAccounts, templateOptionLabel } from './configuration-helpers';
import type { PersonnelPermissionRequest } from '@shared/personnel-permission-request.interface';

export function AccountEditor({ account, data, people, roles, rolesLoading = false, rolesError = '', onRefreshRoles, external: createExternal = false, requestContext, initialPage, initialModule, onClose, onSaved }: {
  account?: ManagedAccount; data: AccessConfigurationResponse; people: ConfigurationPerson[]; roles?: AuthorizationRoleList;
  rolesLoading?: boolean; rolesError?: string; onRefreshRoles?: () => void; external?: boolean;
  requestContext?: PersonnelPermissionRequest; initialPage?: string; initialModule?: BusinessModule;
  onClose: () => void; onSaved: (result: AccessConfigurationResponse, id?: string) => void;
}) {
  const external = account ? isExternalFeishuAccount(account) : createExternal;
  const [name, setName] = useState(account?.name || ''), [pickedOpenId, setOpenId] = useState(account?.openId || ''), [password, setPassword] = useState('');
  const confirmed = useMemo(() => account && data.accounts.find(item => item.id === account.id &&
    item.version === account.version && item.appId === data.appId && item.kind === 'feishu' && !item.external),
    [account, data.accounts, data.appId]);
  const openId = !external && account ? account.openId || confirmed?.openId || '' : pickedOpenId;
  const [role, setRole] = useState<ManagedAccessRole>(account?.role || 'guest');
  const [selectedBuildings, setSelectedBuildings] = useState<BuildingAdminBuilding[]>(account?.buildings || (account?.building ? [account.building] : []));
  const [specialties, setSpecialties] = useState<ProfessionalSpecialty[]>(account?.specialties || []);
  const [enabled, setEnabled] = useState(account?.permissionsRevoked ? account.guestLoginAllowed === true : account?.enabled ?? true);
  const [authorization, setAuthorization] = useState<EffectiveAuthorization | undefined>(() => account?.effectiveAuthorization ? structuredClone(account.effectiveAuthorization) : undefined);
  const originalAuthorization=useRef(authorization);
  const [discard,setDiscard]=useState(false);
  const [authorizationLoading, setAuthorizationLoading] = useState(false), [authorizationError, setAuthorizationError] = useState(''), [authorizationRetry, setAuthorizationRetry] = useState(0);
  const [modeBefore, setModeBefore] = useState<{ value: EffectiveAuthorization; principal: import('@shared/access-control.interface').AccessPrincipal }>();
  const [comparisonOpen, setComparisonOpen] = useState(false);
  const [confirmReactivation, setConfirmReactivation] = useState(false), [confirmDelete, setConfirmDelete] = useState(false);
  const [error, setError] = useState(''), [busy, setBusy] = useState(false);
  const pending = useRef(false), request = useRef<{ signature: string; id: string } | undefined>(undefined);
  const latestRevision = useRef(data.revision); latestRevision.current = data.revision;
  const local = account?.kind === 'local', personnelPassword = account?.loginMethod === 'personnel-password';
  const sharedLogin = local && !personnelPassword, backup = account?.id === SITE_MEMBER_BACKUP_ACCOUNT_ID;
  const profileEditable = !backup;
  const permissionPending = authorizationLoading || Boolean(account && profileEditable && !authorization);
  const professional = role === 'professional_admin' || role === 'professional_engineer';
  const scoped = ['inventory_admin', 'building_admin', 'purchase_applicant', 'professional_engineer'].includes(role);
  const buildings = ['building_admin', 'professional_engineer'].includes(role) ? BUILDING_ADMIN_BUILDINGS : PURCHASE_ACCESS_BUILDINGS;
  const personName = local || external ? name : people.find(person => person.openId === openId)?.name || name;
  const currentTemplate = authorization?.mode === 'follow' ? roles?.roles.find(item => item.id === authorization.templateId) : undefined;
  const templateConflict = authorization?.mode === 'follow' && (!roles || roles.revision !== data.revision || !currentTemplate || currentTemplate.version !== authorization.templateVersion);
  const revisionError = accountRevisionError(data.revision, account, data.accounts);
  useEffect(() => {
    if (!account || !profileEditable || account.effectiveAuthorization) return;
    let active = true; setAuthorizationLoading(true); setAuthorizationError('');
    void loadAccountAuthorization(account.id).then(result => {
      if (!active) return;
      if (result.revision !== latestRevision.current) throw new Error('配置已变化，请刷新配置后重新读取权限');
      originalAuthorization.current=result.after;
      setAuthorization(current => current || structuredClone(result.after));
      setRole(result.after.baseline.nativeRole || 'guest');
    }).catch(failure => { if (active) setAuthorizationError((failure as Error).message); }).finally(() => { if (active) setAuthorizationLoading(false); });
    return () => { active = false; };
  }, [account?.id, account?.effectiveAuthorization, profileEditable, authorizationRetry]);
  const principal = useMemo(() => ({ role, accountId: account?.id, authorizationVersion: account?.version, purchaseBuilding: scoped ? selectedBuildings[0] || null : null, ...(scoped ? { buildings: selectedBuildings } : {}), ...(professional ? { specialties } : {}) }), [role, scoped, selectedBuildings, professional, specialties, account?.id, account?.version]);
  const customOnSave = useMemo(() => !!authorization && shouldDetachAuthorization(authorization,
    account?.authorizationOverrides ?? account?.effectiveAuthorization?.overrides, {
      id:account?.id, building:principal.purchaseBuilding, buildings:principal.buildings, specialties:principal.specialties,
    }), [authorization, account, principal]);
  const linked = useMemo(() => account ? synchronizedAccounts(account, data.accounts, data.appId) : [], [account, data.accounts, data.appId]);
  const legacyPreview = useMemo<EffectiveAuthorization>(() => ({ mode: 'independent', baseline: { nativeRole: role, pages: effectivePagePaths(role, data.rolePageRules), rules: account?.personalRules || [] }, overrides: { ...emptyAuthorizationOverrides(), allowPages: account?.pagePaths || [] } }), [role, data.rolePageRules, account]);
  const binding = useMemo(() => authorization ? authorization.mode === 'follow' ? { mode: 'follow' as const, templateId: authorization.templateId! } : { mode: 'independent' as const, policy: authorization.baseline } : undefined, [authorization]);
  function selectableTemplate(template: AuthorizationRoleList['roles'][number]) {
    if (template.policy.nativeRole === 'admin' && account?.role !== 'admin') return false;
    const currentId = account?.authorizationBinding?.mode === 'follow' ? account.authorizationBinding.templateId : account?.effectiveAuthorization?.templateId;
    return template.enabled || template.id === currentId;
  }
  function changeRole(next: ManagedAccessRole) {
    setRole(next);
    const options = ['building_admin', 'professional_engineer'].includes(next) ? BUILDING_ADMIN_BUILDINGS : PURCHASE_ACCESS_BUILDINGS;
    setSelectedBuildings(previous => ['inventory_admin', 'building_admin', 'purchase_applicant', 'professional_engineer'].includes(next) ? previous.filter(item => (options as readonly string[]).includes(item)) : []);
  }
  function chooseTemplate(id: string) {
    if (permissionPending) return;
    const template = roles?.roles.find(item => item.id === id);
    if (!template || !selectableTemplate(template)) return;
    if (authorization && (authorization.mode !== 'follow' || authorization.templateId !== id)) setModeBefore({ value: structuredClone(authorization), principal: structuredClone(principal) });
    setAuthorization(followTemplate(authorization, template));
    changeRole(template.policy.nativeRole || 'guest');
    setError('');
  }
  function chooseMatchingTemplate() {
    if (authorization?.mode === 'follow') {
      if (customOnSave) {
        const original = account?.effectiveAuthorization;
        const previous = original?.mode === 'follow' ? original.overrides :
          account?.authorizationBinding?.mode === 'follow' ? account.authorizationOverrides : undefined;
        setAuthorization({...authorization,overrides:structuredClone(previous || emptyAuthorizationOverrides())});
        setError('');
      }
      return;
    }
    const matches = roles?.roles.filter(item => item.enabled && item.policy.nativeRole === authorization?.baseline.nativeRole) || [];
    if (matches.length === 1) chooseTemplate(matches[0].id);
    else setError(matches.length > 1 ? '同类型有多个角色，请从下方选择具体的角色模板' : '请从下方选择角色模板');
  }
  function independent() {
    if (permissionPending || authorization?.mode === 'independent') return;
    if (authorization) setModeBefore({ value: structuredClone(authorization), principal: structuredClone(principal) });
    const detached = authorization ? detachAuthorization(authorization) : { authorizationBinding: { mode: 'independent' as const, policy: { nativeRole: null, pages: [], rules: [] } }, authorizationOverrides: emptyAuthorizationOverrides() };
    if (detached.authorizationBinding.mode !== 'independent') return;
    setAuthorization({ mode: 'independent', baseline: detached.authorizationBinding.policy, overrides: detached.authorizationOverrides });
    changeRole(detached.authorizationBinding.policy.nativeRole || 'guest');
  }
  function validate() {
    if (account?.deleted) return '该授权已删除，不可通过编辑恢复';
    if (revisionError) return revisionError;
    if (templateConflict) return '角色模板已变化，请核对新权限后再保存';
    if (professional && (!specialties.length || sharedLogin)) return '请选择负责专业；该角色须使用人员账号';
    if (!personName.trim() || !account && !openId.trim() || scoped && !selectedBuildings.length) return '请选择人员及适用楼栋';
    if (external && !/^ou_[A-Za-z0-9_-]{1,124}$/.test(openId.trim())) return '请输入有效的飞书 Open ID';
    if (password && password.length < 8) return '新密码至少8个字符';
    if (account?.reactivationRequired && enabled && !confirmReactivation) return '复职账号须明确确认恢复登录';
    if (profileEditable && !authorization) return '请选择角色或自定义，并等待权限读取完成';
    if (authorization && (!validPersonalRules(authorization.baseline.rules) || !validPersonalRules(authorization.overrides.rules) || !validPagePaths(authorization.baseline.pages) || !validPagePaths(authorization.overrides.allowPages) || !validPagePaths(authorization.overrides.denyPages))) return '请检查页面、操作和范围配置';
    return '';
  }
  async function submit(deleted = false) {
    if (pending.current) return;
    if (deleted && (!account || account.deleted || backup)) return;
    const problem = deleted ? revisionError : validate(); if (problem) { setError(problem); return; }
    const body: Omit<AccountMutation, 'clientMutationId'> = deleted && account
      ? { expectedRevision: data.revision, id: account.id, kind: account.kind, name: account.name, role: account.role, building: account.building, buildings: account.buildings, specialties: account.specialties, enabled: false, deleted: true }
      : { expectedRevision: data.revision, ...(account ? { id: account.id } : {}), kind: local ? 'local' : 'feishu', name: personName.trim(), role, building: scoped ? selectedBuildings[0] : null, ...(scoped ? { buildings: selectedBuildings } : {}), enabled, deleted: false,
      ...(professional ? { specialties } : {}), ...(!local && openId ? { openId: openId.trim() } : {}), ...(local && password ? { password } : {}), ...(external ? { external: true } : {}),
      ...(profileEditable && authorization && binding ? { authorizationBinding: binding, authorizationOverrides: authorization.overrides } : {}), ...(confirmReactivation ? { confirmReactivation: true } : {}) };
    const signature = JSON.stringify(body); if (request.current?.signature !== signature) request.current = { signature, id: crypto.randomUUID() };
    pending.current = true; setBusy(true); setError('');
    try { const result = await saveAccount({ ...body, clientMutationId: request.current.id }); setPassword(''); onSaved(result, account?.id); }
    catch (failure) { setError((failure as Error).message); }
    finally { pending.current = false; setBusy(false); }
  }
  const follows = authorization?.mode === 'follow' && !customOnSave;
  const loginLabel = account ? accountLoginLabel(account) : external ? '外部飞书' : '飞书登录';
  const modeLabel = backup ? '固定角色' : permissionPending ? '权限读取中' :
    customOnSave ? '保存后转为自定义' : follows ? currentTemplate ? '跟随角色 · ' + currentTemplate.name : '跟随角色' :
    authorization ? '自定义权限' : '待选择授权方式';
  const lockedIdentity = !!account && !sharedLogin && !external && !!personName.trim();
  const identityFields = (
    <div className="grid min-w-0 gap-3 sm:grid-cols-2">
      {!local && <div className="min-w-0 space-y-1.5">
        <Label htmlFor="config-person">{external ? '飞书 Open ID' : '飞书人员'}</Label>
        {external ? <Input id="config-person" value={openId} disabled={!!account?.openId || busy} maxLength={127}
          placeholder="填写当前应用的 ou_ 开头 Open ID" onChange={event => setOpenId(event.target.value)} /> :
          <PersonPicker people={people} name={personName} locked={!!account} disabled={busy}
            onSelect={person => { setOpenId(person.openId); setName(person.name); }}
            onClear={() => { setOpenId(''); setName(''); }} />}
        {external && <p className="text-xs text-slate-500">Open ID 必须来自当前飞书应用。</p>}
      </div>}
      <div className="min-w-0 space-y-1.5">
        <Label htmlFor="config-account-name">{sharedLogin ? '密码登录名称' : '姓名'}</Label>
        <Input id="config-account-name" value={personName} maxLength={128} readOnly={personnelPassword || !local && !external}
          disabled={busy} onChange={event => { if (local || external) setName(event.target.value); }} required />
        {personnelPassword && <p className="text-xs text-slate-500">姓名、密码和在职状态由人员表维护。</p>}
      </div>
      {sharedLogin && <div className="min-w-0 space-y-1.5">
        <Label htmlFor="config-password">新访问密码</Label>
        <Input id="config-password" type="password" autoComplete="new-password" value={password} maxLength={256}
          onChange={event => setPassword(event.target.value)} disabled={busy}
          placeholder={account?.passwordConfigured && account.enabled && !account.deleted ? '留空保持现有密码' : '启用时设置新密码，至少8个字符'} />
        <p className="text-xs text-slate-500">修改后，该入口已登录会话失效。</p>
      </div>}
    </div>
  );
  function closeEditor() {
    if (pending.current) return;
    const initialEnabled=account?.permissionsRevoked ? account.guestLoginAllowed === true : account?.enabled ?? true;
    const changed = name !== (account?.name || '') || pickedOpenId !== (account?.openId || '') || !!password ||
      confirmReactivation || enabled !== initialEnabled || role !== (originalAuthorization.current?.baseline.nativeRole ?? account?.role ?? 'guest') ||
      JSON.stringify(selectedBuildings) !== JSON.stringify(account?.buildings || (account?.building ? [account.building] : [])) ||
      JSON.stringify(specialties) !== JSON.stringify(account?.specialties || []) ||
      JSON.stringify(authorization) !== JSON.stringify(originalAuthorization.current);
    if(changed) setDiscard(true);
    else onClose();
  }
  return <Sheet open onOpenChange={open=>{if(!open)closeEditor();}}>
    <SheetContent showCloseButton={false} className="configuration-editor h-[100dvh] w-full gap-0 overflow-hidden border-slate-200 bg-white p-0 text-slate-900 sm:max-w-[1050px]">
      <SheetHeader className="shrink-0 gap-1.5 border-b border-slate-200 bg-white px-4 py-3 sm:px-5">
        <div className="flex min-w-0 items-center gap-2.5">
          <span className="grid size-8 shrink-0 place-items-center rounded-lg bg-blue-50 text-blue-600">
            <ShieldCheck className="size-5" aria-hidden="true" />
          </span>
          <SheetTitle className="min-w-0 flex-1 text-base font-semibold text-slate-900 sm:text-lg">
            {account ? '编辑账号权限' : external ? '新增外部飞书授权' : '新增飞书授权'}
          </SheetTitle>
          <span className={account?.deleted || !enabled ? 'text-xs font-medium text-slate-500' :
            account?.permissionsRevoked || account?.reactivationRequired ? 'text-xs font-medium text-amber-700' : 'text-xs font-medium text-emerald-700'}>
            {account?.deleted ? '已删除' : !enabled ? '停用' : account?.reactivationRequired ? '待确认复职' : account?.permissionsRevoked ? '授权已收回' : '启用'}
          </span>
          <Button type="button" variant="ghost" size="icon-sm" aria-label="关闭" disabled={busy} onClick={closeEditor}>
            <X className="size-4" />
          </Button>
        </div>
        <SheetDescription className="sr-only">维护账号身份、权限和适用范围。</SheetDescription>
        <div className="flex min-w-0 items-center gap-2 text-xs sm:pl-[42px]">
          <span className="max-w-[40%] truncate text-sm font-semibold" title={personName}>{personName || '待填写姓名'}</span>
          <span className="shrink-0 text-slate-500">{loginLabel}</span>
          <span className={customOnSave ? 'truncate rounded bg-amber-50 px-2 py-1 text-amber-800' : 'truncate rounded bg-blue-50 px-2 py-1 text-blue-700'}
            title={modeLabel}>{modeLabel}</span>
        </div>
      </SheetHeader>
      <form className="flex min-h-0 flex-1 flex-col" onSubmit={event => { event.preventDefault(); void submit(); }}>
        <div className="min-h-0 flex-1 space-y-3 overflow-y-auto overscroll-contain px-4 py-3 sm:px-5">
          {requestContext && <section className="space-y-1 rounded-lg border border-blue-200 bg-blue-50 p-3 text-sm" aria-label="正在处理的权限申请">
            <p className="font-medium text-blue-900">{requestContext.applicantName}的权限申请</p>
            <p className="whitespace-pre-wrap break-words text-slate-700">{requestContext.reason}</p>
            <p className="text-xs text-slate-600">保存后返回原申请列表，再确认已授权。</p>
          </section>}
          {!lockedIdentity && identityFields}
          <section aria-label="授权方式和账号状态" className="space-y-2 rounded-lg border border-slate-200 bg-slate-50 p-3">
            <div className="grid min-w-0 items-end gap-3 md:grid-cols-[auto_minmax(0,1fr)_8rem]">
              {profileEditable ? <>
                <div className="min-w-0 space-y-1.5">
                  <p className="text-sm font-medium text-slate-700">授权方式</p>
                  <div className="flex items-stretch gap-1 rounded-lg border border-slate-200 bg-white p-[3px]">
                    <Button type="button" size="sm" aria-pressed={follows} variant={follows ? 'default' : 'ghost'}
                      className={follows ? 'flex-1 bg-blue-600 px-2.5 text-white' : 'flex-1 px-2.5 text-slate-700'}
                      disabled={busy || permissionPending} onClick={chooseMatchingTemplate}>跟随角色</Button>
                    <Button type="button" size="sm" aria-pressed={authorization?.mode === 'independent' || customOnSave}
                      variant={authorization?.mode === 'independent' || customOnSave ? 'default' : 'ghost'}
                      className="min-w-0 flex-1 shrink whitespace-normal px-2.5 py-1 text-slate-700 aria-pressed:bg-blue-600 aria-pressed:text-white sm:flex-auto"
                      disabled={busy || permissionPending || customOnSave || authorization?.baseline.nativeRole === 'admin'}
                      onClick={independent}>{customOnSave ? '自定义（保存后生效）' : authorization?.mode === 'follow' ? '转为自定义' : '自定义'}</Button>
                  </div>
                </div>
                <label className="min-w-0 space-y-1.5 text-sm font-medium text-slate-700">
                  <span className="block">选择角色</span>
                  <select className="config-select block w-full min-w-0 max-w-full font-normal" aria-label="选择角色模板"
                    value={authorization?.mode === 'follow' ? authorization.templateId : ''} disabled={busy || rolesLoading || permissionPending}
                    onChange={event => chooseTemplate(event.target.value)}>
                    <option value="">{rolesLoading ? '正在读取角色…' : '选择角色模板'}</option>
                    {roles?.roles.map(template => <option key={template.id} value={template.id} disabled={!selectableTemplate(template)}>
                      {templateOptionLabel(template, roles.roles)}
                    </option>)}
                  </select>
                </label>
              </> : <div className="min-w-0 space-y-1.5 md:col-span-2">
                <Label htmlFor="config-role">权限角色</Label>
                <select id="config-role" className="config-select w-full" value={role} disabled={backup || busy} onChange={event => changeRole(event.target.value as ManagedAccessRole)}>
                  {Object.entries(ROLE_LABELS).filter(([key]) => !['guest', 'professional_admin', 'professional_engineer'].includes(key) &&
                    (key !== 'site_member' || account?.siteMember || backup)).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
                </select>
              </div>}
              <div className="min-w-0 space-y-1.5">
                <Label htmlFor="config-enabled">账号状态</Label>
                <select id="config-enabled" className="config-select w-full" value={enabled ? 'enabled' : 'disabled'}
                  disabled={busy} onChange={event => setEnabled(event.target.value === 'enabled')}>
                  <option value="enabled">启用</option><option value="disabled">停用</option>
                </select>
              </div>
            </div>
            {profileEditable ? <>
              {customOnSave && <p role="status" className="rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-sm leading-5 text-amber-900">
                已增加角色以外的权限。保存后将转为自定义，保留现有权限，不再跟随角色更新。点击“跟随角色”可撤销本次个人权限修改。
              </p>}
              {follows && <p className="text-xs leading-5 text-slate-600">跟随角色更新。新增角色外权限会转为自定义。角色版本 {authorization.templateVersion}</p>}
              {authorization?.mode === 'independent' && <p className="text-xs leading-5 text-slate-600">保存当前权限，不再跟随角色后续更新。</p>}
              {templateConflict && <p role="alert" className="text-sm text-rose-700">模板已更新，草稿保留。
                <Button type="button" variant="link" className="h-auto whitespace-normal p-1 text-blue-700"
                  disabled={busy || !currentTemplate} onClick={() => currentTemplate && chooseTemplate(currentTemplate.id)}>接纳当前模板并保留个人例外</Button>
              </p>}
              {(rolesError || authorizationError) && <p role="alert" className="break-words text-sm text-rose-700">{rolesError || authorizationError}
                <Button type="button" variant="link" disabled={busy || authorizationLoading}
                  onClick={() => { onRefreshRoles?.(); setAuthorizationRetry(value => value + 1); }}>重新读取</Button>
              </p>}
              {authorizationLoading && <p role="status" className="text-sm text-slate-600">正在读取当前有效权限，已有身份资料保留…</p>}
            </> : <p className="text-xs text-slate-600">共享入口沿用固定角色，个人授权请使用本人账号。</p>}
            {(account?.permissionsRevoked || account?.reactivationRequired) && <label className="flex items-start gap-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-900">
              <input type="checkbox" className="mt-1 size-4 accent-blue-600" checked={confirmReactivation} disabled={busy}
                onChange={event => setConfirmReactivation(event.target.checked)} />
              <span>确认恢复业务授权<span className="block text-xs leading-5">此账号须重新核对身份及当前权限后恢复。</span></span>
            </label>}
            {scoped && <fieldset disabled={busy} className="min-w-0 border-t border-slate-200 pt-2">
              <legend className="mb-1 text-sm font-medium text-slate-700 sm:float-left sm:mb-0 sm:w-20 sm:leading-8">任职楼栋</legend>
              <div className="flex flex-wrap gap-1.5">{buildings.map(value => <label key={value}
                className="inline-flex min-h-8 cursor-pointer items-center gap-1.5 rounded-md border border-slate-200 bg-white px-2.5 text-sm text-slate-700 has-checked:border-blue-300 has-checked:bg-blue-50 has-checked:text-blue-800">
                <input type="checkbox" className="size-3.5 accent-blue-600" checked={selectedBuildings.includes(value)}
                  onChange={event => setSelectedBuildings(previous => buildings.filter(item => event.target.checked
                    ? [...previous, value].includes(item) : previous.filter(item => item !== value).includes(item)))} />{value}
              </label>)}</div>
            </fieldset>}
            {professional && <fieldset disabled={busy} className="min-w-0 border-t border-slate-200 pt-2">
              <legend className="mb-1 text-sm font-medium text-slate-700 sm:float-left sm:mb-0 sm:w-20 sm:leading-8">任职专业</legend>
              <div className="flex flex-wrap gap-1.5">{PROFESSIONAL_SPECIALTIES.map(value => <label key={value}
                className="inline-flex min-h-8 cursor-pointer items-center gap-1.5 rounded-md border border-slate-200 bg-white px-2.5 text-sm text-slate-700 has-checked:border-blue-300 has-checked:bg-blue-50 has-checked:text-blue-800">
                <input type="checkbox" className="size-3.5 accent-blue-600" checked={specialties.includes(value)}
                  onChange={event => setSpecialties(previous => event.target.checked ? [...previous, value] : previous.filter(item => item !== value))} />{value}
              </label>)}</div>
            </fieldset>}
          </section>
          {account?.deleted && <p role="status" className="text-sm text-rose-700">该授权已删除，不可通过编辑恢复。</p>}
          {modeBefore && authorization && <details className="min-w-0 space-y-2 rounded-lg border border-slate-200 px-3 py-2"
            onToggle={event => setComparisonOpen(event.currentTarget.open)}>
            <summary className="cursor-pointer text-sm font-medium text-blue-700">查看授权方式切换前后差异</summary>
            <p className="text-xs leading-5 text-slate-600">{modeBefore.value.mode === 'independent' && authorization.mode === 'follow'
              ? '原独立规则未带入新角色；如需额外授权，请在新角色下明确设置个人例外。'
              : '跟随角色切换保留个人例外，转为自定义保留切换前完整权限。'}</p>
            {comparisonOpen && <>
              <PermissionEditor label="切换前权限" value={modeBefore.value} principal={modeBefore.principal} readOnly />
              <PermissionEditor label="当前草稿权限" value={authorization} principal={principal} readOnly />
            </>}
          </details>}
          {(authorization || !profileEditable) && <PermissionEditor
            value={profileEditable ? authorization! : legacyPreview} principal={principal}
            initialPage={initialPage} initialModule={initialModule} requestedPermissions={requestContext?.permissions}
            onChange={setAuthorization} readOnly={!profileEditable || authorization?.baseline.nativeRole === 'admin'}
            disabled={busy || !!revisionError || !!templateConflict} />}
          {account && <section className="space-y-1 break-words rounded-lg border border-slate-200 px-3 py-2.5 text-sm leading-5 text-slate-700" aria-label="关联登录影响">
            <p className="font-medium text-slate-900">本次保存影响</p>
            <p>{account.name} · {accountLoginLabel(account)}：{!enabled ? '停用后结束当前登录。' : password ? '更换密码后须使用新密码登录。' : '只修改权限或范围时，已登录页面会自动更新，无需重新登录。'}</p>
            {linked.map(item => <p key={item.id}>{item.name} · {accountLoginLabel(item)}：权限与范围同步更新。</p>)}
            {!!linked.length && <p className="text-xs leading-5 text-slate-600">账号停用、删除仅作用于当前入口；确认复职会按已核验身份恢复关联入口。关联只按人员记录身份，不按姓名。</p>}
            {!linked.length && <p className="text-xs leading-5 text-slate-500">没有符合同步条件的关联登录入口。</p>}
            {lockedIdentity && <details className="mt-2 space-y-2 border-t border-slate-200 pt-2">
              <summary className="cursor-pointer text-sm text-slate-600">账号资料</summary>
              {identityFields}
            </details>}
          </section>}
        </div>
        {(revisionError || error) && <div role="alert" className="flex max-h-[22dvh] shrink-0 items-start gap-2 overflow-y-auto border-t border-rose-200 bg-rose-50 px-4 py-2 text-sm text-rose-800 sm:px-5">
          <CircleAlert className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
          <div className="min-w-0 flex-1 break-words">{revisionError || error}
            {!revisionError && <Button type="button" variant="link" className="min-h-0 px-2 py-0 text-blue-700" disabled={busy}
              onClick={() => window.dispatchEvent(new Event('configuration-refresh-request'))}>刷新配置</Button>}
          </div>
        </div>}
        <footer className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-t border-slate-200 bg-white px-3 pt-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] sm:px-5">
          <div>{account && !account.deleted && !backup &&
            <Button type="button" variant="ghost" className="gap-1.5 text-rose-700 hover:bg-rose-50 hover:text-rose-800 has-[>svg]:px-2"
              disabled={busy || !!revisionError} onClick={() => setConfirmDelete(true)}><Trash2 className="size-4" aria-hidden="true" />删除授权</Button>}</div>
          <div className="flex items-center gap-2">
            <Button type="button" variant="outline" disabled={busy} onClick={closeEditor}>取消</Button>
            <Button type="submit" className="min-w-20 bg-blue-600 text-white hover:bg-blue-700 sm:min-w-24"
              disabled={busy || !!account?.deleted || permissionPending || !!revisionError || !!templateConflict}>
              {busy ? <Loader2 className="size-4 animate-spin" /> : <Save className="size-4" aria-hidden="true" />}
              {busy ? '保存中…' : '保存'}
            </Button>
          </div>
        </footer>
      </form>
      <DiscardPermissionDraft open={discard} onResume={()=>setDiscard(false)} onDiscard={onClose} />
      <AlertDialog open={confirmDelete} onOpenChange={setConfirmDelete}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>删除授权</AlertDialogTitle>
            <AlertDialogDescription className="break-words">删除“{account?.name}”的授权后，旧登录失效，已有业务单据仍保留原处理记录。未保存的修改不会提交。</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>取消</AlertDialogCancel>
            <AlertDialogAction className="bg-rose-600 text-white hover:bg-rose-700" disabled={busy || !!revisionError} onClick={() => void submit(true)}>确认删除</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </SheetContent>
  </Sheet>;
}
