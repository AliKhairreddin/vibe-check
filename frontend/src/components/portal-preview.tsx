import { useState, type ComponentProps } from 'react';
import { ArrowLeft, ArrowRight, BookOpen, Building2, CarFront, Check, ChevronRight, Copy, Eye, House, Layers3, Plus, RotateCcw, ShieldCheck, Users } from 'lucide-react';
import type { Directory, Organization } from '../../../shared/directory';
import { SubmissionSettings } from './directory-submissions';
import { PreviewEditor, PublisherChoices } from './preview-editors';
import { HCP_SET, HOME_NOTE, forRole, startPreview, type Role, type Sandbox, type Update } from './portal-preview-model';
import { PreviewPublisher, PreviewReviews } from './preview-reviews';
import { Button, buttonVariants } from './ui/button';
import { Badge } from './ui/badge';
import { Select } from './ui/select';

const roles = {Advertiser: Building2, Publisher: Users, Agency: ShieldCheck};
const roleNames = Object.keys(roles) as Role[];
type View = {role: Role; id: string; reviews?: boolean};
export type PreviewProps = {data: Sandbox; org: Organization; update: Update; view: (next: View) => void};

export function PortalPreview({data: directory, stale}: {data: Directory; stale: boolean}) {
  const [data, setData] = useState(() => startPreview(directory));
  const [current, setCurrent] = useState<View>({role:'Advertiser', id:'company:digital-nudge'});
  const [last, setLast] = useState<Partial<Record<Role,string>>>({});
  const [epoch, reset] = useState(0);
  const options = forRole(data, current.role);
  const org = options.find(o => o.id === current.id) ?? options[0];
  function view(next: View) {
    if (org) setLast(previous => ({...previous, [current.role]:org.id}));
    setCurrent(next);
    window.scrollTo(0, 0);
  }
  const update: Update = patch => setData(previous => ({...previous,...patch}));
  return <div className="grid min-w-0 gap-5">
    <header className="flex flex-wrap items-center gap-2">
      <h1 className="mr-auto text-xl font-semibold tracking-tight sm:text-2xl">Portal preview</h1>
      <Button variant="outline" aria-label="Reset preview" title="Reset preview" className="h-10 max-sm:size-10"
        onClick={() => {setData(startPreview(directory)); reset(epoch+1); setLast({}); setCurrent({role:current.role,id:current.id});}}>
        <RotateCcw /><span className="max-sm:hidden">Reset</span>
      </Button>
      <a href="/organizations" aria-label="Exit preview" className={buttonVariants({variant:'outline',className:'h-10'})}>
        <ArrowLeft />Exit<span className="hidden sm:inline">preview</span>
      </a>
    </header>
    <section className="grid min-w-0 gap-3 rounded-xl border bg-card p-3 sm:p-4">
      <div className="flex flex-wrap items-center gap-3">
        <div role="group" aria-label="Preview role" className="grid w-full grid-cols-3 gap-1 rounded-lg bg-muted p-1 sm:w-auto">
          {roleNames.map(role => {
            const Icon = roles[role];
            return <Button key={role} aria-pressed={current.role === role} variant={current.role === role ? 'selected' : 'ghost'}
              onClick={() => {if (role !== current.role) view({role, id: last[role] ?? (role === 'Advertiser' ? 'company:digital-nudge' : '')});}}
              className="h-9 min-w-0 max-sm:px-1 max-sm:text-xs"><Icon className="max-sm:hidden"/>{role}</Button>;
          })}
        </div>
        {!!org && <Select className="h-10 w-full min-w-0 sm:ml-auto sm:w-64" aria-label="Preview organization" value={org.id}
          onValueChange={id => view({role:current.role,id})} options={options.map(o => ({value:o.id,label:o.name}))} />}
      </div>
      <p className="flex gap-2 text-sm text-muted-foreground"><Eye className="mt-0.5 size-4 shrink-0" />
        Owner preview only. Switch roles to try changes. Nothing is sent or saved. Exit or refresh to reset.</p>
      {stale && <p role="alert">Directory refresh failed. The preview uses the last loaded relationships.</p>}
    </section>
    {!org ? <p className="rounded-xl border p-6 text-sm">No linked organizations for this role yet. Set up relationships in the directory first.</p>
      : <div className="grid min-w-0 gap-4" key={[epoch,current.role,org.id,current.reviews].join('-')}>
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <h2 className="text-2xl font-semibold tracking-tight wrap-anywhere">{org.name}</h2>
          <Badge variant="outline">{current.role} portal</Badge>
        </div>
        {current.role === 'Publisher' ? <PreviewPublisher {...{data,org,update,view}} />
          : <BusinessPreview {...{data,org,update,view}} agency={current.role === 'Agency'} reviews={current.reviews}/>}
      </div>}
  </div>;
}

function BusinessPreview({data,org,update,view,agency,reviews}: PreviewProps & {agency:boolean; reviews?:boolean}) {
  const [page, setPage] = useState(reviews ? 'Reviews' : agency ? 'Agency checks' : 'Offers');
  const [edit, setEdit] = useState<ComponentProps<typeof PreviewEditor>['edit']>();
  const library = data.sets.filter(g => g.organizationId === org.id);
  const owned = data.offers.filter(o => o.organizationId === org.id);
  const linked = agency ? org.agencyPublisherIds ?? [] : [...new Set(owned.flatMap(o => o.publisherIds))];
  const publishers = data.organizations.filter(o => linked.includes(o.id));
  const role = agency ? 'Agency' : 'Advertiser';
  const items = data.reviews.filter(r => r.target.org.id === org.id && (r.target.scope === 'Agency') === agency);
  const tabs = agency ? ['Agency checks','Guidelines','Publishers','Reviews'] : ['Offers','Guidelines','Publishers','Submissions','Reviews'];
  function applyOrg(next: Organization) {
    update({organizations: data.organizations.map(item => item.id === org.id ? next : item)});
  }
  function example() {
    const id = crypto.randomUUID(), extra = crypto.randomUUID();
    const sample = forRole(data,'Publisher').find(o => o.id === 'company:digital-nudge') ?? forRole(data,'Publisher').find(o => o.id !== org.id);
    const next = {...org,generalGuidelineId:id,agencyPublisherIds:linked.length ? linked : sample ? [sample.id] : [],
      categoryRules:[{vertical:'Auto Insurance',guidelineId:extra}]};
    const sets = [{id, name:'General agency standards',text:'Example only. Check whether the advertiser and the purpose of the ad are clear.'},
      {id:extra,name:'Auto claim checks',text:'Example only. Check that advertised vehicle insurance savings have a source.'}];
    update({organizations:data.organizations.map(item => item.id === org.id ? next : item),
      sets:[...data.sets,...sets.map(s => ({kind:'guideline' as const, organizationId:org.id,id:s.id,name:s.name,revision:1,
        policy:{officialGuidelines:s.text,internalOverrides:[]}}))]});
  }
  const newSet = () => setEdit({kind:'set'});
  return <>
    <div className="flex min-w-0 flex-wrap items-center gap-2">
      <Select className="h-10 min-w-0 flex-1 sm:hidden" aria-label={role + ' section'} value={page}
        options={tabs.map(tab => ({value:tab,label:tab}))} onValueChange={setPage} />
      <div role="group" aria-label={role + ' sections'} className="hidden min-w-0 flex-wrap gap-1 sm:flex">
        {tabs.map(tab => <Button key={tab} variant={page === tab ? 'secondary' : 'ghost'} aria-pressed={page === tab}
          onClick={() => setPage(tab)} className="h-9 max-sm:px-2">{tab}{tab === 'Reviews' && items.length ? ' (' + items.length + ')' : ''}</Button>)}
      </div>
      {page === 'Offers' && <Button className="ml-auto h-10" onClick={() => setEdit({kind:'offer'})}><Plus />New offer</Button>}
      {page === 'Guidelines' && <Button className="ml-auto h-10" onClick={newSet}><Plus />New guideline set</Button>}
    </div>
    {page === 'Offers' && <div className="grid min-w-0 gap-4 xl:grid-cols-2">
      {!owned.length && <p className="rounded-xl border p-5 text-sm">Add an offer or configure company-wide submissions.</p>}
      {owned.map(o => {
        const g = library.find(s => s.id === o.guidelineId);
        const Icon = o.vertical === 'Home Insurance' ? House : o.vertical === 'Auto Insurance' ? CarFront : Layers3;
        const members = publishers.filter(p => o.publisherIds.includes(p.id));
        return <section key={o.id} className="flex min-w-0 flex-col gap-4 rounded-xl border bg-card p-4 text-sm wrap-anywhere sm:p-5">
          <div className="flex flex-wrap items-center gap-3">
            <div className="grid size-10 place-items-center rounded-lg bg-muted"><Icon className="size-5" /></div>
            <div className="min-w-0 flex-1"><h3 className="text-lg font-semibold">{o.name}</h3><p className="text-muted-foreground">{o.vertical || 'No category'}</p></div>
            <Badge variant="outline">{g?.id === HCP_SET ? 'Review rules' : !g ? 'Needs guidelines' : !o.confirmed ? 'To verify' : 'Configured'}</Badge>
          </div>
          <dl className="grid min-w-0 gap-3 rounded-lg bg-muted/40 p-3">
            <div><dt className="text-xs text-muted-foreground">Guidelines</dt><dd className="mt-1 font-medium">{g ? g.name + ' · v' + g.revision : 'Unassigned'}</dd></div>
            <div><dt className="text-xs text-muted-foreground">Linked publishers</dt><dd className="mt-1">{members.map(m => m.name).join(', ') || 'None assigned'}</dd></div>
            {o.website && <div><dt className="text-xs text-muted-foreground">Website</dt><dd>{o.website}</dd></div>}
          </dl>
          {g?.id === HCP_SET && <p className="text-xs leading-5 text-muted-foreground">{HOME_NOTE}</p>}
          <div className="mt-auto flex flex-wrap gap-2">
            <Button variant="outline" className="h-10" onClick={() => setEdit({kind:'offer',offer:o})}>Manage offer</Button>
            {g && <Button variant="ghost" className="h-10" onClick={() => setEdit({kind:'set',set:g})}><BookOpen />Guidelines</Button>}
          </div>
        </section>;
      })}
    </div>}
    {page === 'Guidelines' && <section className="grid min-w-0 divide-y rounded-xl border bg-card">
      {!library.length && <p className="p-5 text-sm">Create your first guideline set to reuse it across submissions.</p>}
      {library.map(g => {
        const uses = [...owned.filter(o => o.guidelineId === g.id).map(o => o.name),
          ...(org.generalGuidelineId === g.id ? ['General review'] : []),
          ...(org.categoryRules ?? []).filter(r => r.guidelineId === g.id).map(r => r.vertical)];
        return <div className="flex min-w-0 flex-wrap items-center gap-3 p-4" key={g.id}>
          <div className="mr-auto min-w-0 wrap-anywhere"><p className="font-medium">{g.name} · v{g.revision}</p>
            <p className="mt-1 text-sm text-muted-foreground">{uses.join(', ') || 'Unassigned'}</p></div>
          <Button className="h-10" variant="outline" onClick={() => setEdit({kind:'set', set:g, copy:true})}><Copy />Duplicate</Button>
          <Button className="h-10" variant="outline" onClick={() => setEdit({kind:'set', set:g})}>Edit</Button>
        </div>;
      })}
    </section>}
    {(page === 'Submissions' || page === 'Agency checks') && <div className="grid min-w-0 items-start gap-4 xl:grid-cols-[1.45fr_1fr]">
      <div className="grid min-w-0 gap-3 rounded-xl border bg-card px-5 py-1 [&>section]:border-0">
        <SubmissionSettings sandbox org={org} offers={agency ? [] : owned} library={library} organizations={data.organizations}
          onChange={applyOrg} onCreate={newSet} />
      </div>
      <section className="grid min-w-0 gap-3 rounded-xl border bg-card p-5 text-sm">
        <h3 className="flex items-center gap-2 font-semibold"><ShieldCheck className="size-4" />{agency ? 'Agency compliance' : 'Company-wide approval'}</h3>
        <p className="leading-6 text-muted-foreground">{agency ? 'Check creatives for your publishers without owning an offer. Agency decisions cover agency rules only.' :
          'A general approval covers the company policy. Individual offers keep their own decisions.'}</p>
        {agency && !org.generalGuidelineId && !library.length && <>
          <p>Try a sample general policy and Auto rules with a publisher in this preview. No live accounts are linked.</p>
          <Button className="h-10 w-fit" onClick={example}>Try sample setup<ArrowRight /></Button>
        </>}
        {!!org.generalGuidelineId && <p className="flex gap-2"><Check className="size-4 shrink-0" />General checks enabled in preview</p>}
        <Button className="h-10 w-fit" variant="outline" onClick={() => setPage('Publishers')}><Users />Publishers ({publishers.length})</Button>
        {!!org.generalGuidelineId && publishers[0] && <Button variant="ghost" className="h-10 w-fit" onClick={() => view({role:'Publisher',id:publishers[0].id})}>Try as publisher <ArrowRight /></Button>}
      </section>
    </div>}
    {page === 'Publishers' && <section className="grid min-w-0 gap-4 rounded-xl border bg-card p-5 text-sm">
      {agency && <PublisherChoices ids={linked} companies={data.organizations.filter(o => o.id !== org.id)}
        onChange={agencyPublisherIds => applyOrg({...org,agencyPublisherIds})} />}
      {!agency && <p className="text-muted-foreground">Manage publisher links from each offer.</p>}
      {publishers.map(p => <button key={p.id} className="flex min-w-0 items-center justify-between gap-2 border-t py-3 text-left hover:underline"
        onClick={() => view({role:'Publisher',id:p.id})}>
        <span className="min-w-0 wrap-anywhere"><strong>{p.name}</strong>
          <span className="block text-muted-foreground">{agency ? org.name + ' · Agency' : owned.filter(o => o.publisherIds.includes(p.id)).map(o => o.name).join(', ')}</span></span>
        <ChevronRight className="size-4 shrink-0" /></button>)}
    </section>}
    {page === 'Reviews' && <PreviewReviews items={items} data={data} update={update} />}
    {edit && <PreviewEditor {...{data,org,update,edit}} onClose={() => setEdit(undefined)} />}
  </>;
}
