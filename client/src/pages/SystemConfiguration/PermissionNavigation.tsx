import { useEffect, useRef } from 'react';
import { Check, ChevronRight, Search, X } from 'lucide-react';
import { Input } from '@/components/ui/input';
import { PAGE_ACCESS_CATALOG } from '@shared/page-access';

export type NavigationItem = { id:string; label:string; path:string; marked?:boolean };
const sections = { platform:'平台门户', operations:'运营指挥', people:'人员保障', safety:'运维质量',
  equipment:'设备运维', supply:'采·供·存', knowledge:'知识交付' };
const pageGroups = new Map<string,string>(PAGE_ACCESS_CATALOG.map(page=>[page.path,sections[page.group]]));

export function PermissionSearch({value,onChange,label,placeholder,disabled}: {
  value:string; onChange:(value:string)=>void; label:string; placeholder:string; disabled?:boolean;
}) {
  return <div className="relative min-w-0">
    <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-slate-400" aria-hidden />
    <Input aria-label={label} value={value} disabled={disabled} className="h-10 bg-white pr-9 pl-9 text-sm"
      placeholder={placeholder} onKeyDown={e=>{if(e.key==='Enter')e.preventDefault();}} onChange={e=>onChange(e.target.value)}/>
    {value && <button type="button" disabled={disabled} aria-label={'清空'+label} onClick={()=>onChange('')}
      className="absolute inset-y-0 right-0 grid w-9 place-items-center text-slate-500 hover:text-slate-900"><X className="size-4" /></button>}
  </div>;
}

// Keep the native mobile select and the desktop rail bound to the same selection.
export function PermissionNavigation<T extends NavigationItem>({items,selected,onSelect,label,disabled}:{
  items:readonly T[]; selected:string; onSelect:(id:T['id'])=>void; label:string; disabled?:boolean;
}) {
  const rail=useRef<HTMLDivElement>(null);
  const groups=new Map<string,T[]>();
  for (const item of items) {
    const title=pageGroups.get(item.path) || '其他';
    const entries=groups.get(title);
    if(entries) entries.push(item); else groups.set(title,[item]);
  }
  useEffect(()=>{
    const list=rail.current;
    const button=list?.querySelector<HTMLButtonElement>('button[aria-current="true"]');
    if(!button || !list || !list.clientHeight)return;
    if(button.offsetTop < list.scrollTop || button.offsetTop + button.offsetHeight > list.scrollTop + list.clientHeight)
      list.scrollTop=button.offsetTop - list.clientHeight/2;
  },[selected,items.length]);
  return <div ref={rail} className="permission-rail" aria-label={label}>
    {[...groups].map(([group,entries])=><div key={group}>
      <div className="permission-group-label">{group}</div>
      {entries.map(item=><button type="button" key={item.id} disabled={disabled} aria-current={selected===item.id}
        onClick={()=>onSelect(item.id)} className="permission-rail-item">
        <span>{item.label}</span>
        {item.marked ? <Check className="size-4 shrink-0 text-primary" aria-label="已选择" /> :
          selected===item.id ? <ChevronRight aria-hidden className="size-4 shrink-0"/> : null}
      </button>)}
    </div>)}
    {!items.length && <p className="p-3 text-center text-sm text-slate-500">没有匹配的功能</p>}
  </div>;
}
