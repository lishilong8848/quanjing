import { ArrowRight, History, X } from 'lucide-react';
import { PopoverArrow, PopoverClose } from '@radix-ui/react-popover';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import type { ThresholdValueChange } from '@shared/threshold-management.interface';

export type ThresholdChangeIndex = ReadonlyMap<string, readonly ThresholdValueChange[]>;

const shanghaiTime = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai',
  year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});

function formatChangeTime(value: string) {
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) ? shanghaiTime.format(timestamp) : '时间未知';
}

export function ThresholdChangeBadge({
  label,
  changes,
  hasRemark,
}: {
  label: string;
  changes?: readonly ThresholdValueChange[];
  hasRemark?: boolean;
}) {
  if (!changes?.length) return null;
  const title = `查看${label}调整记录，共${changes.length}条`;
  return (
    <Popover>
      <PopoverTrigger asChild>
        <button type="button" className="threshold-history-trigger" aria-label={title} title={hasRemark ? undefined : title}>
          <span aria-hidden="true">{changes.length}</span>
        </button>
      </PopoverTrigger>
      <PopoverContent
        className="threshold-cell-history"
        aria-label={`${label}调整记录`}
        align="end"
        alignOffset={32}
        sideOffset={12}
        collisionPadding={12}
        arrowPadding={16}
        hideWhenDetached
      >
        <PopoverArrow className="threshold-history-arrow" width={16} height={8} />
        <div className="threshold-history-title">
          <History size={18} aria-hidden="true" />
          <strong>调整记录</strong>
          <span>{changes.length} 条</span>
          <PopoverClose aria-label="关闭调整记录">
            <X size={16} aria-hidden="true" />
          </PopoverClose>
        </div>
        <div className="threshold-history-target">{label}</div>
        <ol className="threshold-history-entries">
          {changes.map(change => (
            <li key={change.id}>
              <div className="threshold-history-meta">
                <time dateTime={change.changedAt}>{formatChangeTime(change.changedAt)}</time>
                <span>{change.operator}</span>
              </div>
              <div className="threshold-history-values">
                <span>{change.previousValue || '空白'}</span>
                <ArrowRight size={15} aria-label="调整为" />
                <strong>{change.value || '空白'}</strong>
              </div>
              <p>{change.reason || '直接编辑'}</p>
            </li>
          ))}
        </ol>
      </PopoverContent>
    </Popover>
  );
}
