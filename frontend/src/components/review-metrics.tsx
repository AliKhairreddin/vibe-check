import type { LucideIcon } from 'lucide-react';
import { cn } from '@/lib/utils';

export function ReviewMetric({ detail, icon: Icon, label, tone, value }: {
  detail: string;
  icon: LucideIcon;
  label: string;
  tone?: 'danger' | 'success' | 'warning';
  value: number;
}) {
  return (
    <div className="flex min-w-0 items-start gap-3 bg-card p-3 sm:p-4">
      <span className={cn(
        'hidden size-9 shrink-0 place-items-center rounded-lg border bg-muted/40 text-muted-foreground sm:grid',
        tone === 'success' && 'border-emerald-600/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300',
        tone === 'warning' && 'border-amber-600/30 bg-amber-400/10 text-amber-700 dark:text-amber-300',
        tone === 'danger' && 'border-red-600/30 bg-red-500/10 text-red-700 dark:text-red-300',
      )}><Icon className="size-4" /></span>
      <div className="min-w-0">
        <p className="text-xs font-medium text-muted-foreground">{label}</p>
        <p className="text-2xl font-semibold tracking-tight tabular-nums">{value}</p>
        <p className="text-xs text-muted-foreground">{detail}</p>
      </div>
    </div>
  );
}

export function DecisionLayerLine({ label, values }: {
  label: string;
  values: Array<{ label: string; tone: 'danger' | 'success' | 'warning'; value: number }>;
}) {
  const total = values.reduce((sum, item) => sum + item.value, 0);
  return (
    <div className="grid gap-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">{label}</span>
        <span className="text-xs tabular-nums text-muted-foreground">{total} result{total === 1 ? '' : 's'}</span>
      </div>
      <div className="flex h-2 overflow-hidden rounded-full bg-muted" role="img" aria-label={`${label}: ${values.map((item) => `${item.value} ${item.label}`).join(', ')}`}>
        {values.map((item) => item.value ? (
          <span
            key={item.label}
            className={cn(item.tone === 'success' && 'bg-emerald-500', item.tone === 'warning' && 'bg-yellow-400', item.tone === 'danger' && 'bg-red-500')}
            style={{ width: `${total ? (item.value / total) * 100 : 0}%` }}
          />
        ) : null)}
      </div>
      <div className="flex flex-wrap gap-3 text-xs">
        {values.map((item) => <span key={item.label} className="flex items-center gap-1.5"><span className={cn('size-2 rounded-full', item.tone === 'success' && 'bg-emerald-500', item.tone === 'warning' && 'bg-yellow-400', item.tone === 'danger' && 'bg-red-500')} /><span className="text-muted-foreground">{item.label}</span><span className="font-semibold tabular-nums">{item.value}</span></span>)}
      </div>
    </div>
  );
}
