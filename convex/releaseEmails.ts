import { ConvexError, v } from 'convex/values';
import { batchReleaseReviews, checkPartnerReview, partnerApprovalArgs } from './reviewReleases.ts';
import { recordEmailDelivery } from './telegramMilestones.ts';
import { mutation, query, type QueryCtx } from './_generated/server.js';
import type { Doc } from './_generated/dataModel';
import { emailFields, validateEmailContent } from './releaseEmailTypes.ts';

const scopeArgs = { secret: v.string(), clientId: v.optional(v.string()), publisherId: v.optional(v.string()) };
type Scope = { secret: string; clientId?: string; publisherId?: string };
function authorize(args: Scope, offerId?: string) {
  if (!process.env.CONVEX_HTTP_SECRET || args.secret !== process.env.CONVEX_HTTP_SECRET) throw new Error('Unauthorized');
  if (Boolean(args.clientId) !== Boolean(args.publisherId) || (args.clientId && offerId && args.clientId !== offerId)) throw new Error('Unauthorized');
  return args.publisherId ? `publisher:${args.publisherId}` : 'admin';
}

const contactScope = {secret: v.string(), clientId: v.string(), publisherId: v.string()};
const contactFields = {
  to: v.array(v.string()), cc: v.array(v.string()), replyTo: v.string(), version: v.number(), enabled: v.boolean(),
};

async function publisherSettings(ctx: QueryCtx, args: {secret:string; clientId:string; publisherId:string}) {
  authorize(args, args.clientId);
  const member = await ctx.db.query('publishers').withIndex('by_publisher_id', q => q.eq('publisherId',args.publisherId)).unique();
  if (!member || member.status !== 'active' || member.clientId !== args.clientId)
    throw new ConvexError('Email unavailable');
  return ctx.db.query('publisherEmailSettings').withIndex('by_publisher_client',
    q => q.eq('publisherId', args.publisherId).eq('clientId', args.clientId)).unique();
}

export const recipients = query({
  args: contactScope, returns: v.object(contactFields),
  handler: async (ctx, args) => {
    const row = await publisherSettings(ctx,args);
    if (!row) return {to:[], cc:[], replyTo:'', version:0, enabled:false};
    const {to, cc, replyTo, version, enabled} = row;
    return {to, cc, replyTo, version, enabled};
  },
});

export const saveRecipients = mutation({
  args: {...contactScope, ...contactFields}, returns: v.object(contactFields),
  handler: async (ctx, args) => {
    const current = await publisherSettings(ctx,args);
    if ((current?.version ?? 0) !== args.version) throw new ConvexError('Recipients changed. Reload before continuing.');
    const {to, cc, replyTo, enabled, publisherId, clientId} = args;
    if (enabled && !to.length || to.length + cc.length > 50 ||
        [...to,...cc,...(replyTo ? [replyTo] : [])].some(address =>
          address.length > 254 || !/^[^\s@<>;,]+@[^\s@<>;,]+\.[^\s@<>;,]+$/.test(address)))
      throw new ConvexError('Check the email recipients.');
    const fields = {to,cc,replyTo,enabled,version:args.version+1};
    if (current) await ctx.db.patch(current._id, fields);
    else await ctx.db.insert('publisherEmailSettings',{...fields,publisherId,clientId});
    return fields;
  },
});

// A batch link contains only this advertiser's evaluated, released results.
// Refuse partially released batches so the email cannot silently omit creatives.
async function releasedBatch(ctx: QueryCtx, scope: Scope, offerId: string, batchId: string) {
  const batch = await ctx.db.query('reviewBatches').withIndex('by_batch_id', q => q.eq('batchId', batchId)).unique();
  if (!batch || batch.items.length < batch.expectedCount || batch.items.some(item => !['complete', 'failed', 'upload_failed'].includes(item.status))) return null;
  const rows = await batchReleaseReviews(ctx, batchId);
  if (!rows) return null;
  const jobs: Doc<'reviews'>[] = [];
  for (const row of rows) {
    if (scope.publisherId) {
      const submission = await ctx.db.query('publisherSubmissions').withIndex('by_client_id_and_job_id', q => q.eq('clientId', scope.clientId!).eq('jobId', row.jobId)).unique();
      if (submission?.publisherId !== scope.publisherId) return null;
    }
    const stat = await ctx.db.query('reviewOfferStats').withIndex('by_job_id_and_offer_id', q => q.eq('jobId', row.jobId).eq('offerId', offerId)).unique();
    if (!stat || stat.deletedAt !== undefined) continue;
    if (stat.withheld || stat.status !== 'complete' || !stat.resultStatus || row.status !== 'complete' || !row.reportReady) return null;
    jobs.push(row);
  }
  if (!jobs.length) return null;
  const verticals = [...new Set(jobs.map(row => row.vertical))];
  const label = verticals.length === 1 && verticals[0] === 'home-insurance' ? 'Home' : verticals.length === 1 && verticals[0] === 'auto-insurance' ? 'Auto' : 'Creatives';
  return { batchId, label, title: batch.sourceLabel ?? jobs[0].fileName, createdAt: batch.createdAt, count: jobs.length, jobIds: jobs.map(row => row.jobId) };
}

const batchView = v.object({ batchId: v.string(), label: v.string(), title: v.string(), createdAt: v.number(), count: v.number() });
export const batches = query({
  args: { ...scopeArgs, offerId: v.string(), cursor: v.union(v.string(), v.null()), initialBatchId: v.optional(v.string()), initialBatchIds: v.optional(v.array(v.string())) },
  returns: v.object({ batches: v.array(batchView), cursor: v.string(), isDone: v.boolean() }),
  handler: async (ctx, args) => {
    authorize(args, args.offerId);
    const initialIds = [...new Set([...(args.initialBatchId ? [args.initialBatchId] : []), ...(args.initialBatchIds ?? [])])];
    if (initialIds.length > 10) throw new Error('Select between 1 and 10 distinct released batches');
    const page = await ctx.db.query('reviewBatches').withIndex('by_created_at').order('desc').paginate({ numItems: 10, cursor: args.cursor });
    const ids = [...new Set([...(!args.cursor ? initialIds : []), ...page.page.map(row => row.batchId)])];
    const batches = [];
    for (const batchId of ids) {
      const batch = await releasedBatch(ctx, args, args.offerId, batchId);
      if (batch) { const { jobIds: _, ...view } = batch; batches.push(view); }
    }
    return { batches, cursor: page.continueCursor, isDone: page.isDone };
  },
});

export const recent = query({
  args: { ...scopeArgs, offerId: v.string() },
  returns: v.array(v.object(emailFields)),
  handler: async (ctx, args) => {
    const ownerKey = authorize(args, args.offerId);
    const rows = await ctx.db.query('releaseEmails').withIndex('by_owner_key_and_offer_id', q => q.eq('ownerKey', ownerKey).eq('offerId', args.offerId)).order('desc').take(20);
    return rows.map(({ _id, _creationTime, claimId, ...row }) => row);
  },
});

export const prepare = mutation({
  args: {
    ...scopeArgs, emailId: v.string(), offerId: v.string(), to: v.array(v.string()), cc: v.array(v.string()), replyTo: v.string(),
    subject: v.string(), message: v.string(), signature: v.string(),
    batches: v.array(v.object({ batchId: v.string(), label: v.string(), token: v.string(), shareId: v.string() })),
  },
  returns: v.object(emailFields),
  handler: async (ctx, args) => {
    const ownerKey = authorize(args, args.offerId);
    validateEmailContent(args);
    if (!args.batches.length || args.batches.length > 10 || new Set(args.batches.map(batch => batch.batchId)).size !== args.batches.length) throw new Error('Select between 1 and 10 distinct released batches');
    // Repeating an identical preview request returns the same draft and links.
    const existing = await ctx.db.query('releaseEmails').withIndex('by_email_id', q => q.eq('emailId', args.emailId)).unique();
    if (existing) {
      if (existing.ownerKey !== ownerKey) throw new ConvexError('Email unavailable');
      const { _id, _creationTime, claimId, ...view } = existing;
      return view;
    }
    const now = Date.now();
    const expiresAt = now + 30 * 86400000;
    const links = [];
    for (const selected of args.batches) {
      if (!selected.label.trim() || selected.label.length > 120 || !/^[A-Za-z0-9_-]{43}$/.test(selected.token)) throw new Error('Invalid batch label or link');
      const batch = await releasedBatch(ctx, args, args.offerId, selected.batchId);
      if (!batch) throw new Error('Release every completed creative in each selected batch to this advertiser first');
      const tokenHash = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(selected.token)))).map(byte => byte.toString(16).padStart(2, '0')).join('');
      await ctx.db.insert('publicShares', {
        shareId: selected.shareId, tokenHash, ownerKey,
        ...(args.clientId ? { clientId: args.clientId, publisherId: args.publisherId } : {}),
        title: `${selected.label.trim()} — ${batch.title}`.slice(0, 120), createdAt: now, expiresAt,
        items: batch.jobIds.map(jobId => ({ jobId, offerId: args.offerId })),
      });
      links.push({ batchId: batch.batchId, label: selected.label.trim(), url: `https://app.adchecked.com/share/${selected.token}`, shareId: selected.shareId, jobIds: batch.jobIds });
    }
    const row = {
      emailId: args.emailId, ownerKey, ...(args.clientId ? { clientId: args.clientId, publisherId: args.publisherId } : {}),
      offerId: args.offerId, to: args.to, cc: args.cc, replyTo: args.replyTo,
      subject: args.subject.trim(), message: args.message.trim(), signature: args.signature.trim(), links,
      status: 'draft' as const, createdAt: now, expiresAt,
    };
    await ctx.db.insert('releaseEmails', row);
    return row;
  },
});

// The partner notification opens the authenticated decision page for one released
// creative. It does not create a public share or depend on a dashboard batch.
export const preparePartnerApproval = mutation({
  args: { ...partnerApprovalArgs, emailId: v.string(), to: v.array(v.string()) },
  returns: v.object({ email_id: v.string(), owner_key: v.string(), partner_key_id: v.string() }),
  handler: async (ctx, args) => {
    const { stat } = await checkPartnerReview(ctx, args, 'approval-emails:send');
    if (stat.withheld) throw new ConvexError('Release the creative to this advertiser first');
    const ownerKey = `partner:${args.partnerId}`;
    const previous = await ctx.db.query('releaseEmails').withIndex('by_email_id', q => q.eq('emailId', args.emailId)).unique();
    if (previous) {
      if (previous.ownerKey !== ownerKey || previous.partnerApproval?.jobId !== args.jobId ||
          previous.offerId !== args.offerId || JSON.stringify(previous.to) !== JSON.stringify(args.to)) {
        throw new ConvexError('Idempotency-Key already used for another approval email');
      }
    } else {
      const now = Date.now();
      await ctx.db.insert('releaseEmails', {
        emailId: args.emailId, ownerKey, partnerApproval: { jobId: args.jobId, partnerId: args.partnerId },
        offerId: args.offerId, to: args.to, cc: [], replyTo: '', subject: 'A creative is ready for your approval',
        message: 'Please sign in to AdChecked to review this creative and record your decision.',
        signature: '', links: [], status: 'draft', createdAt: now, expiresAt: now + 86400000,
      });
    }
    return { email_id: args.emailId, owner_key: ownerKey, partner_key_id: args.keyId };
  },
});

export const claim = mutation({
  args: { secret: v.string(), emailId: v.string(), ownerKey: v.string(), claimId: v.string(), from: v.string(), partnerKeyId: v.optional(v.string()),
    publisherShareHash: v.optional(v.string()) },
  returns: v.object({ claimed: v.boolean(), email: v.object(emailFields) }),
  handler: async (ctx, args) => {
    authorize({ secret: args.secret });
    const row = await ctx.db.query('releaseEmails').withIndex('by_email_id', q => q.eq('emailId', args.emailId)).unique();
    if (!row || row.ownerKey !== args.ownerKey) throw new ConvexError('Email unavailable');
    const { _id, _creationTime, claimId, ...email } = row;
    if (row.partnerApproval) {
      if (!args.partnerKeyId) throw new ConvexError('Email unavailable');
      const { stat } = await checkPartnerReview(ctx, { secret: args.secret, ...row.partnerApproval,
        keyId: args.partnerKeyId, offerId: row.offerId }, 'approval-emails:send');
      if (stat.withheld) throw new ConvexError('A selected creative is no longer released');
    }
    if (row.status !== 'draft') return { claimed: false, email };
    if (args.publisherShareHash !== undefined && (!row.publisherResults || !/^[a-f0-9]{64}$/.test(args.publisherShareHash)))
      throw new ConvexError('Email unavailable');
    if (row.publisherResults) {
      if (!row.publisherId || row.clientId !== row.offerId || !row.publisherResults.jobIds.length)
        throw new ConvexError('Email unavailable');
      const prefs = await publisherSettings(ctx, {secret:args.secret, publisherId:row.publisherId, clientId:row.offerId});
      if (!prefs?.enabled || prefs.version !== row.publisherResults.settingsVersion)
        throw new ConvexError('Recipients changed. Reload before continuing.');
      const ids = row.publisherResults.jobIds;
      for (let start = 0; start < ids.length; start += 100) {
        await Promise.all(ids.slice(start,start+100).map(async jobId => {
          const stat = await ctx.db.query('reviewOfferStats').withIndex('by_job_id_and_offer_id',
            q => q.eq('jobId', jobId).eq('offerId',row.offerId)).unique();
          const owner = await ctx.db.query('publisherSubmissions').withIndex('by_client_id_and_job_id',
            q => q.eq('clientId',row.offerId).eq('jobId',jobId)).unique();
          if (!stat || stat.withheld || stat.deletedAt !== undefined || stat.status !== 'complete' ||
              stat.publisherId !== row.publisherId || owner?.publisherId !== row.publisherId || !owner?.countsTowardUsage)
            throw new ConvexError('A selected creative is no longer released');
        }));
      }
    }
    if (row.expiresAt <= Date.now() || row.createdAt < Date.now() - 86400000) throw new ConvexError('Preview expired. Create a fresh email preview');
    // Recheck share revocation and release state immediately before delivery.
    for (const link of row.links) {
      const share = await ctx.db.query('publicShares').withIndex('by_share_id', q => q.eq('shareId', link.shareId)).unique();
      if (!share || share.revokedAt !== undefined || share.expiresAt <= Date.now()) throw new ConvexError('A selected link is no longer available. Create a fresh email preview');
      for (const jobId of link.jobIds) {
        if (row.publisherId) {
          const submission = await ctx.db.query('publisherSubmissions').withIndex('by_client_id_and_job_id', q => q.eq('clientId', row.clientId!).eq('jobId', jobId)).unique();
          if (submission?.publisherId !== row.publisherId) throw new ConvexError('Email unavailable');
        }
        const stat = await ctx.db.query('reviewOfferStats').withIndex('by_job_id_and_offer_id', q => q.eq('jobId', jobId).eq('offerId', row.offerId)).unique();
        if (!stat || stat.withheld || stat.deletedAt !== undefined || stat.status !== 'complete') throw new ConvexError('A selected creative is no longer released');
      }
    }
    const sendingAt = Date.now();
    // Mint one link only after every chunk has been committed and checked.
    // A duplicate claim never creates another link. Only the sending Worker
    // knows the token. Older senders without a hash still get a private link.
    const delivery = { status: 'sending' as const, sendingAt, from: args.from };
    if (row.publisherResults && args.publisherShareHash) {
      const shareId = crypto.randomUUID().replace(/-/g, '');
      const expiresAt = sendingAt + 30 * 86400000;
      const { jobIds } = row.publisherResults;
      await ctx.db.insert('publicShares', {
        shareId, tokenHash: args.publisherShareHash, ownerKey: row.ownerKey,
        clientId: row.clientId, publisherId: row.publisherId, title: row.subject,
        createdAt: sendingAt, expiresAt,
        items: jobIds.map(jobId => ({ jobId, offerId: row.offerId })),
      });
      email.publisherResults = { ...row.publisherResults, shareId };
      email.expiresAt = expiresAt;
      email.message = row.subject + '. View the results and download the creatives without signing in. Sign in to approve, disapprove or leave feedback.';
    }
    await ctx.db.patch(_id, { ...delivery, claimId: args.claimId, ...(email.publisherResults?.shareId ? {
      publisherResults: email.publisherResults, expiresAt: email.expiresAt, message: email.message,
    } : {}) });
    await recordEmailDelivery(ctx, { ...row, ...delivery });
    return { claimed: true, email: { ...email, ...delivery } };
  },
});

export const finish = mutation({
  args: { secret: v.string(), emailId: v.string(), claimId: v.string(), status: v.union(v.literal('sent'), v.literal('uncertain')), messageId: v.optional(v.string()) },
  returns: v.null(),
  handler: async (ctx, args) => {
    authorize({ secret: args.secret });
    const row = await ctx.db.query('releaseEmails').withIndex('by_email_id', q => q.eq('emailId', args.emailId)).unique();
    if (!row || row.claimId !== args.claimId) throw new ConvexError('Email unavailable');
    if (row.status === 'sending') {
      const patch = { status: args.status, ...(args.status === 'sent' ? { sentAt: Date.now(), messageId: args.messageId } : {}) };
      await ctx.db.patch(row._id, patch);
      await recordEmailDelivery(ctx, { ...row, ...patch });
    }
    return null;
  },
});
