import { useRef, useState, type FormEvent } from 'react';
import { useQuery } from '@tanstack/react-query';
import { CheckCircle2, Plus, Send, Trash2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { useDebounce } from '@/components/business-ui/entity-combobox/hooks';
import { FILE_PUBLICATION_LIMITS } from '@shared/file-publication-limits';
import { FILE_PUBLICATION_NATURE, FILE_PUBLICATION_CODE_LIMIT, FILE_PUBLICATION_VERSION_LIMIT,
  MANUAL_PUBLICATION_MESSAGE_LIMIT, type FilePublicationNotice } from '@shared/file-publication-notice';
import { createPublicationRequestId, lookupPublicationSubmission, publicationError, publicationRegistrationPending, publicationResultUncertain,
  SUPERVISOR_REGISTRATION_LABEL,
  submitManualPublication, verifyManualPublication, type ManualPublicationDraft, type PublicationBatch,
  type PublicationGroup, type PublicationSource } from './api';
import PublicationSourcePicker from './PublicationSourcePicker';
import RecipientPeoplePicker, { usePublicationRecipientRoster } from './RecipientPeoplePicker';
import {
  EMPTY_PUBLICATION_AUDIENCE, changePublicationAudiencePerson, publicationAudiencePeople, publicationProcedureTypes,
} from './publication-audience';
import { PUBLICATION_GROUP_ID, publicationRecipientLines } from './publication-draft';

type FileRow = { id: string; record: string; fileName: string; title: string; code: string; version: string;
  nature: FilePublicationNotice['nature'] | '' };

const newFile = (): FileRow => ({ id: createPublicationRequestId(), record: '', fileName: '', title: '', code: '', version: '', nature: '' });

export default function ManualPublication({ enabled, scope, sources, favoriteUrls, groups, onSubmitted }: {
  enabled: boolean;
  scope: string;
  sources: PublicationSource[];
  favoriteUrls: readonly string[];
  groups: PublicationGroup[];
  onSubmitted: () => void;
}) {
  const [link, setLink] = useState('');
  const [rows, setRows] = useState(() => [newFile()]);
  const [message, setMessage] = useState('');
  const [audience, setAudience] = useState(EMPTY_PUBLICATION_AUDIENCE);
  const [groupIds, setGroupIds] = useState<string[]>([]);
  const [groupText, setGroupText] = useState('');
  const [error, setError] = useState('');
  const [sending, setSending] = useState(false);
  const [accepted, setAccepted] = useState<{ requestId: string; batch: PublicationBatch }>();
  const [uncertain, setUncertain] = useState(false);
  const pending = useRef<Parameters<typeof submitManualPublication>[0] | null>(null);
  const sendingRef = useRef(false);

  const ready = sources.some(source => source.url === link) && rows.every(row =>
    row.record.trim() && row.fileName.trim() && row.title.trim() && row.code.trim() && row.version.trim() && row.nature);
  const draft: ManualPublicationDraft = { link, message, documents: rows.map(row => ({
    record: row.record.trim(), fileName: row.fileName.trim(), title: row.title.trim(),
    notice: { nature: row.nature || 'new', code: row.code.trim(), version: row.version.trim() },
  })) };
  const draftKey = JSON.stringify(draft);
  const settledDraft = useDebounce(draftKey, 450);
  const locked = sending || uncertain || !!accepted;
  const roster = usePublicationRecipientRoster(scope, enabled && !locked);
  const verifyEnabled = enabled && ready && draftKey === settledDraft && !locked;
  const verification = useQuery({
    queryKey: ['file-publication', 'manual-verification', scope, draftKey],
    queryFn: ({ signal }) => verifyManualPublication(draft, signal),
    enabled: verifyEnabled,
    retry: false,
    refetchOnWindowFocus: false,
  });
  const verified = verifyEnabled && !verification.isFetching && !verification.isError && verification.data;
  const detectedTypes = publicationProcedureTypes(audience.type, rows.map(row => ({ name: row.fileName, code: row.code })));
  const people = publicationAudiencePeople(audience, !!detectedTypes.length, roster.data ?? []);
  const groupInputs = publicationRecipientLines(groupText);
  const selectedGroupIds = [...new Set([...groupIds, ...groupInputs])];
  const recipientInputs = [...people.map(person => person.openId), ...selectedGroupIds];
  const invalidGroups = groupInputs.some(id => !PUBLICATION_GROUP_ID.test(id)) ||
    groupIds.some(id => !groups.some(group => group.id === id));
  const recipientsValid = !!recipientInputs.length && !invalidGroups && (!detectedTypes.length || !!roster.data);
  const delivery = useQuery({
    queryKey: ['file-publication', 'manual-result', scope, accepted?.requestId],
    queryFn: ({ signal }) => lookupPublicationSubmission(accepted!.requestId, signal),
    enabled: enabled && (accepted?.batch.status === 'publishing' || publicationRegistrationPending(accepted?.batch)),
    refetchInterval: query => query.state.data?.status && query.state.data.status !== 'publishing' &&
      !publicationRegistrationPending(query.state.data) ? false : 4000,
    retry: false,
  });
  const batch = delivery.data ?? accepted?.batch;

  function changeRow(id: string, patch: Partial<FileRow>) {
    setRows(current => current.map(row => row.id === id ? { ...row, ...patch } : row));
    setError('');
  }

  async function send(event: FormEvent) {
    event.preventDefault();
    if (sendingRef.current || accepted || (!uncertain && (!verified || !recipientsValid))) return;
    const request = pending.current ?? (verified ? {
      ...draft, verification: verified.verification, recipientInputs, requestId: createPublicationRequestId(),
    } : null);
    if (!request) return;
    const { requestId } = request;
    pending.current = request;
    sendingRef.current = true;
    setSending(true);
    setError('');
    function accept(result: PublicationBatch) {
      setAccepted({ requestId, batch: result });
      setUncertain(false);
      pending.current = null;
      onSubmitted();
    }
    try {
      const result = uncertain ? await lookupPublicationSubmission(requestId) : null;
      accept(result ?? await submitManualPublication(request));
    } catch (cause) {
      if (publicationResultUncertain(cause)) {
        const result = await lookupPublicationSubmission(requestId).catch(() => null);
        if (result) accept(result);
        else {
          setUncertain(true);
          setError('暂时无法确认提交结果，请核对或重试原提交。');
        }
      } else {
        setUncertain(false);
        pending.current = null;
        setError(publicationError(cause, '发送失败，请核对台账附件和通知对象。'));
        void verification.refetch();
      }
    } finally {
      sendingRef.current = false;
      setSending(false);
    }
  }

  function reset() {
    setRows([newFile()]);
    setMessage('');
    setAudience(EMPTY_PUBLICATION_AUDIENCE);
    setGroupIds([]);
    setGroupText('');
    setAccepted(undefined);
    setError('');
  }

  return <section className="file-publication__panel">
    <h2 className="file-publication__heading"><Send aria-hidden="true" />手动发布</h2>
    <p className="file-publication__state">选择已上传文件的台账，填写记录链接、附件原名和通知信息。</p>
    <form className="file-publication__form" onSubmit={event => void send(event)}>
      <fieldset className="file-publication__form-stack" disabled={locked}>
        <legend className="file-publication__label">存档多维表</legend>
        <PublicationSourcePicker sources={sources} favoriteUrls={favoriteUrls} selectedUrl={link}
          onSelect={value => { setLink(value); setError(''); }}>
          {link && <Button asChild variant="outline">
            <a href={link} target="_blank" rel="noreferrer">打开台账</a>
          </Button>}
        </PublicationSourcePicker>
      </fieldset>

      <fieldset className="file-publication__form-stack" disabled={locked}>
        <legend className="file-publication__label">发布信息</legend>
        <ol className="file-publication__notice-entries">
          {rows.map((row, index) => <li key={row.id} className="file-publication__form-stack">
            <div className="file-publication__notice-actions">
              <strong>文件 {index + 1}</strong>
              {rows.length > 1 && <Button type="button" variant="ghost" size="sm" aria-label={`移除文件 ${index + 1}`}
                onClick={() => { setRows(current => current.filter(file => file.id !== row.id)); setError(''); }}>
                <Trash2 aria-hidden="true" />移除
              </Button>}
            </div>
            <div className="file-publication__metadata">
              <label>台账记录链接或记录 ID<Input required value={row.record} maxLength={1000}
                onChange={event => changeRow(row.id, { record: event.target.value })} placeholder="粘贴单条记录链接，或填写 rec…" /></label>
              <label>附件原名<Input required value={row.fileName} maxLength={180}
                onChange={event => changeRow(row.id, { fileName: event.target.value })} placeholder="例如 巡检规程V2.0.pdf" /></label>
              <label>发布文件性质<select className="file-publication__select" required value={row.nature}
                onChange={event => changeRow(row.id, { nature: event.target.value as FileRow['nature'] })}>
                <option value="">选择新增或更新</option>
                {Object.entries(FILE_PUBLICATION_NATURE).map(([value, item]) => <option key={value} value={value}>{item.label}</option>)}
              </select></label>
              <label>文件名称<Input required value={row.title} maxLength={180}
                onChange={event => changeRow(row.id, { title: event.target.value })} /></label>
              <label>文件编号<Input required value={row.code} maxLength={FILE_PUBLICATION_CODE_LIMIT}
                onChange={event => changeRow(row.id, { code: event.target.value })} /></label>
              <label>发布版本号<Input required value={row.version} maxLength={FILE_PUBLICATION_VERSION_LIMIT}
                onChange={event => changeRow(row.id, { version: event.target.value })} placeholder="例如 V2.0" /></label>
            </div>
          </li>)}
        </ol>
        <div><Button type="button" size="sm" variant="outline" disabled={rows.length >= FILE_PUBLICATION_LIMITS.maxFiles}
          onClick={() => setRows(current => [...current, newFile()])}><Plus aria-hidden="true" />添加文件</Button></div>
        <label>通知说明（选填）<Textarea rows={2} value={message} maxLength={MANUAL_PUBLICATION_MESSAGE_LIMIT}
          onChange={event => { setMessage(event.target.value); setError(''); }} /></label>
      </fieldset>

      <fieldset className="file-publication__form-stack" disabled={locked}>
        <legend className="file-publication__label">通知对象 <span>已选 {recipientInputs.length} 个</span></legend>
        <RecipientPeoplePicker roster={roster} type={audience.type} detectedTypes={detectedTypes} locked={locked}
          selected={people} groups={selectedGroupIds.map(id => ({ id, name: groups.find(group => group.id === id)?.name ?? id }))}
          onTypeChange={type => { setAudience(current => ({ ...current, type })); setError(''); }}
          onChange={(person, selected) => {
            setAudience(current => changePublicationAudiencePerson(current, person, selected));
            setError('');
          }} />
        {groups.length > 0 && <div className="file-publication__group-tags" aria-label="预设通知群">
          {groups.map(group => <label key={group.id}>
            <input type="checkbox" checked={groupIds.includes(group.id)}
              onChange={event => {
                const checked = event.currentTarget.checked;
                setGroupIds(current => checked ? [...current, group.id] : current.filter(id => id !== group.id));
                setError('');
              }} /> {group.name}
          </label>)}
        </div>}
        <label>手动填写群会话 ID<Textarea rows={2} value={groupText} autoComplete="off" aria-invalid={invalidGroups}
          onChange={event => { setGroupText(event.target.value); setError(''); }} placeholder="每行一个 oc_ 开头的群会话 ID" /></label>
        {invalidGroups && <p role="alert" className="file-publication__alert">请检查群会话 ID 和已选预设群。</p>}
      </fieldset>

      {!accepted && !uncertain && <div aria-live="polite">
        {!ready ? <p className="file-publication__state">填齐发布信息后将自动校验台账附件。</p>
          : verified ? <p className="file-publication__state">已校验 {verified.files.length} 个台账附件，可以发送。</p>
            : verifyEnabled && verification.isError && !verification.isFetching ? <div className="file-publication__notice-actions">
              <p className="file-publication__alert">{publicationError(verification.error, '台账附件校验失败，请重试。')}</p>
              <Button type="button" size="sm" variant="outline" onClick={() => void verification.refetch()}>重新校验</Button>
            </div> : <p className="file-publication__state">正在校验台账附件…</p>}
      </div>}
      {error && <p className="file-publication__alert" role="alert">{error}</p>}
      {batch ? <div className="file-publication__notice-actions" aria-live="polite">
        <p className={batch.error ? 'file-publication__alert' : 'file-publication__state'}>
          {batch.status === 'published' ? <><CheckCircle2 aria-hidden="true" /> 已发送文件发布通知</> :
            batch.status === 'failed' ? batch.error || '通知发送失败，请查看发布历史。' : '已受理，正在发送文件发布通知…'}
          {batch.supervisorRegistrationStatus && ` · 主管多维${SUPERVISOR_REGISTRATION_LABEL[batch.supervisorRegistrationStatus]}`}
        </p>
        <Button type="button" variant="outline" onClick={reset}>新建手动发布</Button>
      </div> : <div>
        <Button type="submit" disabled={sending || (!uncertain && (!verified || !recipientsValid))}>
          <Send aria-hidden="true" />{sending ? '正在提交…' : uncertain ? '核对或重试原提交' : '发送发布通知'}
        </Button>
      </div>}
    </form>
  </section>;
}
