import { useState, type FormEvent } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { CarFront, ChevronRight, Copy, FileUp, House, Plus, Search, Tag, X } from 'lucide-react';
import { VERTICAL_CATALOG } from '../../../convex/verticalCatalog';
import { requestJson, type OfferOverride } from '@/lib/api';
import { importWorkspaceGuidelines, supportsOfferManagement } from '@/lib/workspace-api';
import { ClientPortalFrame, useClientAuth } from './client-dashboard';
import { useWorkspace } from './workspace-context';
import { Badge } from './ui/badge';
import { Button, buttonVariants } from './ui/button';
import { Input } from './ui/input';
import { Label } from './ui/label';
import { Select } from './ui/select';
import { Sheet, SheetContent, SheetDescription, SheetTitle } from './ui/sheet';
import { Textarea } from './ui/textarea';

type Offer = {
  id: string;
  version: string;
  name: string;
  website: string;
  categoryId: string;
  category: string;
  managed: boolean;
  publisherIds?: string[];
  status: string;
  approval: string;
  guideline: string;
  guidelineId: string;
  guidelineRevision: number;
  changed: boolean;
};
type Guideline = { id: string; name: string; categoryId: string; revision: number };
type Library = { offers: Offer[]; guidelines: Guideline[]; publishers: { id: string; name: string }[] };
type Policy = {
  officialGuidelines: string;
  internalOverrides: (Omit<OfferOverride, 'override_id'> & { overrideId: string })[];
};
const endpoint = (id: string) => '/api/client/' + encodeURIComponent(id) + '/offers';
const key = (g: Guideline) => g.id + '@' + g.revision;
const statuses = [
  { value: 'active', label: 'Active' },
  { value: 'paused', label: 'Paused' },
  { value: 'archived', label: 'Archived' },
];

export function WorkspaceOffersPage() {
  const { clientId } = useWorkspace();
  const { session } = useClientAuth();
  const allowed =
    session.role === 'client' && supportsOfferManagement(clientId) && session.portals.some((p) => p.client_id === clientId);
  return (
    <ClientPortalFrame workspaceName={session.portals.find((p) => p.client_id === clientId)?.display_name}>
      {allowed ? <Offers key={clientId} clientId={clientId} /> : <p>Only advertisers can manage offers.</p>}
    </ClientPortalFrame>
  );
}

function Offers({ clientId }: { clientId: string }) {
  const [edit, setEdit] = useState<Offer | 'new'>();
  const [search, setSearch] = useState('');
  const [filter, setFilter] = useState('current');
  const [notice, setNotice] = useState('');
  const cache = useQueryClient();
  const library = useQuery({
    queryKey: ['workspace-offers', clientId],
    queryFn: () => requestJson<Library>(endpoint(clientId)),
    retry: false,
  });
  const data = library.data;
  const rows =
    data?.offers.filter(
      (o) =>
        (filter === 'current' ? o.status !== 'archived' : o.status === filter) &&
        [o.name, o.category, o.guideline].join(' ').toLowerCase().includes(search.trim().toLowerCase()),
    ) ?? [];
  function saved(name: string, status: string) {
    setEdit(undefined);
    setSearch('');
    setFilter(status === 'archived' ? 'archived' : 'current');
    setNotice(
      name +
        ' saved. ' +
        (status === 'active'
          ? 'New submissions use the assigned guidelines.'
          : 'New submissions are off. Existing reports remain available.'),
    );
    for (const area of [
      'workspace-offers',
      'workspace-verticals',
      'publisher-verticals',
      'workspace-guidelines',
      'workspace-offer-set',
    ])
      void cache.invalidateQueries({ queryKey: [area, clientId] });
  }
  return (
    <div className="mx-auto grid w-full min-w-0 max-w-6xl gap-5">
      <header className="grid grid-cols-[1fr_auto] items-center gap-2 sm:flex">
        <div className="flex items-center gap-2 sm:mr-auto">
          <h1 className="font-heading text-2xl font-semibold tracking-tight sm:text-3xl">Offers</h1>
          {data && <Badge variant="secondary">{rows.length}</Badge>}
        </div>
        <div className="col-span-2 row-start-2 flex min-w-0 gap-2 sm:w-full sm:max-w-md">
          <div className="relative min-w-0 flex-1">
            <Search className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground" />
            <Input
              type="search"
              className="pl-9"
              value={search}
              placeholder="Search offers"
              aria-label="Search offers"
              onChange={(e) => setSearch(e.target.value)}
            />
          </div>
          <Select
            aria-label="Filter offers"
            className="w-32"
            value={filter}
            onValueChange={setFilter}
            options={[{ value: 'current', label: 'Current' }, ...statuses]}
          />
        </div>
        <Button
          disabled={!data}
          onClick={() => {
            setNotice('');
            setEdit('new');
          }}
        >
          <Plus />
          New offer
        </Button>
      </header>
      {notice && (
        <p role="status" className="rounded-lg border bg-muted/40 p-3 text-sm wrap-anywhere">
          {notice}
        </p>
      )}
      {library.isLoading ? (
        <p role="status">Loading offers…</p>
      ) : library.error ? (
        <div role="alert" className="grid justify-items-start gap-3">
          {library.error.message}
          <Button variant="outline" onClick={() => void library.refetch()}>
            Retry
          </Button>
        </div>
      ) : !rows.length ? (
        <div className="grid justify-items-center gap-2 rounded-xl border border-dashed p-10 text-center">
          <Tag />
          <h2 className="font-semibold">
            {data?.offers.length ? 'No matching offers' : 'Create your first offer'}
          </h2>
          <p className="text-sm text-muted-foreground">
            {data?.offers.length
              ? 'Change the search or status filter.'
              : 'Give it a name and assign guidelines so your publishers can submit creatives.'}
          </p>
        </div>
      ) : (
        <div className="min-w-0 divide-y overflow-hidden rounded-xl border bg-card text-sm">
          <div className="hidden grid-cols-[1.2fr_1fr_0.85fr_6rem_1rem] gap-4 bg-muted/30 px-5 py-3 text-xs font-medium text-muted-foreground md:grid">
            <span>Offer</span>
            <span>Guidelines</span>
            <span>Publisher access</span>
            <span>Status</span>
          </div>
          {rows.map((o) => {
            const Icon =
              o.categoryId === 'auto-insurance' ? CarFront : o.categoryId === 'home-insurance' ? House : Tag;
            return (
              <button
                key={o.id}
                className="grid w-full min-w-0 cursor-pointer grid-cols-[minmax(0,1fr)_auto_1rem] items-center gap-x-3 gap-y-2 p-4 text-left wrap-anywhere hover:bg-muted/40 md:grid-cols-[1.2fr_1fr_0.85fr_6rem_1rem] md:gap-4 md:p-5"
                onClick={() => {
                  setNotice('');
                  setEdit(o);
                }}
              >
                <span className="flex min-w-0 items-center gap-3">
                  <span className="hidden rounded-lg border p-2 sm:block">
                    <Icon className="size-4" />
                  </span>
                  <span className="min-w-0">
                    <span className="block font-semibold">{o.name}</span>
                    <span className="text-xs text-muted-foreground">{o.category}</span>
                  </span>
                </span>
                <span className="max-md:col-span-3">
                  <span className="text-muted-foreground md:hidden">Guidelines · </span>
                  {o.changed ? 'Workspace guidelines' : o.guideline + ' · v' + o.guidelineRevision}
                </span>
                <span className="text-muted-foreground max-md:col-span-3">
                  {o.publisherIds ? o.publisherIds.length + ' selected' : 'All authorized publishers'}
                </span>
                <Badge
                  variant={o.status === 'active' ? 'outline' : 'secondary'}
                  className="capitalize max-md:col-start-2 max-md:row-start-1"
                >
                  {o.status === 'active' && <span className="size-1.5 rounded-full bg-emerald-500" />}
                  {o.status}
                </Badge>
                <ChevronRight className="size-4 text-muted-foreground max-md:col-start-3 max-md:row-start-1" />
              </button>
            );
          })}
        </div>
      )}
      {data && (
        <p className="text-sm text-muted-foreground">
          Each offer uses its assigned guidelines. You can create several offers in the same category.
        </p>
      )}
      {data && edit && (
        <OfferPanel
          clientId={clientId}
          data={data}
          old={edit === 'new' ? undefined : edit}
          close={() => setEdit(undefined)}
          saved={saved}
        />
      )}
    </div>
  );
}

function OfferPanel({
  clientId,
  data,
  old,
  close,
  saved,
}: {
  clientId: string;
  data: Library;
  old?: Offer;
  close: () => void;
  saved: (name: string, status: string) => void;
}) {
  const [name, setName] = useState(old?.name ?? '');
  const [website, setWebsite] = useState(old?.website ?? '');
  const [categoryId, setCategory] = useState(old?.categoryId ?? '');
  const [status, setStatus] = useState(old?.status ?? 'active');
  const [approval, setApproval] = useState(old?.approval ?? 'inherit');
  const [members, setMembers] = useState<string[] | undefined>(old?.publisherIds);
  const [selection, setSelection] = useState(old ? old.guidelineId + '@' + old.guidelineRevision : '');
  const [title, setTitle] = useState('');
  const [text, setText] = useState('');
  const [rules, setRules] = useState<OfferOverride[]>([]);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState('');
  const [dirty, setDirty] = useState(false);
  const choices = data.guidelines.filter((g) => g.categoryId === categoryId);
  const chosen = choices.find((g) => key(g) === selection);
  const create = selection === 'new';
  const original = old && selection === old.guidelineId + '@' + old.guidelineRevision;
  const policy = useQuery({
    queryKey: ['workspace-offer-set', clientId, selection],
    enabled: !!chosen,
    queryFn: () =>
      requestJson<Policy>(
        endpoint(clientId) +
          '/guideline?id=' +
          encodeURIComponent(chosen!.id) +
          '&revision=' +
          chosen!.revision,
      ),
    retry: false,
  });
  const upload = useMutation({
    mutationFn: (file: File) => importWorkspaceGuidelines(clientId, file),
    onSuccess: (result) => {
      setText((t) => [t, result.text].filter(Boolean).join('\n\n'));
      setError(result.warnings.join(' '));
    },
  });
  const save = useMutation({
    mutationFn: () =>
      requestJson<{ name: string; status: string }>(endpoint(clientId), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          id: old?.id,
          version: old?.version,
          name: name.trim(),
          website: website.trim(),
          categoryId,
          status,
          approval,
          publisherIds: members,
          selection: !original && chosen ? { id: chosen.id, revision: chosen.revision } : undefined,
          newSet: create ? { name: title.trim(), text: text.trim(), rules } : undefined,
        }),
      }),
    onSuccess: (result) => saved(result.name, result.status),
  });
  function submit(event: FormEvent) {
    event.preventDefault();
    setError('');
    if (!name.trim() || !categoryId) return setError('Enter an offer name and choose its category.');
    if (!original && !chosen && !create) return setError('Choose a guideline set or create one.');
    if (create && (!title.trim() || !text.trim()))
      return setError('Add a name and text for your new guidelines.');
    if (members && !members.length) return setError('Select a publisher or allow all authorized publishers.');
    save.mutate();
  }
  function changeSelection(value: string) {
    if (create && (text || title) && !window.confirm('Discard this guideline draft?')) return false;
    setSelection(value);
    setDirty(true);
    setTitle('');
    setText('');
    setRules([]);
    setError('');
    upload.reset();
    return true;
  }
  const canEdit = !old || old.managed;
  const canAssign = canEdit || old.status === 'active';
  const busy = upload.isPending || save.isPending;
  function dismiss() {
    if (!busy && (!dirty || window.confirm('Discard your unsaved offer changes?'))) close();
  }
  return (
    <Sheet
      open
      onOpenChange={(open) => {
        if (!open) dismiss();
      }}
    >
      <SheetContent className="gap-0 data-[side=right]:w-full data-[side=right]:sm:max-w-xl">
        <div className="grid gap-1 border-b p-5 pr-12">
          <SheetTitle className="wrap-anywhere">{old ? old.name : 'New offer'}</SheetTitle>
          <SheetDescription>
            {old
              ? 'Changes apply to new submissions. Existing reports keep their original guidelines.'
              : 'Publishers choose the offer. AdChecked applies its guidelines automatically.'}
          </SheetDescription>
        </div>
        <form className="flex min-h-0 flex-1 flex-col" onSubmit={submit} onChange={() => setDirty(true)}>
          <fieldset
            disabled={busy}
            className="grid min-h-0 min-w-0 flex-1 content-start gap-5 overflow-y-auto p-5"
          >
            {canEdit ? (
              <>
                <div className="grid gap-2">
                  <Label htmlFor="offer-name">Offer name</Label>
                  <Input
                    id="offer-name"
                    autoFocus
                    required
                    maxLength={160}
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    placeholder="Name shown to publishers"
                  />
                </div>
                <div className="grid gap-2">
                  <Label htmlFor="offer-site">Offer URL (optional)</Label>
                  <Input
                    id="offer-site"
                    type="url"
                    placeholder="https://"
                    maxLength={2048}
                    value={website}
                    onChange={(e) => setWebsite(e.target.value)}
                  />
                </div>
                <div className="grid gap-2">
                  <Label htmlFor="offer-category">Category</Label>
                  <Select
                    id="offer-category"
                    disabled={!!old || busy}
                    value={categoryId}
                    onValueChange={(v) => {
                      if (changeSelection('')) setCategory(v);
                    }}
                    options={[
                      { value: '', label: 'Choose a category' },
                      ...VERTICAL_CATALOG.map(([value, label]) => ({ value, label })),
                    ]}
                  />
                  <p className="text-xs text-muted-foreground">
                    Set once when you create the offer. Publishers never have to select it.
                  </p>
                </div>
              </>
            ) : (
              <p className="text-sm">
                {old.category} · {old.name}
              </p>
            )}
            <div className="grid gap-2">
              <Label htmlFor="offer-guideline">Guidelines</Label>
              <Select
                id="offer-guideline"
                value={selection}
                onValueChange={changeSelection}
                disabled={!categoryId || busy || !canAssign}
                options={[
                  { value: '', label: !categoryId ? 'Choose a category first' : 'Choose guidelines' },
                  ...(old && !choices.some((g) => key(g) === old.guidelineId + '@' + old.guidelineRevision)
                    ? [{ value: old.guidelineId + '@' + old.guidelineRevision, label: 'Current guidelines' }]
                    : []),
                  ...choices.map((g) => ({ value: key(g), label: g.name + ' · v' + g.revision })),
                  { value: 'new', label: 'Create new guidelines' },
                ]}
              />
              {categoryId && !create && !chosen && !old && (
                <p className="text-xs text-muted-foreground">
                  {choices.length
                    ? 'Use a saved version or create your own.'
                    : 'No saved sets for this category yet. Choose Create new guidelines.'}
                </p>
              )}
              {chosen && (
                <p className="text-xs text-muted-foreground">
                  This offer will use the selected version until you assign another one.
                </p>
              )}
              {policy.error && (
                <p role="alert" className="text-sm text-destructive">
                  {policy.error.message}
                </p>
              )}
              {policy.data && chosen && (
                <>
                  <details className="min-w-0 rounded-lg border p-3 text-sm">
                    <summary className="cursor-pointer font-medium">Preview guidelines</summary>
                    <div className="mt-3 max-h-52 overflow-auto text-xs leading-5 whitespace-pre-wrap wrap-anywhere">
                      {policy.data.officialGuidelines}
                      {policy.data.internalOverrides.map((r) => (
                        <p key={r.overrideId} className="mt-3">
                          <strong>
                            {r.title}
                            {r.enabled ? '' : ' · Off'}
                          </strong>
                          <br />
                          {r.guidance}
                        </p>
                      ))}
                    </div>
                  </details>
                  {canAssign && (
                    <Button
                      variant="outline"
                      type="button"
                      className="w-fit"
                      onClick={() => {
                        setDirty(true);
                        setTitle(chosen.name + ' copy');
                        setText(policy.data.officialGuidelines);
                        setRules(
                          policy.data.internalOverrides.map(({ overrideId, ...rule }) => ({
                            ...rule,
                            override_id: overrideId,
                          })),
                        );
                        setSelection('new');
                      }}
                    >
                      <Copy />
                      Duplicate and edit
                    </Button>
                  )}
                </>
              )}
            </div>
            {create && (
              <>
                <div className="grid gap-2">
                  <Label htmlFor="set-title">Guideline set name</Label>
                  <Input
                    required
                    id="set-title"
                    value={title}
                    onChange={(e) => setTitle(e.target.value)}
                    maxLength={160}
                  />
                </div>
                <div className="grid gap-2">
                  <Label htmlFor="set-rules">Official guidelines</Label>
                  <Textarea
                    id="set-rules"
                    required
                    rows={7}
                    maxLength={200000}
                    value={text}
                    onChange={(e) => setText(e.target.value)}
                    placeholder="Paste the rules for this offer"
                  />
                  <Label className="cursor-pointer text-xs" htmlFor="offer-import">
                    <FileUp className="size-4" />
                    {upload.isPending ? 'Importing…' : 'Import a guideline file'}
                  </Label>
                  <Input
                    className="text-xs"
                    id="offer-import"
                    type="file"
                    accept=".pdf,.txt,.md,.docx"
                    onChange={(e) => {
                      const file = e.target.files?.[0];
                      if (file) upload.mutate(file);
                      e.target.value = '';
                    }}
                  />
                  {rules.map((r) => (
                    <div key={r.override_id} className="rounded-lg border p-3 text-xs wrap-anywhere">
                      <Button
                        className="float-right"
                        type="button"
                        size="icon"
                        variant="ghost"
                        aria-label={'Remove ' + r.title}
                        onClick={() => setRules((values) => values.filter((v) => v !== r))}
                      >
                        <X />
                      </Button>
                      <strong>
                        {r.title}
                        {r.enabled ? '' : ' · Off'}
                      </strong>
                      <p>{r.guidance}</p>
                    </div>
                  ))}
                </div>
              </>
            )}
            {canEdit && (
              <>
                <div className="grid gap-2">
                  <Label htmlFor="offer-access">Publisher access</Label>
                  <Select
                    id="offer-access"
                    value={members ? 'selected' : 'all'}
                    onValueChange={(v) => {
                      setDirty(true);
                      setMembers(v === 'selected' ? [] : undefined);
                    }}
                    options={[
                      { value: 'all', label: 'All authorized publishers' },
                      { value: 'selected', label: 'Selected publishers' },
                    ]}
                  />
                  {members && (
                    <div className="grid max-h-40 gap-3 overflow-auto rounded-lg border p-3">
                      {!data.publishers.length && (
                        <p className="text-sm">Add a publisher first or allow all authorized publishers.</p>
                      )}
                      {data.publishers.map((p) => (
                        <label key={p.id} className="flex items-center gap-2">
                          <input
                            type="checkbox"
                            checked={members.includes(p.id)}
                            onChange={(e) =>
                              setMembers(
                                e.target.checked ? [...members, p.id] : members.filter((id) => id !== p.id),
                              )
                            }
                          />
                          {p.name}
                        </label>
                      ))}
                    </div>
                  )}
                </div>
                <div className="grid gap-2">
                  <Label htmlFor="offer-approval">Approvals</Label>
                  <Select
                    id="offer-approval"
                    value={approval}
                    onValueChange={(v) => {
                      setDirty(true);
                      setApproval(v);
                    }}
                    options={[
                      { value: 'inherit', label: 'Use workspace and publisher settings' },
                      { value: 'manual', label: 'Manual' },
                      { value: 'balanced', label: 'Balanced' },
                      { value: 'automatic', label: 'Automatic' },
                    ]}
                  />
                  {approval !== 'inherit' && (
                    <p className="text-xs text-muted-foreground">
                      This setting overrides publisher defaults for this offer.
                    </p>
                  )}
                </div>
                {!!old && (
                  <>
                    <div className="grid gap-2">
                      <Label htmlFor="offer-status">Status</Label>
                      <Select
                        id="offer-status"
                        value={status}
                        onValueChange={(v) => {
                          setDirty(true);
                          setStatus(v);
                        }}
                        options={statuses}
                      />
                    </div>
                    <div className="grid min-w-0 gap-2">
                      <Label>API offer ID</Label>
                      <code className="text-xs break-all select-all">{old.id}</code>
                      <Button
                        className="w-fit"
                        type="button"
                        variant="outline"
                        onClick={async () => {
                          try {
                            await navigator.clipboard.writeText(old.id);
                            setCopied(true);
                          } catch {
                            setError('Select the offer ID above to copy it.');
                          }
                        }}
                      >
                        <Copy />
                        {copied ? 'Copied' : 'Copy ID'}
                      </Button>
                      <p className="text-xs text-muted-foreground">
                        Use this ID in the API offer_name field to request this offer explicitly.
                      </p>
                    </div>
                  </>
                )}
              </>
            )}
            {!canEdit && original && (
              <Link to="/client/guidelines" className={buttonVariants({ variant: 'outline' })}>
                Open Guidelines page
              </Link>
            )}
          </fieldset>
          {(error || upload.error || save.error) && (
            <p role="alert" className="px-5 py-2 text-sm text-destructive">
              {error || upload.error?.message || save.error?.message}
            </p>
          )}
          <div className="flex flex-wrap justify-end gap-2 border-t p-4">
            <Button variant="outline" type="button" disabled={busy} onClick={dismiss}>
              {canEdit ? 'Cancel' : 'Close'}
            </Button>
            {!canEdit && !original && (
              <p className="basis-full text-xs leading-5 text-muted-foreground">
                This replaces the current guidelines for {old.name}, including shared rules, for future reviews.
                Other offers stay unchanged.
              </p>
            )}
            {(canEdit || (canAssign && !original)) && (
              <Button type="submit" disabled={busy || (!original && !!chosen && !policy.data)}>
                {busy ? 'Saving…' : !canEdit ? 'Assign guidelines' : old ? 'Save changes' : 'Create offer'}
              </Button>
            )}
          </div>
        </form>
      </SheetContent>
    </Sheet>
  );
}
