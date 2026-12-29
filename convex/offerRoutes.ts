import type { QueryCtx } from './_generated/server.js';

// Stable IDs are the bridge to existing grants, API integrations and history.
// Neither an editable name nor a directory relationship grants access.
export const workspaces = ['acp', 'kissterra', 'lead-economy', 'smart-financial'];
export const routes = workspaces.flatMap(clientId => [false, true].map(home => ({
  id: home ? (clientId === 'acp' ? 'directory:hcp' : 'home:' + clientId) : 'offer:' + clientId,
  clientId, verticalId: home ? 'home-insurance' : 'auto-insurance', vertical: home ? 'Home Insurance' : 'Auto Insurance',
  organizationId: clientId === 'acp' ? 'company:digital-nudge' : 'advertiser:' + clientId,
})));

export function latest(ctx: QueryCtx, offerId: string) {
  return ctx.db.query('directoryReleases').withIndex('by_offer_sequence', q => q.eq('offerId', offerId)).order('desc').first();
}

export async function destinations(ctx: QueryCtx, clientId?: string) {
  const results = await Promise.all(routes.filter(r => !clientId || r.clientId === clientId).map(async route => {
    const release = await latest(ctx, route.id);
    if (!release) return null;
    const row = await ctx.db.query('directoryEntries').withIndex('by_entry', q => q.eq('entry.id',route.id)).unique();
    const name = row?.entry.kind === 'offer' && row.entry.organizationId === route.organizationId &&
      row.entry.vertical === route.vertical ? row.entry.name : release.name;
    return {id: route.id, clientId:route.clientId, verticalId: route.verticalId, name};
  }));
  return results.filter(r => r !== null);
}
