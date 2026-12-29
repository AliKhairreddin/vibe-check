import { useState } from 'react';
import { Eye, Plus, Trash2 } from 'lucide-react';
import type { Guideline, Offer, Organization } from '../../../shared/directory';
import { VERTICAL_CATALOG } from '../../../convex/verticalCatalog';
import { Button } from './ui/button';
import { Checkbox } from './ui/checkbox';
import { Input } from './ui/input';
import { Label } from './ui/label';
import { Select } from './ui/select';

type Props = {
  org: Organization; library: Guideline[]; offers: Offer[]; organizations: Organization[];
  onChange: (org: Organization) => void; onCreate: () => void; sandbox?: boolean;
};

// A preview of directory settings only. Do not use this component to determine access.
export function SubmissionSettings({org, library, offers, organizations, onChange, onCreate, sandbox}: Props) {
  const [chosen, setChosen] = useState('');
  const [sample, setSample] = useState('');
  const [publisher, setPublisher] = useState('');
  const owned = offers.filter(o => o.organizationId === org.id);
  const publishers = organizations.filter(o => owned.some(offer => offer.publisherIds.includes(o.id)) ||
    org.agencyPublisherIds?.includes(o.id));
  const as = publishers.find(o => o.id === publisher);
  const general = org.generalGuidelineId;
  const rules = org.categoryRules ?? [];
  const scope = org.agency ? 'Agency' : 'Company';
  const sets = library.map(g => ({value: g.id, label: g.name}));
  const destinations = [
    ...(general ? [{value: 'general', label: org.name + ' · ' + scope + ' review'}] : []),
    ...(!org.generalOnly ? owned.filter(o => !as || o.publisherIds.includes(as.id)).map(o => ({value: o.id, label: o.name})) : []),
  ];
  const selected = destinations.length === 1 ? destinations[0] : destinations.find(d => d.value === chosen);
  const isGeneral = selected?.value === 'general';
  const examples = offers.filter(o => (!as || o.publisherIds.includes(as.id)) && (o.organizationId === org.id ||
    (org.agency && org.agencyPublisherIds?.some(id => o.publisherIds.includes(id)))));
  const offer = isGeneral ? examples.find(o => o.id === sample) : owned.find(o => o.id === selected?.value);
  const category = offer?.vertical.trim().toLowerCase();
  const extra = rules.find(r => r.vertical.trim().toLowerCase() === category);
  const policyIds = isGeneral ? [general, extra?.guidelineId] : [offer?.guidelineId];
  const policies = policyIds.map(id => library.find(g => g.id === id)?.name).filter(Boolean);
  const unknown = isGeneral && rules.length > 0 && !category;
  const updateRules = (categoryRules: typeof rules) => onChange({...org, categoryRules});
  return <section className="grid min-w-0 gap-3 border-y py-4 text-sm">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h3 className="font-semibold">Submission settings</h3>
      <Button type="button" variant="outline" size="sm" onClick={onCreate}><Plus />New guideline set</Button>
    </div>
    <p className="text-muted-foreground">{org.agency
      ? 'Check publisher creatives against agency standards without owning an offer.'
      : 'Allow a general company review when an offer is unnecessary. Each offer keeps its own rules.'}</p>
    <Label htmlFor="general-policy">{scope} review guidelines</Label>
    <Select id="general-policy" aria-label={scope + ' review guidelines'} className="h-10 w-full"
      value={general ?? ''} options={[{value: '', label: 'Off'}, ...sets]}
      onValueChange={generalGuidelineId => {
        if (!generalGuidelineId && rules.length && !window.confirm('Remove the additional category rules from this setup?')) return;
        onChange({...org, generalGuidelineId, ...(!generalGuidelineId ? {generalOnly: false, categoryRules: []} : {})});
      }} />
    {!library.length && <p className="text-xs text-muted-foreground">Create a set for {org.name} to enable general reviews in this preview.</p>}
    {general && <>
      {owned.length > 0 && <label className="flex items-center gap-2">
        <Checkbox checked={!!org.generalOnly} onChange={e => onChange({...org, generalOnly: e.target.checked})} />
        Accept general submissions only
      </label>}
      <p className="text-xs text-muted-foreground">Optional category rules supplement the general set when the category is known. Unclear cases need a reviewer.</p>
      <datalist id="category-options">{VERTICAL_CATALOG.map(([code,name]) => <option value={name} key={code} />)}</datalist>
      {rules.map((rule, index) => <div key={index} className="flex min-w-0 items-center gap-2">
        <div className="grid min-w-0 flex-1 gap-2 sm:grid-cols-2">
          <Input className="h-10" required maxLength={100} list="category-options" aria-label={'Category ' + (index+1)}
            placeholder="Category" value={rule.vertical} onChange={e => updateRules(rules.map((r,i) =>
              i === index ? {...r, vertical: e.target.value} : r))} />
          <Select aria-label={'Additional guidelines ' + (index+1)} className="h-10 w-full"
            value={rule.guidelineId} options={[{value: '', label: 'Choose set'}, ...sets.filter(s => s.value !== general)]}
            onValueChange={guidelineId => updateRules(rules.map((r,i) => i === index ? {...r, guidelineId} : r))} />
        </div>
        <Button type="button" variant="ghost" size="icon" aria-label={'Remove category ' + (index+1)}
          onClick={() => updateRules(rules.filter((_,i) => i !== index))}><Trash2 /></Button>
      </div>)}
      {library.length > 1 ? <Button type="button" className="w-fit" variant="outline" disabled={rules.length >= 120}
        onClick={() => updateRules([...rules, {vertical: '', guidelineId: ''}])}><Plus />Add category rules</Button>
        : <p className="text-xs text-muted-foreground">Save a second set to add category rules.</p>}
    </>}
    {!sandbox && (!!owned.length || !!general) && <div className="grid min-w-0 gap-3 rounded-lg border bg-muted/20 p-3 wrap-anywhere">
      <h4 className="flex items-center gap-2 font-medium"><Eye className="size-4" />Publisher preview · Directory only</h4>
      {!!publishers.length && <Select aria-label="Preview as publisher" className="h-10 w-full"
        value={as?.id ?? ''} options={[{value:'',label:'All directory destinations'},
          ...publishers.map(o => ({value:o.id, label:'Preview as ' + o.name}))]}
        onValueChange={id => { setPublisher(id); setSample(''); setChosen(''); }} />}
      {!destinations.length ? <p>No linked offers for this publisher.</p>
        : destinations.length === 1 ? <p className="font-medium">{destinations[0].label}</p>
        : <Select aria-label="Preview destination" className="h-10 w-full"
          options={[{value: '', label: 'Choose where to submit'}, ...destinations]}
          value={selected?.value ?? ''} onValueChange={setChosen} />}
      {selected && <><p className="text-sm">{isGeneral
        ? 'Submit to ' + org.name + ' for ' + scope.toLowerCase() + ' review. Approval covers this check only.'
        : 'Submit for ' + selected.label + ' approval.'}</p>
      <div className="grid min-w-0 gap-2 border-t pt-2 text-xs text-muted-foreground">
        <span className="font-medium">Owner view · Rules that would apply</span>
        {isGeneral && !!rules.length && !!examples.length && <Select className="h-10 w-full" aria-label="Example submission"
          value={sample} onValueChange={setSample} options={[{value: '', label: 'Unknown creative'},
            ...examples.map(o => ({value: o.id, label: 'Example · ' + o.name}))]} />}
        <p>{policies.join(' + ') || 'No guideline set assigned.'}</p>
        {unknown && <p>Hold for a reviewer to confirm the category before approval.</p>}
      </div></>}
      <p className="text-xs text-muted-foreground">Uses directory relationships only. Live permissions stay unchanged.</p>
    </div>}
  </section>;
}
