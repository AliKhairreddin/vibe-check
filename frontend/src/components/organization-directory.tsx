import { DirectoryMigration } from './directory-migration';
import { GitCompareArrows } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowLeft, BookOpen, Building2, Check, ChevronRight, Copy, Eye, Info, Layers3, Plus, RefreshCw, Search, Users, Webhook } from 'lucide-react';
import { useRouterState } from '@tanstack/react-router';
import { PortalPreview } from './portal-preview';
import { HCP_SET, HOME_NOTE } from './portal-preview-model';
import type { Directory, DirectoryPolicy, Entry, Guideline, Offer, Organization } from '../../../shared/directory';
import { DirectoryRules, GuidelineHistory, useGuidelineVersion } from './directory-rules';
import { SubmissionSettings } from './directory-submissions';
import { VERTICAL_CATALOG } from '../../../convex/verticalCatalog';
import { requestJson } from '@/lib/api';
import { isDemo } from '@/lib/demo';
import { useAdminAccess } from './admin-access-gate';
import { Badge } from './ui/badge';
import { Button, buttonVariants } from './ui/button';
import { Checkbox } from './ui/checkbox';
import { Input } from './ui/input';
import { Label } from './ui/label';
import { Select } from './ui/select';
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from './ui/sheet';

const path = '/api/admin/directory';
const queryKey = ['admin', 'directory'];
const tabs = {
  organization: { title: 'Organizations', icon: Building2 },
  offer: { title: 'Offers', icon: Layers3 },
  guideline: { title: 'Guidelines', icon: BookOpen },
  account: { title: 'Portal accounts', icon: Users },
  integration: { title: 'API integrations', icon: Webhook },
};
type Kind = Entry['kind'];
type Row = Directory['entries'][number] & {copy?: DirectoryPolicy; assignTo?: string};
const kinds = Object.keys(tabs) as Kind[];
const emptyOrg: Organization = {kind: 'organization', id: '', name: '', contact: ''};
const emptyOffer: Offer = {kind: 'offer', id: '', name: '', organizationId: '', vertical: '', website: '', publisherIds: [], confirmed: false};
const emptyGuideline: Guideline = {kind: 'guideline', id: '', name: '', organizationId: ''};
const blankPolicy: DirectoryPolicy = {officialGuidelines: '', internalOverrides: []};

function directoryModel(data: Directory) {
  const byId = new Map(data.entries.map(row => [row.entry.id, row]));
  const live = new Map(data.liveOffers.map(offer => [offer.id, offer]));
  const accounts = new Map(data.accounts.map(account => [account.id, account]));
  const partners = new Map(data.integrations.map(partner => [partner.id, partner]));
  function name(id: string) {
    const item = byId.get(id)?.entry;
    if (!id) return 'Unassigned';
    if (item && 'name' in item) return item.name;
    return accounts.get(id)?.name ?? partners.get(id)?.name ?? id;
  }
  const entries = data.entries.map(row => row.entry).sort((a,b) => name(a.id).localeCompare(name(b.id)));
  const organizations = entries.filter((e): e is Organization => e.kind === 'organization');
  const offers = entries.filter((e): e is Offer => e.kind === 'offer');
  const guidelines = entries.filter((e): e is Guideline => e.kind === 'guideline');
  const library = (id: string) => guidelines.filter(g => g.organizationId === id);
  const usage = (id: string) => organizations.flatMap(o => [
    ...(o.generalGuidelineId === id && id ? [o.agency ? 'Agency review' : 'Company review'] : []),
    ...(o.categoryRules ?? []).filter(r => r.guidelineId === id).map(r => r.vertical + ' supplement'),
  ]);
  const assigned = (id: string) => offers.filter(o => o.guidelineId === id && id);
  const agencies = (id: string) => organizations.filter(o => o.agencyPublisherIds?.includes(id));
  const integrations = entries.filter(e => e.kind === 'integration');
  const owned = (id: string) => offers.filter(o => o.organizationId === id);
  const publishers = (id: string) => {
    const ids = new Set(owned(id).flatMap(offer => offer.publisherIds));
    return organizations.filter(org => ids.has(org.id));
  };
  const publishing = (id: string) => offers.filter(o => o.publisherIds.includes(id));
  const connected = (id: string) => integrations.filter(i => i.offerIds.includes(id));
  const linked = (id: string) => entries.filter(e => (e.kind === 'integration' || e.kind === 'account') && e.organizationId === id);
  const liveName = (id: string) => live.get(id)?.name ?? id.replace(/^offer:/, '');
  const names = (ids: string[]) => ids.map(id => {
    const record = byId.get(id)?.entry;
    return name(id) + (record?.kind === 'offer' && !record.confirmed ? ' (to verify)' : '');
  }).join(', ');
  function summary(entry: Entry) {
    const {id} = entry;
    switch (entry.kind) {
      case 'organization': {
        const ownedOffers = owned(id);
        const published = publishing(id);
        const roles = [entry.agency && 'Agency', (ownedOffers.length || (entry.generalGuidelineId && !entry.agency)) && 'Advertiser', published.length && 'Publisher',
          integrations.some(i => i.organizationId === id) && 'API owner'].filter(Boolean);
        return {note: entry.contact, fields: {
          'Role': roles.join(' · ') || 'Unassigned',
          'Owns': names(ownedOffers.map(o => o.id)),
          'Publishers': names([...new Set([...publishers(id).map(org => org.id), ...(entry.agencyPublisherIds ?? [])])]),
          'Publishes for': names(published.map(o => o.id)),
        }};
      }
      case 'offer': {
        const source = live.get(id);
        return {note: data.published?.some(r => r.id === id) ? 'Live offer' : source ? 'Live · ' + source.name + (source.enabled ? '' : ' (disabled)') : id === 'directory:hcp' ? 'HCP · Directory only' : 'Directory only', fields: {
          'Owner': name(entry.organizationId), 'Vertical': entry.vertical, 'Publishers': names(entry.publisherIds),
          'Guidelines': name(entry.guidelineId ?? ''),
          'Details': entry.confirmed ? 'Confirmed' : 'To verify',
        }};
      }
      case 'guideline': {
        const linked = assigned(id);
        return {note: 'Version ' + byId.get(id)?.revision, fields: {
          'Organization': name(entry.organizationId),
          'Used by': [names(linked.map(o => o.id)), ...usage(id)].filter(Boolean).join(', ') || 'Unassigned',
          'Origin': entry.source ? liveName('offer:' + entry.source.offerId) + ' · ' + entry.source.vertical : 'Created here',
        }};
      }
      case 'account': {
        const source = accounts.get(id);
        return {note: source?.access, fields: {
          'Organization': name(entry.organizationId), 'Live portal role': source?.role, 'Live offer': source && liveName(source.offerId),
          'Status': source?.status ?? 'Unavailable',
        }};
      }
      case 'integration': {
        const source = partners.get(id);
        return {note: source?.testing ? 'Testing' : 'API partner', fields: {
          'Organization': name(entry.organizationId), 'Linked offers': names(entry.offerIds),
          'Active keys': String(source?.activeKeys ?? '—'), 'Status': source?.status ?? 'Unavailable',
        }};
      }
    }
  }
  return {data, byId, entries, name, liveName, live, accounts, partners, organizations, offers, owned, publishers, publishing, linked, connected, summary, library, assigned, agencies, usage};
}
type DirectoryModel = ReturnType<typeof directoryModel>;

export function OrganizationDirectory() {
  const { canManageSettings } = useAdminAccess();
  if (!canManageSettings || isDemo()) return <p>Only the platform owner can open the directory.</p>;
  return <DirectoryPage />;
}

function DirectoryPage() {
  const preview = useRouterState({select: state => String(state.location.search.preview ?? '')});
  const [kind, setKind] = useState<Kind>('organization');
  const [search, setSearch] = useState('');
  const [stack, setStack] = useState<Row[]>([]);
  const [notice, setNotice] = useState('');
  const query = useQuery({ queryKey, queryFn: () => requestJson<Directory>(path), retry: false });
  const data = query.data;
  if (!data) return <div role="status" className="flex items-center gap-3 text-sm">
    {query.error ? <>{query.error.message}<Button variant="outline" onClick={() => void query.refetch()}>Retry</Button></> : 'Loading directory…'}
  </div>;
  if (preview === 'migration') return <DirectoryMigration data={data} />;
  if (preview === 'portals') return <PortalPreview data={data} stale={!!query.error} />;
  const model = directoryModel(data);
  const options = kinds.map(value => ({value, label: tabs[value].title + ' (' + model.entries.filter(e => e.kind === value).length + ')'}));
  const rows = model.entries.filter(e => e.kind === kind).map(entry => ({entry, ...model.summary(entry)}))
    .filter(({entry, note, fields}) => [model.name(entry.id), note, ...Object.values(fields), model.live.get(entry.id)?.code]
      .join(' ').toLowerCase().includes(search.trim().toLowerCase()));
  const selected = stack[stack.length - 1];
  function open(row: Row) {
    setStack(prev => {
      const index = prev.findIndex(item => item.entry.id === row.entry.id);
      return index < 0 ? [...prev, row] : [...prev.slice(0, index), row];
    });
    setNotice('');
  }
  function changeTab(next: Kind) {
    setKind(next);
    setSearch('');
    setNotice('');
  }
  const next = kind === 'organization' ? emptyOrg : kind === 'offer' ? emptyOffer : kind === 'guideline' ? emptyGuideline : null;
  const newLabel = kind === 'guideline' ? 'New guideline set' : 'New ' + kind;
  return <div className="grid min-w-0 gap-5">
    <header className="flex flex-wrap items-center gap-2">
      <h1 className="mr-auto text-2xl font-semibold tracking-tight max-sm:sr-only lg:text-3xl">Directory</h1>
      <Select className="h-10 flex-1 sm:max-w-48 lg:hidden" aria-label="Directory section" value={kind} options={options}
        onValueChange={next => changeTab(next as Kind)} />
      <div className="relative order-last w-full sm:order-none sm:w-auto sm:max-w-xs sm:flex-1">
        <Search className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground" />
        <Input type="search" className="h-10 pl-9" placeholder={'Search ' + tabs[kind].title.toLowerCase()} aria-label="Search directory"
          value={search} onChange={e => setSearch(e.target.value)} />
      </div>
      <a href="/organizations?preview=migration" className={buttonVariants({variant:'outline',className:'h-10 max-xl:size-10'})}
        aria-label="Review policies" title="Review policies"><GitCompareArrows /><span className="hidden xl:inline">Review policies</span></a>
      <a href="/organizations?preview=portals"  className={buttonVariants({variant:'outline', className:'h-10 max-lg:size-10'})}
        aria-label="Preview portals" title="Preview portals"><Eye /><span className="hidden lg:inline">Preview portals</span></a>
      <Button variant="outline" size="icon" className="size-10" aria-label="Reload directory" disabled={query.isFetching}
        onClick={() => void query.refetch()}><RefreshCw className={query.isFetching ? 'animate-spin' : ''} /></Button>
      {next && <Button className="h-10 max-lg:size-10" onClick={() => open({entry: next, revision: 0})} aria-label={newLabel}>
        <Plus /><span className="hidden lg:inline">{newLabel}</span>
      </Button>}
    </header>
    <div className="min-w-0">
      <div className="mb-3 hidden flex-wrap gap-1 lg:flex" role="group" aria-label="Directory sections">
        {options.map(item => {
          const Icon = tabs[item.value].icon;
          return <Button key={item.value} variant={kind === item.value ? 'secondary' : 'ghost'}
            aria-pressed={kind === item.value} onClick={() => changeTab(item.value)}><Icon />{item.label}</Button>;
        })}
      </div>
      <div className="mb-4 flex items-start gap-2 text-sm text-muted-foreground">
        <Info className="mt-0.5 size-4 shrink-0" />
        <p>{kind === 'guideline' ? 'Save a draft here. Compare and publish each offer’s guidelines in Review policies.' :
          'Renaming a live offer updates its label in the portals. Directory changes leave account access and API permissions unchanged.'}</p>
      </div>
      {query.error && <p role="alert" className="mb-3 text-sm text-destructive">Showing the last loaded directory. {query.error.message}</p>}
      {notice && <p role="status" className="mb-3 flex items-center gap-2 text-sm"><Check className="size-4" />{notice}</p>}
      <div className="overflow-hidden rounded-xl border bg-card text-sm">
        {rows.length ? <table className="block w-full table-fixed text-left lg:table">
          <thead className="hidden bg-muted/40 text-xs text-muted-foreground lg:table-header-group">
            <tr><th className="w-[26%] px-4 py-3 font-medium">{kind === 'account' ? 'Portal' : 'Name'}</th>
              {Object.keys(rows[0].fields).map(label => <th key={label} className="px-3 py-3 font-medium">{label}</th>)}
              <th className="w-10"><span className="sr-only">Details</span></th></tr>
          </thead>
          <tbody className="block divide-y lg:table-row-group">
            {rows.map(({entry, note, fields}) => <tr key={entry.id}
              className="relative grid gap-2 p-4 hover:bg-muted/40 focus-within:bg-muted/40 lg:table-row lg:p-0">
              <td className="min-w-0 pr-7 lg:px-4 lg:py-4">
                <button className="cursor-pointer text-left font-medium wrap-anywhere outline-none after:absolute after:inset-0 focus-visible:after:ring-2 focus-visible:after:ring-ring focus-visible:after:ring-inset"
                  onClick={() => open(model.byId.get(entry.id)!)}>{model.name(entry.id)}</button>
                {note && <p className="mt-0.5 text-xs wrap-anywhere text-muted-foreground">{note}</p>}
              </td>
              {Object.entries(fields).map(([label, value]) => <td key={label} className="flex min-w-0 items-baseline gap-2 wrap-anywhere lg:table-cell lg:px-3 lg:py-4">
                <span className="w-24 shrink-0 text-xs text-muted-foreground lg:hidden">{label}</span>
                {label === 'Details' || label === 'Status'
                  ? <Badge className="h-auto min-h-5 whitespace-normal capitalize" variant={value === 'To verify' || value === 'invited' ? 'secondary' : 'outline'}>{value}</Badge>
                  : value || <span className="text-muted-foreground">—</span>}
              </td>)}
              <td className="pointer-events-none absolute top-5 right-4 text-muted-foreground lg:static lg:px-2"><ChevronRight className="size-4" /></td>
            </tr>)}
          </tbody>
        </table> : <p className="p-10 text-center text-muted-foreground">{search ? 'No matches. Try another search.' : 'No records yet.'}</p>}
      </div>
    </div>
    {selected && <DirectoryEditor key={selected.entry.kind + ':' + selected.entry.id} model={model} row={selected}
      onOpen={open} onBack={stack.length > 1 ? () => setStack(stack.slice(0,-1)) : undefined}
      onClose={() => setStack([])} onSaved={label => {
        setStack([]);
        setSearch('');
        setNotice(label + ' saved to the directory.');
      }} />}
  </div>;
}

function Field({label, children}: {label: string; children: ReactNode}) {
  return <div className="grid min-w-0 gap-2"><Label htmlFor={'directory-' + label.split(' ')[0]}>{label}</Label>{children}</div>;
}

function Choices({title, options, value, onChange}: {
  title: string; options: {id: string; label: string; hint?: string}[]; value: string[]; onChange: (ids: string[]) => void;
}) {
  return <fieldset className="min-w-0">
    <legend className="mb-2 font-medium">{title} ({value.length})</legend>
    <div className="divide-y rounded-lg border">
      {options.map(o => <label key={o.id} className="flex min-h-11 cursor-pointer items-center gap-3 px-3 py-2 hover:bg-muted/40">
        <Checkbox checked={value.includes(o.id)} onChange={event => onChange(event.target.checked
          ? [...value, o.id] : value.filter(id => id !== o.id))} />
        <span className="min-w-0 wrap-anywhere">{o.label}{o.hint && <span className="block text-xs text-muted-foreground">{o.hint}</span>}</span>
      </label>)}
      {!options.length && <p className="p-3 text-muted-foreground">No records available.</p>}
    </div>
  </fieldset>;
}

function DirectoryEditor({model: latest, row, onOpen, onClose, onBack, onSaved}: {
  model: DirectoryModel; row: Row; onOpen: (row: Row) => void; onClose: () => void;
  onBack?: () => void; onSaved: (label: string) => void;
}) {
  const [entry, set] = useState(row.entry);
  // Keep the offers and their revisions together until this edit succeeds or is discarded.
  const [model] = useState(latest);
  const {id} = entry;
  const version = useGuidelineVersion(entry.kind === 'guideline' ? id : '', row.revision);
  const [editedPolicy, setPolicy] = useState<DirectoryPolicy>();
  const initialPolicy = id ? version.data?.policy : row.copy ?? blankPolicy;
  const policy = editedPolicy ?? initialPolicy;
  const attached = model.assigned(id).map(o => o.id);
  const [assigned, setAssigned] = useState(row.assignTo ? [row.assignTo] : attached);
  const changes = model.offers.filter(o => assigned.includes(o.id) !== attached.includes(o.id))
    .map(o => ({id: o.id, assign: assigned.includes(o.id), revision: model.byId.get(o.id)!.revision}));
  const replacing = model.offers.filter(o => o.guidelineId && o.guidelineId !== id && assigned.includes(o.id));
  const cache = useQueryClient();
  const save = useMutation({
    mutationFn: () => requestJson<Row>(path, {method: 'PUT', headers: {'Content-Type': 'application/json'},
      body: JSON.stringify(entry.kind === 'guideline' ? {
        entry: {...entry, source: undefined}, revision: row.revision, policy,
        expectedOfferIds: attached, assignmentChanges: changes,
      } : {entry, revision: row.revision})}),
    onSuccess: async saved => {
      await cache.cancelQueries({queryKey});
      cache.setQueryData<Directory>(queryKey, current => current && ({
        ...current, entries: [...current.entries.filter(item => item.entry.id !== saved.entry.id), saved],
      }));
      await cache.invalidateQueries({queryKey});
      void cache.invalidateQueries({queryKey:['review-destinations']});
      onSaved('name' in saved.entry ? saved.entry.name : model.name(saved.entry.id));
    },
  });
  const dirty = JSON.stringify(entry) !== JSON.stringify(row.entry) || !!editedPolicy || changes.length > 0 || !!row.copy;
  const ready = dirty && (entry.kind !== 'organization' || (entry.categoryRules ?? []).every(r =>
    r.guidelineId && r.guidelineId !== entry.generalGuidelineId && r.vertical.trim())) && (entry.kind !== 'guideline' || Boolean(entry.organizationId && policy?.officialGuidelines.trim()));
  const source = entry.kind === 'guideline' ? entry.source : undefined;
  const selectedSet = entry.kind === 'offer' && entry.guidelineId ? model.byId.get(entry.guidelineId)?.entry : undefined;
  const live = model.live.get(id);
  const connected = model.data.published?.find(o => o.id === id);
  const account = model.accounts.get(id);
  const partner = model.partners.get(id);
  const liveMembers = model.data.accounts.filter(a => a.offerId === id && a.role === 'Publisher');
  const linkedAccounts = model.linked(id);
  const canLeave = () => !save.isPending && (!dirty || window.confirm('Discard unsaved directory changes?'));
  function submit() {
    if (save.isPending || !ready) return;
    if (entry.kind === 'guideline' && (replacing.length || assigned.length > 1 || model.usage(id).length)) {
      const message = ['Save this set for ' + [...assigned.map(model.name), ...model.usage(id)].join(', ') + '?'];
      if (replacing.length) message.push('This replaces the directory assignment for ' + replacing.map(o => o.name).join(', ') + '.');
      if (!window.confirm(message.join('\n'))) return;
    }
    save.mutate();
  }
  function newSet(organizationId: string, assignTo?: string) {
    if (canLeave()) onOpen({entry: {...emptyGuideline, organizationId}, revision: 0, assignTo});
  }
  function links(title: string, links: Entry[]) {
    if (!links.length) return null;
    return <section className="grid min-w-0 gap-2">
      <h3 className="font-medium">{title}</h3>
      <div className="divide-y rounded-lg border">
        {links.map(link => {
          const portal = model.accounts.get(link.id);
          return <button type="button" className="flex min-h-11 w-full items-center justify-between gap-2 px-3 py-2 text-left hover:bg-muted/40"
            key={link.id} onClick={() => { if (canLeave()) onOpen(model.byId.get(link.id)!); }}>
            <span className="min-w-0 wrap-anywhere">{model.name(link.id)}
              {portal && <span className="block text-xs text-muted-foreground">{portal.role} · {model.liveName(portal.offerId)} · {portal.status}</span>}
              {link.kind === 'offer' && <span className="block text-xs text-muted-foreground">{model.name(link.organizationId)} · {link.vertical || 'Vertical unknown'}{!link.confirmed && ' · To verify'}</span>}
            </span>
            <ChevronRight className="size-4 shrink-0 text-muted-foreground" />
          </button>;
        })}
      </div>
    </section>;
  }
  const title = entry.kind === 'organization' ? 'organization' : entry.kind === 'offer' ? 'offer' : entry.kind === 'guideline' ? 'guideline set'
    : entry.kind === 'integration' ? 'API integration' : 'portal account';
  return <Sheet open onOpenChange={open => { if (!open && canLeave()) onClose(); }}>
    <SheetContent className={entry.kind === 'guideline' ? 'gap-0 data-[side=right]:w-full data-[side=right]:sm:max-w-2xl' : 'gap-0 data-[side=right]:w-full data-[side=right]:sm:max-w-lg'}>
      <SheetHeader className="gap-1 border-b p-5 pr-12">
        {onBack && <button className="mb-2 flex w-fit items-center gap-1 text-xs text-muted-foreground" type="button"
          onClick={() => { if (canLeave()) onBack(); }}><ArrowLeft className="size-3.5" />Back</button>}
        <SheetTitle className="text-xl wrap-anywhere">{id ? model.name(id) : 'New ' + title}</SheetTitle>
        <SheetDescription>{id ? 'Edit ' + title : 'Add to directory'} · Live access stays unchanged.</SheetDescription>
      </SheetHeader>
      <form className="flex min-h-0 flex-1 flex-col" onSubmit={e => { e.preventDefault(); submit(); }}>
        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
          <fieldset disabled={save.isPending} className="grid min-w-0 gap-5 p-5">
            {(live || account || partner) && <div className="grid min-w-0 gap-1 rounded-lg bg-muted/50 p-3 text-sm wrap-anywhere">
              <h3 className="mb-1 font-medium">Live configuration · Read only</h3>
              {live && <>
                <p>{live.name} · <code>{live.code}</code> · {live.enabled ? 'Enabled' : 'Disabled'}</p>
                <p>Advertiser · {model.data.accounts.find(a => a.offerId === id && a.role === 'Advertiser')?.name ?? 'No portal'}</p>
                <p>Publisher memberships · {liveMembers.map(m => m.name + ' (' + m.status + ')').join(', ') || 'None'}</p>
              </>}
              {account && <>
                <p>{account.role} · {account.access} · {account.status}</p>
                <p>Offer · {model.liveName(account.offerId)}</p>
              </>}
              {partner && <>
                <p>{partner.testing ? 'Testing' : 'Production'} · {partner.status} · {partner.activeKeys} active {partner.activeKeys === 1 ? 'key' : 'keys'}</p>
                <p>Offer access · {partner.allowed.join(', ') || 'All eligible offers'}</p>
                <p>Shared history · {partner.shared.join(', ') || 'None'}</p>
                <p className="mt-1 text-xs text-muted-foreground">Scopes on active keys</p>
                <p className="font-mono text-xs">{partner.scopes.join(' · ') || 'None'}</p>
              </>}
            </div>}
            {'name' in entry && <Field label="Name"><Input id="directory-Name" value={entry.name} className="h-10"
              required maxLength={160} onChange={e => set({...entry, name: e.target.value})} /></Field>}
            {entry.kind === 'organization' ? <>
              <Field label="Contact name"><Input id="directory-Contact" className="h-10" value={entry.contact} maxLength={160}
                placeholder="Optional" onChange={e => set({...entry, contact: e.target.value})} /></Field>
              <label className="flex items-start gap-3 text-sm">
                <Checkbox className="mt-0.5" checked={!!entry.agency} onChange={e => {
                  if (!e.target.checked && entry.agencyPublisherIds?.length && !window.confirm('Remove this agency’s publisher links?')) return;
                  set({...entry, agency: e.target.checked, agencyPublisherIds: []});
                }} />
                <span><strong className="font-medium">Agency</strong><span className="block text-muted-foreground">Provides ad accounts or compliance oversight. No owned offer required.</span></span>
              </label>
              {id && <>
                <SubmissionSettings org={entry} onChange={set} library={model.library(id)} offers={model.offers} organizations={model.organizations}
                  onCreate={() => newSet(id)} />
                {entry.agency && <Choices title="Publishers supported by this agency" options={model.organizations
                  .filter(o => o.id !== id).map(o => ({id: o.id, label: o.name}))}
                  value={entry.agencyPublisherIds ?? []} onChange={agencyPublisherIds => set({...entry, agencyPublisherIds})} />}
                {links('Agencies', model.agencies(id))}
                {links('Owned offers', model.owned(id))}
                {links('Guideline library', model.library(id))}
                {links('Publishers on owned offers', model.publishers(id).filter(org => org.id !== id))}
                {links('Publishes for', model.publishing(id))}
                {links('Portal accounts', linkedAccounts.filter(link => link.kind === 'account'))}
                {links('API integrations', linkedAccounts.filter(link => link.kind === 'integration'))}
                <Button variant="outline" type="button" className="h-10" onClick={() => {
                  if (canLeave()) onOpen({entry: {...emptyOffer, organizationId: id}, revision: 0});
                }}><Plus />New offer for this organization</Button>
                <p className="text-xs text-muted-foreground">Open an offer to change its owner or publishers. Assign portal accounts and integrations from their directory tabs.</p>
              </>}
            </> : <Field label="Organization">
              <Select id="directory-Organization" aria-label="Organization" className="h-10 w-full" value={entry.organizationId}
                disabled={!!connected || entry.kind === 'guideline' && Boolean(id || row.copy)}
                options={[{value: '', label: 'Unassigned'}, ...model.organizations.map(org => ({value: org.id, label: org.name}))]}
                onValueChange={organizationId => {
                  if (organizationId === entry.organizationId) return;
                  if (entry.kind === 'guideline') setAssigned([]);
                  set(entry.kind === 'offer' ? {...entry, organizationId, guidelineId: ''} : {...entry, organizationId});
                }} />
            </Field>}
            {entry.kind === 'guideline' && <>
              {id && <div className="grid min-w-0 gap-2 rounded-lg bg-muted/50 p-3 text-sm wrap-anywhere">
                <p className="font-medium">Directory version {row.revision}</p>
                {id === HCP_SET && <p>{HOME_NOTE}</p>}
                {source && id !== HCP_SET && <p>Copied from {model.liveName('offer:' + source.offerId)} · {source.vertical}
                  {source.baseVersion ? ' · Default v' + source.baseVersion : ''}
                  {source.verticalVersion ? ' · Category v' + source.verticalVersion : ''}. Changes here stay separate from the original.</p>}
                {!!model.usage(id).length && <p>Also used for {model.usage(id).join(', ')}</p>}
                <Button type="button" variant="outline" className="w-fit" disabled={!policy} onClick={() => {
                  if (policy && canLeave()) onOpen({entry: {...emptyGuideline, name: model.name(id).slice(0,155) + ' copy',
                    organizationId: entry.organizationId}, copy: initialPolicy, revision: 0});
                }}><Copy />Duplicate saved set</Button>
              </div>}
              {!entry.organizationId ? <p className="text-sm text-muted-foreground">Select the organization that owns these guidelines.</p>
                : <Choices title="Assign to offers" value={assigned} onChange={setAssigned} options={model.owned(entry.organizationId).map(o => ({
                  id: o.id, label: o.name, hint: [o.vertical, o.guidelineId && o.guidelineId !== id ? 'Current set · ' + model.name(o.guidelineId) : ''].filter(Boolean).join(' · '),
                }))} />}
              {assigned.length > 1 && <p className="text-sm text-muted-foreground">These offers share one draft. Publish each offer separately in Review policies.</p>}
              {version.error ? <p role="alert" className="text-sm text-destructive">{version.error.message}</p>
                : !policy ? <p role="status">Loading guidelines…</p> : <DirectoryRules policy={policy} onChange={setPolicy} />}
              <GuidelineHistory id={id} revision={row.revision} />
            </>}
            {entry.kind === 'offer' && <>
              {connected && <p className="rounded-lg bg-muted/50 p-3 text-sm">Saving a new name updates portal labels. Existing reports and API identifiers stay the same. Publish guideline changes in Review policies.</p>}
              {id === 'directory:hcp' && <p className="rounded-lg bg-muted/50 p-3 text-sm">HCP is a separate Home offer. Earlier Home reviews remain under ACP. {entry.guidelineId === HCP_SET && HOME_NOTE}</p>}
              <Field label="Vertical"><Input id="directory-Vertical" disabled={!!connected} className="h-10" list="directory-verticals" maxLength={100}
                placeholder="Choose or enter a category" value={entry.vertical} onChange={e => set({...entry, vertical: e.target.value})} />
                <datalist id="directory-verticals">{VERTICAL_CATALOG.map(([code,name]) => <option value={name} key={code} />)}</datalist>
              </Field>
              <Field label="Guideline set">
                <Select id="directory-Guideline" aria-label="Guideline set" className="h-10 w-full" value={entry.guidelineId ?? ''}
                  disabled={!entry.organizationId} onValueChange={guidelineId => set({...entry, guidelineId})}
                  options={[{value: '', label: 'Unassigned'}, ...model.library(entry.organizationId).map(g => ({value: g.id, label: g.name}))]} />
                {!entry.organizationId && <p className="text-xs text-muted-foreground">Choose an organization to see its library.</p>}
                {selectedSet?.kind === 'guideline' && selectedSet.source && selectedSet.source.vertical !== entry.vertical &&
                  <p role="alert" className="text-sm">Check this selection. The original set was for {selectedSet.source.vertical}.</p>}
                {id && entry.organizationId && !dirty && <Button type="button" variant="outline" className="w-fit"
                  onClick={() => newSet(entry.organizationId, id)}><Plus />New guideline set for this offer</Button>}
              </Field>
              <Field label="Website"><Input type="url" id="directory-Website" className="h-10" maxLength={2048} placeholder="https://"
                value={entry.website} onChange={e => set({...entry, website: e.target.value})} /></Field>
              <label className="flex min-h-10 items-center gap-3"><Checkbox checked={entry.confirmed}
                onChange={e => set({...entry, confirmed: e.target.checked})} />Offer details confirmed</label>
              <Choices title="Publishers" options={model.organizations.map(o => ({id: o.id, label: o.name, hint: o.id === entry.organizationId ? 'Internal publisher' : undefined}))}
                value={entry.publisherIds} onChange={publisherIds => set({...entry, publisherIds})} />
              {links('Linked API integrations', model.connected(id))}
            </>}
            {entry.kind === 'integration' && <Choices title="Linked offers" value={entry.offerIds}
              options={model.offers.map(o => ({id: o.id, label: o.name, hint: model.name(o.organizationId)}))}
              onChange={offerIds => set({...entry, offerIds})} />}
            {entry.kind === 'account' && <p className="text-sm text-muted-foreground">This links the portal account to a company in the directory. Edit the offer separately to record its publishers.</p>}
          </fieldset>
        </div>
        <div className="space-y-2 border-t p-4">
          {save.error && <p role="alert" className="text-sm text-destructive">{save.error.message}</p>}
          <div className="flex justify-end gap-2">
            <Button type="button" variant="outline" className="h-10" disabled={save.isPending} onClick={onClose}>Cancel</Button>
            <Button type="submit" className="h-10" disabled={!ready || save.isPending}>{save.isPending ? 'Saving…' : 'Save to directory'}</Button>
          </div>
        </div>
      </form>
    </SheetContent>
  </Sheet>;
}
