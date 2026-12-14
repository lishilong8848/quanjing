import { DiscardPermissionDraft } from './DiscardPermissionDraft';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Copy, Loader2, Plus, RefreshCw, Search, ShieldCheck, UsersRound, X, Pencil, Eye, RotateCcw, ClipboardCheck, CircleAlert } from 'lucide-react';
import type { AccessConfigurationResponse, ManagedAccount } from '@shared/access-configuration.interface';
import type { AuthorizationRoleList, AuthorizationRoleMutation, AuthorizationRolePreview, EffectiveAuthorization } from '@shared/authorization-profile';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Badge } from '@/components/ui/badge';
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import { previewAuthorizationRole, saveAuthorizationRole } from './api';
import { PermissionEditor } from './PermissionEditor';
import { emptyAuthorizationOverrides } from './authorization-editing';

type RoleRow = AuthorizationRoleList['roles'][number];
export function RolesPanel({ roles, accounts, revision, loading, error, onRefresh, onSaved }: {
  roles?: AuthorizationRoleList; accounts: ManagedAccount[]; revision: number; loading: boolean; error: string;
  onRefresh: () => void; onSaved: (value: AccessConfigurationResponse) => void;
}) {
  const [query, setQuery] = useState(''), [editing, setEditing] = useState<{ role?: RoleRow; copy?: RoleRow }>();
  const [source, setSource] = useState('all'), [availability, setAvailability] = useState('all');
  const visible = useMemo(() => roles?.roles.filter(role =>
    (!query.trim() || `${role.name} ${role.description}`.toLowerCase().includes(query.trim().toLowerCase())) &&
    (source === 'all' || role.builtin === (source === 'builtin')) &&
    (availability === 'all' || role.enabled === (availability === 'enabled'))
  ) || [], [roles, query, source, availability]);
  const filtered = !!query.trim() || source !== 'all' || availability !== 'all';
  const reset = () => { setQuery(''); setSource('all'); setAvailability('all'); };
  const custom = visible.filter(role => !role.builtin).length;
  return <section className="min-w-0 overflow-hidden rounded-xl border border-slate-200 bg-white text-slate-900" aria-label="角色模板">
    <header className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <h2 className="inline-flex items-center gap-2 text-base font-semibold"><ShieldCheck className="size-4 text-primary" aria-hidden />角色模板</h2>
        {roles && <span aria-live="polite" className="text-xs text-slate-500">{filtered ? '匹配 ' : '共 '}<b className="font-semibold text-slate-900">{visible.length}</b> 个 · 系统 {visible.length - custom} 个 · 自定义 {custom} 个</span>}
      </div>
      <div className="flex flex-wrap gap-2">
        <Button type="button" size="sm" className="min-h-9" variant="outline" disabled={loading} onClick={onRefresh}>
          {loading ? <Loader2 className="size-4 animate-spin" /> : <RefreshCw className="size-4" />}刷新角色
        </Button>
        <Button type="button" size="sm" className="min-h-9" disabled={!roles} onClick={() => setEditing({})}><Plus className="size-4" />新增角色</Button>
      </div>
    </header>
    <div className="grid min-w-0 grid-cols-2 items-center gap-2 border-y border-slate-200 bg-slate-50/80 px-4 py-2.5 md:grid-cols-[minmax(0,1fr)_9rem_10rem_auto]">
      <div className="relative col-span-full min-w-0 md:col-span-1">
        <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-slate-400" aria-hidden />
        <Input type="search" className="min-h-10 bg-white pl-9" placeholder="搜索角色名称或说明" aria-label="搜索角色" value={query} onChange={event => setQuery(event.target.value)} />
      </div>
      <select aria-label="角色类型" className="config-select min-w-0 bg-white" value={source} onChange={event => setSource(event.target.value)}>
        <option value="all">全部类型</option><option value="builtin">系统角色</option><option value="custom">自定义角色</option>
      </select>
      <select aria-label="分配状态" className="config-select min-w-0 bg-white" value={availability} onChange={event => setAvailability(event.target.value)}>
        <option value="all">全部分配状态</option><option value="enabled">允许新增分配</option><option value="stopped">停止新增分配</option>
      </select>
      <Button type="button" variant="ghost" size="sm" className="col-span-full md:col-span-1" onClick={reset} disabled={!filtered}><RotateCcw className="size-3.5" />清空筛选</Button>
    </div>
    {error && <p role="alert" className="m-3 break-words rounded-lg border border-rose-200 bg-rose-50 p-3 text-sm text-rose-800">{error}，已有角色保留。</p>}
    <p className="px-4 py-2 text-xs leading-5 text-slate-500">自定义角色可以复制。系统角色保留固定业务身份及任职限制，需另设权限时请新增角色。</p>
    <div className="hidden grid-cols-[minmax(0,1fr)_7rem_10rem_10rem] items-center gap-3 border-y border-slate-200 bg-slate-50 px-4 py-2 text-xs font-semibold text-slate-600 md:grid" aria-hidden>
      <span>角色 / 说明</span><span>跟随人员</span><span>分配状态</span><span className="text-right">操作</span>
    </div>
    <div className="divide-y divide-slate-200">
      {visible.map(role => <article key={role.id} className="grid min-w-0 grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-2 px-4 py-3 hover:bg-blue-50/40 md:grid-cols-[minmax(0,1fr)_7rem_10rem_10rem]">
        <div className="col-span-full min-w-0 space-y-1 md:col-span-1">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-sm font-semibold [overflow-wrap:anywhere]">{role.name}</h3>
            <Badge color={role.builtin ? 'neutral' : 'blue'}>{role.builtin ? '系统角色' : '自定义角色'}</Badge>
            <span className="text-xs text-slate-500">版本 {role.version}</span>
          </div>
          {role.description && <p className="text-xs leading-5 text-slate-500 [overflow-wrap:anywhere]">{role.description}</p>}
        </div>
        <span className="inline-flex items-center gap-1.5 text-sm text-slate-700"><UsersRound className="size-3.5 text-slate-400" aria-hidden />{role.followerCount} 人跟随</span>
        <div className="text-right md:text-left">
          <Badge color={role.enabled ? 'emerald' : 'orange'}>{role.enabled ? '允许新增分配' : '已停止新增分配'}</Badge>
          {!role.enabled && <p className="mt-1 text-xs text-slate-500">现有人员继续生效</p>}
        </div>
        <div className="col-span-full flex flex-wrap justify-end gap-1.5 md:col-span-1">
          {!role.builtin && <Button type="button" size="sm" className="min-h-11 md:min-h-9" variant="outline" onClick={() => setEditing({ copy: role })}><Copy className="size-3.5" />复制</Button>}
          <Button type="button" size="sm" className="min-h-11 text-primary md:min-h-9" variant="ghost" onClick={() => setEditing({ role })}>
            {role.policy.nativeRole === 'admin' ? <><Eye className="size-3.5" />查看</> : <><Pencil className="size-3.5" />编辑</>}
          </Button>
        </div>
      </article>)}
      {!visible.length && <div role="status" className="flex flex-col items-center gap-2 px-4 py-6 text-sm text-slate-500">
        {loading && !roles ? <Loader2 className="size-5 animate-spin text-primary" aria-hidden /> : <Search className="size-5 text-slate-400" aria-hidden />}
        <p>{loading && !roles ? '正在读取角色…' : filtered ? '没有匹配角色' : '暂无角色'}</p>
        {filtered && <Button type="button" variant="link" size="sm" onClick={reset}>显示全部角色</Button>}
      </div>}
    </div>
    {editing && roles && <RoleEditor key={editing.role?.id || (editing.copy ? `copy:${editing.copy.id}` : 'new')} original={editing.role} copy={editing.copy} current={editing.role ? roles.roles.find(role => role.id === editing.role!.id) : undefined} accounts={accounts} revision={revision} directoryRevision={roles.revision} onClose={() => setEditing(undefined)} onRefresh={onRefresh} onSaved={value => { onSaved(value); setEditing(undefined); }} />}
  </section>;
}

function RoleEditor({ original, copy, current, accounts, revision, directoryRevision, onClose, onRefresh, onSaved }: {
  original?: RoleRow; copy?: RoleRow; current?: RoleRow; accounts: ManagedAccount[]; revision: number; directoryRevision: number; onClose: () => void; onRefresh: () => void; onSaved: (value: AccessConfigurationResponse) => void;
}) {
  const [name, setName] = useState(original?.name || (copy ? `${copy.name.slice(0, 74)}（副本）` : '')), [description, setDescription] = useState(original?.description || copy?.description || '');
  const [baseline, setBaseline] = useState(original), [baselineRevision, setBaselineRevision] = useState(revision);
  const [enabled, setEnabled] = useState(original?.enabled ?? true);
  const [authorization, setAuthorization] = useState<EffectiveAuthorization>(() => ({ mode: 'independent', baseline: structuredClone(original?.policy || copy?.policy || { nativeRole: null, pages: [], rules: [] }), overrides: emptyAuthorizationOverrides() }));
  const [status, setStatus] = useState<'ready' | 'previewing' | 'saving' | 'error'>('ready'), [error, setError] = useState('');
  const [preview, setPreview] = useState<{ value: AuthorizationRolePreview; input: AuthorizationRoleMutation; fingerprint: string }>(), [acknowledged, setAcknowledged] = useState(false);
  const pending = useRef(false), request = useRef<{ fingerprint: string; id: string } | undefined>(undefined);
  const latestRevision = useRef(revision); latestRevision.current = revision;
  const [impactLimit, setImpactLimit] = useState(20);
  const [followerLimit, setFollowerLimit] = useState(20);
  const followers = useMemo(() => original ? accounts.filter(account => account.authorizationBinding?.mode === 'follow' && account.authorizationBinding.templateId === original.id) : [], [accounts, original]);
  const fixed = original?.policy.nativeRole === 'admin', busy = status === 'previewing' || status === 'saving';
  const conflict = directoryRevision !== revision || baselineRevision !== revision || !!original && (!current || current.version !== baseline?.version);
  const draft = useMemo(() => ({ expectedRevision: baselineRevision, ...(original ? { id: original.id } : {}), name: name.trim(), description: description.trim(), enabled, policy: authorization.baseline }), [baselineRevision, original, name, description, enabled, authorization.baseline]);
  const fingerprint = useMemo(() => JSON.stringify(draft), [draft]);
  const verified = preview?.fingerprint === fingerprint && preview.value.revision === revision && !conflict;
  async function check(deleted = false) {
    if (pending.current || fixed || conflict) return;
    if (!draft.name) { setError('请填写角色名称'); return; }
    if (deleted && (!original || original.builtin || (current?.followerCount || 0) > 0)) { setError('系统角色或仍有人跟随的角色不能删除'); return; }
    const signature = JSON.stringify([draft, deleted]);
    if (request.current?.fingerprint !== signature) request.current = { fingerprint: signature, id: crypto.randomUUID() };
    const input: AuthorizationRoleMutation = { ...draft, clientMutationId: request.current.id, ...(deleted ? { deleted: true } : {}) };
    pending.current = true; setStatus('previewing'); setError(''); setPreview(undefined); setAcknowledged(false);
    try { const value = await previewAuthorizationRole(input); if (value.revision !== latestRevision.current) throw new Error('配置版本已变化，请重新核对影响'); setPreview({ value, input, fingerprint }); setImpactLimit(20); setStatus('ready'); }
    catch (failure) { setError((failure as Error).message); setStatus('error'); }
    finally { pending.current = false; }
  }
  async function save() {
    if (pending.current || !preview || !verified || !acknowledged || fixed) return;
    pending.current = true; setStatus('saving'); setError('');
    try { onSaved(await saveAuthorizationRole(preview.input)); }
    catch (failure) { setError((failure as Error).message); setStatus('error'); }
    finally { pending.current = false; }
  }
  const actor = useMemo(() => ({ role: authorization.baseline.nativeRole || 'guest' as const, purchaseBuilding: null }), [authorization.baseline.nativeRole]);
  function adoptBaseline(keepDraft: boolean) {
    if (busy || directoryRevision !== revision || original && !current) return;
    if (!keepDraft && current) { setName(current.name); setDescription(current.description); setEnabled(current.enabled); setAuthorization({ mode: 'independent', baseline: structuredClone(current.policy), overrides: emptyAuthorizationOverrides() }); }
    setBaseline(current); setBaselineRevision(revision); setPreview(undefined); setAcknowledged(false); request.current = undefined; setError('');
  }
  const review = useRef<HTMLElement>(null);
  useEffect(() => {
    if (preview) review.current?.scrollIntoView({ block: 'start' });
  }, [preview]);
  const locked = busy || fixed || conflict;
  const originalDraft=useRef(fingerprint);
  const [discard,setDiscard]=useState(false);
  function closeEditor() {
    if(pending.current)return;
    if(!fixed && fingerprint!==originalDraft.current)setDiscard(true);
    else onClose();
  }
  return <Sheet open onOpenChange={open=>{if(!open)closeEditor();}}>
    <SheetContent showCloseButton={false} className="configuration-editor flex h-dvh w-full max-w-full flex-col gap-0 overflow-hidden bg-white p-0 text-slate-900 sm:max-w-[1050px]">
      <SheetHeader className="shrink-0 border-b border-slate-200 px-4 py-3 sm:px-5">
        <div className="flex min-w-0 items-center justify-between gap-3">
          <SheetTitle className="flex min-w-0 items-center gap-2 text-base font-semibold text-slate-900">
            <ShieldCheck className="size-5 shrink-0 text-primary" aria-hidden />
            <span className="line-clamp-2 [overflow-wrap:anywhere]">{original ? `${fixed ? '查看' : '编辑'}角色 · ${original.name}` : '新增角色'}</span>
          </SheetTitle>
          <Button type="button" variant="ghost" size="icon" aria-label="关闭" disabled={busy} onClick={closeEditor}><X /></Button>
        </div>
        <SheetDescription className="sr-only">角色权限与跟随人员影响，核对后保存。</SheetDescription>
      </SheetHeader>
      <div className="min-h-0 min-w-0 flex-1 space-y-4 overflow-x-hidden overflow-y-auto overscroll-contain bg-slate-50/70 p-3 sm:p-4 md:p-5">
        {copy && <p className="rounded-lg border border-blue-100 bg-blue-50 px-3 py-2 text-sm text-blue-800 [overflow-wrap:anywhere]">复制自“{copy.name}”。保存为新模板，不改变原角色及其跟随人员。</p>}
        {conflict && <section role="alert" className="space-y-3 rounded-xl border border-amber-200 bg-amber-50/70 p-3 text-sm [overflow-wrap:anywhere]">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="flex items-start gap-1.5 text-amber-900"><CircleAlert className="mt-0.5 size-4 shrink-0" aria-hidden />角色或配置版本已更新，当前草稿保留。先核对差异，再明确选择恢复方式。</p>
            <Button type="button" variant="outline" size="sm" disabled={busy} onClick={onRefresh}>读取最新配置</Button>
          </div>
          {baseline && <details><summary className="cursor-pointer font-medium">编辑开始时的基线 · 版本 {baseline.version}</summary>
            <div className="mt-3 min-w-0 space-y-2">
              <p>{baseline.name} · {baseline.description || '无说明'} · {baseline.enabled ? '允许新增分配' : '停止新增分配'}</p>
              <PermissionEditor label="原版本角色权限" value={{ mode: 'independent', baseline: baseline.policy, overrides: emptyAuthorizationOverrides() }} principal={actor} template readOnly />
            </div>
          </details>}
          {current && <details><summary className="cursor-pointer font-medium">查看最新配置与草稿差异</summary>
            <div className="mt-3 min-w-0 space-y-3">
              <p>名称　{current.name} → {name}</p>
              <p>说明　{current.description || '无'} → {description || '无'}</p>
              <p>新增分配　{current.enabled ? '允许' : '停止'} → {enabled ? '允许' : '停止'}</p>
              <PermissionEditor label="最新角色权限" value={{ mode: 'independent', baseline: current.policy, overrides: emptyAuthorizationOverrides() }} principal={actor} template readOnly />
              <PermissionEditor label="保留的角色草稿" value={authorization} principal={actor} template readOnly />
            </div>
          </details>}
          <p className="text-xs leading-5 text-slate-600">保留草稿会按草稿整套内容覆盖最新角色，仍须重新核对受影响人员并确认后才能保存。</p>
          <div className="flex flex-wrap gap-2">
            <Button type="button" variant="outline" className="whitespace-normal" disabled={busy || directoryRevision !== revision || !!original && !current} onClick={() => adoptBaseline(true)}>保留草稿，按最新版本重新核对</Button>
            {current && <Button type="button" variant="outline" className="whitespace-normal" disabled={busy || directoryRevision !== revision} onClick={() => adoptBaseline(false)}>放弃草稿并使用最新配置</Button>}
          </div>
          {original && !current && <p>原角色已删除，请关闭后将需要的权限另建角色。</p>}
        </section>}
        <section className="min-w-0 space-y-3 rounded-xl border border-slate-200 bg-white p-3 sm:p-4">
          <div className="grid min-w-0 gap-3 sm:grid-cols-[minmax(0,2fr)_minmax(0,3fr)]">
            <div className="min-w-0 space-y-1.5">
              <Label htmlFor="authorization-role-name">角色名称</Label>
              <Input id="authorization-role-name" value={name} disabled={locked} maxLength={80} onChange={event => setName(event.target.value)} />
            </div>
            <div className="min-w-0 space-y-1.5">
              <Label htmlFor="authorization-role-description">说明</Label>
              <Input id="authorization-role-description" value={description} disabled={locked} maxLength={500} onChange={event => setDescription(event.target.value)} />
            </div>
          </div>
          {!fixed && <label className="flex items-start gap-2 text-sm">
            <input type="checkbox" className="mt-0.5 size-4 shrink-0 accent-blue-600" checked={!enabled} disabled={busy || conflict} onChange={event => setEnabled(!event.target.checked)} />
            <span>停止新增分配<span className="mt-0.5 block text-xs text-slate-500 sm:ml-2 sm:inline">现有跟随者继续使用此角色权限。</span></span>
          </label>}
          {original && <details className="border-t border-slate-100 pt-2">
            <summary className="cursor-pointer text-sm text-primary">跟随人员 · {current?.followerCount ?? original.followerCount} 人</summary>
            <div className="mt-2 flex flex-wrap items-center gap-2">
              {followers.slice(0, followerLimit).map(account => <span key={account.id} className="max-w-full rounded-md bg-slate-100 px-2 py-1 text-xs text-slate-700 [overflow-wrap:anywhere]">{account.name}</span>)}
              {followers.length > followerLimit && <Button type="button" variant="outline" size="sm" onClick={() => setFollowerLimit(value => value + 20)}>显示更多</Button>}
              {!followers.length && <p className="text-sm text-slate-500">当前账号清单中没有跟随人员。</p>}
            </div>
          </details>}
        </section>
        <div className="min-w-0 rounded-xl border border-slate-200 bg-white p-3 sm:p-4">
          <PermissionEditor label="角色权限" value={authorization} principal={actor} template readOnly={fixed} disabled={busy || conflict} onChange={setAuthorization} />
        </div>
        {preview && <section ref={review} className="min-w-0 scroll-mt-3 space-y-3 rounded-xl border border-slate-200 bg-white p-3 sm:p-4" aria-label="角色影响预览">
          <h3 className="flex items-center gap-2 font-semibold">
            <ClipboardCheck className="size-4 text-primary" aria-hidden />{preview.input.deleted ? '删除角色' : '保存角色'} · 影响 {preview.value.affectedAccounts.length} 人
          </h3>
          {preview.value.affectedAccounts.slice(0, impactLimit).map(impact => <RoleImpact key={impact.accountId} impact={impact} account={accounts.find(account => account.id === impact.accountId)} />)}
          {preview.value.affectedAccounts.length > impactLimit && <Button type="button" variant="outline" onClick={() => setImpactLimit(value => value + 20)}>显示更多受影响人员</Button>}
          {!verified && <p role="status" className="text-sm text-amber-800">草稿或配置已变化，请重新核对影响。</p>}
          <label className="flex items-start gap-2 rounded-lg bg-blue-50 px-3 py-2 text-sm text-blue-900">
            <input type="checkbox" className="mt-0.5 size-4 shrink-0 accent-blue-600" checked={acknowledged} disabled={!verified || busy} onChange={event => setAcknowledged(event.target.checked)} />已核对人员及权限变化
          </label>
        </section>}
      </div>
      <footer className="shrink-0 space-y-2 border-t border-slate-200 bg-white px-3 py-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] sm:px-5">
        {error && <p role="alert" className="max-h-[18dvh] overflow-y-auto rounded-lg border border-rose-200 bg-rose-50 px-3 py-1 text-sm text-rose-800 [overflow-wrap:anywhere]">
          {error}，草稿保留。<Button type="button" variant="link" disabled={busy} onClick={onRefresh}>刷新角色</Button>
        </p>}
        <div className="flex flex-wrap items-center gap-2">
          {original && !original.builtin && <Button type="button" size="sm" variant="ghost" className="min-h-10 text-destructive" disabled={busy || conflict || !!current?.followerCount} onClick={() => void check(true)}>预览删除</Button>}
          <div className="ml-auto flex flex-wrap justify-end gap-2">
            <Button type="button" size="sm" className="min-h-10" variant="outline" disabled={busy} onClick={closeEditor}>{fixed ? '关闭' : '取消'}</Button>
            {!fixed && <>
              <Button type="button" size="sm" className="min-h-10" variant="outline" disabled={busy || conflict} onClick={() => void check()}>{status === 'previewing' ? '正在核对…' : '核对影响'}</Button>
              <Button type="button" size="sm" className="min-h-10" variant={preview?.input.deleted ? 'destructive' : 'default'} disabled={busy || !verified || !acknowledged} onClick={() => void save()}>
                {status === 'saving' && <Loader2 className="size-4 animate-spin" />}{status === 'saving' ? '保存中…' : preview?.input.deleted ? '确认删除角色' : '保存角色'}
              </Button>
            </>}
          </div>
        </div>
      </footer>
      <DiscardPermissionDraft open={discard} onResume={()=>setDiscard(false)} onDiscard={onClose} />
    </SheetContent>
  </Sheet>;
}

function RoleImpact({ impact, account }: { impact: AuthorizationRolePreview['affectedAccounts'][number]; account?: ManagedAccount }) {
  const [open, setOpen] = useState(false);
  const principal = useMemo(() => ({ role: account?.role || 'guest' as const, purchaseBuilding: account?.building || null, buildings: account?.buildings, specialties: account?.specialties, accountId: account?.id, authorizationVersion: account?.version }), [account]);
  return <details className="rounded-md border p-3" onToggle={event => setOpen(event.currentTarget.open)}><summary className="cursor-pointer text-sm">{impact.name}{impact.sessionWillBeRevoked ? ' · 权限自动更新，无需重新登录' : ' · 当前权限不变'}</summary>{open && <div className="mt-3 space-y-4">{account ? <><PermissionEditor label={`${impact.name}变更前`} principal={principal} value={impact.before} readOnly /><PermissionEditor label={`${impact.name}变更后`} principal={principal} value={impact.after} readOnly /></> : <p role="status" className="text-sm text-muted-foreground">人员范围尚未取得，请刷新配置后核对。</p>}</div>}</details>;
}
