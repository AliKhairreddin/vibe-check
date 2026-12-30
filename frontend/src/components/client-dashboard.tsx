import { ReviewRecommendations } from '@/components/review-recommendations';
import { MAX_BATCH_ITEMS } from '../../../shared/reviewLimits';
import { ReviewMetric, DecisionLayerLine } from './review-metrics';
import { PasswordInput } from '@/components/ui/password-input';
import { CreativeDownloadButton } from './creative-download';
import { LandingPageEvidence } from './landing-page-evidence';
import { CreativeTextPanel } from './creative-text';
import { listWorkspaceVerticals, supportsOfferManagement } from '@/lib/workspace-api';
import { localStore, sessionStore } from '@/lib/browser-storage';
import { BillingGate } from './billing-panel';
import { appPathname, isDemo } from '@/lib/demo';
import { Checkbox } from '@/components/ui/checkbox';
import { Select } from '@/components/ui/select';
import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type ReactNode,
} from 'react';
import { Menu } from '@base-ui/react/menu';
import { Popover } from '@base-ui/react/popover';
import { Users, Link2, CreditCard, Tags } from 'lucide-react';
import { WorkspaceProvider, useWorkspace } from './workspace-context';
import { ReviewVerification, VerificationBadge } from './automatic-approvals';
import { useWorkspaceActivity } from './activity-log';
import { ShareButton } from './share-controls';
import { EmailBatchesButton } from './release-email-dialog';
import { ReleaseButton } from './release-controls';
import { listPublishers, listSharedReviews } from '@/lib/workspace-api';
import { dateBounds, rangeLabel, ReviewDates } from './review-dates';
import { useMutation, useInfiniteQuery, type InfiniteData, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate, useParams, useRouterState } from '@tanstack/react-router';
import {
  AlertCircle,
  BookOpen,
  CarFront,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock3,
  Download,
  ExternalLink,
  FileText,
  Files,
  Gauge,
  Grid2X2,
  Home,
  KeyRound,
  LoaderCircle,
  LockKeyhole,
  LogOut,
  MessageSquareText,
  Moon,
  RefreshCw,
  RotateCcw,
  Rows3,
  ScanSearch,
  Search,
  ShieldCheck,
  Sparkles,
  Layers3,
  SlidersHorizontal,
  Settings2,
  Sun,
  Upload,
  X,
  XCircle,
} from 'lucide-react';

import { Alert, AlertAction, AlertDescription, AlertTitle } from '@/components/ui/alert';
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
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Skeleton } from '@/components/ui/skeleton';
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarGroupContent,
  SidebarGroupLabel,
  SidebarHeader,
  SidebarInset,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarProvider,
  SidebarRail,
  SidebarTrigger,
  useSidebar,
} from '@/components/ui/sidebar';
import { Sheet, SheetContent, SheetHeader, SheetTitle, SheetDescription } from '@/components/ui/sheet';
import { Textarea } from '@/components/ui/textarea';
import { CreativeEvidenceImage, CreativeThumbnail } from '@/components/creative-media';
import { SessionLoadingScreen } from '@/components/session-loading-screen';
import {
  clearClientSession,
  decideClientReview,
  fetchClientBatchPdf,
  fetchClientReviewPdf,
  getClientSession,
  getClientReview,
  listClientHistory,
  type ClientHistoryPage,
  preloadClientReviewImage,
  verifyClientCredentials,
  type ClientDecisionValue,
  type ClientFeedbackReason,
  type ClientReviewDetail,
  type ClientReviewItem,
  type ClientReviewList,
  type ClientSession,
  type Finding,
  type OverallStatus,
  type ReviewEvidenceFrame,
} from '@/lib/api';
import { cn } from '@/lib/utils';
import { CLIENT_RESULT_FILTERS, effectiveReviewStatus, reviewColorView, withReviewDecision, type ClientResultFilter } from '@/lib/client-review-status';
export { effectiveReviewStatus } from '@/lib/client-review-status';
import { useTheme } from '@/hooks/use-theme';
import {
  readClientPreferences,
  saveClientPreferences,
  type ClientPreferences,
  type ClientReviewView,
} from '@/lib/client-preferences';

const SELECTED_CLIENT_KEY = 'vibe-check-selected-client';
const CLIENT_SIDEBAR_OPEN_KEY = 'vibe-check-client-sidebar-open';

type ReviewGroup = {
  createdAt: number;
  id: string;
  kind: 'batch' | 'individual';
  label: string | null;
  reviews: ClientReviewItem[];
};

type QueuePage = ClientReviewList & Partial<ClientHistoryPage> & { unavailable_count?: number };
type StatusFilter = 'all' | 'pending' | 'approved' | 'disapproved';
type ResultFilter = ClientResultFilter;
type BatchFilter = 'all' | 'unchecked' | 'checked';
const EMPTY_BATCH_COLOR_FILTERS: Record<string, ResultFilter> = {};

function inVerification(review: ClientReviewItem) {
  return !review.decision && ['queued', 'checking', 'retrying'].includes(review.verification?.state ?? '');
}

function reviewRowColumns(publisher: boolean) {
  return publisher
    ? 'min-[1200px]:grid-cols-[minmax(0,1fr)_6rem_5rem_8.5rem_5rem]'
    : 'min-[1200px]:grid-cols-[minmax(0,1fr)_6rem_5rem_7rem_22rem]';
}

type DecisionInput = {
  decision: ClientDecisionValue;
  feedbackNote?: string;
  feedbackReason?: ClientFeedbackReason;
  feedbackScope?: 'similar_creatives' | 'this_creative';
  findingIndex?: number;
};

type ClientAuthValue = {
  error: string;
  isSigningOut: boolean;
  logout: () => Promise<void>;
  session: ClientSession;
};

const ClientAuthContext = createContext<ClientAuthValue | null>(null);

type SharedReviewScope = { token: string; title: string; clientIds: string[] };

export function ClientReviewsPage({ shared }: { shared?: SharedReviewScope }) {
  return <ClientDashboard shared={shared} />;
}

export function ClientReviewDetailPage() {
  return <ClientReviewDetail />;
}

export const KissterraDashboardPage = ClientReviewsPage;
export const KissterraReviewDetailPage = ClientReviewDetailPage;

export function ClientPortalGate({ children }: { children: ReactNode }) {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const pathname = useRouterState({ select: (state) => appPathname(state.location.pathname) });
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [session, setSession] = useState<ClientSession | null>(null);
  const [isCheckingSession, setIsCheckingSession] = useState(true);
  const [isSigningIn, setIsSigningIn] = useState(false);
  const [isSigningOut, setIsSigningOut] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    let active = true;
    void getClientSession()
      .then((nextSession) => {
        if (!active) return;
        setSession(nextSession);
        if (appPathname(window.location.pathname) === '/login' || appPathname(window.location.pathname) === '/') {
          if (!resumeSelectedPlan()) void navigate({ to: '/client', replace: true });
        }
      })
      .catch(() => undefined)
      .finally(() => {
        if (active) setIsCheckingSession(false);
      });
    return () => {
      active = false;
    };
  }, [navigate]);

  useEffect(() => {
    if (isCheckingSession) return;
    if (session === null) {
      document.title = 'Sign in · AdChecked';
    } else if (pathname.includes('/reviews/')) {
      document.title = 'Creative review · AdChecked';
    } else if (pathname.includes('/batches/')) {
      document.title = 'Batch performance · AdChecked';
    } else if (pathname === '/client/reviews' || pathname.startsWith('/client/shared/')) {
      document.title = 'Review queue · AdChecked';
    } else if (pathname === '/client/uploads') {
      document.title = 'Uploads & progress · AdChecked';
    } else if (pathname === '/client/approvals') {
      document.title = 'Automatic approvals · AdChecked';
    } else if (pathname === '/client/guidelines') {
      document.title = 'Guidelines · AdChecked';
    } else if (pathname === '/client/settings') {
      document.title = 'Settings · AdChecked';
    } else if (pathname === '/client/offers') {
      document.title = 'Offers · AdChecked';
    } else if (pathname === '/client/publishers') {
      document.title = 'Publishers · AdChecked';
    } else if (pathname === '/client/shares') {
      document.title = 'Shared links · AdChecked';
    } else if (pathname === '/client/plan') {
      document.title = 'Plan & usage · AdChecked';
    } else if (pathname.startsWith('/client/verticals/')) {
      document.title = 'Offer performance · AdChecked';
    } else {
      document.title = 'Overview · AdChecked';
    }
  }, [isCheckingSession, pathname, session]);

  function resumeSelectedPlan() {
    if (isDemo()) return false;
    const params = new URLSearchParams(window.location.search);
    const plan = params.get('plan');
    if (plan !== 'starter' && plan !== 'growth') return false;
    window.location.assign(`/signup?plan=${plan}&interval=${params.get('interval') === 'year' ? 'year' : 'month'}`);
    return true;
  }

  async function unlock(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const normalizedUsername = username.trim();
    if (!normalizedUsername || !password) {
      setError('Enter your username and password.');
      return;
    }
    setIsSigningIn(true);
    setError('');
    try {
      const nextSession = await verifyClientCredentials(normalizedUsername, password);
      queryClient.clear();
      setPassword('');
      setSession(nextSession);
      if (appPathname(window.location.pathname) === '/login' || appPathname(window.location.pathname) === '/') {
        if (!resumeSelectedPlan()) await navigate({ to: '/client', replace: true });
      }
    } catch (reason) {
      setError(errorMessage(reason));
    } finally {
      setIsSigningIn(false);
    }
  }

  async function logout() {
    setIsSigningOut(true);
    setError('');
    try {
      await clearClientSession();
    } catch (reason) {
      setError(`Could not sign out. ${errorMessage(reason)}`);
      setIsSigningOut(false);
      return;
    }
    sessionStore.removeItem(SELECTED_CLIENT_KEY);
    setPassword('');
    setSession(null);
    setError('');
    queryClient.clear();
    if (!pathname.startsWith('/client/shared/')) await navigate({ to: '/login', replace: true });
    setIsSigningOut(false);
  }

  if (isCheckingSession) return <SessionLoadingScreen />;

  if (!session) {
    return (
      <div className="grid min-h-screen place-items-center bg-muted/30 p-4 text-foreground">
        <Card className="w-full max-w-md shadow-lg [--card-spacing:--spacing(6)]">
          <CardHeader>
            <span className="mb-2 grid size-11 place-items-center rounded-xl bg-primary text-primary-foreground">
              <ScanSearch className="size-5" strokeWidth={2.2} />
            </span>
            <CardTitle as="h1" className="text-2xl">Sign in to AdChecked</CardTitle>
            <CardDescription>
              Sign in to review your creatives and share your decisions.
            </CardDescription>
          </CardHeader>
          <CardContent>
            <form className="grid gap-4" onSubmit={unlock}>
              <div className="grid gap-2">
                <Label htmlFor="client-username">Email or username</Label>
                <Input
                  id="client-username"
                  className="h-11"
                  value={username}
                  autoComplete="username"
                  autoFocus
                  disabled={isSigningIn}
                  onChange={(event) => setUsername(event.currentTarget.value)}
                />
              </div>
              <div className="grid gap-2">
                <Label htmlFor="client-password">Password</Label>
                <PasswordInput
                  id="client-password"
                  value={password}
                  autoComplete="current-password"
                  disabled={isSigningIn}
                  onChange={(event) => setPassword(event.currentTarget.value)}
                />
              </div>
              <Button type="submit" className="h-11" size="lg" disabled={isSigningIn || !username.trim() || !password}>
                {isSigningIn ? <LoaderCircle className="animate-spin" /> : <KeyRound />}
                {isSigningIn ? 'Signing in' : 'Sign in'}
              </Button>
            </form>
            {error ? (
              <Alert variant="destructive" className="mt-4">
                <AlertCircle />
                <AlertTitle>Sign-in unsuccessful</AlertTitle>
                <AlertDescription>{error}</AlertDescription>
              </Alert>
            ) : null}
            <a href="/signup" className="mt-4 flex justify-center text-sm font-medium underline underline-offset-4">Create your account</a>
            <a href="/demo" className="mt-4 flex justify-center rounded-lg border px-4 py-3 text-sm font-medium hover:bg-muted">Explore the demo</a>
          </CardContent>
        </Card>
      </div>
    );
  }

  return (
    <ClientAuthContext.Provider value={{ error, isSigningOut, logout, session }}>
      <WorkspaceProvider session={session}><BillingGate session={session} logout={logout}>{children}</BillingGate></WorkspaceProvider>
    </ClientAuthContext.Provider>
  );
}

function ClientDashboard({ shared }: { shared?: SharedReviewScope }) {
  const { session } = useClientAuth();
  const queryClient = useQueryClient();
  const { clientId: selectedClientId, publisherId, range, setRange } = useWorkspace();
  const [selection, setSelection] = useState<{
    scope: string;
    ids: Set<string>;
  } | null>(null);
  const [preferences, setPreferences] = useState<ClientPreferences>(() => readClientPreferences());
  const [expandedGroups, setExpandedGroups] = useState<Set<string>>(() => new Set(shared ? [`shared:${shared.token}`] : []));
  const [expandedCreatives, setExpandedCreatives] = useState<Set<string>>(new Set());
  const [summaryOpen, setSummaryOpen] = useState(false);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all');
  const [resultFilter, setResultFilter] = useState<ResultFilter>(shared ? 'all' : preferences.defaultResultFilter);
  const [batchFilter, setBatchFilter] = useState<BatchFilter>('all');
  const [batchColorFilters, setBatchColorFilters] = useState<{ scope: string; values: Record<string, ResultFilter> } | null>(null);
  const batchColorScope = JSON.stringify([selectedClientId, publisherId, shared?.token]);
  const activeBatchColorFilters = batchColorFilters?.scope === batchColorScope ? batchColorFilters.values : EMPTY_BATCH_COLOR_FILTERS;
  const hasBatchColorFilters = Object.keys(activeBatchColorFilters).length > 0;
  const [settledSearch, setSettledSearch] = useState('');
  const normalizedSearch = search.trim().toLowerCase();
  useEffect(() => {
    const timer = window.setTimeout(() => setSettledSearch(normalizedSearch), 250);
    return () => window.clearTimeout(timer);
  }, [normalizedSearch]);
  const selectedPortal = session.portals.find(portal => portal.client_id === selectedClientId) ?? session.portals[0];
  const filters = {
    ...dateBounds(range), search: normalizedSearch ? settledSearch : '',
    decision: statusFilter === 'all' ? undefined : statusFilter,
    result: resultFilter === 'all' ? undefined : resultFilter,
    batches: batchFilter === 'all' ? undefined : batchFilter,
  };
  const queueScope = JSON.stringify([selectedClientId, publisherId, filters.start, filters.end]);
  const selectedQuery = useInfiniteQuery({
    enabled: Boolean(selectedPortal) && (!shared || shared.clientIds.includes(selectedClientId)),
    queryKey: ['client', selectedClientId, 'reviews', 'queue', ...(shared ? ['shared', shared.token] : [queueScope, filters])],
    initialPageParam: undefined as string | undefined,
    queryFn: async ({ pageParam }): Promise<QueuePage> => shared
      ? listSharedReviews(selectedClientId, shared.token)
      : listClientHistory(selectedClientId, publisherId, { ...filters, cursor: pageParam }),
    getNextPageParam: page => page.nextCursor ?? undefined,
    // Keep the date-range counts in place while changing search or status.
    // Never retain another workspace's results, or enable actions on stale rows.
    placeholderData: (previous, query) => {
      if (shared || !previous || query?.queryKey[4] !== queueScope) return undefined;
      return { pages: [{ ...previous.pages[0], reviews: [], nextCursor: null }], pageParams: [undefined] };
    },
    refetchInterval: query => {
      const loaded = query.state.data?.pages ?? [];
      if (loaded.some(page => page.reviews.some(inVerification))) return 7_500;
      // Browsing older pages should not replay the whole cursor chain every 30s.
      return loaded.length > 1 ? false : 30_000;
    },
    staleTime: 30_000,
  });
  const pages = selectedQuery.data?.pages;
  const firstPage = pages?.[0];
  const summary = firstPage?.summary;
  const reviews = useMemo(() => {
    const byId = new Map<string, ClientReviewItem>();
    for (const page of pages ?? []) for (const review of page.reviews) byId.set(review.job_id, review);
    return [...byId.values()];
  }, [pages]);
  const matches = useMemo(() => shared ? null : new Set(pages?.flatMap(page => page.matchedIds ?? [])), [pages, shared]);
  const allGroups = useMemo<ReviewGroup[]>(() => shared ? reviews.length ? [{
    id: `shared:${shared.token}`, kind: 'individual', label: shared.title,
    createdAt: reviews[0].created_at, reviews,
  }] : [] : groupReviews(reviews), [reviews, shared]);
  const visibleGroups = useMemo(() => allGroups.flatMap((group) => {
    const isChecked = group.reviews.every((review) => Boolean(review.decision));
    if (shared && batchFilter === 'checked' && !isChecked) return [];
    if (shared && batchFilter === 'unchecked' && isChecked) return [];
    const visibleReviews = group.reviews.filter((review) => {
      if (matches) return matches.has(review.job_id);
      if (statusFilter !== 'all' && decisionStatus(review) !== statusFilter) return false;
      if (resultFilter !== 'all' && effectiveReviewStatus(review) !== resultFilter) return false;
      if (!normalizedSearch) return true;
      return `${formatBatchTitle(group)} ${review.file_name} ${review.issue_summary ?? ''} ${review.preview.summary ?? ''}`.toLocaleLowerCase().includes(normalizedSearch);
    });
    if (!visibleReviews.length) return [];
    const colorFilter = activeBatchColorFilters[group.id] ?? 'all';
    const colorView = reviewColorView(visibleReviews, colorFilter);
    return [{ ...group, reviews: colorView.reviews, colorCounts: colorView.counts, colorFilter }];
  }), [allGroups, shared, matches, batchFilter, normalizedSearch, resultFilter, statusFilter, activeBatchColorFilters]);
  const selectionScope = JSON.stringify([selectedClientId, publisherId, range, normalizedSearch, statusFilter, resultFilter, batchFilter, activeBatchColorFilters]);
  const isSelecting = selection?.scope === selectionScope;
  const visibleReviewIds = visibleGroups.flatMap(group => group.reviews.map(review => review.job_id));
  const selectedReviewIds = isSelecting ? visibleReviewIds.filter(id => selection.ids.has(id)) : [];
  const selectedReviewIdSet = new Set(selectedReviewIds);
  const selectedBatchIds = isSelecting ? allGroups
    .filter(group => group.kind === 'batch' && group.reviews.every(review => selectedReviewIdSet.has(review.job_id)))
    .map(group => group.id.slice('batch:'.length)) : [];
  const selectedBatchesHavePrivateCreatives = allGroups.some(group => selectedBatchIds.includes(group.id.slice('batch:'.length)) && group.reviews.some(review => review.released === false));
  const selectionHasProcessingBatch = reviews.some(review => selectedReviewIds.includes(review.job_id) && review.batch_complete === false);
  useEffect(() => setSelection(null), [selectionScope]);

  useEffect(() => {
    if (!selectedPortal) return;
    sessionStore.setItem(SELECTED_CLIENT_KEY, selectedPortal.client_id);
  }, [selectedPortal]);

  useEffect(() => {
    setExpandedGroups((current) => {
      const validIds = new Set(allGroups.map((group) => group.id));
      const next = new Set([...current].filter((id) => validIds.has(id)));
      if (!next.size && allGroups[0] && preferences.autoExpandNewestBatch) next.add(allGroups[0].id);
      return setsEqual(current, next) ? current : next;
    });
  }, [allGroups, preferences.autoExpandNewestBatch]);

  useEffect(() => {
    if (!selectedPortal) return;
    const visibleReviews = visibleGroups
      .filter((group) => expandedGroups.has(group.id))
      .flatMap((group) => group.reviews.slice(0, 9));
    for (const review of visibleReviews) {
      preloadClientReviewImage(selectedPortal.client_id, review.job_id);
      void queryClient.prefetchQuery({
        queryKey: ['client', selectedPortal.client_id, 'review', review.job_id],
        queryFn: () => getClientReview(selectedPortal.client_id, review.job_id),
        staleTime: 60_000,
      });
    }
  }, [visibleGroups, expandedGroups, queryClient, selectedPortal]);

  const decisionMutation = useMutation({
    mutationFn: ({ clientId, jobId, decision, feedbackNote, feedbackReason, feedbackScope, findingIndex }: {
      clientId: string;
      jobId: string;
    } & DecisionInput) => decideClientReview(
      clientId,
      jobId,
      decision,
      feedbackNote !== undefined || feedbackReason
        ? { note: feedbackNote, reason: feedbackReason, scope: feedbackScope, findingIndex }
        : undefined
    ),
    onSuccess: (decision, variables) => {
      updateReviewDecision(queryClient, variables.clientId, variables.jobId, decision);
      void queryClient.invalidateQueries({ queryKey: ['client', variables.clientId, 'reviews'] });
      void queryClient.invalidateQueries({ queryKey: ['client', variables.clientId, 'review', variables.jobId] });
    },
  });
  const bulkMutation = useMutation({
    mutationFn: async ({ clientId, jobIds }: { clientId: string; jobIds: string[] }) => {
      const results = await Promise.allSettled(jobIds.map(async (jobId) => {
        const decision = await decideClientReview(clientId, jobId, 'approved');
        updateReviewDecision(queryClient, clientId, jobId, decision);
      }));
      const failed = results.find((result) => result.status === 'rejected');
      if (failed?.status === 'rejected') throw failed.reason;
    },
    onSettled: (_data, _error, { clientId }) => {
      void queryClient.invalidateQueries({ queryKey: ['client', clientId] });
    },
  });

  const total = summary?.total ?? reviews.length;
  const groupCount = summary?.groups ?? allGroups.length;
  const counts = useMemo(() => summary ? { ...summary, all: summary.total } : ({
    all: reviews.length,
    approved: reviews.filter((review) => review.decision?.decision === 'approved').length,
    disapproved: reviews.filter((review) => review.decision?.decision === 'disapproved').length,
    pending: reviews.filter((review) => !review.decision).length,
  }), [reviews, summary]);
  const checkedBatches = summary?.checked ?? allGroups.filter((group) => group.reviews.every((review) => Boolean(review.decision))).length;
  const uncheckedBatches = groupCount - checkedBatches;
  const statusCounts = summary?.status ?? {
    green: reviews.filter((review) => effectiveReviewStatus(review) === 'green').length,
    yellow: reviews.filter((review) => effectiveReviewStatus(review) === 'yellow').length,
    red: reviews.filter((review) => effectiveReviewStatus(review) === 'red').length,
  };
  const aiStatusCounts = summary?.ai ?? {
    green: reviews.filter((review) => review.ai_status === 'green').length,
    yellow: reviews.filter((review) => review.ai_status === 'yellow').length,
    red: reviews.filter((review) => review.ai_status === 'red').length,
  };
  const decisionOverrides = summary?.overrides ?? reviews.filter(isClientOverride).length;
  const verifying = summary?.verifying ?? reviews.filter(inVerification).length;
  const automated = summary?.automated ?? reviews.filter(review => review.verification?.state === 'complete').length;
  function prefetchCreative(review: ClientReviewItem) {
    if (!selectedPortal) return;
    preloadClientReviewImage(selectedPortal.client_id, review.job_id);
    void queryClient.prefetchQuery({
      queryKey: ['client', selectedPortal.client_id, 'review', review.job_id],
      queryFn: () => getClientReview(selectedPortal.client_id, review.job_id),
      staleTime: 60_000,
    });
  }

  const activeFilters = [statusFilter, resultFilter, batchFilter, shared ? 'all' : range].filter(value => value !== 'all').length;
  const isFiltered = Boolean(search || activeFilters || hasBatchColorFilters);
  function resetFilters() {
    if (!shared) setRange('all');
    setSettledSearch('');
    setSearch('');
    setStatusFilter('all');
    setResultFilter('all');
    setBatchFilter('all');
    setBatchColorFilters(null);
  }

  function changeReviewView(reviewView: ClientReviewView) {
    setPreferences((current) => {
      const next = { ...current, reviewView };
      saveClientPreferences(next);
      return next;
    });
  }

  function changeBatchColor(groupId: string, color: ResultFilter) {
    setBatchColorFilters(current => {
      const values = current?.scope === batchColorScope ? { ...current.values } : {};
      if (color === 'all') delete values[groupId];
      else values[groupId] = color;
      return { scope: batchColorScope, values };
    });
  }

  const filterControls = (
    <>
      {!shared && <ReviewDates onApply={() => setFiltersOpen(false)} />}
      <CompactFilterMenu
        icon={<SlidersHorizontal />}
        label="Decision"
        onChange={value => { setStatusFilter(value); setFiltersOpen(false); }}
        options={[
          { count: counts.all, label: 'All', value: 'all' },
          { count: counts.pending, label: 'Pending', value: 'pending' },
          { count: counts.approved, label: 'Approved', value: 'approved' },
          { count: counts.disapproved, label: 'Disapproved', value: 'disapproved' },
        ]}
        value={statusFilter}
      />
      <CompactFilterMenu
        icon={<ShieldCheck />}
        label="Result"
        onChange={value => { setResultFilter(value); setFiltersOpen(false); }}
        options={[
          { count: total, label: 'All colors', value: 'all' },
          { count: statusCounts.green, label: 'Green', value: 'green' },
          { count: statusCounts.yellow, label: 'Yellow', value: 'yellow' },
          { count: statusCounts.red, label: 'Red', value: 'red' },
        ]}
        value={resultFilter}
      />
      <CompactFilterMenu
        icon={<Layers3 />}
        label="Batches"
        onChange={value => { setBatchFilter(value); setFiltersOpen(false); }}
        options={[
          { count: groupCount, label: 'All batches', value: 'all' },
          { count: uncheckedBatches, label: 'Needs review', value: 'unchecked' },
          { count: checkedBatches, label: 'Reviewed', value: 'checked' },
        ]}
        value={batchFilter}
      />
    </>
  );

  return (
    <ClientPortalFrame workspaceName={selectedPortal?.display_name}>
      {selectedPortal ? (
        <div className="grid gap-4">
          <section className="flex flex-wrap items-end justify-between gap-3">
            <div>
              <p className="hidden text-sm font-medium text-muted-foreground sm:block">Creative decisions</p>
              <h1 className="font-heading wrap-anywhere text-2xl font-semibold tracking-tight sm:text-3xl">{shared ? shared.title : 'Review queue'}</h1>
              <p className="mt-1 text-sm text-muted-foreground">{shared ? 'The creatives from your shared link, ready to review in your workspace.' : session.role === 'publisher' ? 'Check each result, then release a group or selected items to your advertiser.' : 'Track automatic decisions, check the evidence and override a result when needed.'}</p>
              {shared ? <div className="mt-2 flex flex-wrap items-center gap-3 text-sm">{!shared.token.startsWith('release.') && <CreativeDownloadButton token={shared.token} />}<Link to="/client/reviews" className="font-medium underline underline-offset-4">Show all creatives</Link>{!shared.token.startsWith('release.') && <a href={`/share/${encodeURIComponent(shared.token)}`} className="text-muted-foreground underline underline-offset-4">Back to shared preview</a>}</div> : null}
            </div>
            {selectedQuery?.data ? <div className="flex flex-wrap items-center gap-2">
              <MetricBadge label="total" value={total} />
              <MetricBadge label="red" tone="danger" value={statusCounts.red} />
              <MetricBadge label="yellow" tone="warning" value={statusCounts.yellow} />
              <MetricBadge label="green" tone="success" value={statusCounts.green} />
            </div> : null}
          </section>

          {shared && Number(firstPage?.unavailable_count) > 0 ? <p role="status" className="rounded-lg border p-3 text-sm text-muted-foreground">Some shared creatives are no longer available or are outside your account’s access.</p> : null}

          {firstPage && total > 0 ? (
            <>
              <Button type="button" variant="outline" className="h-10 justify-between sm:hidden" aria-expanded={summaryOpen} aria-controls="queue-summary" onClick={() => setSummaryOpen(!summaryOpen)}>
                {counts.pending} pending · {counts.approved + counts.disapproved} reviewed
                <span className="flex items-center gap-1 text-xs text-muted-foreground">Summary <ChevronDown className={cn(summaryOpen && 'rotate-180')} /></span>
              </Button>
              <div id="queue-summary" className={cn('gap-4 sm:grid', summaryOpen ? 'grid' : 'hidden')}>
                <section className="grid gap-px overflow-hidden rounded-xl border bg-border grid-cols-2 xl:grid-cols-4" aria-label="Decision summary">
                  <ReviewMetric icon={Files} label="Total reviews" value={total} detail={shared ? 'From shared link' : `${groupCount} group${groupCount === 1 ? '' : 's'}`} />
                  <ReviewMetric icon={CheckCircle2} label="Current green" value={statusCounts.green} detail={`${counts.approved} approved`} tone="success" />
                  <ReviewMetric icon={Clock3} label={verifying ? 'Pending' : 'Needs decision'} value={counts.pending} detail={verifying ? verifying + ' verifying' : counts.pending ? 'No final decision' : 'Everything reviewed'} tone="warning" />
                  <ReviewMetric icon={Sparkles} label={automated ? 'Automatic decisions' : 'Decision overrides'} value={automated || decisionOverrides} detail={automated ? 'Verified at release' : 'Different from AI'} tone="danger" />
                </section>

                <section className="grid gap-3 rounded-xl border bg-card p-3 shadow-xs lg:grid-cols-2" aria-label="Result layers">
                  <DecisionLayerLine
                    label="Final client decisions"
                    values={[
                      { label: 'Approved', tone: 'success', value: counts.approved },
                      { label: 'Pending', tone: 'warning', value: counts.pending },
                      { label: 'Disapproved', tone: 'danger', value: counts.disapproved },
                    ]}
                  />
                  <DecisionLayerLine
                    label="Original AdChecked assessment"
                    values={[
                      { label: 'Green', tone: 'success', value: aiStatusCounts.green },
                      { label: 'Yellow', tone: 'warning', value: aiStatusCounts.yellow },
                      { label: 'Red', tone: 'danger', value: aiStatusCounts.red },
                    ]}
                  />
                  <p className="text-xs text-muted-foreground lg:col-span-2">Green means approved and red means rejected once a decision is recorded. Pending items may still be under verification.</p>
                </section>
              </div>
            </>
          ) : null}

          <section
            aria-label={isSelecting ? 'Selection and filters' : 'Review filters'}
            className={cn('flex flex-wrap items-center gap-2 rounded-xl border bg-card p-2 shadow-xs max-[380px]:gap-1', isSelecting && 'max-lg:[&>:not(:first-child)]:hidden')}
          >
            <div role="group" aria-label="Select creatives" className={cn('flex flex-wrap items-center gap-2', isSelecting && 'max-xl:basis-full max-sm:gap-1.5 max-sm:[&_button]:h-9 max-sm:[&_button]:px-2')}>
              {isSelecting ? (
                <>
                  <Button type="button" size="sm" variant="outline" onClick={() => setSelection(null)}><X />Cancel</Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="selected"
                    disabled={!visibleReviewIds.length || selectedReviewIds.length === visibleReviewIds.length}
                    title={`Select all ${visibleReviewIds.length} loaded creatives matching the filters, including collapsed batches`}
                    onClick={() => setSelection({ scope: selectionScope, ids: new Set(visibleReviewIds) })}
                  >
                    <CheckCircle2 />{selectedQuery.hasNextPage ? 'Select loaded' : 'Select all'}
                  </Button>
                  <span className="text-xs tabular-nums text-muted-foreground" role="status" aria-live="polite">{selectedReviewIds.length} selected</span>
                  {selectedReviewIds.length > 0 ? (
                    <div className="flex flex-wrap items-center gap-2 max-sm:gap-1.5">
                      {session.role === 'publisher' && selectedReviewIds.length <= MAX_BATCH_ITEMS ? <ReleaseButton
                        jobIds={selectedReviewIds}
                        clientId={selectedPortal.client_id}
                        hasReleased={reviews.some(review => selectedReviewIds.includes(review.job_id) && review.released)}
                        emailBatchIds={selectedBatchIds.length <= 10 ? selectedBatchIds : undefined}
                        label="Release"
                        disabled={selectionHasProcessingBatch}
                        size="sm"
                      /> : null}
                      <ShareButton jobIds={selectedReviewIds} clientId={selectedPortal.client_id} label="Share" size="sm" disabled={session.role === 'publisher' && reviews.some(review => selectedReviewIds.includes(review.job_id) && review.released === false)} />
                      {session.role === 'publisher' && selectedBatchIds.length ? <EmailBatchesButton
                        clientId={selectedPortal.client_id}
                        initialBatchIds={selectedBatchIds}
                        disabled={selectedBatchIds.length > 10 || selectedBatchesHavePrivateCreatives || selectionHasProcessingBatch}
                        title={selectedBatchIds.length > 10 ? 'Select up to 10 whole batches for one email' : selectedBatchesHavePrivateCreatives ? 'Release the selected batches before emailing' : `Email ${selectedBatchIds.length} whole batch${selectedBatchIds.length === 1 ? '' : 'es'}`}
                      /> : null}
                    </div>
                  ) : null}
                </>
              ) : (
                <Button type="button" size="sm" variant="outline" className="h-9 max-[380px]:px-2" disabled={!visibleReviewIds.length} onClick={() => setSelection({ scope: selectionScope, ids: new Set() })}>
                  <CheckCircle2 />Select
                </Button>
              )}
            </div>
            <div className="relative min-w-0 flex-[1_1_11rem] max-lg:order-first max-lg:basis-full">
              <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
              <Input type="search" maxLength={300} aria-label="Search creatives" className="h-9 border-0 bg-muted/45 pl-9 shadow-none focus-visible:bg-background" value={search} placeholder="Search files, batches or summaries…" onChange={(event) => setSearch(event.currentTarget.value)} />
            </div>
            <div className="hidden lg:contents">{filterControls}</div>
            <Popover.Root open={filtersOpen} onOpenChange={setFiltersOpen}>
              <Popover.Trigger render={<Button variant={activeFilters ? 'selected' : 'outline'} size="sm" className="h-9 lg:hidden" />}>
                <SlidersHorizontal />Filters{activeFilters ? ` (${activeFilters})` : ''}
              </Popover.Trigger>
              <Popover.Portal>
                <Popover.Positioner className="z-50" sideOffset={6}>
                  <Popover.Popup className="grid max-h-[var(--available-height)] w-72 max-w-[calc(100vw-2rem)] gap-2 overflow-y-auto rounded-xl border bg-popover p-3 text-popover-foreground shadow-lg [&_button]:justify-between">
                    <Popover.Title className="text-sm font-semibold">Review filters</Popover.Title>
                    {filterControls}
                    {isFiltered && <Button variant="ghost" onClick={() => { resetFilters(); setFiltersOpen(false); }}>Clear filters</Button>}
                  </Popover.Popup>
                </Popover.Positioner>
              </Popover.Portal>
            </Popover.Root>
            <div className="flex items-center rounded-md border bg-background p-0.5 max-lg:ml-auto max-sm:[&_button]:size-8" aria-label="Creative layout">
              <Button
                type="button"
                size="icon-xs"
                variant={preferences.reviewView === 'grid' ? 'selected' : 'ghost'}
                aria-label="Grid view"
                aria-pressed={preferences.reviewView === 'grid'}
                title="Grid view"
                onClick={() => changeReviewView('grid')}
              >
                <Grid2X2 />
              </Button>
              <Button
                type="button"
                size="icon-xs"
                variant={preferences.reviewView === 'list' ? 'selected' : 'ghost'}
                aria-label="List view"
                aria-pressed={preferences.reviewView === 'list'}
                title="List view"
                onClick={() => changeReviewView('list')}
              >
                <Rows3 />
              </Button>
            </div>
            {isFiltered ? (
              <Button type="button" size="sm" variant="ghost" className="hidden lg:inline-flex" aria-label="Clear filters" onClick={resetFilters}>
                <X />Clear filters
              </Button>
            ) : null}
            <Button type="button" size="icon-sm" variant="ghost" className="max-sm:size-9" aria-label="Refresh reviews" title="Refresh reviews" disabled={selectedQuery.isFetching} onClick={() => void selectedQuery.refetch()}>
              <RefreshCw className={cn(selectedQuery.isFetching && 'animate-spin')} />
            </Button>
          </section>

          {selectedQuery.error ? (
            <Alert variant="destructive">
              <AlertCircle />
              <AlertTitle>{selectedQuery.isFetchNextPageError ? 'Could not load older reviews' : firstPage ? 'Refresh failed. Showing the last available reviews.' : 'Reviews unavailable'}</AlertTitle>
              <AlertDescription>{errorMessage(selectedQuery.error)}</AlertDescription>
              <AlertAction><Button type="button" size="xs" variant="outline" onClick={() => void (selectedQuery.isFetchNextPageError ? selectedQuery.fetchNextPage() : selectedQuery.refetch())}>Retry</Button></AlertAction>
            </Alert>
          ) : null}
          {selectedQuery.isLoading || selectedQuery.isPlaceholderData || (!shared && normalizedSearch !== filters.search) ? (
            <div className="grid gap-3"><Skeleton className="h-16" /><Skeleton className="h-16" /><Skeleton className="h-16" /></div>
          ) : !firstPage && selectedQuery.error ? null : visibleGroups.length ? (
            <div className="grid gap-3">
              {isFiltered || selectedQuery.hasNextPage || (pages?.length ?? 0) > 1 ? <p role="status" className="text-sm text-muted-foreground">
                {!shared && range !== 'all' && <span className="lg:hidden">{rangeLabel(range)} · </span>}
                Showing {visibleReviewIds.length} of {firstPage?.matching ?? total} {isFiltered ? 'matching ' : ''}creatives
                {isFiltered && !shared && (firstPage?.matching ?? total) !== total && <span> · Summary includes all {total} creatives in the date range</span>}
              </p> : null}
              {visibleGroups.map((group) => {
                const wholeGroup = allGroups.find(batch => batch.id === group.id) ?? group;
                const hasPrivateCreatives = wholeGroup.reviews.some(review => review.released === false);
                const batchProcessing = wholeGroup.reviews.some(review => review.batch_complete === false);
                const isExpanded = expandedGroups.has(group.id);
                const selectedCount = isSelecting ? group.reviews.filter(review => selection.ids.has(review.job_id)).length : 0;
                const red = group.reviews.filter((review) => effectiveReviewStatus(review) === 'red').length;
                const yellow = group.reviews.filter((review) => effectiveReviewStatus(review) === 'yellow').length;
                const green = group.reviews.filter((review) => effectiveReviewStatus(review) === 'green').length;
                const pending = wholeGroup.reviews.filter((review) => !review.decision).map((review) => review.job_id);
                const recommendedPending = group.reviews
                  .filter((review) => !review.decision && !review.verification && aiDecision(review) === 'approved')
                  .map((review) => review.job_id);
                return (
                  <Card key={group.id} className="gap-0 overflow-hidden py-0">
                    <div className="flex flex-wrap items-center gap-2 px-3 py-2.5 transition-colors hover:bg-muted/35">
                      <div className="flex min-w-0 flex-[1_1_18rem] items-center gap-2">
                        {isSelecting ? (
                          <label className="flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-full hover:bg-blue-500/10" title={`Select or deselect all creatives shown in ${formatBatchTitle(group)}`}>
                            <Checkbox
                              aria-label={`Select batch ${formatBatchTitle(group)}`}
                              checked={group.reviews.length > 0 && selectedCount === group.reviews.length}
                              disabled={!group.reviews.length}
                              indeterminate={selectedCount > 0 && selectedCount < group.reviews.length}
                              onChange={event => {
                                const checked = event.target.checked;
                                setSelection(current => {
                                  const ids = new Set(current?.scope === selectionScope ? current.ids : []);
                                  for (const review of group.reviews) {
                                    if (checked) ids.add(review.job_id);
                                    else ids.delete(review.job_id);
                                  }
                                  return { scope: selectionScope, ids };
                                });
                              }}
                            />
                          </label>
                        ) : null}
                        <button type="button" className="flex min-w-0 flex-1 items-center gap-3 text-left" aria-expanded={isExpanded} onClick={() => setExpandedGroups((current) => toggleSetValue(current, group.id))}>
                          {isExpanded ? <ChevronDown className="size-4 shrink-0" /> : <ChevronRight className="size-4 shrink-0" />}
                          <span className="min-w-0 truncate font-semibold">{formatBatchTitle(group)}</span>
                          <Badge variant="outline" className="hidden sm:inline-flex">{pending.length ? wholeGroup.reviews.every(r => r.decision || inVerification(r)) ? 'Verifying' : 'Needs review' : 'Reviewed'}</Badge>
                        </button>
                      </div>
                      {group.kind === 'batch' ? (
                        <Link
                          to="/client/$clientId/batches/$batchId"
                          params={{ clientId: selectedPortal.client_id, batchId: group.id.slice('batch:'.length) }}
                          className={buttonVariants({ variant: 'ghost', size: 'xs' })}
                        >
                          View insights
                        </Link>
                      ) : null}
                      {session.role === 'publisher' ? <ReleaseButton
                        batchId={group.kind === 'batch' ? group.id.slice('batch:'.length) : undefined}
                        jobIds={group.kind === 'batch' ? undefined : wholeGroup.reviews.map(review => review.job_id)}
                        clientId={selectedPortal.client_id}
                        hasReleased={wholeGroup.reviews.every(review => typeof review.released === 'boolean') ? wholeGroup.reviews.some(review => review.released) : undefined}
                        label={batchProcessing ? 'Batch processing' : group.kind === 'batch' ? 'Release batch' : 'Release group'}
                        disabled={batchProcessing}
                      /> : null}
                      <ShareButton
                        jobIds={wholeGroup.reviews.map(review => review.job_id)}
                        clientId={selectedPortal.client_id}
                        label={group.kind === 'batch' ? 'Share batch' : 'Share group'}
                        size="xs"
                        disabled={session.role === 'publisher' && (hasPrivateCreatives || batchProcessing)}
                        title={session.role === 'publisher' && (hasPrivateCreatives || batchProcessing) ? 'Finish and release the whole batch before sharing' : undefined}
                      />
                      {session.role === 'publisher' && group.kind === 'batch' ? <EmailBatchesButton
                        clientId={selectedPortal.client_id}
                        initialBatchId={group.id.slice('batch:'.length)}
                        size="xs"
                        disabled={hasPrivateCreatives || batchProcessing}
                        title={hasPrivateCreatives || batchProcessing ? 'Finish and release the whole batch before emailing' : `Email the whole ${formatBatchTitle(group)} batch`}
                      /> : null}
                      <div aria-label="Group results" className="flex flex-wrap items-center gap-x-3 gap-y-2 text-xs tabular-nums text-muted-foreground">
                        <BatchResultBar label={formatBatchTitle(group)} item={group.id.startsWith('upload:') ? wholeGroup.reviews[0]?.file_name.startsWith('Landing page:') ? 'page' : 'headline' : 'creative'} green={green} yellow={yellow} red={red} />
                        {isExpanded && session.role !== 'publisher' && recommendedPending.length > 0 ? (
                          <Button type="button" size="xs" variant="success" className="ml-1" disabled={bulkMutation.isPending} onClick={() => bulkMutation.mutate({ clientId: selectedPortal.client_id, jobIds: recommendedPending })}>
                            {bulkMutation.isPending ? <LoaderCircle className="animate-spin" /> : <Check />}
                            Approve recommendations ({recommendedPending.length})
                          </Button>
                        ) : null}
                      </div>
                    </div>
                    {isExpanded ? (
                      <CardContent className="border-t bg-[#e6eaf0] p-3 dark:bg-muted/40">
                        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                          <div role="group" aria-label={`Filter colors in ${formatBatchTitle(group)}`} className="flex flex-wrap gap-1">
                            {CLIENT_RESULT_FILTERS.map(color => (
                              <Button
                                key={color}
                                type="button"
                                size="sm"
                                variant={group.colorFilter === color ? 'selected' : 'outline'}
                                aria-pressed={group.colorFilter === color}
                                onClick={() => changeBatchColor(group.id, color)}
                                className={cn(
                                  group.colorFilter === color && color === 'red' && 'border-red-600/40 bg-red-100 text-red-900 hover:bg-red-200 dark:border-red-400/40 dark:bg-red-500/20 dark:text-red-200 dark:hover:bg-red-500/30',
                                  group.colorFilter === color && color === 'yellow' && 'border-amber-600/40 bg-amber-100 text-amber-900 hover:bg-amber-200 dark:border-amber-400/40 dark:bg-amber-500/20 dark:text-amber-200 dark:hover:bg-amber-500/30',
                                  group.colorFilter === color && color === 'green' && 'border-emerald-600/40 bg-emerald-100 text-emerald-900 hover:bg-emerald-200 dark:border-emerald-400/40 dark:bg-emerald-500/20 dark:text-emerald-200 dark:hover:bg-emerald-500/30',
                                )}
                              >
                                {color === 'all' ? 'All' : statusLabel(color)}
                                <span className="tabular-nums opacity-75">{group.colorCounts[color]}</span>
                              </Button>
                            ))}
                          </div>
                          <span role="status" className="text-xs text-muted-foreground">
                            {group.colorFilter === 'all' ? 'Grouped by color' : `${group.reviews.length} of ${group.colorCounts.all} shown`}
                          </span>
                        </div>
                        {!group.reviews.length ? (
                          <div className="grid justify-items-start gap-2 rounded-lg border border-dashed p-4 text-sm">
                            <p>No {group.colorFilter === 'all' ? '' : `${group.colorFilter} `}creatives match the current filters in this batch.</p>
                            <Button type="button" size="sm" variant="outline" onClick={() => changeBatchColor(group.id, 'all')}>Show all colors</Button>
                          </div>
                        ) : null}
                        {preferences.reviewView === 'list' && group.reviews.length > 0 ? (
                          <div className={cn('mb-1 hidden gap-3 px-3 text-[11px] font-medium uppercase tracking-wide text-muted-foreground min-[1200px]:grid', reviewRowColumns(session.role === 'publisher'))}>
                            <span>Creative</span>
                            <span>Result</span>
                            <span>Findings</span>
                            <span>Decision</span>
                            <span className="text-right">Actions</span>
                          </div>
                        ) : null}
                        <div className={cn(
                          'grid items-start',
                          preferences.density === 'compact' ? 'gap-1.5' : 'gap-3',
                          preferences.reviewView === 'grid'
                            ? 'grid-cols-[repeat(auto-fill,minmax(min(22rem,100%),1fr))]'
                            : 'grid-cols-1'
                        )}>
                          {group.reviews.map((review) => (
                            <CreativeReviewCard
                              key={review.job_id}
                              isSelecting={isSelecting}
                              isSelected={isSelecting && selection.ids.has(review.job_id)}
                              onSelectionChange={checked => setSelection(current => {
                                const ids = new Set(current?.scope === selectionScope ? current.ids : []);
                                if (checked) ids.add(review.job_id);
                                else ids.delete(review.job_id);
                                return { scope: selectionScope, ids };
                              })}
                              clientId={selectedPortal.client_id}
                              density={preferences.density}
                              isExpanded={expandedCreatives.has(review.job_id)}
                              isSaving={decisionMutation.isPending && decisionMutation.variables?.jobId === review.job_id}
                              review={review}
                              view={preferences.reviewView}
                              onDecide={(input) => decisionMutation.mutateAsync({ clientId: selectedPortal.client_id, jobId: review.job_id, ...input })}
                              onPrefetch={() => prefetchCreative(review)}
                              onToggle={() => {
                                prefetchCreative(review);
                                setExpandedCreatives((current) => toggleSetValue(current, review.job_id));
                              }}
                            />
                          ))}
                        </div>
                      </CardContent>
                    ) : null}
                  </Card>
                );
              })}
            </div>
          ) : (
            <div role="status" className="grid min-h-52 place-items-center rounded-xl border border-dashed bg-card p-6 text-center">
              <div className="grid max-w-sm gap-2">
                <FileText className="mx-auto size-7 text-muted-foreground" />
                {isFiltered || total ? <>
                  <p className="font-medium">No creatives match the current filters</p>
                  <Button variant="outline" className="mx-auto" onClick={resetFilters}>Show all creatives</Button>
                </> : shared ? <>
                  <p className="font-medium">No shared creatives available</p>
                  <p className="text-sm text-muted-foreground">These creatives may have been removed or your account may not have access.</p>
                </> : <>
                  <p className="font-medium">No creatives yet</p>
                  {session.role === 'publisher'
                    ? <Link to="/client/uploads" className={buttonVariants({ className: 'mx-auto' })}><Upload />Upload creatives</Link>
                    : <p className="text-sm text-muted-foreground">Creatives appear here when publishers release them for review.</p>}
                </>}
              </div>
            </div>
          )}
          {selectedQuery.hasNextPage && !selectedQuery.isFetchNextPageError && (
            <div className="flex justify-center">
              <Button type="button" variant="outline" disabled={selectedQuery.isFetching} onClick={() => void selectedQuery.fetchNextPage()}>
                {selectedQuery.isFetchingNextPage ? <LoaderCircle className="animate-spin" /> : <ChevronDown />}
                {selectedQuery.isFetchingNextPage ? 'Loading more reviews' : 'Load more'}
              </Button>
            </div>
          )}
          {bulkMutation.error ? <p role="alert" className="text-sm text-destructive">{errorMessage(bulkMutation.error)}</p> : null}
        </div>
      ) : null}
    </ClientPortalFrame>
  );
}

export function ClientPortalFrame({ children, workspaceName }: {
  children: ReactNode;
  workspaceName?: string;
}) {
  const { error, isSigningOut, logout, session } = useClientAuth();
  const { theme, toggleTheme } = useTheme();
  const navigate = useNavigate();
  const { clientId, publisherId, setClientId, setPublisherId } = useWorkspace();
  const pathname = useRouterState({ select: (state) => appPathname(state.location.pathname) });
  const canManageGuidelines = session.role === 'client';
  useWorkspaceActivity(pathname.match(/^\/client\/([^/]+)\/(?:batches|reviews)\//)?.[1] ?? clientId, pathname);
  const availableVerticals = useQuery({ queryKey: ['workspace-verticals', clientId], queryFn: () => listWorkspaceVerticals(clientId), enabled: Boolean(clientId), staleTime: 30_000 });
  const publishers = useQuery({ queryKey: ['publishers', clientId], queryFn: () => listPublishers(clientId), enabled: session.role !== 'publisher' && Boolean(clientId) && pathname !== '/client/guidelines' && pathname !== '/client/setup' });
  const [sidebarOpen, setSidebarOpen] = useState(() => {
    if (typeof window === 'undefined') return true;
    return localStore.getItem(CLIENT_SIDEBAR_OPEN_KEY) !== 'false';
  });
  const reviewQueueActive = pathname === '/client/reviews' || pathname.startsWith('/client/shared/')
    || /^\/client\/[^/]+\/(reviews|batches)\/[^/]+$/.test(pathname);
  const routeClientId = pathname.match(/^\/client\/([^/]+)\/(?:batches|reviews)\//)?.[1];
  const routePortal = session.portals.find((portal) => portal.client_id === routeClientId);
  const resolvedWorkspaceName = workspaceName
    ?? routePortal?.display_name
    ?? session.portals.find(portal => portal.client_id === clientId)?.display_name
    ?? session.portals[0]?.display_name;
  const signedInCompany = session.role === 'publisher'
    ? session.publisher_name ?? session.username
    : resolvedWorkspaceName;

  useEffect(() => {
    localStore.setItem(CLIENT_SIDEBAR_OPEN_KEY, String(sidebarOpen));
  }, [sidebarOpen]);

  return (
    <SidebarProvider open={sidebarOpen} onOpenChange={setSidebarOpen} className="bg-muted/20 text-foreground">
      <Sidebar collapsible="icon">
        <SidebarHeader className="p-3 group-data-[collapsible=icon]:p-2">
          <div className="flex h-10 items-center gap-1">
            <Link to="/client" aria-label="AdChecked workspace home" className="flex h-10 min-w-0 flex-1 items-center gap-2 overflow-hidden rounded-lg px-1.5 text-sidebar-foreground outline-none transition-[color,background-color,opacity] hover:bg-sidebar-accent focus-visible:ring-2 focus-visible:ring-sidebar-ring group-data-[collapsible=icon]:hidden">
              <span className="grid size-8 shrink-0 place-items-center rounded-lg bg-primary text-primary-foreground"><ScanSearch className="size-4" strokeWidth={2.2} /></span>
              <span className="grid min-w-0 leading-tight group-data-[collapsible=icon]:hidden">
                <span className="truncate font-heading text-sm font-semibold">AdChecked</span>
                <span className="truncate text-[10px] font-medium uppercase tracking-[0.14em] text-muted-foreground">{session.role === 'publisher' ? 'Publisher portal' : 'Advertiser portal'}</span>
              </span>
            </Link>
            <SidebarTrigger className="md:hidden" aria-label="Close navigation" title="Close navigation" />
          </div>
          <div className="grid gap-3 border-t pt-3 group-data-[collapsible=icon]:hidden">
            {session.role === 'publisher' ? (
              <div className="grid gap-1">
                <Label className="text-[11px] text-muted-foreground" htmlFor="sidebar-advertiser">Advertiser</Label>
                <Select
                  id="sidebar-advertiser"
                  className="w-full font-medium"
                  value={clientId}
                  onValueChange={(value) => {
                    setClientId(value);
                    void navigate({ to: pathname === '/client/uploads' ? '/client/uploads' : '/client' });
                  }}
                  options={session.portals.map((portal) => ({ value: portal.client_id, label: portal.display_name }))}
                  menuLabel="Switch advertiser"
                />
              </div>
            ) : (
              <div className="grid gap-1">
                <Label className="text-[11px] text-muted-foreground" htmlFor="sidebar-publisher">Publisher</Label>
                <Select
                  id="sidebar-publisher"
                  className="w-full"
                  icon={<Users />}
                  menuLabel="Switch publisher"
                  value={publisherId}
                  active={publisherId !== 'all'}
                  onValueChange={(value) => {
                    setPublisherId(value);
                    if (
                      !['/client', '/client/reviews'].includes(pathname) &&
                      !pathname.startsWith('/client/verticals/')
                    )
                      void navigate({ to: '/client/reviews' });
                  }}
                  options={[
                    { value: 'all', label: 'All publishers' },
                    ...(publishers.data?.map((publisher) => ({
                      value: publisher.publisherId,
                      label: `${publisher.name}${publisher.status === 'suspended' ? ' (suspended)' : ''}`,
                    })) ?? []),
                  ]}
                />
                {publishers.error ? <p className="text-xs text-destructive">Publisher list unavailable</p> : null}
              </div>
            )}
          </div>
        </SidebarHeader>
        <SidebarContent>
          <nav aria-label="Workspace navigation">
            <SidebarGroup>
              <SidebarGroupLabel className="uppercase tracking-[0.12em]">Performance</SidebarGroupLabel>
              <SidebarGroupContent>
                <SidebarMenu>
                  <SidebarMenuItem>
                    <SidebarMenuButton aria-current={pathname === '/client' ? 'page' : undefined} isActive={pathname === '/client'} tooltip="Overview" onClick={() => void navigate({ to: '/client' })}>
                      <Gauge />
                      <span>Overview</span>
                    </SidebarMenuButton>
                  </SidebarMenuItem>
                  {(availableVerticals.data ?? []).filter(row => row.enabled !== false).map(row => <SidebarMenuItem key={row.verticalId}>
                    <SidebarMenuButton aria-current={pathname === `/client/verticals/${row.verticalId}` ? 'page' : undefined} isActive={pathname === `/client/verticals/${row.verticalId}`} tooltip={`${row.offerName ?? row.name} performance`} onClick={() => void navigate({ to: '/client/verticals/$verticalId', params: { verticalId: row.verticalId } })}>{row.verticalId === 'auto-insurance' ? <CarFront /> : row.verticalId === 'home-insurance' ? <Home /> : <Layers3 />}<span>{row.offerName ?? row.name}</span></SidebarMenuButton>
                  </SidebarMenuItem>)}
                </SidebarMenu>
              </SidebarGroupContent>
            </SidebarGroup>
            <SidebarGroup>
              <SidebarGroupLabel className="uppercase tracking-[0.12em]">Workspace</SidebarGroupLabel>
              <SidebarGroupContent>
                <SidebarMenu>
                  {session.role === 'publisher' ? (
                    <SidebarMenuItem>
                      <SidebarMenuButton aria-current={pathname === '/client/uploads' ? 'page' : undefined} isActive={pathname === '/client/uploads'} tooltip="Uploads & progress" onClick={() => void navigate({ to: '/client/uploads' })}>
                        <Upload />
                        <span>Uploads & progress</span>
                      </SidebarMenuButton>
                    </SidebarMenuItem>
                  ) : null}
                  <SidebarMenuItem>
                    <SidebarMenuButton aria-current={reviewQueueActive ? 'page' : undefined} isActive={reviewQueueActive} tooltip="Review queue" onClick={() => void navigate({ to: '/client/reviews' })}>
                      <Files />
                      <span>Review queue</span>
                    </SidebarMenuButton>
                  </SidebarMenuItem>
                  {canManageGuidelines && supportsOfferManagement(clientId) && <SidebarMenuItem>
                    <SidebarMenuButton aria-current={pathname === '/client/offers' ? 'page' : undefined} isActive={pathname === '/client/offers'} tooltip="Offers" onClick={() => void navigate({ to: '/client/offers' })}>
                      <Tags /><span>Offers</span>
                    </SidebarMenuButton>
                  </SidebarMenuItem>}
                  {session.role !== 'publisher' ? (
                    <SidebarMenuItem>
                      <SidebarMenuButton aria-current={pathname === '/client/publishers' ? 'page' : undefined} isActive={pathname === '/client/publishers'} tooltip="Publishers" onClick={() => void navigate({ to: '/client/publishers' })}>
                        <Users />
                        <span>Publishers</span>
                      </SidebarMenuButton>
                    </SidebarMenuItem>
                  ) : null}
                  <SidebarMenuItem>
                    <SidebarMenuButton aria-current={pathname === '/client/shares' ? 'page' : undefined} isActive={pathname === '/client/shares'} tooltip="Shared links" onClick={() => void navigate({ to: '/client/shares' })}>
                      <Link2 />
                      <span>Shared links</span>
                    </SidebarMenuButton>
                  </SidebarMenuItem>
                </SidebarMenu>
              </SidebarGroupContent>
            </SidebarGroup>
          </nav>
        </SidebarContent>
        <SidebarFooter className="gap-3 border-t border-sidebar-border p-3 group-data-[collapsible=icon]:p-2">
          <nav aria-label="Account navigation">
            <SidebarMenu>
              {canManageGuidelines && !isDemo() ? <SidebarMenuItem><SidebarMenuButton aria-current={pathname === '/client/approvals' ? 'page' : undefined} isActive={pathname === '/client/approvals'} tooltip="Automatic approvals" onClick={() => void navigate({ to: '/client/approvals' })}><ShieldCheck /><span>Automatic approvals</span></SidebarMenuButton></SidebarMenuItem> : null}
              {canManageGuidelines ? <SidebarMenuItem><SidebarMenuButton aria-current={pathname === '/client/guidelines' ? 'page' : undefined} isActive={pathname === '/client/guidelines'} tooltip="Guidelines" onClick={() => void navigate({ to: '/client/guidelines' })}><BookOpen /><span>Guidelines</span></SidebarMenuButton></SidebarMenuItem> : null}
              {session.role !== 'publisher' ? (
                <SidebarMenuItem>
                  <SidebarMenuButton aria-current={pathname === '/client/plan' ? 'page' : undefined} isActive={pathname === '/client/plan'} tooltip="Plan & usage" onClick={() => void navigate({ to: '/client/plan' })}>
                    <CreditCard />
                    <span>Plan & usage</span>
                  </SidebarMenuButton>
                </SidebarMenuItem>
              ) : null}
              <SidebarMenuItem>
                <SidebarMenuButton aria-current={pathname === '/client/settings' ? 'page' : undefined} isActive={pathname === '/client/settings'} tooltip="Settings" onClick={() => void navigate({ to: '/client/settings' })}>
                  <Settings2 />
                  <span>Settings</span>
                </SidebarMenuButton>
              </SidebarMenuItem>
              <SidebarMenuItem>
                <SidebarMenuButton tooltip={theme === 'dark' ? 'Light mode' : 'Dark mode'} onClick={toggleTheme}>
                  {theme === 'dark' ? <Sun /> : <Moon />}
                  <span>{theme === 'dark' ? 'Light mode' : 'Dark mode'}</span>
                </SidebarMenuButton>
              </SidebarMenuItem>
              <SidebarMenuItem>
                <SidebarMenuButton tooltip="Sign out" disabled={isSigningOut} onClick={() => void logout()}>
                  {isSigningOut ? <LoaderCircle className="animate-spin" /> : <LogOut />}
                  <span>{isSigningOut ? 'Signing out' : 'Sign out'}</span>
                </SidebarMenuButton>
              </SidebarMenuItem>
            </SidebarMenu>
          </nav>
          {error ? <p role="alert" className="max-w-60 text-xs text-destructive group-data-[collapsible=icon]:hidden">{error}</p> : null}
          <div role="group" aria-label="Signed-in company" className="rounded-lg border border-sidebar-border bg-card/60 p-3 text-xs leading-5 group-data-[collapsible=icon]:hidden">
            <p className="truncate font-medium" title={signedInCompany}>{signedInCompany}</p>
            {session.role !== 'publisher' && (routePortal?.client_id ?? clientId) === 'smart-financial' ? (
              <p className="truncate text-muted-foreground" title="Brittany Belezos">Brittany Belezos</p>
            ) : null}
            {session.role !== 'publisher' && (routePortal?.client_id ?? clientId) === 'kissterra' ? (
              <p className="truncate text-muted-foreground" title="Oren Even">Oren Even</p>
            ) : null}
            {session.role !== 'publisher' && (routePortal?.client_id ?? clientId) === 'lead-economy' ? (
              <p className="truncate text-muted-foreground" title="Lilia and Alyssa">Lilia and Alyssa</p>
            ) : null}
          </div>
        </SidebarFooter>
        <ClientSidebarBorderTrigger />
        <SidebarRail />
      </Sidebar>
      <SidebarInset className="min-w-0 bg-muted/20">
        <ClientMobileHeader theme={theme} onToggleTheme={toggleTheme} />
        <div className="min-w-0 p-4 sm:p-5 xl:p-6">{children}</div>
      </SidebarInset>
    </SidebarProvider>
  );
}

function ClientMobileHeader({ theme, onToggleTheme }: { theme: string; onToggleTheme: () => void }) {
  const { openMobile } = useSidebar();
  const label = openMobile ? 'Close navigation' : 'Open navigation';

  return (
    <header className="sticky top-0 z-20 flex h-14 items-center gap-3 border-b bg-background/90 px-4 backdrop-blur md:hidden">
      <SidebarTrigger className="-ml-1" aria-expanded={openMobile} aria-haspopup="dialog" aria-label={label} title={label} />
      <Link to="/client" className="flex items-center gap-2 font-heading text-sm font-semibold">
        <ScanSearch className="size-4" strokeWidth={2.2} />
        AdChecked
      </Link>
      <Button className="ml-auto size-10" variant="ghost" size="icon" onClick={onToggleTheme} aria-label={`Switch to ${theme === 'dark' ? 'light' : 'dark'} mode`}>
        {theme === 'dark' ? <Sun /> : <Moon />}
      </Button>
    </header>
  );
}

function ClientSidebarBorderTrigger() {
  const { open } = useSidebar();
  const label = open ? 'Collapse navigation' : 'Expand navigation';

  return (
    <SidebarTrigger
      className="absolute top-5 -right-3.5 z-30 hidden size-7 rounded-full border border-sidebar-border bg-background shadow-sm hover:bg-muted md:inline-flex group-data-[collapsible=icon]:top-3 group-data-[collapsible=icon]:right-2 group-data-[collapsible=icon]:size-8"
      aria-label={label}
      title={`${label} (Ctrl+B)`}
    />
  );
}

// Keep save state with the creative: a shared mutation observer only tracks its
// latest call and can hide failures when reviewers work on multiple creatives.
function useDecisionSave(onDecide: (input: DecisionInput) => Promise<unknown>) {
  const pending = useRef(false);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  async function saveDecision(input: DecisionInput): Promise<boolean> {
    if (pending.current) return false;
    pending.current = true;
    setSaving(true);
    setSaveError(null);
    try {
      await onDecide(input);
      return true;
    } catch (error) {
      setSaveError(errorMessage(error));
      return false;
    } finally {
      pending.current = false;
      setSaving(false);
    }
  }
  return { saveDecision, saving, saveError };
}

function CreativeReviewCard({ clientId, density, isExpanded, isSaving: externallySaving, isSelecting, isSelected, onSelectionChange, onDecide, onPrefetch, onToggle, review, view }: {
  clientId: string;
  density: ClientPreferences['density'];
  isSelecting: boolean;
  isSelected: boolean;
  onSelectionChange: (checked: boolean) => void;
  isExpanded: boolean;
  isSaving: boolean;
  onDecide: (input: DecisionInput) => Promise<unknown>;
  onPrefetch: () => void;
  onToggle: () => void;
  review: ClientReviewItem;
  view: ClientReviewView;
}) {
  const { session } = useClientAuth();
  const { saveDecision, saving, saveError } = useDecisionSave(onDecide);
  const isSaving = externallySaving || saving;
  const [draftDecision, setDraftDecision] = useState<Exclude<ClientDecisionValue, 'pending'> | null>(null);
  const [draftNote, setDraftNote] = useState(review.decision?.feedback_note ?? '');
  const [isNoteOpen, setIsNoteOpen] = useState(false);
  const effectiveStatus = effectiveReviewStatus(review);

  useEffect(() => {
    setDraftNote(review.decision?.feedback_note ?? '');
  }, [review.decision?.feedback_note, review.job_id]);

  function chooseDecision(decision: Exclude<ClientDecisionValue, 'pending'>) {
    if (review.ai_status !== 'yellow' && decision !== aiDecision(review)) {
      setDraftDecision(decision);
      return;
    }
    setDraftDecision(null);
    void saveDecision({ decision, ...(draftNote.trim() ? { feedbackNote: draftNote.trim() } : {}) });
  }

  function resetDecision() {
    if (review.verification?.state === 'complete' && !window.confirm('Reset this automatic decision to pending so you can decide manually?')) return;
    setDraftDecision(null);
    setIsNoteOpen(false);
    void saveDecision({ decision: 'pending' });
  }

  const reportAction = session.role === 'publisher' && review.released === false
    ? <Link to="/client/$clientId/reviews/$jobId" params={{ clientId, jobId: review.job_id }}
        className={buttonVariants({ size: 'xs', variant: 'outline', className: 'max-sm:h-9' })}><FileText />View report</Link>
    : <ShareButton jobIds={[review.job_id]} clientId={clientId} size="xs" label="Share" />;

  return (
    <article className={cn(
      'self-start overflow-hidden rounded-xl border border-l-[5px] bg-card shadow-xs transition-colors',
      effectiveStatus === 'green' && 'border-l-emerald-500 dark:border-l-emerald-400',
      effectiveStatus === 'yellow' && 'border-l-amber-500 dark:border-l-amber-400',
      effectiveStatus === 'red' && 'border-l-red-500 dark:border-l-red-400',
      isExpanded && 'ring-1 ring-ring/30',
      isSelected && 'ring-2 ring-blue-500/60'
    )} onFocusCapture={onPrefetch} onPointerEnter={onPrefetch}>
      <div className={cn(
        'gap-2',
        density === 'compact' ? 'p-2' : 'p-3',
        view === 'list'
          ? cn('grid grid-cols-[minmax(0,1fr)_auto] items-center gap-3', reviewRowColumns(session.role === 'publisher'))
          : 'grid'
      )}>
        <div className={cn('flex min-w-0 items-center gap-2', view === 'list' && 'col-span-2 min-[1200px]:col-span-1')}>
          <button type="button" className="flex min-w-0 flex-1 items-center gap-2 rounded-md py-1 text-left transition-colors hover:bg-muted/60" aria-expanded={isExpanded} onClick={onToggle}>
            {isExpanded ? <ChevronDown className="size-4 shrink-0" /> : <ChevronRight className="size-4 shrink-0" />}
            <span className={cn('text-sm font-medium', review.media_kind === 'copy_only' ? 'wrap-anywhere' : 'truncate')} title={review.file_name}>
              {review.upload_index != null ? `${review.upload_index + 1}. ` : ''}{review.file_name}
            </span>
          </button>
          {isSelecting ? (
            <label className="flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-full hover:bg-blue-500/10" title={isSelected ? 'Deselect creative' : 'Select creative'}>
              <Checkbox aria-label={`Select ${review.file_name}`} checked={isSelected} onChange={event => onSelectionChange(event.target.checked)} />
            </label>
          ) : null}
        </div>
        {view === 'list' ? <div><StatusBadge status={effectiveStatus} /></div> : null}
        {view === 'list' ? <span className="text-xs tabular-nums text-muted-foreground max-[1199px]:justify-self-end">{review.preview.finding_count} finding{review.preview.finding_count === 1 ? '' : 's'}</span> : null}
        {view === 'list' ? <div className={session.role !== 'publisher' ? 'col-span-2 min-[1200px]:col-span-1' : undefined}>{review.verification && review.verification.state !== 'cancelled' ? <VerificationBadge review={review} /> : session.role === 'publisher' ? <Badge variant="outline">{review.decision?.decision ?? (review.released === false ? 'Private' : 'Awaiting advertiser')}</Badge> : review.decision ? <ClientDecisionBadge decision={review.decision.decision} /> : <Badge variant="outline">Pending</Badge>}</div> : null}
        <div className={cn('min-w-0', view === 'grid' ? 'grid gap-3' : cn('flex flex-wrap items-center gap-2', session.role === 'publisher' ? 'justify-end' : 'col-span-2 min-[1200px]:col-span-1 min-[1200px]:justify-end'))}>
          {view === 'grid' && density !== 'compact' && !isExpanded ? (
            <p className="line-clamp-2 wrap-anywhere text-sm leading-5 text-muted-foreground">{review.verification?.state === 'complete' ? review.verification.message || review.verification.tie?.explanation || review.verification.second?.explanation : review.issue_summary || review.preview.summary}</p>
          ) : null}
          {view === 'grid' ? (
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2">
                <StatusBadge status={effectiveStatus} />
                {review.verification && review.verification.state !== 'cancelled' ? <VerificationBadge review={review} /> : session.role === 'publisher' ? <Badge variant="outline">{review.decision?.decision ?? (review.released === false ? 'Private' : 'Awaiting advertiser')}</Badge> : review.decision ? <ClientDecisionBadge decision={review.decision.decision} /> : <Badge variant="outline">Pending</Badge>}
              </div>
              {reportAction}
            </div>
          ) : reportAction}
          {session.role !== 'publisher' && !inVerification(review) ? <div role="group" aria-label={`Decision for ${review.file_name}`} className={cn('flex flex-wrap items-center gap-2', view === 'grid' && 'border-t pt-3')}>
          {review.decision ? (
            <>
              <Button type="button" size={view === 'grid' ? 'sm' : 'xs'} className={view === 'grid' ? 'min-h-11 flex-1 sm:min-h-9' : undefined} variant="ghost" disabled={isSaving} onClick={() => setIsNoteOpen((open) => !open)}>
                <MessageSquareText />{review.decision.feedback_note ? 'Edit note' : 'Add note'}
              </Button>
              <Button type="button" size={view === 'grid' ? 'sm' : 'xs'} className={view === 'grid' ? 'min-h-11 flex-1 sm:min-h-9' : undefined} variant="outline" disabled={isSaving} onClick={resetDecision}>
                <RotateCcw />{review.verification?.state === 'complete' ? 'Override' : 'Reset'}
              </Button>
            </>
          ) : (
            <>
              <Button type="button" size={view === 'grid' ? 'sm' : 'xs'} className={view === 'grid' ? 'min-h-11 flex-1 sm:min-h-9' : undefined} variant="success" disabled={isSaving} onClick={() => chooseDecision('approved')}>{isSaving ? <LoaderCircle className="animate-spin" /> : <Check />}Approve</Button>
              <Button type="button" size={view === 'grid' ? 'sm' : 'xs'} className={view === 'grid' ? 'min-h-11 flex-1 sm:min-h-9' : undefined} variant="destructive" disabled={isSaving} onClick={() => chooseDecision('disapproved')}><X />Disapprove</Button>
              <Button type="button" size={view === 'grid' ? 'sm' : 'xs'} className={view === 'grid' ? 'min-h-11 sm:min-h-9' : undefined} variant="ghost" disabled={isSaving} onClick={() => setIsNoteOpen((open) => !open)}>
                <MessageSquareText />{draftNote ? 'Edit note' : 'Add note'}
              </Button>
            </>
          )}
          </div> : null}
        </div>
      </div>
      {saveError ? <p role="alert" className="px-3 text-sm text-destructive">Decision not saved: {saveError}</p> : null}
      {isNoteOpen ? (
        <DecisionNoteEditor
          initialNote={draftNote}
          isSaving={isSaving}
          onCancel={() => setIsNoteOpen(false)}
          onSave={(note) => {
            setDraftNote(note);
            if (review.decision) {
              void saveDecision({
                decision: review.decision.decision,
                feedbackNote: note,
                ...(review.decision.feedback_reason ? { feedbackReason: review.decision.feedback_reason } : {}),
                ...(review.decision.feedback_scope ? { feedbackScope: review.decision.feedback_scope } : {}),
                ...(review.decision.finding_index != null ? { findingIndex: review.decision.finding_index } : {}),
              }).then(saved => { if (saved) setIsNoteOpen(false); });
            } else {
              setIsNoteOpen(false);
            }
          }}
          pending={!review.decision}
          review={review}
        />
      ) : null}
      {draftDecision ? (
        <FeedbackForm
          clientId={clientId}
          decision={draftDecision}
          error={saveError}
          initialNote={draftNote}
          isSaving={isSaving}
          review={review}
          onCancel={() => setDraftDecision(null)}
          onSubmit={(feedbackReason, feedbackNote, feedbackScope, findingIndex) => {
            void saveDecision({ decision: draftDecision, feedbackNote, feedbackReason, feedbackScope, findingIndex })
              .then(saved => { if (saved) setDraftDecision(null); });
          }}
        />
      ) : null}
      {isExpanded ? <InlineCreativeDetails clientId={clientId} review={review} /> : null}
    </article>
  );
}

function InlineCreativeDetails({ clientId, review }: { clientId: string; review: ClientReviewItem }) {
  const { preview } = review;
  const detail = useQuery({ queryKey: ['client', clientId, 'review', review.job_id], queryFn: () => getClientReview(clientId, review.job_id), staleTime: 60_000 });
  return (
    <div className="grid min-w-0 gap-4 border-t bg-muted/10 p-3 wrap-anywhere">
      {review.media_kind !== 'copy_only' && <CreativeThumbnail
        alt={`Preview of ${review.file_name}`}
        className="h-64 w-full rounded-lg"
        clientId={clientId}
        driveUrl={preview.google_drive_url}
        fileName={review.file_name}
        jobId={review.job_id}
        mediaKind={review.media_kind}
      />}
      <div className="grid gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <StatusBadge status={effectiveReviewStatus(review)} />
          {effectiveReviewStatus(review) !== review.ai_status ? <Badge variant="outline">AdChecked: {statusLabel(review.ai_status)}</Badge> : null}
          <Badge variant="outline">{preview.finding_count} finding{preview.finding_count === 1 ? '' : 's'}</Badge>
        </div>
        <p className="text-sm leading-6 text-muted-foreground">{preview.summary}</p>
        {review.decision?.feedback_note ? <p className="rounded-lg border bg-background/70 p-2 text-xs leading-5"><span className="font-semibold">Decision note:</span> {review.decision.feedback_note}</p> : null}
        {!review.decision && review.previous_decision?.feedback_note ? <p className="rounded-lg border bg-background/70 p-2 text-xs leading-5 text-muted-foreground"><span className="font-semibold text-foreground">Previous decision note:</span> {review.previous_decision.feedback_note}</p> : null}
      </div>
      <div className="grid gap-2">
        <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">Flags</p>
        {preview.findings.length ? (
          <ul className="grid gap-2">
            {preview.findings.map((finding, index) => <li key={`${review.job_id}-${index}`} className="border-l-2 border-yellow-500 pl-3 text-sm leading-5">{finding}</li>)}
          </ul>
        ) : <p className="text-sm text-muted-foreground">No policy flags were found.</p>}
      </div>
      <ReviewVerification review={detail.data?.review ?? review} clientId={clientId} />
      {detail.data?.report.landing_page
        ? <p className="wrap-anywhere text-xs text-muted-foreground">{detail.data.report.landing_page.url} · {detail.data.report.landing_page.images_read} images captured</p>
        : <CreativeTextPanel text={detail.data?.creative_text} />}
      <div className="flex flex-wrap gap-2">
        {preview.google_drive_url ? <a className={buttonVariants({ variant: 'outline', size: 'sm' })} href={preview.google_drive_url} target="_blank" rel="noreferrer"><ExternalLink />Open in Drive</a> : null}
        <Link to="/client/$clientId/reviews/$jobId" params={{ clientId, jobId: review.job_id }} aria-label={`Open full review for ${review.file_name}`} className={buttonVariants({ size: 'sm' })}><FileText />View full details</Link>
      </div>
    </div>
  );
}

function ClientReviewDetail() {
  const { clientId, jobId } = useParams({ from: '/client/$clientId/reviews/$jobId' });
  const { session } = useClientAuth();
  const queryClient = useQueryClient();
  const portal = session.portals.find((candidate) => candidate.client_id === clientId);
  const query = useQuery({
    queryKey: ['client', clientId, 'review', jobId],
    queryFn: () => getClientReview(clientId, jobId),
    enabled: Boolean(portal),
    refetchOnWindowFocus: true,
    refetchInterval: query => query.state.data && inVerification(query.state.data.review) ? 5_000 : 30_000,
    staleTime: 60_000,
  });
  const decisionMutation = useMutation({
    mutationFn: ({ decision, feedbackNote, feedbackReason, feedbackScope, findingIndex }: DecisionInput) => decideClientReview(
      clientId,
      jobId,
      decision,
      feedbackNote !== undefined || feedbackReason
        ? { note: feedbackNote, reason: feedbackReason, scope: feedbackScope, findingIndex }
        : undefined
    ),
    onSuccess: (decision) => {
      updateReviewDecision(queryClient, clientId, jobId, decision);
      void queryClient.invalidateQueries({ queryKey: ['client', clientId, 'reviews'] });
      void queryClient.invalidateQueries({ queryKey: ['client', clientId, 'review', jobId] });
    },
  });

  if (!portal) {
    return (
      <ClientPortalFrame>
        <Alert variant="destructive"><LockKeyhole /><AlertTitle>Review unavailable</AlertTitle><AlertDescription>You do not have access to this workspace.</AlertDescription><AlertAction><Link to="/client/reviews" className={buttonVariants({ variant: 'outline', size: 'xs' })}>Back to reviews</Link></AlertAction></Alert>
      </ClientPortalFrame>
    );
  }
  if (query.isLoading) return <ClientPortalFrame><div className="grid gap-4"><Skeleton className="h-36" /><Skeleton className="h-96" /></div></ClientPortalFrame>;
  if (!query.data) {
    return (
      <ClientPortalFrame>
        <Alert variant="destructive"><AlertCircle /><AlertTitle>Creative unavailable</AlertTitle><AlertDescription>{query.error ? errorMessage(query.error) : 'This creative could not be loaded.'}</AlertDescription><AlertAction><Link to="/client/reviews" className={buttonVariants({ variant: 'outline', size: 'xs' })}>Back to reviews</Link></AlertAction></Alert>
      </ClientPortalFrame>
    );
  }

  const { evidence_frames: evidenceFrames, google_drive_url: googleDriveUrl, report, review } = query.data;
  const headline = review.media_kind === 'copy_only' && review.file_name.startsWith('Headline: ');
  const fullHeadline = headline && query.data.creative_text?.ad_copy && query.data.creative_text.ad_copy.length <= 300
    ? query.data.creative_text.ad_copy : null;
  const title = report.landing_page ? report.landing_page.destination.split('?')[0].replace(/^https:\/\//, '') : fullHeadline || review.file_name;
  return (
    <ClientPortalFrame>
      <div className="mx-auto grid w-full min-w-0 max-w-7xl gap-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <Link to="/client/reviews" className={buttonVariants({ variant: 'outline', size: 'sm' })} onClick={() => sessionStore.setItem(SELECTED_CLIENT_KEY, clientId)}>Back to reviews</Link>
          <div className="flex flex-wrap gap-2">{session.role !== 'publisher' || review.released !== false ? <ShareButton jobIds={[jobId]} clientId={clientId} label="Share report" /> : null}{session.role !== 'publisher' ? <DecisionControl clientId={clientId} review={review} isSaving={decisionMutation.isPending} onDecide={(input) => decisionMutation.mutateAsync(input)} /> : <Badge variant="outline">{review.decision?.decision ?? (review.released === false ? 'Private' : 'Awaiting advertiser')}</Badge>}</div>
        </div>

        <Card>
          <CardHeader className="max-sm:flex max-sm:flex-col">
            <CardTitle as="h1" className="min-w-0 max-w-full wrap-anywhere text-xl">{title}</CardTitle>
            <CardDescription>{formatDateTime(review.created_at)} · {report.landing_page ? 'Landing page' : headline ? 'Headline' : mediaLabel(review.media_kind)}</CardDescription>
            <CardAction className="max-sm:mt-1">{review.verification ? <Badge variant="outline">Initial review · {statusLabel(review.ai_status)}</Badge> : <AiRecommendation status={review.ai_status} />}</CardAction>
          </CardHeader>
          <CardContent className="flex flex-col gap-4 sm:flex-row">
            {review.media_kind !== 'copy_only' ? (
              <CreativeThumbnail
                alt={`Preview of ${review.file_name}`}
                className="h-36 w-28 sm:h-40 sm:w-32"
                clientId={clientId}
                driveUrl={googleDriveUrl}
                fileName={review.file_name}
                jobId={review.job_id}
                mediaKind={review.media_kind}
              />
            ) : null}
            <div className="grid min-w-0 content-start gap-3 wrap-anywhere">
              <p className="max-w-3xl text-sm leading-6 text-muted-foreground">{report.summary}</p>
              <div className="flex flex-wrap gap-2"><StatusBadge status={effectiveReviewStatus(review)} />{effectiveReviewStatus(review) !== review.ai_status ? <Badge variant="outline">AdChecked: {statusLabel(review.ai_status)}</Badge> : null}{review.decision ? <ClientDecisionBadge decision={review.decision.decision} /> : <Badge variant="outline">{review.released === false ? 'Unreleased' : 'Pending'}</Badge>}<Badge variant="outline">{report.findings.length} finding{report.findings.length === 1 ? '' : 's'}</Badge>{isClientOverride(review) ? <Badge variant="secondary">Different from recommendation</Badge> : null}</div>
              {review.decision?.feedback_note ? <p className="max-w-3xl rounded-lg border bg-muted/20 p-3 text-sm leading-6"><span className="font-semibold">Decision note:</span> {review.decision.feedback_note}</p> : null}
              {!review.decision && review.previous_decision?.feedback_note ? <p className="max-w-3xl rounded-lg border bg-muted/20 p-3 text-sm leading-6 text-muted-foreground"><span className="font-semibold text-foreground">Previous decision note:</span> {review.previous_decision.feedback_note}</p> : null}
              <div className="flex flex-wrap items-center gap-2">
                <ClientPdfDownloadButton clientId={clientId} jobId={jobId} />
                {googleDriveUrl ? <a className={buttonVariants({ variant: 'outline', size: 'sm' })} href={googleDriveUrl} target="_blank" rel="noreferrer"><ExternalLink />Open in Google Drive</a> : null}
              </div>
            </div>
          </CardContent>
        </Card>
        <ReviewVerification review={review} clientId={clientId} />

        <ReviewRecommendations items={report.recommendations} />
        {report.landing_page
          ? <LandingPageEvidence page={report.landing_page} text={query.data.creative_text ?? null} frames={evidenceFrames} clientId={clientId} jobId={jobId} />
          : fullHeadline ? null : review.media_kind === 'copy_only' ?
            <section className="grid min-w-0 gap-2 rounded-xl border bg-card p-4">
              <h2 className="text-sm font-semibold">{review.file_name.startsWith('Headline: ') ? 'Submitted headline' : 'Submitted ad copy'}</h2>
              <p className="max-h-72 overflow-y-auto whitespace-pre-wrap wrap-anywhere text-sm leading-6">{query.data.creative_text?.ad_copy || 'Saved copy unavailable.'}</p>
            </section> : <CreativeTextPanel text={query.data.creative_text} />}

        <Card>
          <CardHeader><CardTitle>Findings with evidence</CardTitle><CardDescription>{report.landing_page ? 'Review flagged passages and images against the advertiser’s guidelines.' : review.media_kind === 'copy_only' ? 'Check each flagged phrase and suggested edit.' : 'Each finding is paired with the closest available creative frame.'}</CardDescription></CardHeader>
          <CardContent>
            {report.findings.length ? (
              <div className={cn('grid gap-3', report.findings.length > 1 && 'lg:grid-cols-2')}>
                {report.findings.map((finding, index) => <FindingCard key={`${finding.source}-${finding.timestamp_start ?? 'none'}-${index}`} finding={finding} label={report.landing_page ? finding.source === 'ad_copy' ? 'Page text' : 'Page image' : headline ? 'Headline' : undefined} frame={report.landing_page ? evidenceFrames.find(frame => finding.evidence.includes(frame.filename)) ?? null : nearestEvidenceFrame(evidenceFrames, finding.timestamp_start)} index={index + 1} jobId={jobId} clientId={clientId} driveUrl={googleDriveUrl} fileName={review.file_name} mediaKind={review.media_kind} />)}
              </div>
            ) : (
              <div className="grid min-h-40 place-items-center rounded-lg border border-emerald-600/25 bg-emerald-500/5 p-6 text-center"><div className="grid gap-2"><CheckCircle2 className="mx-auto size-7 text-emerald-600" /><p className="font-medium">No policy findings</p><p className="text-sm text-muted-foreground">AdChecked found no {portal.display_name} policy issue in this creative.</p></div></div>
            )}
          </CardContent>
        </Card>
      </div>
    </ClientPortalFrame>
  );
}

function FindingCard({ clientId, driveUrl, fileName, finding, frame, index, jobId, mediaKind, label }: { label?: string; clientId: string; driveUrl?: string | null; fileName: string; finding: Finding; frame: ReviewEvidenceFrame | null; index: number; jobId: string; mediaKind: ClientReviewItem['media_kind'] }) {
  return (
    <article className="flex min-w-0 flex-col gap-3 rounded-xl border bg-card p-3 wrap-anywhere sm:flex-row">
      {frame ? <CreativeEvidenceImage className={mediaKind === 'copy_only' ? 'h-28 w-full sm:w-32 [&_img]:object-contain' : undefined} alt={`Evidence frame for finding ${index}`} clientId={clientId} driveUrl={driveUrl} fileName={fileName} filename={frame.filename} jobId={jobId} mediaKind={mediaKind} startSeconds={frame.timestamp} /> : mediaKind === 'copy_only' ? null : <span className="grid h-32 w-24 shrink-0 place-items-center rounded-lg border bg-muted/30 text-center text-[11px] font-medium text-muted-foreground sm:h-36 sm:w-28">{sourceLabel(finding.source)}</span>}
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-1.5"><Badge variant="outline">#{index}</Badge><SeverityBadge severity={finding.severity} /><Badge variant="outline">{label ?? sourceLabel(finding.source)}</Badge>{finding.timestamp_start ? <Badge variant="secondary">{formatTimestamp(finding.timestamp_start)}</Badge> : null}</div>
        <p className="mt-3 text-sm font-medium leading-5">{finding.evidence}</p>
        <div className="mt-3 grid gap-2 text-xs leading-5 text-muted-foreground"><p><span className="font-semibold text-foreground">Policy:</span> {finding.policy_reason}</p><p><span className="font-semibold text-foreground">Fix:</span> {finding.suggested_fix}</p></div>
      </div>
    </article>
  );
}

function FeedbackForm({ clientId, decision, initialNote = '', isSaving, error, onCancel, onSubmit, review }: {
  clientId: string;
  error: string | null;
  decision: Exclude<ClientDecisionValue, 'pending'>;
  initialNote?: string;
  isSaving: boolean;
  onCancel: () => void;
  onSubmit: (reason: ClientFeedbackReason, note: string, scope: 'similar_creatives' | 'this_creative', findingIndex?: number) => void;
  review: ClientReviewItem;
}) {
  const [reason, setReason] = useState<ClientFeedbackReason | ''>('');
  const [note, setNote] = useState(initialNote);
  const [scope, setScope] = useState<'similar_creatives' | 'this_creative'>('similar_creatives');
  const [findingIndex, setFindingIndex] = useState('');
  const detail = useQuery({ queryKey: ['client', clientId, 'review', review.job_id], queryFn: () => getClientReview(clientId, review.job_id), staleTime: 60_000 });
  const findings = detail.data?.report.findings ?? [];
  const options = feedbackReasonOptions(decision);
  const noteRequired = reason ? isCalibrationReason(reason) : false;
  const canSubmit = Boolean(reason) && (!noteRequired || note.trim().length >= 3);

  useEffect(() => {
    setReason('');
    setNote(initialNote);
  }, [decision, initialNote]);

  return (
    <Sheet open onOpenChange={(open) => { if (!open && !isSaving) onCancel(); }}>
      <SheetContent className="data-[side=right]:w-full data-[side=right]:sm:max-w-lg overflow-y-auto" showCloseButton={!isSaving}>
        <SheetHeader className="pr-12">
          <SheetTitle>{decision === 'approved' ? 'Approve creative' : 'Disapprove creative'}</SheetTitle>
          <SheetDescription className="wrap-anywhere">{review.file_name}</SheetDescription>
        </SheetHeader>
    <form
      className="grid w-full max-w-xl gap-3 border-t bg-muted/20 p-3 text-left"
      onSubmit={(event) => {
        event.preventDefault();
        if (!reason || !canSubmit) return;
        onSubmit(reason, note.trim(), isCalibrationReason(reason) ? scope : 'this_creative', findingIndex ? Number(findingIndex) - 1 : undefined);
      }}
    >
      <div className="grid gap-1">
        <p className="text-sm font-semibold">What informed your decision?</p>
        <p className="text-xs leading-5 text-muted-foreground">Choose the reason that best matches your decision.</p>
      </div>
      <div className="grid gap-1.5">
        <Label htmlFor={`feedback-reason-${review.job_id}`}>Reason</Label>
        <Select
          disabled={isSaving}
          id={`feedback-reason-${review.job_id}`}
          className="w-full"
          value={reason}
          onValueChange={(value) => setReason(value as ClientFeedbackReason | '')}
          options={[
            { value: '', label: 'Choose a reason' },
            ...options.map((option) => ({ value: option.value, label: option.label })),
          ]}
        />
      </div>
      <div className="grid gap-1.5">
        <Label htmlFor={`feedback-note-${review.job_id}`}>{noteRequired ? 'Additional details (required)' : 'Additional details (optional)'}</Label>
        <Textarea
          disabled={isSaving}
          id={`feedback-note-${review.job_id}`}
          aria-describedby={noteRequired ? `feedback-note-help-${review.job_id}` : undefined}
          required={noteRequired}
          maxLength={1000}
          placeholder={noteRequired ? 'Tell us what should be considered for this creative.' : 'Share any helpful context.'}
          value={note}
          onChange={(event) => setNote(event.currentTarget.value)}
        />
        {noteRequired ? <p id={`feedback-note-help-${review.job_id}`} className="text-xs leading-5 text-muted-foreground">This reason requires additional details. Enter at least 3 characters (excluding surrounding spaces) to enable Save decision.</p> : null}
      </div>
      {findings.length > 0 ? <div className="grid gap-1.5">
        <Label htmlFor={`feedback-finding-${review.job_id}`}>Related finding (optional)</Label>
        <Select disabled={isSaving} id={`feedback-finding-${review.job_id}`} value={findingIndex} onValueChange={(value) => setFindingIndex(String(value))}
          options={[{ value: '', label: 'General feedback or a missed issue' }, ...findings.map((finding, index) => ({ value: String(index + 1), label: `${index + 1}. ${finding.evidence}` }))]} />
      </div> : null}
      {reason && isCalibrationReason(reason) ? <div className="grid gap-1.5">
        <Label htmlFor={`feedback-scope-${review.job_id}`}>Use this feedback for</Label>
        <Select disabled={isSaving} id={`feedback-scope-${review.job_id}`} value={scope} onValueChange={(value) => setScope(value as typeof scope)}
          options={[{ value: 'this_creative', label: 'This creative only' }, { value: 'similar_creatives', label: 'Future similar creatives too' }]} />
        <p className="text-xs leading-5 text-muted-foreground">Reusable feedback is checked against other decisions before guidelines change automatically.</p>
      </div> : null}
      {error ? <p role="alert" className="text-sm text-destructive">Decision not saved: {error}. Your feedback is still here; try saving again.</p> : null}
      <div className="flex justify-end gap-2">
        <Button type="button" size="xs" variant="ghost" disabled={isSaving} onClick={onCancel}>Cancel</Button>
        <Button type="submit" size="xs" disabled={isSaving || !canSubmit}>{isSaving ? <LoaderCircle className="animate-spin" /> : <Check />}Save decision</Button>
      </div>
    </form>
      </SheetContent>
    </Sheet>
  );
}

function DecisionControl({ clientId, isSaving: externallySaving, onDecide, review }: { clientId: string; isSaving: boolean; onDecide: (input: DecisionInput) => Promise<unknown>; review: ClientReviewItem }) {
  const { saveDecision, saving, saveError } = useDecisionSave(onDecide);
  const isSaving = externallySaving || saving;
  const [draftDecision, setDraftDecision] = useState<Exclude<ClientDecisionValue, 'pending'> | null>(null);
  const [draftNote, setDraftNote] = useState(review.decision?.feedback_note ?? '');
  const [isNoteOpen, setIsNoteOpen] = useState(false);

  useEffect(() => {
    setDraftNote(review.decision?.feedback_note ?? '');
  }, [review.decision?.feedback_note, review.job_id]);

  function chooseDecision(decision: Exclude<ClientDecisionValue, 'pending'>) {
    if (review.ai_status !== 'yellow' && decision !== aiDecision(review)) {
      setDraftDecision(decision);
      return;
    }
    setDraftDecision(null);
    void saveDecision({ decision, ...(draftNote.trim() ? { feedbackNote: draftNote.trim() } : {}) });
  }

  return (
    <div className="grid justify-items-end gap-2">
      <div className="flex flex-wrap items-center justify-end gap-1">
        {inVerification(review) ? <VerificationBadge review={review} /> : review.decision ? (
          <>
            <ClientDecisionBadge decision={review.decision.decision} />
            <Button type="button" size="xs" variant="ghost" disabled={isSaving} onClick={() => setIsNoteOpen((open) => !open)}>
              <MessageSquareText />{review.decision.feedback_note ? 'Edit note' : 'Add note'}
            </Button>
            <Button type="button" size="xs" variant="outline" disabled={isSaving} onClick={() => {
              setDraftDecision(null);
              setIsNoteOpen(false);
              void saveDecision({ decision: 'pending' });
            }}><RotateCcw />Reset to pending</Button>
          </>
        ) : (
          <>
            <Button type="button" size="xs" variant="success" disabled={isSaving} onClick={() => chooseDecision('approved')}>{isSaving ? <LoaderCircle className="animate-spin" /> : <Check />} Approve</Button>
            <Button type="button" size="xs" variant="destructive" disabled={isSaving} onClick={() => chooseDecision('disapproved')}><X /> Disapprove</Button>
            <Button type="button" size="xs" variant="ghost" disabled={isSaving} onClick={() => setIsNoteOpen((open) => !open)}><MessageSquareText />{draftNote ? 'Edit note' : 'Add note'}</Button>
          </>
        )}
        {isClientOverride(review) ? <Badge variant="secondary">Different from recommendation</Badge> : null}
      </div>
      {saveError ? <p role="alert" className="px-3 text-sm text-destructive">Decision not saved: {saveError}</p> : null}
      {isNoteOpen ? (
        <DecisionNoteEditor
          initialNote={draftNote}
          isSaving={isSaving}
          onCancel={() => setIsNoteOpen(false)}
          onSave={(note) => {
            setDraftNote(note);
            if (review.decision) {
              void saveDecision({
                decision: review.decision.decision,
                feedbackNote: note,
                ...(review.decision.feedback_reason ? { feedbackReason: review.decision.feedback_reason } : {}),
                ...(review.decision.feedback_scope ? { feedbackScope: review.decision.feedback_scope } : {}),
                ...(review.decision.finding_index != null ? { findingIndex: review.decision.finding_index } : {}),
              }).then(saved => { if (saved) setIsNoteOpen(false); });
            } else {
              setIsNoteOpen(false);
            }
          }}
          pending={!review.decision}
          review={review}
        />
      ) : null}
      {draftDecision ? (
        <FeedbackForm
          clientId={clientId}
          decision={draftDecision}
          error={saveError}
          initialNote={draftNote}
          isSaving={isSaving}
          review={review}
          onCancel={() => setDraftDecision(null)}
          onSubmit={(feedbackReason, feedbackNote, feedbackScope, findingIndex) => {
            void saveDecision({ decision: draftDecision, feedbackNote, feedbackReason, feedbackScope, findingIndex })
              .then(saved => { if (saved) setDraftDecision(null); });
          }}
        />
      ) : null}
    </div>
  );
}

function DecisionNoteEditor({ initialNote, isSaving, onCancel, onSave, pending, review }: {
  initialNote: string;
  isSaving: boolean;
  onCancel: () => void;
  onSave: (note: string) => void;
  pending: boolean;
  review: ClientReviewItem;
}) {
  const [note, setNote] = useState(initialNote);
  const noteRequired = Boolean(
    review.decision?.feedback_reason
    && isCalibrationReason(review.decision.feedback_reason)
  );
  const canSave = !noteRequired || note.trim().length >= 3;

  useEffect(() => setNote(initialNote), [initialNote]);

  return (
    <form
      className="grid w-full min-w-0 max-w-xl gap-2 rounded-lg border bg-background p-3 text-left shadow-sm"
      onSubmit={(event) => {
        event.preventDefault();
        onSave(note.trim());
      }}
    >
      <div className="grid gap-1">
        <Label htmlFor={`decision-note-${review.job_id}`}>Decision note{noteRequired ? '' : ' (optional)'}</Label>
        <p className="text-xs leading-5 text-muted-foreground">
          {pending
            ? 'This note will be saved with the decision you choose.'
            : noteRequired
              ? 'Required for the selected feedback reason and visible to your team and AdChecked administrators.'
            : 'Visible to your team and AdChecked administrators.'}
        </p>
      </div>
      <Textarea
        id={`decision-note-${review.job_id}`}
        maxLength={1000}
        placeholder="Add helpful context for this decision."
        value={note}
        onChange={(event) => setNote(event.currentTarget.value)}
      />
      <div className="flex justify-end gap-2">
        <Button type="button" size="xs" variant="ghost" disabled={isSaving} onClick={onCancel}>Cancel</Button>
        <Button type="submit" size="xs" disabled={isSaving || !canSave}>{isSaving ? <LoaderCircle className="animate-spin" /> : <Check />}{pending ? 'Keep note' : 'Save note'}</Button>
      </div>
    </form>
  );
}

function ClientDecisionBadge({ decision }: { decision: 'approved' | 'disapproved' }) {
  return (
    <Badge
      variant="outline"
      className={cn(
        decision === 'approved' && 'border-emerald-600/35 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300',
        decision === 'disapproved' && 'border-red-600/35 bg-red-500/10 text-red-700 dark:text-red-300',
      )}
    >
      {decision === 'approved' ? <CheckCircle2 /> : <XCircle />}
      {decision === 'approved' ? 'Approved' : 'Disapproved'}
    </Badge>
  );
}

export function ClientPdfDownloadButton(props: { clientId: string } & (
  | { jobId: string; batchId?: never; publisherId?: never }
  | { batchId: string; publisherId?: string; jobId?: never }
)) {
  const [isDownloading, setIsDownloading] = useState(false);
  const [error, setError] = useState('');
  async function download() {
    if (isDownloading) return;
    setIsDownloading(true);
    setError('');
    try {
      const { blob, filename } = await (props.batchId !== undefined
        ? fetchClientBatchPdf(props.clientId, props.batchId, props.publisherId)
        : fetchClientReviewPdf(props.clientId, props.jobId));
      const objectUrl = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = objectUrl;
      link.download = filename;
      link.style.display = 'none';
      document.body.append(link);
      link.click();
      link.remove();
      window.setTimeout(() => URL.revokeObjectURL(objectUrl), 1_000);
    } catch (reason) {
      setError(errorMessage(reason));
    } finally {
      setIsDownloading(false);
    }
  }
  return <div className="grid gap-1"><Button type="button" size="sm" variant="outline" disabled={isDownloading} onClick={() => void download()}>{isDownloading ? <LoaderCircle className="animate-spin" /> : <Download />}{isDownloading ? 'Preparing report' : props.batchId !== undefined ? 'Download PDF' : 'Download report'}</Button>{error ? <span role="alert" className="max-w-72 text-xs text-destructive">{error}</span> : null}</div>;
}

function CompactFilterMenu<T extends string>({ icon, label, onChange, options, value }: {
  icon: ReactNode;
  label: string;
  onChange: (value: T) => void;
  options: { count: number; label: string; value: T }[];
  value: T;
}) {
  const selected = options.find((option) => option.value === value) ?? options[0];

  return (
    <Menu.Root>
      <Menu.Trigger
        className={cn(buttonVariants({ size: 'sm', variant: value === options[0]?.value ? 'outline' : 'selected' }), 'h-9 max-sm:grow')}
        aria-label={`${label}: ${selected?.label ?? ''}`}
      >
        {icon}
        <span className="text-muted-foreground lg:hidden 2xl:inline">{label}</span>
        <span>{selected?.label}</span>
        <span className="text-xs tabular-nums text-muted-foreground">{selected?.count}</span>
        <ChevronDown />
      </Menu.Trigger>
      <Menu.Portal>
        <Menu.Positioner sideOffset={6} align="end" className="z-50 outline-none">
          <Menu.Popup className="min-w-52 rounded-lg border bg-popover p-1 text-popover-foreground shadow-lg outline-none">
            <div className="px-2 py-1.5 text-xs font-medium text-muted-foreground">Filter by {label.toLocaleLowerCase()}</div>
            {options.map((option) => (
              <Menu.Item
                key={option.value}
                closeOnClick
                className="flex cursor-pointer items-center gap-2 rounded-md px-2 py-2 text-sm outline-none data-[highlighted]:bg-accent data-[highlighted]:text-accent-foreground"
                onClick={() => onChange(option.value)}
              >
                <span className="flex-1 font-medium">{option.label}</span>
                <span className="text-xs tabular-nums text-muted-foreground">{option.count}</span>
                <Check className={cn('size-4 text-primary', option.value === value ? 'opacity-100' : 'opacity-0')} aria-hidden="true" />
              </Menu.Item>
            ))}
          </Menu.Popup>
        </Menu.Positioner>
      </Menu.Portal>
    </Menu.Root>
  );
}

function MetricBadge({ label, tone = 'neutral', value }: { label: string; tone?: 'danger' | 'neutral' | 'success' | 'warning'; value: number }) {
  return <Badge variant="outline" className={cn('px-2.5 py-1 tabular-nums', tone === 'danger' && 'border-red-600/35 bg-red-500/10 text-red-700 dark:text-red-300', tone === 'warning' && 'border-yellow-600/35 bg-yellow-400/10 text-yellow-700 dark:text-yellow-300', tone === 'success' && 'border-emerald-600/35 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300')}>{value} {label}</Badge>;
}

function BatchResultBar({ label, item, green, yellow, red }: { label: string; item: string; green: number; yellow: number; red: number }) {
  const [open, setOpen] = useState(false);
  const total = green + yellow + red;
  const creativeLabel = total === 1 ? item : item + 's';
  const values = [
    { label: 'Green', count: green, color: 'bg-emerald-500' },
    { label: 'Yellow', count: yellow, color: 'bg-yellow-400' },
    { label: 'Red', count: red, color: 'bg-red-500' },
  ];
  return <Popover.Root open={open} onOpenChange={setOpen}>
    <Popover.Trigger
      openOnHover delay={160} closeDelay={180}
      onFocus={() => window.requestAnimationFrame(() => setOpen(true))}
      render={<Button variant="ghost" size="xs" className="gap-2 px-1" />}
      aria-label={`Results for ${label}: ${total} ${creativeLabel}, ${green} green, ${yellow} yellow, ${red} red. Open breakdown.`}
    >
      <span className="min-w-16 text-right font-normal tabular-nums text-muted-foreground">{total} {creativeLabel}</span>
      <span aria-hidden="true" className="flex h-2 w-28 overflow-hidden rounded-full bg-muted sm:w-32">
        {values.filter(value => value.count > 0).map(value => <span key={value.label} className={cn('h-full', value.color)} style={{ width: `${value.count / total * 100}%` }} />)}
      </span>
    </Popover.Trigger>
    <Popover.Portal><Popover.Positioner sideOffset={8} className="z-50 max-w-[calc(100vw-1rem)]">
      <Popover.Popup className="w-64 max-w-[calc(100vw-1rem)] rounded-xl border bg-popover p-4 text-popover-foreground shadow-xl outline-none">
        <Popover.Title className="break-words text-sm font-semibold">{label}</Popover.Title>
        <Popover.Description className="mt-1 text-xs leading-5 text-muted-foreground">Current results for the {total} {creativeLabel} shown, including advertiser decisions.</Popover.Description>
        <dl className="mt-3 grid gap-2">{values.map(value => <div key={value.label} className="flex items-center gap-2 text-xs">
          <span aria-hidden="true" className={cn('size-2 rounded-full', value.color)} /><dt>{value.label}</dt>
          <dd className="ml-auto tabular-nums">{value.count} · {new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 }).format(total ? value.count / total * 100 : 0)}%</dd>
        </div>)}</dl>
      </Popover.Popup>
    </Popover.Positioner></Popover.Portal>
  </Popover.Root>;
}

function AiRecommendation({ status }: { status: OverallStatus }) {
  if (status === 'yellow') return <Badge variant="outline" className="border-yellow-600/40 bg-yellow-400/15 text-yellow-800 dark:text-yellow-200">Needs an edit or your judgment</Badge>;
  const approved = status === 'green';
  return <Badge variant={status === 'red' ? 'destructive' : status === 'green' ? 'secondary' : 'outline'}>{approved ? <CheckCircle2 /> : <XCircle />}{approved ? 'AI recommends approval' : 'AI recommends disapproval'}</Badge>;
}

export function StatusBadge({ status }: { status: OverallStatus }) {
  return <Badge aria-label={`Current result: ${statusLabel(status)}`} title={`Current result: ${statusLabel(status)}`} className={cn(status === 'green' && 'border-emerald-600/30 bg-emerald-500/15 text-emerald-700 dark:text-emerald-300', status === 'yellow' && 'border-yellow-600/30 bg-yellow-400/15 text-yellow-700 dark:text-yellow-300', status === 'red' && 'border-red-600/30 bg-red-500/15 text-red-700 dark:text-red-300')} variant="outline">{statusLabel(status)}</Badge>;
}

function SeverityBadge({ severity }: { severity: Finding['severity'] }) {
  return <Badge variant={severity === 'high' ? 'destructive' : 'secondary'}>{capitalize(severity)}</Badge>;
}

export function useClientAuth() {
  const value = useContext(ClientAuthContext);
  if (!value) throw new Error('Client portal authentication is unavailable.');
  return value;
}

function groupReviews(reviews: ClientReviewItem[]): ReviewGroup[] {
  const groups = new Map<string, ReviewGroup>();
  for (const review of reviews) {
    const dateKey = new Date(review.created_at).toISOString().slice(0, 10);
    const id = review.batch_id ? `batch:${review.batch_id}` : review.upload_group ? `upload:${review.upload_group}` : `individual:${dateKey}`;
    const existing = groups.get(id);
    const createdAt = review.batch_id ? review.batch_created_at : review.created_at;
    if (existing) {
      existing.reviews.push(review);
      if (!review.batch_id) existing.createdAt = Math.max(existing.createdAt, createdAt);
    } else {
      groups.set(id, { createdAt, id, kind: review.batch_id ? 'batch' : 'individual', label: review.batch_source_label, reviews: [review] });
    }
  }
  return [...groups.values()].sort((left, right) => right.createdAt - left.createdAt);
}

function updateReviewDecision(queryClient: ReturnType<typeof useQueryClient>, clientId: string, jobId: string, decision: ClientReviewItem['decision']) {
  queryClient.setQueriesData<InfiniteData<QueuePage>>({ queryKey: ['client', clientId, 'reviews', 'queue'] }, current => current && ({
    ...current,
    pages: current.pages.map(page => ({
      ...page,
      reviews: page.reviews.map(review => review.job_id === jobId ? withReviewDecision(review, decision) : review),
    })),
  }));
  queryClient.setQueryData<ClientReviewDetail>(['client', clientId, 'review', jobId], (current) => current ? { ...current, review: withReviewDecision(current.review, decision) } : current);
}

function nearestEvidenceFrame(frames: ReviewEvidenceFrame[], timestamp: string | null | undefined): ReviewEvidenceFrame | null {
  if (!frames.length) return null;
  const target = parseTimestampSeconds(timestamp);
  if (target === null || Number.isNaN(target)) return frames[0] ?? null;
  return frames.reduce((nearest, frame) => {
    if (frame.timestamp === null) return nearest;
    if (!nearest || nearest.timestamp === null) return frame;
    return Math.abs(frame.timestamp - target) < Math.abs(nearest.timestamp - target) ? frame : nearest;
  }, null as ReviewEvidenceFrame | null) ?? frames[0] ?? null;
}

function decisionStatus(review: ClientReviewItem): StatusFilter {
  return review.decision?.decision ?? 'pending';
}

function aiDecision(review: ClientReviewItem): Exclude<ClientDecisionValue, 'pending'> {
  return review.ai_status === 'red' ? 'disapproved' : 'approved';
}

export function isClientOverride(review: ClientReviewItem) {
  if (!review.decision) return false;
  return review.ai_status !== 'yellow' && review.decision.decision !== aiDecision(review);
}

function isCalibrationReason(reason: ClientFeedbackReason) {
  return reason === 'confirmed_issue' || reason === 'false_positive' || reason === 'missed_policy_issue' || reason === 'partner_preference';
}

function feedbackReasonOptions(decision: Exclude<ClientDecisionValue, 'pending'>): { label: string; value: ClientFeedbackReason }[] {
  if (decision === 'approved') {
    return [
      { label: 'AdChecked was too strict', value: 'false_positive' },
      { label: 'Use this preference for similar creatives', value: 'partner_preference' },
      { label: 'Approve this creative as an exception', value: 'one_off_exception' },
      { label: 'Business decision', value: 'business_decision' },
    ];
  }
  return [
    { label: 'The flagged issue needs fixing', value: 'confirmed_issue' },
    { label: 'AdChecked missed a policy issue', value: 'missed_policy_issue' },
    { label: 'Use this preference for similar creatives', value: 'partner_preference' },
    { label: 'Business decision', value: 'business_decision' },
  ];
}

function toggleSetValue(current: Set<string>, value: string) {
  const next = new Set(current);
  if (next.has(value)) next.delete(value);
  else next.add(value);
  return next;
}

function setsEqual(left: Set<string>, right: Set<string>) {
  return left.size === right.size && [...left].every((value) => right.has(value));
}

function formatBatchTitle(group: ReviewGroup) {
  if (group.label) return group.label;
  if (group.id.startsWith('upload:')) {
    const kind = group.reviews[0]?.file_name.startsWith('Landing page:') ? 'Landing pages' : 'Headlines';
    return `${kind} · ${formatDateTime(group.createdAt)}`;
  }
  const date = new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'short', year: 'numeric' }).format(new Date(group.createdAt));
  return `${date} · ${group.kind === 'batch' ? 'Batch' : 'Individual reviews'}`;
}

function mediaLabel(value: ClientReviewItem['media_kind']) {
  if (value === 'video') return 'Video creative';
  if (value === 'image') return 'Image creative';
  return 'Ad copy';
}

function statusLabel(status: OverallStatus) {
  if (status === 'green') return 'Green';
  if (status === 'yellow') return 'Yellow';
  return 'Red';
}

function sourceLabel(source: Finding['source']) {
  if (source === 'ad_copy') return 'Ad copy';
  if (source === 'audio') return 'Audio';
  if (source === 'onscreen_text') return 'On-screen text';
  if (source === 'visual') return 'Visual';
  return 'Policy';
}

function formatDateTime(value: number) {
  return new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(value));
}

function formatTimestamp(value: string) {
  const seconds = parseTimestampSeconds(value);
  if (seconds === null || Number.isNaN(seconds)) return value;
  const minutes = Math.floor(seconds / 60);
  const remainder = Math.floor(seconds % 60);
  return `${String(minutes).padStart(2, '0')}:${String(remainder).padStart(2, '0')}`;
}

function parseTimestampSeconds(value: string | null | undefined) {
  if (!value) return null;
  if (/^\d+(?:\.\d+)?$/.test(value)) return Number(value);
  const parts = value.split(':').map(Number);
  if (parts.some(Number.isNaN)) return null;
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  return null;
}

function capitalize(value: string) {
  return value ? `${value[0].toUpperCase()}${value.slice(1)}` : value;
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}
