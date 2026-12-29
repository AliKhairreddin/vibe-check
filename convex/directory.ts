import { destinations, latest, routeById } from './offerRoutes.ts';
import { ConvexError, getConvexSize, v } from 'convex/values';
import { internalMutation, mutation, query, type MutationCtx, type QueryCtx } from './_generated/server.js';
import { directoryEntry, directoryPolicy, type Directory, type DirectoryPolicy, type Entry, type Guideline } from '../shared/directory.ts';
import { LEGACY_WORKSPACES } from './billingPolicy.ts';

const legacy = new Map([
  ['acp', ['Digital Nudge', '', 'Auto Coverage Pro']],
  ['kissterra', ['Kissterra', 'Oren Even', 'QuoteScan']],
  ['lead-economy', ['Lead Economy', 'Lilia and Alyssa', 'Coverage Professor']],
  ['smart-financial', ['Smart Financial', 'Brittany Belezos', 'SmartFinancial']],
]);

function authorize(secret: string) {
  if (!process.env.CONVEX_HTTP_SECRET || secret !== process.env.CONVEX_HTTP_SECRET) throw new Error('Unauthorized');
}

function accountStatus(row: { status: string; inviteExpiresAt?: number }) {
  return row.status === 'invited' && row.inviteExpiresAt !== undefined && row.inviteExpiresAt <= Date.now()
    ? 'invite expired' : row.status;
}

// Build a safe projection for the owner. Never write to the operational tables,
// or infer a shared identity from an account's display name.
export async function snapshot(ctx: QueryCtx): Promise<Directory> {
  const limit = 2000;
  const [saved, profiles, advertisers, publishers, partners, keys, billing] = await Promise.all([
    ctx.db.query('directoryEntries').take(limit + 1),
    ctx.db.query('offerProfiles').take(limit + 1),
    ctx.db.query('advertiserAccounts').take(limit + 1),
    ctx.db.query('publishers').take(limit + 1),
    ctx.db.query('apiPartners').take(limit + 1),
    ctx.db.query('apiKeys').take(limit + 1),
    ctx.db.query('billingWorkspaces').take(limit + 1),
  ]);
  if ([saved, profiles, advertisers, publishers, partners, keys, billing].some(rows => rows.length > limit)) {
    throw new ConvexError('Directory capacity reached');
  }
  const records = new Map<string, Directory['entries'][number]>();
  for (const { entry, revision } of saved) records.set(entry.id, { entry, revision });
  function include(entry: Entry) {
    if (!records.has(entry.id)) records.set(entry.id, {entry, revision: 0});
  }
  const accounts: Directory['accounts'] = [];
  const liveOffers: Directory['liveOffers'] = [];
  const integrations: Directory['integrations'] = [];
  const owners = new Map<string, string>();
  const members = new Map<string, Set<string>>();
  const access = new Map(billing.map(row => [row.clientId, row.accessMode]));
  for (const code of LEGACY_WORKSPACES) {
    const [name, contact] = legacy.get(code)!;
    const id = code === 'acp' ? 'company:digital-nudge' : 'advertiser:' + code;
    include({kind: 'organization', id, name, contact});
    owners.set(code, id);
    const accountId = 'login:' + code;
    include({kind: 'account', id: accountId, organizationId: id});
    accounts.push({id: accountId, offerId: 'offer:' + code, name: code === 'acp' ? 'Auto Coverage Pro' : name,
      role: 'Advertiser', status: 'legacy portal', access: 'grandfathered'});
  }
  for (const row of advertisers) {
    const id = 'advertiser:' + row.clientId;
    include({kind: 'organization', id, name: row.name, contact: row.contactName ?? ''});
    owners.set(row.clientId, id);
    const accountId = 'login:' + row.clientId;
    include({kind: 'account', id: accountId, organizationId: id});
    accounts.push({id: accountId, name: row.name, role: 'Advertiser', offerId: 'offer:' + row.clientId,
      status: accountStatus(row), access: access.get(row.clientId) ?? 'unknown'});
  }
  for (const row of publishers) {
    const id = row.organizationId ? 'company:' + row.organizationId : 'publisher:' + row.publisherId;
    include({kind: 'organization', id, name: row.name, contact: ''});
    const accountId = 'membership:' + row.publisherId;
    include({kind: 'account', id: accountId, organizationId: id});
    accounts.push({id: accountId, name: row.name, role: 'Publisher', offerId: 'offer:' + row.clientId,
      status: accountStatus(row), access: row.organizationId ? 'organization login' : 'publisher login'});
    const linked = records.get(accountId)?.entry;
    const group = members.get(row.clientId) ?? new Set<string>();
    if (linked?.kind === 'account' && linked.organizationId) group.add(linked.organizationId);
    members.set(row.clientId, group);
  }
  for (const profile of profiles) {
    const code = profile.offerId;
    const id = 'offer:' + code;
    const defaults = legacy.get(code);
    liveOffers.push({id, code, name: profile.displayName, enabled: profile.enabled});
    include({kind: 'offer', id, name: defaults?.[2] ?? profile.displayName, organizationId: owners.get(code) ?? '',
      vertical: defaults ? 'Auto Insurance' : '', website: '', confirmed: code === 'acp',
      publisherIds: Array.from(members.get(code) ?? [])});
  }
  for (const partner of partners) {
    const id = 'api:' + partner.partnerId;
    const active = keys.filter(k => k.partnerId === partner.partnerId && k.status === 'active'
      && (k.expiresAt === undefined || k.expiresAt > Date.now()));
    const allowed = partner.allowedOfferIds;
    const shared = partner.sharedReviewOfferIds ?? [];
    integrations.push({id, name: partner.name, status: partner.status, testing: partner.accountType === 'testing',
      allowed, shared, activeKeys: active.length, scopes: [...new Set(active.flatMap(k => k.scopes))].sort()});
    const codes = new Set([...allowed, ...shared]);
    include({kind: 'integration', id, organizationId: '', offerIds: liveOffers
      .filter(o => !allowed.length || codes.has(o.code)).map(o => o.id)});
  }
  // Retain legacy portal IDs in live configuration, outside the business offer list.
  if (records.size > limit) throw new ConvexError('Directory capacity reached');
  const placeholders = new Set<string>();
  for (const {entry} of records.values()) {
    if (entry.kind === 'offer' && entry.workspaceOnly) {
      placeholders.add(entry.id);
      records.delete(entry.id);
    }
  }
  for (const row of records.values()) {
    const entry = row.entry;
    if (entry.kind === 'integration') {
      row.entry = {...entry, offerIds: entry.offerIds.filter(id => !placeholders.has(id))};
    }
  }
  return {entries: Array.from(records.values()), accounts, liveOffers, integrations};
}

export const list = query({
  args: {secret: v.string()},
  handler: async (ctx, {secret}) => {
    authorize(secret);
    return {...await snapshot(ctx), published:await destinations(ctx)};
  },
});

// Safe to repeat. New source records are also visible without running a migration.
export const initialize = internalMutation({
  args: {},
  handler: async ctx => {
    const data = await snapshot(ctx);
    const pending = data.entries.filter(row => !row.revision);
    for (const {entry} of pending) {
      await ctx.db.insert('directoryEntries', {entry, revision: 1, updatedAt: Date.now()});
    }
    return pending.length;
  },
});

function field(value: string, limit: number, required = false) {
  const clean = value.trim();
  if ((required && !clean) || clean.length > limit || /[\u0000-\u001f\u007f]/.test(clean)) {
    throw new ConvexError('Invalid directory field');
  }
  return clean;
}

export function validate(entry: Entry, records: Directory['entries']): Entry {
  const kinds = new Map(records.map(({entry}) => [entry.id, entry.kind]));
  if (entry.kind === 'organization') {
    const categories = entry.categoryRules ?? [];
    const general = entry.generalGuidelineId;
    const categoryNames = categories.map(r => field(r.vertical, 100, true).toLowerCase());
    if (((categories.length || entry.generalOnly) && !general) || categories.length > 120 ||
        new Set(categoryNames).size !== categories.length || categories.some(r => r.guidelineId === general)) {
      throw new ConvexError('Invalid category rules');
    }
    const library = new Set(records.filter(r => r.entry.kind === 'guideline' && r.entry.organizationId === entry.id)
      .map(r => r.entry.id));
    if ((general && !library.has(general)) || categories.some(r => !library.has(r.guidelineId))) {
      throw new ConvexError('Invalid guideline owner');
    }
    const ids = entry.agencyPublisherIds ?? [];
    if ((!entry.agency && ids.length) || new Set(ids).size !== ids.length ||
        ids.some(id => id === entry.id || kinds.get(id) !== 'organization')) {
      throw new ConvexError('Unknown directory relationship');
    }
    return {...entry, name: field(entry.name, 160, true), contact: field(entry.contact, 160)};
  }
  if (entry.organizationId && kinds.get(entry.organizationId) !== 'organization') {
    throw new ConvexError('Unknown directory relationship');
  }
  if (entry.kind === 'account') return entry;
  if (entry.kind === 'guideline') {
    const name = field(entry.name, 160, true);
    const previous = records.find(row => row.entry.id === entry.id)?.entry;
    if (!entry.organizationId || (previous?.kind === 'guideline' && previous.organizationId !== entry.organizationId)) {
      throw new ConvexError('Invalid guideline owner');
    }
    if (records.some(({entry: e}) => e.kind === 'guideline' && e.id !== entry.id &&
      e.organizationId === entry.organizationId && e.name.toLowerCase() === name.toLowerCase())) {
      throw new ConvexError('Duplicate guideline name');
    }
    return {kind: 'guideline', id: entry.id, name, organizationId: entry.organizationId,
      ...(previous?.kind === 'guideline' && previous.source ? {source: previous.source} : {})};
  }
  const links = entry.kind === 'offer' ? entry.publisherIds : entry.offerIds;
  const kind = entry.kind === 'offer' ? 'organization' : 'offer';
  if (new Set(links).size !== links.length || links.some(id => kinds.get(id) !== kind)) {
    throw new ConvexError('Unknown directory relationship');
  }
  if (entry.kind === 'integration') return entry;
  if (entry.workspaceOnly !== undefined) throw new ConvexError('Invalid directory field');
  if (entry.guidelineId) {
    const set = records.find(row => row.entry.id === entry.guidelineId)?.entry;
    if (set?.kind !== 'guideline' || set.organizationId !== entry.organizationId) {
      throw new ConvexError('Invalid guideline owner');
    }
  }
  const website = field(entry.website, 2048);
  if (website) {
    try {
      const url = new URL(website);
      if (!/^https?:\/\//i.test(website) || !url.hostname || url.username || url.password) throw new Error();
    } catch {
      throw new ConvexError('Invalid website');
    }
  }
  if (entry.confirmed && (!entry.organizationId || !entry.vertical.trim())) {
    throw new ConvexError('Confirmed offers need an owner and vertical');
  }
  return {...entry, name: field(entry.name, 160, true), website, vertical: field(entry.vertical, 100)};
}

export const guideline = query({
  args: {secret: v.string(), id: v.string(), revision: v.number()},
  handler: async (ctx, {secret, id, revision}) => {
    authorize(secret);
    const result = await ctx.db.query('directoryGuidelineVersions')
      .withIndex('by_guideline_revision', q => q.eq('guidelineId', id).eq('revision', revision)).unique();
    if (!result) throw new ConvexError('Directory record changed');
    return {name: result.name, revision, updatedAt: result.updatedAt, policy: result.policy};
  },
});

export async function writeVersion(ctx: MutationCtx, entry: Guideline, revision: number, policy: DirectoryPolicy) {
  const { officialGuidelines, internalOverrides: rules } = policy;
  if (!officialGuidelines.trim() || officialGuidelines.length > 200000 || rules.length > 200 ||
    new Set(rules.map(r => r.overrideId)).size !== rules.length || rules.some(r =>
      !r.overrideId || r.overrideId.length > 80 || !r.title.trim() || r.title.length > 160 ||
      !r.guidance.trim() || r.guidance.length > 10000 || r.rationale.length > 5000)) {
    throw new ConvexError('Invalid guideline content');
  }
  const version = {guidelineId: entry.id, name: entry.name, revision, policy, updatedAt: Date.now()};
  if (getConvexSize(version) > 900000) throw new ConvexError('Guideline too large');
  await ctx.db.insert('directoryGuidelineVersions', version);
}

export const save = mutation({
  args: {secret: v.string(), entry: directoryEntry, revision: v.number(),
    policy: v.optional(directoryPolicy), expectedOfferIds: v.optional(v.array(v.string())),
    assignmentChanges: v.optional(v.array(v.object({id: v.string(), revision: v.number(), assign: v.boolean()})))},
  handler: async (ctx, args) => {
    authorize(args.secret);
    const data = await snapshot(ctx);
    const current = data.entries.find(row => row.entry.id === args.entry.id);
    if (!args.entry.id) {
      if (!['offer', 'organization', 'guideline'].includes(args.entry.kind) || args.revision !== 0) throw new ConvexError('Invalid directory field');
      if (data.entries.length >= 2000 || (data.entries.length >= 1999 &&
        (await ctx.db.query('directoryEntries').take(2000)).length >= 2000)) throw new ConvexError('Directory capacity reached');
    } else if (current?.entry.kind !== args.entry.kind || current.revision !== args.revision) {
      throw new ConvexError('Directory record changed');
    }
    const input = {...args.entry, id: args.entry.id || 'draft:' + crypto.randomUUID()};
    // Older admin tabs must not silently erase new relationships.
    if (input.kind === 'offer' && current?.entry.kind === 'offer' && input.guidelineId === undefined && current.entry.guidelineId) {
      input.guidelineId = current.entry.guidelineId;
    }
    if (input.kind === 'organization' && current?.entry.kind === 'organization' && input.agency === undefined && current.entry.agency) {
      input.agency = true;
      input.agencyPublisherIds = current.entry.agencyPublisherIds ?? [];
    }
    if (input.kind === 'organization' && current?.entry.kind === 'organization' && input.generalGuidelineId === undefined &&
        current.entry.generalGuidelineId) throw new ConvexError('Directory record changed');
    const entry = validate(input, data.entries);
    if (entry.kind === 'offer' && await latest(ctx,entry.id)) {
      const route = await routeById(ctx,entry.id);
      if (entry.vertical !== route?.vertical || entry.organizationId !== route.organizationId)
        throw new ConvexError('Connected offer');
      if (data.entries.some(r => r.entry.kind === 'offer' && r.entry.id !== entry.id &&
          r.entry.organizationId === entry.organizationId && r.entry.name.toLowerCase() === entry.name.toLowerCase()))
        throw new ConvexError('Duplicate offer name');
    }
    if (entry.kind === 'guideline') {
      if (!args.policy) throw new ConvexError('Invalid guideline content');
      const linked = data.entries.filter(r => r.entry.kind === 'offer' && r.entry.guidelineId === entry.id).map(r => r.entry.id);
      if (JSON.stringify(linked.sort()) !== JSON.stringify((args.expectedOfferIds ?? []).sort())) {
        throw new ConvexError('Directory record changed');
      }
      const seen = new Set<string>();
      for (const change of args.assignmentChanges ?? []) {
        const offer = data.entries.find(r => r.entry.id === change.id);
        if (!offer || offer.entry.kind !== 'offer' || offer.entry.organizationId !== entry.organizationId ||
          (!change.assign && offer.entry.guidelineId !== entry.id) || seen.has(change.id)) {
          throw new ConvexError('Invalid guideline owner');
        }
        seen.add(change.id);
        if (offer.revision !== change.revision) throw new ConvexError('Directory record changed');
        const existing = await ctx.db.query('directoryEntries').withIndex('by_entry', q => q.eq('entry.id', change.id)).unique();
        const updated = {entry: {...offer.entry, guidelineId: change.assign ? entry.id : ''},
          revision: offer.revision + 1, updatedAt: Date.now()};
        if (existing) await ctx.db.patch(existing._id, updated);
        else await ctx.db.insert('directoryEntries', updated);
      }
      await writeVersion(ctx, entry, args.revision + 1, args.policy);
    } else if (args.policy || args.expectedOfferIds || args.assignmentChanges) throw new ConvexError('Invalid directory field');
    const row = await ctx.db.query('directoryEntries').withIndex('by_entry', q => q.eq('entry.id', entry.id)).unique();
    const record = {entry, revision: args.revision + 1, updatedAt: Date.now()};
    if (row) await ctx.db.patch(row._id, record);
    else await ctx.db.insert('directoryEntries', record);
    return {entry, revision: record.revision};
  },
});

// One-time, repeatable copy of known workspaces. The review engine never reads these records.
export const initializeLibrary = internalMutation({
  args: {},
  handler: async ctx => {
    const saved = await ctx.db.query('directoryEntries').take(2001);
    const records = new Map(saved.map(row => [row.entry.id, row]));
    const nudge = 'company:digital-nudge';
    if (records.get(nudge)?.entry.kind !== 'organization') throw new Error('Initialize the directory first.');
    let writes = 0;
    async function put(entry: Entry) {
      const previous = records.get(entry.id);
      const record = {entry, revision: (previous?.revision ?? 0) + 1, updatedAt: Date.now()};
      if (previous) await ctx.db.patch(previous._id, record);
      else await ctx.db.insert('directoryEntries', record);
      writes++;
    }
    const home = 'directory:hcp';
    if (!records.has(home)) {
      if (saved.some(({entry: e}) => e.kind === 'offer' && e.organizationId === nudge &&
        ['hcp', 'home coverage pro'].includes(e.name.trim().toLowerCase()))) {
        throw new Error('Reconcile the existing Home Coverage Pro record before importing.');
      }
      await put({id: home, kind: 'offer', organizationId: nudge, publisherIds: [], website: '',
        name: 'Home Coverage Pro', vertical: 'Home Insurance', confirmed: true});
    }
    const agency = records.get('advertiser:rezono')?.entry;
    const placeholder = records.get('offer:rezono')?.entry;
    if (agency?.kind === 'organization' && agency.agency === undefined) {
      await put({...agency, agency: true, agencyPublisherIds: []});
      const profile = await ctx.db.query('offerProfiles').withIndex('by_offer_id', q => q.eq('offerId', 'rezono')).unique();
      if (profile && !profile.enabled && !profile.officialGuidelines.trim() && !profile.internalOverrides.length &&
        placeholder?.kind === 'offer' && placeholder.organizationId === agency.id && !placeholder.confirmed &&
        placeholder.name === 'Rezono' && !placeholder.website && !placeholder.vertical &&
        !placeholder.publisherIds.length && !placeholder.guidelineId) {
        await put({...placeholder, workspaceOnly: true, organizationId: ''});
      }
    }

    for (const [code, [company]] of legacy) {
      const offer = records.get('offer:' + code)?.entry;
      const organizationId = code === 'acp' ? nudge : 'advertiser:' + code;
      if (offer?.kind !== 'offer' || offer.organizationId !== organizationId) continue;
      const base = await ctx.db.query('offerProfiles').withIndex('by_offer_id', q => q.eq('offerId', code)).unique();
      if (!base) continue;
      for (const category of ['Auto', 'Home']) {
        const verticalId = category.toLowerCase() + '-insurance';
        const id = 'guideline:' + code + ':' + verticalId;
        if (records.has(id)) continue;
        const scoped = await ctx.db.query('advertiserVerticals').withIndex('by_client_and_vertical',
          q => q.eq('clientId', code).eq('verticalId', verticalId)).unique();
        // No implicit Home fallback. HCP needs an independently confirmed policy.
        if (scoped ? !scoped.enabled : category !== 'Auto') continue;
        const includeDefault = scoped?.includeDefault ?? true;
        if (includeDefault && (!base.enabled || !base.officialGuidelines.trim())) continue;
        const text = scoped?.officialGuidelines.trim();
        const policy = {
          officialGuidelines: [includeDefault ? base.officialGuidelines : '', text ? 'Vertical guidelines: ' + scoped!.name + '\n' + text : '']
            .filter(Boolean).join('\n\n'),
          internalOverrides: [...(includeDefault ? base.internalOverrides : []), ...(scoped?.internalOverrides ?? [])],
        };
        const name = code === 'acp' && category === 'Auto' ? 'ACP Guidelines' : company + ' · ' + category;
        if (saved.some(r => r.entry.kind === 'guideline' && r.entry.organizationId === organizationId &&
          r.entry.name.toLowerCase() === name.toLowerCase())) throw new Error('Reconcile duplicate guideline name before importing.');
        const guideline: Guideline = {id, kind: 'guideline', name, organizationId,
          source: {offerId: code, vertical: category + ' Insurance', verticalVersion: scoped?.version ?? 0,
            ...(includeDefault ? {baseVersion: base.version} : {})}};
        await writeVersion(ctx, guideline, 1, policy);
        await put(guideline);
        if (category === 'Auto' && offer.vertical === 'Auto Insurance' && offer.guidelineId === undefined) {
          await put({...offer, guidelineId: id});
        }
      }
    }
    if ((await ctx.db.query('directoryEntries').take(2001)).length > 2000) throw new ConvexError('Directory capacity reached');
    return writes;
  },
});

// Split only the reviewed directory copy. Keep the combined document in ACP v1.
function coveragePolicy(original: DirectoryPolicy, home: boolean): DirectoryPolicy {
  function replaceOnce(text: string, from: string, to: string) {
    if (text.split(from).length !== 2) throw new Error('Coverage source changed. Review before splitting.');
    return text.replace(from, to);
  }
  const sections = original.officialGuidelines.split('\n### ');
  if (sections.length !== 4 || !sections[1].startsWith('Auto\n') || !sections[2].startsWith('Home/Renters\n')
      || !sections[3].startsWith('Health\n')) throw new Error('Unexpected coverage sections.');
  const shared = home ? replaceOnce(sections[0], 'driving record or claims history', 'claims history') : sections[0];
  const section = home ? replaceOnce(sections[2], 'Home/Renters\n', 'Home\n') : sections[1];
  const officialGuidelines = shared + '\n### ' + section.trimEnd();
  const modified = new Set<string>();
  const internalOverrides = original.internalOverrides.map(rule => {
    let {guidance} = rule;
    if (rule.overrideId === 'audience-and-fear-imagery') {
      guidance = replaceOnce(guidance, 'car-crash and house-fire imagery', home ? 'house-fire imagery' : 'car-crash imagery');
    } else if (home && rule.overrideId === 'savings-discounts-and-pricing') {
      // No Home amounts or discount caps were confirmed in the mixed source.
      const start = 'Direct and guaranteed rate/savings/qualification language';
      if (!guidance.includes('The auto-rate floor is $19/month.') || !guidance.includes(start)) {
        throw new Error('Review the pricing rule before splitting.');
      }
      guidance = '“You’ll get $X back in your pocket” requires an approved claim and must not be personalized by name or geography. '
        + guidance.slice(guidance.indexOf(start));
    } else if (home && rule.overrideId === 'rate-disclaimer-sync') {
      guidance = replaceOnce(guidance, '“Average expenditure $89/month” (or equivalent)', 'an average expenditure disclosure');
    } else if (home && rule.overrideId === 'testimonials-email-sms-domain') {
      guidance = replaceOnce(guidance, ' Do not use “AutoCoverage Pro” directly in creatives; white-label variants are allowed.', '');
    } else return rule;
    modified.add(rule.overrideId);
    return {...rule, guidance};
  });
  if (modified.size !== (home ? 4 : 1)) throw new Error('Unexpected coverage rules.');
  return {officialGuidelines, internalOverrides};
}

export const splitCoverage = internalMutation({
  args: {},
  handler: async ctx => {
    const directory = await ctx.db.query('directoryEntries').take(2001);
    const records = new Map(directory.map(row => [row.entry.id, row]));
    const company = 'company:digital-nudge';
    const auto = records.get('offer:acp')?.entry;
    const home = records.get('directory:hcp');
    const acp = records.get('guideline:acp:auto-insurance');
    const id = 'guideline:hcp:home-insurance';
    if (records.has(id)) return {changed: false};
    if (directory.length >= 2000) throw new ConvexError('Directory capacity reached');
    if (auto?.kind !== 'offer' || auto.organizationId !== company || auto.vertical !== 'Auto Insurance' ||
        home?.entry.kind !== 'offer' || home.entry.organizationId !== company || home.entry.vertical !== 'Home Insurance' ||
        home.entry.guidelineId || acp?.entry.kind !== 'guideline' || acp.entry.organizationId !== company ||
        acp.entry.source?.offerId !== 'acp' || acp.entry.source.verticalVersion !== 0 || acp.revision !== 1 ||
        auto.guidelineId !== acp.entry.id || directory.some(({entry}) =>
          (entry.kind === 'offer' && entry.id !== auto.id && entry.guidelineId === auto.guidelineId) ||
          (entry.kind === 'organization' && (entry.generalGuidelineId === auto.guidelineId ||
            entry.categoryRules?.some(r => r.guidelineId === auto.guidelineId))) ||
          (entry.kind === 'guideline' && entry.organizationId === company && entry.name.toLowerCase() === 'hcp guidelines'))) {
      throw new Error('Coverage assignments or rules changed. Reconcile them first.');
    }
    const original = await ctx.db.query('directoryGuidelineVersions').withIndex('by_guideline_revision',
      q => q.eq('guidelineId', acp.entry.id).eq('revision', 1)).unique();
    if (!original) throw new Error('Missing original coverage policy.');
    const hcp: Guideline = {id, name: 'HCP Guidelines', kind: 'guideline', organizationId: company,
      source: {...acp.entry.source, vertical: 'Home Insurance'}};
    const updatedAt = Date.now();
    await writeVersion(ctx, acp.entry, 2, coveragePolicy(original.policy, false));
    await writeVersion(ctx, hcp, 1, coveragePolicy(original.policy, true));
    await ctx.db.patch(acp._id, {revision: 2, updatedAt});
    await ctx.db.insert('directoryEntries', {entry: hcp, revision: 1, updatedAt});
    await ctx.db.patch(home._id, {entry: {...home.entry, guidelineId: id}, revision: home.revision + 1, updatedAt});
    return {changed: true, autoRevision: 2, homeRevision: 1};
  },
});
