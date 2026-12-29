import { useState } from 'react';
import { VERTICAL_CATALOG } from '../../../convex/verticalCatalog';
import type { DirectoryPolicy, Offer, Organization } from '../../../shared/directory';
import { DirectoryRules, useGuidelineVersion } from './directory-rules';
import { HCP_SET, HOME_NOTE, type PreviewSet, type Sandbox, type Update } from './portal-preview-model';
import { Button } from './ui/button';
import { Checkbox } from './ui/checkbox';
import { Input } from './ui/input';
import { Label } from './ui/label';
import { Select } from './ui/select';
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from './ui/sheet';
import { Textarea } from './ui/textarea';

type EditorProps = {
  org: Organization; data: Sandbox; update: Update; onClose: () => void;
  edit: {kind:'offer'; offer?: Offer} | {kind:'set'; set?: PreviewSet; copy?: boolean};
};

export function PublisherChoices({companies, ids, onChange}: {
  companies: Organization[]; ids: string[]; onChange: (ids: string[]) => void;
}) {
  return <fieldset className="min-w-0">
    <legend className="mb-2 font-medium">Publishers ({ids.length})</legend>
    <div className="grid min-w-0 gap-px overflow-hidden rounded-lg border bg-border sm:grid-cols-2">
      {companies.map(c => <label key={c.id} className="flex min-h-11 items-center gap-2 bg-background px-3 py-2 wrap-anywhere">
        <Checkbox checked={ids.includes(c.id)} onChange={e => onChange(e.target.checked
          ? [...ids,c.id] : ids.filter(id => id !== c.id))} />{c.name}
      </label>)}
    </div>
  </fieldset>;
}

export function PreviewEditor({org, data, update, onClose, edit}: EditorProps) {
  const offer = edit.kind === 'offer' ? edit.offer : undefined;
  const set = edit.kind === 'set' ? edit.set : undefined;
  const copy = edit.kind === 'set' && edit.copy;
  const library = data.sets.filter(s => s.organizationId === org.id);
  const [name, setName] = useState(offer?.name ?? (set ? set.name + (copy ? ' copy' : '') : ''));
  const [url, setUrl] = useState(offer?.website ?? '');
  const [category, setCategory] = useState(offer?.vertical ?? '');
  const [publishers, setPublishers] = useState(offer?.publisherIds ?? []);
  const [mode, setMode] = useState(library.length ? 'existing' : 'new');
  const [setId, setSetId] = useState(offer?.guidelineId || '');
  const [newName, setNewName] = useState('');
  const [draft, setDraft] = useState<DirectoryPolicy>();
  const source = set ?? (mode === 'copy' ? library.find(s => s.id === setId) : undefined);
  const query = useGuidelineVersion(source && !source.policy ? source.id : '', source?.revision ?? 0);
  const content = draft ?? source?.policy ?? query.data?.policy;
  const usingSet = edit.kind === 'offer' && mode === 'existing';
  const policy = content ?? (!source ? {officialGuidelines:'', internalOverrides:[]} : undefined);
  const label = (edit.kind === 'set' ? name : newName).trim();
  const duplicate = !usingSet && library.some(g => (copy || g.id !== set?.id) && g.name.toLowerCase() === label.toLowerCase());
  const valid = name.trim() && !duplicate && (edit.kind === 'set' || category.trim()) && (usingSet
    ? library.some(s => s.id === setId) : label && policy?.officialGuidelines.trim() && (edit.kind !== 'offer' || mode !== 'copy' || source));
  const title = edit.kind === 'offer' ? (offer ? 'Manage offer' : 'New offer') : copy ? 'Duplicate guidelines' : set ? 'Edit guidelines' : 'New guideline set';
  const usedBy = set && !copy ? data.offers.filter(o => o.guidelineId === set.id).map(o => o.name) : [];
  function apply() {
    if (!valid) return;
    const change: Partial<Sandbox> = {};
    let guidelineId = setId;
    if (!usingSet && policy) {
      const existing = copy ? undefined : set;
      guidelineId = existing?.id ?? crypto.randomUUID();
      const next: PreviewSet = {kind:'guideline', id: guidelineId, name: label, organizationId: org.id,
        revision: (existing?.revision ?? 0) + 1, policy};
      change.sets = [...data.sets.filter(s => s.id !== next.id), next];
    }
    if (edit.kind === 'offer') {
      const next: Offer = {kind:'offer', id: offer?.id ?? crypto.randomUUID(), organizationId: org.id, publisherIds: publishers,
        name: name.trim(), website: url.trim(), vertical: category.trim(), guidelineId, confirmed: offer?.confirmed ?? false};
      change.offers = [...data.offers.filter(o => o.id !== next.id), next];
    }
    update(change);
    onClose();
  }
  return <Sheet open onOpenChange={open => { if (!open) onClose(); }}>
    <SheetContent className="gap-0 data-[side=right]:w-full data-[side=right]:sm:max-w-xl">
      <SheetHeader className="border-b p-5 pr-12">
        <SheetTitle>{title}</SheetTitle>
        <SheetDescription className="wrap-anywhere">{org.name} · Changes stay in this preview.</SheetDescription>
      </SheetHeader>
      <form className="flex min-h-0 flex-1 flex-col" onSubmit={e => {e.preventDefault(); apply();}}>
        <div className="grid min-w-0 flex-1 content-start gap-5 overflow-y-auto overscroll-contain p-5 text-sm">
          <label className="grid gap-2">{edit.kind === 'offer' ? 'Offer name' : 'Guideline name'}
            <Input value={name} maxLength={160} required onChange={e => setName(e.target.value)} /></label>
          {edit.kind === 'offer' && <>
            <label className="grid gap-2">Website (optional)<Input value={url} type="url" placeholder="https://" onChange={e => setUrl(e.target.value)} /></label>
            <label className="grid gap-2">Category<Input required list="preview-categories" placeholder="Choose or enter a category"
              value={category} maxLength={100} onChange={e => setCategory(e.target.value)} /></label>
            <datalist id="preview-categories">{VERTICAL_CATALOG.map(([key,title]) => <option key={key} value={title} />)}</datalist>
            <div className="grid gap-2">
              <Label htmlFor="preview-mode">Guidelines</Label>
              <Select id="preview-mode" aria-label="Guidelines" value={mode} onValueChange={value => {setMode(value); setDraft(undefined);}}
                options={[{value:'existing',label:'Use existing guidelines', disabled: !library.length},
                  {value:'copy',label:'Customize a copy', disabled: !library.length}, {value:'new',label:'Create new guidelines'}]} />
              {mode !== 'new' && <Select aria-label="Choose guideline set" value={setId}
                onValueChange={value => {setSetId(value);setDraft(undefined);}}
                options={[{value:'',label:'Choose guideline set'},...library.map(g => ({value:g.id,label:g.name}))]} />}
              {mode !== 'new' && setId === HCP_SET && <p className="text-xs text-muted-foreground">{HOME_NOTE}</p>}
              {mode !== 'existing' && <label className="grid gap-2">New set name<Input required value={newName}
                onChange={e => setNewName(e.target.value)} maxLength={160} /></label>}
            </div>
          </>}
          {duplicate && <p role="alert" className="text-destructive">Use a unique guideline name within this organization.</p>}
          {!!usedBy.length && <p className="rounded-lg bg-muted p-3 wrap-anywhere">Changes will apply to {usedBy.join(', ')} in the preview.</p>}
          {set?.id === HCP_SET && <p className="text-sm text-muted-foreground">{HOME_NOTE}</p>}
          {!usingSet && (query.error ? <p role="alert">Could not load the saved guidelines. <Button type="button" variant="outline" onClick={() => void query.refetch()}>Retry</Button></p>
            : !policy ? <p role="status">Loading guidelines…</p>
            : edit.kind === 'offer' && mode === 'new' ? <label className="grid gap-2">Official guidelines
              <Textarea required value={policy.officialGuidelines} maxLength={200000}
                onChange={e => setDraft({...policy,officialGuidelines:e.target.value})} /></label>
            : (edit.kind === 'set' || source) && <DirectoryRules policy={policy} onChange={setDraft} />)}
          {edit.kind === 'offer' && <PublisherChoices companies={data.organizations} ids={publishers} onChange={setPublishers} />}
        </div>
        <div className="flex justify-end gap-2 border-t p-4">
          <Button type="button" variant="outline" className="h-10" onClick={onClose}>Cancel</Button>
          <Button type="submit" className="h-10" disabled={!valid}>Apply to preview</Button>
        </div>
      </form>
    </SheetContent>
  </Sheet>;
}
