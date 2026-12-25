import { useEffect, useMemo, useState } from 'react';
import { getInventoryInboundNames } from '@/api';
import { Input } from '@/components/ui/input';
import type { WarehouseBuilding } from '../../../../shared/inventory-management.interface';

function normalize(name: string) {
  return name.normalize('NFKC').toLowerCase().replace(/[\s\p{P}\p{S}]/gu, '');
}

export function matchInboundNames(names: string[], input: string) {
  const query = normalize(input);
  if (!query) return [];
  const terms = [...new Set(query)];
  return names.map(name => {
    const text = normalize(name);
    if (text === query) return { name, score: 5 };
    if (text.startsWith(query)) return { name, score: 4 };
    if (text.includes(query)) return { name, score: 3 };
    if (query.includes(text) && text.length >= 2) return { name, score: 2 };
    const overlap = terms.filter(term => text.includes(term)).length;
    return { name, score: overlap >= 2 && overlap / terms.length >= 0.6 ? overlap / terms.length : 0 };
  }).filter(item => item.score > 0)
    .sort((a, b) => b.score - a.score || a.name.length - b.name.length || a.name.localeCompare(b.name, 'zh-CN'))
    .slice(0, 8).map(item => item.name);
}

export function InboundNameField({ building, name, selected, onChange, disabled }: {
  building: WarehouseBuilding;
  name: string;
  selected?: string;
  onChange: (name: string, selected?: string) => void;
  disabled?: boolean;
}) {
  const [names, setNames] = useState<string[]>([]);
  const [state, setState] = useState<'loading' | 'ready' | 'error'>('loading');
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    if (!building || disabled) return;
    let active = true;
    setNames([]);
    setState('loading');
    getInventoryInboundNames(building).then(result => {
      if (!active) return;
      setNames(result);
      setState('ready');
    }).catch(() => { if (active) setState('error'); });
    return () => { active = false; };
  }, [building, disabled, retry]);
  const matches = useMemo(() => matchInboundNames(names, name), [names, name]);
  const chosen = selected && selected === name;
  return (
    <div className="space-y-1.5">
      <Input value={name} disabled={disabled} placeholder="输入物品名称，选择台账候选"
        onChange={event => onChange(event.target.value)} />
      {!disabled && name.trim() && (
        <div className="text-xs leading-5 text-slate-500" aria-live="polite">
          {chosen ? <span className="text-emerald-700">已选用台账名称</span> : (
            <>
              {state === 'loading' && <div>正在匹配台账名称…</div>}
              {state === 'error' && <button type="button" className="text-blue-700"
                onClick={() => setRetry(value => value + 1)}>台账读取失败，点击重试</button>}
              {state === 'ready' && matches.length > 0 && (
                <div className="max-h-36 overflow-y-auto rounded-md border border-blue-100 bg-blue-50/40">
                  {matches.map(candidate => (
                    <button key={candidate} type="button" className="block w-full px-3 py-1.5 text-left text-sm text-blue-800 hover:bg-blue-100"
                      onClick={() => onChange(candidate, candidate)}>{candidate}</button>
                  ))}
                </div>
              )}
              <div className="text-amber-700">未选用台账名称时，提交后由 H 楼库房管理员审核。</div>
            </>
          )}
        </div>
      )}
    </div>
  );
}
