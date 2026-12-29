import { ConvexError, v } from 'convex/values';
import { internalMutation, mutation, query, type QueryCtx } from './_generated/server.js';
import { directoryEntry, type Directory, type Entry } from '../shared/directory.ts';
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
async function snapshot(ctx: QueryCtx): Promise<Directory> {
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
  if (records.size > limit) throw new ConvexError('Directory capacity reached');
  return {entries: Array.from(records.values()), accounts, liveOffers, integrations};
}

export const list = query({
  args: {secret: v.string()},
  handler: async (ctx, {secret}) => {
    authorize(secret);
    return snapshot(ctx);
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

function validate(entry: Entry, records: Directory['entries']): Entry {
  const kinds = new Map(records.map(({entry}) => [entry.id, entry.kind]));
  if (entry.kind === 'organization') {
    return {...entry, name: field(entry.name, 160, true), contact: field(entry.contact, 160)};
  }
  if (entry.organizationId && kinds.get(entry.organizationId) !== 'organization') {
    throw new ConvexError('Unknown directory relationship');
  }
  if (entry.kind === 'account') return entry;
  const links = entry.kind === 'offer' ? entry.publisherIds : entry.offerIds;
  const kind = entry.kind === 'offer' ? 'organization' : 'offer';
  if (new Set(links).size !== links.length || links.some(id => kinds.get(id) !== kind)) {
    throw new ConvexError('Unknown directory relationship');
  }
  if (entry.kind === 'integration') return entry;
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

export const save = mutation({
  args: {secret: v.string(), entry: directoryEntry, revision: v.number()},
  handler: async (ctx, args) => {
    authorize(args.secret);
    const data = await snapshot(ctx);
    const current = data.entries.find(row => row.entry.id === args.entry.id);
    if (!args.entry.id) {
      if (!['offer', 'organization'].includes(args.entry.kind) || args.revision !== 0) throw new ConvexError('Invalid directory field');
      if (data.entries.length >= 2000) throw new ConvexError('Directory capacity reached');
    } else if (current?.entry.kind !== args.entry.kind || current.revision !== args.revision) {
      throw new ConvexError('Directory record changed');
    }
    const entry = validate({...args.entry, id: args.entry.id || 'draft:' + crypto.randomUUID()}, data.entries);
    const row = await ctx.db.query('directoryEntries').withIndex('by_entry', q => q.eq('entry.id', entry.id)).unique();
    const record = {entry, revision: args.revision + 1, updatedAt: Date.now()};
    if (row) await ctx.db.patch(row._id, record);
    else await ctx.db.insert('directoryEntries', record);
    return {entry, revision: record.revision};
  },
});
