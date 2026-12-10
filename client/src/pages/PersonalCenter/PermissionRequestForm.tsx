import { useEffect, useMemo, useRef, useState } from 'react';
import { Loader2, Plus, X } from 'lucide-react';
import { BUILDING_ADMIN_BUILDINGS, type BuildingAdminBuilding } from '@shared/access-control.interface';
import { BUSINESS_ACTION_LABELS, type BusinessAction } from '@shared/business-permissions';
import { PROFESSIONAL_SPECIALTIES, type ProfessionalSpecialty } from '@shared/professional-access';
import { permissionRequestEntryWarnings, type PersonnelPermissionRequest, type RequestedPermission } from '@shared/personnel-permission-request.interface';
import { createPermissionRequest, type PersonalPermissionCatalog } from '@/api/personal-access';
import { createPersonalMutationIdentity } from '@/access/personal-password.logic';
import { Button } from '@/components/ui/button';
import { addRequestedPermission, administratorNoticeText, alreadyOwnsPermission, personalActionCoverage, personalReadablePages, permissionRequestLabel, requestablePermissionPages, type PersonalPermissionPrincipal } from './permission-request.logic';

export interface PermissionRequestPrefill { key: number; permission: RequestedPermission }

export function PermissionRequestForm({ catalog, onSubmitted, principal, suggestedScopes, prefill }: { catalog: PersonalPermissionCatalog; onSubmitted: (request: PersonnelPermissionRequest) => void; principal?: PersonalPermissionPrincipal; suggestedScopes?: { buildings: BuildingAdminBuilding[]; specialties: ProfessionalSpecialty[] }; prefill?: PermissionRequestPrefill }) {
  const pages = useMemo(() => requestablePermissionPages(catalog), [catalog]);
  const [query, setQuery] = useState('');
  const visiblePages = useMemo(() => requestablePermissionPages(catalog, query), [catalog, query]);
  const [path, setPath] = useState(pages[0]?.path || ''), [kind, setKind] = useState('page'), [moduleId, setModuleId] = useState(''), [action, setAction] = useState<BusinessAction>('read');
  const [buildings, setBuildings] = useState<BuildingAdminBuilding[] | null>(() => [...(suggestedScopes?.buildings || [])]), [specialties, setSpecialties] = useState<ProfessionalSpecialty[] | null>(() => [...(suggestedScopes?.specialties || [])]);
  const [permissions, setPermissions] = useState<RequestedPermission[]>([]), [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false), [error, setError] = useState(''), [success, setSuccess] = useState('');
  const pending = useRef(false), identity = useRef(createPersonalMutationIdentity()), alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; identity.current.clear(); }; }, []);
  const selectedPage = visiblePages.find(page => page.path === path) || visiblePages[0];
  const selectedKind = kind === 'action' && selectedPage?.kind !== 'external' && selectedPage?.modules.length ? 'action' : 'page';
  const selectedModule = selectedPage?.modules.find(module => module.id === moduleId) || selectedPage?.modules[0];
  const selectedAction = selectedModule?.actions.find(value => value === action) || selectedModule?.actions[0];
  const ownedCoverage = useMemo(() => principal && selectedModule && selectedAction ? personalActionCoverage(principal, selectedModule.id, selectedAction, selectedModule.scoped) : null, [principal, selectedModule, selectedAction]);
  const ownsPage = principal && selectedPage ? personalReadablePages(principal).includes(selectedPage.path) : false;
  const warnings = useMemo(() => principal && permissions.length ? permissionRequestEntryWarnings(principal, permissions, true, principal.pagePaths) : [], [principal, permissions]);
  function resetScope() { setBuildings([...(suggestedScopes?.buildings || [])]); setSpecialties([...(suggestedScopes?.specialties || [])]); }
  useEffect(() => {
    if (!prefill) return;
    const permission = prefill.permission;
    const page = permission.kind === 'page' ? pages.find(item => item.path === permission.path) : pages.find(item => item.modules.some(module => module.id === permission.module));
    if (!page) return;
    setPath(page.path); setQuery(''); setKind(permission.kind); setError(''); setSuccess('');
    if (permission.kind === 'action') { setModuleId(permission.module); setAction(permission.action); }
    else { setModuleId(''); setAction('read'); }
    resetScope();
    // A deliberate new shortcut selects fields without discarding an existing draft.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [prefill?.key]);
  function add() {
    setError(''); setSuccess('');
    if (!selectedPage) return;
    if (selectedKind === 'action' && (!selectedModule || !selectedAction)) { setError('请选择一个实际功能'); return; }
    if (selectedKind === 'action' && selectedModule?.scoped && (buildings?.length === 0 || specialties?.length === 0)) { setError('请至少选择一个楼栋和专业，或选择全部范围'); return; }
    const next: RequestedPermission = selectedKind === 'page' ? { kind: 'page', path: selectedPage.path } : {
      kind: 'action', module: selectedModule!.id, action: selectedAction!,
      buildings: selectedModule!.scoped ? buildings : null, specialties: selectedModule!.scoped ? specialties : null,
    };
    if (principal && alreadyOwnsPermission(principal, next)) { setError('此项所选范围已具备权限，无需重复申请。'); return; }
    try { const updated = addRequestedPermission(permissions, next); if (updated === permissions) setError('这项权限已添加'); else setPermissions(updated); }
    catch (failure) { setError((failure as Error).message); }
  }
  async function submit() {
    if (pending.current) return;
    if (!permissions.length || !reason.trim()) { setError(!permissions.length ? '请先添加需要申请的权限' : '请填写申请理由'); return; }
    const body = { permissions, reason: reason.trim() };
    pending.current = true; setBusy(true); setError(''); setSuccess('');
    try {
      const result = await createPermissionRequest({ ...body, clientMutationId: identity.current.forPayload(body) });
      if (!alive.current) return;
      onSubmitted(result); setPermissions([]); setReason(''); identity.current.clear();
      const receipt = result.status === 'approved' ? '此申请已授权，请刷新权限查看最新结果。' : result.status === 'rejected' ? '此申请已被驳回，请在申请记录查看审核意见。' : result.status === 'cancelled' ? '此申请已撤回，请在申请记录查看。' : `申请已登记，等待管理员审核。${administratorNoticeText(result.administratorNotice)}`;
      setSuccess([receipt, ...(result.entryWarnings || [])].join(' '));
    } catch (failure) { if (alive.current) setError((failure as Error).message); }
    finally { pending.current = false; if (alive.current) setBusy(false); }
  }
  return <section className="min-w-0 space-y-4">
    <div><h2 className="text-lg font-semibold">全部可申请权限</h2><p className="mt-1 text-sm leading-6 text-muted-foreground">从平台完整目录选择需要的页面或操作，不受当前角色限制。系统管理员专用能力不在申请范围内。</p></div>
    <fieldset disabled={busy} className="space-y-4 rounded-lg border bg-muted/20 p-4">
      <label className="grid gap-2 text-sm"><span>搜索全部可申请权限</span><input className="config-select min-w-0 w-full" value={query} onChange={event => { setQuery(event.target.value); setModuleId(''); setAction('read'); resetScope(); }} placeholder="搜索页面、功能或操作，如采购、出库、导出" /></label>
      <p className="text-xs text-muted-foreground">{query.trim() ? `找到 ${visiblePages.length} / ${pages.length} 个页面` : `共 ${pages.length} 个可申请页面`}；已拥有的权限仅作提示，不会限制目录或可选范围。</p>
      {!visiblePages.length && <p role="status" className="rounded-md border bg-background p-3 text-sm text-muted-foreground">没有匹配的页面或功能，请换个关键词。</p>}
      <div className="grid gap-4 md:grid-cols-2"><label className="grid gap-2 text-sm"><span>页面</span><select className="config-select min-w-0 w-full" value={selectedPage?.path || ''} onChange={event => { setPath(event.target.value); setModuleId(''); setAction('read'); resetScope(); }}>{visiblePages.map(page => <option key={page.path} value={page.path}>{page.label}</option>)}</select></label>
        <label className="grid gap-2 text-sm"><span>申请内容</span><select className="config-select min-w-0 w-full" value={selectedKind} onChange={event => setKind(event.target.value)}><option value="page">{selectedPage?.kind === 'external' ? '本平台入口' : '页面查看'}</option><option value="action" disabled={selectedPage?.kind === 'external' || !selectedPage?.modules.length}>具体功能操作</option></select></label></div>
      {selectedKind === 'page' && <p className="text-xs leading-5 text-muted-foreground">{selectedPage?.kind === 'external' ? '仅申请该外链在本平台的入口，不改变外部系统内部权限。' : '页面查看沿用现有数据范围，不会自动开放全部楼栋或专业。需要其他范围时，请另加“具体功能操作”中的查看权限并选择范围。'}</p>}
      {principal && selectedPage && <div className="rounded-md border bg-background p-3 text-sm" role="status"><p className="font-medium">当前已拥有的权限</p>{selectedKind === 'page' ? <p className="mt-1 text-muted-foreground">{ownsPage ? '此页面已经可以查看，无需重复申请。' : '此页面尚未开放查看。'}</p> : <div className="mt-1 space-y-1 text-muted-foreground">{ownedCoverage?.allowed ? <><p>{ownedCoverage.allowed === ownedCoverage.total ? '该操作已开放全部适用范围。' : '该操作仅开放以下范围：'}</p>{ownedCoverage.ranges.map(range => <p key={range}>{range}</p>)}</> : <p>尚未获得此操作权限。</p>}</div>}</div>}
      {selectedKind === 'action' && selectedModule && <><div className="grid gap-4 md:grid-cols-2"><label className="grid gap-2 text-sm"><span>功能</span><select className="config-select min-w-0 w-full" value={selectedModule.id} onChange={event => { setModuleId(event.target.value); setAction('read'); resetScope(); }}>{selectedPage?.modules.map(module => <option key={module.id} value={module.id}>{module.label}</option>)}</select></label>
        <label className="grid gap-2 text-sm"><span>操作</span><select className="config-select min-w-0 w-full" value={selectedAction} onChange={event => setAction(event.target.value as BusinessAction)}>{selectedModule.actions.map(value => <option key={value} value={value}>{BUSINESS_ACTION_LABELS[value]}</option>)}</select></label></div>
        {selectedModule.scoped && <div className="grid gap-4 md:grid-cols-2"><ScopeSelection title="楼栋范围" options={BUILDING_ADMIN_BUILDINGS} value={buildings} onChange={setBuildings} /><ScopeSelection title="专业范围" options={PROFESSIONAL_SPECIALTIES} value={specialties} onChange={setSpecialties} /></div>}
        {selectedModule.scoped && <p className="text-xs leading-5 text-muted-foreground">任职范围只是建议，可按工作需要选择其他楼栋或专业；没有建议时须自行选择。“全部”表示明确申请全部范围。</p>}
        <p className="text-xs leading-5 text-muted-foreground">操作申请不会自动添加查看权限。需要在页面办理时，请同时申请对应功能的「查看」并选定必要范围。审批和办理仍受本人职责、单据状态限制。</p>
      </>}
      <Button type="button" variant="outline" onClick={add} disabled={!selectedPage || permissions.length >= 20}><Plus className="size-4" />添加申请项</Button>
    </fieldset>
    {!!permissions.length && <ul className="divide-y rounded-lg border">{permissions.map((permission, index) => <li key={JSON.stringify(permission)} className="flex items-center justify-between gap-3 p-3 text-sm"><span className="min-w-0 break-words">{permissionRequestLabel(permission, catalog)}</span><Button type="button" variant="ghost" size="icon" disabled={busy} className="shrink-0" aria-label={`移除第 ${index + 1} 项权限`} onClick={() => setPermissions(current => current.filter((_, at) => at !== index))}><X className="size-4" /></Button></li>)}</ul>}
    {!!warnings.length && <div role="status" className="space-y-1 rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-amber-900">{warnings.map(warning => <p key={warning}>{warning}</p>)}</div>}
    <form className="space-y-4" onSubmit={event => { event.preventDefault(); void submit(); }}>
      <label className="grid gap-2 text-sm"><span>申请理由 <span className="text-destructive">*</span></span><textarea className="config-select min-h-24 w-full resize-y" value={reason} onChange={event => setReason(event.target.value)} maxLength={500} disabled={busy} placeholder="说明需要这些权限的工作内容（最多 500 字）" /></label>
      {error && <p role="alert" className="rounded-lg border border-destructive/20 bg-destructive/5 p-3 text-sm text-destructive">{error}</p>}
      {busy && <p role="status" className="rounded-lg border bg-muted/30 p-3 text-sm">正在同步申请，请保留当前页面。确认后可在申请记录查看进度。</p>}
      {success && <p role="status" className="rounded-lg border bg-primary/5 p-3 text-sm text-primary">{success}</p>}
      <div className="flex flex-wrap items-center justify-between gap-3"><span className="text-xs text-muted-foreground">已添加 {permissions.length} / 20 项</span><Button type="submit" disabled={busy} aria-busy={busy}>{busy && <Loader2 className="size-4 animate-spin" />}{busy ? '正在提交…' : '提交申请'}</Button></div>
    </form>
  </section>;
}

function ScopeSelection<T extends string>({ title, options, value, onChange }: { title: string; options: readonly T[]; value: T[] | null; onChange: (value: T[] | null) => void }) {
  return <fieldset className="space-y-2 text-sm"><legend className="mb-2 font-medium">{title}</legend><label className="flex min-h-9 items-center gap-2"><input type="checkbox" checked={value === null} onChange={event => onChange(event.target.checked ? null : [])} />全部{title.slice(0, 2)}</label>
    {value !== null && <div className="flex flex-wrap gap-x-4 gap-y-2">{options.map(option => <label key={option} className="flex min-h-9 items-center gap-2"><input type="checkbox" checked={value.includes(option)} onChange={event => onChange(options.filter(item => item === option ? event.target.checked : value.includes(item)))} />{option}</label>)}</div>}</fieldset>;
}
