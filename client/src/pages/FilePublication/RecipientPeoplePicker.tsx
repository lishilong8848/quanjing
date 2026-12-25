import { useQuery } from '@tanstack/react-query';
import { ChevronDown, Plus, UsersRound, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { loadPublicationRecipientPeople, publicationError, type PublicationGroup, type PublicationRecipientPerson } from './api';
import { PUBLICATION_PROCEDURE_TYPES, type PublicationAudienceType } from './publication-audience';

export function usePublicationRecipientRoster(scope: string, enabled: boolean) {
  return useQuery({
    queryKey: ['file-publication', 'recipient-people', scope],
    queryFn: ({ signal }) => loadPublicationRecipientPeople(signal),
    enabled,
    retry: false,
    staleTime: 60_000,
  });
}

export default function RecipientPeoplePicker({ roster, type, detectedTypes, selected, groups, locked, onTypeChange, onChange }: {
  roster: ReturnType<typeof usePublicationRecipientRoster>;
  type: PublicationAudienceType;
  detectedTypes: readonly string[];
  selected: PublicationRecipientPerson[];
  groups: PublicationGroup[];
  locked: boolean;
  onTypeChange: (type: PublicationAudienceType) => void;
  onChange: (person: PublicationRecipientPerson, selected: boolean) => void;
}) {
  const selectedIds = new Set(selected.map(person => person.openId));
  const available = (roster.data ?? []).filter(person => !selectedIds.has(person.openId));
  const ruleLabel = detectedTypes.length ? `${detectedTypes.join(' / ')} 默认通知工程师、主管和经理。`
    : type === 'auto' ? '根据文件编号或文件名识别 EOP、MOP、SOP。' : '请选择本次需要通知的人员。';

  const personRow = (person: PublicationRecipientPerson, add: boolean) => <li key={person.openId}>
    <span><strong>{person.name}</strong><small>{[person.building, person.position].filter(Boolean).join(' · ')}</small></span>
    <Button type="button" variant="ghost" size="icon" disabled={locked}
      aria-label={`${add ? '添加' : '移除'} ${person.name} ${person.building} ${person.position}`}
      onClick={() => onChange(person, add)}>{add ? <Plus aria-hidden="true" /> : <X aria-hidden="true" />}</Button>
  </li>;

  return <div className="file-publication__person-picker">
    <label className="file-publication__recipient-input">文件类型
      <select className="file-publication__select" value={type} disabled={locked}
        onChange={event => onTypeChange(event.target.value as PublicationAudienceType)}>
        <option value="auto">自动识别</option>
        {PUBLICATION_PROCEDURE_TYPES.map(value => <option key={value} value={value}>{value}</option>)}
        <option value="other">其他</option>
      </select>
    </label>
    <p className="file-publication__state">{ruleLabel}</p>
    {!roster.data && !locked && (roster.isError ? <div className="file-publication__notice-actions" role="status">
      <p className="file-publication__alert">{publicationError(roster.error, '暂时无法读取在职人员表。')}</p>
      <Button type="button" size="sm" variant="outline" onClick={() => void roster.refetch()}>重新读取</Button>
    </div> : roster.isFetching && <p className="file-publication__state" role="status">正在读取在职人员…</p>)}

    <details className="file-publication__preview-disclosure">
      <summary><UsersRound aria-hidden="true" />预览发送对象（{selected.length + groups.length}）<ChevronDown aria-hidden="true" /></summary>
      {selected.length || groups.length ? <ul className="file-publication__people-list" aria-label="即将发送的通知对象">
        {selected.map(person => personRow(person, false))}
        {groups.map(group => <li key={group.id}><span><strong>{group.name}</strong><small>群或原有通知对象</small></span></li>)}
      </ul> : <p className="file-publication__state">当前未选择通知对象。</p>}
    </details>

    {!locked && roster.data && <details className="file-publication__preview-disclosure">
      <summary><Plus aria-hidden="true" />手动添加人员<ChevronDown aria-hidden="true" /></summary>
      {available.length ? <ul className="file-publication__people-list" aria-label="可添加的在职人员">
        {available.map(person => personRow(person, true))}
      </ul> : <p className="file-publication__state">没有其他可添加人员。</p>}
    </details>}
  </div>;
}
