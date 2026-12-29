import { listWorkspaceVerticals } from '@/lib/workspace-api';
import { ReviewMetric, DecisionLayerLine } from './review-metrics';
import { verticalLabel } from '../../../convex/verticalCatalog';
import { useWorkspace } from './workspace-context';
import { ShareButton } from './share-controls';
import { ReviewDates, dateBounds } from './review-dates';
import { useQuery } from '@tanstack/react-query';
import { Link, useParams } from '@tanstack/react-router';
import {
  ArrowRight,
  CarFront,
  CheckCircle2,
  Clock3,
  Files,
  Gauge,
  Home,
  Layers3,
  Sparkles,
  TriangleAlert,
  Upload,
  XCircle,
} from 'lucide-react';
import {
  Bar,
  BarChart,
  CartesianGrid,
  Cell,
  Pie,
  PieChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';

import {
  ClientPortalFrame,
  ClientPdfDownloadButton,
  effectiveReviewStatus,
  useClientAuth,
} from '@/components/client-dashboard';
import { Badge } from '@/components/ui/badge';
import { Button, buttonVariants } from '@/components/ui/button';
import {
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/ui/card';
import { Skeleton } from '@/components/ui/skeleton';
import {
  getClientBatch,
  listClientHistory,
  type ClientReviewItem,
  type OverallStatus,
  type ReviewVertical,
} from '@/lib/api';
import { cn } from '@/lib/utils';

const VERTICALS: Array<{
  description: string;
  icon: typeof CarFront;
  id: ReviewVertical;
  label: string;
}> = [
  {
    description: 'Performance and decision trends for auto insurance creatives.',
    icon: CarFront,
    id: 'auto-insurance',
    label: 'Auto Insurance',
  },
  {
    description: 'Performance and decision trends for home insurance creatives.',
    icon: Home,
    id: 'home-insurance',
    label: 'Home Insurance',
  },
];

type InsightBatch = {
  id: string;
  label: string;
  createdAt: number;
  counts: Record<OverallStatus, number>;
  jobIds: string[];
};

function countResults(counts: Record<OverallStatus, number>) {
  return counts.green + counts.yellow + counts.red;
}

export function ClientDashboardPage() {
  return <ClientInsights />;
}

export function ClientVerticalPage() {
  const { verticalId } = useParams({ from: '/client/verticals/$verticalId' });
  return <ClientInsights vertical={verticalId} />;
}

export function ClientBatchPage() {
  const { batchId, clientId } = useParams({ from: '/client/$clientId/batches/$batchId' });
  const { publisherId } = useWorkspace();
  const { session } = useClientAuth();
  const portal = session.portals.find((item) => item.client_id === clientId);
  const query = useQuery({
    enabled: Boolean(portal),
    queryKey: ['client', clientId, 'reviews', 'batch', publisherId, batchId],
    queryFn: () => getClientBatch(clientId, publisherId, batchId),
    staleTime: 30_000,
    refetchInterval: 30_000,
  });
  const reviews = query.data?.reviews ?? [];
  const batch = reviews.length ? {
    createdAt: reviews[0].batch_created_at,
    label: reviews[0].batch_source_label || `${formatDate(reviews[0].batch_created_at)} · Creative approval`,
  } : null;
  const counts = statusCounts(reviews);
  const approved = reviews.filter(review => review.decision?.decision === 'approved').length;
  const disapproved = reviews.filter(review => review.decision?.decision === 'disapproved').length;
  const decided = approved + disapproved;

  return (
    <ClientPortalFrame workspaceName={portal?.display_name}>
      <div className="grid gap-5">
        <div className="flex flex-wrap items-end justify-between gap-3">
          <div className="grid min-w-0 gap-1">
            <Link to="/client/reviews" className="mb-2 w-fit text-sm font-medium text-muted-foreground hover:text-foreground">← Back to review queue</Link>
            <p className="text-sm font-medium text-muted-foreground">Batch insights</p>
            <h1 className="font-heading wrap-anywhere text-2xl font-semibold tracking-tight sm:text-3xl">{batch?.label ?? 'Creative batch'}</h1>
            <p className="text-sm text-muted-foreground">{batch ? `Uploaded ${formatDate(batch.createdAt)}` : 'Creative results and advertiser decisions'}</p>
          </div>
          {batch ? (
            <div className="flex flex-wrap items-center gap-3">
              <ClientPdfDownloadButton key={`${clientId}:${batchId}:${publisherId}`} clientId={clientId} batchId={batchId} publisherId={publisherId} />
              <ShareButton jobIds={reviews.map(review => review.job_id)} clientId={clientId} label="Share batch" />
              <StatusPills counts={counts} total={reviews.length} />
            </div>
          ) : null}
        </div>

        {query.error ? <InsightsError stale={Boolean(query.data)} retry={() => void query.refetch()} /> : null}
        {!portal ? (
          <EmptyState title="Batch unavailable" description="You do not have access to this client workspace." />
        ) : query.isLoading ? (
          <div className="grid gap-3"><Skeleton className="h-44" /><Skeleton className="h-52" /></div>
        ) : query.error && !query.data ? null : !batch ? (
          <EmptyState title="Batch not found" description="This batch may have been removed or is no longer available." />
        ) : (
          <>
            <div className="grid gap-4 lg:grid-cols-[minmax(0,1.45fr)_minmax(18rem,0.75fr)]">
              <Card>
                <CardHeader>
                  <CardTitle>Decision progress</CardTitle>
                  <CardDescription>Advertiser decisions for this batch</CardDescription>
                </CardHeader>
                <CardContent className="grid gap-4">
                  <p className="text-2xl font-semibold tracking-tight tabular-nums">{decided} of {reviews.length} reviewed</p>
                  <DecisionLayerLine label="Decisions" values={[
                    { label: 'Approved', value: approved, tone: 'success' },
                    { label: 'Pending', value: reviews.length - decided, tone: 'warning' },
                    { label: 'Disapproved', value: disapproved, tone: 'danger' },
                  ]} />
                </CardContent>
              </Card>
              <StatusDonut counts={counts} />
            </div>
            <Card>
              <CardHeader>
                <CardTitle>Creatives in this batch</CardTitle>
                <CardDescription>Each creative shows its current result and any change from the original assessment.</CardDescription>
                <CardAction><Badge variant="outline">{reviews.length} creative{reviews.length === 1 ? '' : 's'}</Badge></CardAction>
              </CardHeader>
              <CardContent className="grid gap-2 sm:grid-cols-2 xl:grid-cols-3">
                {reviews.map((review) => {
                  const effective = effectiveReviewStatus(review);
                  return (
                    <Link
                      key={review.job_id}
                      to="/client/$clientId/reviews/$jobId"
                      params={{ clientId, jobId: review.job_id }}
                      className={cn(
                        'group grid min-w-0 grid-cols-1 gap-2 rounded-xl border bg-card p-3 transition-colors hover:bg-muted/30 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                        effective === 'green' && 'border-emerald-600/45',
                        effective === 'yellow' && 'border-yellow-600/45',
                        effective === 'red' && 'border-red-600/45',
                      )}
                    >
                      <span className="flex items-center justify-between gap-2">
                        <span className="truncate text-sm font-medium" title={review.file_name}>{review.file_name}</span>
                        <ArrowRight className="size-4 shrink-0 text-muted-foreground transition-transform group-hover:translate-x-0.5" />
                      </span>
                      <span className="flex flex-wrap items-center gap-2">
                        <ResultBadge status={effective} />
                        {effective !== review.ai_status ? <Badge variant="outline">AdChecked: {statusLabel(review.ai_status)}</Badge> : null}
                        <Badge variant="secondary">{review.decision?.decision ?? 'pending'}</Badge>
                      </span>
                    </Link>
                  );
                })}
              </CardContent>
            </Card>
          </>
        )}
      </div>
    </ClientPortalFrame>
  );
}

function ClientInsights({ vertical }: { vertical?: ReviewVertical }) {
  const { session } = useClientAuth();
  const { clientId, publisherId, range } = useWorkspace();
  const isPublisher = session.role === 'publisher';
  const portal = session.portals.find(portal => portal.client_id === clientId);
  const policies = useQuery({queryKey:['workspace-verticals',clientId], queryFn:() => listWorkspaceVerticals(clientId),
    enabled:Boolean(clientId),staleTime:30_000});
  const filters = { ...dateBounds(range), vertical, overview: true };
  const query = useQuery({
    enabled: Boolean(portal),
    queryKey: ['client', clientId, 'reviews', 'overview', publisherId, filters],
    queryFn: () => listClientHistory(clientId, publisherId, filters),
    refetchInterval: 30_000,
    staleTime: 30_000,
  });
  const summary = query.data?.summary;
  const total = summary?.total ?? 0;
  const pending = summary?.pending ?? 0;
  const counts = summary?.status ?? { green: 0, yellow: 0, red: 0 };
  const batchCount = summary?.batches ?? 0;
  const batches = (query.data?.recent ?? []).map(batch => ({
    ...batch, label: batch.label || `${formatDate(batch.createdAt)} · Creative approval`,
  }));
  const approvalRate = total ? Math.round((counts.green / total) * 100) : 0;
  const isLoading = query.isLoading;
  const failed = query.error ? query : null;
  const displayVerticals = [...new Set([...(policies.data?.some(row=>row.offerName || isPublisher && row.enabled===undefined) ? policies.data.filter(row=>row.enabled!==false).map(row=>row.verticalId) : VERTICALS.map(row=>row.id)), ...Object.keys(query.data?.verticals ?? {})])].map(id => {
    const row = policies.data?.find(v => v.verticalId === id);
    const offer = row?.offerName ?? (isPublisher && row?.enabled === undefined ? row?.name : undefined);
    const info = VERTICALS.find(item => item.id === id) ?? {id,label:verticalLabel(id),icon:CarFront,description:'Creative performance'};
    return offer ? {...info,label:offer,description:'Creative performance and advertiser decisions for ' + offer + '.'} : info;
  });
  const selectedVertical = vertical ? displayVerticals.find(item => item.id === vertical) ?? { id: vertical, label: verticalLabel(vertical), description: 'Creative performance', icon: CarFront } : null;

  return (
    <ClientPortalFrame>
      <div className="grid gap-5">
        <section className="flex flex-col gap-3 lg:flex-row lg:items-end lg:justify-between">
          <div className="grid gap-1">
            <p className="text-sm font-medium text-muted-foreground">{isPublisher ? `${session.publisher_name ?? session.username} / ${portal?.display_name ?? 'Advertiser'}` : selectedVertical ? policies.data?.some(row=>row.offerName) ? 'Offer performance' : 'Performance by insurance line' : 'Workspace overview'}</p>
            <h1 className="font-heading wrap-anywhere text-2xl font-semibold tracking-tight sm:text-3xl">{selectedVertical?.label ?? (isPublisher ? 'Overview' : 'Creative performance')}</h1>
            <p className="max-w-2xl text-sm leading-6 text-muted-foreground">
              {selectedVertical?.description ?? (isPublisher ? 'Track your creative results, advertiser decisions, and batch performance for this advertiser.' : 'See effective results, decision progress, and batch performance across every creative.')}
            </p>
          </div>
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <ReviewDates />
            {isPublisher ? <Link to="/client/uploads" className={buttonVariants({ size: 'sm', variant: 'outline' })}><Upload />Upload creatives</Link> : null}
            <Link to="/client/reviews" className={buttonVariants({ size: 'sm' })}><Files />Open review queue</Link>
          </div>
        </section>

        {failed ? <InsightsError stale={Boolean(failed.data)} retry={() => void failed.refetch()} /> : null}
        {isLoading ? (
          <div className="grid grid-cols-2 gap-3 xl:grid-cols-4"><Skeleton className="h-28" /><Skeleton className="h-28" /><Skeleton className="h-28" /><Skeleton className="h-28" /></div>
        ) : failed && !failed.data ? null : (
          <>
            <div className="grid grid-cols-2 gap-px overflow-hidden rounded-xl border bg-border xl:grid-cols-4">
              <ReviewMetric icon={Gauge} label="Creatives" value={total} detail={`${batchCount} batch${batchCount === 1 ? '' : 'es'}`} />
              <ReviewMetric icon={CheckCircle2} label="Effective green" value={counts.green} detail={`${approvalRate}% ready rate`} tone="success" />
              <ReviewMetric icon={Clock3} label={isPublisher ? 'Awaiting advertiser' : 'Needs decision'} value={pending} detail={!total ? 'No creatives yet' : pending ? 'Waiting for review' : 'Everything reviewed'} />
              <ReviewMetric icon={Sparkles} label="Decision overrides" value={summary?.overrides ?? 0} detail="Different from AI" />
            </div>

            {summary && total > 0 ? (
              <div className="rounded-xl border bg-card p-3">
                <DecisionLayerLine label="Final client decisions" values={[
                  { label: 'Approved', value: summary.approved, tone: 'success' },
                  { label: 'Pending', value: summary.pending, tone: 'warning' },
                  { label: 'Disapproved', value: summary.disapproved, tone: 'danger' },
                ]} />
              </div>
            ) : null}

            {!vertical ? (
              <section className="grid gap-3 sm:grid-cols-2">
                {displayVerticals.map((item) => {
                  const Icon = item.icon;
                  const verticalCounts = query.data?.verticals[item.id] ?? { green: 0, yellow: 0, red: 0 };
                  return (
                    <Link key={item.id} to="/client/verticals/$verticalId" params={{ verticalId: item.id }} className="group rounded-xl outline-none focus-visible:ring-2 focus-visible:ring-ring">
                      <Card className="h-full transition-colors group-hover:bg-muted/25">
                        <CardHeader>
                          <span className="mb-1 grid size-9 place-items-center rounded-lg border bg-muted/40 text-muted-foreground"><Icon className="size-4" /></span>
                          <CardTitle>{item.label}</CardTitle>
                          <CardDescription>{item.description}</CardDescription>
                          <CardAction><ArrowRight className="size-4 text-muted-foreground transition-transform group-hover:translate-x-0.5" /></CardAction>
                        </CardHeader>
                        <CardContent><StatusPills counts={verticalCounts} total={countResults(verticalCounts)} /></CardContent>
                      </Card>
                    </Link>
                  );
                })}
              </section>
            ) : null}

            {total ? (
              <div className="grid gap-4 xl:grid-cols-[minmax(0,1.5fr)_minmax(20rem,0.8fr)]">
                {batches.length > 0 && <StatusBarChart batches={batches} />}
                <StatusDonut counts={counts} />
              </div>
            ) : (
              <EmptyState
                title={range !== 'all' ? 'No creatives in this date range' : selectedVertical ? `No ${selectedVertical.label} creatives yet` : 'No creative data yet'}
                description={range !== 'all' ? 'Choose a wider upload date range to see more results.' : selectedVertical
                  ? 'Creatives submitted for this offer will appear here.'
                  : isPublisher ? 'Upload a creative to see your results here.' : 'Insights appear when publishers release creatives to you.'}
              />
            )}

            {batches.length ? (
              <Card>
                <CardHeader>
                  <CardTitle>Recent batches</CardTitle>
                  <CardDescription>Open any batch for its own result distribution and creative list.</CardDescription>
                  <CardAction><Badge variant="outline">{batchCount} total</Badge></CardAction>
                </CardHeader>
                <CardContent className="grid gap-2">
                  {batches.slice(0, 6).map((batch) => (
                    <div key={batch.id} className="flex flex-wrap items-center gap-2 rounded-lg border p-3">
                      <Link
                        to="/client/$clientId/batches/$batchId"
                        params={{ clientId, batchId: batch.id }}
                        className="group flex min-w-0 flex-[1_1_22rem] flex-wrap items-center gap-3 rounded-lg transition-colors hover:bg-muted/30 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                      >
                        <span className="grid size-9 place-items-center rounded-lg bg-muted/55 text-muted-foreground"><Layers3 className="size-4" /></span>
                        <span className="min-w-36 flex-1"><span className="block truncate font-medium" title={batch.label}>{batch.label}</span><span className="block text-xs text-muted-foreground">{formatDate(batch.createdAt)} · {countResults(batch.counts)} creatives</span></span>
                        <StatusPills counts={batch.counts} total={countResults(batch.counts)} compact />
                        <ArrowRight className="size-4 text-muted-foreground transition-transform group-hover:translate-x-0.5" />
                      </Link>
                      <ShareButton
                        jobIds={batch.jobIds}
                        clientId={clientId}
                        label="Share batch"
                      />
                    </div>
                  ))}
                </CardContent>
              </Card>
            ) : null}
          </>
        )}
      </div>
    </ClientPortalFrame>
  );
}

function InsightsError({ stale, retry }: { stale: boolean; retry: () => void }) {
  return (
    <div role="alert" className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-destructive/30 bg-card p-4 text-sm">
      {stale ? 'Could not refresh insights. Showing the last available results.' : 'Could not load insights. Try again in a moment.'}
      <Button variant="outline" size="sm" onClick={retry}>Retry</Button>
    </div>
  );
}

function StatusBarChart({ batches }: { batches: InsightBatch[] }) {
  const data = batches.slice().reverse().map((batch) => ({
    batch: compactBatchLabel(batch.label, batch.createdAt),
    name: batch.label,
    ...batch.counts,
  }));
  return (
    <Card>
      <CardHeader><CardTitle>Batch performance</CardTitle><CardDescription>Current results for the latest {batches.length === 1 ? 'batch' : `${batches.length} batches`}.</CardDescription></CardHeader>
      <CardContent className="h-56 pl-0">
        <ResponsiveContainer width="100%" height="100%">
          <BarChart maxBarSize={72} data={data} margin={{ left: -18, right: 8, top: 8, bottom: 12 }}>
            <CartesianGrid vertical={false} stroke="var(--border)" />
            <XAxis dataKey="batch" tickLine={false} axisLine={false} fontSize={11} minTickGap={12} interval="preserveStartEnd" />
            <YAxis allowDecimals={false} tickLine={false} axisLine={false} fontSize={11} />
            <Tooltip labelFormatter={(label, payload) => payload[0]?.payload?.name ?? label} cursor={{ fill: 'var(--muted)' }} contentStyle={{ border: '1px solid var(--border)', borderRadius: 10, background: 'var(--popover)', color: 'var(--popover-foreground)' }} />
            <Bar dataKey="green" stackId="status" fill="var(--chart-1)" radius={[0, 0, 4, 4]} />
            <Bar dataKey="yellow" stackId="status" fill="var(--chart-3)" />
            <Bar dataKey="red" stackId="status" fill="var(--chart-4)" radius={[4, 4, 0, 0]} />
          </BarChart>
        </ResponsiveContainer>
      </CardContent>
    </Card>
  );
}

function StatusDonut({ counts }: { counts: Record<OverallStatus, number> }) {
  const total = counts.green + counts.yellow + counts.red;
  const data = [
    { name: 'Green', value: counts.green, color: 'var(--chart-1)' },
    { name: 'Yellow', value: counts.yellow, color: 'var(--chart-3)' },
    { name: 'Red', value: counts.red, color: 'var(--chart-4)' },
  ].filter((item) => item.value > 0);
  return (
    <Card>
      <CardHeader><CardTitle>Result mix</CardTitle><CardDescription>{total} effective result{total === 1 ? '' : 's'}</CardDescription></CardHeader>
      <CardContent className="grid flex-1 grid-cols-[8rem_minmax(0,1fr)] items-center gap-3 sm:grid-cols-[9rem_minmax(0,1fr)]">
        <div className="relative h-36 w-full">
          <ResponsiveContainer width="100%" height="100%">
            <PieChart><Pie data={data} dataKey="value" innerRadius={43} outerRadius={64} paddingAngle={2} strokeWidth={0}>{data.map((item) => <Cell key={item.name} fill={item.color} />)}</Pie></PieChart>
          </ResponsiveContainer>
          <span className="pointer-events-none absolute inset-0 grid place-items-center text-xl font-semibold tabular-nums">{total}</span>
        </div>
        <div className="grid gap-3">
          {(['green', 'yellow', 'red'] as OverallStatus[]).map((status) => <div key={status} className="flex items-center justify-between gap-3 text-sm"><span className="flex items-center gap-2"><span className={cn('size-2.5 rounded-full', status === 'green' ? 'bg-emerald-500' : status === 'yellow' ? 'bg-yellow-400' : 'bg-red-500')} />{statusLabel(status)}</span><span className="font-medium tabular-nums">{counts[status]}<span className="ml-2 inline-block w-10 text-right text-xs font-normal text-muted-foreground max-sm:hidden">{total ? Math.round(counts[status] * 100 / total) : 0}%</span></span></div>)}
        </div>
      </CardContent>
    </Card>
  );
}

function StatusPills({ compact = false, counts, total }: { compact?: boolean; counts: Record<OverallStatus, number>; total: number }) {
  return <span className="flex flex-wrap items-center gap-1.5"><Badge variant="outline" className={cn(compact && 'hidden lg:inline-flex')}>{total} total</Badge><ResultBadge status="green" value={counts.green} /><ResultBadge status="yellow" value={counts.yellow} /><ResultBadge status="red" value={counts.red} /></span>;
}

function ResultBadge({ status, value }: { status: OverallStatus; value?: number }) {
  const Icon = status === 'green' ? CheckCircle2 : status === 'yellow' ? TriangleAlert : XCircle;
  return <Badge variant="outline" className={cn(status === 'green' && 'border-emerald-600/35 bg-emerald-500/10 text-emerald-700', status === 'yellow' && 'border-yellow-600/35 bg-yellow-400/10 text-yellow-700', status === 'red' && 'border-red-600/35 bg-red-500/10 text-red-700')}><Icon />{value === undefined ? statusLabel(status) : value}</Badge>;
}

function EmptyState({ description, title }: { description: string; title: string }) {
  return <div className="grid min-h-56 place-items-center rounded-xl border border-dashed bg-card p-6 text-center"><div className="grid max-w-sm gap-2"><Gauge className="mx-auto size-7 text-muted-foreground" /><p className="font-medium">{title}</p><p className="text-sm leading-6 text-muted-foreground">{description}</p></div></div>;
}

function statusCounts(reviews: ClientReviewItem[]): Record<OverallStatus, number> {
  return {
    green: reviews.filter((review) => effectiveReviewStatus(review) === 'green').length,
    yellow: reviews.filter((review) => effectiveReviewStatus(review) === 'yellow').length,
    red: reviews.filter((review) => effectiveReviewStatus(review) === 'red').length,
  };
}

function compactBatchLabel(label: string, createdAt: number) {
  if (label.length <= 18) return label;
  return new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'short' }).format(new Date(createdAt));
}

function formatDate(value: number) {
  return new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' }).format(new Date(value));
}

function statusLabel(status: OverallStatus) {
  return `${status[0].toUpperCase()}${status.slice(1)}`;
}
