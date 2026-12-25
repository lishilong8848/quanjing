import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertCircle, Check, Download, ExternalLink, Pencil, Plus, RefreshCw, RotateCcw, Search, X } from 'lucide-react';
import { useAccess } from '@/access/AccessProvider';
import { hasSignedInSelfServiceIdentity } from '@/access/access-policy';
import { AlertDialog, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from '@/components/ui/alert-dialog';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { SheetClose, SheetTitle } from '@/components/ui/sheet';
import {
  directoryGroups, EMERGENCY_CONTACTS_SOURCE_URL, EMERGENCY_DUTY_BUILDINGS,
  type DirectoryGroup, type EmergencyContact, type EmergencyDirectorySnapshot, type RenamePositionRequest,
} from '@shared/emergency-contacts';
import { canReadEmergencyContacts, emergencyContactsScope } from './access';
import { ContactEditor, editContact, type ContactDraft } from './ContactEditor';
import { DirectoryList, directoryGroupKey, directoryListRows, matchesDirectoryKeyword } from './DirectoryList';
import { createDirectoryRequestId, directoryApi, DirectoryRequestError } from './api';
import './emergency-contacts.css';

function formatSyncTime(value: string): string {
  return new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' }).format(new Date(value));
}

function errorMessage(error: unknown): string {
  if (error instanceof TypeError) return '暂时无法连接通讯录服务，请核对后重试。';
  return error instanceof Error ? error.message : '操作失败，请重试。';
}

async function copyPhone(value: string): Promise<void> {
  if (navigator.clipboard?.writeText) {
    try { await navigator.clipboard.writeText(value); return; } catch { /* Older or restricted browser: try the native selection copy below. */ }
  }
  const input = document.createElement('textarea');
  input.value = value;
  input.style.cssText = 'position:fixed;left:-9999px;top:0;';
  input.readOnly = true;
  document.body.appendChild(input);
  try {
    input.select();
    if (!document.execCommand('copy')) throw new Error('复制失败，请手动选择电话号码复制。');
  } finally { input.remove(); }
}

export default function EmergencyContactsPage() {
  const access = useAccess();
  if (access.isLoading || access.isConfirmingIdentity || access.isChangingIdentity) return <main className="ed-page"><div className="ed-state"><RefreshCw className="ed-spinner" /> 正在确认登录身份</div></main>;
  if (!hasSignedInSelfServiceIdentity(access)) return <main className="ed-page"><div className="ed-state">请登录后查看应急通讯录。</div></main>;
  if (!canReadEmergencyContacts(access)) return <main className="ed-page"><div className="ed-state">当前账号无应急通讯录查看权限。</div></main>;
  const scope = emergencyContactsScope(access);
  return <DirectoryView key={scope} scope={scope} />;
}

export function DirectoryView({ scope, drawer = false, onBusyChange }: {
  scope: string; drawer?: boolean; onBusyChange?: (busy: boolean) => void;
}) {
  const queryClient = useQueryClient();
  const key = useMemo(() => ['emergency-contacts', scope], [scope]);
  const [keyword, setKeyword] = useState('');
  const [groupFilter, setGroupFilter] = useState('');
  const [specialtyFilter, setSpecialtyFilter] = useState('');
  const [buildingFilter, setBuildingFilter] = useState('');
  const [draft, setDraft] = useState<ContactDraft | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<EmergencyContact | null>(null);
  const [groupDraft, setGroupDraft] = useState<{ group: DirectoryGroup; name: string } | null>(null);
  const [positionDraft, setPositionDraft] = useState<RenamePositionRequest | null>(null);
  const [updaterDraft, setUpdaterDraft] = useState<{ original: string; name: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const active = useRef(true);
  const running = useRef(false);
  const operation = useRef<AbortController | null>(null);
  const query = useQuery({
    queryKey: key,
    queryFn: ({ signal }) => directoryApi.list(signal),
    staleTime: 10000,
    refetchInterval: busy ? false : 15000,
    refetchOnMount: 'always', refetchOnWindowFocus: 'always', retry: false,
    gcTime: 0,
  });

  useEffect(() => {
    active.current = true;
    return () => { active.current = false; operation.current?.abort(); };
  }, []);
  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(''), 4500);
    return () => window.clearTimeout(timer);
  }, [notice]);

  const accessDenied = query.error instanceof DirectoryRequestError && (query.error.status === 401 || query.error.status === 403);
  const data = accessDenied ? undefined : query.data;
  const groups = useMemo(() => data ? directoryGroups(data.groups, data.contacts) : [], [data]);
  const rows = useMemo(() => directoryListRows(groups), [groups]);
  const activeGroup = groups.find(group => directoryGroupKey(group) === groupFilter);
  const specialties = [...new Set([...rows.map(row => row.specialty), specialtyFilter].filter(Boolean))];
  const buildings = EMERGENCY_DUTY_BUILDINGS.filter(building => building === buildingFilter || rows.some(row => row.buildings.includes(building)));
  const visibleRows = rows.filter(row => (!activeGroup || directoryGroupKey(row.group) === groupFilter) &&
    (!specialtyFilter || row.specialty === specialtyFilter) && (!buildingFilter || row.buildings.includes(buildingFilter)) &&
    matchesDirectoryKeyword(row, keyword));
  const filtered = !!(keyword.trim() || activeGroup || specialtyFilter || buildingFilter);

  async function perform<T>(action: (signal: AbortSignal) => Promise<T>, success: string, options: {
    reload?: boolean; onSuccess?: (result: T) => void; onFailure?: (error: unknown) => void;
  } = {}): Promise<boolean> {
    if (running.current) return false;
    running.current = true;
    setBusy(true);
    onBusyChange?.(true);
    setError('');
    setNotice('');
    const controller = new AbortController();
    operation.current = controller;
    try {
      await queryClient.cancelQueries({ queryKey: key, exact: true });
      const result = await action(controller.signal);
      if (!active.current || controller.signal.aborted) return false;
      options.onSuccess?.(result);
      setNotice(success);
      if (options.reload !== false) await queryClient.invalidateQueries({ queryKey: key, exact: true });
      return true;
    } catch (failure) {
      if (active.current && !controller.signal.aborted) {
        setError(errorMessage(failure));
        options.onFailure?.(failure);
        if (options.reload !== false) void queryClient.invalidateQueries({ queryKey: key, exact: true });
      }
      return false;
    } finally {
      running.current = false;
      if (operation.current === controller) operation.current = null;
      if (active.current) { setBusy(false); onBusyChange?.(false); }
    }
  }

  const Container = drawer ? 'div' : 'main';
  const Heading = drawer ? SheetTitle : 'h1';
  const containerClass = drawer ? 'ed-page ed-page--drawer' : 'ed-page';
  const close = drawer && <SheetClose asChild>
    <button type="button" className="ed-icon-button ed-close" aria-label="关闭应急通讯录" disabled={busy}><X /></button>
  </SheetClose>;
  if (!data) return <Container className={containerClass}>
    <div className="ed-toolbar"><Heading className="ed-page-heading">南通机房应急通讯录</Heading>{close}</div>
    <div className="ed-state" role="status">
      {query.isError ? <><AlertCircle /><span>{errorMessage(query.error)}</span>
        {!accessDenied && <button type="button" className="ed-button" onClick={() => void query.refetch()}>重新读取</button>}</>
        : <><RefreshCw className="ed-spinner" />正在读取飞书应急通讯录</>}
    </div>
  </Container>;

  const { permissions } = data;
  const clearError = () => { setError(''); setNotice(''); };

  function add() {
    clearError();
    setDraft({ mode: 'create', requestId: createDirectoryRequestId(), values: {
      group: activeGroup?.id ? activeGroup.name : '',
      role: data!.roles.includes('成员') ? '成员' : data!.roles[0] || '', position: '',
      name: '', phone: '', backupName: '', backupPhone: '',
    } });
  }

  function saveContact() {
    if (!draft) return;
    const pending = draft;
    if (pending.mode === 'create') {
      void perform(signal => directoryApi.create({ requestId: pending.requestId, values: pending.values }, signal), '人员已新增并同步至飞书', {
        onSuccess: () => setDraft(null),
        onFailure: failure => { if (!(failure instanceof DirectoryRequestError) || failure.status >= 500) setDraft({ ...pending, uncertain: true }); },
      });
    } else {
      void perform(signal => directoryApi.update(pending.id, { values: pending.values, revision: pending.revision }, signal), '人员信息已同步至飞书', { onSuccess: () => setDraft(null) });
    }
  }

  function renamePosition(group: string, position: string) {
    clearError();
    setPositionDraft({ group, previousName: position, name: position, records: data!.contacts.filter(contact => contact.group === group && contact.position === position).map(({ id, revision }) => ({ id, revision })) });
  }

  function savePosition(event: FormEvent) {
    event.preventDefault();
    if (positionDraft) void perform(signal => directoryApi.renamePosition(positionDraft, signal), '岗位名称已同步至飞书', { onSuccess: () => setPositionDraft(null) });
  }

  function saveGroup(event: FormEvent) {
    event.preventDefault();
    if (!groupDraft) return;
    const { group, name } = groupDraft;
    if (name.trim() && name.trim() !== group.name) {
      void perform(signal => directoryApi.renameGroup(group.id, { previousName: group.name, name: name.trim() }, signal),
        '组别名称已同步至飞书', { onSuccess: () => setGroupDraft(null) });
    }
  }

  function saveUpdater(event: FormEvent) {
    event.preventDefault();
    if (!updaterDraft) return;
    void perform(signal => directoryApi.updateUpdater(updaterDraft.name, updaterDraft.original, signal), '更新人已保存', { onSuccess: () => setUpdaterDraft(null) });
  }

  function refresh(reset = false) {
    if (reset) {
      setKeyword(''); setGroupFilter(''); setSpecialtyFilter(''); setBuildingFilter(''); setUpdaterDraft(null);
    }
    if (permissions.refresh) void perform(signal => directoryApi.refresh(signal), '已读取飞书最新通讯录', { reload: false, onSuccess: result => queryClient.setQueryData(key, result) });
    else { clearError(); void query.refetch(); }
  }

  function exportExcel() {
    void perform(signal => directoryApi.exportExcel(signal), 'Excel 已生成', { reload: false, onSuccess: ({ blob, fileName }) => {
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = url; anchor.download = fileName;
      document.body.appendChild(anchor);
      anchor.click(); anchor.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    } });
  }

  function copy(value: string) {
    clearError();
    void copyPhone(value).then(() => setNotice('电话号码已复制'), failure => setError(errorMessage(failure)));
  }

  return <Container className={containerClass}>
    <div className="ed-toolbar">
      <div className="ed-title-block">
        <Heading className="ed-page-heading">南通机房应急通讯录</Heading>
        <div className="ed-source-line">
          <span>更新时间 {data.month}（北京时间）</span>
          <div className="ed-updater-line">
            <span>更新人</span>
            {updaterDraft ? <form className="ed-inline-form" onSubmit={saveUpdater}>
              <input autoFocus value={updaterDraft.name} aria-label="更新人" onChange={event => setUpdaterDraft({ ...updaterDraft, name: event.target.value })} maxLength={80} disabled={busy} required />
              <button type="submit" className="ed-icon-button" aria-label="保存更新人" disabled={busy}><Check /></button>
              <button type="button" className="ed-icon-button" aria-label="取消更新人修改" disabled={busy} onClick={() => { setUpdaterDraft(null); clearError(); }}><X /></button>
            </form> : permissions.update ? <button type="button" className="ed-updater" aria-label="修改更新人" title="修改更新人" disabled={busy}
              onClick={() => { clearError(); setUpdaterDraft({ original: data.updater, name: data.updater }); }}><b>{data.updater}</b><Pencil /></button>
              : <b>{data.updater}</b>}
          </div>
        </div>
      </div>
      <div className="ed-toolbar-actions">
        {permissions.create && <button type="button" className="ed-button" onClick={add} disabled={busy}><Plus />新增人员</button>}
        {permissions.export && <button type="button" className="ed-button" disabled={busy} onClick={exportExcel}><Download />导出 Excel</button>}
        {close}
      </div>
    </div>
    <div className="ed-search-row">
      <div className="ed-search"><Search aria-hidden="true" />
        <input type="search" aria-label="搜索姓名、岗位、楼栋或电话" value={keyword} onChange={event => setKeyword(event.target.value)} placeholder="搜索姓名、岗位、楼栋或电话" />
        {keyword && <button type="button" aria-label="清空搜索" className="ed-icon-button" onClick={() => setKeyword('')}><X /></button>}
      </div>
      <select aria-label="专业" value={specialtyFilter} onChange={event => setSpecialtyFilter(event.target.value)}>
        <option value="">全部专业</option>
        {specialties.map(specialty => <option key={specialty}>{specialty}</option>)}
      </select>
      <select aria-label="楼栋" value={buildingFilter} onChange={event => setBuildingFilter(event.target.value)}>
        <option value="">全部楼栋</option>
        {buildings.map(building => <option key={building}>{building}</option>)}
      </select>
    </div>
    <div className="ed-group-bar">
      <div className="ed-group-filters" role="group" aria-label="按应急组别筛选">
        <button type="button" aria-pressed={!activeGroup} onClick={() => setGroupFilter('')}>全部</button>
        {groups.map(group => <button key={directoryGroupKey(group)} type="button" aria-pressed={activeGroup === group}
          onClick={() => setGroupFilter(directoryGroupKey(group))}>{group.name}</button>)}
      </div>
      {activeGroup?.id && permissions.update && <button type="button" className="ed-icon-button" aria-label="修改组别名称" title="修改组别名称"
        disabled={busy} onClick={() => { clearError(); setGroupDraft({ group: activeGroup, name: activeGroup.name }); }}><Pencil /></button>}
    </div>
    <div className="ed-list-meta">
      <span>共 {visibleRows.length} 条联系人</span>
      <div className="ed-sync-actions">
        {filtered && <button type="button" className="ed-sync-status" disabled={busy} onClick={() => refresh(true)}><RotateCcw />重置筛选</button>}
        <span className="ed-last-sync">最近成功同步 {formatSyncTime(data.syncedAt)}</span>
        <button type="button" className={`ed-sync-status${query.isError ? ' ed-sync-status--error' : ''}`} disabled={busy || query.isFetching} onClick={() => refresh()}>
          <RefreshCw className={query.isFetching ? 'ed-spinner' : ''} />{query.isError ? '重试同步' : query.isFetching ? '正在同步' : '同步飞书'}
        </button>
        <a className="ed-source-link" href={EMERGENCY_CONTACTS_SOURCE_URL} target="_blank" rel="noreferrer">飞书台账<ExternalLink /></a>
      </div>
    </div>
    {query.isError && <div className="ed-page-notice ed-form-warning" role="status"><AlertCircle />飞书数据暂时读取失败，当前显示最近一次成功同步的通讯录。{errorMessage(query.error)}</div>}
    {data.dutyRosterState && data.dutyRosterState !== 'fresh' && <div className="ed-page-notice ed-form-warning" role="status"><AlertCircle />{data.dutyRosterState === 'stale' ? '人员班组暂时读取失败，当前显示最近一次已匹配的楼栋和班组。' : '人员表暂时无法读取，值班联系人可正常查看，楼栋和班组等待同步。'}</div>}
    {notice && <div className="ed-page-notice ed-notice-success" role="status"><Check />{notice}</div>}
    {error && !draft && !deleteTarget && !positionDraft && !groupDraft && <div className="ed-page-notice ed-form-error" role="alert"><AlertCircle />{error}</div>}
    {visibleRows.length > 0
      ? <DirectoryList rows={visibleRows} permissions={permissions} busy={busy} onCopy={copy}
        onEdit={contact => { clearError(); setDraft(editContact(contact)); }}
        onRenamePosition={contact => renamePosition(contact.group, contact.position)}
        onRemove={contact => { clearError(); setDeleteTarget(contact); }} />
      : <div className="ed-state" role="status">{filtered ? '未找到匹配的联系人。' : '飞书通讯录暂无联系人。'}</div>}
    <ContactEditor draft={draft} directory={data} busy={busy} error={error} onChange={value => { setDraft(value); if (!('uncertain' in value && value.uncertain)) setError(''); }} onClose={() => { setDraft(null); setError(''); }} onSave={saveContact}/>
    <AlertDialog open={!!deleteTarget} onOpenChange={open => { if (!open && !busy) { setDeleteTarget(null); setError(''); } }}>
      <AlertDialogContent className="ed-dialog">
        <AlertDialogHeader><AlertDialogTitle>删除联系人</AlertDialogTitle><AlertDialogDescription>确定删除「{deleteTarget?.name || '该联系人'}」在「{deleteTarget?.group || '未分组'}」的这条记录？此操作会同步删除飞书原表记录。</AlertDialogDescription></AlertDialogHeader>
        {error && <p className="ed-form-error" role="alert">{error}</p>}
        <AlertDialogFooter><AlertDialogCancel disabled={busy}>取消</AlertDialogCancel><button type="button" className="ed-button ed-button--danger" disabled={busy || !permissions.delete} onClick={() => { if (deleteTarget) void perform(signal => directoryApi.remove(deleteTarget.id, deleteTarget.revision, signal), '人员记录已删除', { onSuccess: () => setDeleteTarget(null) }); }}>{busy ? '正在删除…' : '确认删除'}</button></AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
    <Dialog open={!!groupDraft} onOpenChange={open => { if (!open && !busy) { setGroupDraft(null); clearError(); } }}>
      <DialogContent className="ed-dialog">
        <DialogHeader><DialogTitle>修改组别名称</DialogTitle><DialogDescription>组别名称会同步至飞书应急通讯录。</DialogDescription></DialogHeader>
        {groupDraft && <form className="ed-position-form" onSubmit={saveGroup}>
          <label>组别名称<input autoFocus value={groupDraft.name} onChange={event => setGroupDraft({ ...groupDraft, name: event.target.value })} disabled={busy} required maxLength={100} /></label>
          {error && <div className="ed-form-error" role="alert">{error}</div>}
          <DialogFooter><button type="button" className="ed-button" disabled={busy} onClick={() => { setGroupDraft(null); clearError(); }}>取消</button>
            <button type="submit" className="ed-button ed-button--primary" disabled={busy || !permissions.update || !groupDraft.name.trim() || groupDraft.name.trim() === groupDraft.group.name}>
              {busy ? '正在同步…' : '保存至飞书'}
            </button>
          </DialogFooter>
        </form>}
      </DialogContent>
    </Dialog>
    <Dialog open={!!positionDraft} onOpenChange={open => { if (!open && !busy) { setPositionDraft(null); setError(''); } }}>
      <DialogContent className="ed-dialog">
        <DialogHeader><DialogTitle>修改岗位名称</DialogTitle><DialogDescription>将修改「{positionDraft?.group || '未分组'}」中该岗位的 {positionDraft?.records.length || 0} 条飞书记录。</DialogDescription></DialogHeader>
        {positionDraft && <form className="ed-position-form" onSubmit={savePosition}>
          <label>岗位名称<input autoFocus value={positionDraft.name} onChange={event => setPositionDraft({ ...positionDraft, name: event.target.value })} disabled={busy} required maxLength={5000} /></label>
          {error && <div className="ed-form-error" role="alert">{error}</div>}
          <DialogFooter><button type="button" className="ed-button" disabled={busy} onClick={() => { setPositionDraft(null); setError(''); }}>取消</button><button type="submit" className="ed-button ed-button--primary" disabled={busy || !permissions.update || !positionDraft.name.trim() || positionDraft.name === positionDraft.previousName}>{busy ? '正在同步…' : '保存至飞书'}</button></DialogFooter>
        </form>}
      </DialogContent>
    </Dialog>
  </Container>;
}
