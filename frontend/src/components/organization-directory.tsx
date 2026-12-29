import { useState, type ReactNode } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowLeft, Building2, Check, ChevronRight, Info, Layers3, Plus, RefreshCw, Search, Users, Webhook } from 'lucide-react';
import type { Directory, Entry, Offer, Organization } from '../../../shared/directory';
import { VERTICAL_CATALOG } from '../../../convex/verticalCatalog';
import { requestJson } from '@/lib/api';
import { isDemo } from '@/lib/demo';
import { useAdminAccess } from './admin-access-gate';
import { Badge } from './ui/badge';
import { Button } from './ui/button';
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
  account: { title: 'Portal accounts', icon: Users },
  integration: { title: 'API integrations', icon: Webhook },
};
type Kind = Entry['kind'];
type Row = Directory['entries'][number];
const kinds = Object.keys(tabs) as Kind[];
const emptyOrg: Organization = {kind: 'organization', id: '', name: '', contact: ''};
const emptyOffer: Offer = {kind: 'offer', id: '', name: '', organizationId: '', vertical: '', website: '', publisherIds: [], confirmed: false};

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
        const roles = [ownedOffers.length && 'Advertiser', published.length && 'Publisher',
          integrations.some(i => i.organizationId === id) && 'API owner'].filter(Boolean);
        return {note: entry.contact, fields: {
          'Role': roles.join(' · ') || 'Unassigned',
          'Owns': names(ownedOffers.map(o => o.id)),
          'Publishers': names(publishers(id).map(org => org.id)),
          'Publishes for': names(published.map(o => o.id)),
        }};
      }
      case 'offer': {
        const source = live.get(id);
        return {note: source ? 'Live · ' + source.name + (source.enabled ? '' : ' (disabled)') : 'Directory only', fields: {
          'Owner': name(entry.organizationId), 'Vertical': entry.vertical, 'Publishers': names(entry.publisherIds),
          'Details': entry.confirmed ? 'Confirmed' : 'To verify',
        }};
      }
      case 'account': {
        const source = accounts.get(id);
        return {note: source?.access, fields: {
          'Organization': name(entry.organizationId), 'Portal role': source?.role, 'Live offer': source && liveName(source.offerId),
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
  return {data, byId, entries, name, liveName, live, accounts, partners, organizations, offers, owned, publishers, publishing, linked, connected, summary};
}
type DirectoryModel = ReturnType<typeof directoryModel>;

export function OrganizationDirectory() {
  const { canManageSettings } = useAdminAccess();
  if (!canManageSettings || isDemo()) return <p>Only the platform owner can open the directory.</p>;
  return <DirectoryPage />;
}

function DirectoryPage() {
  const [kind, setKind] = useState<Kind>('organization');
  const [search, setSearch] = useState('');
  const [stack, setStack] = useState<Row[]>([]);
  const [notice, setNotice] = useState('');
  const query = useQuery({ queryKey, queryFn: () => requestJson<Directory>(path), retry: false });
  const data = query.data;
  if (!data) return <div role="status" className="flex items-center gap-3 text-sm">
    {query.error ? <>{query.error.message}<Button variant="outline" onClick={() => void query.refetch()}>Retry</Button></> : 'Loading directory…'}
  </div>;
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
  const next = kind === 'organization' ? emptyOrg : kind === 'offer' ? emptyOffer : null;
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
      <Button variant="outline" size="icon" className="size-10" aria-label="Reload directory" disabled={query.isFetching}
        onClick={() => void query.refetch()}><RefreshCw className={query.isFetching ? 'animate-spin' : ''} /></Button>
      {next && <Button className="h-10 max-lg:size-10" onClick={() => open({entry: next, revision: 0})} aria-label={'New ' + kind}>
        <Plus /><span className="hidden lg:inline">New {kind}</span>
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
        <p>Owner only. Directory edits leave live names, access, guidelines and integrations unchanged.</p>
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
    {selected && <DirectoryEditor key={selected.entry.id || 'new'} model={model} row={selected}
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

function DirectoryEditor({model, row, onOpen, onClose, onBack, onSaved}: {
  model: DirectoryModel; row: Row; onOpen: (row: Row) => void; onClose: () => void;
  onBack?: () => void; onSaved: (label: string) => void;
}) {
  const [entry, set] = useState(row.entry);
  const cache = useQueryClient();
  const save = useMutation({
    mutationFn: () => requestJson<Row>(path, {method: 'PUT', headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({entry, revision: row.revision})}),
    onSuccess: async saved => {
      await cache.cancelQueries({queryKey});
      cache.setQueryData<Directory>(queryKey, current => current && ({
        ...current, entries: [...current.entries.filter(item => item.entry.id !== saved.entry.id), saved],
      }));
      onSaved('name' in saved.entry ? saved.entry.name : model.name(saved.entry.id));
      void cache.invalidateQueries({queryKey});
    },
  });
  const { id } = entry;
  const dirty = JSON.stringify(entry) !== JSON.stringify(row.entry);
  const live = model.live.get(id);
  const account = model.accounts.get(id);
  const partner = model.partners.get(id);
  const liveMembers = model.data.accounts.filter(a => a.offerId === id && a.role === 'Publisher');
  const linkedAccounts = model.linked(id);
  const canLeave = () => !save.isPending && (!dirty || window.confirm('Discard unsaved directory changes?'));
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
  const title = entry.kind === 'organization' ? 'organization' : entry.kind === 'offer' ? 'offer'
    : entry.kind === 'integration' ? 'API integration' : 'portal account';
  return <Sheet open onOpenChange={open => { if (!open && canLeave()) onClose(); }}>
    <SheetContent className="gap-0 data-[side=right]:w-full data-[side=right]:sm:max-w-lg">
      <SheetHeader className="gap-1 border-b p-5 pr-12">
        {onBack && <button className="mb-2 flex w-fit items-center gap-1 text-xs text-muted-foreground" type="button"
          onClick={() => { if (canLeave()) onBack(); }}><ArrowLeft className="size-3.5" />Back</button>}
        <SheetTitle className="text-xl wrap-anywhere">{id ? model.name(id) : 'New ' + title}</SheetTitle>
        <SheetDescription>{id ? 'Edit ' + title : 'Add to directory'} · Live access stays unchanged.</SheetDescription>
      </SheetHeader>
      <form className="flex min-h-0 flex-1 flex-col" onSubmit={e => { e.preventDefault(); if (!save.isPending && dirty) save.mutate(); }}>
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
              {id && <>
                {links('Owned offers', model.owned(id))}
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
                options={[{value: '', label: 'Unassigned'}, ...model.organizations.map(org => ({value: org.id, label: org.name}))]}
                onValueChange={organizationId => set({...entry, organizationId})} />
            </Field>}
            {entry.kind === 'offer' && <>
              <Field label="Vertical"><Input id="directory-Vertical" className="h-10" list="directory-verticals" maxLength={100}
                placeholder="Choose or enter a category" value={entry.vertical} onChange={e => set({...entry, vertical: e.target.value})} />
                <datalist id="directory-verticals">{VERTICAL_CATALOG.map(([code,name]) => <option value={name} key={code} />)}</datalist>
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
            <Button type="submit" className="h-10" disabled={!dirty || save.isPending}>{save.isPending ? 'Saving…' : 'Save to directory'}</Button>
          </div>
        </div>
      </form>
    </SheetContent>
  </Sheet>;
}
