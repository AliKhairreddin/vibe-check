import { MAX_BATCH_ITEMS } from "../shared/reviewLimits.ts";
import { enqueueCheck, publicCheck, checkFor } from './approvalState.ts';
import { ConvexError, v } from "convex/values";
import { internalMutation, mutation, query, type MutationCtx, type QueryCtx } from "./_generated/server.js";
import type { Doc } from "./_generated/dataModel";
import { advertiserDecisionFields, publicResultStatus } from "./apiPartners.ts";
import { decisionFields, recordAdvertiserDecision } from "./clientReviews.ts";
import { syncReviewOfferStats } from "./reviews.ts";
import { queueReleaseNotifications } from './telegramMilestones.ts';
import { canSubmit } from './offerRoutes.ts';
import { selectedVertical } from './verticals.ts';
import { requireBillingAccess } from './billing.ts';

const scopeArgs = {
  secret: v.string(),
  clientId: v.optional(v.string()),
  publisherId: v.optional(v.string()),
};
const targetArgs = { jobIds: v.optional(v.array(v.string())), batchId: v.optional(v.string()) };
type Scope = { secret: string; clientId?: string; publisherId?: string };
type Target = { jobIds?: string[]; batchId?: string };

function authorize(args: Scope) {
  if (!process.env.CONVEX_HTTP_SECRET || args.secret !== process.env.CONVEX_HTTP_SECRET) throw new Error("Unauthorized");
  if (Boolean(args.publisherId) !== Boolean(args.clientId)) throw new Error("Invalid publisher scope");
}

// Replaced attempts still share the batch ID. Count active rows only, and
// never release a partial selection if the history exceeds the hydration bound.
export async function batchReleaseReviews(ctx: QueryCtx, batchId: string) {
  const rows = await ctx.db.query("reviews").withIndex("by_batch_id", q => q.eq("batchId", batchId)).take(1001);
  if (rows.length > 1000) return null;
  const reviews = rows.filter(review => review.deletedAt === undefined && review.status !== "failed");
  return reviews.length > MAX_BATCH_ITEMS ? null : reviews;
}

async function selection(ctx: QueryCtx, args: Scope & Target) {
  authorize(args);
  if (Boolean(args.batchId) === Boolean(args.jobIds?.length)) throw new Error("Select creatives or a batch");
  const ids = [...new Set(args.jobIds ?? [])];
  if (ids.length > MAX_BATCH_ITEMS) throw new Error(`Select up to ${MAX_BATCH_ITEMS} creatives`);
  let reviews: Doc<"reviews">[];
  if (args.batchId) {
    const batch = await ctx.db.query("reviewBatches").withIndex("by_batch_id", q => q.eq("batchId", args.batchId!)).unique();
    if (!batch) throw new Error("Batch unavailable");
    if (batch.items.length < batch.expectedCount || batch.items.some(item => !["complete", "failed", "upload_failed"].includes(item.status))) {
      throw new Error("Wait for the batch to finish processing before release");
    }
    const rows = await batchReleaseReviews(ctx, args.batchId);
    if (!rows) throw new ConvexError("Batch unavailable");
    reviews = rows;
  } else {
    const rows = await Promise.all(ids.map(jobId => ctx.db.query("reviews").withIndex("by_job_id", q => q.eq("jobId", jobId)).unique()));
    if (rows.some(row => !row || row.deletedAt !== undefined)) throw new ConvexError("Creative unavailable");
    reviews = rows as Doc<"reviews">[];
  }
  if (!reviews.length || reviews.length > MAX_BATCH_ITEMS) throw new Error(`Select between 1 and ${MAX_BATCH_ITEMS} completed creatives`);
  for (const review of reviews) {
    if (review.status !== "complete" || !review.reportReady) throw new ConvexError("Only completed creatives can be released");
    if (args.publisherId) {
      const owner = await ctx.db.query("publisherSubmissions")
        .withIndex("by_client_id_and_job_id", q => q.eq("clientId", args.clientId!).eq("jobId", review.jobId)).unique();
      if (owner?.publisherId !== args.publisherId) throw new ConvexError("Creative unavailable");
    }
  }
  const stats = await Promise.all(reviews.map(review => ctx.db.query("reviewOfferStats")
    .withIndex("by_job_id", q => q.eq("jobId", review.jobId)).take(20)));
  const eligible = stats.map((rows, index) => rows.filter(row => row.deletedAt === undefined && row.status === "complete" && row.resultStatus && (!args.clientId || row.offerId === args.clientId) && !reviews[index].blockedReleaseOfferIds?.includes(row.offerId)));
  return { reviews, eligible };
}

export const getSelection = query({
  args: { ...scopeArgs, ...targetArgs },
  returns: v.object({
    job_ids: v.array(v.string()),
    offers: v.array(v.object({ offer_id: v.string(), offer_name: v.string(), total: v.number(), pending: v.number() })),
  }),
  handler: async (ctx, args) => {
    const { reviews, eligible } = await selection(ctx, args);
    const offers = [];
    for (const offerId of [...new Set(eligible.flatMap(rows => rows.map(row => row.offerId)))].sort()) {
      const profile = await ctx.db.query("offerProfiles").withIndex("by_offer_id", q => q.eq("offerId", offerId)).unique();
      const matching = eligible.flatMap(rows => rows.filter(row => row.offerId === offerId));
      offers.push({ offer_id: offerId, offer_name: profile?.displayName ?? offerId, total: matching.length, pending: matching.filter(row => row.withheld).length });
    }
    return { job_ids: reviews.map(review => review.jobId), offers };
  },
});

export const release = mutation({
  args: { ...scopeArgs, jobIds: v.array(v.string()), offerIds: v.array(v.string()), confirmed: v.boolean(), releasedBy: v.string() },
  returns: v.object({ released: v.number(), offer_ids: v.array(v.string()) }),
  handler: releaseCreatives,
});

async function releaseCreatives(ctx: MutationCtx, args: Scope & {
  jobIds: string[]; offerIds: string[]; confirmed: boolean; releasedBy: string;
}) {
  const { reviews, eligible } = await selection(ctx, args);
  if (!args.confirmed) throw new Error("Confirm the release before continuing");
  const offerIds = [...new Set(args.offerIds)];
  if (!offerIds.length || offerIds.some(id => !eligible.some(rows => rows.some(row => row.offerId === id)))) {
    throw new ConvexError("Choose offers that were evaluated for these creatives");
  }
  let released = 0;
  const notifications: { jobId: string; batchId?: string; offerIds: string[] }[] = [];
  const now = Date.now();
  for (const [index, review] of reviews.entries()) {
    const additions = eligible[index].filter(row => row.withheld && offerIds.includes(row.offerId)).map(row => row.offerId);
    if (!additions.length) continue;
    await recordRelease(ctx, review, eligible[index].filter(stat => additions.includes(stat.offerId)),
      args.publisherId ? 'publisher:' + args.publisherId : args.releasedBy, now);
    notifications.push({ jobId: review.jobId, batchId: review.batchId, offerIds: additions });
    released += additions.length;
  }
  await queueReleaseNotifications(ctx, notifications);
  return { released, offer_ids: offerIds };
}

async function recordRelease(ctx: MutationCtx, review: Doc<'reviews'>, stats: Doc<'reviewOfferStats'>[],
  releasedBy: string, now: number) {
  const additions = stats.map(stat => stat.offerId);
  const releasedOfferIds = [...new Set([...(review.releasedOfferIds ?? review.offerIds ?? []), ...additions])];
  await ctx.db.patch(review._id, { releasedOfferIds, releasedAt: review.releasedAt ?? now, updatedAt: now });
  for (const stat of stats) {
    await ctx.db.patch(stat._id, { withheld: undefined, updatedAt: now });
    await enqueueCheck(ctx, stat, releasedBy, now);
  }
  await ctx.db.insert('reviewReleaseEvents', { jobId: review.jobId, offerIds: additions, releasedBy, createdAt: now });
}

// One explicit review/advertiser pair per selection. Never expand a job list into
// all its possible recipients, or include newly completed jobs after confirmation.
export const releasePublisherResults = mutation({
  args: {
    secret: v.string(), confirmed: v.boolean(),
    groups: v.array(v.object({
      clientId: v.string(), publisherId: v.string(),
      email: v.optional(v.object({ emailId: v.string(), version: v.number() })),
      items: v.array(v.object({
        jobId: v.string(), vertical: v.string(), version: v.number(),
        result: v.union(v.literal('green'), v.literal('yellow'), v.literal('red')),
      })),
    })),
  },
  returns: v.object({ released: v.array(v.string()), skipped: v.array(v.string()) }),
  handler: async (ctx, args) => {
    authorize({secret: args.secret});
    if (!args.confirmed) throw new ConvexError('Confirm the release before continuing');
    const jobs = args.groups.flatMap(group => group.items.map(item => item.jobId));
    if (!jobs.length || jobs.length > MAX_BATCH_ITEMS || new Set(jobs).size !== jobs.length ||
        args.groups.some(group => !group.items.length) ||
        new Set(args.groups.map(group => group.clientId)).size !== args.groups.length)
      throw new ConvexError('Invalid release selection');
    const now = Date.now();
    const released: string[] = [], skipped: string[] = [];
    const notifications: { jobId: string; batchId?: string; offerIds: string[] }[] = [];
    let organization: string | undefined;
    for (const {clientId, publisherId, items, email} of args.groups) {
      const firstRelease = released.length;
      const member = await ctx.db.query('publishers').withIndex('by_publisher_id', q => q.eq('publisherId', publisherId)).unique();
      if (!clientId || !publisherId || !member || member.status !== 'active' || member.clientId !== clientId ||
          (args.groups.length > 1 && (!member.organizationId || (organization && organization !== member.organizationId))))
        throw new ConvexError('Publisher access changed. Refresh your offers and try again.');
      organization = member.organizationId;
      await requireBillingAccess(ctx, clientId);
      const active = new Map<string, boolean>();
      for (const item of items) {
        const {jobId, vertical} = item;
        const owner = await ctx.db.query('publisherSubmissions').withIndex('by_client_id_and_job_id',
          q => q.eq('clientId', clientId).eq('jobId', jobId)).unique();
        if (owner && (owner.publisherId !== publisherId || !owner.countsTowardUsage))
          throw new ConvexError('Creative unavailable');
        const stat = await ctx.db.query('reviewOfferStats').withIndex('by_job_id_and_offer_id',
          q => q.eq('jobId', jobId).eq('offerId', clientId)).unique();
        const color = stat?.resultStatus === 'amber' || stat?.resultStatus === 'orange' ? 'yellow' : stat?.resultStatus;
        if (!owner || !stat?.withheld || stat.status !== 'complete' || stat.deletedAt !== undefined ||
            stat.publisherId !== publisherId || stat.updatedAt !== item.version || color !== item.result ||
            stat.vertical !== vertical) {
          skipped.push(jobId);
          continue;
        }
        if (!active.has(vertical)) active.set(vertical, await canSubmit(ctx, clientId, vertical, publisherId) &&
          !!(await selectedVertical(ctx, clientId, vertical))?.enabled);
        const review = await ctx.db.query('reviews').withIndex('by_job_id', q => q.eq('jobId', jobId)).unique();
        if (!active.get(vertical) || !review || review.deletedAt !== undefined || !review.reportReady ||
            review.status !== 'complete' || review.blockedReleaseOfferIds?.includes(clientId) ||
            !review.releasedOfferIds || review.releasedOfferIds.includes(clientId) ||
            !review.offerIds?.includes(clientId) || review.vertical && review.vertical !== vertical) {
          skipped.push(jobId);
          continue;
        }
        await recordRelease(ctx, review, [stat], 'publisher:' + publisherId, now);
        notifications.push({jobId, batchId: review.batchId, offerIds: [clientId]});
        released.push(jobId);
      }
      if (email && released.length > firstRelease) {
        // The recipient snapshot and exact new releases are committed together.
        // Large selections append to the same server-generated draft across chunks.
        const prefs = await ctx.db.query('publisherEmailSettings').withIndex('by_publisher_client',
          q => q.eq('publisherId',publisherId).eq('clientId',clientId)).unique();
        if (!prefs?.enabled || !prefs.to.length || prefs.version !== email.version)
          throw new ConvexError('Recipients changed. Reload before continuing.');
        const draft = await ctx.db.query('releaseEmails').withIndex('by_email_id',q => q.eq('emailId',email.emailId)).unique();
        if (draft && (draft.clientId !== clientId || draft.publisherId !== publisherId ||
            draft.status !== 'draft' || draft.publisherResults?.settingsVersion !== prefs.version))
          throw new ConvexError('Email unavailable');
        const jobIds = [...(draft?.publisherResults?.jobIds ?? []), ...released.slice(firstRelease)];
        if (jobIds.length > 1000) throw new ConvexError('Invalid release selection');
        const name = member.name.replace(/[\r\n]/g,' ').slice(0,100);
        const content = {
          publisherResults: { jobIds, settingsVersion: prefs.version },
          subject: name + ' released ' + jobIds.length + (jobIds.length === 1 ? ' review' : ' reviews') + ' on AdChecked',
          message: name + ' shared ' + jobIds.length + (jobIds.length === 1 ? ' creative review' : ' creative reviews') +
            ' with your team. Sign in to AdChecked to see the results and review the creatives.',
        };
        if (draft) await ctx.db.patch(draft._id,content);
        else await ctx.db.insert('releaseEmails', {
          ...content, emailId: email.emailId, ownerKey: 'publisher:' + publisherId, clientId, publisherId,
          offerId:clientId, to:prefs.to, cc:prefs.cc, replyTo:prefs.replyTo, signature:'', links:[],
          status:'draft', createdAt:now, expiresAt:now + 30 * 86400000,
        });
      }
    }
    if (notifications.length) await queueReleaseNotifications(ctx, notifications);
    return { released, skipped };
  },
});

// One-time operator repair requested for the September 8 SmartFinancial auto upload.
// Internal only: the publisher release API is additive and cannot recall a release.
export const restrictSmartFinancialAutoBatch = internalMutation({
  args: {},
  returns: v.object({ batch_id: v.string(), job_ids: v.array(v.string()), visible_offer_ids: v.array(v.string()) }),
  handler: async ctx => {
    const batchId = "676aee6dedc94bf0be11f0eeff8e297b";
    const rows = await ctx.db.query("reviews").withIndex("by_batch_id", q => q.eq("batchId", batchId)).take(4);
    const expected = new Set(["SFI_IM_EN_AUTO_0001.jpeg", "SFI_VD_EN_AUTO_0004.mp4", "SFI_VD_EN_AUTO_0005.mp4"]);
    if (rows.length !== 3 || rows.some(row => !expected.delete(row.fileName) || row.deletedAt !== undefined || row.status !== "complete" || !row.offerIds?.includes("smart-financial"))) {
      throw new Error("SmartFinancial batch did not match the verified repair target");
    }
    const now = Date.now();
    for (const row of rows) {
      if (row.releasedOfferIds?.length === 1 && row.releasedOfferIds[0] === "smart-financial") continue;
      const patch = { releasedOfferIds: ["smart-financial"], releasedAt: row.releasedAt ?? now, updatedAt: now };
      await ctx.db.patch(row._id, patch);
      await syncReviewOfferStats(ctx, { ...row, ...patch }, now);
      await ctx.db.insert("reviewReleaseEvents", { jobId: row.jobId, offerIds: ["smart-financial"], releasedBy: "admin:smart-financial-visibility-repair", createdAt: now });
    }
    return { batch_id: batchId, job_ids: rows.map(row => row.jobId), visible_offer_ids: ["smart-financial"] };
  },
});

export const partnerApprovalArgs = {
  secret: v.string(), partnerId: v.string(), keyId: v.string(), jobId: v.string(), offerId: v.string(),
};
type PartnerApproval = { secret: string; partnerId: string; keyId: string; jobId: string; offerId: string };

async function partnerAccess(ctx: QueryCtx, args: PartnerApproval, scope: string) {
  authorize(args);
  const [partner, key, link] = await Promise.all([
    ctx.db.query('apiPartners').withIndex('by_partner_id', q => q.eq('partnerId', args.partnerId)).unique(),
    ctx.db.query('apiKeys').withIndex('by_key_id', q => q.eq('keyId', args.keyId)).unique(),
    ctx.db.query('apiReviewLinks').withIndex('by_job_id', q => q.eq('jobId', args.jobId)).unique(),
  ]);
  if (partner?.status !== 'active' || key?.status !== 'active' || key.partnerId !== args.partnerId ||
      (key.expiresAt !== undefined && key.expiresAt <= Date.now()) || !key.scopes.includes(scope)) {
    throw new ConvexError('Partner permission denied');
  }
  const owned = link && link.status !== 'deleted' && link.partnerId === partner.partnerId
    && (!link.requestedOfferId || link.requestedOfferId === args.offerId)
    && (!partner.allowedOfferIds.length || partner.allowedOfferIds.includes(args.offerId));
  return { manager: key.scopes.includes('advertiser:manage:' + args.offerId), ownerLink: owned ? link : null, shared: partner.sharedReviewOfferIds?.includes(args.offerId) === true };
}

export async function checkPartnerReview(ctx: QueryCtx, args: PartnerApproval, scope: string) {
  const { ownerLink: link } = await partnerAccess(ctx, args, scope);
  if (!link) throw new ConvexError('Review or offer not found');
  const stat = await ctx.db.query('reviewOfferStats').withIndex('by_job_id_and_offer_id',
    q => q.eq('jobId', args.jobId).eq('offerId', args.offerId)).unique();
  if (link.status !== 'complete') throw new ConvexError('A completed review is required');
  if (!stat || stat.deletedAt !== undefined || stat.status !== 'complete' || !stat.resultStatus) throw new ConvexError('Review or offer not found');
  return { stat, link };
}

export const releasePartnerReview = mutation({
  args: partnerApprovalArgs,
  returns: v.object({ released: v.number(), offer_ids: v.array(v.string()) }),
  handler: async (ctx, args) => {
    await checkPartnerReview(ctx, args, 'reviews:release');
    return releaseCreatives(ctx, { secret: args.secret, jobIds: [args.jobId], offerIds: [args.offerId],
      confirmed: true, releasedBy: `partner:${args.partnerId}` });
  },
});

const partnerDecisionResult = v.object({
  verification: v.optional(v.any()),
  review_id: v.string(), offer_id: v.string(), external_id: v.union(v.string(), v.null()), released: v.boolean(),
  decision: v.union(v.literal('approved'), v.literal('disapproved'), v.literal('pending')), decided_at: v.union(v.number(), v.null()),
  reviewer: v.union(v.string(), v.null()), feedback_note: v.union(v.string(), v.null()), feedback_reason: v.union(v.string(), v.null()),
  overall_status: v.union(v.literal('green'), v.literal('yellow'), v.literal('red'), v.null()),
  file_name: v.string(), batch_id: v.union(v.string(), v.null()), created_at: v.number(), updated_at: v.number(),
});

async function readDecision(ctx: QueryCtx, args: PartnerApproval, ownerLink: Doc<'apiReviewLinks'> | null, includeDetails: boolean) {
  const [stat, review] = await Promise.all([
    ctx.db.query('reviewOfferStats').withIndex('by_job_id_and_offer_id', q => q.eq('jobId', args.jobId).eq('offerId', args.offerId)).unique(),
    ctx.db.query('reviews').withIndex('by_job_id', q => q.eq('jobId', args.jobId)).unique(),
  ]);
  if (ownerLink && ownerLink.status !== 'complete') throw new ConvexError('A completed review is required');
  if (!stat || !review || stat.deletedAt !== undefined || review.deletedAt !== undefined ||
      (!ownerLink && stat.withheld)) throw new ConvexError('Review or offer not found');
  const check = await checkFor(ctx, args.jobId, args.offerId);
  const verification = includeDetails ? publicCheck(check) : check
    ? { state: check.state, mode: check.mode, decision: check.decision } : undefined;
  return { ...await advertiserDecisionFields(ctx, stat), verification, offer_id: args.offerId, review_id: args.jobId,
    external_id: ownerLink?.externalId ?? null, file_name: ownerLink?.fileName ?? review.fileName,
    batch_id: review.batchId ?? review.apiBatchId ?? null, created_at: ownerLink?.createdAt ?? review.createdAt,
    updated_at: stat.updatedAt, overall_status: review.reportReady ? publicResultStatus(stat.resultStatus) : null };
}

export const partnerDecision = query({
  args: partnerApprovalArgs,
  returns: partnerDecisionResult,
  handler: async (ctx, args) => {
    const { ownerLink, shared, manager } = await partnerAccess(ctx, args, 'reviews:read');
    if (!ownerLink && !shared) throw new ConvexError('Review or offer not found');
    return readDecision(ctx, args, ownerLink, shared && manager);
  },
});

export const submitAdvertiserDecision = mutation({
  args: { ...partnerApprovalArgs, ...decisionFields },
  returns: partnerDecisionResult,
  handler: async (ctx, args) => {
    const key = await ctx.db.query('apiKeys').withIndex('by_key_id', q => q.eq('keyId', args.keyId)).unique();
    const scope = 'advertiser:manage:' + args.offerId;
    const legacy = args.offerId === 'kissterra' && !key?.scopes.includes(scope);
    const { shared } = await partnerAccess(ctx, args, legacy ? 'approvals:write:kissterra' : scope);
    if (!shared) throw new ConvexError('Partner permission denied');
    await recordAdvertiserDecision(ctx, { ...args, clientId: args.offerId, reviewer: `${args.offerId === "kissterra" ? "Kissterra" : args.offerId} API (${args.keyId})` });
    // Use advertiser visibility even if this account originally submitted the creative.
    return readDecision(ctx, args, null, !legacy);
  },
});
