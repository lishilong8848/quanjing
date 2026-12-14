import { useMemo, useState } from 'react';
import { ChevronLeft, ChevronRight, Info, Pencil, Search, UsersRound } from 'lucide-react';
import type { AccessConfigurationResponse, ManagedAccount } from '@shared/access-configuration.interface';
import { BUSINESS_ACTION_LABELS, businessModuleDefinition, configurableBusinessActions, type BusinessAction } from '@shared/business-permissions';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { accountAuthorizationLabel, accountStatus } from './model';
import { accountLoginLabel } from './configuration-helpers';
import { accessStates, entryStates, featureAccessCount, featureAccessGroups, featureAccessRows, isStandalonePage,
  prepareFeatureAccounts, standalonePages, type AccessState, type FeatureSelection } from './feature-access';

interface Props {
  data: AccessConfigurationResponse;
  module: FeatureSelection;
  onEditAccount?: (account: ManagedAccount) => void;
}

const pageSize = 12;
const colors = { active: 'emerald', conditional: 'orange', hidden: 'orange', none: 'neutral', disabled: 'neutral', unknown: 'orange' } as const;
type FeatureRow = ReturnType<typeof featureAccessRows>[number];
const rowGrid = 'min-w-0 grid-cols-[minmax(0,1fr)_auto_auto] items-center gap-x-2 gap-y-2 @min-[43rem]/people:grid-cols-[minmax(0,1fr)_minmax(0,3fr)_6.5rem_auto] @min-[43rem]/people:gap-x-3 @min-[43rem]/people:px-3';
const scopeGrid = 'grid min-w-0 items-center gap-x-3 gap-y-1 @min-[43rem]/people:grid-cols-[minmax(0,1.3fr)_minmax(0,1fr)]';
const filterStyle = 'h-10 min-w-0 rounded-lg border border-slate-200 bg-slate-50 px-2 text-sm text-slate-700 outline-none transition-colors hover:border-blue-300 focus-visible:border-blue-500 focus-visible:ring-2 focus-visible:ring-blue-100';
// Only general business conditions may be shared. Keep account-specific issues next to their owner.
const commonConditions = new Set(['办理还需符合单据状态及本人职责。', '办理时还需核对原业务角色条件。', '仅限本人申请。']);

function ActionRange({ line, restricted = false }: { line: FeatureRow['grants'][number]; restricted?: boolean }) {
  return <div className={scopeGrid + ' py-1 text-xs leading-5'}>
    <div className="flex min-w-0 flex-wrap items-center gap-1">
      {restricted && <strong className="mr-0.5 font-medium text-amber-800">明确限制</strong>}
      {line.actions.map(key => <span key={key} className={'whitespace-nowrap rounded px-1.5 py-0.5 font-medium ' +
        (restricted ? 'bg-amber-50 text-amber-800' : 'bg-blue-50 text-blue-700')}>{BUSINESS_ACTION_LABELS[key]}</span>)}
    </div>
    <div className={'min-w-0 [overflow-wrap:anywhere] ' + (restricted ? 'text-amber-800' : 'text-slate-700')}>
      {line.scope.split(' / ').map(part => <div key={part}>{part}</div>)}
      {!restricted && <span className="text-slate-500">{line.source}</span>}
    </div>
  </div>;
}

function AccountPermissions({ row, standalone }: { row: FeatureRow; standalone: boolean }) {
  const { account, state, condition, notificationWarning } = row;
  if (state === 'disabled') return <p className="text-slate-500">{condition || accountStatus(account)}，当前不可使用。</p>;
  if (state === 'unknown') return <p className="text-amber-800">{condition || '授权信息不完整，请刷新配置后核对。'}</p>;
  if (standalone) {
    const summary = condition?.split('。')[0];
    const detail = summary && condition?.slice(summary.length + 1);
    return detail ? <details>
      <summary className="w-fit cursor-pointer text-slate-700 hover:text-blue-700">{summary}</summary>
      <p className="mt-1 text-slate-500">{detail}</p>
    </details> : <p className="text-slate-600">{condition}</p>;
  }
  return <>
    {account.permissionsRevoked ? <p className="text-slate-500">已收回业务权限</p> :
      !row.grants.length && <p className="text-slate-500">当前功能无授权动作</p>}
    <div className="divide-y divide-slate-100">
      {row.grants.map(line => <ActionRange key={line.source + line.scope} line={line} />)}
      {row.restrictions.map(line => <ActionRange key={line.source + line.scope} line={line} restricted />)}
    </div>
    {notificationWarning && <details className="text-amber-800">
      <summary className="w-fit cursor-pointer">全基地通知受限</summary>
      <p className="mt-1">{notificationWarning}</p>
    </details>}
    {condition && !commonConditions.has(condition) && <p className="text-amber-800">{condition}</p>}
  </>;
}

export function FeatureAccessList({ data, module, onEditAccount }: Props) {
  const accounts = useMemo(() => prepareFeatureAccounts(data), [data.accounts, data.rolePageRules, data.appId]);
  const rows = useMemo(() => featureAccessRows(accounts, module), [accounts, module]);
  // Keep the expensive identity and page resolution when switching features, but reset the filters.
  return <FeaturePeople key={module} rows={rows} module={module} data={data} onEditAccount={onEditAccount} />;
}

function FeaturePeople({ data, module, rows, onEditAccount }: Props & { rows: ReturnType<typeof featureAccessRows> }) {
  const [search, setSearch] = useState('');
  const [state, setState] = useState<AccessState | ''>('');
  const [action, setAction] = useState<BusinessAction | ''>('');
  const [page, setPage] = useState(0);
  const standalone = isStandalonePage(module);
  const label = standalone ? standalonePages[module] : businessModuleDefinition(module).label;
  const groups = useMemo(() => featureAccessGroups(rows, search, action, state), [rows, search, action, state]);
  const pages = Math.max(1, Math.ceil(groups.length / pageSize));
  const current = Math.min(page, pages - 1);
  const visible = groups.slice(current * pageSize, current * pageSize + pageSize);
  const { people, shared } = featureAccessCount(groups);
  const reset = () => { setAction(''); setSearch(''); setState(''); setPage(0); };
  const common = [...new Set(visible.flatMap(group => group.flatMap(row =>
    row.condition && commonConditions.has(row.condition) ? [row.condition] : [])))];

  return <section className="@container/people min-w-0 space-y-3 text-slate-900" aria-label={label + '人员权限'}>
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h3 className="text-base font-semibold">{label} · {standalone ? '入口权限' : '人员权限'}</h3>
      <span className="inline-flex items-center gap-1.5 rounded-md bg-blue-50 px-2.5 py-1 text-sm font-medium tabular-nums text-blue-700">
        <UsersRound aria-hidden className="size-4" />
        {standalone ? '可进入' : '已授权'} {people} 人{shared > 0 && ' · ' + shared + ' 个共享账号'}
      </span>
    </div>
    <div className={'grid min-w-0 gap-2 ' + (standalone
      ? 'grid-cols-[minmax(0,1fr)_6.5rem] @min-[30rem]/people:grid-cols-[minmax(0,1fr)_8.5rem]'
      : 'grid-cols-2 @min-[30rem]/people:grid-cols-[minmax(0,1fr)_8.5rem_8.5rem]')}>
      <div className={'relative min-w-0 ' + (standalone ? '' : 'col-span-2 @min-[30rem]/people:col-span-1')}>
        <Search aria-hidden className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-slate-500" />
        <Input type="search" className="h-10 rounded-lg border-slate-200 bg-slate-50 pl-9 text-sm text-slate-900 placeholder:text-slate-500"
          aria-label="搜索功能授权人员" placeholder="搜索姓名或登录名称" value={search}
          onChange={event => { setSearch(event.target.value); setPage(0); }} />
      </div>
      {!standalone && <select className={filterStyle} aria-label="按已授权动作筛选" value={action}
        onChange={event => { setAction(event.target.value as BusinessAction | ''); setPage(0); }}>
        <option value="">全部动作</option>
        {configurableBusinessActions(module).map(key => <option key={key} value={key}>{BUSINESS_ACTION_LABELS[key]}</option>)}
      </select>}
      <select className={filterStyle} aria-label="按功能授权状态筛选" value={state}
        onChange={event => { setState(event.target.value as AccessState | ''); setPage(0); }}>
        <option value="">全部状态</option>
        {Object.entries(standalone ? entryStates : accessStates).map(([key, text]) => <option key={key} value={key}>{text}</option>)}
      </select>
    </div>
    {!!common.length && <p className="flex items-start gap-1.5 text-xs leading-5 text-slate-500">
      <Info aria-hidden className="mt-0.5 size-3.5 shrink-0" />{common.join(' ')}
    </p>}
    <div className="divide-y divide-slate-200 border-y border-slate-200">
      <div className={rowGrid + ' hidden rounded-t-md bg-slate-50 py-2.5 text-xs font-medium text-slate-600 @min-[43rem]/people:grid'}>
        <span>权限人</span>
        {standalone ? <span>入口说明</span> :
          <div className={scopeGrid}><span>操作</span><span>有效范围</span></div>}
        <span className="text-center">{standalone ? '入口状态' : '状态与入口'}</span>
        {onEditAccount && <span className="w-16 text-center">编辑</span>}
      </div>
      {visible.map(group => <article key={group[0].key} className="divide-y divide-dashed divide-slate-200">
        {group.map(row => {
          const { account, entry, direct, state: status } = row;
          const login = accountLoginLabel(account);
          return <div key={account.id} className={rowGrid + ' grid py-2.5 transition-colors hover:bg-blue-50/40 focus-within:bg-blue-50/40'}>
            <div className="min-w-0 space-y-1 [overflow-wrap:anywhere]">
              <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                <strong className="text-sm font-semibold">{account.name}</strong>
                <span className="rounded bg-slate-100 px-1.5 py-0.5 text-xs text-slate-600">{login}</span>
              </div>
              <p className="text-xs leading-5 text-slate-500">{accountAuthorizationLabel(account, data.authorizationTemplates)}</p>
            </div>
            <div className="col-span-full row-start-2 min-w-0 text-xs leading-5 [overflow-wrap:anywhere] @min-[43rem]/people:col-span-1 @min-[43rem]/people:col-start-2 @min-[43rem]/people:row-start-1">
              <AccountPermissions row={row} standalone={standalone} />
            </div>
            <div className="col-start-2 row-start-1 flex flex-col items-center gap-1 @min-[43rem]/people:col-start-3">
              <Badge className="rounded-md font-medium" color={colors[status]}>
                {standalone && (status === 'active' || status === 'none') ? entryStates[status] : accessStates[status]}
              </Badge>
              {!standalone && status !== 'unknown' && status !== 'disabled' &&
                <span className="text-xs leading-5 text-slate-500">{entry ? '页面可进入' : direct ? '仅独立申请入口' :
                  status === 'conditional' ? '仅交叉互查入口' : '页面不可进入'}</span>}
            </div>
            {onEditAccount && <Button type="button" variant="ghost" size="sm"
              className="col-start-3 row-start-1 min-h-10 w-16 gap-1 px-1 text-blue-700 hover:bg-blue-100 hover:text-blue-800 @min-[43rem]/people:col-start-4"
              aria-label={'编辑' + account.name + '的' + login} onClick={() => onEditAccount(account)}>
              <Pencil aria-hidden className="size-3.5" />编辑
            </Button>}
          </div>;
        })}
      </article>)}
      {!visible.length && <div className="p-6 text-center text-sm text-slate-500">
        <p>{rows.length ? '没有符合条件的人员' : '暂无账号'}</p>
        {(search || state || action) && <Button type="button" variant="link" size="sm" onClick={reset}>清空筛选</Button>}
      </div>}
    </div>
    <div className="flex flex-wrap items-center justify-between gap-2 text-sm text-slate-500">
      <span aria-live="polite">共 {groups.length} 组</span>
      <div className="flex items-center gap-2">
        <Button type="button" variant="outline" size="icon" aria-label="人员权限上一页" disabled={!current} onClick={() => setPage(current - 1)}><ChevronLeft /></Button>
        <span className="tabular-nums">{current + 1} / {pages}</span>
        <Button type="button" variant="outline" size="icon" aria-label="人员权限下一页" disabled={current + 1 === pages} onClick={() => setPage(current + 1)}><ChevronRight /></Button>
      </div>
    </div>
    <details className="text-xs leading-5 text-slate-500">
      <summary className="w-fit cursor-pointer hover:text-blue-700">计数与权限说明</summary>
      同一人员已核验的登录方式合并计数，逐个显示其权限。{standalone
        ? '这里只核对页面入口，具体办理权限由业务流程判断。' : '页面入口由多个功能共用时，以下只列当前功能的动作。'}
    </details>
  </section>;
}
