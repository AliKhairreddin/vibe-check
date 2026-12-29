import { useState } from 'react';
import { useQueries, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  AlertCircle,
  CheckCircle2,
  ChevronRight,
  CircleAlert,
  ExternalLink,
  FileQuestion,
  LockKeyhole,
  Plus,
  Radio,
  RefreshCw,
  Search,
  Settings2,
  ShieldAlert,
  Video,
} from 'lucide-react';
import { Button, buttonVariants } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { requestJson } from '@/lib/api';
import {
  dateLabel,
  old,
  post,
  prefix,
  root,
  states,
  type Dashboard,
  type Evidence,
  type Monitor,
  type Observation,
} from '@/lib/acp-live';
import { PreviewCapture } from './live-scan-capture';
import { AccountForm, fieldStyle, Panel, ScanForm } from './live-scan-forms';

type State = Observation['status'];
type Row = { item: Observation; account: Monitor; publisher: string };
type View =
  { kind: 'edit'; account?: Monitor } | { kind: 'scan'; account: Monitor } | { kind: 'compare'; row: Row };
const rank = (s: State) => Object.keys(states).indexOf(s);
const colors: Record<State, string> = {
  approved: 'bg-emerald-500/10 text-emerald-800 dark:text-emerald-300',
  rejected: 'bg-red-500/10 text-red-800 dark:text-red-300',
  modified: 'bg-orange-500/10 text-orange-800 dark:text-orange-300',
  unmatched: 'bg-orange-500/10 text-orange-800 dark:text-orange-300',
  pending: 'bg-amber-500/10 text-amber-800 dark:text-amber-300',
  unverified: 'bg-muted text-muted-foreground',
  checking: 'bg-blue-500/10 text-blue-800 dark:text-blue-300',
};
function Status({ status }: { status: State }) {
  return (
    <span
      className={
        'inline-flex w-fit shrink-0 items-center gap-1.5 whitespace-nowrap rounded-md px-2 py-1 text-xs font-medium ' +
        colors[status]
      }
    >
      <span className="size-1.5 rounded-full bg-current" />
      {states[status]}
    </span>
  );
}
const delivery = {
  active: 'Active · delivery unconfirmed',
  recent: 'Recently delivered',
  delivering: 'Delivering',
};
function AccountStatus({ m }: { m: Monitor }) {
  if (!m.enabled) return <span>Paused</span>;
  if (m.issue) return <span className="text-destructive">{m.issue}</span>;
  if (m.requestedAt)
    return (
      <span>
        Requested {dateLabel(m.requestedAt)} · Last check {dateLabel(m.checkedAt)}
      </span>
    );
  if (!m.checkedAt) return <span>Awaiting first scan</span>;
  return (
    <span>
      {old(m) ? 'Scan overdue' : 'Checked'} · {dateLabel(m.checkedAt)}
    </span>
  );
}
export function LiveScansPage() {
  const cache = useQueryClient();
  const [view, setView] = useState<View | null>(null);
  const [accountId, setAccount] = useState('');
  const [filter, setFilter] = useState('');
  const [publisher, setPublisher] = useState('');
  const [search, setSearch] = useState('');
  const query = useQuery({
    queryKey: ['acp-live'],
    queryFn: () => requestJson<Dashboard>(root),
    refetchInterval: 60000,
    retry: false,
  });
  const data = query.data;
  const monitors = data?.monitors ?? [];
  const names = new Map(data?.publishers.map((p) => [p.publisherId, p.name]));
  const managed = monitors.filter((m) => m.enabled && names.has(m.publisherId));
  const selected = managed.filter(
    (m) => (!accountId || m.accountId === accountId) && (!publisher || publisher === m.publisherId),
  );
  const inventories = useQueries({
    queries: managed.map((m) => ({
      queryKey: ['acp-live', m.assignment, m.revision],
      queryFn: () => requestJson<Observation[]>(prefix(m)),
      retry: false,
      refetchInterval: (q: { state: { data?: Observation[] } }) =>
        q.state.data?.some((i) => i.status === 'checking') ? 4000 : 60000,
    })),
  });
  const reload = () => {
    void cache.invalidateQueries({ queryKey: ['acp-live'] });
  };
  const rows: Row[] = managed
    .flatMap((m, i) =>
      selected.includes(m)
        ? (inventories[i].data ?? []).map((item) => ({
            item,
            account: m,
            publisher: names.get(m.publisherId)!,
          }))
        : [],
    )
    .sort((a, b) => rank(a.item.status) - rank(b.item.status) || b.item.lastSeen - a.item.lastSeen);
  // A carousel counts as one ad with the highest-priority card status.
  const seen = new Map<string, Row>();
  for (const r of rows) {
    const id = r.account.accountId + ':' + r.item.adId;
    if (!seen.has(id)) seen.set(id, r);
  }
  const visible = rows.filter(
    ({ item: i, publisher, account }) =>
      (!filter || i.status === filter) &&
      [i.name, i.adId, i.campaign, i.copy, i.headline, publisher, account.name]
        .join(' ')
        .toLowerCase()
        .includes(search.toLowerCase().trim()),
  );
  const missing = selected.some((m) => old(m) || inventories[managed.indexOf(m)]?.isError);
  const unavailable = inventories.some((q) => q.isError || q.isPending) || query.isError;
  const count = (...values: State[]) =>
    unavailable || !selected.length || selected.every((m) => !m.checkedAt)
      ? '—'
      : Array.from(seen.values()).filter((r) => !values.length || values.includes(r.item.status)).length;
  const cards = [
    { label: 'Ads observed', value: count(), Icon: Radio, color: 'text-blue-600' },
    { label: 'Approved', value: count('approved'), Icon: CheckCircle2, color: 'text-emerald-600' },
    { label: 'Disapproved', value: count('rejected'), Icon: ShieldAlert, color: 'text-red-600' },
    {
      label: 'Variants & no match',
      value: count('modified', 'unmatched'),
      Icon: FileQuestion,
      color: 'text-orange-600',
    },
    {
      label: 'Awaiting verification',
      value: count('pending', 'checking', 'unverified'),
      Icon: CircleAlert,
      color: 'text-muted-foreground',
    },
  ];
  const urgent = rows.filter(
    (r) => r.item.status === 'rejected' || r.item.assessment === 'red' || r.item.decision === 'disapproved',
  );
  const urgentCount = new Set(urgent.map((r) => r.account.accountId + ':' + r.item.adId)).size;
  const close = () => setView(null);
  const first = selected.length === 1 ? selected[0] : undefined;
  return (
    <div className="mx-auto grid w-full min-w-0 max-w-[1500px] gap-5">
      <header className="flex flex-wrap items-center gap-2">
        <div className="mr-auto min-w-0">
          <h1 className="font-heading text-2xl font-semibold tracking-tight">Live scans</h1>
          <p className="mt-1 flex items-center gap-1.5 text-xs text-muted-foreground">
            <LockKeyhole size={13} />
            Digital Nudge · ACP · Owner only
          </p>
        </div>
        <Button
          size="icon"
          variant="outline"
          aria-label="Refresh saved scans"
          title="Refresh saved scans"
          onClick={reload}
        >
          <RefreshCw className={query.isFetching ? 'animate-spin' : ''} />
        </Button>
        <Button
          variant={monitors.length ? 'outline' : 'default'}
          onClick={() => setView({ kind: 'edit' })}
          disabled={!data}
        >
          <Plus />
          Assign account
        </Button>
        {first && (
          <Button onClick={() => setView({ kind: 'scan', account: first })}>
            <Radio />
            Scan now
          </Button>
        )}
      </header>
      {query.isError && (
        <p role="alert" className="text-destructive">
          Account settings could not be loaded. Refresh saved scans.
        </p>
      )}
      {query.isLoading && <p role="status">Loading private scans…</p>}
      {data && !monitors.length && (
        <Card className="items-center gap-4 border-dashed px-6 py-14 text-center">
          <span className="rounded-2xl bg-primary/10 p-4 text-primary">
            <Radio size={28} />
          </span>
          <div className="grid max-w-md gap-2">
            <h2 className="text-xl font-semibold">Monitor a publisher’s Meta ads</h2>
            <p className="text-sm leading-relaxed text-muted-foreground">
              Assign an ad account to one ACP publisher. Compare live ads with their submissions and flag changes
              for private review.
            </p>
          </div>
          <Button onClick={() => setView({ kind: 'edit' })}>
            Set up first account
            <ChevronRight />
          </Button>
          <p className="text-xs text-muted-foreground">
            Read-only in Meta. Scans stay out of publisher and advertiser queues.
          </p>
        </Card>
      )}
      {data && monitors.length > 0 && (
        <>
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-5">
            {cards.map(({ label, value, Icon, color }) => (
              <Card key={label} className="gap-1 rounded-xl p-3 last:max-sm:col-span-2 md:p-4">
                <div className="flex items-center justify-between gap-1 text-xs font-medium text-muted-foreground">
                  {label}
                  <Icon size={16} className={'shrink-0 ' + color} />
                </div>
                <strong className="text-2xl font-semibold tabular-nums">{value}</strong>
              </Card>
            ))}
          </div>
          {urgent.length > 0 && (
            <div
              className="flex flex-wrap items-center gap-3 rounded-xl border border-red-500/25 bg-red-500/5 px-4 py-3 text-sm"
              role="status"
            >
              <ShieldAlert size={18} className="shrink-0 text-red-600" />
              <div className="mr-auto min-w-44 flex-1">
                <strong>
                  {urgentCount} {urgentCount === 1 ? 'ad needs' : 'ads need'} attention
                </strong>
                <p className="text-xs text-muted-foreground">
                  Check disapproved matches, possible variants and red findings. Verify delivery before taking
                  action.
                </p>
              </div>
              <Button size="sm" variant="outline" onClick={() => setView({ kind: 'compare', row: urgent[0] })}>
                Review first <ChevronRight />
              </Button>
            </div>
          )}
          <section className="grid gap-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 className="font-semibold">
                Ad accounts <span className="text-sm text-muted-foreground">{monitors.length}</span>
              </h2>
              <span className="text-xs text-muted-foreground">
                Checks due every 4 hours · Requires a connected collector
              </span>
            </div>
            <Card className="gap-0 divide-y overflow-hidden py-0">
              {monitors.map((m) => {
                const index = managed.indexOf(m);
                const q = inventories[index];
                return (
                  <div
                    key={m.assignment}
                    className={
                      'flex flex-wrap items-center gap-2 px-4 py-3 ' +
                      (accountId === m.accountId ? 'bg-primary/5' : '')
                    }
                  >
                    <button
                      className="grid min-w-0 flex-1 gap-1 text-left text-sm hover:underline sm:min-w-48"
                      onClick={() => {
                        setAccount(accountId === m.accountId ? '' : m.accountId);
                        setPublisher('');
                        setFilter('');
                      }}
                      aria-pressed={m.accountId === accountId}
                    >
                      <strong className="truncate font-medium">{m.name}</strong>
                      <span className="truncate text-xs text-muted-foreground">
                        {names.get(m.publisherId) ?? 'Inactive publisher'} · {m.accountId}
                      </span>
                    </button>
                    <div className="order-last w-full text-xs text-muted-foreground sm:order-none sm:w-auto sm:text-right">
                      {q?.isError ? 'Unable to load inventory' : <AccountStatus m={m} />}
                      {m.checkedAt && q?.data && (
                        <span className="ml-2">{new Set(q.data.map((i) => i.adId)).size} ads</span>
                      )}
                    </div>
                    {index >= 0 && m !== first && (
                      <Button size="sm" variant="outline" onClick={() => setView({ kind: 'scan', account: m })}>
                        Scan now
                      </Button>
                    )}
                    <Button
                      size="icon-sm"
                      variant="ghost"
                      aria-label={'Manage ' + m.name}
                      onClick={() => setView({ kind: 'edit', account: m })}
                    >
                      <Settings2 />
                    </Button>
                  </div>
                );
              })}
            </Card>
          </section>
          {missing && (
            <p
              role="status"
              className="flex items-start gap-2 rounded-lg border border-amber-500/30 bg-amber-500/5 p-3 text-sm"
            >
              <AlertCircle size={16} className="mt-0.5 shrink-0" />
              Coverage is incomplete. Counts reflect the last saved inventory and may be out of date.
            </p>
          )}
          <section className="grid min-w-0 gap-3">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="mr-auto font-semibold">
                Creative checks <span className="text-sm text-muted-foreground">{visible.length}</span>
              </h2>
              <div className="relative min-w-32 flex-1 sm:max-w-sm">
                <Search size={15} className="absolute top-1/2 left-3 -translate-y-1/2 text-muted-foreground" />
                <Input
                  aria-label="Search live ads"
                  className="pl-9"
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder="Search ads, ID or campaign"
                />
              </div>
              <select
                aria-label="Filter publisher"
                className={fieldStyle + ' max-w-[48%] sm:max-w-44'}
                value={publisher}
                onChange={(e) => {
                  setPublisher(e.target.value);
                  setAccount('');
                }}
              >
                <option value="">All publishers</option>
                {data.publishers.map((p) => (
                  <option key={p.publisherId} value={p.publisherId}>
                    {p.name}
                  </option>
                ))}
              </select>
              <select
                aria-label="Filter result"
                className={fieldStyle + ' max-w-[48%] sm:max-w-44'}
                value={filter}
                onChange={(e) => setFilter(e.target.value)}
              >
                <option value="">All results</option>
                {Object.entries(states).map(([id, label]) => (
                  <option key={id} value={id}>
                    {label}
                  </option>
                ))}
              </select>
              {accountId && (
                <Button variant="outline" size="sm" onClick={() => setAccount('')}>
                  All accounts
                </Button>
              )}
            </div>
            <Card className="min-w-0 gap-0 divide-y overflow-hidden py-0">
              {visible.length > 0 && (
                <div className="hidden grid-cols-[2fr_1.2fr_1fr_1fr_1rem] gap-4 bg-muted/40 px-4 py-2 text-xs font-medium text-muted-foreground md:grid">
                  <span>Ad & campaign</span>
                  <span>Publisher</span>
                  <span>Result</span>
                  <span>Last seen</span>
                  <span />
                </div>
              )}
              {visible.map((row) => (
                <button
                  key={row.item.id}
                  onClick={() => setView({ kind: 'compare', row })}
                  className="grid w-full min-w-0 grid-cols-[minmax(0,1fr)_auto] items-center gap-2 px-4 py-3 text-left text-sm hover:bg-muted/40 md:grid-cols-[2fr_1.2fr_1fr_1fr_1rem] md:gap-4"
                >
                  <div className="grid min-w-0 gap-1">
                    <strong className="truncate font-medium">
                      {row.item.card > 0 ? 'Card ' + row.item.card + ' · ' : ''}
                      {row.item.name}
                    </strong>
                    <span className="truncate text-xs text-muted-foreground">
                      {row.item.campaign || row.item.adId} · {delivery[row.item.delivery]}
                    </span>
                  </div>
                  <div className="order-3 grid min-w-0 gap-1 md:order-none">
                    <span className="truncate">{row.publisher}</span>
                    <span className="truncate text-xs text-muted-foreground">{row.account.name}</span>
                  </div>
                  <div className="grid gap-1">
                    <Status status={row.item.status} />
                    {row.item.assessment && (
                      <span className="text-xs text-muted-foreground">AI · {row.item.assessment}</span>
                    )}
                  </div>
                  <span className="order-4 text-xs text-muted-foreground md:order-none">
                    {dateLabel(row.item.lastSeen)}
                  </span>
                  <ChevronRight size={16} className="hidden text-muted-foreground md:block" />
                </button>
              ))}
              {!visible.length && (
                <p className="px-4 py-10 text-center text-sm text-muted-foreground">
                  {unavailable
                    ? 'Waiting for saved inventory.'
                    : !selected.length
                      ? 'Select an active account.'
                      : !selected.some((m) => m.checkedAt)
                        ? 'Run your first scan to compare creatives.'
                        : missing
                          ? 'No matching rows in the last saved inventory.'
                          : 'No ads match this view.'}
                </p>
              )}
            </Card>
            <p className="text-xs text-muted-foreground">
              Each ad counts once using its highest-priority result. Cards are shown separately. A green AI
              assessment does not grant approval.
            </p>
          </section>
        </>
      )}
      {data && view?.kind === 'edit' && (
        <AccountForm
          data={data}
          monitor={view.account}
          close={close}
          onSaved={(id) => {
            setAccount(id);
            setPublisher('');
            close();
            reload();
          }}
        />
      )}
      {view?.kind === 'scan' && <ScanForm monitor={view.account} close={close} onSaved={reload} />}
      {view?.kind === 'compare' && <Comparison row={view.row} close={close} reload={reload} />}
    </div>
  );
}

function Comparison({ row, close, reload }: { row: Row; close: () => void; reload: () => void }) {
  const url = prefix(row.account) + '/items/' + row.item.id;
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [file, setFile] = useState<File>();
  const query = useQuery({
    queryKey: ['acp-live', 'detail', row.item.id],
    queryFn: () => requestJson<Observation>(url),
    refetchInterval: (q) => (q.state.data?.status === 'checking' ? 4000 : false),
    retry: false,
  });
  const item = query.data;
  const report = item?.report;
  return (
    <Panel
      wide
      title={row.item.name}
      description={row.publisher + ' · ' + row.account.name + ' · Ad ' + row.item.adId}
      close={close}
    >
      {query.isError ? (
        <p role="alert">Cannot read this observation. Refresh the account.</p>
      ) : !item ? (
        <p>Loading comparison…</p>
      ) : (
        <>
          <div className="flex flex-wrap items-center gap-2">
            <Status status={item.status} />
            <span className="text-sm">{item.reason}</span>
          </div>
          <div className="grid gap-3 sm:grid-cols-2">
            <Preview
              title="Observed in Meta"
              data={{ ...report, copy: [item.copy, item.headline].filter(Boolean).join('\n') }}
              caption={delivery[item.delivery] + (item.card ? ' · Card ' + item.card : '')}
            >
              <a
                target="_blank"
                rel="noopener noreferrer"
                className={buttonVariants({ variant: 'outline', size: 'sm' })}
                href={
                  'https://adsmanager.facebook.com/adsmanager/manage/ads?act=' +
                  row.account.accountId +
                  '&selected_ad_ids=' +
                  item.adId
                }
              >
                Open Ads Manager <ExternalLink />
              </a>
            </Preview>
            <Preview
              title="Publisher submission"
              data={item.original}
              caption={item.filename || 'No verified submission'}
            >
              {item.jobId && (
                <>
                  <p className="text-sm capitalize">
                    {item.decision ?? 'Pending'} {item.decidedAt ? '· ' + dateLabel(item.decidedAt) : ''}
                  </p>
                  <a
                    className={buttonVariants({ variant: 'outline', size: 'sm' })}
                    href={'/reviews/' + encodeURIComponent(item.jobId) + '/report?offer=acp'}
                  >
                    Original report <ChevronRight />
                  </a>
                </>
              )}
            </Preview>
          </div>
          {report && (
            <div className="grid gap-2 rounded-xl border p-4 text-sm">
              <h3 className="font-semibold">
                {report.assessment ? 'Private review · ' + report.assessment : 'Matched to submission'} ·{' '}
                {report.policy}
              </h3>
              {report.summary && <p>{report.summary}</p>}
              {report.findings.map((f, i) => (
                <p className="border-l-2 pl-2" key={i}>
                  {f}
                </p>
              ))}
              {report.coverage && <p className="font-medium">{report.coverage}</p>}
            </div>
          )}
          <p className="text-xs text-muted-foreground">
            First seen {dateLabel(item.firstSeen)} · Last seen {dateLabel(item.lastSeen)}
            {item.mediaAt ? ' · Media captured ' + dateLabel(item.mediaAt) : ''}
          </p>
          {item.status !== 'checking' && (
            <div className="grid gap-2 rounded-xl border p-4">
              <h3 className="font-semibold">{report ? 'Compare a fresh capture' : 'Attach live creative'}</h3>
              <p className="text-xs text-muted-foreground">
                Choose the full video with sound or a single image. MP4, JPEG, PNG or WebP, up to 80 MB and 5
                minutes. Private checks cannot be released.
              </p>
              <PreviewCapture onReady={setFile} />
              {file && <span className="text-xs font-medium">Selected · {file.name}</span>}
              <Input
                aria-label="Live creative"
                type="file"
                accept=".mp4,.jpg,.jpeg,.png,.webp"
                onChange={(e) => setFile(e.target.files?.[0])}
              />
              <Button
                className="w-fit"
                disabled={!file || busy}
                onClick={async () => {
                  if (!file) return;
                  if (file.size > 80 * 1024 * 1024) {
                    setError('File exceeds 80 MB.');
                    return;
                  }
                  const body = new FormData();
                  body.set('media', file);
                  setBusy(true);
                  setError('');
                  try {
                    await post(url, body);
                    setFile(undefined);
                    reload();
                  } catch (e) {
                    setError((e as Error).message);
                  } finally {
                    setBusy(false);
                  }
                }}
              >
                {busy ? 'Uploading…' : 'Check privately'}
              </Button>
              {error && (
                <p role="alert" className="text-destructive">
                  {error}
                </p>
              )}
            </div>
          )}
        </>
      )}
    </Panel>
  );
}

function Preview({
  title,
  data,
  caption,
  children,
}: {
  title: string;
  data?: Evidence;
  caption: string;
  children: React.ReactNode;
}) {
  return (
    <article className="grid min-w-0 content-start gap-3 rounded-xl border p-3">
      <h3 className="font-semibold">{title}</h3>
      <div className="grid h-44 place-items-center rounded-lg bg-muted/60">
        {data?.thumbnail ? (
          <img
            className="h-44 w-full object-contain"
            alt={title}
            src={'data:image/jpeg;base64,' + data.thumbnail}
          />
        ) : (
          <Video className="text-muted-foreground" />
        )}
      </div>
      <p className="wrap-anywhere text-xs text-muted-foreground">{caption}</p>
      {(
        [
          ['Copy & headline', data?.copy],
          ['Spoken words', data?.speech],
          ['On-screen text', data?.onscreen],
        ] as const
      ).map(
        ([key, value]) =>
          value && (
            <div key={key} className="text-sm">
              <p className="mb-1 text-xs font-medium text-muted-foreground">{key}</p>
              <p className="max-h-36 overflow-y-auto whitespace-pre-wrap wrap-anywhere">{value}</p>
            </div>
          ),
      )}
      {children}
    </article>
  );
}
