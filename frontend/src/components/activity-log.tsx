import { useEffect, useState } from 'react';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { ChevronLeft, ChevronRight, RefreshCw, ShieldCheck } from 'lucide-react';
import { requestJson } from '@/lib/api';
import { isDemo } from '@/lib/demo';
import { Badge } from './ui/badge';
import { Button } from './ui/button';
import { Select } from './ui/select';

type Choice = { id: string; name: string; advertiser?: string };
type Event = { _id: string; _creationTime: number; actor: string; advertiser: string; publisher?: string;
  action: string; target?: string; source: 'api' | 'dashboard' | 'browser' | 'automation'; status: number };
type History = { events: Event[]; cursor: string | null; advertisers: Choice[]; publishers: Choice[] };
const sources = { browser: 'Browser', dashboard: 'Dashboard', api: 'API', automation: 'Automatic' };
const day = 86400000;
const utcDate = (time: number) => new Date(time).toISOString().slice(0, 10);

export function ActivityLog() {
  const [advertiser, setAdvertiser] = useState('');
  const [publisher, setPublisher] = useState('');
  const [days, setDays] = useState('7');
  const [cursors, setCursors] = useState<string[]>([]);
  const [endDate, setEndDate] = useState(utcDate(Date.now()));
  const end = Date.parse(endDate) + day;
  const query = new URLSearchParams({ start: String(end - day * Number(days)), end: String(end), advertiser, publisher, cursor: cursors[cursors.length - 1] ?? '' });
  const history = useQuery({ queryKey: ['activity', query.toString()], queryFn: () => requestJson<History>('/api/admin/activity?' + query), enabled: Boolean(endDate), placeholderData: keepPreviousData, retry: false });
  const result = history.data;
  const advertisers = result?.advertisers ?? [];
  const publishers = result?.publishers ?? [];
  const options = (list: Choice[]) => list.map(x => ({ label: x.name, value: x.id }));
  const rows = result?.events ?? [];
  return <div className="grid min-w-0 gap-4">
    <header className="flex flex-wrap items-center gap-3">
      <h1 className="mr-auto text-2xl font-semibold tracking-tight sm:text-3xl">Activity log</h1>
      <Button size="sm" variant="outline" className="sm:order-last" disabled={history.isFetching} onClick={() => void history.refetch()}><RefreshCw className={history.isFetching ? 'animate-spin' : ''} />Refresh</Button>
      <div className="grid w-full min-w-0 grid-cols-2 gap-2 md:w-auto md:grid-cols-4">
        <Select aria-label="Advertiser" value={advertiser} options={[{ value: '', label: 'All advertisers' }, ...options(advertisers)]}
          onValueChange={value => { setAdvertiser(String(value)); setPublisher(''); setCursors([]); }} />
        <Select aria-label="Publisher" value={publisher} options={[{ value: '', label: 'All publishers' }, ...options(publishers.filter(p => !advertiser || p.advertiser === advertiser))]}
          onValueChange={value => { setPublisher(String(value)); setCursors([]); }} />
        <Select aria-label="Period" value={days} onValueChange={value => { setDays(String(value)); setCursors([]); }}
          options={['1', '7', '30', '90', '365'].map(value => ({ value, label: value === '1' ? 'One day' : value + ' days' }))} />
        <input aria-label="Through date (UTC)" type="date" className="min-w-0 rounded-lg border bg-background px-2 text-sm" max={utcDate(Date.now())}
          min={utcDate(Date.now() - 364 * day)} value={endDate} onChange={e => { setEndDate(e.target.value); setCursors([]); }} />
      </div>
    </header>
    <p className="flex items-start gap-2 text-sm leading-5 text-muted-foreground"><ShieldCheck className="size-4 shrink-0" />
      Server records show completed requests. Browser events show reported interactions and cannot confirm a change. History is retained for one year.</p>
    {!endDate ? <p>Select an end date.</p> : history.error ? <p role="alert">{history.error.message}</p> : !result || history.isPlaceholderData ? <p role="status">Loading activity…</p> :
    <section className="min-w-0 overflow-hidden rounded-xl border bg-card">
      <ul className="divide-y md:hidden">{rows.map(row => <li key={row._id} className="grid gap-1.5 p-4 text-sm wrap-anywhere">
        <div className="flex flex-wrap items-start justify-between gap-2"><strong>{row.action}</strong><Badge variant={row.status >= 300 ? 'destructive' : 'outline'}>{row.source === 'browser' ? 'Reported' : row.status >= 300 ? 'Failed · ' + row.status : row.status === 202 ? 'Accepted' : 'Success'}</Badge></div>
        {row.target && <p>{row.target}</p>}
        <p className="text-xs text-muted-foreground">{row.actor} · {sources[row.source]}</p>
        <p className="text-xs text-muted-foreground">{advertisers.find(a => a.id === row.advertiser)?.name || row.advertiser}{row.publisher ? ' / ' + (publishers.find(p => p.id === row.publisher)?.name ?? row.publisher) : ''}</p>
        <p className="text-xs tabular-nums text-muted-foreground">{new Date(row._creationTime).toISOString().slice(0, 19).replace('T', ' ')} UTC</p>
      </li>)}</ul>
      <div className="hidden overflow-x-auto md:block"><table className="w-full min-w-[950px] text-left text-sm">
        <thead className="border-b bg-muted/50 text-xs text-muted-foreground"><tr>{['Time (UTC)', 'Account', 'Advertiser', 'Publisher', 'Activity', 'Source', 'Result'].map(label =>
          <th className="px-4 py-3 font-medium" key={label}>{label}</th>)}</tr></thead>
        <tbody className="divide-y">{rows.map(row => {
          const time = new Date(row._creationTime);
          const ok = row.status < 300;
          return <tr key={row._id} className="hover:bg-muted/30 [&>td]:px-4 [&>td]:py-3">
            <td className="whitespace-nowrap text-xs tabular-nums">{time.toISOString().slice(11, 19)}<div className="text-muted-foreground">{utcDate(row._creationTime)}</div></td>
            <td className="max-w-50 wrap-anywhere font-medium">{row.actor}</td>
            <td>{advertisers.find(a => a.id === row.advertiser)?.name || row.advertiser || '—'}</td>
            <td>{publishers.find(p => p.id === row.publisher)?.name ?? row.publisher ?? '—'}</td>
            <td className="max-w-72 wrap-anywhere">{row.action}{row.target && <div className="mt-0.5 text-xs text-muted-foreground">{row.target}</div>}</td>
            <td className="text-xs text-muted-foreground">{sources[row.source]}</td>
            <td><Badge variant={ok ? 'outline' : 'destructive'} className={ok && row.source !== 'browser' ? 'text-emerald-700 dark:text-emerald-400' : ''}>{row.source === 'browser' ? 'Reported' : ok ? row.status === 202 ? 'Accepted' : 'Success' : 'Failed · ' + row.status}</Badge></td>
          </tr>;
        })}</tbody>
      </table></div>
      {!rows.length && <p className="p-10 text-center text-sm text-muted-foreground">No activity in this period for the selected accounts.</p>}
      <footer className="flex items-center gap-2 border-t p-3 text-sm"><span className="mr-auto text-muted-foreground">Page {cursors.length + 1} · {rows.length} events</span>
        <Button size="sm" variant="outline" disabled={!cursors.length} aria-label="Previous page" onClick={() => setCursors(cursors.slice(0, -1))}><ChevronLeft /></Button>
        <Button size="sm" variant="outline" disabled={!result.cursor} aria-label="Next page" onClick={() => setCursors([...cursors, result.cursor!])}><ChevronRight /></Button>
      </footer>
    </section>}
  </div>;
}

const pages: Record<string, string> = { guidelines: 'Guidelines', approvals: 'Approvals', reviews: 'Reviews', shares: 'Shared links',
  publishers: 'Publishers', settings: 'Settings', plan: 'Plan', submissions: 'Submissions', uploads: 'Upload' };
const actions = ['Approve', 'Reject', 'Disapprove', 'Override', 'Reset', 'Add note', 'Edit note', 'Automatic approvals', 'Guidelines', 'Publishers', 'Review queue', 'Shared links', 'Overview', 'Settings', 'Version history', 'Save guidelines', 'Save settings', 'Share', 'Release', 'Delete', 'Download',
  'Open review', 'Sign out', 'Retry', 'Filter', 'Restore', 'Cancel', 'Invite', 'Edit'];
export function useWorkspaceActivity(clientId: string, pathname: string) {
  useEffect(() => {
    if (isDemo() || !clientId) return;
    const page = /\/reviews\/[^/]+/.test(pathname) ? 'Review details' : pages[pathname.split('/').pop() ?? ''] ?? 'Workspace';
    const events: { page: string; control: string }[] = [];
    function flush() {
      if (!events.length) return;
      const body = JSON.stringify({ events: events.splice(0) });
      void fetch('/api/client/' + encodeURIComponent(clientId) + '/activity', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body, keepalive: true,
      }).catch(() => {});
    }
    function click(event: MouseEvent) {
      if (!event.isTrusted || !(event.target instanceof Element)) return;
      const element = event.target.closest('button,a,summary,[role="button"],[role="switch"],[role="menuitem"],[role="combobox"],input[type="radio"],input[type="checkbox"]');
      if (!element) return;
      const label = (element.getAttribute('aria-label') || element.textContent || '').trim().toLowerCase();
      const control = element.matches('[aria-expanded]') && element.closest('article') ? 'Open review' : actions.find(action => label === action.toLowerCase()) ?? (element.matches('a') ? 'Link' :
        element.matches('input,[role="switch"]') ? 'Toggle' : element.matches('[role="combobox"]') ? 'Select' :
        element.matches('[role="menuitem"]') ? 'Menu' : 'Button');
      events.push({ page, control });
      if (events.length >= 20) flush();
    }
    const init = window.setTimeout(() => events.push({ page, control: 'View' }), 0);
    const interval = window.setInterval(flush, 2000);
    document.addEventListener('click', click, true);
    window.addEventListener('pagehide', flush);
    return () => { clearInterval(interval); clearTimeout(init); document.removeEventListener('click', click, true); window.removeEventListener('pagehide', flush); flush(); };
  }, [clientId, pathname]);
}
