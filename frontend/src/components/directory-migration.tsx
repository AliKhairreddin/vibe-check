import { useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { ArrowLeft, ChevronRight, RefreshCw } from 'lucide-react';
import type { Directory } from '../../../shared/directory';
import { requestJson } from '@/lib/api';
import { Badge } from './ui/badge';
import { Button, buttonVariants } from './ui/button';
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from './ui/sheet';

type Result = {status:string; severity:string[]; advice:number};
type Comparison = {
  cases:{name:string; same:boolean; current:Result; proposed:Result}[];
  changedRules:string[]; changedCriteria:string[]; rulesChanged:boolean; textChanged:boolean;
  releaseConsistent:boolean; sameReportFields:boolean; scopedBefore:boolean; scopedAfter:boolean;
};
type Offer = {
  id:string; company:string; name:string; confirmed:boolean; guidelineId:string; guideline:string; latest:number;
  revision:number; stamp:string; reasons:string[]; stale:boolean; approval:string; baseVersion:number; verticalVersion:number;
  learning:{enabled:boolean; count:number; version:number};
  history:{sequence:number; revision:number; guidelineId:string; name:string; publishedAt:number; comparison:Comparison}[];
  publishers:{name:string; status:string; mode:string; override:boolean}[];
  partners:{name:string; status:string; keys:number; shared:boolean; allowed:boolean; scopes:string[]}[];
};
type Content = {text:string; rules:{override_id:string; title:string; guidance:string; enabled:boolean}[]};
type Preview = {summary:Offer; comparison:Comparison; current:Content; proposed:Content};
const path = '/api/admin/directory/migration';

function status(row:Offer) {
  const live = row.history[0];
  if (row.reasons.includes('Review path inactive')) return 'Inactive';
  if (row.reasons.length) return 'Needs attention';
  if (row.stale) return 'Workspace changed';
  if (!live) return 'Pending';
  return live.guidelineId === row.guidelineId && live.revision === row.latest ? 'Published' : 'Draft ready';
}

export function DirectoryMigration({data}:{data:Directory}) {
  const [selected,setSelected] = useState<Offer>();
  const [notice,setNotice] = useState('');
  const query = useQuery({queryKey:['admin','directory','migration'],queryFn:() => requestJson<Offer[]>(path),retry:false});
  const rows = query.data ?? [];
  const drafts = data.entries.filter(({entry}) => entry.kind === 'offer' && !rows.some(o => o.id === entry.id));
  return <div className="grid min-w-0 gap-4 text-sm">
    <header className="flex flex-wrap items-center gap-2">
      <a className={buttonVariants({variant:'outline',size:'icon'})} href="/organizations" aria-label="Back to directory"><ArrowLeft /></a>
      <h1 className="text-xl font-semibold tracking-tight sm:text-3xl">Review policies</h1>
      <Badge variant="secondary">{rows.length}</Badge>
      <Button variant="outline" size="icon" className="ml-auto" disabled={query.isFetching} aria-label="Refresh policies" onClick={() => void query.refetch()}><RefreshCw /></Button>
    </header>
    <p className="max-w-3xl leading-relaxed text-muted-foreground">Open an offer to compare its assigned guidelines with the rules used for new reviews. Publishing affects only that offer. Rename offers and edit drafts in the directory.</p>
    {notice && <p role="status">{notice}</p>}
    {query.error ? <p role="alert">{query.error.message}</p> : query.isLoading ? <p role="status">Loading review policies…</p> :
      <div className="min-w-0 divide-y rounded-xl border bg-card">
        <div className="hidden grid-cols-[1fr_1.2fr_1.4fr_1fr_1fr_16px] gap-3 p-4 text-xs text-muted-foreground lg:grid">
          <span>Advertiser</span><span>Offer</span><span>Assigned guidelines</span><span>Default approval</span><span>Status</span>
        </div>
        {rows.map(row => <button key={row.id} aria-label={'Review ' + row.name}
          className="grid w-full min-w-0 cursor-pointer grid-cols-[1fr_auto] items-center gap-2 p-4 text-left wrap-anywhere hover:bg-muted/50 lg:grid-cols-[1fr_1.2fr_1.4fr_1fr_1fr_16px] lg:gap-3"
          onClick={() => {setNotice('');setSelected(row);}}>
          <span className="text-muted-foreground">{row.company}</span>
          <span className="col-start-1 font-medium lg:col-auto">{row.name}</span>
          <span className="col-start-1 lg:col-auto">{row.guideline ? row.guideline + ' · v' + row.latest : 'No set assigned'}</span>
          <span className="hidden capitalize lg:block">{row.approval}</span>
          <Badge variant={status(row)==='Published' ? 'outline':'secondary'} className="col-start-2 row-start-1 h-auto whitespace-normal lg:col-auto lg:row-auto">{status(row)}</Badge>
          <ChevronRight className="size-4 justify-self-end text-muted-foreground" />
        </button>)}
      </div>}
    {!!drafts.length && query.data && <p className="text-muted-foreground">Directory only · {drafts.map(r => 'name' in r.entry && r.entry.name).join(', ')}</p>}
    {selected && <ReviewPanel row={selected} close={() => setSelected(undefined)} published={name => {
      setNotice('Published guidelines for ' + name + '.');setSelected(undefined);void query.refetch();
    }} />}
  </div>;
}

function result(value:Result) {
  return [value.status, ...value.severity, value.advice ? value.advice + ' tips' : ''].filter(Boolean).join(' · ');
}

function Checks({value}:{value:Comparison}) {
  if ('advertiser' in value) return <p className="text-xs text-muted-foreground">Saved in the advertiser portal</p>;
  const same = value.cases.filter(c => c.same).length;
  return <details className="rounded-xl border p-3">
    <summary className="cursor-pointer font-medium">{same} of {value.cases.length} synthetic checks matched</summary>
    <p className="my-3 text-xs leading-5 text-muted-foreground">Identical sample findings pass through the review and severity checks. No creatives or paid model calls are used. Results can differ with live AI reviews.</p>
    <div className="grid grid-cols-3 gap-2 text-xs text-muted-foreground"><span>Scenario</span><span>Before</span><span>After</span></div>
    {value.cases.map(c => <div className="mt-2 grid grid-cols-3 gap-2 border-t pt-2 text-xs" key={c.name}>
      <span>{c.name}{!c.same && <strong className="block">Changed</strong>}</span>
      <span>{result(c.current)}</span><span>{result(c.proposed)}</span>
    </div>)}
    <p className="mt-3 text-xs">Release rules {value.releaseConsistent ? 'agree' : 'differ'} · Report fields {value.sameReportFields ? 'match':'differ'}</p>
  </details>;
}

function ReviewPanel({row,close,published}:{row:Offer; close:()=>void; published:(name:string)=>void}) {
  const [revision,setRevision] = useState(row.latest);
  const [confirm,setConfirm] = useState(false);
  const query = useQuery({queryKey:['policy-comparison',row.id,revision,row.stamp],retry:false,refetchOnWindowFocus:false,
    enabled:!row.reasons.length,queryFn:() => requestJson<Preview>(path + '/compare?id=' + encodeURIComponent(row.id) + '&revision=' + revision)});
  const offer = query.data?.summary ?? row;
  const check = query.data?.comparison;
  const release = useMutation({
    mutationFn:() => requestJson(path + '/publish',{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({id:row.id, revision, stamp:offer.stamp})}),
    onSuccess:()=>published(offer.name),
  });
  const previous = offer.history[0];
  const live = !offer.stale && previous?.guidelineId === offer.guidelineId && previous?.revision === revision;
  return <Sheet open onOpenChange={open => {if (!open && !release.isPending) close();}}>
    <SheetContent className="gap-0 data-[side=right]:w-full data-[side=right]:sm:max-w-2xl">
      <SheetHeader className="gap-1 border-b p-5 pr-12">
        <SheetTitle className="wrap-anywhere">{offer.name}</SheetTitle>
        <SheetDescription>{offer.company} · {offer.guideline || 'Unassigned'} · v{revision}</SheetDescription>
      </SheetHeader>
      <div className="grid min-h-0 gap-4 overflow-y-auto overscroll-contain p-5 text-sm leading-relaxed wrap-anywhere">
        {offer.reasons.map(reason => <p key={reason} role="alert">{reason}</p>)}
        {offer.stale && <p role="alert">Live rules were edited in the workspace or API. Review both versions before replacing those changes.</p>}
        <details><summary className="cursor-pointer font-medium">Access and approvals · {offer.publishers.length} publishers · {offer.partners.length} partners</summary>
          <p className="mt-2">Default approval · {offer.approval}</p>
          {offer.publishers.map((p,i) => <p key={i}>{p.name} · {p.status} · {p.mode}{p.override && ' (override)'}</p>)}
          {offer.partners.map((p,i) => <p key={i} className="mt-2">{p.name} · {p.status} · {p.keys} active keys{p.allowed && ' · Offer access'}{p.shared && ' · Shared history'}<br/>{p.scopes.join(', ')}</p>)}
        </details>
        {previous && <details><summary className="cursor-pointer font-medium">Publication history · {previous.sequence}</summary>
          {offer.history.map(item => <div className="mt-3 grid gap-2" key={item.sequence}>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p>{item.name} · v{item.revision} · {new Date(item.publishedAt).toLocaleDateString()}</p>
              {offer.guidelineId === item.guidelineId && item.revision !== revision &&
                <Button size="sm" variant="outline" onClick={() => {setConfirm(false);setRevision(item.revision);}}>Compare v{item.revision}</Button>}
            </div>
            <Checks value={item.comparison} />
          </div>)}
        </details>}
        {revision !== row.latest && <Button variant="outline" onClick={() => {setConfirm(false);setRevision(row.latest);}}>Return to latest draft</Button>}
        {query.isLoading && <p role="status">Comparing policies…</p>}
        {query.error && <p role="alert">{query.error.message}</p>}
        {query.data && check && <>
          <div className="rounded-xl bg-muted/50 p-3">
            <p className="font-medium">{live ? 'Published version' : 'Proposed version'} · v{revision}</p>
            <p>Guideline text {check.textChanged ? 'changed' : 'unchanged'} · {check.rulesChanged ? 'Internal rules changed' : 'Internal rules unchanged'}</p>
            {!!check.changedRules.length && <p>Changed rules · {check.changedRules.join(', ')}</p>}
            {!!check.changedCriteria.length && <p>Changed criteria · {check.changedCriteria.join(', ')}</p>}
            <p className="text-xs text-muted-foreground">Learned clarifications · {check.scopedBefore ? 0 : offer.learning.count} current · {check.scopedAfter || offer.id === 'offer:acp' && check.textChanged ? 0 : offer.learning.count} proposed</p>
          </div>
          <Checks value={check}/>
          <details><summary className="cursor-pointer font-medium">Read both policies</summary>
            <div className="mt-3 grid gap-3 sm:grid-cols-2">{[query.data.current,query.data.proposed].map((policy,i) => <div className="min-w-0" key={i}>
              <h3 className="mb-2 font-medium">{i ? 'Proposed' : 'Current'}</h3>
              <p className="whitespace-pre-wrap text-xs">{policy.text}</p>
              {policy.rules.map(r => <div key={r.override_id} className="mt-3 text-xs"><strong>{r.title}{!r.enabled && ' · Off'}</strong><p>{r.guidance}</p></div>)}
            </div>)}</div>
          </details>
          {previous && !live && !query.error && <div className="grid gap-3 border-t pt-4">
            <p>Publishing will change new reviews and automatic release checks for {offer.name}. Existing reports stay unchanged.</p>
            {release.error && <p role="alert">{release.error.message}</p>}
            {confirm ? <div className="flex flex-wrap gap-2">
              <Button disabled={release.isPending || query.isFetching} onClick={() => release.mutate()}>Confirm publication</Button>
              <Button variant="outline" disabled={release.isPending} onClick={() => setConfirm(false)}>Cancel</Button>
            </div> : <Button disabled={!check.releaseConsistent || !check.sameReportFields} onClick={() => setConfirm(true)}>Publish v{revision}</Button>}
          </div>}
        </>}
      </div>
    </SheetContent>
  </Sheet>;
}
