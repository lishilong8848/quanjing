import { memo, useDeferredValue, useMemo, useRef, useState } from 'react';
import { Plus, Search, KeyRound, Pencil, ChevronLeft, ChevronRight, LogIn, Loader2 } from 'lucide-react';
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
  return <section className="space-y-4">
    <div className="flex flex-wrap items-center gap-2">
      <div className="relative min-w-48 flex-1"><Search className="absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" aria-hidden="true" /><Input aria-label="搜索账号" placeholder="搜索姓名、密码登录名称或 Open ID" value={query} onChange={event => { setQuery(event.target.value); setPage(0); }} className="pl-9" /></div>
      <select className="config-select" aria-label="账号类型" value={kind} onChange={change(setKind)}><option value="all">全部账号</option><option value="feishu">飞书账号</option><option value="local">本地密码登录</option></select>
      <select className="config-select" aria-label="权限角色筛选" value={role} onChange={change(setRole)}><option value="all">全部角色</option><option value="independent">独立配置</option>{templates.map(item => <option key={item.id} value={`template:${item.id}`}>{templateOptionLabel(item, templates)}</option>)}<optgroup label="共享及旧角色">{Object.entries(ROLE_LABELS).map(([key,label]) => <option key={key} value={`native:${key}`}>{label}</option>)}</optgroup></select>
      <select className="config-select" aria-label="任职楼栋筛选" value={building} onChange={change(setBuilding)}><option value="all">全部楼栋</option>{BUILDING_ADMIN_BUILDINGS.map(value => <option key={value}>{value}</option>)}</select>
      <select className="config-select" aria-label="账号状态" value={status} onChange={change(setStatus)}><option value="all">全部状态</option>{['启用','仅游客登录','权限已收回','停用','人员表停用','姓名登录不可用','已删除'].map(value => <option key={value}>{value}</option>)}</select>
      {!personnelPassword && <Button onClick={() => onEdit()}><Plus className="size-4" />{external ? '新增外部飞书授权' : '新增飞书授权'}</Button>}
    </div>
    <p className="text-xs text-muted-foreground">{personnelPassword ? '使用姓名和密码登录；在此配置权限。' : external ? '员工及组织架构目录之外的飞书人员，由管理员填写姓名和当前应用 Open ID。' : '备用密码用于通用登录身份；个人可使用飞书或姓名登录。'}</p>
    <p className="text-xs leading-5 text-muted-foreground">同一已核验人员的登录入口合并展示，权限与范围同步维护，各入口状态单独保留。筛选匹配任一入口后展示该人员全部关联入口；同名、外部人员和共享入口不会自动合并。</p>
    <div className="rounded-lg border bg-card">
      <Table className="hidden md:table"><TableHeader><TableRow><TableHead>姓名 / 登录入口</TableHead><TableHead>账号类型</TableHead><TableHead>权限角色</TableHead><TableHead>任职 / 功能范围</TableHead><TableHead>状态</TableHead><TableHead className="text-right">操作</TableHead></TableRow></TableHeader><TableBody>
        {visible.flatMap(group => group.accounts.map((account, index) => <TableRow key={account.id}>{index === 0 && <TableCell rowSpan={group.accounts.length} className="align-top"><div className="max-w-64 break-words font-medium">{group.name}</div>{group.accounts.length > 1 && <p className="mt-1 text-xs text-primary">{group.accounts.length} 个关联登录入口</p>}</TableCell>}<TableCell><span className="inline-flex items-center gap-2">{account.kind === 'feishu' ? <FeishuIcon /> : <KeyRound className="size-4 text-muted-foreground" />}{accountLoginLabel(account)}</span>{directoryUnconfirmedIds?.has(account.id) && <p className="mt-1 text-xs text-muted-foreground">人员目录待核对</p>}</TableCell><TableCell>{accountAuthorizationLabel(account, templates)}{!!(account.effectiveAuthorization?.overrides.rules.length || account.personalRules?.length) && <p className="mt-1 text-xs text-primary">个人规则 {account.effectiveAuthorization?.overrides.rules.length || account.personalRules?.length} 条</p>}</TableCell><TableCell>{accountAssignmentLabel(account)}</TableCell><TableCell><Badge variant={account.enabled && !account.deleted ? 'secondary' : 'outline'}>{accountStatus(account)}</Badge></TableCell><TableCell className="text-right"><div className="flex flex-wrap justify-end gap-1"><Button variant="ghost" size="sm" aria-label={`编辑${account.name}的${accountLoginLabel(account)}`} onClick={() => onEdit(account)}><Pencil className="size-4" />编辑</Button>{mayImpersonate && <Button variant="outline" size="sm" className="min-h-11" aria-label={`代登录${account.name}的${accountLoginLabel(account)}`} disabled={access.isChangingIdentity || !canImpersonateAccount(account)} title={canImpersonateAccount(account) ? undefined : '该账号当前不能登录'} onClick={() => chooseImpersonation(account)}><LogIn className="size-4" />代登录</Button>}</div></TableCell></TableRow>))}
      </TableBody></Table>
      <div className="divide-y md:hidden">{visible.map(group => <article key={group.key} className="space-y-3 p-4"><div className="flex flex-wrap items-center gap-2"><h3 className="break-words font-medium">{group.name}</h3>{group.accounts.length > 1 && <Badge variant="outline">{group.accounts.length} 个关联入口</Badge>}</div>{group.accounts.map(account => <div key={account.id} className="space-y-2 rounded-lg border p-3"><div className="flex flex-wrap items-center justify-between gap-2 text-sm"><span>{accountLoginLabel(account)}</span>{directoryUnconfirmedIds?.has(account.id) && <p className="mt-1 text-xs text-muted-foreground">人员目录待核对</p>}<Badge variant="outline">{accountStatus(account)}</Badge></div><p className="break-words text-sm text-muted-foreground">{accountAuthorizationLabel(account, templates)} · {accountAssignmentLabel(account)}</p><div className="flex flex-wrap gap-2"><Button variant="outline" size="sm" className="min-h-11" aria-label={`编辑${account.name}的${accountLoginLabel(account)}`} onClick={() => onEdit(account)}>编辑</Button>{mayImpersonate && <Button variant="outline" size="sm" className="min-h-11" aria-label={`代登录${account.name}的${accountLoginLabel(account)}`} disabled={access.isChangingIdentity || !canImpersonateAccount(account)} onClick={() => chooseImpersonation(account)}>代登录</Button>}</div></div>)}</article>)}</div>
      {!visible.length && <p className="p-8 text-center text-sm text-muted-foreground">没有符合条件的账号</p>}
    </div>
    <div className="flex items-center justify-between text-sm text-muted-foreground"><span>共 {groups.length} 组</span><div className="flex items-center gap-2"><Button variant="outline" size="icon" aria-label="上一页" disabled={currentPage === 0} onClick={() => setPage(currentPage - 1)}><ChevronLeft className="size-4" /></Button><span>{currentPage + 1} / {Math.max(1, Math.ceil(groups.length / 20))}</span><Button variant="outline" size="icon" aria-label="下一页" disabled={(currentPage + 1) * 20 >= groups.length} onClick={() => setPage(currentPage + 1)}><ChevronRight className="size-4" /></Button></div></div>
    <AlertDialog open={!!selected} onOpenChange={open => { if (!open && !pending.current) setSelected(undefined); }}><AlertDialogContent><AlertDialogHeader><AlertDialogTitle>代登录“{selected?.name}”</AlertDialogTitle><AlertDialogDescription>进入该账号的实际权限，后续业务操作会真实生效。页面将持续显示代登录状态，可随时返回管理员。</AlertDialogDescription></AlertDialogHeader>{impersonationError && <p role="alert" className="break-words text-sm text-destructive">{impersonationError}</p>}<AlertDialogFooter><AlertDialogCancel disabled={access.isChangingIdentity}>取消</AlertDialogCancel><Button type="button" disabled={access.isChangingIdentity || !mayImpersonate} onClick={() => void startImpersonation()}>{access.isChangingIdentity && <Loader2 className="size-4 animate-spin" />}{access.isChangingIdentity ? '正在进入…' : '确认代登录'}</Button></AlertDialogFooter></AlertDialogContent></AlertDialog>
  </section>;
});
