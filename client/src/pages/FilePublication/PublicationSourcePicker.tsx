import { useRef, useState, type ReactNode } from 'react';
import { Search, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import type { PublicationSource } from './api';

const searchText = (value: string) => value.normalize('NFKC').toLowerCase();

export default function PublicationSourcePicker({ sources, favoriteUrls, selectedUrl, onSelect, children }: {
  sources: PublicationSource[];
  favoriteUrls: readonly string[];
  selectedUrl: string;
  onSelect: (url: string) => void;
  children?: ReactNode;
}) {
  const [query, setQuery] = useState('');
  const search = useRef<HTMLInputElement>(null);
  const keywords = searchText(query).trim().split(/\s+/u).filter(Boolean);
  const matches = sources.filter(({ label, url }) => {
    const value = searchText(`${label} ${url}`);
    return keywords.every(keyword => value.includes(keyword));
  });
  const favorites = matches.filter(source => favoriteUrls.includes(source.url));
  const shared = matches.filter(source => !favoriteUrls.includes(source.url));
  const hiddenSelection = matches.some(source => source.url === selectedUrl)
    ? undefined : sources.find(source => source.url === selectedUrl);

  return <>
    <div className="file-publication__source-search">
      <Search aria-hidden="true" />
      <Input ref={search} type="search" value={query} onChange={event => setQuery(event.target.value)}
        maxLength={120} aria-label="搜索多维表" aria-controls="publication-source-select"
        placeholder="搜索预存多维表名称或链接"
        onKeyDown={event => {
          if (event.key !== 'Enter' || event.nativeEvent.isComposing) return;
          event.preventDefault();
          if (keywords.length && matches.length === 1) onSelect(matches[0].url);
        }} />
      {query && <Button type="button" size="icon-sm" variant="ghost" aria-label="清空多维表搜索"
        onClick={() => { setQuery(''); search.current?.focus(); }}><X aria-hidden="true" /></Button>}
    </div>
    {keywords.length > 0 && <p id="publication-source-matches" className="file-publication__source-matches" role="status">
      {matches.length === 0 ? '没有匹配的预存台账，可更换关键词或粘贴已获准的链接。'
        : matches.length === 1 ? `找到「${matches[0].label}」，按回车选择。` : `找到 ${matches.length} 张预存台账。`}
    </p>}
    <div className="file-publication__source-presets">
      <select id="publication-source-select" className="file-publication__select" aria-label="选择预存台账"
        aria-describedby={keywords.length ? 'publication-source-matches' : undefined}
        value={selectedUrl} disabled={matches.length === 0}
        onChange={event => { if (event.currentTarget.value) onSelect(event.currentTarget.value); }}>
        <option value="" disabled>选择预存台账</option>
        {hiddenSelection && <option value={hiddenSelection.url} hidden>{hiddenSelection.label}</option>}
        {favorites.length > 0 && <optgroup label="我的常用台账">
          {favorites.map(source => <option key={source.url} value={source.url}>{source.label}</option>)}
        </optgroup>}
        {shared.length > 0 && <optgroup label="共享预存台账">
          {shared.map(source => <option key={source.url} value={source.url}>{source.label}</option>)}
        </optgroup>}
      </select>
      {children}
    </div>
  </>;
}
