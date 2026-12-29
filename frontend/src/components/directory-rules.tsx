import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Plus, Trash2 } from 'lucide-react';
import type { DirectoryPolicy, GuidelineVersion } from '../../../shared/directory';
import { requestJson } from '@/lib/api';
import { Button } from './ui/button';
import { Checkbox } from './ui/checkbox';
import { Input } from './ui/input';
import { Label } from './ui/label';
import { Textarea } from './ui/textarea';

export function useGuidelineVersion(id: string, revision: number) {
  return useQuery({
    queryKey: ['directory-guideline', id, revision],
    queryFn: () => requestJson<GuidelineVersion>('/api/admin/directory/guideline?id=' + encodeURIComponent(id) + '&revision=' + revision),
    enabled: Boolean(id && revision), gcTime: 0, staleTime: Infinity, retry: false,
  });
}

export function GuidelineHistory({id, revision}: {id: string; revision: number}) {
  const [preview, setPreview] = useState(0);
  const result = useGuidelineVersion(id, preview);
  const version = result.data;
  if (revision < 2) return null;
  return <section className="grid min-w-0 gap-2 text-sm">
    <Label htmlFor="directory-history">Version history</Label>
    <select className="h-10 rounded-lg border bg-background px-2" value={preview} id="directory-history"
      onChange={e => setPreview(Number(e.target.value))}>
      <option value={0}>Preview an earlier version</option>
      {Array.from({length: revision - 1}, (_, index) => revision - 1 - index).map(n =>
        <option key={n} value={n}>Version {n}</option>)}
    </select>
    {preview > 0 && <section className="grid max-h-72 gap-3 overflow-auto rounded-lg border bg-muted/40 p-3 wrap-anywhere">
      {result.error ? <p role="alert">{result.error.message}</p> : !version ? <p>Loading version…</p> : <>
        <p className="font-medium">{version.name} · {new Date(version.updatedAt).toLocaleDateString()} · Read only</p>
        <p className="whitespace-pre-wrap">{version.policy.officialGuidelines}</p>
        {version.policy.internalOverrides.map(rule => <div className="grid gap-1 border-t pt-2" key={rule.overrideId}>
          <p className="font-medium">{rule.title}{!rule.enabled && ' · Disabled'}</p>
          <p className="whitespace-pre-wrap">{rule.guidance}</p>
          {rule.rationale && <p className="whitespace-pre-wrap text-muted-foreground">{rule.rationale}</p>}
        </div>)}
      </>}
    </section>}
  </section>;
}

export function DirectoryRules({policy, onChange}: {policy: DirectoryPolicy; onChange: (value: DirectoryPolicy) => void}) {
  const rules = policy.internalOverrides;
  const [expanded, expand] = useState<string[]>([]);
  function update(index: number, change: Partial<typeof rules[number]>) {
    onChange({...policy, internalOverrides: rules.map((r,i) => i === index ? {...r, ...change} : r)});
  }
  return <>
    <div className="grid min-w-0 gap-2">
      <Label htmlFor="directory-guidelines">Official guidelines</Label>
      <Textarea id="directory-guidelines" className="h-52 resize-y [field-sizing:fixed]" required maxLength={200000}
        placeholder="Paste or write the requirements for these offers." value={policy.officialGuidelines}
        onChange={e => onChange({...policy, officialGuidelines: e.target.value})} />
    </div>
    <section className="grid min-w-0 gap-2 text-sm">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="font-medium">Internal rules ({rules.length})</h3>
        <Button type="button" variant="outline" disabled={rules.length >= 200} onClick={() => {
          const overrideId = 'rule-' + crypto.randomUUID();
          expand(ids => [...ids, overrideId]);
          onChange({...policy, internalOverrides: [{overrideId, title: '', guidance: '', rationale: '', enabled: true}, ...rules]});
        }}>
          <Plus />Add rule
        </Button>
      </div>
      {rules.map((rule, index) => <details key={rule.overrideId} className="min-w-0 rounded-lg border" open={expanded.includes(rule.overrideId)}
        onToggle={event => {
          const open = event.currentTarget.open;
          expand(ids => open === ids.includes(rule.overrideId) ? ids :
            open ? [...ids, rule.overrideId] : ids.filter(id => id !== rule.overrideId));
        }}>
        <summary className="cursor-pointer p-3 wrap-anywhere">{rule.title || 'New rule'}{!rule.enabled && ' · Disabled'}</summary>
        <div className="grid min-w-0 gap-3 border-t p-3">
          <label className="grid gap-1">Rule title<Input required maxLength={160} value={rule.title}
            onChange={e => update(index, {title: e.target.value})} /></label>
          <label className="grid gap-1">Guidance<Textarea required maxLength={10000} className="max-h-60" value={rule.guidance}
            onChange={e => update(index, {guidance: e.target.value})} /></label>
          <label className="grid gap-1">Reason (optional)<Textarea maxLength={5000} className="max-h-40" value={rule.rationale}
            onChange={e => update(index, {rationale: e.target.value})} /></label>
          <div className="flex items-center justify-between gap-3">
            <label className="flex items-center gap-2"><Checkbox checked={rule.enabled}
              onChange={e => update(index, {enabled: e.target.checked})} />Enabled</label>
            <Button type="button" variant="ghost" onClick={() => onChange({...policy,
              internalOverrides: rules.filter(r => r.overrideId !== rule.overrideId)})}><Trash2 />Remove rule</Button>
          </div>
        </div>
      </details>)}
    </section>
  </>;
}
