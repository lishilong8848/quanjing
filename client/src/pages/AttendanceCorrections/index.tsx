import { confirmationDelay } from '../../api/confirmation-delay';
import { useCallback, useEffect, useRef, useState } from 'react';
import { ArrowLeft, CalendarClock, Loader2, RefreshCw } from 'lucide-react';
import { Link, useSearchParams } from 'react-router-dom';

import { useAccess } from '@/access/AccessProvider';
import { canAccessPage, canAccessSessionPage, hasSignedInSelfServiceIdentity } from '@/access/access-policy';
import {
  type CorrectionApproverChoices,
  type CorrectionRecord,
  type NativeCorrectionSyncStatus,
  correctionError,
  correctionHttpStatus,
  getAttendanceCorrection,
  listAttendanceCorrections,
  requestNativeCorrectionSync,
} from '@/api/attendance-corrections';
import { Button } from '@/components/ui/button';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { ATTENDANCE_CORRECTION_PATH } from '@/navigation/attendance-correction-route';
import { CorrectionForm } from './CorrectionForm';
import { CorrectionRecordCard } from './CorrectionRecordCard';
import { correctionReviewRecords, formatCorrectionTime, isCorrectionProcessing } from './presentation';

const OWN_SECTION = 'my-corrections';
const REVIEW_SECTION = 'corrections-to-review';
const APPLY_TAB = 'apply';

function showSection(id: string) {
  const heading = document.getElementById(id);
  heading?.focus({ preventScroll: true });
  heading?.scrollIntoView({ block: 'start' });
}

function changedAccess(error: unknown) {
  return [401, 403, 404].includes(correctionHttpStatus(error) ?? 0);
}

type CorrectionSettings = NativeCorrectionSyncStatus & {
  enabled: boolean;
  recentPunches?: number[];
  evidenceRequired: boolean;
  approverChoices?: CorrectionApproverChoices | null;
};

function CorrectionList({
  records, selectedId, onSaved, section, recentPunches,
}: {
  records: CorrectionRecord[];
  recentPunches?: number[];
  selectedId?: string;
  onSaved: (record: CorrectionRecord) => void;
  section?: typeof OWN_SECTION | typeof REVIEW_SECTION;
}) {
  if (selectedId) {
    return records[0]
      ? <CorrectionRecordCard key={records[0].id} record={records[0]} onSaved={onSaved} />
      : <p className="text-sm text-slate-600">未找到该申请，或当前账号无权查看。</p>;
  }

  // Records the current account may act on stay visible even when they are also its own
  // applications (the server decides canApprove/canCancel), so neither group hides them.
  const own = records.filter((record) => record.isMine);
  const review = correctionReviewRecords(records);
  const groups = [
    { id: OWN_SECTION, label: '我的申请', records: own, empty: '暂无补卡申请。' },
    ...(review.length ? [{ id: REVIEW_SECTION, label: '审批记录', records: review, empty: '' }] : []),
  ];

  return (
    <div className={section ? undefined : 'space-y-5'}>
      {groups.filter((group) => !section || group.id === section).map((group) => (
        <section key={group.id} aria-labelledby={group.id} className="min-w-0 rounded-xl border border-slate-200 bg-white shadow-sm">
          <h2 id={group.id} tabIndex={-1} className={section ? 'sr-only' : 'scroll-mt-3 border-b border-slate-100 px-4 py-3 text-base font-semibold text-slate-900 sm:px-5'}>
            {group.label}
          </h2>
          <div className={section ? 'space-y-2 p-3' : 'space-y-3 p-4 sm:p-5'}>
            {group.id === OWN_SECTION && !!recentPunches?.length && (
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-lg bg-blue-50 px-3 py-2 text-xs text-slate-700">
                <span className="whitespace-nowrap font-medium text-blue-800">最近打卡（北京时间）</span>
                {recentPunches.map(at => {
                  const iso = new Date(at).toISOString();
                  return <time key={at} dateTime={iso} className="whitespace-nowrap tabular-nums">{formatCorrectionTime(iso).slice(5)}</time>;
                })}
              </div>
            )}
            {group.records.length > 0
              ? group.records.map((record) => <CorrectionRecordCard key={record.id} record={record} onSaved={onSaved} />)
              : <p className="text-sm text-slate-600">{group.empty}</p>}
          </div>
        </section>
      ))}
    </div>
  );
}

function CorrectionWorkspace({ selectedId, invalidLink, embedded = false }: { selectedId?: string; invalidLink: boolean; embedded?: boolean }) {
  const { role, pagePaths, impersonation } = useAccess();
  const showOwnPunches = !selectedId && !impersonation;
  const showBackToAttendance = canAccessPage(role, '/monthly-schedule', pagePaths);
  const [records, setRecords] = useState<CorrectionRecord[]>([]);
  const [settings, setSettings] = useState<CorrectionSettings>();
  const [fetching, setFetching] = useState(!invalidLink);
  const [error, setError] = useState('');
  const [pollWarning, setPollWarning] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [syncingNative, setSyncingNative] = useState(false);
  const [nativeFeedback, setNativeFeedback] = useState<{ text: string; error?: boolean }>();
  const [now, setNow] = useState(Date.now);
  const [dialogTab, setDialogTab] = useState(APPLY_TAB);
  const ownTab = useRef<HTMLButtonElement>(null);
  const nativeSyncRequest = useRef<AbortController | null>(null);
  const nativeCooldownUntil = useRef(0);
  const activity = useRef(0);
  const operations = useRef(new Map<string, number>());
  const lastListRead = useRef(0);
  const listReading = useRef(false);

  const nextSyncAt = Date.parse(settings?.nativeNextManualAt || '');
  const coolingDown = nextSyncAt > now;
  const canSyncNative = !selectedId && settings?.enabled && settings.nativeSyncAvailable === true;

  useEffect(() => () => nativeSyncRequest.current?.abort(), []);
  useEffect(() => {
    if (!canSyncNative || !coolingDown) return;
    // Update the button locally when the shared server cooldown expires. This is not a sync or a network request.
    const timer = window.setTimeout(() => setNow(Date.now()), Math.min(2_147_000_000, Math.max(1, nextSyncAt - Date.now() + 10)));
    return () => window.clearTimeout(timer);
  }, [canSyncNative, coolingDown, nextSyncAt, now]);

  const acceptRecord = useCallback((record: CorrectionRecord) => {
    if (selectedId && record.id !== selectedId) return;
    operations.current.set(record.id, ++activity.current);
    setRecords((current) => {
      const previous = current.find((item) => item.id === record.id);
      if (!previous) return [record, ...current];
      if (previous.revision > record.revision) return current;
      return current.map((item) => item.id === record.id ? record : item);
    });
  }, [selectedId]);

  useEffect(() => {
    if (invalidLink) return;
    const controller = new AbortController();
    const startedAt = activity.current;
    listReading.current = true;
    lastListRead.current = Date.now();
    void listAttendanceCorrections(selectedId, controller.signal).then(
      (result) => {
        if (controller.signal.aborted) return;
        setError('');
        nativeCooldownUntil.current = Date.parse(result.nativeNextManualAt || '') || 0;
        setSettings({
          enabled: result.enabled,
          recentPunches: showOwnPunches ? result.recentPunches : undefined,
          evidenceRequired: Boolean(result.evidenceRequired),
          approverChoices: result.approverChoices ?? undefined,
          nativeSyncAvailable: result.nativeSyncAvailable,
          nativeLastAttemptAt: result.nativeLastAttemptAt,
          nativeNextManualAt: result.nativeNextManualAt,
        });
        setNow(Date.now());
        setRecords((current) => {
          if (!result.enabled) return [];
          const byId = new Map(current.map((record) => [record.id, record]));
          const next = (result.records ?? []).filter((item) => !selectedId || item.id === selectedId)
            .map((record) => {
              const previous = byId.get(record.id);
              byId.delete(record.id);
              return previous && previous.revision > record.revision ? previous : record;
            });
          const acceptedSinceRead = [...byId.values()].filter((record) => (operations.current.get(record.id) ?? 0) > startedAt);
          return [...acceptedSinceRead, ...next];
        });
      },
      (cause: unknown) => {
        if (controller.signal.aborted) return;
        if (changedAccess(cause)) {
          setRecords([]);
          setSettings(undefined);
        }
        setError(correctionError(cause, selectedId ? '无法读取这笔补卡申请。' : '补卡记录读取失败。'));
      },
    ).finally(() => {
      if (!controller.signal.aborted) {
        listReading.current = false;
        setFetching(false);
      }
    });
    return () => controller.abort();
  }, [selectedId, invalidLink, attempt, showOwnPunches]);

  // An approval can arrive from DingTalk or Feishu. Poll only the local ledger.
  const hasPending = records.some(record => record.status === 'pending');
  useEffect(() => {
    if (invalidLink || fetching || !settings?.enabled) return;
    const refreshLedger = () => {
      if (document.visibilityState !== 'visible' || listReading.current || nativeSyncRequest.current || Date.now() - lastListRead.current < 1_000) return;
      lastListRead.current = Date.now();
      setAttempt(n => n + 1);
    };
    document.addEventListener('visibilitychange', refreshLedger);
    window.addEventListener('focus', refreshLedger);
    const interval = window.setInterval(refreshLedger, hasPending ? 5_000 : 45_000);
    return () => {
      document.removeEventListener('visibilitychange', refreshLedger);
      window.removeEventListener('focus', refreshLedger);
      window.clearInterval(interval);
    };
  }, [invalidLink, fetching, settings?.enabled, hasPending]);

  // Short interval status checks only read the in-flight records.
  const transientKey = JSON.stringify(records.filter((record) => isCorrectionProcessing(record.status)).map((record) => record.id).sort());
  // Approvals are driven by the server's canApprove flag only, including one's own records.
  const pendingApprovals = records.filter((record) => record.canApprove).length;
  const showReview = correctionReviewRecords(records).length > 0;
  const visibleTab = dialogTab === REVIEW_SECTION && !showReview ? OWN_SECTION : dialogTab;
  useEffect(() => {
    const ids = JSON.parse(transientKey) as string[];
    if (!ids.length || fetching) return;
    const controller = new AbortController();
    let timer: number;
    let checks = 0;

    async function readStatuses() {
      if (document.visibilityState !== 'visible') {
        timer = window.setTimeout(() => void readStatuses(), 2_500);
        return;
      }
      const current = await Promise.allSettled(ids.map((id) => getAttendanceCorrection(id, controller.signal)));
      if (controller.signal.aborted) return;
      for (let index = 0; index < current.length; index++) {
        const result = current[index];
        if (result.status === 'fulfilled' && result.value.id === ids[index]) {
          acceptRecord(result.value);
        } else if (result.status === 'rejected' && changedAccess(result.reason)) {
          setRecords((items) => items.filter((item) => item.id !== ids[index]));
        }
      }
      if (++checks >= 12) setPollWarning(true);
      else {
        // This GET checks the local correction ledger only. Keep the same
        // twelve attempts and overall window, and do not speed up failed reads.
        const wait = current.some(result => result.status === 'rejected')
          ? (checks < 3 ? 2500 : 7500)
          : confirmationDelay(checks, 2500, 12, 1500) + (checks < 3 ? 0 : 5000);
        timer = window.setTimeout(() => void readStatuses(), wait);
      }
    }

    timer = window.setTimeout(() => void readStatuses(), confirmationDelay(0, 2500, 12, 1500));
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [acceptRecord, fetching, transientKey]);

  function refresh() {
    if (fetching || nativeSyncRequest.current) return;
    setError('');
    setNativeFeedback(undefined);
    setFetching(true);
    setPollWarning(false);
    setAttempt((value) => value + 1);
  }

  async function syncNative() {
    if (!canSyncNative || fetching || nativeCooldownUntil.current > Date.now() || nativeSyncRequest.current) return;
    const controller = new AbortController();
    nativeSyncRequest.current = controller;
    setSyncingNative(true);
    setNativeFeedback(undefined);
    try {
      const result = await requestNativeCorrectionSync(controller.signal);
      if (controller.signal.aborted) return;
      nativeCooldownUntil.current = Date.parse(result.nativeNextManualAt || '') || 0;
      setNow(Date.now());
      setSettings((previous) => previous && ({
        ...previous,
        nativeSyncAvailable: result.nativeSyncAvailable ?? previous.nativeSyncAvailable,
        nativeLastAttemptAt: result.nativeLastAttemptAt ?? previous.nativeLastAttemptAt,
        nativeNextManualAt: result.nativeNextManualAt ?? previous.nativeNextManualAt,
      }));
      setNativeFeedback({ text: result.queued
        ? '同步已排队，稍后点「刷新列表」查看。'
        : '近期已尝试同步，本次未重复排队。' });
    } catch (cause) {
      if (controller.signal.aborted) return;
      if (changedAccess(cause)) setSettings((previous) => previous && ({ ...previous, nativeSyncAvailable: false }));
      setNativeFeedback({ text: correctionError(cause, '暂未确认同步是否排队，稍后可点「刷新列表」查看。'), error: true });
    } finally {
      nativeSyncRequest.current = null;
      if (!controller.signal.aborted) setSyncingNative(false);
    }
  }

  const refreshButton = !invalidLink && (
    <Button type="button" variant="outline" size="sm" disabled={fetching || syncingNative} onClick={refresh}
      aria-label={selectedId ? '刷新状态' : '刷新列表'} title={selectedId ? '刷新状态' : '刷新列表'}
      className={embedded ? 'shrink-0 px-2' : undefined}>
      <RefreshCw aria-hidden="true" className={fetching ? 'animate-spin' : ''} />
      <span className={embedded ? 'hidden sm:inline' : undefined}>{fetching ? '刷新中…' : selectedId ? '刷新状态' : '刷新列表'}</span>
    </Button>
  );
  const form = !selectedId && settings?.enabled && (
    <CorrectionForm compact={embedded} evidenceRequired={settings.evidenceRequired} records={records}
      approverChoices={settings.approverChoices} onSaved={acceptRecord} onViewRequests={() => {
        if (!embedded) return showSection(OWN_SECTION);
        setDialogTab(OWN_SECTION);
        ownTab.current?.focus({ preventScroll: true });
      }} />
  );

  return (
    <>
      {!embedded && (
      <header className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-blue-200 bg-white p-4 shadow-sm sm:p-5">
        <div className="flex min-w-0 items-center gap-3">
          <span className="flex size-11 shrink-0 items-center justify-center rounded-xl bg-blue-50 text-blue-700">
            <CalendarClock className="size-5" aria-hidden="true" />
          </span>
          <div className="min-w-0">
            <p className="text-xs text-slate-500">南通全景运维平台 · 人员保障</p>
            <h1 className="text-xl font-bold text-slate-900">{selectedId || invalidLink ? '补卡申请详情' : '考勤补卡'}</h1>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {(selectedId || invalidLink || showBackToAttendance) && <Button asChild variant="outline" size="sm">
            <Link to={selectedId || invalidLink ? ATTENDANCE_CORRECTION_PATH : '/monthly-schedule'}>
              <ArrowLeft aria-hidden="true" />{selectedId || invalidLink ? '查看全部补卡' : '返回考勤'}
            </Link>
          </Button>}
          {refreshButton}
        </div>
      </header>
      )}
      {invalidLink && <p className="rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900" role="alert">补卡申请链接无效。</p>}
      {error && <p className="rounded-lg border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-800" role="alert">{error}</p>}
      {!error && !settings && fetching && (
        <p className="flex items-center gap-2 rounded-lg border border-slate-200 bg-white px-4 py-3 text-sm text-slate-600" role="status">
          <Loader2 className="size-4 animate-spin text-blue-600" aria-hidden="true" />正在读取补卡信息…
        </p>
      )}
      {settings && !settings.enabled && (
        <p className="rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900" role="status">全景补卡功能当前未开启。</p>
      )}
      {embedded && !settings?.enabled && !fetching && <div className="flex justify-end">{refreshButton}</div>}
      {settings?.enabled && (
        <>
          {pollWarning && transientKey !== '[]' && <p className="rounded-lg border border-blue-200 bg-blue-50 px-4 py-3 text-sm text-blue-900" role="status">有申请仍在处理中，可用「{selectedId ? '刷新状态' : '刷新列表'}」查看最新结果。</p>}
          {(canSyncNative || nativeFeedback) && (
            <section className="rounded-xl border border-slate-200 bg-white px-4 py-3 sm:px-5" aria-label="钉钉补卡同步">
              {canSyncNative && (
                <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
                  <Button type="button" variant="outline" size="sm" disabled={fetching || syncingNative || coolingDown} onClick={() => void syncNative()}>
                    {syncingNative && <Loader2 className="size-4 animate-spin" aria-hidden="true" />}
                    {syncingNative ? '正在排队…' : '同步钉钉补卡'}
                  </Button>
                  <p className="text-xs leading-5 text-slate-600">
                    {coolingDown ? `下次可同步：${formatCorrectionTime(settings.nativeNextManualAt || '')}（北京时间）` : '手动同步共用 20 分钟间隔。'}
                    {settings.nativeLastAttemptAt && <span className="ml-2">上次尝试：{formatCorrectionTime(settings.nativeLastAttemptAt)}</span>}
                  </p>
                </div>
              )}
              {nativeFeedback && <p className={`mt-2 text-sm ${nativeFeedback.error ? 'text-rose-700' : 'text-blue-700'}`} role={nativeFeedback.error ? 'alert' : 'status'}>{nativeFeedback.text}</p>}
            </section>
          )}
          {!embedded && !selectedId && (
            <nav aria-label="补卡页面快捷入口" className="flex flex-wrap gap-2 lg:hidden">
              <Button type="button" size="sm" variant="outline" onClick={() => showSection(OWN_SECTION)}>我的申请</Button>
              {showReview && (
                <Button type="button" size="sm" variant="outline" onClick={() => showSection(REVIEW_SECTION)}>
                  {pendingApprovals ? `待我审批 ${pendingApprovals}` : '审批记录'}
                </Button>
              )}
            </nav>
          )}
          {embedded ? (
            <Tabs value={visibleTab} onValueChange={setDialogTab} className="min-w-0 gap-2">
              <div className="flex min-w-0 items-center justify-between gap-2">
                <TabsList aria-label="考勤补卡操作" className="min-w-0 flex-1 sm:flex-none">
                  <TabsTrigger value={APPLY_TAB}>申请补卡</TabsTrigger>
                  <TabsTrigger value={OWN_SECTION} ref={ownTab}>我的申请</TabsTrigger>
                  {showReview && <TabsTrigger value={REVIEW_SECTION}>审批记录{pendingApprovals > 0 && (
                    <span className="text-xs tabular-nums text-blue-700">{pendingApprovals}</span>
                  )}</TabsTrigger>}
                </TabsList>
                {refreshButton}
              </div>
              <TabsContent value={APPLY_TAB} forceMount className="data-[state=inactive]:hidden">{form}</TabsContent>
              <TabsContent value={OWN_SECTION}><CorrectionList records={records} section={OWN_SECTION} recentPunches={settings.recentPunches} onSaved={acceptRecord} /></TabsContent>
              {showReview && <TabsContent value={REVIEW_SECTION}><CorrectionList records={records} section={REVIEW_SECTION} onSaved={acceptRecord} /></TabsContent>}
            </Tabs>
          ) : (
            <div className={selectedId ? 'rounded-xl border border-slate-200 bg-white p-4 shadow-sm sm:p-5' : 'grid items-start gap-5 lg:grid-cols-[minmax(0,0.9fr)_minmax(0,1.1fr)]'}>
              {form}
              <CorrectionList records={records} selectedId={selectedId} recentPunches={settings.recentPunches} onSaved={acceptRecord} />
            </div>
          )}
        </>
      )}
    </>
  );
}

export function EmbeddedAttendanceCorrections() {
  const access = useAccess();
  if (!canAccessSessionPage(access.role, ATTENDANCE_CORRECTION_PATH, access.pagePaths, hasSignedInSelfServiceIdentity(access))) return null;
  return <CorrectionWorkspace key={JSON.stringify([access.accountId, access.principalFingerprint, access.authorizationVersion, access.impersonation?.actorAccountId])} invalidLink={false} embedded />;
}

export default function AttendanceCorrectionsPage() {
  const access = useAccess();
  const [search] = useSearchParams();
  const requestIds = search.getAll('requestId');
  const invalidLink = requestIds.length > 1 || (requestIds.length === 1 && !/^[\w-]{1,128}$/.test(requestIds[0]));
  const selectedId = invalidLink ? undefined : requestIds[0];

  return (
    <main className="min-h-dvh bg-slate-50 px-3 py-4 sm:px-6 sm:py-6">
      <div className={`mx-auto space-y-4 ${selectedId || invalidLink ? 'max-w-2xl' : 'max-w-6xl'}`}>
        {hasSignedInSelfServiceIdentity(access) ? (
          <CorrectionWorkspace key={JSON.stringify([access.accountId, access.principalFingerprint, access.authorizationVersion, access.impersonation?.actorAccountId, invalidLink, selectedId])} selectedId={selectedId} invalidLink={invalidLink} />
        ) : (
          <section className="rounded-lg border border-slate-200 bg-white p-5 text-sm text-slate-700">
            <p>请登录全景账号后办理考勤补卡。</p>
            <Button className="mt-3" onClick={() => access.requestLogin('请登录全景账号后办理考勤补卡。', ATTENDANCE_CORRECTION_PATH)}>登录全景</Button>
          </section>
        )}
      </div>
    </main>
  );
}
