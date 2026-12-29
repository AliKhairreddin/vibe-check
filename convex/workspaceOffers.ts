import { ConvexError, getConvexSize, v } from 'convex/values';
import { mutation, query, type QueryCtx, type MutationCtx } from './_generated/server.js';
import { authorize, log } from './activity.ts';
import { binding, bindings, destinations, latest, ownerId, routeById, isOfferKey } from './offerRoutes.ts';
import { validate, writeVersion } from './directory.ts';
import { VERTICAL_CATALOG, verticalLabel } from './verticalCatalog.ts';
import { selectedVertical } from './verticals.ts';
import { directoryPolicy, type DirectoryPolicy, type Guideline, type Offer } from '../shared/directory.ts';
import { ensureRevision } from './offers.ts';
import { activeMode } from './approvalTypes.ts';

const scope = { secret: v.string(), clientId: v.string() };
const choice = v.object({ id: v.string(), revision: v.number() });
const conflict = () => new ConvexError('Offer changed');
const getEntry = (ctx: QueryCtx, id: string) =>
  ctx.db
    .query('directoryEntries')
    .withIndex('by_entry', (q) => q.eq('entry.id', id))
    .unique();
const getPolicy = (ctx: QueryCtx, id: string, revision: number) =>
  ctx.db
    .query('directoryGuidelineVersions')
    .withIndex('by_guideline_revision', (q) => q.eq('guidelineId', id).eq('revision', revision))
    .unique();

// Private drafts in the owner directory are never available through an advertiser login.
// Only published versions and versions created by this workspace can be selected.
async function catalog(ctx: QueryCtx, clientId: string) {
  const [base, account, links, managed, publishers] = await Promise.all([
    ctx.db
      .query('offerProfiles')
      .withIndex('by_offer_id', (q) => q.eq('offerId', clientId))
      .unique(),
    ctx.db
      .query('advertiserAccounts')
      .withIndex('by_client_id', (q) => q.eq('clientId', clientId))
      .unique(),
    destinations(ctx, clientId),
    bindings(ctx, clientId),
    ctx.db
      .query('publishers')
      .withIndex('by_client_id', (q) => q.eq('clientId', clientId))
      .take(1000),
  ]);
  const organizationId = ownerId(clientId);
  const owner = (await getEntry(ctx, organizationId))?.entry;
  if (!base || (owner?.kind === 'organization' && owner.agency) || (account && account.status !== 'active'))
    throw new ConvexError('Workspace unavailable');
  const live = new Map<string, DirectoryPolicy>();
  const sets = new Map<string, { id: string; revision: number; name: string; categoryId: string }>();
  const offers = await Promise.all(
    links.map(async (link) => {
      const [item, release, policy] = await Promise.all([
        getEntry(ctx, link.id),
        latest(ctx, link.id),
        selectedVertical(ctx, clientId, link.verticalId),
      ]);
      if (item?.entry.kind !== 'offer' || item.entry.organizationId !== organizationId || !release || !policy)
        throw conflict();
      const custom = managed.find((r) => r.offerId === link.id);
      const categoryId = custom?.categoryId ?? link.verticalId;
      const doc = await getPolicy(ctx, release.guidelineId, release.revision);
      if (!doc) throw conflict();
      const changed =
        policy.version !== release.verticalVersion ||
        (policy.includeDefault && release.baseVersion !== base.version);
      const key = release.guidelineId + '@' + release.revision;
      if (!changed) sets.set(key, { id: doc.guidelineId, name: doc.name, revision: doc.revision, categoryId });
      // Direct saves on the existing Guidelines page have a newer effective policy
      // than the owner's last release. Only the current, enabled version is reusable.
      const currentId = 'current:' + link.id + ':' + base.version;
      if (changed && policy.enabled && (!policy.includeDefault || base.enabled)) {
        const id = currentId;
        const specific = policy.officialGuidelines.trim();
        const rules = [...(policy.includeDefault ? base.internalOverrides : []), ...policy.internalOverrides];
        if (rules.length <= 100 && new Set(rules.map((r) => r.overrideId)).size === rules.length) {
          live.set(id, {
            officialGuidelines: [
              policy.includeDefault ? base.officialGuidelines : '',
              specific ? 'Vertical guidelines: ' + policy.name + '\n' + specific : '',
            ]
              .filter(Boolean)
              .join('\n\n'),
            internalOverrides: rules,
          });
          sets.set(id, {
            id,
            name: link.name + ' · current rules',
            revision: policy.version || base.version,
            categoryId,
          });
        }
      }
      return {
        id: link.id,
        name: link.name,
        website: item.entry.website,
        categoryId,
        category: verticalLabel(categoryId),
        managed: !!custom,
        status: custom?.archived
          ? 'archived'
          : policy.enabled && (!policy.includeDefault || base.enabled)
            ? 'active'
            : 'paused',
        publisherIds: custom?.publisherIds,
        approval: custom?.approvalMode ?? 'inherit',
        // Never preview an older release as current after a direct policy edit.
        guidelineId: changed ? currentId : doc.guidelineId,
        guideline: changed ? link.name + ' · current rules' : doc.name,
        guidelineRevision: changed ? policy.version || base.version : doc.revision,
        changed,
        version: JSON.stringify([
          item.revision,
          release.sequence,
          policy.version,
          custom?.revision,
          base.version,
        ]),
      };
    }),
  );
  const owned = await ctx.db
    .query('workspaceGuidelines')
    .withIndex('by_client', (q) => q.eq('clientId', clientId))
    .take(2001);
  if (owned.length > 2000) throw new ConvexError('Directory capacity reached');
  for (const { guidelineId: id, revision, name, categoryId } of owned)
    sets.set(id + '@' + revision, { id, revision, name, categoryId });
  return {
    offers,
    live,
    guidelines: [...sets.values()],
    publishers: publishers
      .filter((p) => p.status !== 'suspended')
      .map((p) => ({ id: p.publisherId, name: p.name })),
    base,
    organizationId,
    account,
    publishersRaw: publishers,
  };
}

export const list = query({
  args: scope,
  handler: async (ctx, args) => {
    authorize(args.secret);
    const { offers, guidelines, publishers } = await catalog(ctx, args.clientId);
    return { offers, guidelines, publishers };
  },
});

export const read = query({
  args: { ...scope, selection: choice },
  handler: async (ctx, args) => {
    authorize(args.secret);
    const { id, revision } = args.selection;
    const { guidelines, live } = await catalog(ctx, args.clientId);
    if (!guidelines.some((g) => g.id === id && g.revision === revision))
      throw new ConvexError('Guideline unavailable');
    return live.get(id) ?? (await getPolicy(ctx, id, revision))?.policy;
  },
});

async function createSet(
  ctx: MutationCtx,
  clientId: string,
  categoryId: string,
  name: string,
  policy: DirectoryPolicy,
) {
  const id = 'set:' + categoryId + ':' + crypto.randomUUID();
  const entry: Guideline = { id, kind: 'guideline', organizationId: ownerId(clientId), name: name.trim() };
  if (!entry.name || entry.name.length > 160 || /[\u0000-\u001f]/.test(entry.name))
    throw new ConvexError('Invalid guideline name');
  await writeVersion(ctx, entry, 1, policy);
  await ctx.db.insert('directoryEntries', { entry, revision: 1, updatedAt: Date.now() });
  await ctx.db.insert('workspaceGuidelines', {
    clientId,
    categoryId,
    guidelineId: id,
    revision: 1,
    name: entry.name,
  });
  return { id, revision: 1 };
}

const input = {
  ...scope,
  actor: v.string(),
  id: v.optional(v.string()),
  version: v.optional(v.string()),
  name: v.string(),
  categoryId: v.string(),
  website: v.string(),
  status: v.union(v.literal('active'), v.literal('paused'), v.literal('archived')),
  publisherIds: v.optional(v.array(v.string())),
  approval: v.union(v.literal('inherit'), v.literal('manual'), v.literal('balanced'), v.literal('automatic')),
  selection: v.optional(choice),
  newSet: v.optional(v.object({ name: v.string(), policy: directoryPolicy })),
};

export const save = mutation({
  args: input,
  handler: async (ctx, args) => {
    authorize(args.secret);
    const { clientId, categoryId, actor, status } = args;
    if (!VERTICAL_CATALOG.some(([id]) => id === categoryId)) throw new ConvexError('Unknown category');
    const data = await catalog(ctx, clientId);
    const { base, organizationId } = data;
    const old = args.id ? data.offers.find((o) => o.id === args.id) : undefined;
    if (args.id !== undefined && (!old || old.version !== args.version || old.categoryId !== categoryId))
      throw conflict();
    const id = old?.id ?? 'custom-offer-' + crypto.randomUUID().replaceAll('-', '');
    const legacy = old && !old.managed;
    if (!legacy && !isOfferKey(id)) throw conflict();
    if (
      legacy &&
      (args.name !== old.name ||
        args.website !== old.website ||
        status !== old.status ||
        args.publisherIds ||
        args.approval !== 'inherit' ||
        status !== 'active')
    )
      throw conflict();
    const name = args.name.trim();
    const stored = await ctx.db.query('directoryEntries').take(2001);
    if (stored.length + Number(!old) + Number(!!args.newSet) >= 2000)
      throw new ConvexError('Directory capacity reached');
    const records = stored.map(({ entry, revision }) => ({ entry, revision }));
    if (
      records.some(
        ({ entry: e }) =>
          e.kind === 'offer' &&
          e.id !== id &&
          e.organizationId === organizationId &&
          e.name.toLowerCase() === name.toLowerCase(),
      )
    )
      throw new ConvexError('Duplicate offer name');
    if (!stored.some((r) => r.entry.id === organizationId)) {
      if (!data.account) throw new ConvexError('Workspace unavailable');
      const owner = {
        entry: { kind: 'organization' as const, id: organizationId, name: data.account.name, contact: '' },
        revision: 1,
      };
      await ctx.db.insert('directoryEntries', { ...owner, updatedAt: Date.now() });
      records.push(owner);
    }
    const members = args.publisherIds;
    if (
      members &&
      (!members.length ||
        new Set(members).size !== members.length ||
        members.some((p) => !data.publishers.some((r) => r.id === p)))
    )
      throw new ConvexError('Invalid publishers');
    const selected = data.publishersRaw.filter((p) => !members || members.includes(p.publisherId));
    const organizations = [
      ...new Set(
        selected.map((p) => {
          const account = stored.find((r) => r.entry.id === 'membership:' + p.publisherId)?.entry;
          return (
            (account?.kind === 'account' && account.organizationId) ||
            (p.organizationId ? 'company:' + p.organizationId : 'publisher:' + p.publisherId)
          );
        }),
      ),
    ];
    // Directory links are descriptive. Only workspace membership IDs grant submission access.
    const previous = old ? await getEntry(ctx, id) : null;
    const release = old ? await latest(ctx, id) : null;
    const row =
      old && !legacy
        ? await ctx.db
            .query('advertiserVerticals')
            .withIndex('by_client_and_vertical', (q) => q.eq('clientId', clientId).eq('verticalId', id))
            .unique()
        : null;
    if (old && ((!row && !legacy) || !release || previous?.entry.kind !== 'offer')) throw conflict();
    if (args.newSet && args.selection) throw new ConvexError('Guideline unavailable');
    let set = args.selection;
    if (args.newSet) {
      const title = args.newSet.name.trim();
      if (
        records.some(
          ({ entry: e }) =>
            e.kind === 'guideline' &&
            e.organizationId === organizationId &&
            e.name.toLowerCase() === title.toLowerCase(),
        )
      )
        throw new ConvexError('Duplicate guideline name');
      if (args.newSet.policy.internalOverrides.length > 100) throw new ConvexError('Invalid guideline content');
      set = await createSet(ctx, clientId, categoryId, title, args.newSet.policy);
    } else if (
      set &&
      !data.guidelines.some(
        (g) => g.id === set!.id && g.revision === set!.revision && g.categoryId === categoryId,
      )
    ) {
      throw new ConvexError('Guideline unavailable');
    }
    if (set && data.live.has(set.id)) {
      const source = data.guidelines.find((g) => g.id === set!.id)!;
      const names = new Set(
        records.flatMap(({ entry: e }) =>
          e.kind === 'guideline' && e.organizationId === organizationId ? [e.name.toLowerCase()] : [],
        ),
      );
      const label = source.name.slice(0, 144);
      let title = label;
      for (let i = 2; names.has(title.toLowerCase()); i++) title = label + ' (' + i + ')';
      set = await createSet(ctx, clientId, categoryId, title, data.live.get(set.id)!);
    }
    if (!set && !row) throw new ConvexError('Guideline unavailable');
    const reassign =
      !!set && (set.id !== release?.guidelineId || set.revision !== release.revision || old?.changed);
    if (reassign && previous?.entry.kind === 'offer' && previous.entry.guidelineId !== release?.guidelineId)
      throw new ConvexError('Pending assignment');
    const doc = set && (await getPolicy(ctx, set.id, set.revision));
    const policy = doc?.policy ?? row;
    if (!policy?.officialGuidelines.trim()) throw new ConvexError('Guideline unavailable');
    const now = Date.now();
    if (legacy) {
      // Reassignment is explicit. Preserve the stable workspace ID, original access,
      // API defaults, and the special separation between the ACP base and HCP.
      if (!set || !release || !reassign || previous?.entry.kind !== 'offer') throw conflict();
      const original = await selectedVertical(ctx, clientId, categoryId);
      if (!original?.enabled) throw conflict();
      let baseVersion = base.version;
      let verticalVersion = original.version;
      const contents = {
        officialGuidelines: policy.officialGuidelines,
        internalOverrides: policy.internalOverrides,
      };
      if (id === 'offer:acp') {
        const home = await selectedVertical(ctx, clientId, 'home-insurance');
        if (!home || home.includeDefault || original.version) throw conflict();
        const update = { ...contents, version: ++baseVersion, updatedAt: now };
        if (getConvexSize({ ...base, ...update }) > 900000) throw new ConvexError('Guideline too large');
        await ensureRevision(ctx, base);
        await ctx.db.patch(base._id, update);
        await ensureRevision(ctx, { ...base, ...update });
      } else {
        const saved = await ctx.db
          .query('advertiserVerticals')
          .withIndex('by_client_and_vertical', (q) => q.eq('clientId', clientId).eq('verticalId', categoryId))
          .unique();
        const value = {
          clientId,
          verticalId: categoryId,
          name: original.name,
          includeDefault: false,
          ...contents,
          enabled: true,
          version: ++verticalVersion,
          updatedAt: now,
        };
        if (
          !saved ||
          value.officialGuidelines.length + original.name.length + 22 > 200000 ||
          getConvexSize(value) > 900000
        )
          throw new ConvexError('Guideline too large');
        await ctx.db.replace(saved._id, value);
        await ctx.db.insert('advertiserVerticalRevisions', value);
      }
      await ctx.db.patch(previous._id, {
        entry: { ...previous.entry, guidelineId: set.id },
        revision: previous.revision + 1,
        updatedAt: now,
      });
      await ctx.db.insert('directoryReleases', {
        offerId: id,
        name,
        sequence: release.sequence + 1,
        guidelineId: set.id,
        revision: set.revision,
        baseVersion,
        verticalVersion,
        publishedAt: now,
        comparison: { advertiser: true },
      });
      await log(ctx, {
        actor,
        advertiser: clientId,
        source: 'dashboard',
        action: 'Assigned offer guidelines',
        target: name,
        status: 200,
      });
      return { id, name, status };
    }
    const entry: Offer = {
      id,
      kind: 'offer',
      name,
      organizationId,
      website: args.website.trim(),
      vertical: verticalLabel(categoryId),
      confirmed: true,
      publisherIds: organizations,
      guidelineId: reassign
        ? set!.id
        : previous?.entry.kind === 'offer'
          ? previous.entry.guidelineId
          : undefined,
    };
    // Live publishers may only have virtual directory rows until the next owner edit.
    validate({ ...entry, guidelineId: undefined, publisherIds: [] }, records);
    const record = { entry, revision: (previous?.revision ?? 0) + 1, updatedAt: now };
    if (previous) await ctx.db.replace(previous._id, record);
    else await ctx.db.insert('directoryEntries', record);
    const prior = old ? await binding(ctx, id) : null;
    const link = {
      clientId,
      offerId: id,
      categoryId,
      archived: status === 'archived',
      publisherIds: members,
      approvalMode: args.approval === 'inherit' ? undefined : activeMode(args.approval),
      revision: (prior?.revision ?? 0) + 1,
    };
    if (prior) await ctx.db.replace(prior._id, link);
    else await ctx.db.insert('workspaceOffers', link);
    if (row && !reassign && row.enabled === (status === 'active')) {
      await log(ctx, {
        actor,
        advertiser: clientId,
        source: 'dashboard',
        action: 'Updated offer',
        target: name,
        status: 200,
      });
      return { id, name, status };
    }
    const version = (row?.version ?? 0) + 1;
    const value = {
      clientId,
      verticalId: id,
      categoryId,
      name: verticalLabel(categoryId),
      enabled: status === 'active',
      includeDefault: false,
      officialGuidelines: policy.officialGuidelines,
      internalOverrides: policy.internalOverrides,
      version,
      updatedAt: now,
    };
    if (getConvexSize(value) > 900000) throw new ConvexError('Guideline too large');
    if (row) await ctx.db.replace(row._id, value);
    else await ctx.db.insert('advertiserVerticals', value);
    await ctx.db.insert('advertiserVerticalRevisions', value);
    await ctx.db.insert('directoryReleases', {
      offerId: id,
      name,
      sequence: (release?.sequence ?? 0) + 1,
      guidelineId: reassign ? set!.id : release!.guidelineId,
      revision: reassign ? set!.revision : release!.revision,
      baseVersion: base.version,
      verticalVersion: version,
      publishedAt: now,
      comparison: { advertiser: true },
    });
    await log(ctx, {
      actor,
      advertiser: clientId,
      source: 'dashboard',
      action: old ? 'Updated offer' : 'Created offer',
      target: name,
      status: 200,
    });
    return { id, name, status };
  },
});

// Resolve one explicit key without loading unrelated policies or changing the default API catalog.
export const resolve = query({
  args: { secret: v.string(), id: v.string() },
  handler: async (ctx, args) => {
    authorize(args.secret);
    const route = await routeById(ctx, args.id);
    return route && isOfferKey(args.id) ? { clientId: route.clientId } : null;
  },
});
