import { useId, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Check, Search, X } from 'lucide-react';
import { useDebounce } from '@/components/business-ui/entity-combobox/hooks';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { publicationError, searchPublicationRecipientPeople, type PublicationRecipientPerson } from './api';

function details(person: PublicationRecipientPerson) {
  return [person.building, person.position].filter(Boolean).join(' · ');
}

export default function RecipientPeoplePicker({ scope, enabled, selected, atLimit, onToggle, closeOnSelect = false }: {
  scope: string;
  enabled: boolean;
  selected: PublicationRecipientPerson[];
  atLimit: boolean;
  onToggle: (person: PublicationRecipientPerson) => void;
  closeOnSelect?: boolean;
}) {
  const inputId = useId();
  const [search, setSearch] = useState('');
  const [focused, setFocused] = useState(false);
  const keyword = search.trim();
  const query = useDebounce(keyword, 200);
  const showResults = enabled && focused && !!keyword;
  const people = useQuery({
    queryKey: ['file-publication', 'recipient-people', scope, query],
    queryFn: ({ signal }) => searchPublicationRecipientPeople(query, signal),
    enabled: showResults && query === keyword,
    retry: false,
    staleTime: 60_000,
  });

  return (
    <div className="file-publication__recipient-input file-publication__person-picker"
      onFocus={() => setFocused(true)}
      onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) setFocused(false); }}>
      <label htmlFor={inputId}>选择人员</label>
      <div className="file-publication__search">
        <Search aria-hidden="true" />
        <Input id={inputId} type="search" value={search} maxLength={64} autoComplete="off"
          placeholder="输入姓名搜索在职人员" onChange={event => setSearch(event.target.value)}
          onKeyDown={event => {
            if (!event.nativeEvent.isComposing && event.key === 'Enter') event.preventDefault();
            if (event.key === 'Escape') setSearch('');
          }} />
      </div>
      {showResults && <div className="file-publication__person-results" aria-label="在职人员搜索结果">
        {query !== keyword || people.isPending ? <p className="file-publication__state" role="status">正在搜索人员…</p>
          : people.isError ? <div className="file-publication__person-search-error" role="status">
            <p>{publicationError(people.error, '暂时无法读取人员表。')}</p>
            <Button type="button" size="sm" variant="outline" onClick={() => void people.refetch()}>重试</Button>
          </div> : !people.data?.length ? <p className="file-publication__state" role="status">未找到可接收通知的在职人员</p>
          : people.data.map(person => {
            const checked = selected.some(entry => entry.openId === person.openId);
            return <button type="button" key={person.openId} aria-pressed={checked} disabled={atLimit && !checked}
              onClick={() => {
                onToggle(person);
                if (closeOnSelect) {
                  setSearch('');
                  setFocused(false);
                }
              }}>
              <span><strong>{person.name}</strong>{details(person) && <small>{details(person)}</small>}</span>
              {checked && <Check aria-hidden="true" />}
            </button>;
          })}
      </div>}
      {selected.length > 0 && <div className="file-publication__recipient-chips" aria-label="已选通知人员">
        {selected.map(person => <button type="button" key={person.openId}
          aria-label={`移除${person.name}${details(person) ? `（${details(person)}）` : ''}`} onClick={() => onToggle(person)}>
          {person.name}{person.building && <small>{person.building}</small>}<X aria-hidden="true" />
        </button>)}
      </div>}
    </div>
  );
}
