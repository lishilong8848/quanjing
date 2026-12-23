import { memo, useEffect, useMemo, useState } from 'react';
import {
  BookOpenCheck,
  ChevronLeft,
  ChevronRight,
  Search,
  SquarePen,
  RotateCcw,
  UserRound,
} from 'lucide-react';
import {
  Area,
  Bar,
  ComposedChart,
  LabelList,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import type {
  CrossBuildingRectification,
  CrossInspectionDashboard,
  CrossInspectionIssue,
  CrossRectificationStatus,
} from '@shared/risk-inspection.interface';

import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';

import { createCrossIssueDetail, type RiskIssueEditTarget } from './detail-model';
import { CrossInspectionGuideDialog } from './CrossInspectionGuideDialog';
import type { CrossIssueListSelection } from './CrossIssueListDialog';
import {
  buildCrossBuildingRectification,
  CROSS_STATUS_LABELS,
  filterCrossLedgerIssues,
  getDefaultCrossOverviewMonth,
  getPaginationWindow,
} from './dashboard-model';

import { filterCrossMetricIssues } from './model';

interface CrossInspectionViewProps {
  onEdit: (target: RiskIssueEditTarget) => void;
  data: CrossInspectionDashboard;
  onOpenDetail: (id: string) => void;
  onOpenIssueList: (selection: CrossIssueListSelection) => void;
}

type BadgeTone = 'blue' | 'cyan' | 'danger' | 'indigo' | 'success' | 'warning';

function toneForTag(tag: string): BadgeTone {
  if (/(消防|火灾|疏散)/u.test(tag)) return 'danger';
  if (/(电|用电|配电)/u.test(tag)) return 'warning';
  if (/(设备|运行|接地)/u.test(tag)) return 'success';
  if (/(环境|卫生)/u.test(tag)) return 'cyan';
  if (/(标识|编号)/u.test(tag)) return 'indigo';
  return 'blue';
}

function CrossBadge({
  children,
  tone,
  className,
  title,
}: {
  children: string;
  tone: BadgeTone | CrossRectificationStatus;
  className?: string;
  title?: string;
}) {
  return (
    <Badge
      className={`risk-cross-badge risk-cross-badge-${tone}${
        className ? ` ${className}` : ''
      }`}
      title={title}
    >
      <span className="risk-cross-cell-text">{children}</span>
    </Badge>
  );
}

function CrossPanelHeader({
  title,
  description,
  action,
}: {
  title: string;
  description?: string;
  action?: React.ReactNode;
}) {
  return (
    <div className="risk-cross-panel-header">
      <div className="risk-panel-title-row">
        <div className="risk-panel-title-mark" aria-hidden="true" />
        <div>
          <h2>{title}</h2>
          {description ? <span>{description}</span> : null}
        </div>
      </div>
      {action}
    </div>
  );
}

function CrossSearch({
  value,
  placeholder,
  onChange,
}: {
  value: string;
  placeholder: string;
  onChange: (value: string) => void;
}) {
  return (
    <div className="risk-cross-search" role="search">
      <Search aria-hidden="true" />
      <Input
        type="search"
        value={value}
        aria-label={placeholder}
        placeholder={placeholder}
        onChange={(event) => onChange(event.target.value)}
      />
    </div>
  );
}

function CrossRectificationChart({
  data,
  onOpenIssueList,
}: Pick<CrossInspectionViewProps, 'data' | 'onOpenIssueList'>) {
  const [overviewMonth, setOverviewMonth] = useState(() =>
    getDefaultCrossOverviewMonth(data.options.months, data.selectedMonth),
  );
  const [guideOpen, setGuideOpen] = useState(false);
  const chartData = useMemo(
    () => buildCrossBuildingRectification(data.issues, overviewMonth),
    [data.issues, overviewMonth],
  );

  useEffect(() => {
    setOverviewMonth((current) =>
      data.options.months.includes(current)
        ? current
        : getDefaultCrossOverviewMonth(data.options.months, data.selectedMonth),
    );
  }, [data.options.months, data.selectedMonth]);

  const openBuildingIssueList = (item: CrossBuildingRectification) => {
    onOpenIssueList({ month: overviewMonth, building: item.building });
  };
  return (
    <>
      <Card className="risk-panel risk-cross-chart-panel">
        <CardContent>
          <CrossPanelHeader
            title="互查问题一览"
            description={`按${overviewMonth}楼栋统计`}
            action={
              <div className="risk-cross-overview-actions">
                <Select value={overviewMonth} onValueChange={setOverviewMonth} disabled={!data.options.months.length}>
                  <SelectTrigger aria-label="互查问题月份">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {data.options.months.map((option) => (
                      <SelectItem value={option} key={option}>
                        {option}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="risk-cross-guide-button"
                  aria-label="查看互查互纠标准与指引"
                  onClick={() => setGuideOpen(true)}
                >
                  <BookOpenCheck aria-hidden="true" />
                  标准指引
                </Button>
                <div className="risk-cross-chart-legend" aria-label="图例">
                  <span>
                    <i className="risk-cross-legend-bar" />
                    问题数量
                  </span>
                  <span>
                    <i className="risk-cross-legend-line" />
                    销项率
                  </span>
                </div>
              </div>
            }
          />
          <div
            className="risk-cross-chart"
            role="group"
            aria-label="各楼栋问题数量与销项率组合图"
          >
            {chartData.length > 0 ? (
              <ResponsiveContainer width="100%" height="100%">
                <ComposedChart
                  data={chartData}
                  onClick={state => {
                    const item = chartData.find(row => row.building === state.activeLabel);
                    if (item) openBuildingIssueList(item);
                  }}
                  margin={{ top: 23, right: 8, bottom: 0, left: 8 }}
                >
                  <defs>
                    <linearGradient
                      id="risk-cross-bar-fill"
                      x1="0"
                      y1="0"
                      x2="0"
                      y2="1"
                    >
                      <stop offset="0%" stopColor="#2f7cf5" />
                      <stop offset="100%" stopColor="#9fc9ff" />
                    </linearGradient>
                    <linearGradient
                      id="risk-cross-rate-area-fill"
                      x1="0"
                      y1="0"
                      x2="0"
                      y2="1"
                    >
                      <stop
                        offset="0%"
                        stopColor="#fb923c"
                        stopOpacity={0.28}
                      />
                      <stop
                        offset="100%"
                        stopColor="#fed7aa"
                        stopOpacity={0.04}
                      />
                    </linearGradient>
                  </defs>
                  <XAxis
                    dataKey="building"
                    axisLine={{ stroke: '#d7e2ef' }}
                    tickLine={false}
                    interval={0}
                    tick={{ fill: '#274467', fontSize: 12, fontWeight: 650 }}
                  />
                  {/* Keep counts in the lower band so 0% and bar labels never overlap. */}
                  <YAxis yAxisId="count" domain={[0, (max: number) => Math.max(1, max * 2.6)]} hide />
                  <YAxis yAxisId="rate" domain={[-145, 100]} hide />
                  <Tooltip
                    formatter={(value, name, item) => {
                      const row = item.payload as CrossBuildingRectification | undefined;
                      const unverified = row?.unknownCount ? `（${row.unknownCount} 项待核对）` : '';
                      return [name === '销项率' ? `${value}%` : `${value} 个${unverified}`, name];
                    }}
                    contentStyle={{
                      border: '1px solid #d7e2ef',
                      borderRadius: 8,
                      boxShadow: '0 8px 22px rgba(40, 68, 110, 0.12)',
                      fontSize: 12,
                    }}
                  />
                  <Area
                    yAxisId="rate"
                    type="monotone"
                    dataKey="rate"
                    name="销项率"
                    baseValue={0}
                    isAnimationActive={false}
                    stroke="#f97316"
                    strokeWidth={2.5}
                    fill="url(#risk-cross-rate-area-fill)"
                    fillOpacity={1}
                    dot={{ r: 4, fill: '#ffffff', strokeWidth: 2.5 }}
                    activeDot={{ r: 5 }}
                  >
                    <LabelList
                      dataKey="rate"
                      position="top"
                      formatter={(value) => value == null ? '' : `${value}%`}
                      fill="#ea580c"
                      fontSize={11}
                      fontWeight={700}
                    />
                  </Area>
                  <Bar
                    yAxisId="count"
                    dataKey="issueCount"
                    name="问题数量"
                    fill="url(#risk-cross-bar-fill)"
                    radius={[5, 5, 0, 0]}
                    maxBarSize={42}
                    isAnimationActive={false}
                  >
                    <LabelList
                      dataKey="issueCount"
                      position="top"
                      fill="#18345c"
                      fontSize={12}
                      fontWeight={700}
                    />
                  </Bar>
                </ComposedChart>
              </ResponsiveContainer>
            ) : (
              <div className="risk-cross-empty">
                {overviewMonth}暂无楼栋互查问题
              </div>
            )}
            {chartData.map(item => (
              <button key={item.building} type="button" className="risk-chart-keyboard"
                onClick={() => openBuildingIssueList(item)}>
                {item.building} · {item.issueCount} 项 · {item.rate === null ? '待核对' : '销项率 ' + item.rate + '%'}
              </button>
            ))}
          </div>
        </CardContent>
      </Card>
      <CrossInspectionGuideDialog
        open={guideOpen}
        onClose={() => setGuideOpen(false)}
      />
    </>
  );
}

function CrossIssueColumns({ ledger = false, showAction }: { ledger?: boolean; showAction?: boolean }) {
  return (
    <colgroup>
      <col className="risk-cross-col-building" />
      <col className="risk-cross-col-month" />
      <col className="risk-cross-col-tag" />
      <col className="risk-cross-col-type" />
      <col />
      {ledger && <col className="risk-cross-col-owner" />}
      <col className="risk-cross-col-status" />
      {showAction && <col className="risk-cross-col-action" />}
    </colgroup>
  );
}

function CrossRow({ issue, ledger, onOpenDetail, onEdit, showAction }: Pick<CrossInspectionViewProps, 'onOpenDetail' | 'onEdit'> & {
  issue: CrossInspectionIssue;
  ledger?: boolean;
  showAction?: boolean;
}) {
  const open = () => onOpenDetail(issue.id);
  const building = issue.building ? '南通' + issue.building : '未分配';
  return (
    <TableRow className="risk-clickable risk-data-row" onClick={open}>
      <TableCell title={building}>{building}</TableCell>
      <TableCell title={issue.month}>{issue.month || '—'}</TableCell>
      <TableCell>
        <CrossBadge tone={toneForTag(issue.tag)} className="risk-cross-tag-badge" title={issue.tag}>
          {issue.tag || '其他'}
        </CrossBadge>
      </TableCell>
      <TableCell><CrossBadge tone="blue" title={issue.type}>{issue.type || '其他'}</CrossBadge></TableCell>
      <TableCell className="risk-cross-description" title={issue.description}>
        <button type="button" aria-label={'查看交叉互查问题：' + issue.description}
          onClick={event => { event.stopPropagation(); open(); }}>
          {issue.description || '查看问题'}
        </button>
      </TableCell>
      {ledger && <TableCell>
        <span className="risk-cross-owner" title={issue.owner}>
          <UserRound aria-hidden="true" />
          <span className="risk-cross-cell-text">{issue.owner || '—'}</span>
        </span>
      </TableCell>}
      <TableCell className="risk-cross-status">
        <CrossBadge tone={issue.status} title={issue.rectification}>{CROSS_STATUS_LABELS[issue.status]}</CrossBadge>
      </TableCell>
      {showAction && <TableCell className="risk-cross-action">
        {issue.canEdit && issue.sourceKind && issue.id ? (
          <button type="button" aria-label={'编辑与整改：' + issue.description}
            onClick={event => {
              event.stopPropagation();
              const target = createCrossIssueDetail(issue).issueToEdit;
              if (target) onEdit(target);
            }}>
            <SquarePen aria-hidden="true" />编辑
          </button>
        ) : '—'}
      </TableCell>}
    </TableRow>
  );
}

function LegacyIssuePanel({ data, onOpenDetail, onEdit }: CrossInspectionViewProps) {
  const [query, setQuery] = useState('');
  const [page, setPage] = useState(1);
  const filtered = useMemo(() => filterCrossMetricIssues(data.legacyIssues, query), [data.legacyIssues, query]);
  const pageSize = 4;
  const pages = Math.max(1, Math.ceil(filtered.length / pageSize));
  const current = Math.min(page, pages);
  const issues = filtered.slice((current - 1) * pageSize, current * pageSize);
  useEffect(() => setPage(p => Math.min(p, pages)), [pages]);

  return (
    <Card className="risk-panel risk-cross-legacy-panel">
      <CardContent>
        <CrossPanelHeader
          title="历史遗留问题"
          action={
            <CrossSearch
              value={query}
              placeholder="搜索历史遗留问题"
              onChange={value => { setQuery(value); setPage(1); }}
            />
          }
        />
        <div className="risk-cross-table-wrap" role="region" aria-label="历史遗留问题表" tabIndex={0}>
          <Table className="risk-cross-table risk-cross-legacy-table">
            <CrossIssueColumns />
            <TableHeader>
              <TableRow>
                <TableHead>楼栋</TableHead>
                <TableHead>月份</TableHead>
                <TableHead>标签</TableHead>
                <TableHead>类型</TableHead>
                <TableHead>问题描述</TableHead>
                <TableHead>整改情况</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {issues.length > 0 ? (
                issues.map(issue => <CrossRow key={issue.id} issue={issue} onOpenDetail={onOpenDetail} onEdit={onEdit} />)
              ) : (
                <TableRow>
                  <TableCell colSpan={6} className="risk-cross-empty">
                    <div className="risk-cross-empty-state">
                      <strong>
                        {query.trim()
                          ? '未找到匹配的历史遗留问题'
                          : '暂无已核对的历史遗留未解决问题'}
                      </strong>
                      {query.trim() && <span>请尝试调整搜索关键词</span>}
                    </div>
                  </TableCell>
                </TableRow>
              )}
            </TableBody>
          </Table>
        </div>
        <div className="risk-cross-legacy-pagination">
          <span aria-live="polite">{query.trim() ? '匹配 ' : '共 '}{filtered.length} 条</span>
          <div>
            <Button variant="outline" size="icon-xs" aria-label="历史遗留上一页" disabled={current <= 1}
              onClick={() => setPage(current - 1)}><ChevronLeft /></Button>
            <span>{current} / {pages}</span>
            <Button variant="outline" size="icon-xs" aria-label="历史遗留下一页" disabled={current >= pages}
              onClick={() => setPage(current + 1)}><ChevronRight /></Button>
          </div>
        </div>
      </CardContent>
    </Card>
  );
}

function RiskLedgerPanel({ data, onOpenDetail, onEdit }: CrossInspectionViewProps) {
  const [building, setBuilding] = useState('all');
  const [month, setMonth] = useState('all');
  const [type, setType] = useState('all');
  const [status, setStatus] = useState('all');
  const statusOptions = useMemo(() => Object.entries(CROSS_STATUS_LABELS).filter(([value]) =>
    value === 'closed' || value === 'unresolved' || data.issues.some(issue => issue.status === value)), [data.issues]);
  const showAction = useMemo(() => data.issues.some(row => row.canEdit && row.sourceKind && row.id), [data.issues]);
  const [query, setQuery] = useState('');
  const [page, setPage] = useState(1);
  const pageSize = 8;
  const issues = useMemo(
    () =>
      filterCrossLedgerIssues(data.issues, {
        building,
        month,
        type,
        status,
        query,
      }),
    [building, data.issues, month, query, type, status],
  );
  const totalPages = Math.max(1, Math.ceil(issues.length / pageSize));
  const currentPage = Math.min(page, totalPages);
  const pageNumbers = getPaginationWindow(currentPage, totalPages);
  const visibleIssues = issues.slice(
    (currentPage - 1) * pageSize,
    currentPage * pageSize,
  );

  useEffect(() => {
    setPage(1);
  }, [building, month, query, type, status]);

  useEffect(() => {
    const keep = (options: string[]) => (value: string) => options.includes(value) ? value : 'all';
    setBuilding(keep(data.options.buildings));
    setMonth(keep(data.options.months));
    setType(keep(data.options.types));
    setStatus(keep(statusOptions.map(([value]) => value)));
  }, [data.options, statusOptions]);

  useEffect(() => {
    setPage((current) => Math.min(current, totalPages));
  }, [totalPages]);

  return (
    <Card className="risk-panel risk-cross-ledger-panel">
      <CardContent>
        <CrossPanelHeader
          title="风险台账"
          action={
            <div
              className="risk-cross-ledger-filters"
              role="group"
              aria-label="风险台账筛选条件"
            >
              <Select value={building} onValueChange={setBuilding}>
                <SelectTrigger aria-label="楼栋筛选">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">全部楼栋</SelectItem>
                  {data.options.buildings.map((option) => (
                    <SelectItem value={option} key={option}>
                      {option}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <Select value={month} onValueChange={setMonth}>
                <SelectTrigger aria-label="月份筛选">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">全部月份</SelectItem>
                  {data.options.months.map((option) => (
                    <SelectItem value={option} key={option}>
                      {option}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <Select value={type} onValueChange={setType}>
                <SelectTrigger aria-label="类型筛选">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">全部类型</SelectItem>
                  {data.options.types.map((option) => (
                    <SelectItem value={option} key={option}>
                      {option}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <Select value={status} onValueChange={setStatus}>
                <SelectTrigger aria-label="整改状态筛选"><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">全部状态</SelectItem>
                  {statusOptions.map(([value, label]) => (
                    <SelectItem key={value} value={value}>{label}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <CrossSearch value={query} placeholder="搜索问题、标签、提出人或整改" onChange={setQuery} />
              <Button variant="ghost" size="sm" className="risk-cross-reset" aria-label="重置台账筛选"
                disabled={!query && [building, month, type, status].every(value => value === 'all')}
                onClick={() => { setQuery(''); setBuilding('all'); setMonth('all'); setType('all'); setStatus('all'); }}>
                <RotateCcw aria-hidden="true" />重置
              </Button>
            </div>
          }
        />
        <div className="risk-cross-table-wrap" role="region" aria-label="风险台账表" tabIndex={0}>
          <Table className="risk-cross-table risk-cross-ledger-table">
            <CrossIssueColumns ledger showAction={showAction} />
            <TableHeader>
              <TableRow>
                <TableHead>楼栋</TableHead>
                <TableHead>月份</TableHead>
                <TableHead>标签</TableHead>
                <TableHead>类型</TableHead>
                <TableHead>问题</TableHead>
                <TableHead>问题提出人</TableHead>
                <TableHead>整改情况</TableHead>
                {showAction && <TableHead>操作</TableHead>}
              </TableRow>
            </TableHeader>
            <TableBody>
              {visibleIssues.length > 0 ? (
                visibleIssues.map(issue => <CrossRow key={issue.id} issue={issue} ledger showAction={showAction} onOpenDetail={onOpenDetail} onEdit={onEdit} />)
              ) : (
                <TableRow>
                  <TableCell colSpan={showAction ? 8 : 7} className="risk-cross-empty">
                    当前筛选条件下暂无风险台账记录
                  </TableCell>
                </TableRow>
              )}
            </TableBody>
          </Table>
        </div>
        <div className="risk-cross-ledger-pagination">
          <span aria-live="polite">共 {issues.length} 条 · 第 {currentPage} / {totalPages} 页</span>
          <div>
            <Button
              type="button"
              variant="outline"
              size="icon-xs"
              aria-label="上一页"
              disabled={currentPage === 1}
              onClick={() => setPage((current) => Math.max(1, current - 1))}
            >
              <ChevronLeft />
            </Button>
            {pageNumbers.map((pageNumber) => (
              <Button
                type="button"
                key={pageNumber}
                variant={pageNumber === currentPage ? 'default' : 'ghost'}
                size="icon-xs"
                aria-label={`第 ${pageNumber} 页`}
                aria-current={pageNumber === currentPage ? 'page' : undefined}
                onClick={() => setPage(pageNumber)}
              >
                {pageNumber}
              </Button>
            ))}
            <Button
              type="button"
              variant="outline"
              size="icon-xs"
              aria-label="下一页"
              disabled={currentPage === totalPages}
              onClick={() =>
                setPage((current) => Math.min(totalPages, current + 1))
              }
            >
              <ChevronRight />
            </Button>
            <span className="risk-page-size-static">8 条/页</span>
          </div>
        </div>
      </CardContent>
    </Card>
  );
}

export const CrossInspectionView = memo(function CrossInspectionView(props: CrossInspectionViewProps) {
  return (
    <section
      className="risk-cross-dashboard-body"
      aria-label="现场交叉互查互纠"
    >
      <CrossRectificationChart
        data={props.data}
        onOpenIssueList={props.onOpenIssueList}
      />
      <LegacyIssuePanel {...props} />
      <RiskLedgerPanel {...props} />
    </section>
  );
});
