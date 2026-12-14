import { useEffect, useMemo, useRef, useState } from 'react';
import { PermissionNavigation, PermissionSearch } from './PermissionNavigation';
import { ShieldCheck } from 'lucide-react';
import type { AccessPrincipal } from '@shared/access-control.interface';
import { BUILDING_ADMIN_BUILDINGS } from '@shared/access-control.interface';
import { PROFESSIONAL_SPECIALTIES } from '@shared/professional-access';
import { BUSINESS_ACTION_LABELS, businessModuleDefinition, personalPermissionPagePaths, type BusinessAction, type BusinessModule } from '@shared/business-permissions';
import type { RequestedPermission } from '@shared/personnel-permission-request.interface';
import type { EffectiveAuthorization } from '@shared/authorization-profile';
import { createPermissionCatalog } from '@shared/permission-catalog';
import { canReadPage } from '@shared/page-access';
import { IMMERSIVE_SANDBOX_PAGE } from '@shared/immersive-sandbox';
import { ATTENDANCE_CORRECTION_PATH } from '@/navigation/attendance-correction-route';
import { createOnlyApplicationPath } from '@/access/create-only-applications';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { authorizationModuleState, authorizationPageMode, editAuthorizationAction, editAuthorizationPage, editAuthorizationScope } from './authorization-editing';
import { personalPermissionMode, type PersonalPermissionMode } from './personal-permission-editing';
import { RequestedPermissionSummary } from './RequestedPermissionSummary';

type CatalogModule = { id: BusinessModule; label: string; scoped: boolean; actions: readonly BusinessAction[]; conditions?: readonly string[] };
export interface PermissionEditorProps {
  value: EffectiveAuthorization;
  principal: AccessPrincipal;
  onChange?: (value: EffectiveAuthorization) => void;
  template?: boolean;
  readOnly?: boolean;
  disabled?: boolean;
  label?: string;
  catalog?: ReturnType<typeof createPermissionCatalog>;
  initialPage?: string;
  initialModule?: BusinessModule;
  requestedPermissions?: RequestedPermission[];
}
const defaultCatalog = createPermissionCatalog();

export function PermissionEditor({ value, principal, onChange, template = false, readOnly = false, disabled = false, label = '权限配置', catalog = defaultCatalog, initialPage, initialModule, requestedPermissions }: PermissionEditorProps) {
  const firstRequest = requestedPermissions?.[0];
  const requestedModule = initialModule || (firstRequest?.kind === 'action' ? firstRequest.module : undefined);
  const requestedPath = initialPage || (initialModule ? businessModuleDefinition(initialModule).page : firstRequest ? firstRequest.kind === 'page' ? firstRequest.path : businessModuleDefinition(firstRequest.module).page : '');
  const [query, setQuery] = useState(''), [path, setPath] = useState(()=>{
    if (requestedPath) return requestedPath;
    const prior = value.overrides.rules[0]?.module;
    const assigned = prior || (principal.role === 'inventory_admin' ? 'inventory' :
      principal.role === 'purchase_admin' || principal.role === 'purchase_applicant' ? 'purchase' : undefined);
    return (assigned && catalog.pages.find(page=>page.modules.some(module=>module.id===assigned))?.path)
      || catalog.pages.find(page=>page.kind==='business' && page.modules.length && value.baseline.pages.includes(page.path))?.path
      || catalog.pages[0]?.path || '';
  });
  const [focusedModule, setFocusedModule] = useState<BusinessModule | undefined>(requestedModule);
  const container = useRef<HTMLElement>(null);
  useEffect(() => { if (requestedPath) { setPath(requestedPath); setQuery(''); } setFocusedModule(requestedModule); }, [requestedPath, requestedModule]);
  const [error, setError] = useState('');
  const actor = useMemo(() => ({ ...principal, effectiveAuthorization: value }), [principal, value]);
  const pages = useMemo(() => personalPermissionPagePaths(actor, value.baseline.pages), [actor, value.baseline.pages]);
  const visible = useMemo(() => catalog.pages.filter(page => !query.trim() || `${page.label} ${page.modules.map(module => module.label).join(' ')}`.includes(query.trim())), [query, catalog]);
  const selected = visible.find(page => page.path === path) || visible[0];
  // A role template has no assigned employee. Use the same building/specialty grid
  // as its action rows to avoid treating an empty assignment as an explicit block.
  const previewByScope = template && !!selected?.modules.some(module=>module.scoped);
  const templateEntry = useMemo(()=>previewByScope && selected?.modules.some(module=>
    authorizationModuleState(value, principal, module.id, true).actions.some(item=>
      (item.action==='read' || module.id==='file_publication' && item.action==='create') && item.points.some(point=>point.allowed))),
    [selected,previewByScope,value,principal]);
  const pageAvailable = !!selected && !value.overrides.denyPages.includes(selected.path) &&
    (canReadPage(actor.role,selected.path,pages) || !!templateEntry);
  const rail = useMemo(()=>visible.map(page=>({id:page.path,path:page.path,label:page.label})),[visible]);
  const moduleBody = useRef<HTMLDivElement>(null);
  function selectPage(next:string) {
    setPath(next);
    setFocusedModule(undefined);
    setError('');
    if (moduleBody.current) moduleBody.current.scrollTop=0;
  }
  const inherited = !template && value.mode === 'follow';
  const defaultEntry = selected?.path === IMMERSIVE_SANDBOX_PAGE ? '符合条件的账号登录后默认可浏览与运行仿真，上传和删除仍由管理员办理。'
    : selected?.path === ATTENDANCE_CORRECTION_PATH ? '符合条件的实名账号默认可办本人补卡，仍须绑定考勤账号，审批按单据授权。' : '';
  const pageMode = selected && authorizationPageMode(value, selected.path);
  const pageHasDefault = !template && !!defaultEntry;
  const locked = disabled || readOnly || !onChange;
  const change = (next: EffectiveAuthorization) => { setError(''); onChange?.(next); };
  const conditions = [...new Set(selected?.modules.flatMap(module => module.conditions || []) || [])];
  function locate(permission: RequestedPermission) { setQuery(''); setPath(permission.kind === 'page' ? permission.path : businessModuleDefinition(permission.module).page); setFocusedModule(permission.kind === 'action' ? permission.module : undefined); }
  useEffect(() => { if (focusedModule && selected && selected.modules.length>1) container.current?.querySelector(`[data-permission-module="${focusedModule}"]`)?.scrollIntoView({ block: 'nearest' }); }, [focusedModule, selected?.path]);
  return <section ref={container} className="permission-editor min-w-0 space-y-3" aria-label={label}>
    <div className="flex flex-wrap items-center justify-between gap-2"><h3 className="flex items-center gap-2 font-medium"><ShieldCheck className="size-4 text-primary" />{label}</h3><Badge variant="outline">{template ? '按角色和任职范围预览' : '可查看 '+pages.length+' 页'}</Badge></div>
    {!!requestedPermissions?.length && <RequestedPermissionSummary permissions={requestedPermissions} principal={actor} onLocate={locate} />}
    <div className="permission-layout">
      <div className="permission-sidebar">
        <div className="permission-search"><PermissionSearch label={label+'搜索'} value={query} onChange={text=>{setQuery(text);setFocusedModule(undefined);setError('');}} placeholder="搜索页面或功能"/></div>
        <PermissionNavigation items={rail} selected={selected?.path || ''} onSelect={selectPage} label={label+'功能列表'} />
        {selected && <select className="config-select permission-mobile" aria-label={label+'页面'} value={selected.path} onChange={event=>selectPage(event.target.value)}>
          {visible.map(page=><option key={page.path} value={page.path}>{page.label}</option>)}
        </select>}
      </div>
      <div ref={moduleBody} className="permission-detail">
      {selected ? <>
      <div className="permission-detail-heading"><span>{selected.label} · {defaultEntry ? '页面配置' : '页面入口'}</span><Badge variant={pageAvailable ? 'secondary' : 'outline'}>{defaultEntry ? pageMode === 'deny' ? '明确限制' : pageAvailable ? '配置已允许' : '未单独配置' : pageAvailable ? previewByScope ? '按任职范围开放' : '可进入' : '不可进入'}</Badge></div>
      {defaultEntry && <p className="text-xs leading-5 text-muted-foreground">{defaultEntry} 个人明确限制优先。</p>}
      {selected.kind === 'business' && value.overrides.denyPages.includes(selected.path) && <div className="rounded-lg border border-destructive/30 p-3 text-sm"><p>整页限制会覆盖此页的查看和操作，即使下面选了“允许”也不会生效。</p>{!readOnly && <Button type="button" variant="link" disabled={locked} onClick={() => change({ ...value, overrides: { ...value.overrides, denyPages: value.overrides.denyPages.filter(item => item !== selected.path) } })}>改为按功能配置</Button>}</div>}
      {selected.kind === 'business' && value.overrides.allowPages.includes(selected.path) && <p className="text-xs text-muted-foreground">此页面保留原有读取增补，当前可在下面逐项调整查看权限。</p>}
      {!!conditions.length && <div className="space-y-1 rounded-lg bg-muted/40 p-3 text-xs leading-5 text-muted-foreground" aria-label="办理条件">{conditions.map(condition => <p key={condition}>{condition}</p>)}</div>}
      {selected.kind === 'business' && selected.modules.length > 1 && <div className="flex flex-wrap gap-1.5" aria-label="页内快速定位">
        {selected.modules.map(item=><button key={item.id} type="button" className="rounded-md border bg-white px-2.5 py-1.5 text-xs text-slate-700 hover:text-primary aria-pressed:bg-blue-50 aria-pressed:text-primary"
          aria-pressed={focusedModule===item.id} onClick={()=>{
            setFocusedModule(item.id);
            container.current?.querySelector('[data-permission-module="'+item.id+'"]')?.scrollIntoView({block:'nearest'});
          }}>{item.label}</button>)}
      </div>}
      {selected.kind === 'business' && selected.modules.length ? selected.modules.map(module => <ModulePermissions key={`${selected.path}:${module.id}`} module={module} pageAvailable={pageAvailable} focused={module.id === focusedModule} value={value} principal={actor} template={template} inherited={inherited} locked={locked} readOnly={readOnly} onChange={change} onError={setError} />) : <div className="space-y-2 rounded-lg border p-3">
        <p className="text-sm font-medium">页面读取</p>
        {readOnly ? <p className="text-sm text-muted-foreground">{defaultEntry ? pageMode === 'deny' ? '明确限制' : pageAvailable ? '配置已允许' : '由登录身份判定默认入口' : pages.includes(selected.path) ? '允许' : '限制'}</p> : <ModeSelect label={`${selected.label}读取权限`} inherited={inherited || pageHasDefault} inheritLabel={pageHasDefault ? '按默认入口及角色' : undefined} disabled={locked} value={inherited || pageHasDefault ? pageMode || 'inherit' : pages.includes(selected.path) ? 'allow' : 'deny'} onChange={mode => change(editAuthorizationPage(value, template, selected.path, mode))} />}
      </div>}
      <p className="text-xs leading-5 text-muted-foreground">{readOnly ? '此处展示当前配置结果。' : template ? '角色权限影响其跟随人员，核对后保存。' : inherited ? '个人限制优先。新增角色外权限时，保存后自动转为自定义。' : '自定义权限不跟随角色后续变更。修改在保存后生效。'}</p>
    </> : <p className="rounded-lg border p-5 text-sm text-muted-foreground">没有匹配的页面或功能</p>}
      </div>
    </div>
    {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
  </section>;
}

function ModeSelect({ label, value, onChange, disabled, inherited, inheritLabel = '继承角色' }: { label: string; value: PersonalPermissionMode | 'mixed'; onChange: (mode: PersonalPermissionMode) => void; disabled: boolean; inherited: boolean; inheritLabel?: string }) {
  return <select aria-label={label} className="config-select min-w-0 w-full" value={value} disabled={disabled} onChange={event => onChange(event.target.value as PersonalPermissionMode)}>{inherited && <option value="inherit">{inheritLabel}</option>}<option value="allow">允许</option><option value="deny">限制</option><option value="mixed" disabled>所选范围配置不同</option></select>;
}

function ModulePermissions({ module, pageAvailable, focused = false, value, principal, template, inherited, locked, readOnly, onChange, onError }: {
  module: CatalogModule; pageAvailable: boolean; value: EffectiveAuthorization; principal: AccessPrincipal; template: boolean; inherited: boolean; locked: boolean; readOnly: boolean;
  focused?: boolean;
  onChange: (value: EffectiveAuthorization) => void; onError: (message: string) => void;
}) {
  const state = useMemo(() => authorizationModuleState(value, principal, module.id, template), [value, principal, module.id, template]);
  const { buildings, specialties } = state.scope;
  const scope = { module: module.id, buildings: module.scoped ? buildings : null, specialties: module.scoped ? specialties : null };
  const validScope = !module.scoped || buildings?.length !== 0 && specialties?.length !== 0;
  const readPoints = state.actions.find(item => item.action === 'read')?.points;
  const directPath = createOnlyApplicationPath(module.id);
  const hasCreateEntry = !!directPath || module.id==='file_publication';
  const actionWithoutEntry = state.actions.some(item => item.action !== 'read' && !(item.action === 'create' && hasCreateEntry) && item.points.some(point => point.allowed &&
    (!pageAvailable || readPoints?.some(read => read.building === point.building && read.specialty === point.specialty && !read.allowed))));
  const actions = useMemo(() => state.actions.map(({ action, points }) => {
    const decisions = points.filter(point => readOnly || !module.scoped ||
      (!buildings || !!point.building && buildings.includes(point.building)) && (!specialties || !!point.specialty && specialties.includes(point.specialty)));
    const allowed = decisions.filter(decision => decision.allowed).length;
    const state: 'none' | 'allow' | 'mixed' | 'deny' = !decisions.length ? 'none' : allowed === decisions.length ? 'allow' : allowed ? 'mixed' : 'deny';
    const origins = new Set(decisions.map(decision => decision.source));
    const labels = [];
    if (origins.has('role')) labels.push(template ? '角色设置' : inherited ? '来自角色' : '自定义基线');
    if (origins.has('allow')) labels.push('明确允许');
    if (origins.has('deny')) labels.push(allowed ? '部分明确限制' : '明确限制');
    if (origins.has('none')) labels.push(allowed ? '其余未授权' : '未授权');
    const sources = labels.join(' · ');
    const groups = new Map<string, { buildings: string[]; specialties: string[] }>();
    for (const building of BUILDING_ADMIN_BUILDINGS) {
      const permitted = PROFESSIONAL_SPECIALTIES.filter(specialty => decisions.some(point => point.allowed && point.building === building && point.specialty === specialty));
      if (!permitted.length) continue;
      const key = permitted.join('、'), group = groups.get(key) || { buildings: [], specialties: permitted };
      group.buildings.push(building); groups.set(key, group);
    }
    const ranges = [...groups.values()].map(group => `${group.buildings.length === BUILDING_ADMIN_BUILDINGS.length ? '全部楼栋' : group.buildings.join('、')} · ${group.specialties.length === PROFESSIONAL_SPECIALTIES.length ? '全部专业' : group.specialties.join('、')}`);
    return { action, state, sources, ranges };
  }), [state.actions, module.scoped, buildings, specialties, readOnly]);
  const limitedNotify = !template && ['inventory','contracts','purchase'].includes(module.id) &&
    state.actions.some(item=>item.action==='notify' && item.points.some(point=>point.allowed) && item.points.some(point=>!point.allowed));
  const commonRanges = actions.length > 1 && actions.every(action => JSON.stringify(action.ranges) === JSON.stringify(actions[0].ranges)) ? actions[0].ranges : undefined;
  function changeScope(next: typeof scope) {
    try { onChange(editAuthorizationScope(value, template, next)); }
    catch (failure) { onError((failure as Error).message); }
  }
  return <fieldset data-permission-module={module.id} className={`min-w-0 space-y-3 rounded-lg border bg-card p-3${focused ? ' border-primary ring-1 ring-primary/20' : ''}`}>
    <legend className="px-1 text-sm font-medium">{module.label}</legend>
    {actionWithoutEntry && <p role="status" className="rounded-md border border-amber-300 bg-amber-50 p-2 text-xs leading-5 text-amber-950">{pageAvailable ? '部分已允许的操作没有同范围的查看权限，可能无法从列表找到对应数据。' : '操作已允许，但主页面未开放，无法从列表进入。'} 如需使用页面办理，请同时配置相应的查看权限。系统不会自动增加权限。</p>}
    {!pageAvailable && directPath && state.actions.some(item => item.action === 'create' && item.points.some(point => point.allowed)) && <p className="text-xs leading-5 text-muted-foreground">可从独立申请入口提交本人申请，无需开放主页面。</p>}
    {module.scoped && !readOnly && <div className="permission-scope-grid"><Scope label={`${module.label}楼栋范围`} options={BUILDING_ADMIN_BUILDINGS} selected={buildings} onChange={buildings => changeScope({ ...scope, buildings })} disabled={locked} /><Scope label={`${module.label}专业范围`} options={PROFESSIONAL_SPECIALTIES} selected={specialties} onChange={specialties => changeScope({ ...scope, specialties })} disabled={locked} /></div>}
    {module.scoped && !readOnly && <p className="text-xs text-muted-foreground">“全部”表示不额外限制范围。每项操作的实际生效范围见下方。</p>}
    {module.scoped && template && <p className="text-xs text-muted-foreground">系统角色按所选任职范围预览，具体人员仍受其任职范围约束。</p>}
    {limitedNotify && <p className="text-xs leading-5 text-amber-800">手动通知仅授予了部分范围，暂不能向全基地发送通知。</p>}
    {module.scoped && commonRanges && <div className="space-y-1 text-xs text-muted-foreground" aria-label={`${module.label}共同生效范围`}><p className="font-medium">以下操作共同生效范围</p>{commonRanges.length ? commonRanges.map(range => <p key={range}>{range}</p>) : <p>无可用楼栋及专业</p>}</div>}
    <div className="permission-actions" data-readonly={readOnly}>
      <div className="permission-action-labels" aria-hidden><span>操作</span><span>生效情况与范围</span>{!readOnly && <span>权限设置</span>}</div>
      {actions.map(({ action, state, sources, ranges }) => <div key={action} className="permission-action">
        <span className="permission-action-name">{BUSINESS_ACTION_LABELS[action]}</span>
        <div className="permission-effective">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <span className="permission-state" data-state={state}>{!validScope && !readOnly ? '请选择范围' : state === 'allow' ? '允许' : state === 'mixed' ? '部分允许' : '限制'}</span>
            <span className="text-xs text-slate-500">{sources}</span>
          </div>
          {module.scoped && !commonRanges && <div className="mt-1 space-y-1 text-xs text-slate-600" aria-label={module.label+BUSINESS_ACTION_LABELS[action]+'生效范围'}>{ranges.length ? ranges.map(range => <p key={range} className="break-words">{range}</p>) : <p>无可用楼栋及专业</p>}</div>}
        </div>
      {!readOnly && <ModeSelect label={`${module.label}${BUSINESS_ACTION_LABELS[action]}权限`} inherited={inherited} disabled={locked || !validScope} value={inherited ? personalPermissionMode(value.overrides.rules, scope, action) : state === 'none' ? 'deny' : state} onChange={mode => { try { onChange(editAuthorizationAction(value, template, scope, action, mode, () => crypto.randomUUID())); } catch (failure) { onError((failure as Error).message); } }} />}
      </div>)}
    </div>
  </fieldset>;
}

function Scope<T extends string>({ label, options, selected, onChange, disabled }: { label: string; options: readonly T[]; selected: T[] | null; onChange: (value: T[] | null) => void; disabled: boolean }) {
  return <fieldset disabled={disabled} className="permission-scope" aria-label={label}><legend>{label.endsWith("楼栋范围")?"楼栋范围":"专业范围"}</legend>
    <div className="flex flex-wrap gap-1.5">
      <label><input type="checkbox" checked={selected === null} onChange={event => onChange(event.target.checked ? null : [])} />全部</label>
      {options.map(option=><label key={option}><input type="checkbox" checked={selected === null || selected.includes(option)}
        onChange={event=>onChange(event.target.checked ? options.filter(item=>item===option || selected?.includes(item)) : (selected || [...options]).filter(item=>item!==option))} />{option}</label>)}
    </div>
  </fieldset>;
}
