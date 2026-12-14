import { DiscardPermissionDraft } from './DiscardPermissionDraft';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Check, ChevronLeft, ChevronRight, ClipboardCheck, Layers3, Loader2, ShieldCheck, Users, UserPlus, X } from 'lucide-react';
import { BUSINESS_ACTION_LABELS, BUSINESS_PERMISSION_CATALOG, businessModuleDefinition, configurableBusinessActions, type BusinessModule } from '@shared/business-permissions';
import { standalonePages, isStandalonePage, type FeatureSelection } from './feature-access';
import { BUILDING_ADMIN_BUILDINGS } from '@shared/access-control.interface';
import { PROFESSIONAL_SPECIALTIES } from '@shared/professional-access';
import type { AccessConfigurationResponse, ManagedAccount } from '@shared/access-configuration.interface';
import { featureGrantActions, type FeatureGrant } from '@shared/feature-authorization';
import { canReceiveFeatureGrant, type FeatureGrantPreview, type FeatureGrantRequest } from '@shared/feature-access-request';
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import { Button } from '@/components/ui/button';
import { accountAuthorizationLabel } from './model';
import { accountAssignmentLabel, groupLinkedAccounts } from './configuration-helpers';
import { FeatureAccessList } from './FeatureAccessList';
import { PermissionNavigation, PermissionSearch } from './PermissionNavigation';
import { previewFeatureGrants, grantFeatures } from './api';

const features=BUSINESS_PERMISSION_CATALOG.filter(item=>item.id!=='exhaust_valves' && configurableBusinessActions(item.id).length)
  .map(({id,page,label})=>({id,path:page,label}));
const catalog = [...features, ...Object.entries(standalonePages).map(([path,label])=>({id:path as keyof typeof standalonePages,path,label}))];
const newGrant = (module:BusinessModule):FeatureGrant => ({
  module, actions:[], buildings:businessModuleDefinition(module).scoped ? [] : null,
  specialties:businessModuleDefinition(module).scoped ? [] : null,
});
const incomplete = (grant:FeatureGrant)=>!grant.actions.length || grant.buildings?.length===0 || grant.specialties?.length===0;
const moduleLabel = (id:BusinessModule)=>businessModuleDefinition(id).label;
const login = (account:ManagedAccount)=>account.kind==='local'?'姓名账号':account.external?'外部飞书':'飞书';
function toggle<T>(list:readonly T[], item:T):T[] {
  return list.includes(item) ? list.filter(value=>value!==item) : [...list,item];
}
type Props = {data:AccessConfigurationResponse; onEditAccount:(account:ManagedAccount, feature:FeatureSelection)=>void;
  onSaved:(data:AccessConfigurationResponse)=>void; onRefresh:()=>void};

function FeaturePicker({active,onChoose,grants,disabled}:{
  active:FeatureSelection; onChoose:(id:FeatureSelection)=>void; grants?:FeatureGrant[]; disabled?:boolean;
}) {
  const [query,setQuery]=useState('');
  const shown=catalog.filter(item=>(!grants || !isStandalonePage(item.id)) && item.label.toLowerCase().includes(query.trim().toLowerCase()))
    .map(item=>({...item,marked:grants?.some(g=>g.module===item.id)}));
  const label=grants?'添加功能':'选择功能';
  return <aside className="permission-sidebar">
    <div className="permission-search">
      <div className="mb-2 flex items-center justify-between text-sm font-medium text-slate-800">
        <span>{label}</span><span className="text-xs tabular-nums text-slate-500">{shown.length} 项</span>
      </div>
      <PermissionSearch label={grants?'搜索要授权的功能':'搜索功能'} placeholder="搜索功能名称" value={query} onChange={setQuery} disabled={disabled}/>
    </div>
    <PermissionNavigation label={label} selected={active} items={shown} onSelect={onChoose} disabled={disabled}/>
    <select className="config-select permission-mobile" aria-label={grants?'选择要添加的功能':'选择查看的功能'}
      disabled={disabled || !shown.length} value={shown.some(item=>item.id===active)?active:''}
      onChange={e=>{onChoose(e.target.value as FeatureSelection);setQuery('');}}>
      <option disabled value="">{shown.length?'请选择功能':'没有匹配的功能'}</option>
      {shown.map(item=><option key={item.id} value={item.id}>{item.label}{item.marked?'（已选）':''}</option>)}
    </select>
  </aside>;
}

export function FeaturePermissionsPanel({data,onEditAccount,onSaved,onRefresh}:Props) {
  const [feature,setFeature]=useState<FeatureSelection>('inventory');
  const [start,setStart]=useState<BusinessModule>();
  return <section className="permission-hub" aria-label="功能授权">
    <div className="permission-hub-heading">
      <div><h2 className="flex items-center gap-2 text-lg font-semibold text-slate-900"><ShieldCheck className="size-5 text-primary"/>功能授权</h2>
        <p className="mt-1 text-xs leading-5 text-slate-500">{isStandalonePage(feature) ?
          '此入口按身份开放，可在人员列表单独查看和编辑。' : '按功能查看人员和生效范围，支持一次授权多个功能。'}</p></div>
      {!isStandalonePage(feature) && <Button onClick={()=>setStart(feature)}><UserPlus className="size-4"/>授权给人员</Button>}
    </div>
    <div className="permission-layout">
      <FeaturePicker active={feature} onChoose={setFeature}/>
      <div className="min-w-0 p-3 sm:p-4">
        <FeatureAccessList data={data} module={feature} onEditAccount={account=>onEditAccount(account,feature)}/>
      </div>
    </div>
    {start && <GrantDrawer data={data} initial={start} onRefresh={onRefresh} onClose={()=>setStart(undefined)}
      onSaved={result=>{setStart(undefined);onSaved(result);}}/>}
  </section>;
}

function Choices<T extends string>({title, options, values, label, onChange}:{
  title:string; options:readonly T[]; values:T[]; label?:(v:T)=>string; onChange:(v:T[])=>void;
}) {
  const all=values.length===options.length;
  return <fieldset className="grant-choices">
    <legend>{title}<span>{values.length} / {options.length}</span></legend>
    <div className="flex flex-wrap items-center gap-2">
      {options.map(v=><button key={v} type="button" className="grant-choice" aria-pressed={values.includes(v)} onClick={()=>onChange(toggle(values,v))}>
        <span aria-hidden>{values.includes(v) && <Check className="size-3" strokeWidth={3}/>}</span>{label ? label(v) : v}
      </button>)}
      <button type="button" className="px-2 py-2 text-xs font-medium text-primary hover:underline" onClick={()=>onChange(all ? [] : [...options])}>{all?'清空':'全选'}{title}</button>
    </div>
  </fieldset>;
}

const stages = ['选择功能与范围','选择人员','核对授权'];
type GrantProps = Omit<Props,'onEditAccount'> & {initial:BusinessModule;onClose:()=>void};
function GrantDrawer({data,initial,onRefresh,onSaved,onClose}:GrantProps) {
  const [module,setModule]=useState(initial);
  const [grants,setGrants]=useState(()=>[newGrant(initial)]);
  const [selected,setSelected]=useState<string[]>([]);
  const [peopleQuery,setPeopleQuery]=useState('');
  const [revision,setRevision]=useState(data.revision);
  const [preview,setPreview]=useState<{request:FeatureGrantRequest; result:FeatureGrantPreview}>();
  const [error,setError]=useState(''), [busy,setBusy]=useState(false);
  const [discard,setDiscard]=useState(false);
  const [step,setStep]=useState(0);
  const lock=useRef(false), body=useRef<HTMLDivElement>(null);
  const stale=revision!==data.revision;
  const active=grants.find(g=>g.module===module);
  const changed=preview?.result.accounts.filter(a=>a.changed).length || 0;
  useEffect(()=>{
    if (body.current) {body.current.scrollTop=0;body.current.focus({preventScroll:true});}
  },[step]);
  const people=useMemo(()=>{
    const available=data.accounts.filter(a=>canReceiveFeatureGrant(a,data.appId) && (a.kind!=='local' || a.passwordConfigured!==false));
    return groupLinkedAccounts(available,available,data.appId).map(group=>{
      const first=group.accounts[0];
      const methods=group.accounts.map(login).join(' / ');
      const role=accountAuthorizationLabel(first,data.authorizationTemplates);
      const scope=accountAssignmentLabel(first);
      const keywords=group.accounts.map(a=>[a.name,accountAuthorizationLabel(a,data.authorizationTemplates),a.building,a.buildings?.join(' '),a.specialties?.join(' '),a.id.slice(-6)].join(' ')).join(' ');
      return {id:first.id, name:group.name,methods,role,scope,keywords:(keywords+' '+methods).toLowerCase()};
    }).sort((a,b)=>a.name.localeCompare(b.name,'zh-CN'));
  },[data.accounts,data.appId,data.authorizationTemplates]);
  const repeatedNames=useMemo(()=>{
    const names=new Set<string>(), duplicates=new Set<string>();
    for(const person of people){if(names.has(person.name))duplicates.add(person.name);names.add(person.name);}
    return duplicates;
  },[people]);
  const display = (name:string,id:string)=>repeatedNames.has(name)?name+' · 尾号 '+id.slice(-6):name;
  const choices=people.filter(group=>group.keywords.includes(peopleQuery.trim().toLowerCase()));
  const ids=new Set(selected);
  const recipients=people.filter(a=>ids.has(a.id));
  function close() {
    if(lock.current)return;
    if(grants.length>1 || selected.length || grants.some(g=>g.actions.length || g.buildings?.length || g.specialties?.length)) setDiscard(true);
    else onClose();
  }
  function show(next:number) {
    setDiscard(false);setError('');setStep(next);
    if(next!==2)setPreview(undefined);
  }
  function update(grant:FeatureGrant) {
    setError('');
    setGrants(current=>current.map(item=>item.module===grant.module?grant:item));
  }
  function choose(id:FeatureSelection) {
    if(isStandalonePage(id))return;
    setModule(id);
    if(!grants.some(g=>g.module===id))setGrants([...grants,newGrant(id)]);
    setError('');
  }
  function remove(id:BusinessModule) {
    const next=grants.filter(g=>g.module!==id);
    setGrants(next);
    if(id===module && next.length)setModule(next[0].module);
    setError('');
  }
  function next() {
    if(!grants.length)return setError('请至少选择一个功能。');
    const invalid=grants.find(incomplete);
    if(invalid){
      setModule(invalid.module);
      return setError('请为「'+moduleLabel(invalid.module)+'」选择操作和适用范围。');
    }
    show(1);
  }
  async function submit() {
    if(lock.current || stale)return;
    if(!selected.length || selected.length!==recipients.length)return setError('请选择有效的授权人员。');
    setError('');lock.current=true;setBusy(true);
    try {
      if(preview){
        const result=await grantFeatures({...preview.request,confirmation:preview.result.confirmation});
        onSaved(result);
      }else{
        const request={clientMutationId:crypto.randomUUID(),expectedRevision:revision,accountIds:selected,grants};
        const result=await previewFeatureGrants(request);
        setPreview({request,result});show(2);
      }
    }catch(reason){setError(reason instanceof Error?reason.message:'操作失败，请重试');}
    finally{lock.current=false;setBusy(false);}
  }
  return <Sheet open onOpenChange={open=>{if(!open)close();}}>
    <SheetContent showCloseButton={false} className="grant-sheet w-full gap-0 p-0 sm:max-w-[1040px]">
      <SheetHeader className="gap-1 border-b bg-white px-4 pt-4 pb-0 sm:px-6">
        <div className="flex items-center gap-3"><span className="config-brand"><UserPlus className="size-5"/></span>
          <div className="min-w-0 flex-1"><SheetTitle>按功能授权</SheetTitle>
            <SheetDescription className="mt-1 text-xs">只增加选中权限，已有权限和限制保留。</SheetDescription></div>
          <Button variant="ghost" size="icon" aria-label="关闭授权抽屉" disabled={busy} onClick={close}><X className="size-5"/></Button>
        </div>
        <ol className="grant-steps">{stages.map((stage,i)=><li key={stage} aria-current={step===i?'step':undefined} data-complete={step>i}>
          <span>{step>i?<Check className="size-3.5"/>:i+1}</span>{stage}
        </li>)}</ol>
      </SheetHeader>
      {stale && <div className="grant-warning" role="alert">配置已更新，请重新选择人员并预览。
        <Button size="sm" variant="outline" disabled={busy} onClick={()=>{setRevision(data.revision);setSelected([]);show(0);}}>重新选择人员</Button></div>}
      <div className="grant-body" inert={busy} tabIndex={-1} ref={body}>
        {step===0 && <div className="permission-layout">
          <FeaturePicker active={module} onChoose={choose} grants={grants}/>
          <div className="grant-detail">
            <h3 className="grant-heading"><Layers3/>已选功能 <span>{grants.length}</span></h3>
            <div className="flex flex-wrap gap-2">{grants.map(g=><span key={g.module} className="grant-chip" data-active={module===g.module}>
              <button type="button" className="px-2.5 py-2" onClick={()=>choose(g.module)}>{moduleLabel(g.module)} · {g.actions.length} 项</button>
              <button type="button" className="p-2" aria-label={'移除'+moduleLabel(g.module)} onClick={()=>remove(g.module)}><X className="size-3.5"/></button>
            </span>)}</div>
            {active ? <div className="grant-options">
              <h4>{moduleLabel(active.module)}</h4>
              <Choices title="操作" options={configurableBusinessActions(module)} values={active.actions} label={id=>BUSINESS_ACTION_LABELS[id]} onChange={actions=>update({...active,actions})}/>
              {featureGrantActions(active).length>active.actions.length && <p className="text-xs leading-5 text-blue-700">将一并授予相同范围内的查看权限。</p>}
              {active.actions.includes('notify') && ['purchase','inventory','contracts'].includes(module) && <p className="text-xs text-amber-800">手动通知要求全部楼栋和专业均有通知权限。</p>}
              {active.buildings && <Choices title="楼栋" options={BUILDING_ADMIN_BUILDINGS} values={active.buildings} onChange={buildings=>update({...active,buildings})}/>}
              {active.specialties && <Choices title="专业" options={PROFESSIONAL_SPECIALTIES} values={active.specialties} onChange={specialties=>update({...active,specialties})}/>}
              <p className="text-xs leading-5 text-slate-500">每个功能单独选择范围。审批还须符合单据状态和本人职责。</p>
            </div>:<Button variant="outline" onClick={()=>choose(module)}>添加{moduleLabel(module)}</Button>}
          </div>
        </div>}
        {step===1 && <div className="grant-people">
          <div className="grant-candidates">
            <h3 className="grant-heading"><Users/>可授权人员 <span>{choices.length}</span></h3>
            <div className="flex flex-wrap items-center gap-2">
              <div className="min-w-40 flex-1"><PermissionSearch label="搜索授权人员" placeholder="姓名、楼栋、专业或角色" value={peopleQuery} onChange={setPeopleQuery} disabled={busy}/></div>
              <Button variant="outline" size="sm" disabled={busy || !choices.length} onClick={()=>setSelected([...new Set([...selected,...choices.map(g=>g.id)])])}>全选筛选结果（{choices.length}）</Button>
            </div>
            <div className="grant-person-list">{choices.map(person=><label key={person.id} className="grant-person">
              <input type="checkbox" disabled={busy} checked={ids.has(person.id)} onChange={()=>{setError('');setSelected(toggle(selected,person.id));}}/>
              <div className="min-w-0 flex-1"><strong>{display(person.name,person.id)}</strong>
                <span className="ml-2 text-xs text-slate-500">{person.methods}</span>
                <p className="mt-1 text-xs leading-5 text-slate-600">{person.role} · {person.scope}</p>
              </div>
            </label>)}
            {!choices.length && <p className="p-6 text-center text-sm text-slate-500">没有符合条件的已启用人员账号</p>}</div>
          </div>
          <aside className="grant-selected">
            <h3 className="grant-heading">已选人员 <span>{selected.length}</span>
              <Button variant="ghost" size="sm" className="ml-auto" disabled={busy || !selected.length} onClick={()=>setSelected([])}>清空</Button>
            </h3>
            <div>{recipients.map(person=><button key={person.id} type="button" disabled={busy} aria-label={'取消选择'+display(person.name,person.id)}
              className="grant-selected-person" onClick={()=>setSelected(toggle(selected,person.id))}>
              <span>{display(person.name,person.id)}</span><X className="size-3.5 shrink-0" /></button>)}
              {!selected.length && <p className="p-2 text-xs text-slate-500">勾选后显示在这里</p>}</div>
          </aside>
        </div>}
        {step===2 && preview && <div className="grant-preview">
          <div className="grant-warning"><ShieldCheck className="size-4 shrink-0"/>新增角色外权限的账号会转为自定义，保留已有权限，不再跟随角色更新。</div>
          <div className="grant-preview-columns">
            <section><h3 className="grant-heading"><ClipboardCheck/>授权范围 <span>{grants.length} 个功能</span></h3>
              {grants.map(g=><div key={g.module} className="grant-review-row"><strong>{moduleLabel(g.module)}</strong>
                <p className="mt-1 text-sm font-medium text-blue-700">{featureGrantActions(g).map(a=>BUSINESS_ACTION_LABELS[a]).join('、')}</p>
                <p className="mt-1 text-xs text-slate-600">{g.buildings?g.buildings.join('、')+' · '+g.specialties?.join('、'):'不分楼栋和专业'}</p>
              </div>)}</section>
            <section><h3 className="grant-heading"><Users/>涉及 {selected.length} 人 <span>{changed} 个账号将更新</span></h3>
              {preview.result.accounts.map(item=>{
                const a=data.accounts.find(row=>row.id===item.id);
                return <div key={item.id} className="grant-review-row flex flex-wrap items-center justify-between gap-2">
                  <div><strong>{display(item.name,item.id)}</strong>
                    <p className="mt-1 text-xs text-slate-500">{a && login(a)}{item.linked && '（关联账号）'}{a && ' · '+accountAssignmentLabel(a)}</p></div>
                  <span className={item.changed?'text-sm font-medium text-blue-700':'text-sm text-slate-500'}>{item.detached?'跟随角色 → 自定义':item.changed?'追加权限':'已拥有，跳过'}</span>
                </div>;
              })}
            </section>
          </div>
        </div>}
      </div>
      <footer className="grant-footer">
          {error && <div className="w-full text-sm text-destructive" role="alert">{error} <button className="underline" onClick={onRefresh} disabled={busy}>刷新配置</button></div>}
          <span className="mr-auto text-sm text-slate-600" role="status">{preview && !changed?'所选人员已拥有这些权限':grants.length+' 个功能 · '+selected.length+' 人'}</span>
          <div className="flex gap-2">
            <Button variant="outline" disabled={busy} onClick={()=>step?show(step-1):close()}>{!!step && <ChevronLeft className="size-4"/>}{step===2?'返回修改':step?'上一步':'取消'}</Button>
            <Button disabled={busy || stale || (!!preview && !changed) || (step===1 && !selected.length)} onClick={()=>step===0?next():void submit()}>
              {busy && <Loader2 className="size-4 animate-spin"/>}{preview?'确认授权':step?'预览授权':'下一步'}{step===0 && <ChevronRight className="size-4"/>}
            </Button>
          </div>
      </footer>
      <DiscardPermissionDraft open={discard} onResume={()=>setDiscard(false)} onDiscard={onClose}/>
    </SheetContent>
  </Sheet>;
}
