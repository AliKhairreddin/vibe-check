import { binding, isOfferKey } from './offerRoutes.ts';
import { activeMode } from './approvalTypes.ts';
import type { Doc } from './_generated/dataModel';
import type { MutationCtx, QueryCtx } from './_generated/server.js';
import { log } from './activity.ts';

export async function settings(ctx: QueryCtx, offerId: string) {
  const row = await ctx.db.query('approvalSettings').withIndex('by_offer', q => q.eq('offerId', offerId)).unique()
    ?? { offerId, version: 0, mode: offerId === 'kissterra' ? 'automatic' as const : 'manual' as const, webhookPartner: undefined, webhookKey: undefined };
  return { ...row, mode: activeMode(row.mode) };
}

// The submission owns the creative, even when an admin releases a mixed batch.
// Publisher and advertiser revisions are independent version sequences.
export async function releaseSettings(ctx: QueryCtx, offerId: string, jobId: string) {
  const stat=await ctx.db.query('reviewOfferStats').withIndex('by_job_id_and_offer_id',
    q=>q.eq('jobId',jobId).eq('offerId',offerId)).unique();
  if(stat?.vertical && isOfferKey(stat.vertical)){
    const offer=await binding(ctx,stat.vertical);
    if(offer?.clientId===offerId && offer.approvalMode)
      return {mode:activeMode(offer.approvalMode),settingsVersion:offer.revision,settingsPublisherId:undefined};
  }
  const submission = await ctx.db.query('publisherSubmissions').withIndex('by_client_id_and_job_id',
    q => q.eq('clientId', offerId).eq('jobId', jobId)).unique();
  if (submission) {
    const publisher = await ctx.db.query('publishers').withIndex('by_publisher_id',
      q => q.eq('publisherId', submission.publisherId)).unique();
    if (publisher?.clientId === offerId && publisher.approvalMode) {
      return { mode: activeMode(publisher.approvalMode), settingsVersion: publisher.approvalVersion ?? 0,
        settingsPublisherId: publisher.publisherId };
    }
  }
  const config = await settings(ctx, offerId);
  return { mode: config.mode, settingsVersion: config.version, settingsPublisherId: undefined };
}

export function checkFor(ctx: QueryCtx, jobId: string, offerId: string) {
  return ctx.db.query('approvalChecks').withIndex('by_job_offer', q => q.eq('jobId', jobId).eq('offerId', offerId)).unique();
}

// All release verifiers share one provider account, including workers on
// different shards. A 429 must not spend the next creative's attempt.
const cooldownKey = 'approvalProviderCooldown';
function cooldown(ctx: QueryCtx) {
  return ctx.db.query('maintenanceState').withIndex('by_key', q => q.eq('key', cooldownKey)).unique();
}

export async function nextCheck(ctx: QueryCtx, now: number) {
  const due = await ctx.db.query('approvalChecks').withIndex('by_due', q => q.gt('due', 0).lte('due', now)).first();
  if (!due || ((await cooldown(ctx))?.resumeAt ?? 0) > now) return null;
  return due;
}

export async function pauseChecks(ctx: MutationCtx, now: number, resumeAt: number) {
  const prior = await cooldown(ctx);
  if (prior) {
    if ((prior.resumeAt ?? 0) < resumeAt) await ctx.db.patch(prior._id, { updatedAt: now, resumeAt });
  } else {
    await ctx.db.insert('maintenanceState', { key: cooldownKey, complete: false, updatedAt: now, resumeAt });
  }
}

export function publicCheck(row: Doc<'approvalChecks'> | null, compact = false) {
  if (!row) return undefined;
  const { state, mode, message, baseVersion, verticalVersion, second, tie, decision, updatedAt } = row;
  if (compact) return { state, mode, decision, message: message?.slice(0, 280) };
  return { state, mode, message, baseVersion, verticalVersion, second, tie, decision, updatedAt };
}

export async function enqueueCheck(ctx: MutationCtx, stat: Doc<'reviewOfferStats'>, actor: string, now: number) {
  const { jobId, offerId } = stat;
  const config = await releaseSettings(ctx, offerId, jobId);
  await log(ctx, { advertiser: offerId, publisher: stat.publisherId ?? undefined, actor, target: jobId,
    source: actor.startsWith('partner:') ? 'api' : 'dashboard', action: 'Released creative', status: 200 });
  if (config.mode === 'manual' || await checkFor(ctx, jobId, offerId)) return;
  await ctx.db.insert('approvalChecks', { jobId, offerId, state: 'queued', ...config,
    attempts: 0, due: now, updatedAt: now });
}

export async function manualOverride(ctx: MutationCtx, jobId: string, offerId: string) {
  const row = await checkFor(ctx, jobId, offerId);
  if (row) await ctx.db.patch(row._id, { state: 'overridden', token: undefined, due: undefined, updatedAt: Date.now() });
}

export async function authorizedWebhook(ctx: QueryCtx, offerId: string, partnerId: string, keyId: string) {
  const partner = await ctx.db.query('apiPartners').withIndex('by_partner_id', q => q.eq('partnerId', partnerId)).unique();
  const key = await ctx.db.query('apiKeys').withIndex('by_key_id', q => q.eq('keyId', keyId)).unique();
  return partner?.status === 'active' && partner.sharedReviewOfferIds?.includes(offerId)
    && key?.partnerId === partnerId && key.status === 'active' && key.scopes.includes('advertiser:manage:' + offerId)
    && (!key.expiresAt || key.expiresAt > Date.now()) && partner.webhookSigningSecret && partner.webhookUrl;
}

export async function notifyDecision(ctx: MutationCtx, jobId: string, offerId: string, decision: string, automated: boolean) {
  const config = await settings(ctx, offerId);
  const link = await ctx.db.query('apiReviewLinks').withIndex('by_job_id', q => q.eq('jobId', jobId)).unique();
  const destinations = new Set<string>();
  if (link?.status === 'complete' && (!link.requestedOfferId || link.requestedOfferId === offerId)) {
    const partner = await ctx.db.query('apiPartners').withIndex('by_partner_id', q => q.eq('partnerId', link.partnerId)).unique();
    if (partner?.status === 'active' && partner.webhookSigningSecret && partner.webhookUrl
      && (!partner.allowedOfferIds.length || partner.allowedOfferIds.includes(offerId))) destinations.add(link.partnerId);
  }
  if (config.webhookPartner && config.webhookKey && await authorizedWebhook(ctx, offerId, config.webhookPartner, config.webhookKey)) destinations.add(config.webhookPartner);
  for (const partnerId of destinations) {
    const now = Date.now();
    const deliveryId = 'evt_' + crypto.randomUUID().replace(/-/g, '');
    const eventType = 'approval.updated';
    const payload = { type: eventType, event_id: deliveryId, created_at: new Date(now).toISOString(),
      data: { review_id: jobId, offer_id: offerId, decision, automated } };
    await ctx.db.insert('apiWebhookDeliveries', { partnerId, deliveryId, eventType, jobId, payload,
      attempts: 0, status: 'pending', nextAttemptAt: now, createdAt: now, updatedAt: now });
  }
}
