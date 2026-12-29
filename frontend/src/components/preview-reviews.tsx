import { useState } from 'react';
import { ArrowRight, Check, CircleHelp, FileImage, Globe, Heading, Inbox, Text, Upload } from 'lucide-react';
import { destinations, simulate, type PreviewReview, type Sandbox, type Update } from './portal-preview-model';
import type { PreviewProps } from './portal-preview';
import { Badge } from './ui/badge';
import { Button } from './ui/button';
import { Checkbox } from './ui/checkbox';
import { Select } from './ui/select';
import { Textarea } from './ui/textarea';

const modes = {Creative:FileImage, Headlines:Heading, 'Ad copy':Text, 'Landing page':Globe};
type Mode = keyof typeof modes;
const examples: Record<Mode,string> = {
  Creative:'Sample campaign.png', Headlines:'Explore your insurance options',
  'Ad copy':'Compare available quotes and learn more.', 'Landing page':'https://example.com/quote',
};

export function PreviewPublisher({data,org,update,view}: PreviewProps) {
  const [chosen, choose] = useState('');
  const [mode, change] = useState<Mode>('Creative');
  const [item, setItem] = useState('');
  const [also, include] = useState<string[]>([]);
  const [receipt, receive] = useState<PreviewReview[]>([]);
  const targets = destinations(data, org.id);
  const target = targets.length === 1 ? targets[0] : targets.find(t => t.id === chosen);
  const agencies = targets.filter(t => t.scope === 'Agency' && target?.scope === 'Offer');
  const membership = data.accounts.find(a => a.role === 'Publisher' && a.organizationId === org.id && a.offerId === target?.id);
  const pending = membership && membership.status !== 'active';
  const history = data.reviews.filter(r => r.publisherId === org.id);
  function submit() {
    if (!target || !item.trim() || pending) return;
    const checks = [target, ...agencies.filter(t => also.includes(t.id))].map(t =>
      simulate(data, org.id, t, item.trim(), target.offer));
    update({reviews:[...checks, ...data.reviews]});
    receive(checks);
    setItem('');
  }
  return <div className="grid min-w-0 items-start gap-4 xl:grid-cols-[1.35fr_1fr]">
    <section className="grid min-w-0 gap-5 rounded-xl border bg-card p-4 text-sm sm:p-6">
      <h3 className="text-lg font-semibold">New submission</h3>
      {!targets.length ? <p>No destinations are configured for this publisher.</p> : <>
        <div className="grid min-w-0 gap-2">
          <p className="font-medium">Submit to</p>
          {targets.length === 1 ? <p className="rounded-lg border bg-muted/40 p-3 font-medium wrap-anywhere">{target?.name}</p>
            : <Select className="h-11 w-full" aria-label="Submit to" value={chosen} onValueChange={v => {choose(v);include([]);receive([]);}}
              options={[{value:'',label:'Choose an offer or organization'},...targets.map(t => ({value:t.id,label:t.name}))]} />}
          {pending ? <p role="status">Membership is {membership.status}. Submissions require active access.</p>
            : target && <p className="text-muted-foreground">{target.scope === 'Offer'
              ? 'The offer determines the review guidelines automatically.'
              : target.scope + ' review only. Individual offers require separate approval.'}</p>}
          {agencies.map(agency => <label className="flex min-w-0 items-center gap-2 wrap-anywhere" key={agency.id}>
            <Checkbox checked={also.includes(agency.id)} onChange={e => include(e.target.checked
              ? [...also,agency.id] : also.filter(id => id !== agency.id))} />
            Also request an agency check from {agency.org.name}
          </label>)}
        </div>
        <div className="grid min-w-0 gap-3">
          <div className="grid grid-cols-2 gap-1 rounded-lg bg-muted p-1 sm:grid-cols-4" role="group" aria-label="Creative type">
            {(Object.keys(modes) as Mode[]).map(m => {
              const Icon = modes[m];
              return <Button key={m} variant={mode === m ? 'selected' : 'ghost'} aria-pressed={mode === m}
                className="h-10 min-w-0 gap-1 px-1 text-xs" onClick={() => {change(m); setItem(''); receive([]);}}><Icon />{m}</Button>;
            })}
          </div>
          {mode === 'Creative' ? <label className="grid min-h-36 cursor-pointer place-content-center justify-items-center gap-2 rounded-xl border border-dashed p-4 text-center hover:bg-muted/40 focus-within:ring-2">
            <Upload className="size-5 text-muted-foreground" />
            <span className="font-medium wrap-anywhere">{item || 'Choose a creative'}</span>
            <span className="text-xs text-muted-foreground">Only the file name stays in this tab.</span>
            <input className="sr-only" aria-label="Choose a creative" type="file" accept="image/*,video/*" onChange={event => {
              setItem(event.target.files?.[0]?.name ?? ''); event.currentTarget.value = ''; receive([]);
            }} />
          </label> : <Textarea aria-label={mode} value={item} maxLength={2000} className="min-h-32 max-h-60"
            placeholder={examples[mode]} onChange={e => {setItem(e.target.value);receive([]);}} />}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <Button className="h-10" variant="outline" onClick={() => { setItem(examples[mode]); receive([]); }}>Use sample</Button>
            <Button className="h-10" disabled={!target || !item.trim() || !!pending} onClick={submit}>Simulate submission</Button>
          </div>
        </div>
        {!!receipt.length && <div role="status" className="grid min-w-0 gap-2 rounded-lg bg-muted/50 p-3">
          <p className="flex items-center gap-2 font-medium"><Check className="size-4" />Added to preview only</p>
          {receipt.map(r => <Button key={r.id} variant="outline" className="h-auto min-h-10 max-w-full whitespace-normal wrap-anywhere"
            onClick={() => view({role:r.target.scope === 'Agency' ? 'Agency' : 'Advertiser',id:r.target.org.id,reviews:true})}>
            View {r.target.org.name} review <ArrowRight /></Button>)}
        </div>}
      </>}
    </section>
    <PreviewReviews items={history} data={data} />
  </div>;
}

export function PreviewReviews({items,data,update}: {items: PreviewReview[]; data: Sandbox; update?: Update}) {
  function decide(id: string, status: PreviewReview['status']) {
    update?.({reviews:data.reviews.map(r => r.id === id ? {...r,status} : r)});
  }
  return <section className="grid min-w-0 gap-4 rounded-xl border bg-card p-4 text-sm sm:p-6">
    <h3 className="text-lg font-semibold">{update ? 'Review queue' : 'Submission progress'}</h3>
    {!items.length && <div className="grid justify-items-center gap-2 rounded-lg bg-muted/40 px-4 py-8 text-center">
      <Inbox className="size-6 text-muted-foreground" /><p className="font-medium">No preview submissions yet</p>
      <p className="max-w-xs text-muted-foreground">{update ? 'Simulate a submission as a linked publisher to see it here.' :
        'Try a sample to follow the review from both sides.'}</p>
    </div>}
    {items.map(r => <article key={r.id} className="grid min-w-0 gap-2 border-t pt-4 wrap-anywhere">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h4 className="font-medium">{r.target.name}</h4><Badge variant="outline">{r.status}</Badge>
      </div>
      <p className="line-clamp-4 whitespace-pre-wrap">{r.item}</p>
      <p className="text-xs text-muted-foreground">{r.target.scope} review · Preview only</p>
      {update && <>
        <p>From {data.organizations.find(o => o.id === r.publisherId)?.name}</p>
        <p className="text-muted-foreground">Guidelines · {r.rules.join(' + ') || 'Unassigned'}</p>
        {r.status === 'Needs clarification' && <p className="flex gap-2"><CircleHelp className="size-4 shrink-0" />Confirm the category or missing rules before a decision.</p>}
        {r.status === 'In review' && <div className="flex flex-wrap gap-2">
          <Button variant="success" className="h-10" onClick={() => decide(r.id,'Approved')}>Simulate approval</Button>
          <Button variant="outline" className="h-10" onClick={() => decide(r.id,'Changes requested')}>Request changes</Button>
        </div>}
      </>}
    </article>)}
  </section>;
}
