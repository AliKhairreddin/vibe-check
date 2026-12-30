import { ReviewLines, splitReviewLines, validatePages } from './review-inputs';
import { MAX_BATCH_ITEMS } from '../../../shared/reviewLimits';
import { BillingPanel } from './billing-panel';
import { isDemo } from '@/lib/demo';
import { sessionStore } from '@/lib/browser-storage';
import { Checkbox } from '@/components/ui/checkbox';
import { Select } from '@/components/ui/select';
import { useEffect, useState, type FormEvent } from 'react';
import { useMutation, useQueries, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { CheckCircle2, Copy, FileText, Globe, Heading, LoaderCircle, Plus, Upload, Users } from 'lucide-react';
import { ClientPortalFrame, StatusBadge, useClientAuth } from './client-dashboard';
import { useWorkspace } from './workspace-context';
import { SharedLinksPanel } from './share-controls';
import { Button, buttonVariants } from './ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from './ui/card';
import { Input } from './ui/input';
import { Label } from './ui/label';
import { Textarea } from './ui/textarea';
import { Badge } from './ui/badge';
import { createReview } from '@/lib/api';
import { verticalLabel } from '../../../convex/verticalCatalog';
import { DeleteSubmissionButton } from './release-controls';
import { EmailSettings } from './publisher-email-settings';
import { PublisherRelease } from './publisher-release';
import { createPublisher, invitePublisher, listPublishers, suspendPublisher, listSubmissions, getPlan, listPublisherVerticals, type Invitation } from '@/lib/workspace-api';

export function InvitationResult({ invitation }: { invitation: Invitation }) {
  const [copied, setCopied] = useState(false);
  return <div className="grid gap-3 rounded-xl border border-emerald-600/40 bg-emerald-50/50 p-4"><p className="flex items-center gap-2 text-sm font-semibold"><CheckCircle2 className="size-4" />Publisher setup link ready</p><p className="text-sm">{isDemo() ? 'Simulated invitation. No message was sent and this placeholder link cannot create a real account.' : 'Send this link to the publisher. They choose their own password. The link expires in 7 days and can be used once.'}</p><p className="break-all text-xs text-muted-foreground">Login: {invitation.username}</p><div className="flex flex-wrap gap-2"><Input className="min-w-0 flex-1" aria-label="Publisher invitation link" readOnly value={invitation.invite_url} onFocus={event => event.target.select()} /><Button variant="outline" onClick={() => void navigator.clipboard.writeText(invitation.invite_url).then(() => setCopied(true)).catch(() => setCopied(false))}><Copy />{copied ? 'Copied' : 'Copy link'}</Button></div></div>;
}
export function PublishersPage() {
  const { session } = useClientAuth();
  const { clientId, setPublisherId } = useWorkspace();
  const cache = useQueryClient();
  const [name, setName] = useState('');
  const [invitation, setInvitation] = useState<Invitation | null>(null);
  const [pendingAction, setPendingAction] = useState<{ id: string; name: string; action: 'suspend' | 'invite' } | null>(null);
  const isManager = session.role !== 'publisher';
  const query = useQuery({ queryKey: ['publishers', clientId], queryFn: () => listPublishers(clientId), enabled: isManager });
  const mutation = useMutation({ mutationFn: (input: { action: 'create' | 'invite' | 'suspend'; id?: string }) => input.action === 'create' ? createPublisher(clientId, name.trim()) : input.action === 'invite' ? invitePublisher(clientId, input.id!) : suspendPublisher(clientId, input.id!).then(() => null), onSuccess: result => { setInvitation(result); setName(''); setPendingAction(null); void cache.invalidateQueries({ queryKey: ['publishers', clientId] }); void cache.invalidateQueries({ queryKey: ['plan', clientId] }); } });
  if (!isManager) return <ClientPortalFrame><p>Publisher management is available to the advertiser.</p></ClientPortalFrame>;
  const advertiser = session.portals.find(p => p.client_id === clientId)?.display_name;
  return <ClientPortalFrame><div className="mx-auto grid max-w-5xl gap-5"><div><p className="text-sm text-muted-foreground">{advertiser} · Publisher network</p><h1 className="mt-1 text-3xl font-semibold tracking-tight">Publishers</h1><p className="mt-2 max-w-2xl text-sm leading-6 text-muted-foreground">Give each affiliate team its own login. Their uploads use your guidelines, and only your team and that publisher can see their workspace.</p></div>
    {session.role === 'client' ? <Link to="/client/guidelines" className="w-fit text-sm font-medium underline underline-offset-4">Manage the guidelines used for publisher submissions</Link> : null}
    <Card><CardHeader><CardTitle>Add a publisher</CardTitle><CardDescription>Create a company workspace and a private setup link.</CardDescription></CardHeader><CardContent><form className="flex flex-col items-start gap-3 sm:flex-row sm:items-end" onSubmit={event => { event.preventDefault(); mutation.mutate({ action: 'create' }); }}><div className="grid w-full max-w-lg gap-2"><Label htmlFor="publisher-name">Publisher company name</Label><Input id="publisher-name" placeholder="e.g. Banana Team" minLength={2} maxLength={100} required value={name} onChange={event => setName(event.target.value)} /></div><Button type="submit" disabled={mutation.isPending || name.trim().length < 2}><Plus />Create publisher</Button></form></CardContent></Card>
    {invitation ? <InvitationResult key={invitation.invite_url} invitation={invitation} /> : null}
    {mutation.error ? <p role="alert" className="text-sm text-destructive">{mutation.error.message}</p> : null}
    {pendingAction ? <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border bg-card p-4"><p className="max-w-xl text-sm">{pendingAction.action === 'suspend' ? `Suspend ${pendingAction.name}? This signs them out and blocks uploads. Existing reviews stay available.` : `Create a new setup link for ${pendingAction.name}? Their existing login and previous setup link will stop working until they set a new password.`}</p><div className="flex flex-wrap gap-2"><Button variant="ghost" onClick={() => setPendingAction(null)}>Cancel</Button><Button variant="destructive" disabled={mutation.isPending} onClick={() => mutation.mutate({ action: pendingAction.action, id: pendingAction.id })}>{pendingAction.action === 'suspend' ? 'Suspend publisher' : 'Reset publisher login'}</Button></div></div> : null}
    {query.isLoading ? <p>Loading publishers…</p> : query.error ? <p role="alert" className="text-destructive">{query.error.message}</p> : !query.data?.length ? <div className="rounded-xl border border-dashed p-10 text-center"><Users className="mx-auto mb-3 text-muted-foreground" /><p className="font-medium">Your publisher network starts here</p><p className="mt-2 text-sm text-muted-foreground">Add the first team to give them a place to submit creatives.</p></div> : query.data.map(publisher => <div key={publisher.publisherId} className="flex flex-wrap items-center justify-between gap-4 rounded-xl border bg-card p-5"><div><p className="wrap-anywhere font-semibold">{publisher.name} <Badge className="ml-2" variant="outline">{publisher.status}</Badge></p><p className="mt-2 break-all text-xs text-muted-foreground">{publisher.username}</p></div><div className="flex flex-wrap gap-2"><Link to="/client/reviews" className={buttonVariants({ size: 'sm', variant: 'outline' })} onClick={() => setPublisherId(publisher.publisherId)}>View creatives</Link>{publisher.managedLogin ? <Badge variant="secondary">Organization login</Badge> : <Button size="sm" variant="outline" onClick={() => setPendingAction({ id: publisher.publisherId, name: publisher.name, action: 'invite' })}>New setup link</Button>}{publisher.status !== 'suspended' && !publisher.managedLogin ? <Button size="sm" variant="destructive" onClick={() => setPendingAction({ id: publisher.publisherId, name: publisher.name, action: 'suspend' })}>Suspend</Button> : null}</div></div>)}
  </div></ClientPortalFrame>;
}

const reviewModes = [
  ['creative', 'Creatives', Upload],
  ['headline', 'Headlines', Heading],
  ['copy', 'Ad copy', FileText],
  ['page', 'Landing pages', Globe],
] as const;
type ReviewMode = typeof reviewModes[number][0];

type PublisherTarget = { client_id: string; id: string };
const matchesTarget = (a: PublisherTarget, b: PublisherTarget) => a.client_id === b.client_id && a.id === b.id;

export function PublisherUploadsPage() {
  const [mode, setMode] = useState<ReviewMode>('creative');
  const [drafts, setDrafts] = useState({ creative: '', headline: '', copy: '', page: '' });
  const setDraft = (value: string) => setDrafts(previous => ({ ...previous, [mode]: value }));
  const lines = mode === 'headline' || mode === 'page';

  const { session } = useClientAuth();
  const { clientId } = useWorkspace();
  const cache = useQueryClient();
  const [files, setFiles] = useState<File[]>([]);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [selection, setSelection] = useState({clientId, id: ''});
  const linked = session.role === 'publisher' && !isDemo() && session.portals.length > 1;
  // Returning from an individual report should still show the other advertisers.
  // Only remember the view. Every fresh upload starts with no recipients selected.
  const viewKey = 'publisher-all-offers:' + (session.publisher_id ?? session.username);
  const [comparison, setComparison] = useState<PublisherTarget[] | null>(
    () => linked && sessionStore.getItem(viewKey) === '1' ? [] : null,
  );
  const across = linked && comparison !== null;
  const clients = [clientId, ...(across ? session.portals.map(p => p.client_id).filter(id => id !== clientId) : [])];
  const catalogs = useQueries({ queries: clients.map(id => ({
    queryKey: ['publisher-verticals', id], queryFn: () => listPublisherVerticals(id),
    enabled: session.role === 'publisher', refetchInterval: 30_000,
  })) });
  const history = useQueries({ queries: clients.map(id => ({
    queryKey: ['submissions', id], queryFn: () => listSubmissions(id),
    enabled: session.role === 'publisher', refetchInterval: across ? 15_000 : 5000,
  })) });
  const groups = clients.map((id, i) => ({
    client_id: id,
    advertiser: session.portals.find(p => p.client_id === id)?.display_name ?? id,
    offers: catalogs[i].data?.filter(row => row.enabled !== false),
    error: catalogs[i].error, loading: catalogs[i].isLoading,
  }));
  const { offers, advertiser } = groups[0];
  const previous = selection.clientId === clientId ? selection.id : '';
  const stale = Boolean(previous && offers && !offers.some(row => row.verticalId === previous));
  const only = offers?.length === 1 ? offers[0].verticalId : '';
  // Remember an automatic selection as well. A refresh must never silently redirect a draft.
  useEffect(() => {
    if (only && !previous) setSelection({clientId, id: only});
  }, [clientId, only, previous]);
  const vertical = stale ? '' : previous || only;
  const targets = comparison ?? (vertical ? [{client_id: clientId, id: vertical}] : []);
  const destinations = new Set(targets.map(t => t.client_id));
  const groupFor = (target: PublisherTarget) => groups.find(g => g.client_id === target.client_id);
  const nameFor = (target: PublisherTarget) => groupFor(target)?.offers?.find(o => o.verticalId === target.id)?.name;
  const available = (target: PublisherTarget) => Boolean(nameFor(target) && !groupFor(target)?.error);
  const missing = targets.some(target => !available(target) && !groupFor(target)?.loading);
  const ready = targets.length > 0 && targets.length <= 10 && targets.every(available);
  const [error, setError] = useState('');
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const formElement = event.currentTarget;
    const shared = new FormData(formElement);
    if (!ready) { setError('Choose available offers for these items.'); return; }
    const values = lines ? splitReviewLines(drafts[mode]) : [drafts[mode].trim()];
    if (mode === 'creative' && !files.length) { setError('Choose a file, or select Headlines or Ad copy to submit text alone.'); return; }
    if (mode !== 'creative' && !values[0]) { setError('Enter content to review.'); return; }
    if (count > MAX_BATCH_ITEMS) { setError(`Submit up to ${MAX_BATCH_ITEMS} reviews at a time.`); return; }
    if (mode === 'creative' && files.some(file => file.size > 400 * 1024 * 1024)) { setError('Each file must be 400 MB or smaller.'); return; }
    if (mode === 'page') {
      const problem = validatePages(values);
      if (problem) { setError(problem); return; }
    }
    setBusy(true); setError('');
    let completed = 0;
    const failedFiles: File[] = [];
    const failedLines: string[] = [];
    const failures: string[] = [];
    const submissionSet = crypto.randomUUID().replace(/-/g, '');
    const group = lines && count > 1 ? submissionSet : '';
    let next = 0;
    async function submitOne(index: number) {
      const file = mode === 'creative' ? files[index] : null;
      const value = values[file ? 0 : index];
      const form = new FormData();
      form.set('notes', String(shared.get('notes') ?? ''));
      const origin = targets[0].client_id;
      if (targets.length > 1) form.set('offer_checks', JSON.stringify(
        destinations.size > 1 ? targets : targets.map(({id}) => ({id})),
      ));
      else form.set('vertical', targets[0].id);
      form.set(mode === 'page' ? 'landing_page_url' : 'ad_copy', value);
      if (mode === 'headline') form.set('copy_kind', 'headline');
      form.set('submission_set', submissionSet);
      form.set('upload_index', String(index));
      if (group) form.set('upload_group', group);
      if (file) {
        for (const key of ['manual_transcript', 'frame_interval_seconds']) form.set(key, String(shared.get(key) ?? ''));
        form.set('scene_detection', shared.get('scene_detection') === 'on' ? 'true' : 'false');
        form.set('creative', file);
      }
      setMessage(`Submitting ${index + 1} of ${count}…`);
      try {
        const result = await createReview(form, file ? progress => setMessage(`Uploading ${index + 1} of ${count} · ${progress}%`) : undefined, `/api/client/${encodeURIComponent(origin)}`);
        if (targets.length === 1 && !('checks' in result)) completed += 1;
        else {
          const errors: string[] = [];
          for (const target of targets) {
            const check = 'checks' in result && result.checks.find(row =>
              row.id === target.id && (row.client_id ?? origin) === target.client_id);
            if (check && check.review?.job_id) completed += 1;
            else errors.push(`${groupFor(target)?.advertiser} · ${nameFor(target)} · ${check && check.error || 'Unconfirmed. Check submissions before retrying.'}`);
          }
          if (errors.length) throw new Error(errors.join('\n') + '\nRetry only the missing offers.');
        }
      } catch (reason) {
        if (file) failedFiles.push(file);
        else failedLines[index] = value;
        failures.push(`${file?.name ?? 'Item ' + (index + 1)} · ${reason instanceof Error ? reason.message : 'Submission failed'}`);
      }
    }
    await Promise.all(Array.from({ length: Math.min(count, lines ? 4 : 1) }, async () => {
      while (next < count) await submitOne(next++);
    }));
    for (const id of destinations) {
      void cache.invalidateQueries({ queryKey: ['submissions', id] });
      void cache.invalidateQueries({ queryKey: ['client', id, 'reviews'] });
    }
    setMessage(`${completed} of ${count * targets.length} submitted. Results stay private until you release them to the corresponding advertiser.`);
    if (failures.length) {
      setError(failures.join('\n'));
      if (lines) setDraft(failedLines.filter(Boolean).join('\n'));
      if (mode === 'creative') setFiles(failedFiles);
    } else {
      setDraft('');
      if (mode === 'creative') { setFiles([]); formElement.reset(); }
    }
    setBusy(false);
  }
  const count = lines ? splitReviewLines(drafts[mode]).length : mode === 'copy' ? 1 : files.length;
  const items = history.flatMap((query, i) => (query.data ?? []).map(row => ({
    ...row, owner: clients[i], advertiser: groups[i].advertiser,
    offer: catalogs[i].data?.find(item => item.verticalId === row.vertical)?.name,
  }))).sort((a, b) => b.createdAt - a.createdAt);
  const grouped = new Map<string, typeof items>();
  for (const row of items) {
    const key = row.owner + '/' + (row.uploadGroup ?? row.jobId);
    if (!grouped.has(key)) grouped.set(key, []);
    grouped.get(key)!.push(row);
  }
  const submissions = Array.from(grouped.values()).flatMap(rows =>
    rows.sort((a, b) => (a.uploadIndex ?? 0) - (b.uploadIndex ?? 0)));
  if (session.role !== 'publisher') return <ClientPortalFrame><p>Uploads are available inside publisher workspaces.</p></ClientPortalFrame>;
  return <ClientPortalFrame><div className="mx-auto grid max-w-6xl gap-6"><div><p className="text-sm text-muted-foreground">{across ? 'All advertisers' : advertiser} / {session.publisher_name}</p><h1 className="mt-1 text-3xl font-semibold tracking-tight">Uploads &amp; progress</h1><p className="mt-2 text-sm text-muted-foreground">{linked ? 'Compare offers from any of your advertisers with one upload.' : `Submit creatives, headlines, ad copy or landing pages and see feedback from ${advertiser}.`}</p></div>
    <Card className="min-w-0">
      <CardHeader>
        <CardTitle>New review</CardTitle>
        <CardDescription>{comparison ? 'Submit once to check each item against all selected offers.' : 'Each item will be checked against the selected offer’s guidelines.'}</CardDescription>
      </CardHeader>
      <CardContent>
        <form className="grid min-w-0 gap-5" onSubmit={event => void submit(event)}>
          <fieldset disabled={busy} className="grid min-w-0 gap-5">
            <div role="group" aria-label="Review type" className="grid grid-cols-2 gap-1 rounded-lg border bg-muted/40 p-1 sm:grid-cols-4">
              {reviewModes.map(([key, label, Icon]) => (
                <Button key={key} type="button" aria-pressed={mode === key} className="h-10 px-1 max-sm:text-xs"
                  variant={mode === key ? 'selected' : 'ghost'} onClick={() => { setMode(key); setMessage(''); setError(''); }}>
                  <Icon />{label}
                </Button>
              ))}
            </div>
            <div className="grid min-w-0 gap-2">
              {!comparison && stale && <p role="alert" className="text-sm text-destructive">The selected offer is no longer available. Choose another offer before submitting.</p>}
              {comparison ? <fieldset className="grid min-w-0 gap-2">
                <legend className="sr-only">Offers to compare</legend>
                <div className="flex items-center justify-between gap-2">
                  <span className="text-sm font-medium">Offers · {targets.length} of 10</span>
                  <Button type="button" variant="ghost" size="sm" onClick={() => {
                    setSelection({clientId, id: targets.length === 1 && targets[0].client_id === clientId ? targets[0].id : ''});
                    if (linked) sessionStore.removeItem(viewKey);
                    setComparison(null);
                  }}>Single offer</Button>
                </div>
                {missing && <div role="alert" className="text-sm text-destructive">
                  A selected offer is unavailable. Your draft is still on this page.
                  <Button type="button" size="sm" variant="outline" onClick={() => setComparison(targets.filter(available))}>
                    Remove unavailable offers
                  </Button>
                </div>}
                <div className="grid min-w-0 gap-3">
                  {groups.map(group => (
                    <div key={group.client_id} role="group" aria-label={group.advertiser}
                      className={across ? 'grid min-w-0 gap-1.5 md:grid-cols-[9rem_minmax(0,1fr)] md:gap-3' : ''}>
                      {across && <span className="wrap-anywhere text-sm font-medium md:pt-3">{group.advertiser}</span>}
                      <div className={`grid min-w-0 gap-2 ${across ? 'grid-cols-2' : 'sm:grid-cols-2'}`}>
                        {group.error ? <p role="alert" className="col-span-2 text-sm text-destructive">Offers unavailable. {group.error.message}</p>
                          : !group.offers ? <p className="col-span-2 text-sm text-muted-foreground">Loading offers…</p>
                          : !group.offers.length ? <p className="col-span-2 text-sm text-muted-foreground">No active offers.</p>
                          : group.offers.map(({ verticalId: id, name }) => {
                            const target = {client_id: group.client_id, id};
                            const active = targets.some(t => matchesTarget(t, target));
                            return <label key={id} className={`flex min-h-11 min-w-0 cursor-pointer items-center gap-2 rounded-lg border px-3 py-2 text-sm font-medium ${active ? 'border-primary/50 bg-primary/5' : 'hover:bg-muted/40'}`}>
                              <Checkbox checked={active} disabled={busy || (!active && targets.length >= 10)}
                                onChange={event => setComparison(event.target.checked ? [...targets, target] : targets.filter(t => !matchesTarget(t, target)))} />
                              <span className="wrap-anywhere">{name}</span>
                            </label>;
                          })}
                      </div>
                    </div>
                  ))}
                </div>
                <p className="text-xs leading-5 text-muted-foreground">Each offer gets its own private review. Each review counts toward that advertiser’s monthly allowance.</p>
              </fieldset> : !linked && offers?.length === 1 && !stale ? <p className="text-sm">Offer · <strong>{offers[0].name}</strong></p> : <>
                <div className="flex items-center justify-between gap-2">
                  <Label htmlFor="publisher-offer">Offer</Label>
                  {!isDemo() && (linked || (offers?.length ?? 0) > 1) && <Button type="button" size="sm" variant="outline"
                    onClick={() => {
                      if (linked) sessionStore.setItem(viewKey, '1');
                      setComparison(vertical && !(linked && only) ? [{client_id: clientId, id: vertical}] : []);
                    }}>Select multiple offers</Button>}
                </div>
                <Select id="publisher-offer" className="h-10" value={vertical}
                  onValueChange={id => {
                    if (id && offers?.some(row => row.verticalId === id)) setSelection({clientId, id});
                  }} required disabled={busy || !offers?.length}
                  options={[{ value: '', label: 'Choose an offer', disabled: true }, ...(offers ?? []).map(row => ({ value: row.verticalId, label: row.name }))]} />
              </>}
              {comparison ? null : groups[0].error ? <p role="alert" className="text-sm text-destructive">Offers unavailable. {groups[0].error.message}</p>
                : !offers ? <p className="text-sm">Loading offers…</p>
                : !offers.length ? <p className="text-sm text-muted-foreground">No active offers. Ask your advertiser to enable an offer before uploading.</p> : null}
            </div>
            <div hidden={mode !== 'creative'} className="min-w-0 rounded-xl border border-dashed bg-muted/20 p-4 sm:p-6">
              <Label htmlFor="publisher-files" className="mb-3 flex items-center gap-2"><Upload className="size-4" />Creative files</Label>
              <Input id="publisher-files" type="file" multiple accept="video/mp4,image/jpeg,image/png,image/webp"
                onChange={event => setFiles(Array.from(event.target.files ?? []))} />
              <p className="mt-3 text-xs text-muted-foreground">Images and video · Up to 400 MB per file · Up to {MAX_BATCH_ITEMS} files per submission</p>
              {files.length ? <p className="mt-3 wrap-anywhere text-sm">{files.map(file => file.name).join(', ')}</p> : null}
            </div>
            {mode === 'headline' || mode === 'page' ?
              <ReviewLines kind={mode} value={drafts[mode]} onChange={setDraft} /> :
              <div className="grid min-w-0 gap-2">
                <Label htmlFor="publisher-copy">{mode === 'copy' ? 'Ad copy' : 'Accompanying ad copy (optional)'}</Label>
                <Textarea id="publisher-copy" maxLength={50000} rows={4} required={mode === 'copy'}
                  value={drafts[mode]} onChange={event => setDraft(event.target.value)}
                  placeholder={mode === 'copy' ? 'Paste a complete ad. All paragraphs are reviewed together.' : 'Add the same caption to each file.'} />
              </div>}
            <details className="min-w-0 rounded-xl border p-4">
              <summary className="cursor-pointer text-sm font-medium">Additional review context</summary>
              <div className="mt-4 grid gap-4">
                <div className="grid gap-2"><Label htmlFor="publisher-notes">Product or brand notes</Label><Textarea id="publisher-notes" name="notes" maxLength={10000} /></div>
                {mode === 'creative' ? <>
                  <div className="grid gap-2"><Label htmlFor="publisher-transcript">Manual transcript (optional)</Label><Textarea id="publisher-transcript" name="manual_transcript" maxLength={50000} /></div>
                  <div className="grid gap-2"><Label htmlFor="publisher-frame">Frame interval (seconds)</Label><Input id="publisher-frame" name="frame_interval_seconds" type="number" min="0.5" max="10" step="0.5" defaultValue="1" /></div>
                  <label className="flex items-center gap-2 text-sm"><Checkbox name="scene_detection" />Also inspect scene changes</label>
                </> : null}
              </div>
            </details>
            <Button className="h-10 w-full sm:w-fit" type="submit" disabled={busy || !ready}>
              {busy ? <LoaderCircle className="animate-spin" /> : <Upload />}{busy ? 'Submitting…' : targets.length > 1 ? `Submit to ${targets.length} offers` : count > 1 ? `Submit ${count} for review` : 'Submit for review'}
            </Button>
          </fieldset>
          {message ? <p role="status" className="text-sm">{message}</p> : null}
          {error ? <p role="alert" className="whitespace-pre-wrap wrap-anywhere text-sm text-destructive">{error}</p> : null}
        </form>
      </CardContent>
    </Card>
    <section className="grid min-w-0 gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-xl font-semibold">Your submissions{across ? ' · All advertisers' : ''}</h2>
        <div className="flex items-center gap-2">
          {!across && <Link to="/client/reviews" className={buttonVariants({ size: 'sm', variant: 'outline', className: 'max-sm:h-9' })}>Review batches</Link>}
          {!isDemo() && <EmailSettings advertisers={session.portals.map(p => ({ client_id: p.client_id, advertiser: p.display_name }))} />}
          {!isDemo() && <PublisherRelease rows={items} disabled={busy || history.some(q => !q.isSuccess) || catalogs.some(q => !q.isSuccess)} />}
        </div>
        <p className="order-last basis-full text-sm text-muted-foreground">Choose which private results to release. Each advertiser can see only their own results.</p>
      </div>
      {history.map((query, i) => query.error && <p key={clients[i]} role="alert" className="text-destructive">{groups[i].advertiser} · {query.error.message}</p>)}
      {history.some(q => q.isLoading) && <p role="status">Loading submissions…</p>}
      {!submissions.length && history.every(q => q.isSuccess) ? (
        <div className="rounded-xl border border-dashed p-10 text-center text-sm text-muted-foreground">Submitted items and their results will appear here.</div>
      ) : submissions.map(row => (
        <div key={row.jobId} className="flex min-w-0 flex-wrap items-center gap-3 rounded-xl border bg-card p-4">
          <div className="min-w-0 flex-[1_1_18rem] wrap-anywhere max-sm:basis-full">
            <p className="text-sm font-medium">{row.uploadIndex != null ? `${row.uploadIndex + 1}. ` : ''}{row.fileName}</p>
            <p className="mt-1 text-xs text-muted-foreground">
              {row.message} {row.status !== 'complete' && row.status !== 'failed' ? `· ${row.progress}%` : ''}
            </p>
          </div>
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <Badge variant="secondary" className="h-auto max-w-full wrap-anywhere whitespace-normal">{across && `${row.advertiser} · `}{row.offer ?? verticalLabel(row.vertical ?? 'auto-insurance')}</Badge>
            {row.result ? <StatusBadge status={row.result} /> : <Badge variant="outline" className="capitalize">{row.status}</Badge>}
            {row.status === 'complete' ? <Badge variant={row.released ? 'secondary' : 'outline'}>{row.released ? 'Released' : 'Private'}</Badge> : null}
          </div>
          {row.status === 'complete' || (row.status === 'failed' && !row.released) ? (
            <div className="flex items-center gap-2 max-sm:[&_button]:h-9">
              {row.status === 'complete' ? (
                <Link to="/client/$clientId/reviews/$jobId" params={{ clientId: row.owner, jobId: row.jobId }} className={buttonVariants({ size: 'sm', variant: 'outline', className: 'max-sm:h-9' })}>View review</Link>
              ) : null}
              {!row.released ? <DeleteSubmissionButton jobId={row.jobId} fileName={row.fileName} clientId={row.owner} /> : null}
            </div>
          ) : null}
        </div>
      ))}
    </section></div></ClientPortalFrame>;
}
export function ClientSharedLinksPage() {
  const { clientId } = useWorkspace();
  const { session } = useClientAuth();
  const advertisers = session.role === 'publisher' && !isDemo() && session.portals.length > 1
    ? session.portals : undefined;
  return <ClientPortalFrame><SharedLinksPanel clientId={clientId} advertisers={advertisers} /></ClientPortalFrame>;
}
export function ClientPlanPage() {
  const { session } = useClientAuth();
  const { clientId } = useWorkspace();
  const query = useQuery({ queryKey: ['plan', clientId], queryFn: () => getPlan(clientId), enabled: session.role !== 'publisher' });
  return (
    <ClientPortalFrame>
      <div className="mx-auto grid max-w-3xl gap-5">
        <h1 className="text-3xl font-semibold tracking-tight">Plan &amp; usage</h1>
        <BillingPanel clientId={clientId} required={session.portals.find(p => p.client_id === clientId)?.billing_required === true} publisher={session.role === 'publisher'} />
        {session.role === 'publisher' ? (
          <p className="text-sm text-muted-foreground">Your advertiser manages the plan and review limits for this workspace.</p>
        ) : query.error ? <p role="alert" className="text-destructive">{query.error.message}</p> : query.data ? (
          <Card>
            <CardHeader>
              <CardTitle className="capitalize">{query.data.plan} workspace</CardTitle>
              <CardDescription>Review usage resets on the first day of each month (UTC).</CardDescription>
            </CardHeader>
            <CardContent className="grid gap-4 sm:grid-cols-2">
              <UsageMeter used={query.data.publishers} limit={query.data.publisherLimit} label="Active or invited publisher teams" />
              <UsageMeter used={query.data.monthlyReviews} limit={query.data.monthlyReviewLimit} label="Reviews submitted this month" />
            </CardContent>
          </Card>
        ) : <p role="status">Loading plan…</p>}
        <div className="flex flex-wrap gap-3">
          <a href="https://adchecked.com/pricing" className={buttonVariants({ variant: 'outline' })}>Compare plans</a>
          <a href={isDemo() ? "/demo/signup" : "mailto:hello@adchecked.com?subject=AdChecked%20plan%20change"} className={buttonVariants()}>Contact us to change plans</a>
        </div>
      </div>
    </ClientPortalFrame>
  );
}

function UsageMeter({ used, limit, label }: { used: number; limit: number; label: string }) {
  return (
    <div className="grid gap-3 rounded-xl border p-4">
      <p className="text-sm font-medium">{label}</p>
      <p className="text-2xl font-semibold tabular-nums">{used.toLocaleString()} <span className="text-base font-normal text-muted-foreground">/ {limit.toLocaleString()}</span></p>
      {limit > 0 ? (
        <>
          <progress aria-label={label} max={limit} value={Math.min(used, limit)} className="h-2 w-full overflow-hidden rounded-full bg-muted accent-primary [&::-webkit-progress-bar]:bg-muted [&::-webkit-progress-value]:bg-primary" />
          <p className="text-xs text-muted-foreground">{used >= limit ? 'Limit reached' : `${(limit - used).toLocaleString()} remaining`}</p>
        </>
      ) : null}
    </div>
  );
}
