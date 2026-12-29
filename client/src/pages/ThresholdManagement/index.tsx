import {
  lazy,
  Suspense,
  useCallback,
  useDeferredValue,
  useEffect,
  useMemo,
  useState,
} from 'react';
import { Search, SlidersHorizontal, Zap, Fan, Network } from 'lucide-react';
import { toast } from 'sonner';
import { canAccessPage } from '@/access/access-policy';
import { useAccess } from '@/access/AccessProvider';
import { canUsePageAction } from '../business-action-access';
import { alarmReadScope } from '../alarm-read-access';
import { createBusinessPermissionEvaluator, decideBusinessPermission, isSignedInBusinessPrincipal } from '@shared/business-permissions';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import {
  NativeSelect,
  NativeSelectOption,
} from '@/components/ui/native-select';
import { Input } from '@/components/ui/input';
import {
  THRESHOLD_KINDS,
  WEAK_CURRENT_PROFESSION,
  type ThresholdRecord,
  type ThresholdRemark,
} from '@shared/threshold-management.interface';
import { ThresholdHeader } from './ThresholdHeader';
import { ThresholdDirectEdit } from './ThresholdForm';
import { useThresholds } from './use-thresholds';
import { needsThresholdReview, ThresholdList } from './ThresholdList';
import {
  ThresholdDeviceRail,
  thresholdDeviceIcon,
} from './ThresholdDeviceRail';
import { ThresholdMatrix } from './ThresholdMatrix';
import { ThresholdRemarkDialog, type ThresholdRemarkControls } from './ThresholdRemark';
import { weakCurrentAlertType, weakCurrentConvergenceRules } from './matrix-model';
import { buildThresholdComparisonGroups } from './comparison-groups';
import { THRESHOLD_BATCH_LIMIT } from '@shared/threshold-adjustment.interface';
import { BatchForm, type BatchSelection } from './ThresholdBatch';
import './styles.css';

import { useThresholdAdjustments } from './use-threshold-adjustments';
import { indexThresholdChanges } from './adjustment-history';
import {
  ThresholdAdjustmentForm,
  ThresholdAdjustmentHistory,
} from './ThresholdAdjustment';

const ThresholdDetail = lazy(() =>
  import('./ThresholdDialogs').then((module) => ({
    default: module.ThresholdDetail,
  })),
);

export default function ThresholdManagement() {
  const access = useAccess();
  const { role, pagePaths } = access;
  if (access.isLoading) return <p role="status">正在核对页面权限…</p>;
  if (!canAccessPage(role, '/threshold-management', pagePaths) || !canUsePageAction(access, 'thresholds', 'read', true))
    return (
      <p role="alert" className="p-6">
        当前账号无阈值管理权限
      </p>
    );
  const identity = alarmReadScope(access);
  return (
    <ThresholdPage
      key={identity}
      identity={identity}
      canDelegate={role === 'admin'}
    />
  );
}
export function ThresholdPage({
  identity,
  canDelegate,
}: {
  identity: string;
  canDelegate: boolean;
}) {
  const access = useAccess();
  const { readOnlyPage } = access;
  const canCreate = canUsePageAction(access, 'thresholds', 'create', !readOnlyPage);
  const canUpdate = canUsePageAction(access, 'thresholds', 'update', !readOnlyPage);
  const canDirectEdit = access.role === 'admin' && canUpdate && !readOnlyPage;
  const canRefresh = canUsePageAction(access, 'thresholds', 'refresh', !readOnlyPage);
  const data = useThresholds(identity);
  const canReadHistory = canUsePageAction(access, 'thresholds', 'read', !readOnlyPage);
  const adjustments = useThresholdAdjustments(
    identity,
    data.acceptAdjustment,
    canReadHistory && (data.status === 'loading' || Boolean(data.snapshot)),
    canCreate,
  );
  const changesById = useMemo(
    () => canReadHistory ? indexThresholdChanges(adjustments.records, data.snapshot?.directChanges) : undefined,
    [canReadHistory, adjustments.records, data.snapshot?.directChanges],
  );
  const [adjusting, setAdjusting] = useState<ThresholdRecord | null>(null);
  const [selected, setSelected] = useState<Map<string, ThresholdRecord> | null>(null);
  const [reviewBatch, setReviewBatch] = useState(false);
  const [editing, setEditing] = useState<ThresholdRecord | null>(null);
  const [historyScope, setHistoryScope] = useState<string | null>(null);
  const [profession, setProfession] = useState('电气');
  const [building, setBuilding] = useState('');
  const [device, setDevice] = useState('电气关键设备参数表');
  const [kind, setKind] = useState('');
  const [convergence, setConvergence] = useState('');
  const [search, setSearch] = useState('');
  const query = useDeferredValue(search.trim().toLowerCase());
  const [onlyDifferences, setOnlyDifferences] = useState(false);
  const [comparisonKey, setComparisonKey] = useState('');
  const [detail, setDetail] = useState<string | null>(null);
  const [remarkTarget, setRemarkTarget] = useState<{ record: ThresholdRecord; remark?: ThresholdRemark } | null>(null);
  const [announcement, setAnnouncement] = useState('');
  const remarks = useMemo<ThresholdRemarkControls>(() => {
    const decide = createBusinessPermissionEvaluator(access);
    const editable = canUpdate && !readOnlyPage && isSignedInBusinessPrincipal(access);
    return {
      byId: data.remarks,
      canEdit: record => editable && decide({
        module: 'thresholds', action: 'update', building: record.building, specialty: record.profession,
      }).allowed,
      open: record => {
        setDetail(null);
        setRemarkTarget({ record, remark: data.remarks.get(record.id) });
      },
    };
  }, [access, canUpdate, readOnlyPage, data.remarks]);
  useEffect(() => {
    if (data.status === 'denied') {
      setEditing(null);
      setSelected(null);
      setReviewBatch(false);
      setAdjusting(null);
      setDetail(null);
      setRemarkTarget(null);
      setHistoryScope(null);
      setBuilding('');
      setConvergence('');
      setKind('');
      setSearch('');
      setComparisonKey('');
      setOnlyDifferences(false);
    }
  }, [data.status]);
  const professions = useMemo(
    () => [
      ...new Set(['电气', '暖通', WEAK_CURRENT_PROFESSION, ...data.records.map((r) => r.profession)]),
    ],
    [data.records],
  );
  const professionRecords = useMemo(
    () => data.records.filter((r) => r.profession === profession),
    [data.records, profession],
  );
  const devices = useMemo(
    () => [...new Set(professionRecords.map((r) => r.device))],
    [professionRecords],
  );
  const activeDevice = devices.includes(device) ? device : devices[0] || '';
  const DeviceIcon = thresholdDeviceIcon(activeDevice);
  const comparisonGroups = useMemo(
    () => buildThresholdComparisonGroups(professionRecords.filter((r) => r.device === activeDevice)),
    [professionRecords, activeDevice],
  );
  const activeComparison =
    comparisonGroups.find((group) => group.key === comparisonKey) ||
    comparisonGroups[0];
  const weakCurrent = profession === WEAK_CURRENT_PROFESSION;
  const buildingOptions = useMemo(
    () => [...new Set(activeComparison?.records.map((r) => r.building || '待核对'))],
    [activeComparison],
  );
  const selectedBuilding = buildingOptions.includes(building) ? building : '';
  const buildingRecords = useMemo(
    () => (activeComparison?.records ?? []).filter((r) => !selectedBuilding || (r.building || '待核对') === selectedBuilding),
    [activeComparison, selectedBuilding],
  );
  const weakRules = useMemo(
    () => weakCurrent ? weakCurrentConvergenceRules(buildingRecords, convergence) : null,
    [buildingRecords, weakCurrent, convergence],
  );
  const selectedName = weakRules?.selectedName ?? '';
  const filterOptions = weakRules?.alertTypes ?? THRESHOLD_KINDS;
  const selectedKind = weakRules && kind !== 'review' && !weakRules.alertTypes.some((type) => `alert:${type}` === kind) ? '' : kind;
  useEffect(() => {
    if (building !== selectedBuilding) setBuilding(selectedBuilding);
    if (convergence !== selectedName) setConvergence(selectedName);
    if (kind !== selectedKind) setKind(selectedKind);
  }, [building, selectedBuilding, convergence, selectedName, kind, selectedKind]);
  const scoped = useMemo(
    () =>
      (weakRules?.matches ?? buildingRecords).filter(
        (r) =>
          !selectedKind ||
          (selectedKind === 'review' ? needsThresholdReview(r) : weakCurrent ? `alert:${weakCurrentAlertType(r.section)}` === selectedKind : r.kind === selectedKind),
      ),
    [weakRules, buildingRecords, selectedKind, weakCurrent],
  );
  const pending = useMemo(
    () =>
      new Set([
        ...Object.keys(data.overlay),
        ...data.syncJobs.map((job) => job.id),
      ]),
    [data.overlay, data.syncJobs],
  );
  const openDetail = useCallback(
    (record: ThresholdRecord) => setDetail(record.id),
    [],
  );
  const { inApproval, approvalCount } = useMemo(() => {
    const inApproval = new Set<string>();
    let approvalCount = 0;
    for (const item of adjustments.records) {
      if (['completed', 'rejected', 'conflict'].includes(item.state)) continue;
      inApproval.add(item.before.id);
      approvalCount++;
    }
    return { inApproval, approvalCount };
  }, [adjustments.records]);
  const batchAllowed = canCreate && !readOnlyPage;
  const selecting = selected !== null;
  const current = useMemo(() => selecting ? new Map(data.records.map(r => [r.id, r])) : null, [selecting, data.records]);
  // One permission check per building and specialty, scoped to this render's access and staff snapshot.
  const batchScopes = new Map<string, string>();
  function scopeError(record: ThresholdRecord) {
    if (!record.building) return '缺少楼栋，无法匹配审批人';
    if (access.effectiveAuthorization && !decideBusinessPermission(access, {
      module: 'thresholds', action: 'create', building: record.building, specialty: record.profession,
    }).allowed) return '没有该楼栋或专业的申请权限';
    if (!canDelegate && adjustments.context.applicant && !adjustments.context.engineers.some(person =>
      person.openId === adjustments.context.applicant?.openId && person.profession === record.profession &&
      person.buildings.includes(record.building))) return '仅对应楼栋和专业的工程师可申请';
    return '';
  }
  const batch: BatchSelection | undefined = batchAllowed && selected ? {
    selected,
    blocked: record => {
      if (pending.has(record.id)) return '正在同步';
      if (inApproval.has(record.id)) return '已有未完成申请';
      if (current?.get(record.id)?.version !== record.version) return '原值已变化，请移除后重新选择';
      const key = JSON.stringify([record.building, record.profession]);
      if (!batchScopes.has(key)) batchScopes.set(key, scopeError(record));
      return batchScopes.get(key)!;
    },
    toggle: records => {
      const next = new Map(selected);
      const remove = records.every(record => next.has(record.id));
      for (const record of records) {
        if (remove) next.delete(record.id);
        else if (!next.has(record.id)) next.set(record.id, record);
      }
      if (next.size > THRESHOLD_BATCH_LIMIT) {
        toast.error(`每批最多 ${THRESHOLD_BATCH_LIMIT} 项，请缩小筛选范围或分批选择`);
        return;
      }
      setSelected(next);
    },
  } : undefined;
  const openEdit = useCallback(
    (record: ThresholdRecord) => {
      if (canDirectEdit) {
        if (pending.has(record.id)) {
          toast.message('这条阈值还有同步任务，请完成同步后再编辑');
          return;
        }
        setDetail(null);
        setEditing(record);
        return;
      }
      if (!canCreate || (access.effectiveAuthorization && !decideBusinessPermission(access, { module: 'thresholds', action: 'create', building: record.building, specialty: record.profession }).allowed)) return;
      setDetail(null);
      if (inApproval.has(record.id)) {
        setHistoryScope(record.id);
        return;
      }
      setAdjusting(record);
    },
    [inApproval, canCreate, canDirectEdit, pending, access],
  );
  const selectBuilding = useCallback((value: string) => {
    setBuilding(value);
  }, []);
  const selectDevice = useCallback((value: string) => {
    setComparisonKey('');
    setConvergence('');
    setDevice(value);
    setBuilding('');
    setSearch('');
    setKind('');
    setOnlyDifferences(false);
  }, []);
  const available = Boolean(data.snapshot);
  if (data.status === 'denied') return <div role="alert" className="threshold-error">
    {data.error}<Button disabled={data.refreshing} onClick={() => void data.refresh()}>重新读取</Button>
  </div>;
  return (
    <div className="threshold-page">
      {(data.syncJobs.length > 0 || data.syncError || data.sourceError) && (
        <div
          role="status"
          className="flex flex-wrap items-center gap-3 rounded-lg border border-border bg-card px-4 py-3 text-sm"
        >
          {data.syncJobs.length > 0 && (
            <span>
              {data.syncJobs.filter((job) => job.sync?.state === 'pending')
                .length > 0
                ? `${data.syncJobs.filter((job) => job.sync?.state === 'pending').length} 项同步中`
                : '同步未完成'}
            </span>
          )}
          {data.syncJobs
            .filter((job) => job.sync?.state === 'error')
            .map((job) => (
              <span
                key={job.clientMutationId}
                className="flex items-center gap-2"
              >
                <span className="text-destructive">
                  {job.record?.parameter || '删除阈值'}：{job.sync?.error}
                </span>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={!canUpdate}
                  onClick={() => { if (canUpdate) void data.retrySync(job.clientMutationId); }}
                >
                  重试同步
                </Button>
                {job.sync?.error?.startsWith('多维表记录已') && (
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={!canUpdate}
                    onClick={() => { if (canUpdate) void data.acceptCloud(job); }}
                  >
                    采用云端
                  </Button>
                )}
              </span>
            ))}
          {data.syncError && (
            <span className="text-destructive">{data.syncError}</span>
          )}
          {data.sourceError && (
            <span className="text-destructive">{data.sourceError}</span>
          )}
        </div>
      )}
      <ThresholdHeader
        updatedAt={
          data.snapshot?.updatedAt
            ? new Date(data.snapshot.updatedAt).toLocaleString('zh-CN', {
                hour12: false,
              })
            : '—'
        }
        refreshing={data.refreshing}
        refreshDisabled={pending.size > 0}
        onRefresh={() => void data.refresh(canRefresh)}
      >
        {canReadHistory && available && <Button className="threshold-add" onClick={() => setHistoryScope('all')}>
          调整记录
          {approvalCount > 0 && <span>{approvalCount}</span>}
        </Button>}
      </ThresholdHeader>
      <main className="threshold-main">
        <div role="status" aria-live="polite" className="sr-only">
          {announcement}
        </div>
        {data.error && (
          <div role="alert" className="threshold-error">
            <span>
              {data.error}
              {available ? '。当前展示最近一次成功读取的数据' : ''}
            </span>
            <Button
              size="sm"
              variant="outline"
              disabled={data.refreshing || pending.size > 0}
              onClick={() => void data.refresh()}
            >
              重试读取
            </Button>
          </div>
        )}
        {!available && data.status === 'loading' ? (
          <div className="threshold-loading" role="status">
            正在读取阈值…
          </div>
        ) : available ? (
          <>
            <div className="threshold-workspace">
              <ThresholdDeviceRail
                records={professionRecords}
                selected={activeDevice}
                onSelect={selectDevice}
                professionSwitch={
                  <nav className="threshold-professions" aria-label="专业">
                    {professions.map((value) => {
                      const ProfessionIcon =
                        value === '电气'
                          ? Zap
                          : value === '暖通'
                            ? Fan
                            : value === '弱电'
                              ? Network
                              : SlidersHorizontal;
                      return (
                        <button
                          key={value}
                          aria-pressed={profession === value}
                          className={profession === value ? 'is-selected' : ''}
                          onClick={() => {
                            setProfession(value);
                            setComparisonKey('');
                            setConvergence('');
                            setDevice('');
                            setKind('');
                            setBuilding('');
                            setSearch('');
                            setOnlyDifferences(false);
                          }}
                        >
                          <ProfessionIcon size={16} />
                          {value}
                        </button>
                      );
                    })}
                  </nav>
                }
              />
              <Card className="threshold-card threshold-records threshold-sheet">
                <CardHeader data-slot="card-header">
                  <div className="threshold-section-heading">
                    <CardTitle data-slot="card-title">
                      <DeviceIcon size={18} />
                      {activeDevice || profession}
                    </CardTitle>
                    <span className="threshold-count">
                      {scoped.length.toLocaleString()} 个设定值
                    </span>
                    {pending.size > 0 && (
                      <span role="status" className="threshold-sync">
                        {pending.size} 项同步中
                      </span>
                    )}
                    {batchAllowed && (
                      <div className="threshold-batch-actions">
                        {batch ? (
                          <>
                            <Button size="sm" variant="outline" onClick={() => setSelected(null)}>退出批量</Button>
                            <Button size="sm" disabled={!batch.selected.size} onClick={() => setReviewBatch(true)}>
                              填写调整（{batch.selected.size}）
                            </Button>
                          </>
                        ) : (
                          <Button size="sm" variant="outline" disabled={!scoped.length} onClick={() => setSelected(new Map())}>
                            批量调整
                          </Button>
                        )}
                      </div>
                    )}
                  </div>
                  {comparisonGroups.length > 1 && (
                    <nav
                      className="threshold-comparison-groups"
                      aria-label="品牌与型号清单"
                    >
                      {comparisonGroups.map((group) => (
                        <button
                          key={group.key}
                          type="button"
                          aria-pressed={group.key === activeComparison?.key}
                          title={`${group.label} · ${group.buildings.join('、')} · ${group.records.length}个设定值`}
                          onClick={() => {
                            setComparisonKey(group.key);
                            setConvergence('');
                            setKind('');
                            setBuilding('');
                            setOnlyDifferences(false);
                          }}
                        >
                          <span>{group.label}</span>
                          <small>{group.records.length}</small>
                        </button>
                      ))}
                    </nav>
                  )}
                  <div className={`threshold-filters${weakCurrent ? ' is-weak-current' : ''}`}>
                    <label className="threshold-search">
                      <Search size={16} />
                      <Input
                        aria-label="搜索设备、参数、位置或设定值"
                        placeholder="搜索设备、参数、位置或设定值"
                        value={search}
                        onChange={(event) => {
                          setSearch(event.target.value);
                        }}
                      />
                    </label>
                    <NativeSelect
                      aria-label="楼栋筛选"
                      value={selectedBuilding}
                      onChange={(event) => {
                        selectBuilding(event.target.value);
                      }}
                    >
                      <NativeSelectOption value="">全部楼栋</NativeSelectOption>
                      {buildingOptions.map((value) => (
                        <NativeSelectOption key={value}>
                          {value}
                        </NativeSelectOption>
                      ))}
                    </NativeSelect>
                    {weakCurrent && (
                      <NativeSelect
                        aria-label="收敛名称筛选"
                        value={selectedName}
                        onChange={(event) => {
                          setConvergence(event.target.value);
                          setKind('');
                        }}
                      >
                        <NativeSelectOption value="">全部收敛名称</NativeSelectOption>
                        {weakRules?.names.map((name) => (
                          <NativeSelectOption key={name} value={name}>{name}</NativeSelectOption>
                        ))}
                      </NativeSelect>
                    )}
                    <NativeSelect
                      aria-label={weakCurrent ? '告警类型筛选' : '参数类型筛选'}
                      value={selectedKind}
                      onChange={(event) => {
                        setKind(event.target.value);
                      }}
                    >
                      <NativeSelectOption value="">{weakCurrent ? '全部告警类型' : '全部类型'}</NativeSelectOption>
                      {filterOptions.map((value) => (
                        <NativeSelectOption key={value} value={weakCurrent ? `alert:${value}` : value}>
                          {value}
                        </NativeSelectOption>
                      ))}
                      <NativeSelectOption value="review">
                        全部待核对
                      </NativeSelectOption>
                    </NativeSelect>
                    <label className="threshold-difference-switch">
                      <input
                        type="checkbox"
                        checked={onlyDifferences}
                        onChange={(event) =>
                          setOnlyDifferences(event.target.checked)
                        }
                      />
                      仅差异
                    </label>
                  </div>
                </CardHeader>
                <CardContent data-slot="card-content">
                  {scoped.length ? (
                    !weakCurrent && activeComparison?.records.every(
                      (record) => !record.building,
                    ) ? (
                      <div className="threshold-matrix-scroll">
                        <ThresholdList
                          batch={batch}
                          changesById={changesById}
                          remarks={remarks}
                          records={scoped.filter(
                            (record) =>
                              !query ||
                              [record.parameter, record.value, record.note]
                                .join(' ')
                                .toLowerCase()
                                .includes(query),
                          )}
                          pending={pending}
                          canDelete={false}
                          onDetail={openDetail}
                          onEdit={canDirectEdit || canCreate ? openEdit : undefined}
                          editLabel={canDirectEdit ? '编辑阈值' : undefined}
                          onDelete={() => undefined}
                        />
                      </div>
                    ) : (
                      <ThresholdMatrix
                        batch={batch}
                        changesById={changesById}
                        remarks={remarks}
                        key={`${activeDevice}:${activeComparison?.key}:${query}:${kind}:${building}:${onlyDifferences}`}
                        records={scoped}
                        building={selectedBuilding}
                        query={query}
                        onlyDifferences={onlyDifferences}
                        pending={pending}
                        onDetail={weakCurrent ? openDetail : canDirectEdit || canCreate ? openEdit : openDetail}
                      />
                    )
                  ) : (
                    <div className="threshold-empty">
                      <SlidersHorizontal size={32} />
                      <strong>
                        {professionRecords.length
                          ? '暂无匹配阈值'
                          : `${profession}暂无阈值`}
                      </strong>
                    </div>
                  )}
                </CardContent>
              </Card>
            </div>
          </>
        ) : null}
      </main>
      <Suspense
        fallback={
          <div className="threshold-loading" role="status">
            正在打开…
          </div>
        }
      >
        {detail && (
          <ThresholdDetail
            record={data.records.find((r) => r.id === detail)}
            remarks={remarks}
            onClose={() => setDetail(null)}
            onEdit={canDirectEdit || canCreate ? openEdit : undefined}
            onHistory={canReadHistory ? (record) => { setDetail(null); setHistoryScope(record.id); } : undefined}
            syncing={pending.has(detail)}
            editLabel={canDirectEdit ? '编辑阈值' : undefined}
          />
        )}
      </Suspense>
      {remarkTarget && (
        <ThresholdRemarkDialog
          record={remarkTarget.record}
          remark={remarkTarget.remark}
          editable={remarks.canEdit(remarkTarget.record)}
          onClose={() => setRemarkTarget(null)}
          onSave={async command => {
            await data.saveRemark(command);
            toast.success('备注已保存');
          }}
        />
      )}
      {editing && (
        <ThresholdDirectEdit
          key={editing.id}
          record={editing}
          submit={data.submit}
          onClose={() => setEditing(null)}
          onSaved={(result) => {
            setEditing(null);
            const text = result.operation === 'delete' ? '阈值已删除' : '阈值已保存';
            const message = result.sync?.state === 'pending' ? `${text}，正在同步飞书` : text;
            setAnnouncement(message);
            toast.success(message);
          }}
        />
      )}
      {reviewBatch && batch && (
        <BatchForm
          batch={batch}
          context={adjustments.context}
          canDelegate={canDelegate}
          onRefresh={() => void adjustments.refreshContext()}
          onClose={() => setReviewBatch(false)}
          onSubmit={async input => {
            const result = await adjustments.submitBatch(input);
            const message = `已受理 ${result.items.length} 项调整，原阈值保持不变`;
            setSelected(null);
            setReviewBatch(false);
            setAnnouncement(message);
            toast.success(message);
          }}
        />
      )}
      {adjusting && (
        <ThresholdAdjustmentForm
          record={adjusting}
          context={adjustments.context}
          canDelegate={canDelegate}
          onRefreshContext={() => void adjustments.refreshContext()}
          onClose={() => setAdjusting(null)}
          onSubmit={async (input) => {
            if (!canCreate || (access.effectiveAuthorization && !decideBusinessPermission(access, { module: 'thresholds', action: 'create', building: adjusting.building, specialty: adjusting.profession }).allowed)) throw new Error('当前权限不能提交该阈值调整');
            setAnnouncement('正在提交调整申请');
            const receipt = await adjustments.submit(input);
            setAnnouncement('调整申请已受理，原阈值保持不变');
            toast.message('调整申请已受理');
            return receipt;
          }}
        />
      )}
      {historyScope && canReadHistory && (
        <ThresholdAdjustmentHistory
          records={historyScope === 'all' ? adjustments.records : adjustments.records.filter((item) => item.before.id === historyScope)}
          error={adjustments.error}
          onClose={() => setHistoryScope(null)}
          onRetry={(id) => { if (canUpdate) void adjustments.retry(id); }}
          canRetry={(item) => canUpdate && (!access.effectiveAuthorization || decideBusinessPermission(access, { module: 'thresholds', action: 'update', building: item.before.building, specialty: item.before.profession }).allowed)}
        />
      )}
    </div>
  );
}
