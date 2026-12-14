import { useCallback, useDeferredValue, useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle, ArrowDownUp, Building2, ChevronDown, ChevronLeft, ChevronRight, ClipboardList,
  ExternalLink, FileText, Layers, Paperclip, RefreshCw, Search, ShieldCheck, UsersRound,
  type LucideIcon,
} from 'lucide-react';
import {
  ALI_DRILL_REVIEW_TITLE, type AliDrillIssue,
  aliDrillSceneKey, hasAliDrillContent, type AliDrillReviewResponse,
} from '@shared/ali-drill-review.interface';
import { useAccess } from '@/access/AccessProvider';
import { canAccessPage } from '@/access/access-policy';
import { sessionAuthorizationScope } from '@/access/session-commit-coordinator';
import { useEntryRead } from '../../navigation/entry-reads';
import { readAliDrillReview } from '@/api/ali-drill-review';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { DrillDateFilters } from './DrillDateFilters';
import {
  FACETS, drillDateRange, drillFacetOptions, drillFacetValue, drillIssueExcerpt, drillIssueMonths,
  drillIssueGroupKey, drillMetrics, drillRiskLabel,
  filterDrillIssues, groupDrillIssues, parseIssueNotes, prepareAliDrillIssues, sortDrillIssues,
  type DrillDateFilter, type DrillFacet, type DrillSort,
} from './model';
import { drillRosterKey, resolveDrillDayRoster, type DrillRoster } from './roster';
import { useDrillRoster } from './useDrillRoster';
import './styles.css';

const PAGE_SIZE = 8;
const FOCUS_REFRESH_AFTER_MS = 5 * 60_000;
const syncDateFormat = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit',
});

type PageView = 'review' | 'assessment';
type LoadState =
  | { status: 'loading' }
  | { status: 'error'; message: string }
  | { status: 'ready' | 'refreshing'; data: AliDrillReviewResponse; message?: string };

function selectedData(state: LoadState) {
  return 'data' in state ? state.data : null;
}

function readError(error: unknown) {
  const status = (error as { response?: { status?: number } } | null)?.response?.status;
  if (status === 401 || status === 403) return '暂无访问权限，请登录或联系管理员';
  return '暂时无法读取飞书演练问题，请重试';
}

function reviewLink(value: string) {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.port && !url.username && !url.password && /(^|\.)(feishu\.cn|larksuite\.com)$/u.test(url.hostname) ? url.href : null;
  } catch { return null; }
}

function Metric({ label, count, icon: Icon, tone, onClick }: {
  label: string; count: number; icon: LucideIcon; tone?: 'risk'; onClick: () => void;
}) {
  return (
    <button type="button" className="drill-metric" data-tone={tone} onClick={onClick} title={label}>
      <span className="drill-metric-icon"><Icon aria-hidden strokeWidth={2} /></span>
      <span>{label}</span>
      <strong>{count.toLocaleString('zh-CN')}</strong>
    </button>
  );
}

function RiskBadge({ risk }: { risk: string }) {
  return <span className="drill-risk" data-level={risk}>{drillRiskLabel(risk)}</span>;
}

function Pagination({ page, count, onChange, label }: {
  page: number; count: number; onChange: (page: number) => void; label: string;
}) {
  const pages = Math.max(1, Math.ceil(count / PAGE_SIZE));
  return (
    <nav className="drill-pager" aria-label={label}>
      <span>共 {count} 条</span>
      <Button variant="ghost" size="icon" aria-label="上一页" title="上一页" disabled={page === 1} onClick={() => onChange(page - 1)}>
        <ChevronLeft />
      </Button>
      <span>{page} / {pages}</span>
      <Button variant="ghost" size="icon" aria-label="下一页" title="下一页" disabled={page >= pages} onClick={() => onChange(page + 1)}>
        <ChevronRight />
      </Button>
    </nav>
  );
}

function IssueRecord({ label, text, tone, issue }: { label: string; text: string; tone: 'ali' | 'vnet'; issue: AliDrillIssue }) {
  const [expanded, setExpanded] = useState(false);
  const contentId = useId();
  const notes = hasAliDrillContent(text) ? parseIssueNotes(text, issue.people) : [];
  const intro = notes[0];
  const repeatsScene = notes.length > 1 && !!intro && !intro.number && !intro.people.length &&
    [issue.scene || issue.groupScene, issue.originalScene].some(name => name && aliDrillSceneKey(intro.text) === aliDrillSceneKey(name));
  const preview = (repeatsScene ? notes.slice(1) : notes).slice(0, 3);
  const expandable = preview.length !== notes.length || preview.some(note => drillIssueExcerpt(note.text).trimmed);
  return (
    <section className="drill-record" data-tone={tone} data-empty={!notes.length || undefined}>
      <h4>{label}</h4>
      {notes.length ? (
        <ul className="drill-notes" id={contentId} role="list">
          {(expanded ? notes : preview).map((note, index) => (
            <li key={index} data-numbered={!!note.number || undefined}>
              {note.number && <span className="drill-note-number">{note.number}<span className="sr-only">、</span></span>}
              <div>
                {note.text && <p>{expanded ? note.text : drillIssueExcerpt(note.text).text}</p>}
                {!!note.people.length && (
                  <div className="drill-note-people" aria-label="条目相关人员"><UsersRound aria-hidden />{note.people.join('、')}</div>
                )}
              </div>
            </li>
          ))}
        </ul>
      ) : <p className="drill-muted" id={contentId}>—</p>}
      {expandable && (
        <button className="drill-expand" type="button" aria-expanded={expanded} aria-controls={contentId} onClick={() => setExpanded(!expanded)}>
          <ChevronDown aria-hidden />{expanded ? '收起全文' : '展开全文'}
        </button>
      )}
    </section>
  );
}

function IssueDetail({ issue, roster, rosterStatus, onRetry }: {
  issue?: AliDrillIssue; roster?: DrillRoster; rosterStatus?: 'loading' | 'error' | 'forbidden'; onRetry?: () => void;
}) {
  const scene = issue?.scene || issue?.groupScene;
  const original = issue && reviewLink(issue.sourceUrl);
  const review = issue && reviewLink(issue.reviewUrl);
  return (
    <section className="drill-panel drill-detail" aria-label="双侧问题对照">
      <header className="drill-panel-header">
        <h2>问题详情</h2>
        {issue?.risk && <RiskBadge risk={issue.risk} />}
      </header>
      {issue ? (
        <div className="drill-detail-body" aria-live="polite">
          <div className="drill-issue-heading">
            {scene && <h3 className="drill-scene" title={issue.originalScene && `源表场景：${issue.originalScene}`}>{scene}</h3>}
            <dl className="drill-facts">
              {[
                ['问题编码', issue.code],
                ['演练日期', issue.date],
                ['机楼', issue.building],
                ['专业', issue.specialty],
              ].filter(([, value]) => value && hasAliDrillContent(value)).map(([label, value]) => (
                <div key={label}><dt className="sr-only">{label}</dt><dd>{value}</dd></div>
              ))}
            </dl>
            {issue.people.length || roster?.length ? (
              <dl className="drill-people">
                <dt title={issue.people.length ? undefined : '同日所属楼栋白班，供参考'}><UsersRound aria-hidden />{issue.people.length ? '人员' : '排班参考'}</dt>
                <dd>{(issue.people.length ? issue.people : roster)?.join('、')}</dd>
              </dl>
            ) : (
              <div className="drill-people drill-muted" role="status">
                {rosterStatus === 'loading' ? '正在读取本楼排班' : rosterStatus === 'error' ? '排班暂不可用' : '未记录人员'}
                {rosterStatus === 'error' && <button type="button" className="drill-retry-roster" onClick={onRetry}>重试排班</button>}
              </div>
            )}
          </div>
          <div className="drill-compare" data-single={!hasAliDrillContent(issue.aliIssue) || !hasAliDrillContent(issue.vnetIssue) || undefined}>
            <IssueRecord key={issue.recordId + ':ali'} label="阿里侧" text={issue.aliIssue} tone="ali" issue={issue} />
            <IssueRecord key={issue.recordId + ':vnet'} label="互联侧" text={issue.vnetIssue} tone="vnet" issue={issue} />
          </div>
          {(review || original) && <footer className="drill-evidence">
            {review && <a href={review} target="_blank" rel="noreferrer"><FileText aria-hidden />总结回溯</a>}
            {original && issue.hasEopLink && <a href={original} target="_blank" rel="noreferrer" title="在飞书原记录查看 EOP 关联附件"><Paperclip aria-hidden />EOP附件（原记录）</a>}
            {original && <a className="drill-source" href={original} target="_blank" rel="noreferrer"><ExternalLink aria-hidden />查看原记录</a>}
          </footer>}
        </div>
      ) : <p className="drill-empty">没有可复盘的问题</p>}
    </section>
  );
}

function IssueRow({ issue, number, selected, roster, onSelect }: {
  issue: AliDrillIssue; number: string; selected: boolean; roster?: DrillRoster; onSelect: () => void;
}) {
  const people = (issue.people.length ? issue.people : roster)?.join('、');
  const building = hasAliDrillContent(issue.building) ? issue.building : '';
  return (
    <li>
      <button type="button" className="drill-list-columns drill-row" aria-pressed={selected} onClick={onSelect}>
        <span className="drill-row-number" title={issue.code || undefined}>{number}</span>
        <span className="drill-row-date"><time dateTime={issue.date || undefined}>{issue.date || '—'}</time></span>
        <span className="drill-row-building drill-ellipsis" title={building || undefined}>{building || '—'}</span>
        <span className="drill-ellipsis" title={people}>{people || '—'}</span>
      </button>
    </li>
  );
}

function Assessment({ issues, onScene, onIssue }: {
  issues: AliDrillIssue[]; onScene: (scene: string) => void; onIssue: (record: AliDrillIssue) => void;
}) {
  const [page, setPage] = useState(1);
  const ranking = drillFacetOptions(issues, 'scene').filter(item => item.value).slice(0, 8);
  const assessed = issues.filter(issue => issue.aliScore !== null || issue.score !== null || hasAliDrillContent(issue.grade));
  const activePage = Math.min(page, Math.max(1, Math.ceil(assessed.length / PAGE_SIZE)));
  return (
    <div className="drill-grid drill-assessment">
      <section className="drill-panel" aria-labelledby="drill-rank-title">
        <header className="drill-panel-header"><h2 id="drill-rank-title">场景问题数排行</h2></header>
        {ranking.length ? (
          <ol className="drill-ranking">
            {ranking.map((item, index) => (
              <li key={item.value}>
                <button type="button" onClick={() => onScene(item.value)}>
                  <span>{index + 1}</span><strong>{item.label ?? item.value}</strong><span>{item.count} 条</span>
                </button>
              </li>
            ))}
          </ol>
        ) : <p className="drill-empty">暂无有名称的演练场景</p>}
      </section>
      <section className="drill-panel" aria-labelledby="drill-assess-title">
        <header className="drill-panel-header"><h2 id="drill-assess-title">演练考核</h2></header>
        {assessed.length ? (
          <>
            <div className="drill-score-scroll">
              <table className="drill-scores" role="table">
                <thead role="rowgroup"><tr role="row"><th role="columnheader">场景 / 问题</th><th role="columnheader">阿里打分</th><th role="columnheader">评分</th><th role="columnheader">合格分</th><th role="columnheader">源表等级</th></tr></thead>
                <tbody role="rowgroup">
                  {assessed.slice((activePage - 1) * PAGE_SIZE, activePage * PAGE_SIZE).map(issue => (
                    <tr key={issue.recordId} role="row">
                      <th role="rowheader" scope="row"><button type="button" onClick={() => onIssue(issue)}>{issue.scene || issue.code || '—'}{issue.scene && issue.code && <small>{issue.code}</small>}</button></th>
                      {[
                        ['阿里打分', issue.aliScore ?? '—'], ['评分', issue.score ?? '—'], ['合格分', issue.passingScore ?? '—'],
                        ['源表等级', hasAliDrillContent(issue.grade) ? issue.grade : '—'],
                      ].map(([label, value]) => <td key={label} role="cell"><span className="drill-score-label" aria-hidden="true">{label}</span>{value}</td>)}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <Pagination label="考核分页" page={activePage} count={assessed.length} onChange={setPage} />
          </>
        ) : <p className="drill-empty">所选问题暂无考核记录</p>}
      </section>
    </div>
  );
}

function DrillWorkspace({ canReadRoster }: { canReadRoster: boolean }) {
  const [load, setLoad] = useState<LoadState>({ status: 'loading' });
  const [view, setView] = useState<PageView>('review');
  const [dateFilter, setDateFilter] = useState<DrillDateFilter>({ kind: 'all' });
  const [sort, setSort] = useState<DrillSort>('newest');
  const [search, setSearch] = useState('');
  const deferredSearch = useDeferredValue(search);
  const [facet, setFacet] = useState<DrillFacet>('risk');
  const [value, setValue] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [expandedGroups, setExpandedGroups] = useState<Set<string>>(() => new Set());
  const request = useRef<AbortController | null>(null);
  const lastReadAt = useRef(0);
  const grid = useRef<HTMLDivElement>(null);
  const listScroll = useRef<HTMLDivElement>(null);
  const detail = useRef<HTMLDivElement>(null);
  const listHeader = useRef<HTMLHeadingElement>(null);
  const data = selectedData(load);
  const hasData = !!data;

  const takeEntry = useEntryRead();
  const fetchData = useCallback(async (refresh = false) => {
    if (request.current) return;
    const controller = new AbortController();
    request.current = controller;
    lastReadAt.current = Date.now();
    setLoad(previous => {
      const cached = selectedData(previous);
      return cached ? { status: 'refreshing', data: cached } : { status: 'loading' };
    });
    try {
      const next = await ((!refresh && takeEntry?.(readAliDrillReview, controller.signal)) || readAliDrillReview(controller.signal, refresh));
      if (!controller.signal.aborted) setLoad({ status: 'ready', data: next });
    } catch (error) {
      if (!controller.signal.aborted) {
        const message = readError(error);
        setLoad(previous => {
          const cached = selectedData(previous);
          return cached && message.startsWith('暂时')
            ? { status: 'ready', data: cached, message }
            : { status: 'error', message };
        });
      }
    } finally {
      if (request.current === controller) request.current = null;
    }
  }, [takeEntry]);

  useEffect(() => {
    void fetchData();
    return () => {
      request.current?.abort();
      request.current = null;
    };
  }, [fetchData]);

  const { start, end } = drillDateRange(dateFilter);
  const issues = useMemo(() => prepareAliDrillIssues(data?.issues ?? []), [data]);
  const months = useMemo(() => drillIssueMonths(issues), [issues]);
  const base = useMemo(() => filterDrillIssues(issues, { start, end, search: deferredSearch }), [issues, start, end, deferredSearch]);
  const sortedBase = useMemo(() => sortDrillIssues(base, sort), [base, sort]);
  const options = useMemo(() => drillFacetOptions(sortedBase, facet), [sortedBase, facet]);
  const visible = useMemo(() => value === null ? sortedBase : sortedBase.filter(issue => drillFacetValue(issue, facet) === value), [sortedBase, facet, value]);
  const metrics = useMemo(() => drillMetrics(visible), [visible]);
  const groups = useMemo(() => groupDrillIssues(visible), [visible]);
  const selected = visible.find(issue => issue.recordId === selectedId) ?? visible[0];
  const selectedGroup = selected && drillIssueGroupKey(selected);
  const selectedRosterKey = canReadRoster && selected ? drillRosterKey(selected) : null;
  const selectedMonth = selectedRosterKey?.slice(0, 7);
  const rosterMonths = useMemo(() => {
    if (!canReadRoster || view !== 'review') return [];
    const needed = new Set(selectedMonth ? [selectedMonth] : []);
    for (const group of groups) {
      if (!expandedGroups.has(group.key)) continue;
      for (const { issue } of group.rows) {
        const key = drillRosterKey(issue);
        if (key) needed.add(key.slice(0, 7));
      }
    }
    return [...needed];
  }, [canReadRoster, view, selectedMonth, groups, expandedGroups]);
  const { results: rosterResults, retry: retryRoster, refresh: refreshRoster, denied: rosterDenied } = useDrillRoster(rosterMonths);
  useEffect(() => {
    if (!hasData) return;
    function refreshOnFocus() {
      if (request.current || Date.now() - lastReadAt.current < FOCUS_REFRESH_AFTER_MS) return;
      void fetchData();
    }
    window.addEventListener('focus', refreshOnFocus);
    return () => window.removeEventListener('focus', refreshOnFocus);
  }, [hasData, fetchData]);
  const selectedRoster = selectedMonth ? rosterResults[selectedMonth] : undefined;
  const rosterFor = (key?: string | null) => {
    if (!canReadRoster || !key) return undefined;
    const month = rosterResults[key.slice(0, 7)];
    return month?.status === 'ready' ? resolveDrillDayRoster(month.entries, key) : undefined;
  };
  const busy = load.status === 'loading' || load.status === 'refreshing';
  const canRefresh = data?.canRefresh === true;

  useEffect(() => {
    if (!hasData || view !== 'review' || !grid.current || !detail.current) return;
    const reviewGrid = grid.current;
    const panel = detail.current;
    const resize = new ResizeObserver(([entry]) => {
      reviewGrid.style.setProperty('--drill-detail-height', `${entry.contentRect.height}px`);
    });
    resize.observe(panel);
    return () => resize.disconnect();
  }, [hasData, view]);

  function resetSelection() {
    setSelectedId(null);
    if (listScroll.current) listScroll.current.scrollTop = 0;
  }

  function toggleGroup(key: string) {
    setExpandedGroups(previous => {
      const next = new Set(previous);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }

  function filterBy(nextFacet: DrillFacet, nextValue: string | null) {
    setFacet(nextFacet);
    setValue(nextValue);
    setView('review');
    resetSelection();
  }

  function showIssue(issue: AliDrillIssue) {
    setExpandedGroups(previous => new Set(previous).add(drillIssueGroupKey(issue)));
    setSelectedId(issue.recordId);
    setView('review');
  }

  function selectIssue(issue: AliDrillIssue) {
    setSelectedId(issue.recordId);
    if (window.matchMedia('(max-width: 767px)').matches) {
      detail.current?.scrollIntoView({ block: 'start' });
      detail.current?.focus({ preventScroll: true });
    }
  }

  return (
    <main className="drill-page" aria-label={ALI_DRILL_REVIEW_TITLE}>
      <Tabs className="drill-tabs" value={view} onValueChange={next => setView(next as PageView)}>
        <header className="drill-toolbar">
          <div className="drill-title"><span><ShieldCheck aria-hidden /></span><div><p>南通基地 · 运维质量</p><h1>{ALI_DRILL_REVIEW_TITLE}</h1></div></div>
          <div className="drill-toolbar-actions">
            <DrillDateFilters value={dateFilter} months={months} onChange={next => { setDateFilter(next); resetSelection(); }} />
            <TabsList aria-label="演练复盘视图" className="drill-view-switch">
              <TabsTrigger value="review">问题复盘</TabsTrigger>
              <TabsTrigger value="assessment">排行与考核</TabsTrigger>
            </TabsList>
            {data && (
              <Button variant="outline" size="icon" disabled={busy} title={canRefresh ? '刷新飞书数据' : '重新读取数据'} aria-label={canRefresh ? '刷新飞书数据' : '重新读取数据'} onClick={() => { void fetchData(canRefresh); if (canReadRoster) refreshRoster(); }}>
                <RefreshCw className={busy ? 'motion-safe:animate-spin' : undefined} />
              </Button>
            )}
          </div>
        </header>
        {load.status === 'loading' && <p className="drill-panel drill-empty" role="status">正在读取演练问题…</p>}
        {load.status === 'error' && (
          <div className="drill-panel drill-empty" role="alert">
            <p>{load.message}</p><Button variant="outline" onClick={() => void fetchData()}>重试</Button>
          </div>
        )}
        {data && (
          <>
            {(data.stale || ('message' in load && load.message)) && (
              <p className="drill-notice" role="status">
                刷新失败，显示 {syncDateFormat.format(new Date(data.syncedAt))} 的数据
              </p>
            )}
            {load.status === 'refreshing' && <p className="sr-only" role="status">正在刷新飞书数据</p>}
            <TabsContent value="review" className="drill-view">
              <div className="drill-metrics" aria-label="问题汇总">
                <Metric label="问题记录" count={metrics.total} icon={ClipboardList} onClick={() => listHeader.current?.focus()} />
                <Metric label="涉及场景" count={metrics.scenes} icon={Layers} onClick={() => filterBy('scene', null)} />
                <Metric label="高风险" count={metrics.highRisk} icon={AlertTriangle} tone="risk" onClick={() => filterBy('risk', '高')} />
                <Metric label="涉及机楼" count={metrics.buildings} icon={Building2} onClick={() => filterBy('building', null)} />
              </div>
              <div className="drill-grid drill-review-grid" ref={grid}>
                <section className="drill-panel drill-list" aria-labelledby="drill-list-title">
                  <header className="drill-panel-header">
                    <h2 id="drill-list-title" ref={listHeader} tabIndex={-1}>问题清单</h2>
                    <div className="drill-facet-switch" role="group" aria-label="问题分类">
                      {FACETS.map(item => (
                        <button key={item.key} type="button" aria-pressed={item.key === facet} onClick={() => filterBy(item.key, null)}>{item.label}</button>
                      ))}
                    </div>
                  </header>
                  <div className="drill-list-filters">
                    <div className="drill-facet-options" role="group" aria-label="分类筛选">
                      <button type="button" aria-pressed={value === null} onClick={() => filterBy(facet, null)}>全部 <b>{base.length}</b></button>
                      {options.map(option => (
                        <button key={option.value} type="button" data-level={facet === 'risk' ? option.value : undefined} aria-pressed={value === option.value} onClick={() => filterBy(facet, value === option.value ? null : option.value)}>
                          {facet === 'risk' ? drillRiskLabel(option.value) : option.label ?? (hasAliDrillContent(option.value) ? option.value : '—')} <b>{option.count}</b>
                        </button>
                      ))}
                    </div>
                    <div className="drill-list-tools">
                      <div className="drill-search">
                        <Search aria-hidden />
                        <Input type="search" aria-label="搜索场景、问题或人员" placeholder="场景、问题或人员" value={search} onChange={event => { setSearch(event.target.value); resetSelection(); }} />
                      </div>
                      <label className="drill-sort">
                        <ArrowDownUp aria-hidden />
                        <select className="drill-select" aria-label="问题排序" value={sort} onChange={event => { setSort(event.target.value as DrillSort); resetSelection(); }}>
                          <option value="newest">日期最新</option>
                          <option value="oldest">日期最早</option>
                          <option value="risk">风险优先</option>
                        </select>
                      </label>
                    </div>
                  </div>
                  {groups.length ? (
                    <div className="drill-issue-list" ref={listScroll} tabIndex={0} role="region" aria-label="问题清单滚动区">
                      <div className="drill-list-columns drill-list-head" aria-hidden="true"><span>序号</span><span>日期</span><span>楼栋</span><span>对应人员</span></div>
                      <ul aria-label="演练问题">
                        {groups.map(group => {
                          const expanded = expandedGroups.has(group.key);
                          const groupSelected = group.key === selectedGroup || undefined;
                          const scene = group.scene || '其他问题';
                          return (
                            <li key={group.key} className="drill-group">
                              <button type="button" className="drill-group-heading drill-group-toggle" aria-expanded={expanded} data-selected={groupSelected} onClick={() => toggleGroup(group.key)}>
                                <span className="drill-group-number" aria-hidden="true">{group.number}</span>
                                <ChevronRight aria-hidden /><strong className="drill-ellipsis" title={scene}>{scene}</strong><span>{group.rows.length} 条</span>
                              </button>
                              {expanded && <ul aria-label={scene}>{group.rows.map(({ issue, number }) => (
                                <IssueRow key={issue.recordId} issue={issue} number={group.number === null ? String(number) : `${group.number}.${number}`} selected={selected?.recordId === issue.recordId} roster={rosterFor(drillRosterKey(issue))} onSelect={() => selectIssue(issue)} />
                              ))}</ul>}
                            </li>
                          );
                        })}
                      </ul>
                    </div>
                  ) : <p className="drill-empty">没有符合筛选条件的问题</p>}
                </section>
                <div className="drill-detail-anchor" ref={detail} tabIndex={-1}>
                  <IssueDetail issue={selected} roster={rosterFor(selectedRosterKey)}
                    rosterStatus={!selectedMonth || rosterDenied || selectedRoster?.status === 'ready' ? undefined : selectedRoster?.status ?? 'loading'}
                    onRetry={selectedMonth ? () => retryRoster(selectedMonth) : undefined} />
                </div>
              </div>
            </TabsContent>
            <TabsContent value="assessment" className="drill-view">
              <Assessment key={JSON.stringify([start, end, deferredSearch, facet, value])} issues={visible} onScene={scene => filterBy('scene', scene)} onIssue={showIssue} />
            </TabsContent>
          </>
        )}
      </Tabs>
    </main>
  );
}

export default function AliDrillReviewPage() {
  const access = useAccess();
  const canReadRoster = access.role !== 'guest' && canAccessPage(access.role, '/monthly-schedule', access.pagePaths);
  return <DrillWorkspace key={`${sessionAuthorizationScope(access)}:${canReadRoster}`} canReadRoster={canReadRoster} />;
}
