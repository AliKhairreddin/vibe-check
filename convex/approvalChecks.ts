import { ConvexError, v } from 'convex/values';
import { mutation, query, type QueryCtx, type MutationCtx } from './_generated/server.js';
import type { Doc } from './_generated/dataModel';
import { activeMode, assessment, mode } from './approvalTypes.ts';
import { authorizedWebhook, checkFor, nextCheck, pauseChecks, releaseSettings, settings } from './approvalState.ts';
import { authorize, log } from './activity.ts';
import { publicProfile } from './offers.ts';
import { selectedVertical } from './verticals.ts';
import { classifyReviewVertical } from './reviewVerticals.ts';
import { offerReport, recordAdvertiserDecision } from './clientReviews.ts';

const scope = { secret: v.string(), offerId: v.string() };
const target = { ...scope, jobId: v.string() };
const actor = { actor: v.string(), api: v.boolean() };
const configResult = v.object({ mode, version: v.number(), subscribed: v.boolean() });

export const get = query({
  args: scope, returns: configResult,
  handler: async (ctx, args) => {
    authorize(args.secret);
    const row = await settings(ctx, args.offerId);
    return { mode: row.mode, version: row.version, subscribed: Boolean(row.webhookPartner) };
  },
});

export const save = mutation({
  args: { ...scope, ...actor, mode, expectedVersion: v.number(), subscribe: v.optional(v.boolean()),
    partnerId: v.optional(v.string()), keyId: v.optional(v.string()) }, returns: configResult,
  handler: async (ctx, args) => {
    authorize(args.secret);
    const { offerId } = args;
    const mode = activeMode(args.mode);
    const row = await settings(ctx, offerId);
    if (args.expectedVersion !== row.version) throw new ConvexError('Settings changed');
    if (args.subscribe && (!args.partnerId || !args.keyId || !await authorizedWebhook(ctx, offerId, args.partnerId, args.keyId))) {
      throw new ConvexError('Configure a signed webhook first');
    }
    const version = row.version + 1;
    const webhookPartner = args.subscribe === undefined ? row.webhookPartner : args.subscribe ? args.partnerId : undefined;
    const webhookKey = args.subscribe === undefined ? row.webhookKey : args.subscribe ? args.keyId : undefined;
    const value = { offerId, version, mode, webhookPartner, webhookKey };
    if ('_id' in row) await ctx.db.replace(row._id, value);
    else await ctx.db.insert('approvalSettings', value);
    await log(ctx, { advertiser: offerId, actor: args.actor, source: args.api ? 'api' : 'dashboard',
      action: 'Updated approvals · ' + row.mode + ' → ' + mode, target: 'Settings v' + version, status: 200 });
    return { mode, version, subscribed: Boolean(webhookPartner) };
  },
});

export const savePublisher = mutation({
  args: { ...scope, actor: v.string(), publisherId: v.string(), mode: v.union(mode, v.null()), expectedVersion: v.number() },
  returns: v.object({ approvalMode: v.union(mode, v.null()), approvalVersion: v.number() }),
  handler: async (ctx, args) => {
    authorize(args.secret);
    const { offerId, publisherId } = args;
    const approvalMode = args.mode && activeMode(args.mode);
    const publisher = await ctx.db.query('publishers').withIndex('by_publisher_id', q => q.eq('publisherId', publisherId)).unique();
    if (!publisher || publisher.clientId !== offerId) throw new ConvexError('Publisher unavailable');
    const version = publisher.approvalVersion ?? 0;
    if (args.expectedVersion !== version) throw new ConvexError('Settings changed');
    if ((publisher.approvalMode ? activeMode(publisher.approvalMode) : null) === approvalMode) return { approvalMode, approvalVersion: version };
    const approvalVersion = version + 1;
    await ctx.db.patch(publisher._id, { approvalMode: approvalMode ?? undefined, approvalVersion });
    await log(ctx, { advertiser: offerId, publisher: publisherId, actor: args.actor, source: 'dashboard',
      action: 'Publisher approvals · ' + (publisher.approvalMode ?? 'default') + ' → ' + (approvalMode ?? 'default'),
      target: publisher.name, status: 200 });
    return { approvalMode, approvalVersion };
  },
});

export const revision = query({
  args: { ...scope, version: v.number(), vertical: v.optional(v.string()) }, returns: v.any(),
  handler: async (ctx, args) => {
    authorize(args.secret);
    if (args.vertical) {
      const item = await ctx.db.query('advertiserVerticalRevisions').withIndex('by_client_and_vertical_version',
        q => q.eq('clientId', args.offerId).eq('verticalId', args.vertical!).eq('version', args.version)).unique();
      if (!item) return null;
      const { _id, _creationTime, ...policy } = item;
      return policy;
    }
    const item = await ctx.db.query('offerProfileRevisions').withIndex('by_offer_id_version',
      q => q.eq('offerId', args.offerId).eq('version', args.version)).unique();
    return item ? publicProfile(item) : null;
  },
});

async function current(ctx: QueryCtx, row: Doc<'approvalChecks'>) {
  const { offerId, jobId } = row;
  const [config, stat, decision, review, base] = await Promise.all([
    releaseSettings(ctx, offerId, jobId),
    ctx.db.query('reviewOfferStats').withIndex('by_job_id_and_offer_id', q => q.eq('jobId', jobId).eq('offerId', offerId)).unique(),
    ctx.db.query('clientReviewDecisions').withIndex('by_client_id_and_offer_id_and_job_id',
      q => q.eq('clientId', offerId).eq('offerId', offerId).eq('jobId', jobId)).unique(),
    ctx.db.query('reviews').withIndex('by_job_id', q => q.eq('jobId', jobId)).unique(),
    ctx.db.query('offerProfiles').withIndex('by_offer_id', q => q.eq('offerId', offerId)).unique(),
  ]);
  if (!stat || stat.withheld || stat.deletedAt || stat.status !== 'complete' || !stat.resultStatus || !review ||
      !review.reportReady || review.deletedAt || review.blockedReleaseOfferIds?.includes(offerId) || decision || config.mode === 'manual') return null;
  const vertical = stat.vertical ?? review.vertical ?? classifyReviewVertical(review.fileName);
  const policy = await selectedVertical(ctx, offerId, vertical);
  return { config, stat, review, base, policy, baseVersion: base?.version ?? -1, verticalVersion: policy?.version ?? 0,
    first: stat.resultStatus === 'green' || stat.resultStatus === 'red' ? stat.resultStatus : 'yellow' };
}

function sameRevision(row: Doc<'approvalChecks'>, { config, baseVersion, verticalVersion }: NonNullable<Awaited<ReturnType<typeof current>>>) {
  return config.mode === row.mode && config.settingsPublisherId === row.settingsPublisherId &&
    config.settingsVersion === row.settingsVersion && baseVersion === row.baseVersion && verticalVersion === row.verticalVersion;
}

async function stop(ctx: MutationCtx, row: Doc<'approvalChecks'>, state: 'failed' | 'cancelled', message: string) {
  await ctx.db.patch(row._id, { state, token: undefined, due: undefined, message, updatedAt: Date.now() });
  await log(ctx, { advertiser: row.offerId, actor: 'AdChecked', source: 'automation', target: row.jobId,
    action: message, status: state === 'failed' ? 503 : 200 });
  return { skipped: true };
}

export const claim = mutation({
  args: { secret: v.string(), token: v.string() }, returns: v.any(),
  handler: async (ctx, args) => {
    authorize(args.secret);
    const now = Date.now();
    const row = await nextCheck(ctx, now);
    if (!row) return null;
    const { offerId, jobId } = row;
    const active = await current(ctx, row);
    if (!active) return stop(ctx, row, 'cancelled', 'Automatic review no longer applicable');
    if (row.attempts >= 5) return stop(ctx, row, 'failed', 'Verification timed out');
    const { config, base, policy, review, stat, first, baseVersion, verticalVersion } = active;
    const [stored, snapshot, media] = await Promise.all([
      ctx.db.query('reviewOfferReports').withIndex('by_job_id_offer_id', q => q.eq('jobId', jobId).eq('offerId', offerId)).unique(),
      ctx.db.query('learningEvidence').withIndex('by_job_id_and_offer_id', q => q.eq('jobId', jobId).eq('offerId', offerId)).unique(),
      ctx.db.query('reviewEvidenceFrames').withIndex('by_job_id', q => q.eq('jobId', jobId)).unique(),
    ]);
    const report = stored?.report ?? offerReport(review.report, offerId);
    const evidence = snapshot?.evidence?.summary
      ? (await ctx.db.query('approvalEvidence').withIndex('by_job', q => q.eq('jobId', jobId)).unique())?.evidence
      : snapshot?.evidence;
    if (!base || !report || !evidence || evidence.summary || (stat.hasCreative && !media?.frames.length)) {
      return stop(ctx, row, 'failed', 'Required evidence or policy unavailable');
    }
    const frames = await Promise.all((media?.frames ?? []).map(async f => ({
      timestamp: f.timestamp ?? null, url: await ctx.storage.getUrl(f.storageId),
    })));
    // Continue only the unfinished arbitration for this release and policy.
    // An explicit retry starts a fresh review, including after a deployment.
    const resuming = row.state === 'retrying' && sameRevision(row, active);
    const resumeSecond = resuming ? row.second : undefined;
    const truncated = resuming && row.truncated === true;
    await ctx.db.patch(row._id, { state: 'checking', second: resumeSecond, attempts: row.attempts + 1, token: args.token, due: now + 300000,
      updatedAt: now, ...config, message: undefined, truncated: undefined, baseVersion, verticalVersion });
    return { offerId, jobId, first, evidence, frames, base: publicProfile(base), policy, verticalVersion, resumeSecond, truncated,
      original: { result: first, summary: report.summary ?? '', findings: report.findings ?? [],
        baseVersion: report.guideline_version ?? snapshot?.guidelineVersion ?? 0, verticalVersion: report.vertical_policy_version ?? 0 } };
  },
});

export const finish = mutation({
  args: { ...target, token: v.string(), second: v.optional(assessment), tie: v.optional(assessment),
    error: v.optional(v.string()), retryAfter: v.optional(v.number()), permanent: v.optional(v.boolean()),
    truncated: v.optional(v.boolean()), rateLimited: v.optional(v.boolean()) },
  returns: v.null(),
  handler: async (ctx, args) => {
    authorize(args.secret);
    const { jobId, offerId, second, tie } = args;
    const row = await checkFor(ctx, jobId, offerId);
    const now = Date.now();
    if (!row || row.state !== 'checking' || row.token !== args.token || (row.due ?? 0) < now) return null;
    const active = await current(ctx, row);
    if (!active) {
      await stop(ctx, row, 'cancelled', 'Automatic review no longer applicable');
      return null;
    }
    const { config, baseVersion, first, stat } = active;
    const release = { token: undefined, updatedAt: now };
    if (!sameRevision(row, active)) {
      await ctx.db.patch(row._id, { ...release, ...config, state: 'queued', second: undefined, due: now, attempts: 0 });
      return null;
    }
    if (args.error || args.truncated || args.rateLimited || !second || (!tie && (row.second || second.result !== first || first === 'yellow'))) {
      const message = args.error || 'Incomplete model response';
      const due = now + Math.max(args.retryAfter ?? 0, 15000 * 2 ** (row.attempts - 1));
      if (args.rateLimited) await pauseChecks(ctx, now, due);
      if (row.attempts >= 5 || args.permanent) await stop(ctx, row, 'failed', message);
      else await ctx.db.patch(row._id, { ...release, state: 'retrying', message, due,
        second: second ?? row.second, truncated: args.truncated });
      return null;
    }
    const final = tie ?? second;
    const decision = final.result === 'red' ? 'disapproved' as const
      : final.result === 'green' || config.mode === 'automatic' ? 'approved' as const : undefined;
    const message = final.result === 'yellow'
      ? decision ? 'Approved with a yellow result after the final check.' : 'An advertiser decision is needed.'
      : final.explanation;
    if (decision) {
      await recordAdvertiserDecision(ctx, { jobId, offerId, clientId: offerId, decision, reviewer: 'AdChecked · ' + config.mode }, baseVersion);
    } else {
      await log(ctx, { advertiser: offerId, publisher: stat.publisherId ?? undefined, actor: 'AdChecked', source: 'automation',
        action: 'Requested advertiser decision', target: jobId, status: 200 });
      await ctx.db.patch(stat._id, { updatedAt: now });
    }
    await ctx.db.patch(row._id, { ...release, due: undefined, decision, state: decision ? 'complete' : 'attention', message, second, tie });
    return null;
  },
});

export const retry = mutation({
  args: { ...target, ...actor }, returns: v.boolean(),
  handler: async (ctx, args) => {
    authorize(args.secret);
    const row = await checkFor(ctx, args.jobId, args.offerId);
    if (!row || row.state !== 'failed' || !await current(ctx, row)) return false;
    await ctx.db.patch(row._id, { state: 'queued', due: Date.now(), updatedAt: Date.now(), attempts: 0, message: undefined, second: undefined });
    await log(ctx, { actor: args.actor, advertiser: args.offerId, source: args.api ? 'api' : 'dashboard',
      status: 202, target: args.jobId, action: 'Retried automatic review' });
    return true;
  },
});
