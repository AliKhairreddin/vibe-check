import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { ArrowUpRight, BookOpen, CheckCircle2, CircleHelp, Clock3, RefreshCw, ShieldCheck, UserRound, XCircle } from 'lucide-react';
import { requestJson, type ClientReviewItem } from '@/lib/api';
import { getWorkspaceGuidelines, listPublishers, listWorkspaceVerticals, savePublisherApproval, type ApprovalMode, type Publisher } from '@/lib/workspace-api';
import { useClientAuth, ClientPortalFrame } from './client-dashboard';
import { useWorkspace } from './workspace-context';
import { Badge } from './ui/badge';
import { Button, buttonVariants } from './ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from './ui/card';
import { Select } from './ui/select';

const choices = [
  { id: 'strict', name: 'Strict', icon: ShieldCheck, text: 'Automatically approve compliant creatives and reject violations. Reject any policy concern that remains unresolved after the final check.' },
  { id: 'balanced', name: 'Balanced', icon: CircleHelp, text: 'Decide clear cases automatically. Send unresolved policy concerns to your team for a decision.' },
  { id: 'manual', name: 'Manual', icon: UserRound, text: 'Your team approves or rejects each release using the initial AdChecked report.' },
] as const;
type Settings = { mode: ApprovalMode; version: number; subscribed: boolean };
const date = (value: number) => new Date(value).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });

function PublisherModeRow({ publisher, defaultMode }: { publisher: Publisher; defaultMode: ApprovalMode }) {
  const { clientId } = useWorkspace();
  const cache = useQueryClient();
  const [draft, setDraft] = useState<{ mode: ApprovalMode | null; version: number }>();
  const { publisherId, name, approvalMode, approvalVersion } = publisher;
  const key = ['publishers', clientId];
  const save = useMutation({
    mutationFn: (value: NonNullable<typeof draft>) => savePublisherApproval(clientId, publisherId, value.mode, value.version),
    onSuccess: result => {
      cache.setQueryData<Publisher[]>(key, rows => rows?.map(row => row.publisherId === publisherId ? { ...row, ...result } : row));
      setDraft(undefined);
    },
  });
  const selected = draft ? draft.mode : approvalMode;
  return <div className="grid min-w-0 gap-2 py-3 first:pt-0 last:pb-0">
    <div className="grid items-center gap-2 sm:grid-cols-[minmax(0,1fr)_auto]">
      <div className="min-w-0">
        <p className="text-sm font-medium wrap-anywhere">{name}</p>
        <p className="text-xs text-muted-foreground wrap-anywhere">{publisher.username}</p>
      </div>
      <div className="flex min-w-0 items-center gap-2">
        <Select aria-label={`Approval mode for ${name}`} className="h-10 flex-1 sm:h-9 sm:w-44 sm:flex-none" disabled={save.isPending}
          value={selected ?? 'default'} active={Boolean(selected)}
          options={[{ value: 'default', label: `Default (${choices.find(c => c.id === defaultMode)?.name})` },
            ...choices.map(c => ({ value: c.id, label: c.name }))]}
          onValueChange={value => {
            save.reset();
            setDraft({ mode: choices.find(c => c.id === value)?.id ?? null, version: draft?.version ?? approvalVersion });
          }} />
        <Button className="h-10 sm:h-9" aria-label={`Save approval mode for ${name}`} disabled={!draft || selected === approvalMode || save.isPending}
          onClick={() => draft && save.mutate(draft)}>{save.isPending ? 'Saving…' : 'Save'}</Button>
      </div>
    </div>
    {save.isSuccess && <p role="status" className="text-xs text-muted-foreground">Approval mode saved for {name}.</p>}
    {save.error && <div role="alert" className="text-sm text-destructive">{save.error.message} <Button size="sm" variant="outline"
      onClick={() => { save.reset(); setDraft(undefined); void cache.invalidateQueries({ queryKey: key }); }}>Reload</Button></div>}
  </div>;
}

export function ApprovalSettingsPage() {
  const { session } = useClientAuth();
  const { clientId } = useWorkspace();
  const name = session.portals.find(p => p.client_id === clientId)?.display_name;
  const enabled = session.role === 'client' && Boolean(name);
  const path = '/api/client/' + encodeURIComponent(clientId) + '/approval-settings';
  const cache = useQueryClient();
  const [draft, setDraft] = useState<Settings>();
  const query = useQuery({ queryKey: ['approval-settings', clientId], queryFn: () => requestJson<Settings>(path), enabled });
  const publishers = useQuery({ queryKey: ['publishers', clientId], queryFn: () => listPublishers(clientId), enabled });
  const policy = useQuery({ queryKey: ['workspace-guidelines', clientId], queryFn: () => getWorkspaceGuidelines(clientId), enabled });
  const verticals = useQuery({ queryKey: ['workspace-verticals', clientId], queryFn: () => listWorkspaceVerticals(clientId), enabled });
  const save = useMutation({
    mutationFn: (value: Settings) => requestJson<Settings>(path, { method: 'PUT', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mode: value.mode, expected_version: value.version, ...(!value.subscribed ? { subscribe: false } : {}) }) }),
    onSuccess: data => { cache.setQueryData(['approval-settings', clientId], data); setDraft(undefined); },
  });
  const current = query.data;
  const selected = draft ?? current;
  const active = verticals.data?.filter(v => v.enabled);
  const dirty = selected?.mode !== current?.mode || selected?.subscribed !== current?.subscribed;
  return <ClientPortalFrame workspaceName={name}>
    <div className="mx-auto grid w-full max-w-3xl gap-5">
      <header className="grid gap-2">
        <p className="text-sm font-medium text-muted-foreground">{name}</p>
        <div className="flex flex-wrap items-center justify-between gap-2"><h1 className="text-2xl font-semibold tracking-tight sm:text-3xl">Automatic approvals</h1>
          {current && <Badge variant="outline" className="capitalize"><span className={current.mode === 'manual' ? 'size-2 rounded-full bg-zinc-400' : 'size-2 rounded-full bg-emerald-500'} />Default · {current.mode}</Badge>}
        </div>
        <p className="text-sm leading-6 text-muted-foreground">Choose how {name} decides on creatives released by your publishers.</p>
      </header>
      {!enabled ? <p>Only advertisers can manage approvals.</p> : query.error ? <p role="alert">{query.error.message} <Button variant="outline" onClick={() => void query.refetch()}>Retry</Button></p> : !selected ? <p>Loading settings…</p> : <>
        <Card><CardHeader><CardTitle>Default approval mode</CardTitle><CardDescription>Applies to new publishers and anyone using the default. You can override individual decisions in the Review queue.</CardDescription></CardHeader>
          <CardContent className="grid gap-4">
            <fieldset disabled={save.isPending} className="grid gap-2.5" aria-label="Approval mode">
              {choices.map(({ id, icon: Icon, name: label, text }) => <label key={id} className={'flex cursor-pointer items-start gap-3 rounded-xl border p-4 transition-colors focus-within:ring-2 focus-within:ring-ring ' + (id === selected.mode ? 'border-primary bg-primary/5' : 'hover:bg-muted/40')}>
                <Icon className="mt-0.5 size-5 shrink-0" />
                <span className="grid flex-1 gap-1 text-sm"><span className="font-semibold">{label}</span><span className="leading-5 text-muted-foreground">{text}</span></span>
                <input type="radio" name="approval-mode" className="mt-1 size-4 accent-primary" checked={selected.mode === id} onChange={() => { save.reset(); setDraft({ ...selected, mode: id }); }} />
              </label>)}
            </fieldset>
            <p className="flex gap-2 text-xs leading-5 text-muted-foreground"><Clock3 className="mt-0.5 size-4 shrink-0" />In automatic modes, missing evidence or a service failure keeps the decision pending. Temporary errors retry automatically.</p>
            {current?.subscribed && <label className="flex gap-2 text-sm"><input type="checkbox" checked={selected.subscribed} onChange={e => setDraft({ ...selected, subscribed: e.target.checked })} />Send decision updates to the connected API webhook</label>}
            {save.error && <div role="alert" className="text-sm text-destructive">{save.error.message} <Button variant="outline" onClick={() => { setDraft(undefined); save.reset(); void query.refetch(); }}>Reload</Button></div>}
            <div className="flex flex-wrap items-center justify-between gap-3 border-t pt-4">
              <span role="status" className="text-xs text-muted-foreground">{dirty ? 'Unsaved changes' : save.isSuccess ? 'Approval settings saved' : 'Completed decisions stay unchanged.'}</span>
              <Button disabled={!dirty || save.isPending} onClick={() => save.mutate(selected)}>{save.isPending ? 'Saving…' : 'Save settings'}</Button>
            </div>
          </CardContent>
        </Card>
        <Card>
          <CardHeader>
            <CardTitle>Publisher overrides</CardTitle>
            <CardDescription>Give a publisher its own mode or select Default to follow {name}’s settings.</CardDescription>
          </CardHeader>
          <CardContent className="divide-y">
            {publishers.error ? <p role="alert">{publishers.error.message} <Button variant="outline" onClick={() => void publishers.refetch()}>Retry</Button></p>
              : !publishers.data || !current ? <p className="text-sm text-muted-foreground">Loading publishers…</p>
              : !publishers.data.length ? <p className="text-sm text-muted-foreground">Invited publishers will appear here.</p>
              : publishers.data.map(publisher => <PublisherModeRow key={publisher.publisherId} publisher={publisher} defaultMode={current.mode} />)}
          </CardContent>
        </Card>
        <Card><CardHeader><div className="flex flex-wrap items-center justify-between gap-2"><CardTitle className="flex items-center gap-2"><BookOpen className="size-5" />Review guidelines</CardTitle>
          <Link to="/client/guidelines" className={buttonVariants({ variant: 'outline', size: 'sm' })}>Manage guidelines <ArrowUpRight /></Link></div>
          <CardDescription>At release, a separate AI reviewer checks the saved creative evidence against your latest applicable rules before seeing the initial result. A third review resolves disagreements and uncertain results.</CardDescription></CardHeader>
          <CardContent className="flex flex-wrap gap-2">{policy.data && <Badge variant="secondary">Default v{policy.data.version} · {policy.data.enabled ? policy.data.updated_at ? date(policy.data.updated_at) : 'Active' : 'Paused'}</Badge>}
            {active?.map(v => <Badge key={v.verticalId} variant="outline">{v.name}{v.version > 0 ? ' · v' + v.version : ' · Default'}</Badge>)}
            {(policy.error || verticals.error) && <p role="alert">Some guidelines could not be loaded.</p>}
          </CardContent>
        </Card>
      </>}
    </div>
  </ClientPortalFrame>;
}

export function VerificationBadge({ review }: { review: ClientReviewItem }) {
  const check = review.verification;
  if (!check) return null;
  const approved = check.decision === 'approved';
  const Icon = check.state === 'complete' ? approved ? CheckCircle2 : XCircle : check.state === 'overridden' ? UserRound : Clock3;
  const text = { queued: 'Verification queued', checking: 'Verifying', retrying: 'Retry pending', failed: 'Check failed', attention: 'Needs attention',
    overridden: review.decision ? review.decision.decision === 'approved' ? 'Approved manually' : 'Rejected manually' : 'Reset to pending', cancelled: 'Manual review', complete: approved ? 'Auto-approved' : 'Auto-rejected' };
  return <Badge variant="outline" className={check.state !== 'complete' ? '' : approved ? 'text-emerald-700 dark:text-emerald-400' : 'text-destructive'}><Icon />{text[check.state]}</Badge>;
}

export function ReviewVerification({ review, clientId }: { review: ClientReviewItem; clientId: string }) {
  const check = review.verification;
  const { session } = useClientAuth();
  const cache = useQueryClient();
  const retry = useMutation({
    mutationFn: () => requestJson('/api/client/' + encodeURIComponent(clientId) + '/reviews/' + encodeURIComponent(review.job_id) + '/retry', { method: 'POST' }),
    onSuccess: () => void cache.invalidateQueries({ queryKey: ['client', clientId] }),
  });
  if (!check) return null;
  return <Card className="min-w-0"><CardHeader>
    <div className="flex flex-wrap items-center justify-between gap-2"><CardTitle className="flex items-center gap-2"><ShieldCheck className="size-5" />Advertiser verification</CardTitle><VerificationBadge review={review} /></div>
    <CardDescription><span className="capitalize">{check.mode}</span> mode{check.baseVersion != null && check.baseVersion > 0 ? ' · Guidelines v' + check.baseVersion : ''}{check.verticalVersion ? ' · Vertical v' + check.verticalVersion : ''}</CardDescription>
    </CardHeader>
    <CardContent className="grid gap-4 text-sm leading-6 wrap-anywhere">
      {[check.second, check.tie].map((item, i) => item && <div key={i} className="grid gap-1.5 border-t pt-3">
        <div className="flex flex-wrap items-center gap-2"><span className="font-semibold">{i ? 'Final check' : 'Independent review'}</span>
          <Badge variant="secondary">{({ green: 'Compliant', yellow: 'Uncertain', red: 'Violation' })[item.result]}</Badge>
          <span className="text-xs text-muted-foreground">{item.model === 'anthropic/claude-haiku-5.5' ? 'Claude Haiku 5.5' : item.model === 'openai/gpt-6.1-terra' ? 'GPT-6.1 Terra' : item.model}</span></div>
        <p>{item.explanation}</p><p className="text-muted-foreground"><strong>Rule</strong> · {item.rule}</p>
        <p className="text-muted-foreground"><strong>Evidence</strong> · {item.evidence}</p>
      </div>)}
      {check.message && check.message !== (check.tie ?? check.second)?.explanation && <p>{check.message}</p>}
      {check.state === 'overridden' && <p>The advertiser’s manual decision takes precedence.</p>}
      {check.state === 'failed' && session.role === 'client' && <Button className="w-fit" variant="outline" disabled={retry.isPending} onClick={() => retry.mutate()}><RefreshCw />Retry verification</Button>}
      {retry.error && <p role="alert">{retry.error.message}</p>}
    </CardContent>
  </Card>;
}
