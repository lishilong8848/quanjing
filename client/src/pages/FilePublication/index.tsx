import { useCallback, useEffect, useRef, useState, type DragEvent } from 'react';
import { useSearchParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  ArrowDown, Bookmark, CheckCircle2, ChevronDown, Clock3, CloudUpload, Download, FileText, History, Link2,
  Loader2, Megaphone, Search, Send, ShieldCheck, Table2, Trash2, Upload, X,
} from 'lucide-react';
import { useAccess } from '@/access/AccessProvider';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { Textarea } from '@/components/ui/textarea';
import { findFilePublicationTableLinks, parseFilePublicationTableLink } from '@shared/file-publication-link';
import { FILE_PUBLICATION_LIMITS } from '@shared/file-publication-limits';
import {
  FILE_PUBLICATION_CODE_LIMIT, FILE_PUBLICATION_NATURE, FILE_PUBLICATION_VERSION_LIMIT, type FilePublicationNotice,
} from '@shared/file-publication-notice';
import {
  createPublicationRequestId, deletePublicationHistoryEntry, downloadPublicationFile, loadPublicationBatch, loadPublicationHistory, loadPublicationOptions,
  lookupPublicationSubmission, parsePublication, publicationError, publicationNeedsFileDetails, publicationResultUncertain, publicationSchemaChanged,
  publicationRegistrationPending, publicationVersionConflict, retryPublicationDeliveries, reviewPublication, submitPublication,
  SUPERVISOR_REGISTRATION_LABEL,
  type PublicationBatch, type PublicationDelivery, type PublicationFile, type PublicationGroup, type PublicationPreview,
  type PublicationOptions, type PublicationHistoryPage, type PublicationRecipientPerson, type PublicationSubmissionMode,
} from './api';
import { canStartPublicationHistory, projectReview } from './history-load';
import ManualPublication from './ManualPublication';
import PresetManager from './PresetManager';
import PublicationSourcePicker from './PublicationSourcePicker';
import RecipientPeoplePicker, { usePublicationRecipientRoster } from './RecipientPeoplePicker';
import RecordManager, { RecordField } from './RecordManager';
import type { FilePublicationFieldValue } from '@shared/file-publication-fields';
import {
  PUBLICATION_GROUP_ID, fileKey, publicationRecipientLines, readPublicationDraft, remainingPublicationDraft,
  restorePublicationFileEdits, restorePublicationRecipients, updatePublicationDraft, type PublicationDraft, type PublicationFileDraft,
} from './publication-draft';
import { publicationFileRow } from './publication-files';
import {
  EMPTY_PUBLICATION_AUDIENCE, changePublicationAudiencePerson, publicationAudiencePeople, publicationProcedureTypes,
} from './publication-audience';
import './styles.css';
import './delivery-layout.css';

const TABLE_LINK_REQUIRED = '请复制飞书具体数据表的链接，链接中需包含 table=tbl…';
const SINGLE_TABLE_LINK_REQUIRED = '检测到多个飞书数据表链接，请一次粘贴一个。';
const PUBLICATION_UUID = /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/iu;
const EXTENSIONS = [
  '.pdf', '.doc', '.docx', '.xls', '.xlsx', '.csv', '.ppt', '.pptx', '.txt', '.md',
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.tif', '.tiff', '.zip', '.rar', '.7z',
];
const STATUS: Record<PublicationBatch['status'], string> = {
  syncing: '写入台账中',
  pending: '待审核',
  publishing: '发布中',
  published: '已发布',
  archived: '已保存到台账',
  rejected: '已驳回',
  failed: '待核对',
};
const PAGE_SIZE = 20;
const DELIVERY_STATUS: Record<PublicationDelivery['status'], string> = {
  pending: '待投递',
  sending: '投递中',
  sent: '已送达',
  failed: '投递失败',
  uncertain: '待核对',
  not_applicable: '无需投递',
};

type BatchMode = 'review' | 'download' | 'details';
const dateFormat = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Taipei', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});

function formatDate(value: string) {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '—' : dateFormat.format(date);
}

function formatSize(bytes: number) {
  if (bytes >= 1024 ** 2) return `${Number((bytes / 1024 ** 2).toFixed(1))} MB`;
  if (bytes >= 1024) return `${Math.ceil(bytes / 1024)} KB`;
  return `${bytes} B`;
}

function publicationFavoritesKey(account: string) {
  return `file-publication:favorite-tables:${account}`;
}

function readPublicationFavorites(account: string | null): string[] {
  if (!account) return [];
  try {
    const value: unknown = JSON.parse(localStorage.getItem(publicationFavoritesKey(account)) ?? '[]');
    return Array.isArray(value) ? value.filter((url): url is string => typeof url === 'string') : [];
  } catch {
    return [];
  }
}

function recipientLabel(recipient: PublicationGroup) {
  return recipient.kind && recipient.name !== recipient.id ? `${recipient.name}（${recipient.id}）` : recipient.name;
}

function batchStatusLabel(batch: PublicationBatch) {
  if (batch.mode === 'publish') {
    if (batch.status === 'syncing') return '存档中';
    if (batch.status === 'published') return '已发布并存档';
  }
  return batch.status === 'published' && batch.error ? '已发布 · 通知待核对' : STATUS[batch.status];
}

function batchIsActive(batch?: PublicationBatch) {
  return !!batch && (batch.status === 'syncing' || batch.status === 'publishing' || batch.receiptStatus === 'pending' ||
    publicationRegistrationPending(batch));
}

export default function FilePublicationPage() {
  const access = useAccess();
  const scope = JSON.stringify([access.accountId, access.principalFingerprint, access.authorizationVersion,
    access.pagePermissionsRevision, access.impersonation?.actorAccountId]);
  const draftAccount = !access.impersonation ? access.accountId ?? null : null;
  return <PublicationView key={scope} scope={scope} draftAccount={draftAccount} readAllowed={canStartPublicationHistory(access)} />;
}

function PublicationView({ scope, draftAccount, readAllowed }: {
  scope: string; draftAccount: string | null; readAllowed: boolean;
}) {
  const queryClient = useQueryClient();
  const [searchParams] = useSearchParams();
  const requestedBatchId = searchParams.get('batch');
  const focusBatchId = requestedBatchId && PUBLICATION_UUID.test(requestedBatchId) ? requestedBatchId.toLowerCase() : null;
  const historyKey = ['file-publication', 'batches', scope];
  const optionsKey = ['file-publication', 'options', scope];
  const options = useQuery({
    queryKey: optionsKey,
    queryFn: ({ signal }) => loadPublicationOptions(signal),
    retry: false,
    refetchOnMount: 'always',
    refetchOnWindowFocus: 'always',
  });
  const canReadPublication = options.data?.canReadPublication !== false;
  const canPublish = options.data?.canPublish === true;
  const canUsePublication = canReadPublication || canPublish;
  const canManageRecords = options.data?.canManageRecords === true;
  const canPublishManually = options.data?.canPublishManually === true;
  const picker = useRef<HTMLInputElement>(null);
  const noticePreview = useRef<HTMLDetailsElement>(null);
  const parseRequest = useRef<AbortController>(null);
  const submitInFlight = useRef(false);
  const hadVisibleDraft = useRef(false);
  const pendingDraft = useRef<PublicationDraft | null>(null);
  const [link, setLink] = useState('');
  const [linkError, setLinkError] = useState('');
  const [favoriteUrls, setFavoriteUrls] = useState(() => readPublicationFavorites(draftAccount));
  const [favoriteFeedback, setFavoriteFeedback] = useState('');
  const [files, setFiles] = useState<File[]>([]);
  const [groupIds, setGroupIds] = useState<string[]>([]);
  const [recipientText, setRecipientText] = useState('');
  const [audience, setAudience] = useState(EMPTY_PUBLICATION_AUDIENCE);
  const [legacyRecipientInputs, setLegacyRecipientInputs] = useState<string[]>([]);
  const [preview, setPreview] = useState<PublicationPreview | null>(null);
  const [fileEdits, setFileEdits] = useState<Record<string, PublicationFileDraft>>({});
  const [formError, setFormError] = useState('');
  const [feedback, setFeedback] = useState('');
  const [parsing, setParsing] = useState(false);
  const [schemaStale, setSchemaStale] = useState(false);
  const [sendingMode, setSendingMode] = useState<PublicationSubmissionMode | null>(null);
  const [pendingRequestId, setPendingRequestId] = useState<string | null>(null);
  const [pendingMode, setPendingMode] = useState<PublicationSubmissionMode>('release');
  const [draftLoaded, setDraftLoaded] = useState(false);
  const [draftResetting, setDraftResetting] = useState(false);
  const [draftSaved, setDraftSaved] = useState(false);
  const [draftNotice, setDraftNotice] = useState('');
  const [draftIssue, setDraftIssue] = useState('');
  const [dragging, setDragging] = useState(false);
  const [search, setSearch] = useState('');
  const [searchQuery, setSearchQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState('');
  const [dates, setDates] = useState({ from: '', to: '' });
  const [historyPage, setHistoryPage] = useState<number | null>(null);
  const [detail, setDetail] = useState<{ batch: PublicationBatch; mode: BatchMode } | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<PublicationBatch | null>(null);
  const [tab, setTab] = useState('publication');
  const visibleTab = !canUsePublication ? 'records' :
    (tab === 'manual' && canPublishManually || tab === 'records' && canManageRecords) ? tab : 'publication';
  const rangeInvalid = !!dates.from && !!dates.to && dates.from > dates.to;
  const hasHistoryFilters = !!(search.trim() || statusFilter || dates.from || dates.to);
  const searchPending = search.trim() !== searchQuery;
  const historyParams = {
    page: historyPage ?? 1,
    pageSize: PAGE_SIZE,
    q: searchQuery || undefined,
    status: statusFilter || undefined,
    from: dates.from || undefined,
    to: dates.to || undefined,
    focus: historyPage == null && !hasHistoryFilters ? focusBatchId || undefined : undefined,
  };
  const historyAuthorized = options.isSuccess && canReadPublication;
  const historyWriteAt = useRef(0);
  const history = useQuery({
    queryKey: [...historyKey, historyParams],
    queryFn: ({ signal }) => loadPublicationHistory(historyParams, signal),
    // Keep the server's read guard. Create-only and record-only accounts wait for options.
    enabled: (historyAuthorized || (options.isPending && readAllowed)) &&
      visibleTab === 'publication' && !rangeInvalid && !searchPending,
    retry: false,
    refetchInterval: query => {
      if (!query.state.data?.batches.some(batchIsActive)) return false;
      const elapsed = Date.now() - historyWriteAt.current;
      return historyWriteAt.current && elapsed >= 0 && elapsed < 600 ? 350 : 4_000;
    },
  });

  const canArchive = options.data?.canArchive === true;
  const draftReady = !draftAccount || draftLoaded;
  const submitting = sendingMode !== null;
  const submitUncertain = pendingRequestId !== null;
  const locked = submitting || draftResetting || submitUncertain || !draftReady;
  const roster = usePublicationRecipientRoster(scope, canPublish && visibleTab === 'publication' && !locked);
  const original = useQuery({
    queryKey: ['file-publication', 'submission', scope, pendingRequestId],
    queryFn: ({ signal }) => lookupPublicationSubmission(pendingRequestId!, signal),
    enabled: canPublish && draftReady && submitUncertain,
    retry: false,
    refetchOnWindowFocus: false,
  });
  const groups = options.data?.groups || [];
  const sources = options.data?.sources || [];
  const recordSources = options.data?.recordSources ?? sources;
  const selectedSource = preview && !schemaStale ? sources.find(source => source.url === preview.sourceUrl) : undefined;
  const selectedPresetUrl = sources.find(source => source.url === link)?.url ?? selectedSource?.url ?? '';
  const sourceUnavailable = options.isSuccess && !!preview?.sourceUrl &&
    !sources.some(source => source.url === preview.sourceUrl);
  const deleteEntry = useMutation({
    mutationFn: (row: PublicationBatch) => deletePublicationHistoryEntry(row.id, row.documentId),
    onSuccess: async (_, row) => {
      await queryClient.cancelQueries({ queryKey: historyKey });
      queryClient.setQueriesData<PublicationHistoryPage>({ queryKey: historyKey }, current => {
        if (!current) return current;
        const batches = current.batches.filter(item => item.id !== row.id || item.documentId !== row.documentId);
        return { ...current, batches, total: current.total - (current.batches.length - batches.length) };
      });
      setDeleteTarget(null);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: historyKey }),
        queryClient.invalidateQueries({ queryKey: ['file-publication', 'batch-detail', scope, row.id] }),
      ]);
    },
  });
  const limits = options.data?.limits || FILE_PUBLICATION_LIMITS;
  const totalSize = files.reduce((sum, file) => sum + file.size, 0);
  const fileRows = files.map(file => publicationFileRow(file, preview, fileEdits[fileKey(file)]));
  const procedureTypes = publicationProcedureTypes(audience.type, fileRows.map((row, index) => ({ name: files[index].name, code: row.code })));
  const audienceLoading = !!procedureTypes.length && !roster.data;
  const recipientPeople = submitUncertain && pendingDraft.current
    ? restorePublicationRecipients(pendingDraft.current).people
    : publicationAudiencePeople(audience, !!procedureTypes.length, roster.data ?? []);
  const manualGroupIds = publicationRecipientLines(recipientText);
  const selectedIds = new Set(recipientPeople.map(person => person.openId));
  const otherRecipientIds = [...new Set([...groupIds, ...legacyRecipientInputs, ...manualGroupIds])]
    .filter(id => !selectedIds.has(id));
  const recipientCount = recipientPeople.length + otherRecipientIds.length;
  const groupError = !submitUncertain && manualGroupIds.some(value => !PUBLICATION_GROUP_ID.test(value));
  const recipientError = groupError
    ? '群会话 ID 须以 oc_ 开头，每行填写一个。'
    : !submitUncertain && groupIds.some(id => !groups.some(group => group.id === id))
      ? '原草稿有已取消配置的通知群，请移除后重新填写群会话 ID。'
      : '';
  const groupName = (id: string) => groups.find(group => group.id === id)?.name ?? id;
  const hasRecipients = recipientCount > 0;
  const titleField = preview?.fields.find(field => field.required);
  const codeFieldKey = preview?.codeFieldKey;
  const archiveUrl = preview && !parsing && !schemaStale && !sourceUnavailable
    ? parseFilePublicationTableLink(preview.sourceUrl)?.url ?? '' : '';
  const extraFields = preview?.fields.filter(field => ![
    titleField?.key, codeFieldKey, preview?.noticeNatureFieldKey, preview?.noticeVersionFieldKey,
  ].includes(field.key)) ?? [];
  const missingTitle = fileRows.some(row => !row.title.trim());
  const missingNotice = fileRows.some(row => !row.nature || !row.code.trim() || !row.version.trim());
  const invalidLedgerInfo = fileRows.some(row => row.invalidLedgerFields.length);
  const missingRecognizedCode = fileRows.some(row => codeFieldKey && row.codeNeedsInput && !row.code.trim());
  const missingFileDefaults = fileRows.length > 1 && fileRows.some(row => !row.hasDefaults);
  const submitDisabled = submitting || draftResetting || !draftReady || original.isFetching || !!original.data ||
    parsing || (!submitUncertain && (!!linkError || schemaStale || missingTitle || missingFileDefaults || invalidLedgerInfo || missingRecognizedCode)) ||
    sourceUnavailable || !preview || !files.length;
  const visible = historyAuthorized && !rangeInvalid && !searchPending ? history.data?.batches ?? [] : [];
  const total = history.data?.total ?? 0;
  const page = history.data?.page ?? 1;
  const pages = Math.max(1, Math.ceil(total / (history.data?.pageSize ?? PAGE_SIZE)));
  const hasFocusedBatch = visible.some(row => row.id === focusBatchId);
  const historyLoading = !rangeInvalid && (searchPending || options.isPending || (options.isSuccess && history.isPending));

  const restoreDraft = useCallback((draft: PublicationDraft) => {
    parseRequest.current?.abort();
    hadVisibleDraft.current = true;
    pendingDraft.current = draft.pendingRequestId ? draft : null;
    setLink(draft.link);
    setLinkError('');
    setFiles(draft.files);
    setGroupIds(draft.groupIds);
    const recipients = restorePublicationRecipients(draft);
    setRecipientText(recipients.groupText);
    setAudience(draft.recipientAudience ?? { ...EMPTY_PUBLICATION_AUDIENCE, additions: recipients.people });
    setLegacyRecipientInputs(recipients.legacy);
    setPreview(draft.preview);
    setFileEdits(restorePublicationFileEdits(draft));
    setSchemaStale(draft.schemaStale);
    setPendingRequestId(draft.pendingRequestId);
    setPendingMode(draft.pendingMode === 'archive' && draft.pendingRequestId ? 'archive' : 'release');
    setParsing(false);
    setFormError('');
    setDraftNotice(draft.pendingRequestId ? '已恢复原提交内容。' : '已恢复此浏览器中保存的草稿。');
  }, []);

  useEffect(() => {
    if (!canPublish || !draftAccount) return;
    let active = true;
    void readPublicationDraft(draftAccount).then(draft => {
      if (active && draft) restoreDraft(draft);
    }).catch(() => {
      if (active) setDraftIssue('无法读取本地草稿，请检查浏览器存储设置。');
    }).finally(() => {
      if (active) setDraftLoaded(true);
    });
    return () => { active = false; };
  }, [canPublish, draftAccount, restoreDraft]);

  useEffect(() => {
    if (!canPublish || !draftAccount || !draftReady || locked) return;
    const hasDraft = link || files.length || recipientText || groupIds.length || legacyRecipientInputs.length ||
      audience.type !== 'auto' || audience.additions.length || audience.exclusions.length;
    if (!hasDraft && !hadVisibleDraft.current) return;
    hadVisibleDraft.current = !!hasDraft;
    setDraftSaved(false);
    let active = true;
    void updatePublicationDraft(draftAccount, hasDraft ? {
      link, files, groupIds, recipientText, recipientPeople: audience.additions, recipientAudience: audience,
      legacyRecipientInputs, preview, fieldEdits: {}, fileEdits,
      schemaStale: schemaStale || parsing, pendingRequestId: null,
    } : null).then(result => {
      if (!active) return;
      if (result.saved === false && result.draft) restoreDraft(result.draft);
      else {
        setDraftIssue('');
        setDraftSaved(!!hasDraft);
      }
    }).catch(() => {
      if (active) setDraftIssue('草稿暂未保存，请释放浏览器存储空间后重试。');
    });
    return () => { active = false; };
  }, [canPublish, draftAccount, draftReady, locked, link, files, groupIds, recipientText, audience,
    legacyRecipientInputs, preview, fileEdits, schemaStale, parsing, restoreDraft]);

  const clearDraftState = useCallback(() => {
    parseRequest.current?.abort();
    noticePreview.current?.removeAttribute('open');
    hadVisibleDraft.current = false;
    pendingDraft.current = null;
    setLink('');
    setLinkError('');
    setFiles([]);
    setGroupIds([]);
    setRecipientText('');
    setAudience(EMPTY_PUBLICATION_AUDIENCE);
    setLegacyRecipientInputs([]);
    setFileEdits({});
    setPendingRequestId(null);
    setPendingMode('release');
    setParsing(false);
    setPreview(null);
    setSchemaStale(false);
    setFormError('');
    setDraftNotice('');
    setDraftSaved(false);
  }, []);

  const showAccepted = useCallback((count: number, mode: PublicationSubmissionMode, remaining: number) => {
    setSearch('');
    setSearchQuery('');
    setStatusFilter('');
    setDates({ from: '', to: '' });
    setHistoryPage(1);
    const action = mode === 'archive' ? '存入台账' : '发布';
    const accepted = `已受理 ${count} 个文件的${action}。` + (remaining ? `还有 ${remaining} 个文件待提交。` :
      mode === 'release' ? '通知送达后自动存档。' : '');
    setFeedback(canReadPublication ? accepted + '可在发布历史查看进度。' : accepted);
    if (canReadPublication) {
      historyWriteAt.current = Date.now();
      void queryClient.invalidateQueries({ queryKey: ['file-publication', 'batches', scope] });
    }
  }, [canReadPublication, queryClient, scope]);

  const saveSubmissionDraft = useCallback(async (draft: PublicationDraft | null, expectedId: string | null) => {
    if (!draftAccount) return true;
    const result = await updatePublicationDraft(draftAccount, draft, expectedId);
    if (result.saved === false) {
      if (result.draft) restoreDraft(result.draft);
      else clearDraftState();
      return false;
    }
    return true;
  }, [clearDraftState, draftAccount, restoreDraft]);

  const acceptRecovered = useCallback(async (id: string, mode: PublicationSubmissionMode) => {
    const draft = pendingDraft.current;
    if (submitInFlight.current || draft?.pendingRequestId !== id) return;
    submitInFlight.current = true;
    setDraftResetting(true);
    try {
      const remaining = remainingPublicationDraft(draft);
      if (await saveSubmissionDraft(remaining, id)) {
        if (remaining) restoreDraft(remaining);
        else clearDraftState();
        showAccepted(draft.groupedRelease || !draft.fileEdits ? draft.files.length : 1, mode, remaining?.files.length ?? 0);
      }
    } catch {
      setDraftIssue('已核对原提交，浏览器未能保存剩余草稿，请重试核对。');
    } finally {
      submitInFlight.current = false;
      setDraftResetting(false);
    }
  }, [clearDraftState, restoreDraft, saveSubmissionDraft, showAccepted]);

  useEffect(() => {
    if (pendingRequestId && original.data) void acceptRecovered(pendingRequestId, pendingMode);
  }, [acceptRecovered, original.data, pendingMode, pendingRequestId]);

  useEffect(() => () => parseRequest.current?.abort(), []);
  useEffect(() => {
    const timer = window.setTimeout(() => setSearchQuery(search.trim()), 300);
    return () => window.clearTimeout(timer);
  }, [search]);
  useEffect(() => { if (canReadPublication && focusBatchId) setTab('publication'); }, [canReadPublication, focusBatchId]);
  useEffect(() => {
    if (visibleTab === 'publication' && hasFocusedBatch && historyPage == null && focusBatchId) {
      document.getElementById(`file-publication-${focusBatchId}`)?.scrollIntoView({ block: 'nearest' });
    }
  }, [focusBatchId, hasFocusedBatch, historyPage, visibleTab]);

  function resetPreview() {
    parseRequest.current?.abort();
    setParsing(false);
    setSchemaStale(false);
    setPreview(null);
  }

  function changeLink(value: string) {
    if (locked) return;
    setLink(value);
    setLinkError('');
    setFormError('');
    setFeedback('');
    setFavoriteFeedback('');
    setFileEdits(current => Object.fromEntries(Object.entries(current).map(([key, edits]) => [key, { notice: edits.notice }])));
    resetPreview();
  }

  function toggleFavorite() {
    if (!draftAccount || locked || parsing || !selectedSource) return;
    const url = selectedSource.url;
    const saved = readPublicationFavorites(draftAccount).filter(value => sources.some(source => source.url === value));
    const removing = saved.includes(url);
    const next = removing ? saved.filter(value => value !== url) : [...saved, url];
    try {
      localStorage.setItem(publicationFavoritesKey(draftAccount), JSON.stringify(next));
      setFavoriteUrls(next);
      setFavoriteFeedback(removing ? '已移出常用台账。' : '已加入常用台账，保存在此浏览器。');
    } catch {
      setFavoriteFeedback('无法保存常用台账，请检查浏览器存储设置。');
    }
  }

  function editPublicationField(file: string, key: string, name: string, value: FilePublicationFieldValue) {
    setFileEdits(current => ({ ...current, [file]: {
      ...current[file], fields: { ...current[file]?.fields, [key]: { name, value } },
    } }));
  }

  function editNotice(file: string, value: Partial<FilePublicationNotice>) {
    setFileEdits(current => ({ ...current, [file]: {
      ...current[file], notice: { ...current[file]?.notice, ...value },
    } }));
  }

  async function parse(nextLink = link, nextFiles = files) {
    if (!nextLink.trim() || locked) return;
    const targets = findFilePublicationTableLinks(nextLink);
    if (targets.length !== 1) {
      setLinkError(targets.length ? SINGLE_TABLE_LINK_REQUIRED : TABLE_LINK_REQUIRED);
      return;
    }
    const [target] = targets;
    parseRequest.current?.abort();
    const request = new AbortController();
    parseRequest.current = request;
    setLink(target);
    setLinkError('');
    setParsing(true);
    setFormError('');
    setFeedback('');
    try {
      const result = await parsePublication(target, nextFiles, request.signal);
      if (request.signal.aborted) return;
      if (!result?.tableName || !Array.isArray(result.fields)) throw new Error('Invalid publication preview');
      setPreview(result);
      setSchemaStale(false);
    } catch (error) {
      if (!request.signal.aborted) {
        setSchemaStale(true);
        setFormError(publicationError(error, '解析失败，请核对多维表链接后重试。'));
      }
    } finally {
      if (!request.signal.aborted) setParsing(false);
    }
  }

  function replaceFiles(next: File[]) {
    setFiles(next);
    const retained = new Set(next.map(fileKey));
    setFileEdits(current => Object.fromEntries(Object.entries(current).filter(([key]) => retained.has(key))));
    setFeedback('');
    setFormError('');
    if (link.trim() && !linkError) void parse(link, next);
  }

  function addFiles(incoming: FileList | null) {
    if (!incoming?.length || locked) return;
    const next = new Map(files.map(file => [fileKey(file), file]));
    for (const file of incoming) next.set(fileKey(file), file);
    const list = Array.from(next.values());
    const invalid = list.find(file => {
      const name = file.name.trim().normalize('NFC');
      const separator = name.lastIndexOf('.');
      return separator < 1 || !EXTENSIONS.includes(name.slice(separator).toLowerCase()) || Array.from(name).length > 180 ||
        /[\\/\u0000-\u001f\u007f]/u.test(name) || file.size <= 0;
    });
    if (invalid) {
      setFormError(`“${invalid.name}”为空文件、名称超过 180 字符或格式不受支持。`);
      return;
    }
    if (list.length > limits.maxFiles ||
        list.some(file => file.size > limits.maxFileBytes) ||
        list.reduce((sum, file) => sum + file.size, 0) > limits.maxTotalBytes) {
      setFormError(`每批最多 ${limits.maxFiles} 个文件，单个不超过 ${formatSize(limits.maxFileBytes)}，总计不超过 ${formatSize(limits.maxTotalBytes)}。`);
      return;
    }
    replaceFiles(list);
  }

  function dropFiles(event: DragEvent) {
    event.preventDefault();
    setDragging(false);
    addFiles(event.dataTransfer.files);
  }

  function changeRecipientPerson(person: PublicationRecipientPerson, selected: boolean) {
    if (locked) return;
    setAudience(current => changePublicationAudiencePerson(current, person, selected));
  }

  async function clearDraft() {
    if (locked) return;
    setDraftResetting(true);
    try {
      if (draftAccount) {
        const result = await updatePublicationDraft(draftAccount, null);
        if (result.saved === false && result.draft) {
          restoreDraft(result.draft);
          return;
        }
      }
      clearDraftState();
      setDraftIssue('');
    } catch {
      setDraftIssue('无法清除本地草稿，请稍后重试。');
    } finally {
      setDraftResetting(false);
    }
  }

  async function submit(mode: PublicationSubmissionMode) {
    if (!canPublish || (mode === 'archive' && !canArchive) ||
        (submitUncertain && mode !== pendingMode) || submitDisabled || !preview ||
        (mode === 'release' && (recipientError || ((!hasRecipients || audienceLoading || missingNotice || !archiveUrl) && !submitUncertain))) ||
        submitInFlight.current) return;
    submitInFlight.current = true;
    setSendingMode(mode);
    setFormError('');
    setFeedback('');
    let draft: PublicationDraft | null = pendingDraft.current ?? {
      link, files, groupIds, recipientText, recipientPeople, recipientAudience: audience,
      legacyRecipientInputs, preview, fieldEdits: {}, fileEdits,
      schemaStale, pendingRequestId: null,
    };
    let accepted = 0;
    try {
      while (draft) {
        const originalId = draft.pendingRequestId;
        const id = originalId ?? createPublicationRequestId();
        const active: PublicationDraft = { ...draft, pendingRequestId: id, pendingMode: mode,
          groupedRelease: originalId ? draft.groupedRelease : mode === 'release',
        };
        try {
          // Persist the submission and its request ID before sending it.
          if (!await saveSubmissionDraft(active, originalId)) return;
          setDraftIssue('');
        } catch {
          restoreDraft(draft);
          if (accepted) showAccepted(accepted, mode, draft.files.length);
          setFormError('未能保存提交编号，请检查浏览器存储空间后重试。');
          return;
        }

        const file = active.files[0];
        const row = publicationFileRow(file, active.preview, active.fileEdits ? active.fileEdits[fileKey(file)] : {
          fields: active.fieldEdits, notice: active.notice,
        });
        try {
          const documents = active.groupedRelease ? active.files.map(attachment => {
            const item = publicationFileRow(attachment, active.preview, active.fileEdits?.[fileKey(attachment)]);
            return { metadata: item.metadata, notice: item.publicationNotice };
          }) : undefined;
          const attachments = documents || !active.fileEdits ? active.files : [file];
          const recipients = restorePublicationRecipients(active);
          const recipientInputs = [...new Set([
            ...recipients.people.map(person => person.openId), ...recipients.legacy, ...publicationRecipientLines(recipients.groupText),
          ])];
          await submitPublication(id, active.link.trim(), active.groupIds, row.metadata,
            attachments, recipientInputs, active.preview?.schemaVersion, mode, row.publicationNotice, documents);
        } catch (error) {
          const needsReparse = publicationSchemaChanged(error) || publicationNeedsFileDetails(error);
          const uncertain = !needsReparse && (!!originalId || publicationResultUncertain(error) || publicationVersionConflict(error));
          let next = active;
          if (!uncertain) {
            const editable = { ...active, fileEdits: restorePublicationFileEdits(active), schemaStale: needsReparse,
              pendingRequestId: null, pendingMode: undefined, groupedRelease: undefined };
            try {
              if (!await saveSubmissionDraft(editable, id)) return;
              next = editable;
            } catch {
              setDraftIssue('浏览器未能保存草稿状态，请先核对原提交。');
            }
          }
          restoreDraft(next);
          if (accepted) showAccepted(accepted, mode, next.files.length);
          else if (next.pendingRequestId) void queryClient.invalidateQueries({ queryKey: historyKey });
          setFormError(`${active.groupedRelease ? '' : file.name + '：'}${publicationError(error, uncertain ? '暂未确认提交结果，请核对原提交。' : '提交失败，请检查输入后重试。')}`);
          return;
        }

        accepted += active.groupedRelease || !active.fileEdits ? active.files.length : 1;
        const remaining = remainingPublicationDraft(active);
        try {
          if (!await saveSubmissionDraft(remaining, id)) {
            showAccepted(accepted, mode, remaining?.files.length ?? 0);
            return;
          }
        } catch {
          restoreDraft(active);
          showAccepted(accepted, mode, remaining?.files.length ?? 0);
          setDraftIssue('文件已受理，浏览器未能保存剩余草稿，请先核对原提交。');
          return;
        }
        draft = remaining;
      }
      clearDraftState();
      showAccepted(accepted, mode, 0);
    } finally {
      submitInFlight.current = false;
      setSendingMode(null);
    }
  }

  return (
    <main className="file-publication">
      <Tabs value={visibleTab} onValueChange={setTab}>
      <header className="file-publication__command">
        <h1><Upload aria-hidden="true" />文件发布</h1>
        {canUsePublication && (canManageRecords || canPublishManually) && (
          <TabsList className="file-publication__tablist" aria-label="文件发布操作">
            <TabsTrigger value="publication">{canReadPublication ? '提交与历史' : '新建发布'}</TabsTrigger>
            {canPublishManually && <TabsTrigger value="manual"><Send aria-hidden="true" />手动发布</TabsTrigger>}
            {canManageRecords && <TabsTrigger value="records"><Table2 aria-hidden="true" />多维表记录</TabsTrigger>}
          </TabsList>
        )}
        {(options.data?.presetRevision !== undefined || canReadPublication && visibleTab === 'publication' && options.isSuccess) && (
          <div className="file-publication__command-actions">
            {canReadPublication && visibleTab === 'publication' && options.isSuccess && (
              <Button asChild variant="outline" size="sm" className="file-publication__history-link">
                <a href="#publication-history-title" aria-label="查看发布历史"><ArrowDown aria-hidden="true" />发布历史</a>
              </Button>
            )}
            {options.data?.presetRevision !== undefined && (
              <PresetManager revision={options.data.presetRevision} sources={sources} checkLink={value => !!parseFilePublicationTableLink(value)}
                reload={async () => { await options.refetch({ throwOnError: true }); }}
                onSaved={async result => {
                  await queryClient.cancelQueries({ queryKey: optionsKey, exact: true });
                  queryClient.setQueryData<PublicationOptions>(optionsKey, current => current && { ...current, ...result });
                }} />
            )}
          </div>
        )}
      </header>
      {options.isSuccess && canPublish && sources.length === 0 && (
        <p className="file-publication__notice" role="status">尚未配置发布台账，请联系管理员登记多维表链接。</p>
      )}
      {canUsePublication && <TabsContent value="publication" forceMount className="file-publication__tab-content">
      <div className="file-publication__layout">
        {(canPublish || !options.isSuccess) && <section className="file-publication__panel">
          <h2 className="file-publication__heading"><CloudUpload aria-hidden="true" />新建发布</h2>
          {options.isPending && <p className="file-publication__state" role="status">正在读取发布配置…</p>}
          {options.isError && (
            <p className="file-publication__state" role="alert">
              {publicationError(options.error, '发布配置读取失败。')}
              <Button type="button" variant="link" onClick={() => void options.refetch()}>重新加载</Button>
            </p>
          )}
          {canPublish && (
            <form className="file-publication__form" onSubmit={event => { event.preventDefault(); void submit('release'); }}>
              {!draftReady && <p className="file-publication__state" role="status">正在读取本地草稿…</p>}
              {draftNotice && <p className="file-publication__state" role="status">{draftNotice}</p>}
              {draftSaved && !draftNotice && !submitUncertain &&
                <p className="file-publication__state" role="status">草稿已保存在此浏览器</p>}
              <div className="file-publication__form-columns">
                <div className="file-publication__form-stack">
                  <fieldset disabled={locked}>
                     <legend className="file-publication__label">上传文件 <span>每个文件独立存档</span></legend>
                    <input
                      ref={picker} type="file" aria-label="选择上传文件" className="sr-only" tabIndex={-1}
                      accept={EXTENSIONS.join(',')} multiple
                      onChange={event => { addFiles(event.currentTarget.files); event.currentTarget.value = ''; }}
                    />
                    <button
                      type="button" className="file-publication__drop" data-dragging={dragging}
                      onClick={() => picker.current?.click()} onDragOver={event => { event.preventDefault(); if (!locked) setDragging(true); }}
                      onDragLeave={() => setDragging(false)} onDrop={dropFiles}
                    >
                      <CloudUpload aria-hidden="true" />
                       <span className="file-publication__drop-copy">
                         <strong>{files.length ? '添加文件' : '选择文件或拖放到这里'}</strong>
                         <span>PDF、Word、Excel、图片或压缩包</span>
                         <span>最多 {limits.maxFiles} 个 · 单个 {formatSize(limits.maxFileBytes)} · 合计 {formatSize(limits.maxTotalBytes)}</span>
                       </span>
                    </button>
                    {files.length > 0 && (
                       <>
                       <p className="file-publication__file-total">已选 {files.length} 个文件 · 共 {formatSize(totalSize)}</p>
                      <ul className="file-publication__files" aria-label="本批次文件">
                        {files.map(file => (
                          <li key={fileKey(file)}>
                            <FileText aria-hidden="true" />
                            <span>{file.name}</span><small>{formatSize(file.size)}</small>
                            <Button type="button" variant="ghost" size="icon-sm" aria-label={`移除 ${file.name}`}
                              onClick={() => replaceFiles(files.filter(item => item !== file))}><X aria-hidden="true" /></Button>
                          </li>
                        ))}
                      </ul>
                       </>
                    )}
                  </fieldset>

                  <fieldset disabled={locked} className="file-publication__source">
                    <label className="file-publication__label" htmlFor="publication-bitable">存档多维链接 <span>发布时必选</span></label>
                    {sources.length > 0 && (
                      <PublicationSourcePicker key={scope} sources={sources} favoriteUrls={favoriteUrls} selectedUrl={selectedPresetUrl}
                        onSelect={url => { if (url !== link) changeLink(url); void parse(url); }}>
                        {draftAccount && selectedSource && (
                          <Button type="button" variant="outline" disabled={parsing} onClick={toggleFavorite}>
                            <Bookmark aria-hidden="true" fill={favoriteUrls.includes(selectedSource.url) ? 'currentColor' : 'none'} />
                            {favoriteUrls.includes(selectedSource.url) ? '移出常用' : '加入常用'}
                          </Button>
                        )}
                      </PublicationSourcePicker>
                    )}
                    <div className="file-publication__source-input">
                      <Input
                        id="publication-bitable" inputMode="url" value={link}
                        placeholder="粘贴飞书多维表链接" maxLength={1000}
                        aria-invalid={!!linkError || (schemaStale && !!formError)}
                        aria-describedby={linkError || (schemaStale && formError) ? 'publication-bitable-error' : undefined}
                        onChange={event => changeLink(event.target.value)}
                        onPaste={event => {
                          if (locked) return;
                          const data = event.clipboardData;
                          const template = document.createElement('template');
                          template.innerHTML = data.getData('text/html');
                          const hrefs = Array.from(template.content.querySelectorAll('a[href]'), anchor => anchor.getAttribute('href') ?? '');
                          const targets = findFilePublicationTableLinks(
                            [data.getData('text/plain'), data.getData('text/uri-list')].join('\n'), hrefs,
                          );
                          event.preventDefault();
                          if (targets.length !== 1) {
                            setLinkError(targets.length ? SINGLE_TABLE_LINK_REQUIRED : TABLE_LINK_REQUIRED);
                            return;
                          }
                          const [target] = targets;
                          if (target !== link) changeLink(target);
                          void parse(target);
                        }}
                        onKeyDown={event => {
                          if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
                            event.preventDefault();
                            if (!parsing) void parse();
                          }
                        }}
                      />
                      <Button type="button" variant="outline" disabled={!link.trim() || parsing} onClick={() => void parse()}>
                        {parsing ? <Loader2 className="animate-spin" aria-hidden="true" /> : <Link2 aria-hidden="true" />}
                        {parsing ? '解析中' : schemaStale ? '重新解析' : '解析链接'}
                      </Button>
                    </div>
                    <div role="status">
                      {favoriteFeedback && <p className="file-publication__state">{favoriteFeedback}</p>}
                      {parsing ? <p className="file-publication__state">正在核对台账字段…</p> : preview && !schemaStale && !sourceUnavailable && (
                        <p className="file-publication__source-ready">
                          <CheckCircle2 aria-hidden="true" /><span>已解析 {preview.tableName}</span>
                          {archiveUrl && <a href={archiveUrl} target="_blank" rel="noreferrer">打开飞书台账</a>}
                        </p>
                      )}
                    </div>
                    {sourceUnavailable && <p className="file-publication__alert" role="alert">
                      当前台账已从共享预存列表移除。链接和附件仍保留，请选择或粘贴其他已获准的台账。
                    </p>}
                    {(linkError || (schemaStale && formError)) &&
                      <p id="publication-bitable-error" className="file-publication__alert" role="alert">{linkError || formError}</p>}
                  </fieldset>
                  {preview && archiveUrl && fileRows.length > 0 && (
                    <fieldset disabled={locked} className="file-publication__notice-fields">
                      <legend className="file-publication__label">发布信息</legend>
                      {fileRows.map((row, index) => (
                        <div key={row.key} className="file-publication__file-metadata" role="group" aria-labelledby={`publication-upload-${index}`}>
                          <p className="file-publication__file-label" id={`publication-upload-${index}`}>{row.file.name}</p>
                          <div className="file-publication__metadata">
                            <div className="file-publication__metadata-field">
                              <label htmlFor={`publication-nature-${index}`}>发布文件性质 <span>（发布时必填）</span></label>
                              <select id={`publication-nature-${index}`} className="file-publication__select"
                                value={row.notice.nature ?? ''} data-nature={row.notice.nature}
                                onChange={event => editNotice(row.key, { nature: event.target.value === 'new' || event.target.value === 'update' ? event.target.value : undefined })}>
                                <option value="">请选择新增或更新</option>
                                {Object.entries(FILE_PUBLICATION_NATURE).map(([key, option]) =>
                                  <option key={key} value={key} data-nature={key}>{option.label}</option>)}
                              </select>
                            </div>
                            <div className="file-publication__metadata-field">
                              <label htmlFor={`publication-file-name-${index}`}>文件名称 <span>（必填）</span></label>
                              <Input id={`publication-file-name-${index}`} value={row.title} maxLength={titleField?.maxLength ?? 180}
                                onChange={event => { if (titleField) editPublicationField(row.key, titleField.key, titleField.name, event.target.value); }} />
                            </div>
                            <div className="file-publication__metadata-field">
                              <label htmlFor={`publication-file-code-${index}`}>文件编号 <span>（发布时必填）</span></label>
                              <Input id={`publication-file-code-${index}`} value={row.code} maxLength={FILE_PUBLICATION_CODE_LIMIT}
                                placeholder={row.codeNeedsInput ? '未识别到文件编号，请填写' : undefined}
                                onChange={event => {
                                  if (codeFieldKey) editPublicationField(row.key, codeFieldKey, preview.fields.find(field => field.key === codeFieldKey)?.name ?? '文件编号', event.target.value);
                                  else editNotice(row.key, { code: event.target.value });
                                }} />
                            </div>
                            <div className="file-publication__metadata-field">
                              <label htmlFor={`publication-version-${index}`}>发布版本号 <span>（发布时必填）</span></label>
                              <Input id={`publication-version-${index}`} value={row.version} maxLength={FILE_PUBLICATION_VERSION_LIMIT}
                                placeholder="例如 V1.0 或 V2.1" onChange={event => editNotice(row.key, { version: event.target.value })} />
                            </div>
                          </div>
                          {extraFields.length > 0 && <>
                            <p className="file-publication__label file-publication__archive-label">台账资料 <span>选填，仅写入当前文件的多维表记录</span></p>
                            <div className="file-publication__metadata">
                              {extraFields.map(field => <RecordField key={field.key}
                                field={{ name: field.name, type: 1, ...field.manual }}
                                value={row.metadata[field.key]} maxLength={field.maxLength}
                                onChange={raw => editPublicationField(row.key, field.key, field.name, field.manual ? raw : raw ?? '')} />)}
                            </div>
                            {row.invalidLedgerFields.length > 0 && <p className="file-publication__state">
                              请检查填写格式 {row.invalidLedgerFields.map(field => field.name).join('、')}
                            </p>}
                          </>}
                          {row.oldEdits.length > 0 && <div className="file-publication__alert" role="status">
                            <p>这些已编辑的字段已从台账移除，可复制到当前字段。</p>
                            <ul>{row.oldEdits.map(([key, field]) => <li key={key}>{field.name} · {
                              Array.isArray(field.value) ? field.value.join('、') : typeof field.value === 'object'
                                ? field.value?.link || '空白' : String(field.value ?? '') || '空白'
                            }</li>)}</ul>
                          </div>}
                        </div>
                      ))}
                    </fieldset>
                  )}
                </div>
                <div className="file-publication__form-stack">
                  <fieldset disabled={locked}>
                    <legend className="file-publication__label">通知对象 <span>{hasRecipients ? `已选 ${recipientCount} 个` : '发布时必选'}</span></legend>
                    <RecipientPeoplePicker roster={roster} type={audience.type} detectedTypes={procedureTypes} selected={recipientPeople}
                      locked={locked} groups={otherRecipientIds.map(id => ({ id, name: groupName(id) }))}
                      onTypeChange={type => setAudience(current => ({ ...current, type }))} onChange={changeRecipientPerson} />
                    {(groupIds.length > 0 || legacyRecipientInputs.length > 0) && <div className="file-publication__recipient-chips" aria-label="原草稿通知对象">
                      {groupIds.map(id => <button type="button" key={id} aria-label={`移除${groupName(id)}`} onClick={() => {
                        setGroupIds(current => current.filter(value => value !== id));
                      }}>{groupName(id)}<X aria-hidden="true" /></button>)}
                      {legacyRecipientInputs.map(input => <button type="button" key={input} aria-label={`移除原有通知对象${input}`} onClick={() => {
                        setLegacyRecipientInputs(current => current.filter(value => value !== input));
                      }}>{input}<X aria-hidden="true" /></button>)}
                    </div>}
                    <div className="file-publication__recipient-input">
                      <label htmlFor="publication-recipients">手动填写群会话 ID</label>
                      <Textarea id="publication-recipients" rows={2} value={recipientText} autoComplete="off"
                        placeholder="oc_ 开头，每行一个"
                        aria-invalid={groupError} aria-describedby={recipientError ? 'publication-recipient-error' : undefined}
                        onChange={event => setRecipientText(event.target.value)} />
                      {recipientError && <p id="publication-recipient-error" className="file-publication__alert" role="alert">{recipientError}</p>}
                    </div>
                  </fieldset>
                  <details ref={noticePreview} className="file-publication__preview-disclosure">
                    <summary id="publication-preview-title">
                      <FileText aria-hidden="true" />通知卡片预览<ChevronDown aria-hidden="true" />
                    </summary>
                    {fileRows.length === 0 && <p className="file-publication__state">请选择要预览的文件。</p>}
                    {fileRows.length > 0 && <div className="file-publication__preview">
                      <h3><Megaphone aria-hidden="true" />文件发布通知</h3>
                      <ol className="file-publication__notice-entries" aria-label="通知内的文件">
                        {fileRows.map((row, index) => <li key={row.key}>
                          <dl>
                            <div><dt>{index + 1}. 发布文件性质</dt><dd data-nature={row.notice.nature}>{row.nature?.label || '—'}</dd></div>
                            <div><dt>文件名称</dt><dd>{row.title || '—'}</dd></div>
                            <div><dt>文件编号</dt><dd>{row.code || '—'}</dd></div>
                            <div><dt>更新的版本号</dt><dd>{row.version || '—'}</dd></div>
                          </dl>
                        </li>)}
                      </ol>
                      <dl><div><dt>通知对象</dt><dd>{hasRecipients ? `${recipientCount} 个，名单见「预览发送对象」` : '待选择'}</dd></div></dl>
                      <div className="file-publication__notice-actions">
                        <Button type="button" variant="outline" size="sm" disabled>查看并下载文件</Button>
                        {archiveUrl
                          ? <Button asChild variant="outline" size="sm">
                            <a href={archiveUrl} target="_blank" rel="noreferrer">存档多维链接</a>
                          </Button>
                          : <span>存档多维链接待解析</span>}
                      </div>
                    </div>}
                  </details>
                </div>
              </div>

              {preview && !parsing && !sourceUnavailable && (
                <fieldset disabled={locked}>
                  <legend className="sr-only">台账写入预览</legend>
                  <dl className="file-publication__write-target">
                    <div>
                      <dt>附件写入字段</dt>
                      <dd>{preview.attachmentField
                        ? <><strong>{preview.attachmentField.name}</strong><span>{files.length ? `本次 ${files.length} 个文件各写入一条记录` : '选择文件后可查看附件清单'}</span></>
                        : '当前服务未返回，无法预览附件列名称'}</dd>
                    </div>
                    {preview.attachmentField && !preview.codeFieldKey && fileRows.length > 0 && (
                      <div><dt>文件编号</dt><dd>此台账无编号列，编号将显示在发布历史和通知里。</dd></div>
                    )}
                    {preview.batchField && <div><dt>批次标识字段</dt><dd><strong>{preview.batchField.name}</strong><span>提交时自动填入</span></dd></div>}
                  </dl>
                  {missingFileDefaults && !submitUncertain
                    ? <p className="file-publication__state" role="status">请重新解析链接，核对每个文件的发布信息。</p>
                    : missingTitle && <p className="file-publication__state" role="status">请填齐每个文件的名称后提交。</p>}
                </fieldset>
              )}

              {!schemaStale && formError && <p className="file-publication__alert" role="alert">{formError}</p>}
              {draftIssue && !formError && <p className="file-publication__alert" role="alert">{draftIssue}</p>}
              {feedback && <p className="file-publication__success" role="status">{feedback}</p>}
              {submitUncertain && <div className="file-publication__state">
                <p role="status">{original.isFetching ? '正在核对原批次…' : original.isError
                  ? publicationError(original.error, '未能核对原批次，请重试。')
                  : original.data ? '服务器已受理原批次。' : '暂未查到原批次。重试时仍会使用同一个申请标识。'}</p>
                <Button type="button" variant="outline" size="sm" disabled={submitting || draftResetting || original.isFetching}
                  onClick={() => original.data ? void acceptRecovered(pendingRequestId!, pendingMode) : void original.refetch()}>核对原批次</Button>
              </div>}
              {canArchive && !submitUncertain && <p className="file-publication__state">
                直接存入台账仅保存文件和资料。
              </p>}
              <div className="file-publication__footer">
                 <span>
                   <ShieldCheck aria-hidden="true" />{!archiveUrl ? '请先解析存档多维链接'
                     : invalidLedgerInfo ? '请检查台账资料的填写格式'
                       : missingTitle || missingNotice ? '请填齐每个文件的性质、名称、编号和发布版本号'
                       : audienceLoading ? '需先读取在职人员，才能按文件类型预选' : !hasRecipients ? '请选择通知人员或群后发布'
                       : '先发送发布通知，存档完成后再向发布人发送回执'}
                 </span>
                <div>
                  <Button type="button" variant="outline" disabled={locked} onClick={() => { void clearDraft(); setFeedback(''); }}>重置</Button>
                  {(!submitUncertain || pendingMode === 'release') &&
                    <Button type="submit" disabled={submitDisabled || !!recipientError ||
                      ((!hasRecipients || audienceLoading || missingNotice || !archiveUrl) && !submitUncertain)}>
                      {sendingMode === 'release' ? <Loader2 className="animate-spin" aria-hidden="true" /> : <Send aria-hidden="true" />}
                      {sendingMode === 'release' ? '提交中' : submitUncertain ? '重试提交原批次' : '发布'}
                    </Button>}
                  {((canArchive && !submitUncertain) || (submitUncertain && pendingMode === 'archive')) &&
                    <Button type="button" variant="outline" disabled={submitDisabled || !canArchive} onClick={() => void submit('archive')}>
                      {sendingMode === 'archive' ? <Loader2 className="animate-spin" aria-hidden="true" /> : <Table2 aria-hidden="true" />}
                      {sendingMode === 'archive' ? '存入中' : submitUncertain ? '重试存入原批次' : '直接存入台账'}
                    </Button>}
                </div>
              </div>
            </form>
          )}
        </section>}

        {canReadPublication && <section className="file-publication__panel" aria-labelledby="publication-history-title">
          <div className="file-publication__history-heading">
            <h2 id="publication-history-title" className="file-publication__heading"><History aria-hidden="true" />发布历史记录</h2>
            <div className="file-publication__history-filters">
              <div className="file-publication__search">
                <Search aria-hidden="true" />
                <Input type="search" aria-label="搜索发布记录" placeholder="名称、文件编号或批次 ID" value={search} maxLength={120}
                  onChange={event => { setSearch(event.target.value); setHistoryPage(1); }} />
              </div>
              <select className="file-publication__select" aria-label="按发布状态筛选" value={statusFilter}
                onChange={event => { setStatusFilter(event.target.value); setHistoryPage(1); }}>
                <option value="">全部状态</option>
                {Object.entries(STATUS).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
              </select>
              <div className="file-publication__history-dates">
                <label>从 <Input type="date" aria-label="提交开始日期" value={dates.from} max={dates.to || undefined}
                  onChange={event => { setDates({ ...dates, from: event.target.value }); setHistoryPage(1); }} /></label>
                <label>至 <Input type="date" aria-label="提交结束日期" value={dates.to} min={dates.from || undefined}
                  onChange={event => { setDates({ ...dates, to: event.target.value }); setHistoryPage(1); }} /></label>
              </div>
            </div>
          </div>
          {rangeInvalid && <p role="alert" className="file-publication__alert">提交结束日期应当晚于或等于开始日期。</p>}
          {historyLoading && <p role="status" className="file-publication__state">正在读取发布记录…</p>}
          {historyAuthorized && !rangeInvalid && !searchPending && history.isError && <p role="alert" className="file-publication__state">
            {publicationError(history.error, '发布记录读取失败。')}
            <Button type="button" variant="link" onClick={() => void history.refetch()}>重新加载</Button>
          </p>}
          {historyAuthorized && !rangeInvalid && !historyLoading && history.isSuccess && !visible.length && (
            <div className="file-publication__empty">
              {hasHistoryFilters ? '未找到匹配的发布记录' : '暂无发布记录'}
              {hasHistoryFilters && <Button variant="link" type="button" onClick={() => {
                setSearch(''); setSearchQuery(''); setStatusFilter(''); setDates({ from: '', to: '' }); setHistoryPage(1);
              }}>清除筛选</Button>}
            </div>
          )}
          {!!visible.length && (
            <div>
              <table className="file-publication__table">
                <thead><tr>{['资料名称', '文件编号', '通知对象', '发布人', '提交时间', '状态', '操作']
                  .map(label => <th key={label} scope="col">{label}</th>)}</tr></thead>
                <tbody>
                  {visible.map((batch, index) => {
                    const canReview = batch.canReview && batch.status === 'pending';
                    const archived = batch.status === 'archived';
                    const canDownload = batch.canDownload && (archived || batch.status === 'publishing' || batch.status === 'published');
                    const deliveryNeedsCheck = batch.status === 'published' && !!batch.error;
                    return (
                    <tr key={batch.documentId ?? batch.id}
                      id={visible[index - 1]?.id !== batch.id ? `file-publication-${batch.id}` : undefined}
                      data-focused={batch.id === focusBatchId}>
                      <td data-label="资料名称">
                        <strong>{batch.title || '未命名批次'}</strong>
                        <small>{batch.mode === 'manual' && '手动发布 · '}{batch.files.length} 个文件{batch.files[0] && ` · ${batch.files[0].name}`}{batch.files.length > 1 && ' 等'}</small>
                      </td>
                      <td data-label="文件编号">{batch.code || '—'}</td>
                      <td data-label="通知对象"><div className="file-publication__group-tags">
                        {batch.groups.length ? batch.groups.slice(0, 3).map(group => <span key={group.id}>{group.name || group.id}</span>) : '—'}
                        {batch.groups.length > 3 && <small>共 {batch.groups.length} 个</small>}
                      </div></td>
                      <td data-label="发布人">{batch.publisher || '—'}</td>
                      <td data-label="提交时间">{formatDate(batch.submittedAt)}</td>
                      <td data-label="状态">
                        <span className="file-publication__status" data-state={deliveryNeedsCheck ? 'delivery-check' : batch.status}>
                          {archived || (batch.status === 'published' && !deliveryNeedsCheck) ? <CheckCircle2 aria-hidden="true" /> : <Clock3 aria-hidden="true" />}
                          {batchStatusLabel(batch)}
                        </span>
                        {(batch.error || batch.reason) && <small className="file-publication__issue">{batch.error || batch.reason}</small>}
                      </td>
                      <td data-label="操作">
                        <div className="file-publication__row-actions">
                          {canReview &&
                            <Button type="button" variant="outline" size="sm" onClick={() => setDetail({ batch, mode: 'review' })}>审核</Button>}
                          {canDownload &&
                            <Button type="button" variant="outline" size="sm" onClick={() => setDetail({ batch, mode: 'download' })}>
                              <Download aria-hidden="true" />下载
                            </Button>}
                          {!canReview && (!canDownload || archived || batch.groups.length > 0) &&
                            <Button type="button" variant="ghost" size="sm" onClick={() => setDetail({ batch, mode: 'details' })}>查看详情</Button>}
                          {batch.canDelete &&
                            <Button type="button" variant="ghost" size="sm" className="text-destructive"
                              disabled={deleteEntry.isPending} onClick={() => { deleteEntry.reset(); setDeleteTarget(batch); }}>
                              <Trash2 aria-hidden="true" />删除
                            </Button>}
                        </div>
                      </td>
                    </tr>
                    );
                  })}
                </tbody>
              </table>
              <nav className="file-publication__pagination" aria-label="发布历史分页">
                <span>{pages > 1 ? `第 ${page} / ${pages} 页 · ` : ''}共 {total} 条</span>
                {pages > 1 && <>
                  <Button type="button" variant="outline" size="sm" disabled={page <= 1} onClick={() => setHistoryPage(page - 1)}>上一页</Button>
                  <Button type="button" variant="outline" size="sm" disabled={page >= pages} onClick={() => setHistoryPage(page + 1)}>下一页</Button>
                </>}
              </nav>
            </div>
          )}
        </section>}
      </div>
      {historyAuthorized && deleteTarget && (
        <Dialog open onOpenChange={open => { if (!open && !deleteEntry.isPending) setDeleteTarget(null); }}>
          <DialogContent>
            <DialogHeader>
              <DialogTitle>删除发布记录</DialogTitle>
              <DialogDescription>
                确认删除「{deleteTarget.title || '未命名批次'}」？飞书多维表中的对应存档也会删除。
              </DialogDescription>
            </DialogHeader>
            {deleteEntry.isError && <p role="alert" className="text-destructive">
              {publicationError(deleteEntry.error, '删除结果待核对，请重试。')}
            </p>}
            <DialogFooter>
              <Button type="button" variant="outline" disabled={deleteEntry.isPending}
                onClick={() => setDeleteTarget(null)}>取消</Button>
              <Button type="button" variant="destructive" disabled={deleteEntry.isPending}
                onClick={() => deleteEntry.mutate(deleteTarget)}>
                {deleteEntry.isPending ? '正在删除…' : '确认删除'}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      )}
      {historyAuthorized && detail && (
        <BatchDialog key={`${detail.batch.id}:${detail.mode}`} initialBatch={detail.batch} mode={detail.mode} scope={scope}
          close={() => setDetail(null)} reload={reviewed => {
            if (reviewed) historyWriteAt.current = Date.now();
            if (reviewed && !statusFilter) {
              queryClient.setQueryData<PublicationHistoryPage>([...historyKey, historyParams],
                current => projectReview(current, reviewed));
            }
            return queryClient.invalidateQueries({ queryKey: historyKey });
          }} />
      )}
      </TabsContent>}
      {canPublishManually && <TabsContent value="manual" forceMount className="file-publication__tab-content">
        <ManualPublication enabled={visibleTab === 'manual'} scope={scope} sources={sources} favoriteUrls={favoriteUrls}
          groups={groups} onSubmitted={() => void queryClient.invalidateQueries({ queryKey: historyKey })} />
      </TabsContent>}
      {canManageRecords && <TabsContent value="records" forceMount className="file-publication__tab-content">
        <RecordManager defaultLink={!preview || recordSources.some(source => source.url === preview.sourceUrl) ? link : ''}
          sources={recordSources} />
      </TabsContent>}
      </Tabs>
    </main>
  );
}

function BatchDialog({ initialBatch, mode, scope, close, reload }: {
  initialBatch: PublicationBatch;
  mode: BatchMode;
  scope: string;
  close: () => void;
  reload: (reviewed?: PublicationBatch) => Promise<void>;
}) {
  const detail = useQuery({
    queryKey: ['file-publication', 'batch-detail', scope, initialBatch.id],
    queryFn: ({ signal }) => loadPublicationBatch(initialBatch.id, signal),
    placeholderData: initialBatch,
    retry: false,
    refetchOnMount: 'always',
    refetchInterval: query => batchIsActive(query.state.data) ? 4_000 : false,
  });
  const batch = detail.data ?? initialBatch;
  const confirmedDetail = detail.isSuccess && detail.isFetchedAfterMount && !detail.isPlaceholderData;
  const [downloadId, setDownloadId] = useState<string | null>(null);
  const [decisionPending, setDecisionPending] = useState(false);
  const [retryRecipientId, setRetryRecipientId] = useState<string | null>(null);
  const [deliveryFeedback, setDeliveryFeedback] = useState('');
  const [rejecting, setRejecting] = useState(false);
  const [reason, setReason] = useState('');
  const [error, setError] = useState('');
  const inFlight = useRef(false);
  const retryIds = useRef(new Map<string, string>());
  const downloadRequest = useRef<AbortController>(null);
  const canReview = confirmedDetail && mode === 'review' && batch.canReview && batch.status === 'pending';
  const canDownloadFiles = confirmedDetail && batch.canDownload && (
    mode !== 'details' || batch.status === 'published' || batch.status === 'publishing' || batch.status === 'archived'
  );
  const deliveriesById = new Map(batch.deliveries?.map(delivery => [delivery.recipientId, delivery]));

  useEffect(() => () => downloadRequest.current?.abort(), []);

  function retryStorageKey(recipientId: string) {
    return `file-publication:delivery-retry:${JSON.stringify([scope, batch.id, recipientId])}`;
  }

  function originalRetryId(recipientId: string) {
    const current = retryIds.current.get(recipientId);
    if (current) return current;
    try {
      const stored = window.sessionStorage.getItem(retryStorageKey(recipientId));
      return stored && PUBLICATION_UUID.test(stored) ? stored : undefined;
    } catch {
      return undefined;
    }
  }

  function rememberRetryId(recipientId: string, requestId?: string) {
    if (requestId) retryIds.current.set(recipientId, requestId);
    else retryIds.current.delete(recipientId);
    try {
      const key = retryStorageKey(recipientId);
      if (requestId) window.sessionStorage.setItem(key, requestId);
      else window.sessionStorage.removeItem(key);
    } catch {
      // Retain the request ID in this dialog if storage is unavailable.
    }
  }

  async function download(file: PublicationFile) {
    if (downloadRequest.current) return;
    const request = new AbortController();
    downloadRequest.current = request;
    setDownloadId(file.id);
    setError('');
    try {
      await downloadPublicationFile(batch.id, file, request.signal);
    } catch (requestError) {
      if (!request.signal.aborted) setError(publicationError(requestError, '文件下载失败，请稍后重试。'));
    } finally {
      downloadRequest.current = null;
      if (!request.signal.aborted) setDownloadId(null);
    }
  }

  async function review(decision: 'approve' | 'reject') {
    if (!canReview || inFlight.current || (decision === 'reject' && !reason.trim())) return;
    inFlight.current = true;
    setDecisionPending(true);
    setError('');
    try {
      const reviewed = await reviewPublication(batch.id, decision, decision === 'reject' ? reason.trim() : undefined);
      if (reviewed?.id !== batch.id || !Array.isArray(reviewed.files) || !Array.isArray(reviewed.groups) ||
          !(decision === 'reject' ? reviewed.status === 'rejected' : ['published', 'publishing'].includes(reviewed.status))) {
        throw new Error('审核结果待核对，请刷新记录。');
      }
      void reload(reviewed);
      close();
    } catch (requestError) {
      setError(publicationError(requestError, '审核结果暂未确认，请刷新记录后重试。'));
      void Promise.all([detail.refetch(), reload()]);
    } finally {
      inFlight.current = false;
      setDecisionPending(false);
    }
  }

  async function retryDelivery(delivery: PublicationDelivery) {
    if (!confirmedDetail || detail.isFetching || inFlight.current || delivery.status !== 'failed' || !delivery.canRetry) return;
    const { recipientId } = delivery;
    const requestId = originalRetryId(recipientId) ?? createPublicationRequestId();
    rememberRetryId(recipientId, requestId);
    inFlight.current = true;
    setRetryRecipientId(recipientId);
    setError('');
    setDeliveryFeedback('');
    try {
      await retryPublicationDeliveries(batch.id, [recipientId], requestId);
      rememberRetryId(recipientId);
      setDeliveryFeedback('补发已受理，正在核对投递状态。');
    } catch (requestError) {
      const message = publicationResultUncertain(requestError)
        ? '补发受理结果待核对。'
        : publicationError(requestError, '暂时无法核对补发结果。');
      setError(`${message} 可刷新投递状态。再次重试将沿用原补发请求。`);
    } finally {
      try {
        await Promise.all([detail.refetch(), reload()]);
      } finally {
        inFlight.current = false;
        setRetryRecipientId(null);
      }
    }
  }

  return (
    <Dialog open onOpenChange={open => { if (!open && !decisionPending && !retryRecipientId) close(); }}>
      <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{mode === 'review' ? '审核发布批次' : mode === 'download' ? '下载批次文件' : '发布批次详情'}</DialogTitle>
          <DialogDescription>{batch.title || '未命名批次'}{batch.code ? ` · ${batch.code}` : ''}</DialogDescription>
        </DialogHeader>
        <dl className="file-publication__batch-info">
          <div><dt>状态</dt><dd>{batchStatusLabel(batch)}</dd></div>
          <div><dt>批次 ID</dt><dd>{batch.id}</dd></div>
          {batch.notice && <>
            <div><dt>发布文件性质</dt><dd data-nature={batch.notice.nature}>{FILE_PUBLICATION_NATURE[batch.notice.nature].label}</dd></div>
            <div><dt>更新的版本号</dt><dd>{batch.notice.version || '—'}</dd></div>
          </>}
          {batch.receiptStatus && <div><dt>发布人回执</dt><dd>{{
            pending: '待发送', sent: '已发送', uncertain: '发送结果待核对', unavailable: batch.receiptMessage || '飞书未送达，可在此查看存档结果',
          }[batch.receiptStatus]}</dd></div>}
          {batch.supervisorRegistrationStatus && <div><dt>主管多维登记</dt>
            <dd>{SUPERVISOR_REGISTRATION_LABEL[batch.supervisorRegistrationStatus]}</dd></div>}
          {batch.mode === 'manual' ? <div><dt>发布方式</dt><dd>手动发布</dd></div> :
            batch.status === 'archived' ? <div><dt>保存方式</dt><dd>仅保存到多维表</dd></div> :
            !batch.groups.length && <div><dt>通知对象</dt><dd>未选择</dd></div>}
          {batch.manualMessage && <div><dt>通知说明</dt><dd className="whitespace-pre-wrap">{batch.manualMessage}</dd></div>}
        </dl>
        {batch.documents && <ol className="file-publication__notice-entries" aria-label="批次文件和存档进度">
          {batch.documents.map((document, index) => (
            <li key={document.fileId}>
              <dl className="file-publication__batch-info">
                <div><dt>{index + 1}. 文件名称</dt><dd>{document.title}</dd></div>
                <div><dt>文件编号</dt><dd>{document.code || '—'}</dd></div>
                <div><dt>发布性质</dt><dd data-nature={document.notice?.nature}>{document.notice ? FILE_PUBLICATION_NATURE[document.notice.nature].label : '—'}</dd></div>
                <div><dt>发布版本号</dt><dd>{document.notice?.version || '—'}</dd></div>
                <div><dt>多维表存档</dt><dd>{document.archiveUrl
                  ? <a href={document.archiveUrl} target="_blank" rel="noreferrer">查看台账附件</a>
                  : document.archived ? '已存档' : '待存档'}</dd></div>
              </dl>
            </li>
          ))}
        </ol>}
        {(batch.error || batch.reason) && <p className="file-publication__alert">{batch.error || batch.reason}</p>}
        {(batch.groups.length > 0 || detail.isError || !confirmedDetail) && (
          <section className="file-publication__delivery-panel" aria-labelledby="publication-delivery-title">
            <div className="file-publication__delivery-header">
              <h3 id="publication-delivery-title">通知投递状态</h3>
              <Button type="button" variant="outline" size="sm" disabled={detail.isFetching || !!retryRecipientId}
                onClick={() => void detail.refetch()}>刷新状态</Button>
            </div>
            {detail.isError && <p role="alert" className="file-publication__alert">{publicationError(detail.error, '暂时无法核对批次，请刷新。')}</p>}
            {!detail.isError && !confirmedDetail && <p role="status">正在读取投递状态…</p>}
            {batch.groups.length > 0 && (
              <ul className="file-publication__delivery-list">
                {batch.groups.map(group => {
                  const delivery = deliveriesById.get(group.id);
                  const retryAllowed = confirmedDetail && delivery?.status === 'failed' && delivery.canRetry;
                  return (
                    <li key={group.id}>
                      <div>
                        <strong>{group.kind === 'person' || group.id.startsWith('ou_') ? '人员' : '群组'} · {recipientLabel(group)}</strong>
                        {delivery?.message && <small>{delivery.message}</small>}
                      </div>
                      <span className="file-publication__delivery-state" data-state={delivery?.status || 'uncertain'}>
                        {delivery ? DELIVERY_STATUS[delivery.status] : '待核对'}
                      </span>
                      {retryAllowed && <Button type="button" variant="outline" size="sm" disabled={!!retryRecipientId || detail.isFetching}
                        aria-label={`补发给 ${group.name}`}
                        onClick={() => void retryDelivery(delivery)}>
                        {retryRecipientId === group.id ? '补发中' : originalRetryId(group.id) ? '重试原补发' : '补发'}
                      </Button>}
                    </li>
                  );
                })}
              </ul>
            )}
            {deliveryFeedback && <p className="file-publication__success" role="status">{deliveryFeedback}</p>}
          </section>
        )}
        <ul className="file-publication__files file-publication__dialog-files" aria-label="批次文件">
          {batch.files.map(file => (
            <li key={file.id}>
              <FileText aria-hidden="true" /><span>{file.name}</span><small>{formatSize(file.size)}</small>
              {canDownloadFiles && (
                <Button type="button" variant="outline" size="sm" disabled={!!downloadId} onClick={() => void download(file)}>
                  {downloadId === file.id ? <Loader2 className="animate-spin" aria-hidden="true" /> : <Download aria-hidden="true" />}
                  下载<span className="sr-only">{file.name}</span>
                </Button>
              )}
            </li>
          ))}
        </ul>
        {error && <p className="file-publication__alert" role="alert">{error}</p>}
        {canReview && (
          <div className="space-y-3">
            {rejecting && (
              <div className="space-y-2">
                <label className="text-sm font-medium" htmlFor="publication-reject-reason">驳回原因</label>
                <Textarea id="publication-reject-reason" value={reason} maxLength={500}
                  disabled={decisionPending} onChange={event => setReason(event.target.value)} />
              </div>
            )}
            <div className="flex flex-wrap justify-end gap-2">
              {rejecting ? (
                <>
                  <Button type="button" variant="outline" disabled={decisionPending} onClick={() => setRejecting(false)}>返回</Button>
                  <Button type="button" variant="destructive" disabled={decisionPending || !reason.trim()} onClick={() => void review('reject')}>确认驳回</Button>
                </>
              ) : (
                <>
                  <Button type="button" variant="outline" disabled={decisionPending} onClick={() => setRejecting(true)}>驳回</Button>
                  <Button type="button" disabled={decisionPending} onClick={() => void review('approve')}>
                    {decisionPending && <Loader2 className="animate-spin" aria-hidden="true" />}
                    通过审核
                  </Button>
                </>
              )}
            </div>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
