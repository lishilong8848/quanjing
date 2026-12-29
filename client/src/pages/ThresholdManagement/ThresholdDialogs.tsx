import {
  Dialog,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogFooter,
} from '@/components/ui/dialog';
import { ThresholdDialogContent as DialogContent } from './ThresholdDialogContent';
import { Button } from '@/components/ui/button';
import { WEAK_CURRENT_PROFESSION, type ThresholdRecord } from '@shared/threshold-management.interface';
import { weakCurrentAlarmLevel, weakCurrentAlertType } from './matrix-model';
import { thresholdRemarkText, type ThresholdRemarkControls } from './ThresholdRemark';

export function ThresholdDetail({
  record,
  remarks,
  onClose,
  onEdit,
  onHistory,
  onDelete,
  syncing,
  editLabel = '申请调整',
}: {
  record: ThresholdRecord | undefined;
  remarks?: ThresholdRemarkControls;
  onClose: () => void;
  onEdit?: (record: ThresholdRecord) => void;
  onHistory?: (record: ThresholdRecord) => void;
  onDelete?: (record: ThresholdRecord) => void;
  syncing: boolean;
  editLabel?: string;
}) {
  const remark = record && remarks?.byId.get(record.id);
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent className="threshold-dialog">
        <DialogHeader>
          <DialogTitle>{record?.parameter || '阈值详情'}</DialogTitle>
          <DialogDescription className="sr-only">
            设备参数详情与原表记录
          </DialogDescription>
        </DialogHeader>
        {record ? (
          <>
            <div className="threshold-detail-value">
              <strong>{record.value}</strong>
              {record.value !== '' &&
                record.value !== '/' &&
                record.unit &&
                !record.value.includes(record.unit) && (
                  <span>{record.unit}</span>
                )}
            </div>
            <dl className="threshold-detail-grid">
              {[
                ['专业', record.profession],
                ['设备', record.device],
                ['楼栋', record.building || '待核对'],
                ['位置', record.location],
                ['设备型号', record.model],
                ['品牌', record.brand],
                ...(record.profession === WEAK_CURRENT_PROFESSION ? [
                  ['收敛名称', record.parameter],
                  ['告警类型', weakCurrentAlertType(record.section)],
                  ['告警等级', weakCurrentAlarmLevel(record)],
                  ['触发与恢复条件', record.value],
                ] : [['参数分组', record.section], ['参数类型', record.kind]]),
                ['运行范围', record.range],
                ['告警使能', record.enabled],
                ['备注', remark?.text ?? record.note],
                ...(remark && record.note ? [['原表备注', record.note]] : []),
                [
                  '原表',
                  record.source
                    ? `${record.source.sheet} · ${record.source.cell}`
                    : '—',
                ],
                ['原始值', record.source?.originalValue || '—'],
              ].map(([label, value]) => (
                <div key={label}>
                  <dt>{label}</dt>
                  <dd>{value || '—'}</dd>
                </div>
              ))}
            </dl>
            <DialogFooter className="threshold-detail-actions">
              {remarks?.canEdit(record) && (
                <Button variant="outline" onClick={() => remarks.open(record)}>
                  {thresholdRemarkText(record, remark) ? '修改备注' : '添加备注'}
                </Button>
              )}
              {onHistory && <Button variant="outline" onClick={() => onHistory(record)}>此项调整记录</Button>}
              {onDelete && (
                <Button
                  variant="outline"
                  className="threshold-delete"
                  disabled={syncing}
                  onClick={() => onDelete(record)}
                >
                  删除
                </Button>
              )}
              {syncing && (
                <span className="threshold-sync" role="status">
                  同步中
                </span>
              )}
              {onEdit && <Button disabled={syncing} onClick={() => onEdit(record)}>
                {editLabel}
              </Button>}
            </DialogFooter>
          </>
        ) : (
          <p role="status">该阈值已删除</p>
        )}
      </DialogContent>
    </Dialog>
  );
}
