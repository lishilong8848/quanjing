import { memo, useEffect, useState } from 'react';
import { ChevronLeft, ChevronRight, Wrench } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import type { OperationsTool } from '@shared/operations-tools.interface';
import { daysRemaining, dueLabel } from './model';

function ToolIdentity({
  tool,
  onSelect,
}: {
  tool: OperationsTool;
  onSelect: (id: string) => void;
}) {
  const model = [tool.code, tool.model || '型号未维护']
    .filter(Boolean)
    .join(' · ');
  return (
    <div className="flex min-w-0 items-center gap-2.5">
      <span className="grid size-9 shrink-0 place-items-center rounded-lg border border-[var(--tools-border)] bg-[var(--tools-blue-soft)] text-[var(--tools-blue)]">
        <Wrench className="size-4" aria-hidden="true" />
      </span>
      <div className="min-w-0">
        <button
          type="button"
          className="block max-w-full cursor-pointer truncate text-left font-semibold text-[var(--tools-blue)] hover:underline md:text-[var(--tools-text)] md:hover:text-[var(--tools-blue)]"
          title={tool.name}
          onClick={() => onSelect(tool.id)}
        >
          {tool.name}
        </button>
        <span
          className="mt-0.5 block truncate text-xs text-slate-500"
          title={model}
        >
          {model}
        </span>
      </div>
    </div>
  );
}

function ToolStatus({ tool }: { tool: OperationsTool }) {
  const status = tool.scrapStatus || tool.conclusion || '待检查';
  const tone =
    tool.scrapStatus || tool.conclusion === '不合格'
      ? 'tools-status-danger'
      : tool.conclusion === '合格'
        ? 'tools-status-success'
        : 'tools-status-warning';
  return (
    <Badge
      variant="outline"
      className={`${tone} max-w-full px-1.5`}
      title={status}
    >
      <span className="truncate">{status}</span>
    </Badge>
  );
}

function ToolQuantity({ tool }: { tool: OperationsTool }) {
  if (tool.quantity === null)
    return <span className="text-xs text-slate-500">未维护</span>;
  return (
    <>
      <strong
        className={`tabular-nums ${tool.quantity < 0 ? 'text-rose-700' : ''}`}
      >
        {tool.quantity.toLocaleString('zh-CN', { maximumFractionDigits: 20 })}
      </strong>
      {tool.unit ? (
        <span className="ml-1 text-xs text-slate-500">{tool.unit}</span>
      ) : (
        <span className="block text-xs text-slate-500">单位待完善</span>
      )}
    </>
  );
}

function ToolDue({
  date,
  today,
  empty,
}: {
  date: string | null;
  today: string;
  empty: string;
}) {
  const days = daysRemaining(date, today);
  if (days === null)
    return <span className="text-xs text-slate-500">{empty}</span>;
  const tone =
    days < 0
      ? 'text-rose-700'
      : days < 30
        ? 'text-amber-700'
        : 'text-slate-500';
  return (
    <>
      <time
        dateTime={date ?? undefined}
        className="block whitespace-nowrap font-medium tabular-nums"
      >
        {date}
      </time>
      <span className={`mt-0.5 block text-xs ${tone}`}>
        {dueLabel(date, today)}
      </span>
    </>
  );
}

export const ToolList = memo(function ToolList({
  tools,
  today,
  onSelect,
  pageSize = 20,
}: {
  tools: OperationsTool[];
  today: string;
  onSelect: (id: string) => void;
  pageSize?: number;
}) {
  const [page, setPage] = useState(1);
  const totalPages = Math.max(1, Math.ceil(tools.length / pageSize));
  const current = Math.min(page, totalPages);
  useEffect(() => setPage(page => Math.min(page, totalPages)), [totalPages]);
  const rows = tools.slice((current - 1) * pageSize, current * pageSize);
  if (!tools.length) return <p className="tools-empty">暂无匹配工具</p>;

  return (
    <>
      <div className="hidden overflow-x-auto md:block">
        <table
          className="w-full min-w-[44rem] table-fixed border-collapse text-left text-sm"
          aria-label="工具台账明细"
        >
          <thead className="border-y border-[var(--tools-border)] bg-slate-50/80 text-xs whitespace-nowrap text-slate-600">
            <tr>
              <th scope="col" className="w-[25%] px-4 py-3">
                工具 / 型号
              </th>
              <th scope="col" className="w-[17%] px-3 py-3">
                楼栋 / 放置区域
              </th>
              <th scope="col" className="w-[10%] px-3 py-3 text-right">
                在册数量
              </th>
              <th scope="col" className="px-3 py-3">
                维护到期
              </th>
              <th scope="col" className="px-3 py-3">
                送检到期
              </th>
              <th scope="col" className="w-[13%] px-3 py-3">
                检查结论
              </th>
              <th scope="col" className="w-16 px-2 py-3 text-center">
                操作
              </th>
            </tr>
          </thead>
          <tbody>
            {rows.map((tool) => (
              <tr
                key={tool.id}
                className="border-b border-[var(--tools-border)] hover:bg-[var(--tools-blue-soft)]/40"
              >
                <td className="px-4 py-2.5">
                  <ToolIdentity tool={tool} onSelect={onSelect} />
                </td>
                <td className="px-3 py-2.5">
                  {tool.building || '楼栋未配置'}
                  <span
                    className="mt-0.5 block truncate text-xs text-slate-500"
                    title={tool.place}
                  >
                    {tool.place || '位置未维护'}
                  </span>
                </td>
                <td className="px-3 py-2.5 text-right break-words">
                  <ToolQuantity tool={tool} />
                </td>
                <td className="px-3 py-2.5">
                  <ToolDue
                    date={tool.maintenanceDue}
                    today={today}
                    empty="待完善"
                  />
                </td>
                <td className="px-3 py-2.5">
                  <ToolDue
                    date={tool.inspectionDue}
                    today={today}
                    empty="要求待核实"
                  />
                </td>
                <td className="px-3 py-2.5">
                  <ToolStatus tool={tool} />
                </td>
                <td className="px-2 py-2.5 text-center">
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="px-2 text-[var(--tools-blue)]"
                    onClick={() => onSelect(tool.id)}
                  >
                    详情<span className="sr-only"> {tool.name}</span>
                  </Button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="grid gap-2 px-3 pb-3 md:hidden">
        {rows.map((tool) => (
          <article
            key={tool.id}
            className="min-w-0 rounded-xl border border-[var(--tools-border)] bg-white p-3"
          >
            <div className="flex min-w-0 items-start justify-between gap-2">
              <ToolIdentity tool={tool} onSelect={onSelect} />
              <div className="max-w-[38%] shrink-0">
                <ToolStatus tool={tool} />
              </div>
            </div>
            <dl className="mt-3 grid min-w-0 grid-cols-2 gap-2.5 border-t border-[var(--tools-border)] pt-2.5 text-xs">
              <div className="min-w-0">
                <dt className="mb-0.5 text-slate-500">楼栋 / 放置区域</dt>
                <dd className="break-words">
                  {tool.building || '楼栋未配置'} · {tool.place || '位置未维护'}
                </dd>
              </div>
              <div>
                <dt className="mb-0.5 text-slate-500">在册数量</dt>
                <dd className="break-words">
                  <ToolQuantity tool={tool} />
                </dd>
              </div>
              <div>
                <dt className="mb-0.5 text-slate-500">维护到期</dt>
                <dd>
                  <ToolDue
                    date={tool.maintenanceDue}
                    today={today}
                    empty="待完善"
                  />
                </dd>
              </div>
              <div>
                <dt className="mb-0.5 text-slate-500">送检到期</dt>
                <dd>
                  <ToolDue
                    date={tool.inspectionDue}
                    today={today}
                    empty="要求待核实"
                  />
                </dd>
              </div>
            </dl>
          </article>
        ))}
      </div>
      <nav
        className="flex flex-wrap items-center justify-between gap-2 px-4 py-3 text-xs text-slate-600"
        aria-label="工具台账分页"
      >
        <span aria-live="polite" className="tabular-nums">
          第 {current} / {totalPages} 页 · 共{' '}
          {tools.length.toLocaleString('zh-CN')} 条
        </span>
        <div className="flex items-center gap-2">
          <Button
            type="button"
            variant="outline"
            size="icon-sm"
            aria-label="上一页"
            disabled={current === 1}
            onClick={() => setPage(current - 1)}
          >
            <ChevronLeft aria-hidden="true" />
          </Button>
          <Button
            type="button"
            variant="outline"
            size="icon-sm"
            aria-label="下一页"
            disabled={current >= totalPages}
            onClick={() => setPage(current + 1)}
          >
            <ChevronRight aria-hidden="true" />
          </Button>
        </div>
      </nav>
    </>
  );
});
