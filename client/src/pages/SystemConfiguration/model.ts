import { useCallback, useEffect, useRef, useState } from 'react';
import type { AccessConfigurationResponse, ConfigurationPerson, ManagedAccount } from '@shared/access-configuration.interface';
import type { AuthorizationTemplate } from '@shared/authorization-profile';
import { loadConfiguration, loadConfigurationPeople } from './api';
import type { PersonnelOverview } from '@shared/personnel-preview.interface';

export const ROLE_LABELS = { guest: '游客', site_member: '基地成员', professional_admin: '专业主管', professional_engineer: '专业工程师', admin: '管理员', editor: '子管理员', building_admin: '楼栋主管', inventory_admin: '库房管理员',
  purchase_admin: '采购与合同管理员', purchase_applicant: '采购申请人', construction_admin: '施工管理员', duty_editor: '值班编辑', supply_chain_admin: '采供存管理员' } as const;
export const CARD_LABELS = { purchase_manager: '采购经理审批', purchase_approvers: '旧采购审批人员', purchase_executor: '综合采购执行人', building_executor: '楼栋自采执行人',
  warehouse_responsible: '库房责任人员', warehouse_notify: '库房管理知会人', contract_notify: '合同通知人员' } as const;
export function accountStatus(account: { deleted: boolean; enabled: boolean; personnelActive?: boolean; permissionsRevoked?:boolean; guestLoginAllowed?:boolean; loginMethod?: ManagedAccount['loginMethod']; passwordConfigured?: boolean }): string {
  if (account.deleted) return '已删除';
  if (account.loginMethod === 'personnel-password' && (account.personnelActive === false || account.passwordConfigured === false)) return '姓名登录不可用';
  return account.permissionsRevoked ? account.guestLoginAllowed ? '仅游客登录' : '权限已收回' : account.personnelActive === false ? '人员表停用' : account.enabled ? '启用' : '停用';
}
export function accountAuthorizationKey(account: ManagedAccount): string {
  return account.authorizationBinding?.mode === 'follow' ? `template:${account.authorizationBinding.templateId}` : account.authorizationBinding?.mode === 'independent' ? 'independent' : `native:${account.role}`;
}
export function accountAuthorizationLabel(account: ManagedAccount, templates: readonly AuthorizationTemplate[] = []): string {
  const binding = account.authorizationBinding;
  if (binding?.mode === 'independent') return '自定义';
  if (binding?.mode === 'follow') {
    const template = templates.find(item => item.id === binding.templateId);
    if (!template) return '角色名称未加载 · 跟随';
    const duplicate = templates.some(item => item.id !== template.id && item.name === template.name);
    return `${template.name}${duplicate ? `（${template.id}）` : ''} · 跟随`;
  }
  return ROLE_LABELS[account.role];
}
export function useConfiguration() {
  const [data, setData] = useState<AccessConfigurationResponse>();
  const [people, setPeople] = useState<ConfigurationPerson[]>([]);
  const [error, setError] = useState('');
  const [peopleError, setPeopleError] = useState('');
  const [loading, setLoading] = useState(true);
  const [peopleLoading, setPeopleLoading] = useState(true);
  const [peopleCache, setPeopleCache] = useState<{ snapshotAt: number; stale: boolean; refreshing: boolean }>();
  const [personnelOverview, setPersonnelOverview] = useState<PersonnelOverview>();
  const sequence = useRef(0);
  const peopleSequence = useRef(0);
  const peoplePending = useRef<{ sequence: number; promise: Promise<void> } | undefined>(undefined);
  const metadata = useRef<{ appId: string; byId: Map<string, ManagedAccount> } | undefined>(undefined);
  const enrich = useCallback((value: AccessConfigurationResponse) => {
    const directory = metadata.current;
    if (!directory || directory.appId !== value.appId) return value;
    return { ...value, accounts: value.accounts.map(account => {
      if (account.kind !== 'feishu' || account.external || account.appId !== value.appId) return account;
      const person = directory.byId.get(account.id);
      if (!person?.openId || person.kind !== 'feishu' || person.external || person.appId !== account.appId ||
          account.identityHash !== person.identityHash || account.openId && account.openId !== person.openId) return account;
      if (account.version === person.version) return { ...account, name: person.name, openId: person.openId };
      // A policy edit increments the version without changing the verified Feishu identity.
      return account.identityHash && !account.openId ? { ...account, openId: person.openId } : account;
    }) };
  }, []);
  const refresh = useCallback(async () => {
    const request = ++sequence.current;
    setLoading(true); setError('');
    try {
      const result = await loadConfiguration();
      if (request === sequence.current) setData(current =>
        current && current.appId === result.appId && current.revision > result.revision ? current : enrich(result));
    }
    catch (failure) { if (request === sequence.current) setError((failure as Error).message); }
    finally { if (request === sequence.current) setLoading(false); }
  }, [enrich]);
  const refreshPeople = useCallback((): Promise<void> => {
    if (peoplePending.current?.sequence === peopleSequence.current) return peoplePending.current.promise;
    const request = ++peopleSequence.current;
    setPeopleLoading(true); setPeopleError('');
    const promise = (async () => {
    try {
      const result = await loadConfigurationPeople();
      if (request !== peopleSequence.current) return;
      metadata.current = { appId: result.appId, byId: new Map(result.accounts.map(account => [account.id, account])) };
      setPeople(result.people);
      setPeopleCache(result.displayCache);
      setPersonnelOverview(result.personnelOverview);
      setData(current => current && enrich(current));
    } catch (failure) { if (request === peopleSequence.current) { setPeopleError((failure as Error).message); setPeopleCache(current => current && ({ ...current, refreshing: false })); } }
    finally {
      if (request === peopleSequence.current) setPeopleLoading(false);
      if (peoplePending.current?.sequence === request) peoplePending.current = undefined;
    }
    })();
    peoplePending.current = { sequence: request, promise };
    return promise;
  }, [enrich]);
  useEffect(() => { void refresh(); void refreshPeople(); return () => { sequence.current += 1; peopleSequence.current += 1; }; }, [refresh, refreshPeople]);
  const commit = useCallback((value: AccessConfigurationResponse) => {
    sequence.current += 1;
    setLoading(false);
    setData(current => !current || value.revision >= current.revision ? enrich(value) : current);
  }, [enrich]);
  useEffect(() => {
    if (!peopleCache?.refreshing) return;
    let tries = 0;
    const timer = setInterval(() => { if (++tries > 12) { clearInterval(timer); setPeopleCache(current => current && ({ ...current, refreshing: false })); return; } void refreshPeople(); }, 5_000);
    return () => clearInterval(timer);
  }, [peopleCache?.refreshing, refreshPeople]);
  const sameApp = !data || metadata.current?.appId === data.appId;
  return { data, people: sameApp ? people : [], personnelOverview: sameApp ? personnelOverview : undefined,
    peopleCache: sameApp ? peopleCache : undefined, error, peopleError, loading, peopleLoading, refresh, refreshPeople, commit };
}
