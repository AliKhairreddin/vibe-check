import { v, type Infer } from 'convex/values';
import { internalMutation, mutation, query, type MutationCtx } from './_generated/server.js';
import { activity } from './approvalTypes.ts';

const event = v.object(activity);
export function authorize(secret: string) {
  if (!process.env.CONVEX_HTTP_SECRET || secret !== process.env.CONVEX_HTTP_SECRET) throw new Error('Unauthorized');
}

export async function log(ctx: MutationCtx, row: Infer<typeof event>) {
  await ctx.db.insert('activityEvents', row);
}

export const record = mutation({
  args: { secret: v.string(), events: v.array(event) }, returns: v.null(),
  handler: async (ctx, args) => {
    authorize(args.secret);
    if (args.events.length > 30) throw new Error('Too many events');
    for (const row of args.events) await log(ctx, row);
    return null;
  },
});

export const list = query({
  args: { secret: v.string(), advertiser: v.optional(v.string()), publisher: v.optional(v.string()),
    start: v.number(), end: v.number(), cursor: v.optional(v.string()) }, returns: v.any(),
  handler: async (ctx, { secret, advertiser, publisher, start, end, cursor }) => {
    authorize(secret);
    const events = ctx.db.query('activityEvents');
    const filtered = advertiser && publisher
      ? events.withIndex('by_advertiser_publisher', q => q.eq('advertiser', advertiser).eq('publisher', publisher).gte('_creationTime', start).lt('_creationTime', end))
      : advertiser ? events.withIndex('by_advertiser', q => q.eq('advertiser', advertiser).gte('_creationTime', start).lt('_creationTime', end))
      : publisher ? events.withIndex('by_publisher', q => q.eq('publisher', publisher).gte('_creationTime', start).lt('_creationTime', end))
      : events.withIndex('by_creation_time', q => q.gte('_creationTime', start).lt('_creationTime', end));
    const page = await filtered.order('desc').paginate({ cursor: cursor ?? null, numItems: 50 });
    const offers = await ctx.db.query('offerProfiles').take(100);
    const teams = await ctx.db.query('publishers').take(500);
    return { events: page.page, cursor: page.isDone ? null : page.continueCursor,
      advertisers: offers.map(row => ({ id: row.offerId, name: row.displayName })),
      publishers: teams.map(row => ({ id: row.publisherId, name: row.name, advertiser: row.clientId })) };
  },
});

export const expire = internalMutation({
  args: {}, returns: v.null(), handler: async ctx => {
    const rows = await ctx.db.query('activityEvents').withIndex('by_creation_time',
      q => q.lt('_creationTime', Date.now() - 365 * 86400000)).take(1000);
    for (const row of rows) await ctx.db.delete(row._id);
    return null;
  },
});
