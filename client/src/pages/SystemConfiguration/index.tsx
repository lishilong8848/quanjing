import { ProfileChanges } from '../PersonalCenter/ProfileChanges';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Settings, RefreshCw, Loader2, CloudCog } from 'lucide-react';
import { toast } from 'sonner';
import { useLocation } from 'react-router-dom';
import { useAccess } from '@/access/AccessProvider';
import { Button } from '@/components/ui/button';
import { Tabs, TabsContent } from '@/components/ui/tabs';
import { getAdminArchiveCorrectionSummary, getAdminPermissionRequestSummary } from '@/api/personal-access';
import type { AccessConfigurationResponse, ManagedAccount } from '@shared/access-configuration.interface';
import type { PersonnelPermissionRequest, PersonnelRequestCapacity } from '@shared/personnel-permission-request.interface';
import { RolesPanel } from './RolesPanel';
import { useAuthorizationRoles } from './role-model';
import { businessModuleDefinition, type BusinessModule } from '@shared/business-permissions';
import { isStandalonePage } from './feature-access';
import { FeaturePermissionsPanel } from './FeaturePermissionsPanel';
import { PermissionMatrixPanel } from './PermissionMatrixPanel';
import { AccountPanel } from './AccountPanel';
import { AccountEditor } from './AccountEditor';
import { CardPanel } from './CardPanel';
import { useConfiguration } from './model';
import './configuration.css';
import { synchronizePersonnel } from './api';
import { PersonnelOverviewPanel } from './PersonnelOverviewPanel';
import { PersonnelPreviewPanel } from './PersonnelPreviewPanel';
import { PersonnelHandoverPanel } from './PersonnelHandoverPanel';
import { PersonnelSourcePanel } from './PersonnelSourcePanel';
import { PermissionRequestsPanel } from './PermissionRequestsPanel';
import { ArchiveCorrectionsPanel } from './ArchiveCorrectionsPanel';
import { ConfigurationNavigation } from './ConfigurationNavigation';
import { AuditPanel } from './AuditPanel';
import { permissionRequestLocation } from './permission-request-navigation';
import { PersonnelDisplayStatus } from './PersonnelDisplayStatus';
import { accountDirectoryUnconfirmed, isExternalFeishuAccount } from './configuration-helpers';

export default function SystemConfigurationPage() {
  const location = useLocation();
  const requestLocation = useMemo(() => permissionRequestLocation(location.search), [location.search]);
  const configuration = useConfiguration();
  const roles = useAuthorizationRoles(configuration.data?.revision, configuration.data?.authorizationTemplates);
  const { accountId, authorizationVersion, refreshSession, displayName } = useAccess();
  const [tab, setTab] = useState(() => requestLocation?.tab || 'accounts');
  const [editor, setEditor] = useState<{ account?: ManagedAccount; external?: boolean; initialPage?: string; initialModule?: BusinessModule; requestContext?: PersonnelPermissionRequest }>();
  const [visited, setVisited] = useState(() => new Set(['accounts', ...(requestLocation ? [requestLocation.tab] : [])]));
  const [previewGeneration, setPreviewGeneration] = useState(0);
  const [permissionPending, setPermissionPending] = useState<number>(), [correctionPending, setCorrectionPending] = useState<number>();
  const [permissionCapacity, setPermissionCapacity] = useState<PersonnelRequestCapacity>(), [correctionCapacity, setCorrectionCapacity] = useState<PersonnelRequestCapacity>();
  const countEpoch = useRef({ permission: 0, correction: 0 });
  const setPermissionCount = useCallback((count: number) => { countEpoch.current.permission++; setPermissionPending(count); }, []);
  const setCorrectionCount = useCallback((count: number) => { countEpoch.current.correction++; setCorrectionPending(count); }, []);
  const refresh = useCallback(() => { setPreviewGeneration(value => value + 1); void configuration.refresh(); void configuration.refreshPeople(); void roles.refresh(); }, [configuration.refresh, configuration.refreshPeople, roles.refresh]);
  const changeTab = useCallback((next: string) => { setVisited(current => new Set([...current, next])); setTab(next); }, []);
  useEffect(() => { if (requestLocation) changeTab(requestLocation.tab); }, [requestLocation, location.key, changeTab]);
  const permissionGranted = useCallback(async () => {
    setPreviewGeneration(value => value + 1);
    await Promise.all([configuration.refresh(), roles.refresh(), refreshSession()]);
  }, [configuration.refresh, roles.refresh, refreshSession]);
  const groupedAccounts = useMemo(() => {
    const accounts = configuration.data?.accounts || [];
    return { internal: accounts.filter(account => !isExternalFeishuAccount(account) && account.loginMethod !== 'personnel-password'), external: accounts.filter(isExternalFeishuAccount), employees: accounts.filter(account => account.loginMethod === 'personnel-password') };
  }, [configuration.data?.accounts]);
  const directoryUnconfirmedIds = useMemo(() => {
    const known = new Set(configuration.people.map(person => person.openId));
    return new Set(groupedAccounts.internal.filter(account => accountDirectoryUnconfirmed(account, known)).map(account => account.id));
  }, [groupedAccounts.internal, configuration.people]);
  const editAccount = useCallback((account?: ManagedAccount) => setEditor({ account }), []);
  const editExternal = useCallback((account?: ManagedAccount) => setEditor({ account, external: true }), []);
  const showAccounts = useCallback(() => changeTab('accounts'), [changeTab]);
  const showSource = useCallback(() => changeTab('source'), [changeTab]);
  const cardsSaved = useCallback((result: AccessConfigurationResponse) => { configuration.commit(result); toast.success('卡片人员已保存'); }, [configuration.commit]);
  const [handoverFrom, setHandoverFrom] = useState<string>();
  const [syncing, setSyncing] = useState(false), [syncError, setSyncError] = useState('');
  const syncPending = useRef(false);
  async function syncPersonnel() {
    if (syncPending.current) return;
    syncPending.current = true; setSyncing(true); setSyncError('');
    try { configuration.commit(await synchronizePersonnel()); void configuration.refreshPeople(); }
    catch (failure) { setSyncError((failure as Error).message); }
    finally { syncPending.current = false; setSyncing(false); }
  }
  useEffect(() => {
    if (!configuration.data) return;
    const permissionEpoch = ++countEpoch.current.permission, correctionEpoch = ++countEpoch.current.correction;
    let alive = true;
    void getAdminPermissionRequestSummary().then(value => { if (alive && permissionEpoch === countEpoch.current.permission) { setPermissionPending(value.pending); setPermissionCapacity(value.capacity); } }, () => {});
    void getAdminArchiveCorrectionSummary().then(value => { if (alive && correctionEpoch === countEpoch.current.correction) { setCorrectionPending(value.pending); setCorrectionCapacity(value.capacity); } }, () => {});
    return () => { alive = false; };
  }, [accountId, configuration.data?.revision, previewGeneration]);
  useEffect(() => { window.addEventListener('configuration-refresh-request', refresh); return () => window.removeEventListener('configuration-refresh-request', refresh); }, [refresh]);
  const saved = useCallback((result: AccessConfigurationResponse, editedId?: string) => {
    configuration.commit(result); setEditor(undefined); toast.success('配置已保存');
    const current = result.accounts.find(account => account.id === accountId);
    if (!accountId || accountId === editedId || current && current.version !== authorizationVersion) void refreshSession();
  }, [configuration.commit, accountId, authorizationVersion, refreshSession]);
  const sync = configuration.data?.personnelSync;
  return <main className="configuration-page mx-auto w-full max-w-[1480px] space-y-4 px-3 py-4 sm:px-5 lg:px-8 lg:py-6">
    <header className="config-toolbar">
      <div className="flex min-w-0 items-center gap-3">
        <span className="config-brand"><Settings className="size-5" aria-hidden /></span>
        <div className="min-w-0"><h1 className="text-xl font-semibold tracking-tight text-slate-900">系统配置</h1>
          <p className="max-w-56 truncate text-xs text-slate-500">{displayName || '管理员共享入口'}</p></div>
      </div>
      <div className="config-sync">
        <CloudCog aria-hidden className="size-5 shrink-0 text-slate-500" />
        <div className="min-w-0 text-xs leading-5">
          <p className="font-medium text-slate-800">人员权限同步 · 每日 02:00</p>
          <p className="text-slate-500" role="status">{syncing ? '正在同步，现有授权保持' : sync?.lastSuccessAt ? '上次成功 '+new Date(sync.lastSuccessAt).toLocaleString('zh-CN',{hour12:false}) : '尚未同步'}</p>
        </div>
        <Button variant="ghost" size="sm" className="ml-auto text-primary" disabled={syncing || !configuration.data} onClick={()=>void syncPersonnel()}>
          {syncing && <Loader2 className="size-4 animate-spin"/>}{syncing?'同步中…':'立即同步'}
        </Button>
      </div>
      <Button variant="outline" className="justify-self-end bg-white" disabled={configuration.loading} onClick={refresh}>
        {configuration.loading?<Loader2 className="size-4 animate-spin"/>:<RefreshCw className="size-4"/>}刷新
      </Button>
    </header>
    {configuration.error && <p className="rounded-lg border border-destructive/30 bg-destructive/5 p-3 text-sm text-destructive" role="alert">{configuration.error}</p>}
    {(syncError || sync?.status === 'error') && <p role="alert" className="text-sm text-destructive">{syncError || sync?.error}</p>}
    {sync?.status === 'success' && sync.warning && <p role="status" className="text-sm text-amber-800">{sync.warning}</p>}
    {configuration.loading && !configuration.data ? <div className="rounded-lg border bg-card p-10 text-center text-muted-foreground" role="status">正在加载配置…</div> : configuration.data && <Tabs value={tab} onValueChange={changeTab} className="gap-4">
      <ConfigurationNavigation tab={tab} onChange={changeTab} permissionPending={permissionPending} correctionPending={correctionPending} />
      {[{ name: '权限申请', capacity: permissionCapacity, tab: 'permission-requests' }, { name: '资料纠错', capacity: correctionCapacity, tab: 'archive-corrections' }].filter(item => item.capacity && item.capacity.level !== 'normal').map(item => <div key={item.tab} role="status" className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm text-amber-950"><p>{item.name}记录{item.capacity!.level === 'full' ? '容量已满' : '接近容量上限'}：{item.capacity!.requests} / {item.capacity!.maxRequests} 条。请及时核对并导出记录，系统不会自动清理。</p><Button variant="outline" size="sm" onClick={() => changeTab(item.tab)}>查看记录</Button></div>)}
      {configuration.peopleLoading ? <p className="text-xs text-muted-foreground" role="status">人员资料正在更新，现有配置可继续编辑。</p> : configuration.peopleError && <div className="flex flex-wrap items-center gap-2 text-xs text-destructive" role="alert"><span>人员资料加载失败，现有配置保留。{configuration.peopleError}</span><Button variant="link" size="sm" className="h-auto p-0" onClick={() => void configuration.refreshPeople()}>重试</Button></div>}
      <PersonnelDisplayStatus cache={configuration.peopleCache} onRetry={() => void configuration.refreshPeople()} />
      <TabsContent value="profile-changes" forceMount className="data-[state=inactive]:hidden">{visited.has('profile-changes') && <ProfileChanges admin focusRequestId={requestLocation?.tab === 'profile-changes' ? requestLocation.requestId : undefined} focusNavigationKey={location.key} />}</TabsContent>
      <TabsContent value="permission-requests" forceMount className="data-[state=inactive]:hidden">{visited.has('permission-requests') && <PermissionRequestsPanel key={accountId || 'legacy'} revision={configuration.data.revision} onPendingCount={setPermissionCount} focusRequestId={requestLocation?.tab === 'permission-requests' ? requestLocation.requestId : undefined} focusNavigationKey={location.key} onGranted={permissionGranted} onEditAccount={(id, requestContext) => { const account = configuration.data?.accounts.find(item => item.id === id); if (!account) return false; setEditor({ account, requestContext }); return true; }} />}</TabsContent>
      <TabsContent value="accounts" forceMount className="data-[state=inactive]:hidden"><AccountPanel accounts={groupedAccounts.internal} allAccounts={configuration.data.accounts} appId={configuration.data.appId} templates={roles.data?.roles} directoryUnconfirmedIds={directoryUnconfirmedIds} onEdit={editAccount} /></TabsContent>
      <TabsContent value="external" forceMount className="data-[state=inactive]:hidden">{visited.has('external') && <AccountPanel accounts={groupedAccounts.external} allAccounts={configuration.data.accounts} appId={configuration.data.appId} templates={roles.data?.roles} external onEdit={editExternal} />}</TabsContent>
      <TabsContent value="external-employees" forceMount className="data-[state=inactive]:hidden">{visited.has('external-employees') && <AccountPanel accounts={groupedAccounts.employees} allAccounts={configuration.data.accounts} appId={configuration.data.appId} templates={roles.data?.roles} personnelPassword onEdit={editAccount} />}</TabsContent>
      <TabsContent value="cards" forceMount className="data-[state=inactive]:hidden">{visited.has('cards') && <CardPanel key={accountId || 'legacy'} refreshGeneration={previewGeneration} data={configuration.data} people={configuration.people} onSaved={cardsSaved} onAccounts={showAccounts} onSource={showSource} />}</TabsContent>
      <TabsContent value="roles" forceMount className="data-[state=inactive]:hidden">{visited.has('roles') && <RolesPanel roles={roles.data} accounts={configuration.data.accounts} revision={configuration.data.revision} loading={roles.loading} error={roles.error} onRefresh={refresh} onSaved={result => { configuration.commit(result); void roles.refresh(); void refreshSession(); toast.success('角色已保存'); }} />}</TabsContent>
      <TabsContent value="features"><FeaturePermissionsPanel data={configuration.data} onRefresh={refresh} onSaved={saved}
        onEditAccount={(account,feature)=>setEditor({account,external:isExternalFeishuAccount(account),
          ...(isStandalonePage(feature) ? {initialPage:feature} : {initialPage:businessModuleDefinition(feature).page,initialModule:feature})})} /></TabsContent>
      <TabsContent value="matrix"><PermissionMatrixPanel data={configuration.data} templates={roles.data?.roles} onEditAccount={editAccount} /></TabsContent>
      <TabsContent value="personnel" forceMount className="data-[state=inactive]:hidden">{visited.has('personnel') && <PersonnelOverviewPanel overview={configuration.personnelOverview} templates={roles.data?.roles} loading={configuration.peopleLoading || configuration.peopleCache?.refreshing === true} error={configuration.peopleError} onRefresh={() => void configuration.refreshPeople()} onPreview={id => { setHandoverFrom(id); changeTab('handover-preview'); }} />}</TabsContent>
      <TabsContent value="source" forceMount className="data-[state=inactive]:hidden">{visited.has('source') && <PersonnelSourcePanel key={accountId || 'legacy'} data={configuration.data} accountId={accountId || 'legacy'} onSaved={configuration.commit} />}</TabsContent>
      <TabsContent value="archive-corrections" forceMount className="data-[state=inactive]:hidden">{visited.has('archive-corrections') && <ArchiveCorrectionsPanel key={accountId || 'legacy'} onPendingCount={setCorrectionCount} />}</TabsContent>
      <TabsContent value="handover-preview" forceMount className="data-[state=inactive]:hidden">{visited.has('handover-preview') && <PersonnelPreviewPanel overview={configuration.personnelOverview} initialFrom={handoverFrom} revision={configuration.data.revision} onBack={() => changeTab('personnel')} onRefresh={() => void configuration.refreshPeople()} />}</TabsContent>
      <TabsContent value="handover" forceMount className="data-[state=inactive]:hidden">{visited.has('handover') && <PersonnelHandoverPanel key={accountId || 'legacy'} overview={configuration.personnelOverview} accountId={accountId || 'legacy'} onRefresh={() => void configuration.refreshPeople()} />}</TabsContent>
      <TabsContent value="audit" forceMount className="data-[state=inactive]:hidden">{visited.has('audit') && <AuditPanel rows={configuration.data.audit} />}</TabsContent>
    </Tabs>}
    {editor && configuration.data && <AccountEditor key={editor.account?.id || 'new'} account={editor.account} initialPage={editor.initialPage} initialModule={editor.initialModule} requestContext={editor.requestContext} external={editor.external} data={configuration.data} people={configuration.people} roles={roles.data} rolesLoading={roles.loading} rolesError={roles.error} onRefreshRoles={refresh} onClose={() => setEditor(undefined)} onSaved={saved} />}
  </main>;
}
