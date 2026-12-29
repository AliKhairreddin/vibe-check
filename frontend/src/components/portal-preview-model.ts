import type { Directory, DirectoryPolicy, Guideline, Offer, Organization } from '../../../shared/directory';

export type Role = 'Advertiser' | 'Publisher' | 'Agency';
export type PreviewSet = Guideline & { revision: number; policy?: DirectoryPolicy };
export type Destination = {
  id: string; name: string; org: Organization; scope: 'Offer' | 'Company' | 'Agency'; offer?: Offer;
};
export type PreviewReview = {
  id: string; publisherId: string; target: Destination; item: string; rules: string[];
  status: 'In review' | 'Needs clarification' | 'Approved' | 'Changes requested';
};
export type Sandbox = {
  organizations: Organization[]; offers: Offer[]; sets: PreviewSet[]; reviews: PreviewReview[];
  accounts: (Directory['accounts'][number] & {organizationId?: string})[];
};
export type Update = (change: Partial<Sandbox>) => void;

export const HCP_SET = 'guideline:hcp:home-insurance';
export const HOME_NOTE = 'Derived from the Home/Renters section of ACP v1. Confirm Home rates, savings, discount limits, disclosure amount and brand wording before use. Auto pricing was excluded.';

export function startPreview(data: Directory): Sandbox {
  const organizations: Organization[] = [], offers: Offer[] = [], sets: PreviewSet[] = [];
  for (const {entry, revision} of data.entries) {
    if (entry.kind === 'organization') organizations.push(entry);
    if (entry.kind === 'offer' && !entry.workspaceOnly) offers.push(entry);
    if (entry.kind === 'guideline') sets.push({...entry, revision});
  }
  const byName = (a: {name:string}, b: {name:string}) => a.name.localeCompare(b.name);
  const owners = new Map(data.entries.map(r => r.entry).filter(e => e.kind === 'account').map(a => [a.id, a.organizationId]));
  return {organizations: organizations.sort(byName), offers: offers.sort(byName), sets: sets.sort(byName),
    reviews: [], accounts: data.accounts.map(a => ({...a,organizationId:owners.get(a.id)}))};
}

export function forRole(data: Sandbox, role: Role) {
  return data.organizations.filter(org => {
    if (role === 'Agency') return org.agency;
    if (role === 'Publisher') return data.offers.some(o => o.publisherIds.includes(org.id)) ||
      data.organizations.some(o => o.agencyPublisherIds?.includes(org.id));
    return data.offers.some(o => o.organizationId === org.id) || (org.generalGuidelineId && !org.agency);
  });
}

// For illustrating business relationships only. Live memberships and grants are never derived from this list.
export function destinations(data: Sandbox, publisherId: string): Destination[] {
  const result: Destination[] = [];
  for (const org of data.organizations) {
    const offers = data.offers.filter(o => o.organizationId === org.id && o.publisherIds.includes(publisherId));
    const general = org.agency ? org.agencyPublisherIds?.includes(publisherId) : offers.length > 0;
    if (general && org.generalGuidelineId) {
      result.push({org, id: org.id, name: org.name + (org.agency ? ' · Agency check' : ' · General review'),
        scope: org.agency ? 'Agency' : 'Company'});
    }
    if (!org.generalOnly) {
      for (const offer of offers) result.push({org, offer, id: offer.id, name: offer.name + ' · ' + org.name, scope: 'Offer'});
    }
  }
  return result;
}

export function simulate(data: Sandbox, publisherId: string, target: Destination, item: string, context?: Offer): PreviewReview {
  const category = (target.offer ?? context)?.vertical.trim().toLowerCase();
  const extras = !target.offer ? target.org.categoryRules ?? [] : [];
  const extra = extras.find(rule => category && rule.vertical.trim().toLowerCase() === category);
  const ids = [target.offer ? target.offer.guidelineId : target.org.generalGuidelineId];
  if (extra) ids.push(extra.guidelineId);
  const rules = ids.flatMap(id => {
    const set = data.sets.find(s => s.id === id && s.organizationId === target.org.id);
    return set ? [set.name + ' · v' + set.revision] : [];
  });
  const needsReview = rules.length !== ids.length || (!!extras.length && !category);
  return {id: crypto.randomUUID(), publisherId, target, item, rules,
    status: needsReview ? 'Needs clarification' : 'In review'};
}
