import { MAX_BATCH_ITEMS } from '../../../shared/reviewLimits';
import { isDemo } from '@/lib/demo';
import { useState } from 'react';
import { Dialog } from '@base-ui/react/dialog';
import { useInfiniteQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { Check, Copy, Link2, LoaderCircle, ShieldOff } from 'lucide-react';
import { Badge } from './ui/badge';
import { Button } from './ui/button';
import { Input } from './ui/input';
import { createShare, listShares, revokeShare } from '@/lib/workspace-api';

type ShareButtonProps = { jobIds: string[]; clientId?: string; offerId?: string; label?: string; size?: 'sm' | 'xs'; disabled?: boolean; title?: string };

export function ShareButton(props: ShareButtonProps) {
  return <ShareLinkControl key={JSON.stringify([props.clientId, props.offerId, [...props.jobIds].sort()])} {...props} />;
}

function ShareLinkControl({ jobIds, clientId, offerId, label, size = 'sm', disabled, title }: ShareButtonProps) {
  const [url, setUrl] = useState('');
  const [copied, setCopied] = useState(false);
  const cache = useQueryClient();
  const mutation = useMutation({
    mutationFn: () => createShare(jobIds, clientId, offerId),
    onSuccess: async result => {
      setUrl(result.url);
      void cache.invalidateQueries({ queryKey: ['shares'] });
      try { await navigator.clipboard.writeText(result.url); setCopied(true); } catch { setCopied(false); }
    },
  });
  return <Dialog.Root>
    <Dialog.Trigger
      render={<Button size={size} variant="outline" />}
      disabled={disabled || !jobIds.length || jobIds.length > MAX_BATCH_ITEMS || mutation.isPending}
      onClick={() => { if (!url) mutation.mutate(); }}
      title={title ?? (jobIds.length > MAX_BATCH_ITEMS ? `Select up to ${MAX_BATCH_ITEMS} creatives per link` : `Share ${jobIds.length} completed creative${jobIds.length === 1 ? '' : 's'} in one public link, valid for 30 days`)}
    >
      {mutation.isPending ? <LoaderCircle className="animate-spin" /> : <Link2 />} {label ?? (jobIds.length > 1 ? `Share ${jobIds.length} creatives` : 'Share creative')}
    </Dialog.Trigger>
    <Dialog.Portal>
      <Dialog.Backdrop className="fixed inset-0 z-40 bg-black/45" onClick={event => event.stopPropagation()} />
      <Dialog.Popup className="fixed top-1/2 left-1/2 z-50 grid w-[calc(100%_-_2rem)] max-w-md -translate-x-1/2 -translate-y-1/2 gap-4 rounded-xl border bg-popover p-5 text-popover-foreground shadow-xl" onClick={event => event.stopPropagation()} onKeyDown={event => { if (event.key === 'Enter') event.stopPropagation(); }}>
        <Dialog.Title className="font-semibold">{isDemo() ? 'Simulated sharing' : 'Shareable link'}</Dialog.Title>
        <Dialog.Description className="text-sm text-muted-foreground">
          {isDemo() ? 'This private demo shortcut only works in your session. Nothing is published or shared with another visitor.' : `${jobIds.length} completed creative${jobIds.length === 1 ? '' : 's'} in one link. Anyone with this link can view these reviews for 30 days. Revoke it in Shared links.`}
        </Dialog.Description>
        {mutation.isPending ? <p role="status" className="flex items-center gap-2 text-sm"><LoaderCircle className="size-4 animate-spin" />Creating link…</p> : null}
        {url ? <div className="grid gap-2">
          <p role="status" className="flex items-center gap-1 text-sm font-medium">{copied ? <Check className="size-4" /> : <Copy className="size-4" />}{copied ? 'Link copied' : 'Copy this link'}</p>
          <Input aria-label="Public creative link" readOnly value={url} onFocus={event => event.target.select()} />
          <Button variant="outline" onClick={() => void navigator.clipboard.writeText(url).then(() => setCopied(true)).catch(() => setCopied(false))}><Copy />Copy link</Button>
        </div> : null}
        {mutation.error ? <div className="grid gap-2"><p role="alert" className="text-sm text-destructive">{mutation.error.message}</p><Button variant="outline" onClick={() => mutation.mutate()}>Retry</Button></div> : null}
        <Dialog.Close render={<Button className="justify-self-end" variant="ghost" />}>Done</Dialog.Close>
      </Dialog.Popup>
    </Dialog.Portal>
  </Dialog.Root>;
}

type LinkScopes = { clientId?: string; advertisers?: { client_id: string; display_name: string }[] };

function SharedLinksHeader({ count }: { count?: string }) {
  return (
    <header>
      <div className="flex items-center gap-2">
        <h1 className="text-2xl font-semibold tracking-tight">Shared links</h1>
        {count && <Badge variant="outline">{count}</Badge>}
      </div>
      <p className="mt-1 text-sm text-muted-foreground">{isDemo()
        ? 'Simulated links remain private to this demo. Nothing is published.'
        : 'Anyone with an active link can view results without signing in. Revoking a link keeps the reviews in the advertiser’s workspace.'}</p>
    </header>
  );
}

export function SharedLinksPanel({ clientId, advertisers }: LinkScopes) {
  return (
    <div className="mx-auto grid min-w-0 max-w-5xl gap-4">
      {advertisers && <SharedLinksHeader />}
      {advertisers ? advertisers.map(portal => (
        <WorkspaceLinks key={portal.client_id} clientId={portal.client_id} advertiser={portal.display_name} />
      )) : <WorkspaceLinks key={clientId} clientId={clientId} />}
    </div>
  );
}

function WorkspaceLinks({ clientId, advertiser }: { clientId?: string; advertiser?: string }) {
  const cache = useQueryClient();
  const query = useInfiniteQuery({
    queryKey: ['shares', clientId ?? 'admin', 'pages'],
    initialPageParam: '',
    queryFn: ({ pageParam }) => listShares(clientId, pageParam),
    getNextPageParam: page => page.next,
  });
  const links = query.data?.pages.flatMap(page => page.links) ?? [];
  const count = query.data ? String(links.length) + (query.hasNextPage ? '+' : '') : undefined;
  const [confirmId, setConfirmId] = useState<string | null>(null);
  const mutation = useMutation({
    mutationFn: (id: string) => revokeShare(id, clientId),
    onSuccess: async () => {
      setConfirmId(null);
      await cache.invalidateQueries({ queryKey: ['shares'] });
    },
  });

  return (
    <section aria-label={advertiser ?? 'Your shared links'} className="grid min-w-0 gap-2">
      {advertiser ? <div className="flex items-center gap-2">
        <h2 className="wrap-anywhere font-semibold">{advertiser}</h2>
        {count && <Badge variant="outline">{count}</Badge>}
      </div> : <SharedLinksHeader count={count} />}
      {query.error && <p role="alert" className="text-sm text-destructive">{query.error.message}</p>}
      {query.isLoading ? <p role="status">Loading shared links…</p> : !links.length ? (
        !query.error && <p className="rounded-xl border border-dashed p-4 text-sm text-muted-foreground">No shared links yet.</p>
      ) : (
        <div className="min-w-0 divide-y rounded-xl border bg-card">
          {links.map(link => {
            const active = !link.revokedAt && link.expiresAt > Date.now();
            return (
              <div key={link.shareId} className="flex flex-wrap items-center justify-between gap-3 p-4">
                <div className="min-w-0 flex-[1_1_20rem]">
                  <div className="flex flex-wrap items-center gap-2">
                    <p className="wrap-anywhere font-medium">{link.title}</p>
                    <Badge variant="outline" className={active ? 'border-emerald-600/30 bg-emerald-500/10 text-emerald-800 dark:text-emerald-300' : undefined}>
                      {link.revokedAt ? 'Revoked' : active ? 'Active' : 'Expired'}
                    </Badge>
                  </div>
                  <p className="mt-1 text-xs leading-5 text-muted-foreground">
                    {link.count} creative{link.count === 1 ? '' : 's'} · Created {new Date(link.createdAt).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}
                    <span className="max-sm:block sm:before:content-['·'] sm:before:mx-1">{link.revokedAt ? 'Revoked' : active ? 'Expires' : 'Expired'} {new Date(link.revokedAt ?? link.expiresAt).toLocaleDateString()}</span>
                  </p>
                </div>
                {active ? (
                  <Dialog.Root open={confirmId === link.shareId} onOpenChange={open => {
                    if (mutation.isPending) return;
                    mutation.reset();
                    setConfirmId(open ? link.shareId : null);
                  }}>
                    <Dialog.Trigger render={<Button variant="outline" size="sm" className="max-sm:h-9" disabled={mutation.isPending} />}>
                      <ShieldOff />Revoke link
                    </Dialog.Trigger>
                    <Dialog.Portal>
                      <Dialog.Backdrop className="fixed inset-0 z-40 bg-black/45" />
                      <Dialog.Popup className="fixed top-1/2 left-1/2 z-50 grid w-[calc(100%-2rem)] max-w-md -translate-x-1/2 -translate-y-1/2 gap-4 rounded-xl border bg-popover p-5 text-popover-foreground shadow-xl">
                        <Dialog.Title className="font-semibold">Revoke this link?</Dialog.Title>
                        <Dialog.Description className="wrap-anywhere text-sm leading-6 text-muted-foreground">
                          Anyone using {advertiser ? advertiser + '’s' : 'the'} link to “{link.title}” will lose access immediately. Released reviews will stay in the advertiser’s workspace.
                        </Dialog.Description>
                        {mutation.error ? <p role="alert" className="text-sm text-destructive">{mutation.error.message}</p> : null}
                        <div className="flex justify-end gap-2">
                          <Dialog.Close render={<Button variant="outline" disabled={mutation.isPending} />}>Cancel</Dialog.Close>
                          <Button variant="destructive" disabled={mutation.isPending} onClick={() => mutation.mutate(link.shareId)}>
                            {mutation.isPending ? <LoaderCircle className="animate-spin" /> : <ShieldOff />}Revoke link
                          </Button>
                        </div>
                      </Dialog.Popup>
                    </Dialog.Portal>
                  </Dialog.Root>
                ) : null}
              </div>
            );
          })}
        </div>
      )}
      {query.hasNextPage && <Button variant="outline" className="justify-self-start" size="sm"
        disabled={query.isFetching} onClick={() => void query.fetchNextPage()}>
        {query.isFetchingNextPage && <LoaderCircle className="animate-spin" />}Show older links
      </Button>}
    </section>
  );
}
