import { verticalLabel } from './verticalCatalog.ts';
import type { Doc } from './_generated/dataModel';
import type { QueryCtx } from './_generated/server.js';

// Stable IDs are the bridge to existing grants, API integrations and history.
// Neither an editable name nor a directory relationship grants access.
export const workspaces = ['acp', 'kissterra', 'lead-economy', 'smart-financial'];
export const routes = workspaces.flatMap((clientId) =>
  [false, true].map((home) => ({
    id: home ? (clientId === 'acp' ? 'directory:hcp' : 'home:' + clientId) : 'offer:' + clientId,
    clientId,
    verticalId: home ? 'home-insurance' : 'auto-insurance',
    vertical: home ? 'Home Insurance' : 'Auto Insurance',
    organizationId: clientId === 'acp' ? 'company:digital-nudge' : 'advertiser:' + clientId,
  })),
);

export const isOfferKey = (key: string) => /^custom-offer-[a-f0-9]{32}$/.test(key);
export const ownerId = (clientId: string) =>
  clientId === 'acp' ? 'company:digital-nudge' : 'advertiser:' + clientId;

export function binding(ctx: QueryCtx, id: string) {
  return ctx.db
    .query('workspaceOffers')
    .withIndex('by_offer', (q) => q.eq('offerId', id))
    .unique();
}

export async function canSubmit(ctx: QueryCtx, clientId: string, key: string, publisherId: string) {
  if (!isOfferKey(key)) return true;
  const item = await binding(ctx, key);
  return (
    item?.clientId === clientId &&
    !item.archived &&
    (!item.publisherIds || item.publisherIds.includes(publisherId))
  );
}

export function routeFor(row: Doc<'workspaceOffers'>) {
  return {
    id: row.offerId,
    clientId: row.clientId,
    verticalId: row.offerId,
    vertical: verticalLabel(row.categoryId),
    organizationId: ownerId(row.clientId),
  };
}

export async function routeById(ctx: QueryCtx, id: string) {
  if (!isOfferKey(id)) return routes.find((r) => r.id === id);
  const item = await binding(ctx, id);
  return item ? routeFor(item) : undefined;
}

export async function bindings(ctx: QueryCtx, clientId?: string) {
  const rows = clientId
    ? await ctx.db
        .query('workspaceOffers')
        .withIndex('by_client', (q) => q.eq('clientId', clientId))
        .take(2001)
    : await ctx.db.query('workspaceOffers').take(2001);
  if (rows.length > 2000) throw new Error('Offer directory is too large.');
  return rows;
}

export async function allRoutes(ctx: QueryCtx, clientId?: string) {
  return [
    ...routes.filter((r) => !clientId || r.clientId === clientId),
    ...(await bindings(ctx, clientId)).map(routeFor),
  ];
}

export function latest(ctx: QueryCtx, offerId: string) {
  return ctx.db
    .query('directoryReleases')
    .withIndex('by_offer_sequence', (q) => q.eq('offerId', offerId))
    .order('desc')
    .first();
}

export async function destinations(ctx: QueryCtx, clientId?: string) {
  const results = await Promise.all(
    (await allRoutes(ctx, clientId)).map(async (route) => {
      const release = await latest(ctx, route.id);
      if (!release) return null;
      const row = await ctx.db
        .query('directoryEntries')
        .withIndex('by_entry', (q) => q.eq('entry.id', route.id))
        .unique();
      const name =
        row?.entry.kind === 'offer' &&
        row.entry.organizationId === route.organizationId &&
        row.entry.vertical === route.vertical
          ? row.entry.name
          : release.name;
      return { id: route.id, clientId: route.clientId, verticalId: route.verticalId, name };
    }),
  );
  return results.filter((r) => r !== null);
}
