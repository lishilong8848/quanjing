import { useState, type FormEvent } from 'react';
import { CalendarRange } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import type { DrillDateFilter } from './model';

const presets = [
  ['all', '全部日期'], ['week', '近7天'], ['recent', '近30天'], ['thisMonth', '本月'],
] as const;

export function DrillDateFilters({ value, months, onChange }: {
  value: DrillDateFilter;
  months: string[];
  onChange: (filter: DrillDateFilter) => void;
}) {
  const [open, setOpen] = useState(false);
  const [start, setStart] = useState('');
  const [end, setEnd] = useState('');
  const invalid = !!start && !!end && end < start;

  function toggle(next: boolean) {
    if (next) {
      setStart(value.kind === 'custom' ? value.start : '');
      setEnd(value.kind === 'custom' ? value.end : '');
    }
    setOpen(next);
  }

  function apply(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (invalid) return;
    onChange(start || end ? { kind: 'custom', start, end } : { kind: 'all' });
    setOpen(false);
  }

  return (
    <div className="drill-dates" role="group" aria-label="演练日期筛选">
      {presets.map(([kind, label]) => (
        <button type="button" className="drill-date-chip" key={kind} aria-pressed={kind === value.kind} onClick={() => onChange({ kind })}>{label}</button>
      ))}
      {!!months.length && (
        <select
          className="drill-select"
          aria-label="按月份筛选"
          data-active={value.kind === 'month'}
          value={value.kind === 'month' ? value.month : ''}
          onChange={event => onChange(event.target.value ? { kind: 'month', month: event.target.value } : { kind: 'all' })}
        >
          <option value="">月份</option>
          {months.map(month => <option key={month} value={month}>{month}</option>)}
          {value.kind === 'month' && !months.includes(value.month) && <option value={value.month}>{value.month}</option>}
        </select>
      )}
      <Popover open={open} onOpenChange={toggle}>
        <PopoverTrigger asChild>
          <Button
            type="button" size="icon" variant="outline" className="drill-custom-date"
            aria-label="自定义日期" aria-pressed={value.kind === 'custom'}
            title={value.kind === 'custom' ? [value.start || '不限', value.end || '不限'].join(' 至 ') : '自定义日期'}
          >
            <CalendarRange />
          </Button>
        </PopoverTrigger>
        <PopoverContent align="end" className="w-64">
          <form className="grid gap-3" onSubmit={apply}>
            <label className="grid gap-1 text-sm">起始日期<Input type="date" value={start} max={end || undefined} onChange={event => setStart(event.target.value)} /></label>
            <label className="grid gap-1 text-sm">结束日期<Input type="date" value={end} min={start || undefined} onChange={event => setEnd(event.target.value)} /></label>
            {invalid && <p className="text-sm text-destructive" role="alert">结束日期不能早于起始日期</p>}
            <div className="flex justify-end gap-2">
              <Button type="button" size="sm" variant="ghost" onClick={() => toggle(false)}>取消</Button>
              <Button type="submit" size="sm" disabled={invalid}>应用</Button>
            </div>
          </form>
        </PopoverContent>
      </Popover>
    </div>
  );
}
