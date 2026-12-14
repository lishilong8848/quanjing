import { memo, useDeferredValue, useMemo, useRef, useState } from 'react';
import { Plus, Search, KeyRound, Pencil, ChevronLeft, ChevronRight, LogIn, Loader2, UsersRound, RotateCcw, UserRoundSearch, Link2 } from 'lucide-react';
import type { ManagedAccount } from '@shared/access-configuration.interface';
import type { AuthorizationTemplate } from '@shared/authorization-profile';
import { BUILDING_ADMIN_BUILDINGS } from '@shared/access-control.interface';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { FeishuIcon } from '@/components/FeishuIcon';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { ROLE_LABELS, accountStatus, accountAuthorizationKey, accountAuthorizationLabel } from './model';
import { useAccess } from '@/access/AccessProvider';
import { AlertDialog, AlertDialogContent, AlertDialogHeader, AlertDialogTitle, AlertDialogDescription, AlertDialogFooter, AlertDialogCancel } from '@/components/ui/alert-dialog';
import { accountAssignmentLabel, accountLoginLabel, groupLinkedAccounts, templateOptionLabel } from './configuration-helpers';

export function canImpersonateAccount(account: ManagedAccount): boolean {
  return account.enabled && !account.deleted && account.personnelActive !== false && !(account.loginMethod === 'personnel-password' && account.passwordConfigured === false) && !account.reactivationRequired && (!account.permissionsRevoked || account.guestLoginAllowed === true);
}

export const AccountPanel = memo(function AccountPanel({ accounts, allAccounts = accounts, appId, templates = [], directoryUnconfirmedIds, onEdit, external = false, personnelPassword = false }: { accounts: ManagedAccount[]; allAccounts?: ManagedAccount[]; appId?: string; templates?: readonly AuthorizationTemplate[]; directoryUnconfirmedIds?: ReadonlySet<string>; onEdit: (account?: ManagedAccount) => void; external?: boolean; personnelPassword?: boolean }) {
  const access = useAccess();
  const mayImpersonate = access.role === 'admin' && !access.impersonation;
  const [selected, setSelected] = useState<ManagedAccount>();
  const [impersonationError, setImpersonationError] = useState('');
  const mutation = useRef<string | undefined>(undefined);
  const pending = useRef(false);
  const chooseImpersonation = (account: ManagedAccount) => { setSelected(account); setImpersonationError(''); mutation.current = crypto.randomUUID(); };
  const startImpersonation = async () => {
    if (!selected || pending.current || access.isChangingIdentity || !mayImpersonate || !canImpersonateAccount(selected)) return;
    pending.current = true; setImpersonationError('');
    try { if (await access.startImpersonation(selected.id, mutation.current!)) setSelected(undefined); }
    catch (failure) { setImpersonationError((failure as Error).message); }
    finally { pending.current = false; }
  };
  const [query, setQuery] = useState(''), [kind, setKind] = useState('all'), [role, setRole] = useState('all'), [building, setBuilding] = useState('all'), [status, setStatus] = useState('all'), [page, setPage] = useState(0);
  const deferred = useDeferredValue(query);
  const filtered = useMemo(() => accounts.filter(account => (!deferred || `${account.name} ${account.openId || ''}`.toLowerCase().includes(deferred.toLowerCase())) &&
    (kind === 'all' || account.kind === kind) && (role === 'all' || accountAuthorizationKey(account) === role) && (building === 'all' || (account.buildings || (account.building ? [account.building] : [])).some(value => value === building)) &&
    (status === 'all' || accountStatus(account) === status)).sort((a,b) => Number(b.enabled && !b.deleted) - Number(a.enabled && !a.deleted) || a.name.localeCompare(b.name, 'zh-CN')), [accounts, deferred, kind, role, building, status]);
  const groups = useMemo(() => groupLinkedAccounts(filtered, allAccounts, appId), [filtered, allAccounts, appId]);
  const currentPage = Math.min(page, Math.max(0, Math.ceil(groups.length / 20) - 1));
  const visible = groups.slice(currentPage * 20, currentPage * 20 + 20);
  const change = (setter: (value: string) => void) => (event: React.ChangeEvent<HTMLSelectElement>) => { setter(event.target.value); setPage(0); };
  const hasFilters = !!query || [kind, role, building, status].some(value => value !== 'all');
  function resetFilters() {
    setQuery(''); setKind('all'); setRole('all'); setBuilding('all'); setStatus('all'); setPage(0);
  }
  const title = personnelPassword ? '姓名账号' : external ? '外部飞书人员' : '账号权限';
  const enabled = filtered.filter(account => accountStatus(account) === '启用').length;
  const pages = Math.max(1, Math.ceil(groups.length / 20));
  return <section className="min-w-0 overflow-hidden rounded-xl border border-slate-200 bg-white text-slate-900" aria-label={title}>
    <header className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <h2 className="inline-flex items-center gap-2 text-base font-semibold"><UsersRound className="size-4 text-primary" aria-hidden />{title}</h2>
        <span className="text-xs text-slate-500" aria-live="polite">{hasFilters ? '匹配 ' : '共 '}<b className="font-semibold text-slate-900">{groups.length}</b> 组 · {filtered.length} 个账号 · {enabled} 个启用</span>
      </div>
      <div className="flex flex-wrap items-center gap-1.5">
        {hasFilters && <Button type="button" variant="ghost" size="sm" onClick={resetFilters}><RotateCcw className="size-3.5" />清空筛选</Button>}
        {!personnelPassword && <Button type="button" size="sm" className="min-h-9" onClick={() => onEdit()}><Plus className="size-4" />{external ? '新增外部飞书授权' : '新增飞书授权'}</Button>}
      </div>
    </header>
    <div className="grid min-w-0 grid-cols-2 items-center gap-2 border-y border-slate-200 bg-slate-50/80 px-4 py-2.5 sm:grid-cols-4 lg:grid-cols-[minmax(14rem,2fr)_minmax(0,1fr)_minmax(0,1.2fr)_minmax(0,0.9fr)_minmax(0,1fr)] [&_select]:min-w-0 [&_select]:w-full [&_select]:bg-white">
      <div className="relative col-span-full min-w-0 lg:col-span-1">
        <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-slate-400" aria-hidden />
        <Input type="search" aria-label="搜索账号" placeholder="搜索姓名、密码登录名称或 Open ID" value={query}
          onChange={event => { setQuery(event.target.value); setPage(0); }} className="min-h-10 bg-white pl-9" />
      </div>
      <select className="config-select" aria-label="账号类型" value={kind} onChange={change(setKind)}>
        <option value="all">全部账号</option><option value="feishu">飞书账号</option><option value="local">本地密码登录</option>
      </select>
      <select className="config-select" aria-label="权限角色筛选" value={role} onChange={change(setRole)}>
        <option value="all">全部角色</option><option value="independent">自定义</option>
        {templates.map(item => <option key={item.id} value={`template:${item.id}`}>{templateOptionLabel(item, templates)}</option>)}
        <optgroup label="共享及旧角色">{Object.entries(ROLE_LABELS).map(([key,label]) => <option key={key} value={`native:${key}`}>{label}</option>)}</optgroup>
      </select>
      <select className="config-select" aria-label="任职楼栋筛选" value={building} onChange={change(setBuilding)}>
        <option value="all">全部楼栋</option>{BUILDING_ADMIN_BUILDINGS.map(value => <option key={value}>{value}</option>)}
      </select>
      <select className="config-select" aria-label="账号状态" value={status} onChange={change(setStatus)}>
        <option value="all">全部状态</option>{['启用','仅游客登录','权限已收回','停用','人员表停用','姓名登录不可用','已删除'].map(value => <option key={value}>{value}</option>)}
      </select>
    </div>
    <p className="px-4 py-2 text-xs leading-5 text-slate-500">
      {external ? '员工及组织架构目录之外的人员，请填写姓名和当前应用的飞书 Open ID。' :
        <>{personnelPassword ? '使用姓名和密码登录。' : '个人可用飞书或姓名登录，备用密码仅用于通用身份。'} 已核验的同一人员合并显示，权限与范围同步维护，登录状态分别保留。{hasFilters && '筛选匹配任一入口后，显示该人员全部关联入口。'}</>}
    </p>
    <Table className="block border-y border-slate-200 md:table md:table-fixed">
      <TableHeader className="hidden bg-slate-50 md:table-header-group [&_th]:text-xs [&_th]:font-semibold [&_th]:text-slate-600">
        <TableRow>
          <TableHead className="w-[17%] pl-4">姓名 / 登录入口</TableHead>
          <TableHead className="w-28">账号类型</TableHead>
          <TableHead>权限角色</TableHead><TableHead>任职 / 功能范围</TableHead>
          <TableHead className="w-28">状态</TableHead>
          <TableHead className={mayImpersonate ? 'w-[12.5rem] pr-4 text-right' : 'w-24 pr-4 text-right'}>操作</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody className="block md:table-row-group">
        {visible.flatMap(group => group.accounts.map((account, index) => {
          const enabledState = accountStatus(account);
          const login = accountLoginLabel(account);
          const personalRules = account.effectiveAuthorization?.overrides.rules.length || account.personalRules?.length;
          const linked = group.accounts.length > 1;
          return <TableRow key={account.id} className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-2 gap-y-1.5 px-4 py-3 hover:bg-blue-50/40 md:table-row [&_td]:min-w-0 [&_td]:whitespace-normal [&_td]:break-words max-md:[&_td]:p-0">
            {index === 0 && <TableCell rowSpan={group.accounts.length} className="col-span-2 md:pl-4">
              <span className="font-semibold text-slate-900 [overflow-wrap:anywhere]">{group.name}</span>
              {linked && <span className="mt-1 flex items-center gap-1 text-xs text-primary"><Link2 className="size-3.5" aria-hidden />{group.accounts.length} 个关联登录入口</span>}
            </TableCell>}
            <TableCell>
              <span className="inline-flex items-center gap-1.5 text-slate-700">{account.kind === 'feishu' ? <FeishuIcon /> : <KeyRound className="size-4 text-slate-500" aria-hidden />}{login}</span>
              {directoryUnconfirmedIds?.has(account.id) && <p className="mt-1 text-xs text-amber-700">人员目录待核对</p>}
            </TableCell>
            <TableCell className="col-span-2 [overflow-wrap:anywhere]">
              <span className="mr-2 text-xs text-slate-500 md:hidden">权限角色</span>
              {accountAuthorizationLabel(account, templates)}
              {!!personalRules && <p className="mt-0.5 text-xs text-primary">个人规则 {personalRules} 条</p>}
            </TableCell>
            <TableCell className="col-span-2 leading-5 text-slate-600 [overflow-wrap:anywhere]">
              <span className="mr-2 text-xs text-slate-500 md:hidden">适用范围</span>{accountAssignmentLabel(account)}
            </TableCell>
            <TableCell className={index ? 'col-start-2 row-start-1' : 'col-start-2 row-start-2'}>
              <Badge color={enabledState === '启用' ? 'emerald' : enabledState === '仅游客登录' ? 'orange' : 'neutral'}>{enabledState}</Badge>
            </TableCell>
            <TableCell className="col-span-2 text-right md:pr-4">
              <div className="flex items-center justify-end gap-1 [&_button]:shrink-0 [&_button]:px-2.5">
                <Button type="button" variant="ghost" size="sm" className="min-h-11 text-primary md:min-h-9" aria-label={`编辑${account.name}的${login}`} onClick={() => onEdit(account)}>
                  <Pencil className="size-3.5" />编辑
                </Button>
                {mayImpersonate && <Button type="button" variant="outline" size="sm" className="min-h-11 md:min-h-9"
                  aria-label={`代登录${account.name}的${login}`} disabled={access.isChangingIdentity || !canImpersonateAccount(account)}
                  title={canImpersonateAccount(account) ? undefined : '该账号当前不能登录'} onClick={() => chooseImpersonation(account)}>
                  <LogIn className="size-3.5" />代登录
                </Button>}
              </div>
            </TableCell>
          </TableRow>;
        }))}
      </TableBody>
    </Table>
    {!visible.length && <div role="status" className="flex flex-col items-center gap-2 px-4 py-6 text-sm text-slate-500">
      <UserRoundSearch className="size-5 text-slate-400" aria-hidden />
      <p>{hasFilters ? '没有符合条件的账号' : '暂无账号'}</p>
      {hasFilters && <Button type="button" size="sm" variant="link" onClick={resetFilters}>显示全部账号</Button>}
    </div>}
    <footer className="flex flex-wrap items-center justify-between gap-2 px-4 py-2.5 text-sm text-slate-500">
      <span>共 {groups.length} 组 · 每页 20 组</span>
      <div className="flex items-center gap-2">
        <Button type="button" variant="outline" size="icon" aria-label="上一页" disabled={currentPage === 0} onClick={() => setPage(currentPage - 1)}><ChevronLeft /></Button>
        <span>{currentPage + 1} / {pages}</span>
        <Button type="button" variant="outline" size="icon" aria-label="下一页" disabled={currentPage + 1 === pages} onClick={() => setPage(currentPage + 1)}><ChevronRight /></Button>
      </div>
    </footer>
    <AlertDialog open={!!selected} onOpenChange={open => { if (!open && !pending.current) setSelected(undefined); }}><AlertDialogContent><AlertDialogHeader><AlertDialogTitle>代登录“{selected?.name}”</AlertDialogTitle><AlertDialogDescription>进入该账号的实际权限，后续业务操作会真实生效。页面将持续显示代登录状态，可随时返回管理员。</AlertDialogDescription></AlertDialogHeader>{impersonationError && <p role="alert" className="break-words text-sm text-destructive">{impersonationError}</p>}<AlertDialogFooter><AlertDialogCancel disabled={access.isChangingIdentity}>取消</AlertDialogCancel><Button type="button" disabled={access.isChangingIdentity || !mayImpersonate} onClick={() => void startImpersonation()}>{access.isChangingIdentity && <Loader2 className="size-4 animate-spin" />}{access.isChangingIdentity ? '正在进入…' : '确认代登录'}</Button></AlertDialogFooter></AlertDialogContent></AlertDialog>
  </section>;
});
