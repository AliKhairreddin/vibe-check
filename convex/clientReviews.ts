import { checkFor, publicCheck, manualOverride, notifyDecision } from './approvalState.ts';
import { log } from './activity.ts';
import { creativeText } from './creativeText.ts';
import { internal } from "./_generated/api.js";
import { historyPage, type HistoryPage, type HistoryRow } from '../shared/clientHistory.ts';
import { MAX_BATCH_ITEMS } from '../shared/reviewLimits.ts';
import { action, internalQuery, mutation, query } from "./_generated/server.js";
import { ConvexError, type Infer, v } from "convex/values";
import { classifyReviewVertical } from "./reviewVerticals.ts";
import { enqueueLearning } from './learning.ts';
import { feedbackFields } from './learningTypes.ts';
import { queueDecisionNotification } from './telegramMilestones.ts';
import { queueStatusSync } from './lemonmaxx.ts';
import type { Doc } from "./_generated/dataModel";
import type { MutationCtx, QueryCtx } from "./_generated/server.js";

type ResultStatus = "green" | "yellow" | "red";

const MAX_FEEDBACK_NOTE_LENGTH = 1000;
const CALIBRATION_FEEDBACK_REASONS = new Set([
  "false_positive",
  "confirmed_issue",
  "missed_policy_issue",
  "partner_preference",
]);

function requireSecret(secret: string) {
  const expected = process.env.CONVEX_HTTP_SECRET;
  if (!expected || secret !== expected) throw new Error("Unauthorized");
}

function normalizeResultStatus(value: unknown): ResultStatus | null {
  if (value === "green" || value === "yellow" || value === "red") return value;
  if (value === "pass") return "green";
  if (value === "amber" || value === "orange" || value === "needs_review") return "yellow";
  if (value === "likely_violation") return "red";
  return null;
}

const decisionValueValidator = v.union(v.literal("approved"), v.literal("disapproved"));
const feedbackReasonValidator = v.union(
  v.literal("false_positive"),
  v.literal("confirmed_issue"),
  v.literal("missed_policy_issue"),
  v.literal("partner_preference"),
  v.literal("one_off_exception"),
  v.literal("business_decision"),
);
const decisionValidator = v.object({
  ...feedbackFields,
  decidedAt: v.number(),
  decision: decisionValueValidator,
  feedbackNote: v.optional(v.string()),
  feedbackReason: v.optional(feedbackReasonValidator),
});
const calibrationExampleValidator = v.object({
  aiFindings: v.array(v.string()),
  aiStatus: v.union(v.literal("green"), v.literal("yellow"), v.literal("red")),
  aiSummary: v.string(),
  decidedAt: v.number(),
  decision: decisionValueValidator,
  feedbackNote: v.string(),
  feedbackReason: feedbackReasonValidator,
});
const previewValidator = v.object({
  findingCount: v.number(),
  findings: v.array(v.string()),
  googleDriveUrl: v.union(v.string(), v.null()),
  summary: v.string(),
});
const reviewValidator = v.object({
  verification: v.optional(v.any()),
  released: v.boolean(),
  batchComplete: v.boolean(),
  uploadGroup: v.optional(v.string()),
  uploadIndex: v.optional(v.number()),
  publisherId: v.optional(v.string()),
  aiStatus: v.union(v.literal("green"), v.literal("yellow"), v.literal("red")),
  effectiveStatus: v.union(v.literal("green"), v.literal("yellow"), v.literal("red")),
  batchCreatedAt: v.number(),
  batchId: v.union(v.string(), v.null()),
  batchSourceLabel: v.union(v.string(), v.null()),
  createdAt: v.number(),
  decision: v.union(decisionValidator, v.null()),
  previousDecision: v.union(decisionValidator, v.null()),
  fileName: v.string(),
  issueSummary: v.union(v.string(), v.null()),
  jobId: v.string(),
  mediaKind: v.union(v.literal("video"), v.literal("image"), v.literal("copy_only")),
  preview: previewValidator,
  vertical: v.string(),
});

function effectiveStatus(
  aiStatus: ResultStatus,
  decision: { decision: "approved" | "disapproved" } | undefined,
): ResultStatus {
  if (!decision) return aiStatus;
  return decision.decision === "approved" ? "green" : "red";
}

function mediaKind(fileName: string, hasCreative: boolean | undefined) {
  if (hasCreative === false) return "copy_only" as const;
  const normalized = fileName.toLowerCase();
  return (
    normalized.endsWith(".jpg")
    || normalized.endsWith(".jpeg")
    || normalized.endsWith(".png")
    || normalized.endsWith(".webp")
  ) ? "image" as const : "video" as const;
}

function objectValue(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

export function offerReport(value: unknown, offerId: string): Record<string, unknown> | null {
  const report = objectValue(value);
  if (!report) return null;
  const offerResults = Array.isArray(report.offer_results) ? report.offer_results : [];
  const matching = offerResults
    .map(objectValue)
    .find((candidate) => candidate?.offer_id === offerId);
  if (matching) return matching;
  if (report.offer_id === offerId) return report;
  const primaryOfferId = report.primary_offer_id ?? report.offer_id ?? "acp";
  return primaryOfferId === offerId ? report : null;
}

function issueSummary(value: unknown, status: ResultStatus): string | null {
  if (status === "green") return null;
  const report = objectValue(value);
  const summary = typeof report?.summary === "string" ? report.summary.trim() : "";
  const findings = Array.isArray(report?.findings) ? report.findings : [];
  const firstFinding = objectValue(findings[0]);
  const evidence = typeof firstFinding?.evidence === "string" ? firstFinding.evidence.trim() : "";
  const text = summary || evidence;
  if (!text) return status === "yellow" ? "Needs review" : "Critical issue";
  return text.length > 300 ? `${text.slice(0, 297).trimEnd()}...` : text;
}

function reportPreview(value: unknown, status: ResultStatus) {
  const report = objectValue(value);
  const rawFindings = Array.isArray(report?.findings) ? report.findings : [];
  const findings = rawFindings.flatMap((finding) => {
    const evidence = objectValue(finding)?.evidence;
    return typeof evidence === "string" && evidence.trim()
      ? [evidence.trim().slice(0, 400)]
      : [];
  }).slice(0, 3);
  const rawSummary = typeof report?.summary === "string" ? report.summary.trim() : "";
  return {
    findingCount: rawFindings.length,
    findings,
    summary: (rawSummary || (
      status === "green"
        ? "No policy issues were identified."
        : status === "red"
          ? "Critical issue"
          : "Needs review"
    )).slice(0, 600),
  };
}

function driveUrl(value: {
  sourceKind?: string;
  sourceStatus?: string;
  sourceUrl?: string;
}) {
  return value.sourceKind === "google_drive_file"
    && value.sourceStatus === "linked"
    && value.sourceUrl
    ? value.sourceUrl
    : null;
}

function publicDecision(decision: {
  decidedAt: number;
  decision: "approved" | "disapproved";
  feedbackNote?: string;
  feedbackScope?: 'similar_creatives' | 'this_creative';
  findingIndex?: number;
  guidelineVersion?: number;
  learningVersion?: number;
  feedbackReason?: "false_positive" | "confirmed_issue" | "missed_policy_issue" | "partner_preference" | "one_off_exception" | "business_decision";
} | undefined) {
  return decision ? {
    decidedAt: decision.decidedAt,
    decision: decision.decision,
    ...(decision.feedbackNote ? { feedbackNote: decision.feedbackNote } : {}),
    ...(decision.feedbackReason ? { feedbackReason: decision.feedbackReason } : {}),
    ...(decision.feedbackScope ? { feedbackScope: decision.feedbackScope } : {}),
    ...(decision.findingIndex !== undefined ? { findingIndex: decision.findingIndex } : {}),
    ...(decision.guidelineVersion !== undefined ? { guidelineVersion: decision.guidelineVersion } : {}),
    ...(decision.learningVersion !== undefined ? { learningVersion: decision.learningVersion } : {}),
  } : null;
}

async function archiveDecision(
  ctx: MutationCtx,
  decision: Doc<"clientReviewDecisions">,
  archivedAt: number,
) {
  await ctx.db.insert("clientReviewDecisionHistory", {
    ...(decision.aiFindings ? { aiFindings: decision.aiFindings } : {}),
    ...(decision.aiStatus ? { aiStatus: decision.aiStatus } : {}),
    ...(decision.aiSummary ? { aiSummary: decision.aiSummary } : {}),
    ...(decision.learningFindings ? { learningFindings: decision.learningFindings } : {}),
    ...(decision.reviewer ? { reviewer: decision.reviewer } : {}),
    archivedAt,
    clientId: decision.clientId,
    decidedAt: decision.decidedAt,
    decision: decision.decision,
    ...(decision.feedbackNote ? { feedbackNote: decision.feedbackNote } : {}),
    ...(decision.feedbackReason ? { feedbackReason: decision.feedbackReason } : {}),
    ...(decision.feedbackScope ? { feedbackScope: decision.feedbackScope } : {}),
    ...(decision.findingIndex !== undefined ? { findingIndex: decision.findingIndex } : {}),
    ...(decision.guidelineVersion !== undefined ? { guidelineVersion: decision.guidelineVersion } : {}),
    ...(decision.learningVersion !== undefined ? { learningVersion: decision.learningVersion } : {}),
    jobId: decision.jobId,
    offerId: decision.offerId,
  });
}

async function canPreview(ctx: QueryCtx, jobId: string, offerId: string, publisherId?: string) {
  if (!publisherId) return false;
  const submission = await ctx.db.query("publisherSubmissions")
    .withIndex("by_client_id_and_job_id", q => q.eq("clientId", offerId).eq("jobId", jobId)).unique();
  return submission?.publisherId === publisherId;
}

export const list = query({
  args: {
    secret: v.string(),
    clientId: v.string(),
    offerId: v.string(),
    limit: v.number(),
    publisherId: v.optional(v.string()),
    previewPublisherId: v.optional(v.string()),
  },
  returns: v.array(reviewValidator),
  handler: async (ctx, args) => {
    requireSecret(args.secret);
    const limit = Math.max(1, Math.min(args.limit, 1000));
    const publisherRows = args.publisherId ? await ctx.db.query("publisherSubmissions").withIndex("by_publisher_id", q => q.eq("publisherId", args.publisherId!)).order("desc").take(1000) : null;
    const rawStats = publisherRows ? (await Promise.all(publisherRows.filter(row => row.clientId === args.clientId).map(row => ctx.db.query("reviewOfferStats").withIndex("by_job_id_and_offer_id", q => q.eq("jobId", row.jobId).eq("offerId", args.offerId)).unique()))).filter((row): row is Doc<"reviewOfferStats"> => Boolean(row && row.deletedAt === undefined && row.status === "complete" && (row.withheld !== true || args.previewPublisherId === args.publisherId))).slice(0, limit) : await ctx.db
      .query("reviewOfferStats")
      .withIndex("by_offer_deleted_withheld_status_created", (q) =>
        q
          .eq("offerId", args.offerId)
          .eq("deletedAt", undefined)
          .eq("withheld", undefined)
          .eq("status", "complete")
      )
      .order("desc")
      .take(limit);
    return hydrateReviews(ctx, args, rawStats);
  },
});

async function hydrateReviews(ctx: QueryCtx, args: Scope, rawStats: Doc<'reviewOfferStats'>[], indexOnly = false) {
    const statsByJobId = new Map<string, (typeof rawStats)[number]>();
    for (const stat of rawStats) {
      if (!statsByJobId.has(stat.jobId)) statsByJobId.set(stat.jobId, stat);
    }
    const stats = [...statsByJobId.values()];
    const checks = await Promise.all(stats.map(stat => checkFor(ctx, stat.jobId, args.offerId)));
    const ownership = await Promise.all(stats.map(stat => indexOnly && !args.publisherId && stat.batchId
      ? null
      : ctx.db.query("publisherSubmissions").withIndex("by_client_id_and_job_id", q =>
          q.eq("clientId", args.clientId).eq("jobId", stat.jobId)).unique()));
    const [legacyReviews, legacyReports, decisions, decisionHistory] = await Promise.all([
      Promise.all(stats.map((stat) => stat.previewReady && stat.fileName !== undefined
        ? null
        : ctx.db
            .query("reviews")
            .withIndex("by_job_id", (q) => q.eq("jobId", stat.jobId))
            .unique())),
      Promise.all(stats.map((stat) => stat.previewReady
        ? null
        : ctx.db
            .query("reviewOfferReports")
            .withIndex("by_job_id_offer_id", (q) =>
              q.eq("jobId", stat.jobId).eq("offerId", args.offerId)
            )
            .unique())),
      Promise.all(stats.map((stat) => ctx.db
        .query("clientReviewDecisions")
        .withIndex("by_client_id_and_offer_id_and_job_id", (q) =>
          q.eq("clientId", args.clientId).eq("offerId", args.offerId).eq("jobId", stat.jobId)
        )
        .unique())),
      indexOnly ? [] : Promise.all(stats.map((stat) => ctx.db
        .query("clientReviewDecisionHistory")
        .withIndex("by_client_id_and_offer_id_and_job_id_and_archived_at", (q) =>
          q.eq("clientId", args.clientId).eq("offerId", args.offerId).eq("jobId", stat.jobId)
        )
        .order("desc")
        .first())),
    ]);
    const batchIds = [...new Set(stats.flatMap((stat, index) => {
      const batchId = stat.batchId ?? legacyReviews[index]?.batchId;
      return batchId ? [batchId] : [];
    }))];
    const batches = await Promise.all(batchIds.map((batchId) =>
      ctx.db
        .query("reviewBatches")
        .withIndex("by_batch_id", (q) => q.eq("batchId", batchId))
        .unique()
    ));
    const batchById = new Map(batches.flatMap((batch) =>
      batch ? [[batch.batchId, batch] as const] : []
    ));
    return stats.flatMap((stat, index) => {
      if (args.publisherId && ownership[index]?.publisherId !== args.publisherId) return [];
      const review = legacyReviews[index];
      const aiStatus = normalizeResultStatus(stat.resultStatus);
      const fileName = stat.fileName ?? review?.fileName;
      if (!fileName || review?.deletedAt !== undefined || !aiStatus) return [];
      const decision = decisions[index] ?? undefined;
      const batchId = stat.batchId ?? review?.batchId ?? null;
      const batch = batchId ? batchById.get(batchId) : null;
      const report = stat.previewReady
        ? null
        : offerReport(legacyReports[index]?.report ?? review?.report, args.offerId);
      const preview = stat.previewReady
        ? {
            findingCount: stat.previewFindingCount ?? 0,
            findings: stat.previewFindings ?? [],
            summary: stat.previewSummary ?? (aiStatus === "green" ? "No policy issues were identified." : "Needs review"),
          }
        : reportPreview(report, aiStatus);
      const googleDriveUrl = driveUrl({
        sourceKind: stat.sourceKind ?? review?.sourceKind,
        sourceStatus: stat.sourceStatus ?? review?.sourceStatus,
        sourceUrl: stat.sourceUrl ?? review?.sourceUrl,
      });
      return [{
        released: !stat.withheld,
        verification: publicCheck(checks[index], true),
        batchComplete: !batchId || Boolean(batch && batch.items.length >= batch.expectedCount && batch.items.every(item => ['complete', 'failed', 'upload_failed'].includes(item.status))),
        ...(ownership[index] ? { publisherId: ownership[index]!.publisherId } : {}),
        ...(ownership[index]?.uploadGroup ? {
          uploadGroup: ownership[index]!.uploadGroup, uploadIndex: ownership[index]!.uploadIndex,
        } : {}),
        aiStatus,
        effectiveStatus: effectiveStatus(aiStatus, decision),
        batchCreatedAt: batch?.createdAt ?? stat.createdAt,
        batchId,
        batchSourceLabel: batchId
          ? batch?.sourceLabel ?? null
          : null,
        createdAt: stat.createdAt,
        decision: publicDecision(decision),
        fileName,
        issueSummary: aiStatus === "green" ? null : preview.summary.slice(0, 300),
        jobId: stat.jobId,
        mediaKind: mediaKind(fileName, stat.hasCreative),
        preview: { ...preview, googleDriveUrl },
        previousDecision: publicDecision(decisionHistory[index] ?? undefined),
        vertical: stat.vertical ?? classifyReviewVertical(fileName),
      }];
    });
}

const historyScope = {
  clientId: v.string(), offerId: v.string(), publisherId: v.optional(v.string()), previewPublisherId: v.optional(v.string()),
};
const scopeValidator = v.object(historyScope);
type Scope = Infer<typeof scopeValidator>;

function visibleStat(row: Doc<"reviewOfferStats"> | null, scope: Scope): row is Doc<"reviewOfferStats"> {
  return Boolean(row && row.offerId === scope.offerId && row.deletedAt === undefined && row.status === 'complete'
    && (!row.withheld || (scope.publisherId && scope.previewPublisherId === scope.publisherId)));
}

async function statsForJobs(ctx: QueryCtx, scope: Scope, ids: string[]) {
  const rows = await Promise.all(ids.map(id => ctx.db.query('reviewOfferStats')
    .withIndex('by_job_id_and_offer_id', q => q.eq('jobId', id).eq('offerId', scope.offerId)).unique()));
  return rows.filter(row => visibleStat(row, scope));
}

// Oldest first keeps the inputs of historical chunks stable as new reviews
// arrive. Convex can reuse each query until its indexed rows or joins change.
// Search terms and page cursors never enter these cached query arguments.
export const historyChunk = internalQuery({
  args: { ...historyScope, cursor: v.union(v.string(), v.null()) },
  returns: v.any(),
  handler: async (ctx, args): Promise<{ rows: HistoryRow[]; next: string | null }> => {
    const opts = { numItems: 350, cursor: args.cursor, maximumBytesRead: 3_000_000 };
    let stats: Doc<'reviewOfferStats'>[];
    let next: string | null;
    if (args.publisherId) {
      const page = await ctx.db.query('publisherSubmissions')
        .withIndex('by_publisher_id', q => q.eq('publisherId', args.publisherId!)).paginate(opts);
      stats = await statsForJobs(ctx, args, page.page.filter(row => row.clientId === args.clientId).map(row => row.jobId));
      next = page.isDone ? null : page.continueCursor;
    } else {
      const page = await ctx.db.query('reviewOfferStats').withIndex('by_offer_deleted_withheld_status_created', q =>
        q.eq('offerId', args.offerId).eq('deletedAt', undefined).eq('withheld', undefined).eq('status', 'complete')).paginate(opts);
      stats = page.page;
      next = page.isDone ? null : page.continueCursor;
    }
    const reviews = await hydrateReviews(ctx, args, stats, true);
    return {
      next,
      rows: reviews.map(row => ({
        job_id: row.jobId, created_at: row.createdAt, batch_id: row.batchId,
        ...('uploadGroup' in row && typeof row.uploadGroup === 'string' ? { upload_group: row.uploadGroup } : {}),
        batch_created_at: row.batchCreatedAt, batch_source_label: row.batchSourceLabel,
        ai_status: row.aiStatus, vertical: row.vertical, file_name: row.fileName,
        preview: { summary: row.preview.summary },
        decision: row.decision ? { decision: row.decision.decision } : null,
        verification: row.verification ? { state: row.verification.state } : null,
      })),
    };
  },
});

// Preserve previously sent sign-in links. New bulk emails use publicShares
// and must always respect revocation, including after signing in.
export const emailedSelection = query({
  args:{secret:v.string(), emailId:v.string(), clientIds:v.array(v.string()), offset:v.optional(v.number())},
  returns: v.any(),
  handler:async(ctx,args) => {
    requireSecret(args.secret);
    const mail = await ctx.db.query('releaseEmails').withIndex('by_email_id',q=>q.eq('emailId',args.emailId)).unique();
    if (!mail?.publisherResults || mail.publisherResults.shareId || !mail.publisherId || !mail.clientId ||
        !args.clientIds.includes(mail.clientId) ||
        mail.offerId !== mail.clientId || mail.status === 'draft' || mail.expiresAt <= Date.now()) return null;
    const summary = {clientId:mail.clientId, title:mail.subject, count:mail.publisherResults.jobIds.length};
    if (args.offset === undefined) return summary;
    const scope = {clientId:mail.clientId,offerId:mail.offerId};
    const rows = await statsForJobs(ctx,scope,mail.publisherResults.jobIds.slice(args.offset,args.offset+100));
    return {...summary,reviews:await hydrateReviews(ctx,scope,rows.filter(row=>row.publisherId===mail.publisherId))};
  },
});

export const historyRows = internalQuery({
  args: { ...historyScope, jobIds: v.array(v.string()) },
  returns: v.array(reviewValidator),
  handler: async (ctx, args) => hydrateReviews(ctx, args, await statsForJobs(ctx, args, args.jobIds)),
});

export const history = action({
  args: {
    secret: v.string(), ...historyScope,
    filters: v.object({
      start: v.optional(v.number()), end: v.optional(v.number()), cursor: v.optional(v.string()),
      search: v.optional(v.string()), decision: v.optional(v.string()), result: v.optional(v.string()),
      batches: v.optional(v.string()), vertical: v.optional(v.string()), overview: v.optional(v.boolean()),
    }),
  },
  returns: v.any(),
  handler: async (ctx, { secret, filters, ...scope }): Promise<Omit<HistoryPage, 'jobIds'> & { reviews: Infer<typeof reviewValidator>[] }> => {
    requireSecret(secret);
    const rows: HistoryRow[] = [];
    let cursor: string | null = null;
    do {
      const chunk: { rows: HistoryRow[]; next: string | null } = await ctx.runQuery(internal.clientReviews.historyChunk, { ...scope, cursor });
      rows.push(...chunk.rows);
      cursor = chunk.next;
    } while (cursor !== null);

    const { jobIds, ...page } = historyPage(rows, filters);
    const reviews: Infer<typeof reviewValidator>[] = [];
    for (let i = 0; i < jobIds.length; i += 100) {
      const ids = jobIds.slice(i, i + 100);
      const part = await ctx.runQuery(internal.clientReviews.historyRows, { ...scope, jobIds: ids });
      if (part.length !== ids.length) throw new ConvexError('The review queue changed. Refresh to see the latest results.');
      reviews.push(...part);
    }
    return { ...page, reviews };
  },
});

export const batch = query({
  args: { ...historyScope, secret: v.string(), batchId: v.string() },
  returns: v.array(reviewValidator),
  handler: async (ctx, args) => {
    requireSecret(args.secret);
    const stats = await ctx.db.query('reviewOfferStats').withIndex('by_offer_batch', q =>
      q.eq('offerId', args.offerId).eq('batchId', args.batchId).eq('deletedAt', undefined).eq('status', 'complete')).take(MAX_BATCH_ITEMS + 1);
    if (stats.length > MAX_BATCH_ITEMS) throw new ConvexError('Batch exceeds the supported review count.');
    return hydrateReviews(ctx, args, stats.filter(row => visibleStat(row, args)));
  },
});


export const getDetail = query({
  args: {
    secret: v.string(),
    clientId: v.string(),
    offerId: v.string(),
    jobId: v.string(),
    previewPublisherId: v.optional(v.string()),
  },
  returns: v.any(),
  handler: async (ctx, args) => {
    requireSecret(args.secret);
    const stat = await ctx.db
      .query("reviewOfferStats")
      .withIndex("by_job_id_and_offer_id", (q) =>
        q.eq("jobId", args.jobId).eq("offerId", args.offerId)
      )
      .unique();
    if (stat?.withheld && !await canPreview(ctx, args.jobId, args.offerId, args.previewPublisherId)) return null;
    if (!stat || stat.deletedAt !== undefined || stat.status !== "complete") return null;
    const [review, storedReport, decision, previousDecision, evidence, textEvidence] = await Promise.all([
      ctx.db
        .query("reviews")
        .withIndex("by_job_id", (q) => q.eq("jobId", args.jobId))
        .unique(),
      ctx.db
        .query("reviewOfferReports")
        .withIndex("by_job_id_offer_id", (q) =>
          q.eq("jobId", args.jobId).eq("offerId", args.offerId)
        )
        .unique(),
      ctx.db
        .query("clientReviewDecisions")
        .withIndex("by_client_id_and_offer_id_and_job_id", (q) =>
          q
            .eq("clientId", args.clientId)
            .eq("offerId", args.offerId)
            .eq("jobId", args.jobId)
        )
        .unique(),
      ctx.db
        .query("clientReviewDecisionHistory")
        .withIndex("by_client_id_and_offer_id_and_job_id_and_archived_at", (q) =>
          q
            .eq("clientId", args.clientId)
            .eq("offerId", args.offerId)
            .eq("jobId", args.jobId)
        )
        .order("desc")
        .first(),
      ctx.db
        .query("reviewEvidenceFrames")
        .withIndex("by_job_id", (q) => q.eq("jobId", args.jobId))
        .unique(),
      ctx.db.query("learningEvidence")
        .withIndex("by_job_id_and_offer_id", q => q.eq("jobId", args.jobId).eq("offerId", args.offerId))
        .unique(),
    ]);
    if (!review || review.deletedAt !== undefined) return null;
    const report = objectValue(storedReport?.report) ?? offerReport(review.report, args.offerId);
    const aiStatus = normalizeResultStatus(stat.resultStatus);
    if (!report || !aiStatus) return null;
    const batch = review.batchId
      ? await ctx.db
          .query("reviewBatches")
          .withIndex("by_batch_id", (q) => q.eq("batchId", review.batchId!))
          .unique()
      : null;
    const preview = reportPreview(report, aiStatus);
    return {
      creativeText: creativeText(textEvidence?.evidence?.summary && textEvidence.evidence.media_type === 'landing_page'
        ? (await ctx.db.query('approvalEvidence').withIndex('by_job', q => q.eq('jobId', args.jobId)).unique())?.evidence
        : textEvidence?.evidence),
      evidenceFrames: (evidence?.frames ?? []).map((frame) => ({
        filename: frame.filename,
        timestamp: frame.timestamp ?? null,
      })),
      googleDriveUrl: driveUrl(review),
      report,
      review: {
        verification: publicCheck(await checkFor(ctx, args.jobId, args.offerId)),
        released: !stat.withheld,
        batchComplete: !review.batchId || Boolean(batch && batch.items.length >= batch.expectedCount && batch.items.every(item => ['complete', 'failed', 'upload_failed'].includes(item.status))),
        aiStatus,
        effectiveStatus: effectiveStatus(aiStatus, decision ?? undefined),
        batchCreatedAt: batch?.createdAt ?? review.createdAt,
        batchId: review.batchId ?? null,
        batchSourceLabel: review.batchId ? batch?.sourceLabel ?? null : null,
        createdAt: review.createdAt,
        decision: publicDecision(decision ?? undefined),
        fileName: review.fileName,
        issueSummary: issueSummary(report, aiStatus),
        jobId: review.jobId,
        mediaKind: mediaKind(review.fileName, review.hasCreative),
        preview: { ...preview, googleDriveUrl: driveUrl(review) },
        previousDecision: publicDecision(previousDecision ?? undefined),
        vertical: stat.vertical ?? classifyReviewVertical(review.fileName),
      },
    };
  },
});

export const hasReview = query({
  args: {
    secret: v.string(),
    offerId: v.string(),
    jobId: v.string(),
    previewPublisherId: v.optional(v.string()),
  },
  returns: v.boolean(),
  handler: async (ctx, args) => {
    requireSecret(args.secret);
    const stat = await ctx.db
      .query("reviewOfferStats")
      .withIndex("by_job_id_and_offer_id", (q) =>
        q.eq("jobId", args.jobId).eq("offerId", args.offerId)
      )
      .unique();
    if (stat?.withheld && !await canPreview(ctx, args.jobId, args.offerId, args.previewPublisherId)) return false;
    return Boolean(
      stat
      && stat.deletedAt === undefined
      && stat.status === "complete"
    );
  },
});

export const getReport = query({
  args: {
    secret: v.string(),
    clientId: v.string(),
    offerId: v.string(),
    jobId: v.string(),
    previewPublisherId: v.optional(v.string()),
  },
  returns: v.any(),
  handler: async (ctx, args) => {
    requireSecret(args.secret);
    const stat = await ctx.db
      .query("reviewOfferStats")
      .withIndex("by_job_id_and_offer_id", (q) =>
        q.eq("jobId", args.jobId).eq("offerId", args.offerId)
      )
      .unique();
    if (stat?.withheld && !await canPreview(ctx, args.jobId, args.offerId, args.previewPublisherId)) return null;
    if (!stat || stat.deletedAt !== undefined || stat.status !== "complete") {
      return null;
    }
    const stored = await ctx.db
      .query("reviewOfferReports")
      .withIndex("by_job_id_offer_id", (q) =>
        q.eq("jobId", args.jobId).eq("offerId", args.offerId)
      )
      .unique();
    if (stored) return stored.report;
    const review = await ctx.db
      .query("reviews")
      .withIndex("by_job_id", (q) => q.eq("jobId", args.jobId))
      .unique();
    if (!review || review.deletedAt !== undefined) return null;
    const report = review.report;
    if (!report || typeof report !== "object" || Array.isArray(report)) return null;
    const primaryOfferId = (report as { primary_offer_id?: unknown; offer_id?: unknown }).primary_offer_id
      ?? (report as { offer_id?: unknown }).offer_id
      ?? "acp";
    return primaryOfferId === args.offerId ? report : null;
  },
});

export const decisionFields = {
  decision: decisionValueValidator,
  feedbackReason: v.optional(feedbackReasonValidator),
  feedbackNote: v.optional(v.string()),
  feedbackScope: feedbackFields.feedbackScope,
  findingIndex: feedbackFields.findingIndex,
};
const decisionInput = v.object({
  ...decisionFields, clientId: v.string(), offerId: v.string(), jobId: v.string(), reviewer: v.optional(v.string()),
});

export const decide = mutation({
  args: { secret: v.string(), ...decisionInput.fields },
  returns: decisionValidator,
  handler: async (ctx, args) => {
    requireSecret(args.secret);
    return recordAdvertiserDecision(ctx, args);
  },
});

export async function recordAdvertiserDecision(ctx: MutationCtx, args: Infer<typeof decisionInput>, automatedVersion?: number) {
  const stat = await ctx.db
    .query("reviewOfferStats")
    .withIndex("by_job_id_and_offer_id", (q) =>
      q.eq("jobId", args.jobId).eq("offerId", args.offerId)
    )
    .unique();
  if (!stat || stat.withheld || stat.deletedAt !== undefined || stat.status !== "complete") {
    throw new ConvexError("Client review is unavailable");
  }
  const aiStatus = normalizeResultStatus(stat.resultStatus);
  if (!aiStatus) {
    throw new ConvexError("Client review result is unavailable");
  }
  const expectedDecision = aiStatus === 'yellow' ? null : aiStatus === "red" ? "disapproved" : "approved";
  const isOverride = expectedDecision !== null && expectedDecision !== args.decision;
  const feedbackNote = args.feedbackNote?.trim() ?? "";
  if (feedbackNote.length > MAX_FEEDBACK_NOTE_LENGTH) {
    throw new ConvexError(`Feedback note must be ${MAX_FEEDBACK_NOTE_LENGTH} characters or fewer`);
  }
  if (automatedVersion === undefined && isOverride && !args.feedbackReason) {
    throw new ConvexError("Tell us why your decision differs from AdChecked");
  }
  if (
    args.feedbackReason
    && CALIBRATION_FEEDBACK_REASONS.has(args.feedbackReason)
    && feedbackNote.length < 3
  ) {
    throw new ConvexError("Add a short note so AdChecked can learn the policy distinction");
  }
  const [storedReport, review] = await Promise.all([
    ctx.db
      .query("reviewOfferReports")
      .withIndex("by_job_id_offer_id", (q) =>
        q.eq("jobId", args.jobId).eq("offerId", args.offerId)
      )
      .unique(),
    ctx.db
      .query("reviews")
      .withIndex("by_job_id", (q) => q.eq("jobId", args.jobId))
      .unique(),
  ]);
  const report = storedReport?.report ?? offerReport(review?.report, args.offerId);
  const preview = reportPreview(report, aiStatus);
  const fullReport = objectValue(report);
  const findings = Array.isArray(fullReport?.findings) ? fullReport.findings : [];
  if (args.findingIndex !== undefined && (!Number.isSafeInteger(args.findingIndex) || args.findingIndex < 0 || args.findingIndex >= findings.length)) {
    throw new ConvexError('Choose a finding from this review.');
  }
  const existing = await ctx.db
    .query("clientReviewDecisions")
    .withIndex("by_client_id_and_offer_id_and_job_id", (q) =>
      q
        .eq("clientId", args.clientId)
        .eq("offerId", args.offerId)
        .eq("jobId", args.jobId)
    )
    .unique();
  const now = Date.now();
  const value = {
    clientId: args.clientId,
    aiFindings: preview.findings,
    learningFindings: findings.slice(0, 25).map(item => { const finding = objectValue(item); return { source: String(finding?.source ?? ''), evidence: String(finding?.evidence ?? '').slice(0, 300), policy_reason: String(finding?.policy_reason ?? '').slice(0, 300) }; }),
    aiStatus,
    aiSummary: preview.summary,
    ...(args.reviewer ? { reviewer: args.reviewer } : {}),
    decidedAt: now,
    decision: args.decision,
    jobId: args.jobId,
    offerId: args.offerId,
    updatedAt: now,
    ...(args.feedbackScope ? { feedbackScope: args.feedbackScope } : {}),
    ...(args.findingIndex !== undefined ? { findingIndex: args.findingIndex } : {}),
    ...(automatedVersion !== undefined ? { automated: true, guidelineVersion: automatedVersion } : typeof fullReport?.guideline_version === 'number' ? { guidelineVersion: fullReport.guideline_version } : {}),
    ...(typeof fullReport?.learning_version === 'number' ? { learningVersion: fullReport.learning_version } : {}),
    ...(feedbackNote ? { feedbackNote } : {}),
    ...(args.feedbackReason ? { feedbackReason: args.feedbackReason } : {}),
  };
  const unchanged = existing && existing.decision === value.decision && existing.feedbackNote === value.feedbackNote
    && existing.feedbackReason === value.feedbackReason && existing.feedbackScope === value.feedbackScope
    && existing.findingIndex === value.findingIndex;
  if (unchanged) return publicDecision(existing)!;
  if (existing) {
    await archiveDecision(ctx, existing, now);
    await ctx.db.replace(existing._id, { ...value, createdAt: existing.createdAt });
  } else {
    await ctx.db.insert("clientReviewDecisions", { ...value, createdAt: now });
  }
  await ctx.db.patch(stat._id, { updatedAt: now });
  if (automatedVersion === undefined) {
    await manualOverride(ctx, args.jobId, args.offerId);
    await enqueueLearning(ctx, args.offerId, Boolean(existing && !existing.automated));
  }
  await log(ctx, { advertiser: args.offerId, publisher: stat.publisherId ?? undefined, actor: args.reviewer ?? args.clientId,
    source: automatedVersion !== undefined ? 'automation' : args.reviewer?.includes(' API (') ? 'api' : 'dashboard',
    action: (existing ? existing.decision === args.decision ? 'Edited feedback · ' : 'Overrode decision · ' : '') +
      (args.decision === 'approved' ? 'Approved' : 'Rejected'), target: args.jobId, status: 200 });
  if (existing?.decision !== args.decision) await notifyDecision(ctx, args.jobId, args.offerId, args.decision, automatedVersion !== undefined);
  await queueDecisionNotification(ctx, args.jobId, args.offerId);
  if (existing?.decision !== args.decision) await queueStatusSync(ctx, args.jobId, args.offerId, args.decision);
  return {
    decidedAt: now,
    decision: args.decision,
    ...(feedbackNote ? { feedbackNote } : {}),
    ...(args.feedbackReason ? { feedbackReason: args.feedbackReason } : {}),
    ...(args.feedbackScope ? { feedbackScope: args.feedbackScope } : {}),
    ...(args.findingIndex !== undefined ? { findingIndex: args.findingIndex } : {}),
  };
}

export const listCalibrationExamples = query({
  args: {
    secret: v.string(),
    offerId: v.string(),
    limit: v.number(),
  },
  returns: v.array(calibrationExampleValidator),
  handler: async (ctx, args) => {
    requireSecret(args.secret);
    const limit = Math.max(1, Math.min(Math.floor(args.limit), 12));
    const decisions = await ctx.db
      .query("clientReviewDecisions")
      .withIndex("by_offer_id_and_decided_at", (q) => q.eq("offerId", args.offerId))
      .order("desc")
      .take(100);
    return decisions.flatMap((decision) => {
      if (
        !decision.aiStatus
        || !decision.aiSummary
        || !decision.feedbackReason
        || !decision.feedbackNote
        || !CALIBRATION_FEEDBACK_REASONS.has(decision.feedbackReason)
      ) {
        return [];
      }
      const expectedDecision = decision.aiStatus === "red" ? "disapproved" : "approved";
      if (decision.decision === expectedDecision) return [];
      return [{
        aiFindings: decision.aiFindings ?? [],
        aiStatus: decision.aiStatus,
        aiSummary: decision.aiSummary,
        decidedAt: decision.decidedAt,
        decision: decision.decision,
        feedbackNote: decision.feedbackNote,
        feedbackReason: decision.feedbackReason,
      }];
    }).slice(0, limit);
  },
});

export const clearDecision = mutation({
  args: {
    reviewer: v.optional(v.string()),
    secret: v.string(),
    clientId: v.string(),
    offerId: v.string(),
    jobId: v.string(),
  },
  returns: v.object({ cleared: v.boolean() }),
  handler: async (ctx, args) => {
    requireSecret(args.secret);
    const stat = await ctx.db
      .query("reviewOfferStats")
      .withIndex("by_job_id_and_offer_id", (q) =>
        q.eq("jobId", args.jobId).eq("offerId", args.offerId)
      )
      .unique();
    if (!stat || stat.withheld || stat.deletedAt !== undefined || stat.status !== "complete") {
      throw new Error("Client review is unavailable");
    }
    const existing = await ctx.db
      .query("clientReviewDecisions")
      .withIndex("by_client_id_and_offer_id_and_job_id", (q) =>
        q
          .eq("clientId", args.clientId)
          .eq("offerId", args.offerId)
          .eq("jobId", args.jobId)
      )
      .unique();
    if (!existing) return { cleared: false };
    const now = Date.now();
    await archiveDecision(ctx, existing, now);
    await ctx.db.delete(existing._id);
    await ctx.db.patch(stat._id, { updatedAt: now });
    await manualOverride(ctx, args.jobId, args.offerId);
    await log(ctx, { advertiser: args.offerId, publisher: stat.publisherId ?? undefined, actor: args.reviewer ?? args.clientId,
      source: 'dashboard', target: args.jobId, action: 'Reset decision to pending', status: 200 });
    if (!existing.automated) await enqueueLearning(ctx, args.offerId, true);
    await notifyDecision(ctx, args.jobId, args.offerId, 'pending', false);
    await queueDecisionNotification(ctx, args.jobId, args.offerId);
    await queueStatusSync(ctx, args.jobId, args.offerId, 'pending');
    return { cleared: true };
  },
});
