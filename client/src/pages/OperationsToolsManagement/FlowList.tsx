import { useEffect, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { ChevronRight, ClipboardCheck, Wrench } from 'lucide-react';
import type { OperationsToolFlow } from '@shared/operations-tools.interface';
import { flowToolName } from './model';

export function FlowList({
  flows,
  toolNames,
  onSelect,
}: {
  flows: OperationsToolFlow[];
  toolNames: ReadonlyMap<string, string>;
  onSelect: (id: string) => void;
}) {
  const [page, setPage] = useState(1);
  const pages = Math.max(1, Math.ceil(flows.length / 20)),
    current = Math.min(page, pages);
  useEffect(() => setPage(page => Math.min(page, pages)), [pages]);
  if (!flows.length) return <p className="tools-empty">暂无匹配记录</p>;
  return (
    <>
      <ul className="tools-flow-list">
        {flows.slice((current - 1) * 20, current * 20).map((flow) => {
          const Icon = flow.kind === 'inspection' ? ClipboardCheck : Wrench;
          const date = flow.actualDate || flow.date;
          return (
            <li key={`${flow.kind}:${flow.id}`}>
              <button
                type="button"
                className="tools-flow-row"
                onClick={() => onSelect(flow.id)}
              >
                <span className="tools-flow-icon">
                  <Icon aria-hidden="true" />
                </span>
                <span className="tools-flow-name">
                  <strong>{flowToolName(flow, toolNames)}</strong>
                  <small>
                    {flow.recordType || '办理类型未填写'} ·{' '}
                    {flow.building || '关联楼栋'}
                  </small>
                </span>
                <span className="tools-flow-date">
                  {date ? (
                    <>
                      <time dateTime={date}>{date}</time>
                      <small>{flow.actualDate ? '实际日期' : '计划日期'}</small>
                    </>
                  ) : (
                    '日期未维护'
                  )}
                </span>
                <Badge
                  variant="outline"
                  className={
                    ['已归还', '检修完成', '报废完成', '完成', '通过'].includes(
                      flow.status,
                    )
                      ? 'tools-status-success'
                      : ['退回', '已终止', '检修转报废'].includes(flow.status)
                        ? 'tools-status-danger'
                        : ['待完善', '未登记进度'].includes(flow.status)
                          ? 'tools-status-warning'
                          : 'tools-status-info'
                  }
                >
                  {flow.status || '未登记进度'}
                </Badge>
                <ChevronRight className="tools-flow-arrow" aria-hidden="true" />
              </button>
            </li>
          );
        })}
      </ul>
      <nav className="tools-pagination" aria-label="送检维护记录分页">
        <span>共 {flows.length} 单</span>
        <Button
          variant="outline"
          size="sm"
          disabled={current === 1}
          onClick={() => setPage(current - 1)}
        >
          上一页
        </Button>
        <span aria-live="polite">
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
      </nav>
    </>
  );
}
