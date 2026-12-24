import { useState } from 'react';
import { Popover } from '@base-ui/react/popover';
import { CalendarDays, Check, ChevronDown } from 'lucide-react';
import { Button } from './ui/button';
import { Input } from './ui/input';
import { useWorkspace } from './workspace-context';

export type ReviewRange = 'all' | '7' | '30' | '90' | { from: string; to: string };
const presets = { all: 'All time', '7': 'Last 7 days', '30': 'Last 30 days', '90': 'Last 90 days' };

export function dateBounds(range: ReviewRange, today = new Date()) {
  if (range === 'all') return {};
  // Use calendar boundaries in the viewer's time zone, including DST days.
  const start = typeof range === 'string' ? new Date(today) : new Date(range.from + 'T00:00:00');
  const end = typeof range === 'string' ? new Date(today) : new Date(range.to + 'T00:00:00');
  if (typeof range === 'string') start.setDate(start.getDate() - Number(range) + 1);
  end.setDate(end.getDate() + 1);
  return { start: start.setHours(0, 0, 0, 0), end: end.setHours(0, 0, 0, 0) };
}

function dayLabel(value: string) {
  return new Date(value + 'T00:00:00').toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
}

export function rangeLabel(range: ReviewRange) {
  if (typeof range === 'string') return presets[range];
  return range.from === range.to ? dayLabel(range.from) : dayLabel(range.from) + ' – ' + dayLabel(range.to);
}

export function ReviewDates({ onApply }: { onApply?: () => void }) {
  const { range, setRange } = useWorkspace();
  const [open, setOpen] = useState(false);
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const label = rangeLabel(range);
  function apply(value: ReviewRange) {
    setRange(value);
    onApply?.();
    setOpen(false);
  }
  return (
    <Popover.Root open={open} onOpenChange={next => {
      if (next) {
        setFrom(typeof range === 'string' ? '' : range.from);
        setTo(typeof range === 'string' ? '' : range.to);
      }
      setOpen(next);
    }}>
      <Popover.Trigger render={<Button type="button" size="sm" className="h-9 min-w-0 max-w-full" variant={range === 'all' ? 'outline' : 'selected'} aria-label={`Upload date: ${label}`} title={label} />}>
        <CalendarDays /><span className="max-w-44 truncate">{label}</span><ChevronDown />
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Positioner align="start" sideOffset={6} className="z-[100]">
          <Popover.Popup className="grid max-h-[var(--available-height)] w-72 max-w-[calc(100vw-2rem)] gap-2 overflow-y-auto rounded-xl border bg-popover p-3 text-sm text-popover-foreground shadow-lg">
            <Popover.Title className="font-semibold">Upload date</Popover.Title>
            <div className="grid grid-cols-2 gap-1">
              {(['all', '7', '30', '90'] as const).map(key => (
                <Button type="button" size="sm" variant={key === range ? 'selected' : 'ghost'} key={key}
                  aria-pressed={key === range} onClick={() => apply(key)}>{key === range && <Check />}{presets[key]}</Button>
              ))}
            </div>
            <form className="grid gap-2 border-t pt-2" onSubmit={event => {
              event.preventDefault();
              if (from && to && from <= to) apply({ from, to });
            }}>
              <p className="font-medium">Custom range</p>
              <label className="flex items-center gap-2"><span className="w-10">From</span><Input type="date" min="1970-01-01" max="9999-12-31" required value={from} onChange={e => setFrom(e.target.value)} /></label>
              <label className="flex items-center gap-2"><span className="w-10">To</span><Input type="date" min="1970-01-01" max="9999-12-31" required value={to} onChange={e => setTo(e.target.value)} /></label>
              {from && to && from > to && <p role="alert" className="text-destructive">End date must be on or after the start date.</p>}
              <Button size="sm" type="submit" disabled={!from || !to || from > to}>Apply dates</Button>
            </form>
            <Popover.Description className="text-xs text-muted-foreground">Includes both dates in your local time. Batches use their upload date.</Popover.Description>
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  );
}
