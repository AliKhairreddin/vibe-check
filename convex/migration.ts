import { ConvexError, getConvexSize, v, type Value } from 'convex/values';
import { internalMutation, internalQuery, mutation, query, type MutationCtx, type QueryCtx } from './_generated/server.js';
import { ensureRevision, publicProfile } from './offers.ts';
import { selectedVertical } from './verticals.ts';
import { settings } from './approvalState.ts';
import { activeMode } from './approvalTypes.ts';
import { snapshot } from './directory.ts';
import type { Directory, DirectoryPolicy } from '../shared/directory.ts';

// A workspace is the authorization boundary. Names and editable directory relationships
// must never decide which workspace's policies, publishers or integrations are used.
import { routes, destinations, routeById, allRoutes, binding, isOfferKey } from './offerRoutes.ts';
import { log } from './activity.ts';

const secret = {secret: v.string()};
function authorize(value: string) {
  if (!process.env.CONVEX_HTTP_SECRET || value !== process.env.CONVEX_HTTP_SECRET) throw new Error('Unauthorized');
}

function policyDoc(ctx: QueryCtx, id: string, revision: number) {
  return ctx.db.query('directoryGuidelineVersions').withIndex('by_guideline_revision',
    q => q.eq('guidelineId', id).eq('revision', revision)).unique();
}

function equalRules(a: DirectoryPolicy['internalOverrides'], b: DirectoryPolicy['internalOverrides']) {
  return a.length === b.length && a.every((r, i) => r.overrideId === b[i].overrideId &&
    r.title === b[i].title && r.enabled === b[i].enabled && r.guidance === b[i].guidance && r.rationale === b[i].rationale);
}

async function examine(ctx: QueryCtx, data: Directory, route: typeof routes[number], revision?: number) {
  const {id, clientId, verticalId, organizationId, vertical} = route;
  const get = (key: string) => data.entries.find(r => r.entry.id === key);
  const offer = get(id);
  const entry = offer?.entry.kind === 'offer' ? offer.entry : null;
  const guidelineId = entry?.guidelineId ?? '';
  const set = get(guidelineId);
  const guideline = set?.entry.kind === 'guideline' ? set.entry : null;
  const [base, current, history, approval, state, members] = await Promise.all([
    ctx.db.query('offerProfiles').withIndex('by_offer_id', q => q.eq('offerId', clientId)).unique(),
    selectedVertical(ctx, clientId, verticalId),
    ctx.db.query('directoryReleases').withIndex('by_offer_sequence', q => q.eq('offerId', id)).order('desc').take(20),
    settings(ctx, clientId),
    ctx.db.query('learningStates').withIndex('by_offer_id', q => q.eq('offerId', clientId)).unique(),
    ctx.db.query('publishers').withIndex('by_client_id', q => q.eq('clientId', clientId)).take(2001),
  ]);
  const learned = state?.enabled ? await ctx.db.query('learningVersions').withIndex('by_offer_id_and_version',
    q => q.eq('offerId', clientId).eq('version', state.version)).unique() : null;
  const target = revision ?? set?.revision ?? 0;
  const doc = guideline && guideline.organizationId === organizationId ? await policyDoc(ctx, guidelineId, target) : null;
  const owner = get(organizationId)?.entry;
  const managed = isOfferKey(id) ? await binding(ctx, id) : null;
  const publishers = members.filter(p=>!managed?.publisherIds || managed.publisherIds.includes(p.publisherId)).map(p => ({name: p.name, status: data.accounts.find(a => a.id === 'membership:' + p.publisherId)?.status,
    mode: managed?.approvalMode ?? (p.approvalMode ? activeMode(p.approvalMode) : approval.mode), override: !!p.approvalMode}));
  const partners = data.integrations.filter(i => !i.allowed.length || i.allowed.includes(clientId) || i.shared.includes(clientId))
    .map(i => ({name:i.name, status:i.status, keys:i.activeKeys, shared:i.shared.includes(clientId),
      allowed: !i.allowed.length || i.allowed.includes(clientId), scopes:i.scopes}));
  const previous = history[0];
  const version = current?.version ?? 0;
  const stale = !!previous && (previous.verticalVersion !== version || (!!current?.includeDefault && previous.baseVersion !== base?.version));
  const reasons: string[] = [];
  if (!entry) reasons.push('No linked offer');
  else if (entry.organizationId !== organizationId || entry.vertical !== vertical) reasons.push('Check workspace and category');
  if (!doc || !set?.revision || !offer?.revision) reasons.push('Missing saved guidelines or assignment');
  if (guideline?.source && guideline.source.vertical !== vertical) reasons.push('The assigned guidelines belong to a different category');
  if (!base || (!managed && !base.enabled) || !current?.enabled || current.includeDefault && !base.officialGuidelines.trim()) reasons.push('Review path inactive');
  if (guidelineId.startsWith('set:') && !guidelineId.startsWith('set:'+(managed?.categoryId ?? verticalId)+':')) reasons.push('Select guidelines for this category');
  if (doc && doc.policy.internalOverrides.length > 100) reasons.push('More than 100 internal rules');
  const learning = {enabled: !!state?.enabled, version: state?.version ?? 0,
    count: learned && learned.guidelineVersion === base?.version ? learned.lessons.length : 0};
  const stamp = JSON.stringify([id, offer?.revision, entry?.name, guidelineId, set?.revision, target, previous?.sequence,
    base?.version, version, approval.version, learning, members.map(p => [p.publisherId,p.status,p.approvalVersion]), partners]);
  const summary = {id, clientId, verticalId, name: entry?.name ?? vertical, confirmed: !!entry?.confirmed,
    company: owner?.kind === 'organization' ? owner.name : clientId, guidelineId, guideline: guideline?.name ?? '',
    revision: target, latest: set?.revision ?? 0, baseVersion: base?.version, verticalVersion: version,
    learning, approval: managed?.approvalMode ?? approval.mode, publishers, partners, stale, reasons, stamp,
    history: history.map(({_id, _creationTime, ...rest}) => rest)};
  if (!doc || !current?.enabled || !base || reasons.length) return {summary, inputs:null};
  const text = current.officialGuidelines.trim();
  const combined = [current.includeDefault ? base.officialGuidelines : '', text ? 'Vertical guidelines: ' + current.name + '\n' + text : ''].filter(Boolean).join('\n\n');
  const rules = [...(current.includeDefault ? base.internalOverrides : []), ...current.internalOverrides];
  const same = equalRules(rules, doc.policy.internalOverrides) &&
    (combined === doc.policy.officialGuidelines || (!current.includeDefault && text === doc.policy.officialGuidelines));
  // ACP's existing base is the Auto policy. Keep it editable and versioned
  // through the same API. HCP has a fully independent Home revision.
  const updateBase = id === 'offer:acp' && !version && !same;
  const proposedBase = updateBase ? {...base, ...doc.policy, version:base.version + 1} : base;
  const proposed = same || updateBase ? current : {clientId, verticalId, name: current.name, enabled: true, includeDefault:false, ...(managed ? {categoryId:managed.categoryId} : {}),
    ...doc.policy, version: version + 1, updatedAt: 0};
  if (getConvexSize(proposedBase) > 900000 || getConvexSize(proposed) > 900000 || proposed.officialGuidelines.length + proposed.name.length + 22 > 200000) {
    summary.reasons.push('Policy exceeds review size limit');
    return {summary, inputs:null};
  }
  return {summary, inputs:{base:publicProfile(base), proposedBase:publicProfile(proposedBase), current, proposed},
    base, proposedBase};
}

// Preview the three missing directory rows without a write. Commit them only
// with the complete, verified set of releases in the activation transaction.
async function plannedDirectory(ctx:QueryCtx) {
  const data = await snapshot(ctx);
  const names = new Map([['kissterra','Kissterra Home'], ['lead-economy','Lead Economy Home'],
    ['smart-financial','Smart Financial Home']]);
  for (const {id,clientId,organizationId,vertical} of routes) {
    const name = names.get(clientId);
    if (!name || !id.startsWith('home:') || data.entries.some(r => r.entry.id === id)) continue;
    const auto = data.entries.find(r => r.entry.id === 'offer:' + clientId)?.entry;
    if (auto?.kind !== 'offer' || auto.organizationId !== organizationId ||
        data.entries.some(({entry:e}) => e.kind === 'offer' && e.organizationId === organizationId &&
          (e.name.toLowerCase() === name.toLowerCase() || e.vertical === vertical))) throw new ConvexError('Source changed');
    data.entries.push({entry:{id,kind:'offer',name,organizationId,publisherIds:auto.publisherIds,
      guidelineId:'guideline:' + clientId + ':home-insurance',vertical,website:'',confirmed:false},revision:1});
  }
  if (data.entries.length > 2000) throw new ConvexError('Directory capacity reached');
  return data;
}

async function inspect(ctx: QueryCtx, id: string, revision?: number) {
  const route = await routeById(ctx,id);
  if (!route) throw new ConvexError('Unknown review route');
  const {summary, inputs} = await examine(ctx, await plannedDirectory(ctx), route, revision);
  return {summary, inputs};
}

const target = {id:v.string(), revision:v.optional(v.number())};
export const inspectRoute = internalQuery({args: target, handler: (ctx, args) => inspect(ctx, args.id, args.revision)});
export const details = query({args: {...secret, ...target}, handler: (ctx, args) => {
  authorize(args.secret);
  return inspect(ctx, args.id, args.revision);
}});
export const overview = query({args:secret, handler:async (ctx, args) => {
  authorize(args.secret);
  const data = await snapshot(ctx);
  const results = await Promise.all((await allRoutes(ctx)).map(r => examine(ctx, data, r)));
  return results.map(r => r.summary);
}});

// Only published labels are visible outside the owner dashboard.
export const labels = query({args: {...secret, clientId:v.optional(v.string())}, handler: async (ctx,args) => {
  authorize(args.secret);
  const labels = await destinations(ctx,args.clientId);
  return Promise.all(labels.map(async label => {
    const route = (await routeById(ctx,label.id))!;
    const owner = await ctx.db.query('directoryEntries').withIndex('by_entry',
      q => q.eq('entry.id',route.organizationId)).unique();
    const policy = await selectedVertical(ctx,route.clientId,route.verticalId);
    return {...label,...(policy && 'categoryId' in policy && policy.categoryId ? {categoryId:policy.categoryId} : {}),company:owner?.entry.kind === 'organization' ? owner.entry.name : '',enabled:!!policy?.enabled};
  }));
}});

const publication = v.object({id:v.string(), revision:v.number(), stamp:v.string(), comparison:v.any()});
type Publication = {id:string; revision:number; stamp:string; comparison:Value};

async function publish(ctx: MutationCtx, items: Publication[], initial: boolean) {
  const data = initial ? await plannedDirectory(ctx) : await snapshot(ctx);
  // Validate every binding before the first write. In particular ACP and HCP
  // must both be compared against the *same* pre-split shared base.
  const plans = await Promise.all(items.map(async item => {
    const route = await routeById(ctx,item.id);
    if (!route) throw new ConvexError('Unknown review route');
    const plan = await examine(ctx, data, route, item.revision);
    const {summary, inputs} = plan;
    if (!inputs || summary.reasons.length || summary.stamp !== item.stamp || (!!summary.history.length === initial) ||
        getConvexSize(item.comparison) > 30000 || !item.comparison || !summary.revision ||
        summary.revision !== summary.latest && !summary.history.some(r =>
          r.guidelineId === summary.guidelineId && r.revision === summary.revision)) {
      throw new ConvexError('Comparison expired');
    }
    if (initial) {
      const expected = route.clientId === 'acp' ? (route.id === 'directory:hcp' ? 'hcp' : 'acp') : route.clientId;
      const source = data.entries.find(r => r.entry.id === summary.guidelineId)?.entry;
      if (summary.guidelineId !== 'guideline:' + expected + ':' + route.verticalId ||
        source?.kind !== 'guideline' || source.source?.offerId !== route.clientId ||
        source.source.baseVersion !== inputs.base.version || source.source.verticalVersion !== inputs.current.version ||
        summary.revision !== (expected === 'acp' ? 2 : 1) ||
        (route.clientId !== 'acp' && inputs.proposed.version !== inputs.current.version) ||
        (route.clientId === 'acp' && summary.learning.count)) throw new ConvexError('Source changed');
    }
    return { ...plan, inputs, route, item };
  }));
  const now = Date.now();
  for (const plan of plans) {
    const {summary, inputs, base, proposedBase, item, route} = plan;
    const {id, clientId, guidelineId, revision, name} = summary;
    if (base && proposedBase && proposedBase.version !== base.version) {
      const home = plans.find(p => p.route.id === 'directory:hcp')?.inputs.proposed
        ?? await selectedVertical(ctx, 'acp', 'home-insurance');
      if (!home || home.includeDefault) throw new ConvexError('Home needs independent guidelines');
      await ensureRevision(ctx,base);
      const next = {...proposedBase,updatedAt:now};
      await ctx.db.patch(base._id,{officialGuidelines:next.officialGuidelines,internalOverrides:next.internalOverrides,
        updatedAt:now,version:next.version});
      await ensureRevision(ctx,next);
    }
    if (inputs.proposed.version !== inputs.current.version) {
      const next = {...inputs.proposed, updatedAt:now};
      const row = await ctx.db.query('advertiserVerticals').withIndex('by_client_and_vertical',
        q => q.eq('clientId', clientId).eq('verticalId', route.verticalId)).unique();
      if (row) await ctx.db.replace(row._id, next);
      else await ctx.db.insert('advertiserVerticals', next);
      await ctx.db.insert('advertiserVerticalRevisions', next);
    }
    const sequence = (summary.history[0]?.sequence ?? 0) + 1;
    const baseVersion = plans.find(p => p.route.clientId === clientId && p.route.id === 'offer:' + clientId)
      ?.inputs.proposedBase.version ?? inputs.proposedBase.version;
    await ctx.db.insert('directoryReleases',{offerId:id,name,sequence,guidelineId,revision,baseVersion,
      verticalVersion:inputs.proposed.version,comparison:item.comparison,publishedAt:now});
    await log(ctx,{actor:'Platform owner',source:'dashboard',advertiser:clientId,action:'Published offer guidelines',
      target:name + ' · ' + summary.guideline + ' v' + revision,status:200});
    if (initial && id.startsWith('home:')) {
      const row = data.entries.find(r => r.entry.id === id);
      if (!row || await ctx.db.query('directoryEntries').withIndex('by_entry',q => q.eq('entry.id',id)).unique())
        throw new ConvexError('Source changed');
      await ctx.db.insert('directoryEntries',{...row, updatedAt:now});
    }
    if (initial && id === 'directory:hcp') {
      const row = await ctx.db.query('directoryEntries').withIndex('by_entry', q => q.eq('entry.id',id)).unique();
      const acp = data.entries.find(r => r.entry.id === 'offer:acp')?.entry;
      if (row?.entry.kind !== 'offer' || acp?.kind !== 'offer' || row.entry.publisherIds.length) throw new ConvexError('Source changed');
      // Mirror the existing workspace relationships for the owner. Never create
      // publisher memberships or change partner or shared-review permissions.
      await ctx.db.patch(row._id,{entry:{...row.entry,publisherIds:acp.publisherIds},revision:row.revision+1,updatedAt:now});
    }
  }
  return {published:items.length};
}

export const activate = internalMutation({args:{items:v.array(publication)},handler:async (ctx,{items}) => {
  if (items.length !== routes.length || !routes.every(r => items.some(i => i.id === r.id))) {
    throw new ConvexError('Incomplete offer migration');
  }
  return publish(ctx,items,true);
}});

export const release = mutation({args:{...secret,item:publication},handler:(ctx,args) => {
  authorize(args.secret);
  return publish(ctx,[args.item],false);
}});
