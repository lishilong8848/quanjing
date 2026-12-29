import { memo, useMemo, useState } from 'react';
import { ArrowLeftRight } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { useIsMobile } from '@/hooks/use-mobile';
import { SelectFiltered, type BatchSelection } from './ThresholdBatch';
import type { ThresholdChangeIndex } from './ThresholdChangeBadge';
import { ThresholdCellBadges, type ThresholdRemarkControls } from './ThresholdRemark';
import { filteredBatchRecords, matchesQuery } from './batch-model';
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from '@/components/ui/tooltip';
import {
  NativeSelect,
  NativeSelectOption,
} from '@/components/ui/native-select';
import { WEAK_CURRENT_PROFESSION, type ThresholdRecord } from '@shared/threshold-management.interface';
import {
  buildThresholdMatrix,
  matrixSectionLabel,
  weakCurrentAlarmLevel,
  type MatrixRow,
  type MatrixColumn,
} from './matrix-model';

const PAGE_SIZE = 40;
const CAMPUS_BUILDINGS = ['A楼', 'B楼', 'C楼', 'D楼', 'E楼'];

function MatrixCell({
  batch,
  changesById,
  remarks,
  record,
  column,
  row,
  hidden,
  buildingStart,
  pending,
  onDetail,
}: {
  batch?: BatchSelection;
  changesById?: ThresholdChangeIndex;
  remarks?: ThresholdRemarkControls;
  record?: ThresholdRecord;
  column: MatrixColumn;
  row: MatrixRow;
  hidden: boolean;
  buildingStart: boolean;
  pending: Set<string>;
  onDetail: (record: ThresholdRecord) => void;
}) {
  const responsive = hidden ? 'matrix-hidden-mobile' : '';
  if (!record)
    return (
      <td
        className={`threshold-matrix-cell is-absent ${responsive}`}
        data-building={column.building}
        data-building-start={buildingStart || undefined}
      >
        <span className="sr-only">原表无此参数</span>
      </td>
    );
  const syncing = pending.has(record.id);
  const alarmLevel = record.profession === WEAK_CURRENT_PROFESSION ? weakCurrentAlarmLevel(record) : undefined;
  const empty = record.value === '' || record.value === '/';
  const label = [column.building, column.location, alarmLevel && row.section, alarmLevel, row.parameter].filter(Boolean).join(' · ');
  const longValue = record.value.length > 14 || record.value.includes('\n');
  const checked = batch?.selected.has(record.id);
  const blocked = batch && !checked ? batch.blocked(record) : '';
  const valueButton = (
    <button
      className={`threshold-cell-value ${alarmLevel ? 'has-alarm-level' : ''} ${/^-?[\d.,]+\s*%?$/.test(record.value.trim()) ? 'is-numeric' : ''}`}
      aria-label={`${batch ? '选择' : '查看'}${label}${blocked ? '，' + blocked : ''}`}
      role={batch ? 'checkbox' : undefined}
      aria-checked={checked}
      disabled={batch ? !!blocked : syncing}
      title={blocked || (longValue ? undefined : record.value || '空白')}
      onClick={() => batch ? batch.toggle([record]) : onDetail(record)}
    >
      {alarmLevel && <span className="threshold-alarm-level" data-level={alarmLevel}>{alarmLevel}</span>}
      <span>{record.value || (batch ? '空白' : '')}</span>
      {record.value !== '' &&
        record.value !== '/' &&
        record.unit &&
        !row.parameter.includes(record.unit) &&
        !record.value.includes(record.unit) && <small>{record.unit}</small>}
    </button>
  );
  return (
    <td
      className={`threshold-matrix-cell ${responsive} ${syncing ? 'is-syncing' : empty ? 'is-empty' : row.emphasizedIds.includes(record.id) ? 'is-different' : ''}`}
      data-building={column.building}
      data-building-start={buildingStart || undefined}
    >
      <div className="threshold-cell-body">
        {longValue ? (
          <Tooltip delayDuration={250}>
            <TooltipTrigger asChild>{valueButton}</TooltipTrigger>
            <TooltipContent className="threshold-value-tooltip" sideOffset={6}>
              {record.value}
            </TooltipContent>
          </Tooltip>
        ) : (
          valueButton
        )}
        {syncing && (
          <span className="threshold-sync" role="status">
            同步中
          </span>
        )}
      </div>
      <ThresholdCellBadges
        record={record}
        label={[column.building, column.location, row.section, alarmLevel, row.parameter].filter(Boolean).join(' · ')}
        changesById={changesById}
        remarks={remarks}
      />
    </td>
  );
}
export const ThresholdMatrix = memo(function ThresholdMatrix({
  batch,
  changesById,
  remarks,
  records,
  query,
  onlyDifferences,
  pending,
  onDetail,
  building,
}: {
  batch?: BatchSelection;
  changesById?: ThresholdChangeIndex;
  remarks?: ThresholdRemarkControls;
  records: ThresholdRecord[];
  building?: string;
  query: string;
  onlyDifferences: boolean;
  pending: Set<string>;
  onDetail: (record: ThresholdRecord) => void;
}) {
  const weakCurrent = records[0]?.profession === WEAK_CURRENT_PROFESSION;
  const parameterHeading = weakCurrent ? '收敛名称 / 告警类型' : '参数';
  const model = useMemo(
    () =>
      buildThresholdMatrix(records, building ? [building] : CAMPUS_BUILDINGS),
    [records, building],
  );
  const showColumnLabels = model.columns.some((column) => column.location);
  const rows = useMemo(
    () =>
      model.rows.filter(
        (row) =>
          (!onlyDifferences || row.different) &&
          (!query || Object.values(row.cells).some(record => matchesQuery(record, row, query))),
      ),
    [model, onlyDifferences, query],
  );
  const recordCount = useMemo(
    () => rows.reduce((total, row) => total + Object.keys(row.cells).length, 0),
    [rows],
  );
  const groups = useMemo(
    () =>
      [...new Set(model.columns.map((c) => c.building))].map((building) => ({
        building,
        columns: model.columns.filter((c) => c.building === building),
      })),
    [model],
  );
  const [mobileBuilding, setMobileBuilding] = useState('');
  const firstPopulatedColumn = model.columns.find((column) =>
    model.rows.some((row) => row.cells[column.key]),
  );
  const selectedMobile = groups.some((g) => g.building === mobileBuilding)
    ? mobileBuilding
    : firstPopulatedColumn?.building || groups[0]?.building || '';
  const [mobileColumn, setMobileColumn] = useState('');
  const mobileColumns =
    groups.find((g) => g.building === selectedMobile)?.columns || [];
  const selectedColumn =
    mobileColumns.find((c) => c.key === mobileColumn) || mobileColumns[0];
  const mobile = useIsMobile();
  const [page, setPage] = useState(1);
  const pages = Math.max(1, Math.ceil(rows.length / PAGE_SIZE));
  const current = Math.min(page, pages);
  const visible = rows.slice((current - 1) * PAGE_SIZE, current * PAGE_SIZE);
  return (
    <>
      <div className="threshold-matrix-mobile">
        <NativeSelect
          aria-label="手机楼栋"
          value={selectedMobile}
          onChange={(e) => setMobileBuilding(e.target.value)}
        >
          {groups.map((g) => (
            <NativeSelectOption key={g.building}>
              {g.building}
            </NativeSelectOption>
          ))}
        </NativeSelect>
        {mobileColumns.length > 1 && (
          <NativeSelect
            aria-label="手机位置或型号"
            value={selectedColumn?.key || ''}
            onChange={(e) => setMobileColumn(e.target.value)}
          >
            {mobileColumns.map((c) => (
              <NativeSelectOption key={c.key} value={c.key}>
                {c.location || '设定值'}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        )}
      </div>
      {batch && <SelectFiltered batch={batch} records={filteredBatchRecords(rows, query, mobile ? selectedColumn?.key : undefined)} />}
      {visible.length ? (
        <div
          className="threshold-matrix-scroll"
          tabIndex={0}
          role="region"
          aria-label="参数对照表"
        >
          <table
            className={`threshold-matrix-table ${model.columns.length > 7 ? 'is-dense' : ''}`}
          >
            <caption className="sr-only">各楼栋设备参数对照</caption>
            <thead className="matrix-desktop-head">
              <tr>
                <th
                  className="threshold-matrix-parameter"
                  rowSpan={showColumnLabels ? 2 : 1}
                  scope="col"
                >
                  {parameterHeading}
                </th>
                {groups.map((g) => (
                  <th
                    key={g.building}
                    colSpan={g.columns.length}
                    scope="colgroup"
                    data-building={g.building}
                  >
                    <span className="threshold-building-name">
                      {g.building}
                    </span>
                  </th>
                ))}
              </tr>
              {showColumnLabels && (
                <tr>
                  {model.columns.map((c, index) => (
                    <th
                      key={c.key}
                      scope="col"
                      title={c.location || '设定值'}
                      data-building-start={
                        index === 0 ||
                        model.columns[index - 1].building !== c.building ||
                        undefined
                      }
                    >
                      {c.location || '设定值'}
                    </th>
                  ))}
                </tr>
              )}
            </thead>
            <thead className="matrix-mobile-head">
              <tr>
                <th className="threshold-matrix-parameter" scope="col">
                  {parameterHeading}
                </th>
                <th scope="col">
                  {selectedMobile}
                  {selectedColumn?.location && (
                    <small>{selectedColumn.location}</small>
                  )}
                </th>
              </tr>
            </thead>
            <tbody>
              {visible.map((row, index) => (
                <MatrixRowView
                  batch={batch}
                  changesById={changesById}
                  remarks={remarks}
                  key={row.key}
                  row={row}
                  columns={model.columns}
                  showSection={
                    index === 0 ||
                    matrixSectionLabel(row) !==
                      matrixSectionLabel(visible[index - 1])
                  }
                  showParameter={
                    !weakCurrent || index === 0 || row.section !== visible[index - 1].section ||
                    row.parameter !== visible[index - 1].parameter
                  }
                  selectedMobileColumn={selectedColumn?.key || ''}
                  pending={pending}
                  onDetail={onDetail}
                />
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <div className="threshold-empty">
          <ArrowLeftRight size={28} />
          <strong>{onlyDifferences ? '暂无不同设定值' : '暂无匹配参数'}</strong>
        </div>
      )}
      <div className="threshold-pagination">
        <span>
          {rows.length} {weakCurrent ? '档告警规则' : '项参数'} · {recordCount} 个设定值
        </span>
        <Button
          variant="outline"
          size="sm"
          disabled={current <= 1}
          onClick={() => setPage(current - 1)}
        >
          上一页
        </Button>
        <span>
          {current} / {pages}
        </span>
        <Button
          variant="outline"
          size="sm"
          disabled={current >= pages}
          onClick={() => setPage(current + 1)}
        >
          下一页
        </Button>
      </div>
    </>
  );
});
function MatrixRowView({
  row,
  columns,
  showSection,
  showParameter,
  selectedMobileColumn,
  ...props
}: {
  row: MatrixRow;
  batch?: BatchSelection;
  changesById?: ThresholdChangeIndex;
  remarks?: ThresholdRemarkControls;
  columns: MatrixColumn[];
  showSection: boolean;
  showParameter: boolean;
  selectedMobileColumn: string;
  pending: Set<string>;
  onDetail: (r: ThresholdRecord) => void;
}) {
  return (
    <>
      {showSection && (
        <tr className="threshold-matrix-section">
          <th scope="row" className="threshold-matrix-parameter">
            <span>{matrixSectionLabel(row) || '设备参数'}</span>
          </th>
          {columns.map((c, index) => (
            <td
              key={c.key}
              data-building-start={
                index === 0 ||
                columns[index - 1].building !== c.building ||
                undefined
              }
              className={
                c.key === selectedMobileColumn ? '' : 'matrix-hidden-mobile'
              }
            />
          ))}
        </tr>
      )}
      <tr className="threshold-matrix-row">
        <th scope="row" className="threshold-matrix-parameter">
          <strong className={showParameter ? undefined : 'sr-only'}>
            {Object.values(row.cells)[0]?.profession === WEAK_CURRENT_PROFESSION
              ? row.section
              : row.parameter}
          </strong>
          {row.different && (
            <span className="threshold-difference-tag">差异</span>
          )}
        </th>
        {columns.map((c, index) => (
          <MatrixCell
            key={c.key}
            hidden={c.key !== selectedMobileColumn}
            buildingStart={
              index === 0 || columns[index - 1].building !== c.building
            }
            row={row}
            column={c}
            record={row.cells[c.key]}
            {...props}
          />
        ))}
      </tr>
    </>
  );
}
