import { ShieldCheck, ContactRound, ArrowRightLeft, BellRing } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { TabsList, TabsTrigger } from '@/components/ui/tabs';

export const CONFIGURATION_GROUPS = [
  { id: 'access', label: '账号与权限', tabs: [['accounts', '账号权限'], ['features', '功能授权'], ['external', '外部飞书人员'], ['external-employees', '姓名账号'], ['roles', '角色模板'], ['permission-requests', '权限申请'], ['matrix', '权限矩阵']] },
  { id: 'people', label: '人员与岗位', tabs: [['personnel', '人员与岗位'], ['source', '岗位来源'], ['archive-corrections', '资料纠错'], ['profile-changes', '资料变更审批']] },
  { id: 'handover', label: '岗位交接', tabs: [['handover-preview', '交接预览'], ['handover', '办理交接']] },
  { id: 'notifications', label: '通知与审计', tabs: [['cards', '卡片人员'], ['audit', '变更记录']] },
] as const;
export function ConfigurationNavigation({ tab, onChange, permissionPending, correctionPending }: { tab: string; onChange: (tab: string) => void; permissionPending?: number; correctionPending?: number }) {
  const group = CONFIGURATION_GROUPS.find(group => group.tabs.some(item => item[0] === tab)) || CONFIGURATION_GROUPS[0];
  const pending = (value: string) => value === 'permission-requests' ? permissionPending : value === 'archive-corrections' ? correctionPending : undefined;
  const icons = { access:ShieldCheck, people:ContactRound, handover:ArrowRightLeft, notifications:BellRing };
  return <nav className="config-nav" aria-label="系统配置导航">
    <div className="config-groups">{CONFIGURATION_GROUPS.map(item=>{
      const Icon=icons[item.id], count=item.id==='access'?permissionPending:item.id==='people'?correctionPending:0;
      return <Button key={item.id} variant="ghost" aria-pressed={item.id===group.id} onClick={()=>{if(item.id!==group.id)onChange(item.tabs[0][0]);}}>
        <Icon aria-hidden className="size-4"/>{item.label}{!!count && <span className="config-count">{count}</span>}
      </Button>;
    })}</div>
    <label className="flex items-center gap-3 border-t px-3 py-2 text-sm text-slate-500 sm:hidden">
      <span className="shrink-0">当前功能</span>
      <select className="config-select min-w-0 flex-1 font-medium text-slate-900" aria-label={group.label+'功能'} value={tab} onChange={e=>onChange(e.target.value)}>
        {group.tabs.map(([id,label])=><option value={id} key={id}>{label}{pending(id)!==undefined?'（待处理 '+pending(id)+'）':''}</option>)}
      </select>
    </label>
    <TabsList className="config-tabs">{group.tabs.map(([id,label])=><TabsTrigger key={id} value={id}>
      {label}{pending(id)!==undefined && <Badge variant="outline" className="config-count">{pending(id)}</Badge>}
    </TabsTrigger>)}</TabsList>
  </nav>;
}
