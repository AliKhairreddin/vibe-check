import { authorizedWebhook, settings as approvalSettings } from './approvalState.ts';
import { normalizeAllowedOrigins } from "./apiOrigins.ts";
import { paginationOptsValidator } from "convex/server";
import { type MutationCtx, type QueryCtx, mutation, query } from "./_generated/server.js";
import type { Doc } from "./_generated/dataModel";
import { v } from "convex/values";
import { assertApiLease } from "./apiJobState.ts";
import { classifyReviewVertical } from "./reviewVerticals.ts";

const API_SCOPES = new Set([
  "evidence:read",
  "history:read",
  "reports:download",
  "reviews:create",
  "reviews:delete",
  "reviews:release",
  "approvals:write:kissterra",
  "approval-emails:send",
  "reviews:read",
  "scans:read",
  "scans:write",
]);
const WEBHOOK_LEASE_MS = 2 * 60 * 1000;
const WEBHOOK_MAX_ATTEMPTS = 5;
const MONTH_KEY_PATTERN = /^\d{4}-(?:0[1-9]|1[0-2])$/;

function requireSecret(secret: string) {
  const expected = process.env.CONVEX_HTTP_SECRET;
  if (!expected || secret !== expected) throw new Error("Unauthorized");
}

function normalizeScopes(scopes: string[]) {
  const values = [...new Set(scopes.map((scope) => scope.trim()).filter(Boolean))].sort();
  if (!values.length || values.some((scope) => !API_SCOPES.has(scope) && !/^advertiser:manage:[a-z0-9][a-z0-9_-]{0,79}$/.test(scope))) {
    throw new Error("One or more API key scopes are invalid");
  }
  return values;
}

function publicKey(key: {
  createdAt: number;
  expiresAt?: number;
  keyId: string;
  lastUsedAt?: number;
  name: string;
  prefix: string;
  revokedAt?: number;
  scopes: string[];
  status: "active" | "revoked";
}) {
  return {
    created_at: key.createdAt,
    expires_at: key.expiresAt ?? null,
    key_id: key.keyId,
    last_used_at: key.lastUsedAt ?? null,
    name: key.name,
    prefix: key.prefix,
    revoked_at: key.revokedAt ?? null,
    scopes: key.scopes,
    status: key.status,
  };
}

function publicPartner(partner: {
  accountType?: "production" | "testing";
  allowedOrigins?: string[];
  allowedOfferIds: string[];
  allowCustomPolicy: boolean;
  concurrentReviewLimit: number;
  createdAt: number;
  description: string;
  maxUploadMb: number;
  monthlyReviewLimit: number;
  name: string;
  partnerId: string;
  retentionDays: number;
  sharedReviewOfferIds?: string[];
  status: "active" | "suspended";
  unlimitedConcurrency: boolean;
  unlimitedReviews: boolean;
  updatedAt: number;
  webhookSigningSecret?: string;
  webhookUrl?: string;
}) {
  return {
    account_type: partner.accountType ?? "production",
    allowed_origins: partner.allowedOrigins ?? [],
    allowed_offer_ids: partner.allowedOfferIds,
    allow_custom_policy: partner.allowCustomPolicy,
    concurrent_review_limit: partner.concurrentReviewLimit,
    created_at: partner.createdAt,
    description: partner.description,
    max_upload_mb: partner.maxUploadMb,
    monthly_review_limit: partner.monthlyReviewLimit,
    name: partner.name,
    partner_id: partner.partnerId,
    retention_days: partner.retentionDays,
    shared_review_offer_ids: partner.sharedReviewOfferIds ?? [],
    status: partner.status,
    unlimited_concurrency: partner.unlimitedConcurrency,
    unlimited_reviews: partner.unlimitedReviews,
    updated_at: partner.updatedAt,
    webhook_configured: Boolean(partner.webhookUrl && partner.webhookSigningSecret),
    webhook_url: partner.webhookUrl ?? null,
  };
}

type ReviewOfferStat = Doc<"reviewOfferStats">;

export function publicResultStatus(status: ReviewOfferStat["resultStatus"]) {
  if (status === "amber" || status === "orange") return "yellow";
  return status ?? null;
}

export async function advertiserDecisionFields(ctx: QueryCtx, stat?: ReviewOfferStat) {
  const released = Boolean(stat && !stat.withheld && stat.deletedAt === undefined);
  const row = released && stat ? await ctx.db.query("clientReviewDecisions")
    .withIndex("by_client_id_and_offer_id_and_job_id", q => q.eq("clientId", stat.offerId).eq("offerId", stat.offerId).eq("jobId", stat.jobId))
    .unique() : null;
  return {
    released, offer_id: stat?.offerId ?? null,
    decision: row?.decision ?? "pending" as const,
    decided_at: row?.decidedAt ?? null, reviewer: row?.reviewer ?? null,
    feedback_note: row?.feedbackNote ?? null, feedback_reason: row?.feedbackReason ?? null,
  };
}

function defaultResultSummary(status: "green" | "yellow" | "red") {
  if (status === "green") return "No policy issues were identified.";
  if (status === "red") return "Critical issue";
  return "Needs review";
}

function reviewPreview(
  review: Doc<"reviews">,
  stats: ReviewOfferStat[],
  preferredOfferId: string | null,
) {
  const stat = (
    preferredOfferId
      ? stats.find((candidate) => candidate.offerId === preferredOfferId)
      : null
  ) ?? stats[0] ?? null;
  const overallStatus = review.reportReady ? publicResultStatus(stat?.resultStatus) : null;
  const hasResult = overallStatus !== null;
  const hasCreative = review.hasCreative !== false;
  const jobId = review.jobId;
  return {
    finding_count: hasResult ? stat?.previewFindingCount ?? 0 : null,
    media_url: (
      hasCreative
      && review.sourceKind === "google_drive_file"
      && review.sourceStatus === "linked"
      && Boolean(review.sourceFileId)
    ) ? `/api/v1/reviews/${jobId}/media` : null,
    overall_status: overallStatus,
    summary: hasResult ? stat?.previewSummary ?? defaultResultSummary(overallStatus) : null,
    thumbnail_url: hasCreative && review.reportReady
      ? `/api/v1/reviews/${jobId}/thumbnail`
      : null,
    top_findings: hasResult ? stat?.previewFindings ?? [] : [],
  };
}

async function offerStatsForJob(ctx: QueryCtx, jobId: string) {
  return ctx.db
    .query("reviewOfferStats")
    .withIndex("by_job_id", (q) => q.eq("jobId", jobId))
    .take(10);
}

function publicReview(
  link: {
    createdAt: number;
    creativeName?: string;
    externalId?: string;
    fileName: string;
    fileSize?: number;
    jobId: string;
    mediaKind: string;
    status: "active" | "complete" | "failed" | "deleted";
    terminalAt?: number;
    updatedAt: number;
  },
  review: Doc<"reviews"> | null,
  stats: ReviewOfferStat[],
) {
  const deleted = link.status === "deleted" || review?.deletedAt !== undefined;
  const preview = review && !deleted
    ? reviewPreview(review, stats, review.primaryOfferId ?? review.offerIds?.[0] ?? null)
    : {
        finding_count: null,
        media_url: null,
        overall_status: null,
        summary: null,
        thumbnail_url: null,
        top_findings: [],
      };
  return {
    access_type: "owned",
    accessible_offer_ids: review?.offerIds ?? [],
    batch_id: review?.batchId ?? review?.apiBatchId ?? null,
    created_at: link.createdAt,
    creative_name: link.creativeName ?? null,
    external_id: link.externalId ?? null,
    file_name: link.fileName,
    file_size: link.fileSize ?? null,
    job_id: link.jobId,
    media_kind: link.mediaKind,
    message: deleted ? "Deleted" : review?.message ?? "Review unavailable",
    offer_ids: review?.offerIds ?? [],
    ...preview,
    primary_offer_id: review?.primaryOfferId ?? null,
    progress: deleted ? 100 : review?.progress ?? (link.status === "active" ? 0 : 100),
    report_ready: deleted ? false : review?.reportReady ?? false,
    result_url: `/api/v1/reviews/${link.jobId}/result`,
    review_id: link.jobId,
    status: deleted ? "deleted" : review?.status ?? link.status,
    terminal_at: link.terminalAt ?? null,
    updated_at: Math.max(link.updatedAt, review?.updatedAt ?? 0),
    vertical: review?.vertical ?? classifyReviewVertical(review?.fileName ?? link.fileName),
  };
}

function reviewMediaKind(review: Doc<"reviews">) {
  if (review.hasCreative === false) return "copy_only";
  const suffix = review.fileName.toLocaleLowerCase().match(/\.[^.]+$/)?.[0];
  return suffix && [".jpg", ".jpeg", ".png", ".webp"].includes(suffix) ? "image" : "video";
}

function publicSharedReview(
  review: Doc<"reviews">,
  accessibleOfferIds: string[],
  stats: ReviewOfferStat[],
) {
  const primaryOfferId = review.primaryOfferId && accessibleOfferIds.includes(review.primaryOfferId)
    ? review.primaryOfferId
    : accessibleOfferIds[0] ?? null;
  const preview = reviewPreview(review, stats, primaryOfferId);
  return {
    access_type: "shared_offer",
    accessible_offer_ids: accessibleOfferIds,
    batch_id: review.batchId ?? review.apiBatchId ?? null,
    created_at: review.createdAt,
    creative_name: null,
    external_id: null,
    file_name: review.fileName,
    file_size: review.fileSize ?? null,
    job_id: review.jobId,
    media_kind: reviewMediaKind(review),
    message: review.message,
    offer_ids: accessibleOfferIds,
    ...preview,
    primary_offer_id: primaryOfferId,
    progress: review.progress,
    report_ready: review.reportReady,
    result_url: primaryOfferId
      ? `/api/v1/reviews/${review.jobId}/result?offer_id=${encodeURIComponent(primaryOfferId)}`
      : `/api/v1/reviews/${review.jobId}/result`,
    review_id: review.jobId,
    status: review.status,
    terminal_at: ["complete", "failed"].includes(review.status) ? review.updatedAt : null,
    updated_at: review.updatedAt,
    vertical: review.vertical ?? classifyReviewVertical(review.fileName),
  };
}

async function sharedOfferStatsForJob(
  ctx: QueryCtx,
  partner: Doc<"apiPartners">,
  jobId: string,
) {
  const permitted = new Set(partner.sharedReviewOfferIds ?? []);
  if (!permitted.size) return [];
  const stats = await ctx.db
    .query("reviewOfferStats")
    .withIndex("by_job_id", (q) => q.eq("jobId", jobId))
    .take(10);
  return stats
    .filter((stat) => stat.deletedAt === undefined && !stat.withheld && permitted.has(stat.offerId))
    .sort((left, right) => left.offerId.localeCompare(right.offerId));
}

function publicScanAd(scan: Doc<"apiScanAds">) {
  return {
    account_id: scan.accountId ?? null,
    account_name: scan.accountName ?? null,
    ad_id: scan.externalAdId,
    ad_set_id: scan.adSetId ?? null,
    ad_set_name: scan.adSetName ?? null,
    campaign_id: scan.campaignId ?? null,
    campaign_name: scan.campaignName ?? null,
    content_fingerprint: scan.contentFingerprint,
    creative_name: scan.creativeName ?? null,
    current_review_id: scan.currentReviewId,
    fields_sha256: scan.fieldsSha256,
    first_observed_at: scan.firstObservedAt,
    last_changed_at: scan.lastChangedAt,
    last_observed_at: scan.lastObservedAt,
    media_sha256: scan.mediaSha256,
    scan_count: scan.scanCount,
  };
}

function publicScanObservation(observation: Doc<"apiScanObservations">) {
  return {
    ad_id: observation.externalAdId,
    change_status: observation.changeStatus,
    content_fingerprint: observation.contentFingerprint,
    fields_sha256: observation.fieldsSha256,
    media_sha256: observation.mediaSha256,
    observation_id: observation.observationId,
    observed_at: observation.observedAt,
    expires_at: observation.expiresAt,
    previous_content_fingerprint: observation.previousContentFingerprint ?? null,
    review_created: observation.reviewCreated,
    review_id: observation.reviewId,
  };
}

export async function finalizeReviewRecord(
  ctx: MutationCtx,
  link: Doc<"apiReviewLinks">,
  status: "complete" | "failed",
) {
  if (link.status !== "active") return { finalized: false, reason: "already_terminal" };
  const now = Date.now();
  await ctx.db.patch(link._id, { status, terminalAt: now, updatedAt: now });
  const partner = await ctx.db
    .query("apiPartners")
    .withIndex("by_partner_id", (q) => q.eq("partnerId", link.partnerId))
    .unique();
  let deliveryId: string | null = null;
  if (partner?.webhookUrl && partner.webhookSigningSecret) {
    deliveryId = `evt_${crypto.randomUUID().replace(/-/g, "")}`;
    const eventType = status === "complete" ? "review.completed" : "review.failed";
    const payload = {
      created_at: new Date(now).toISOString(),
      data: {
        creative_name: link.creativeName ?? null,
        external_id: link.externalId ?? null,
        job_id: link.jobId,
        result_url: `/api/v1/reviews/${link.jobId}/result`,
        review_id: link.jobId,
        status,
      },
      event_id: deliveryId,
      type: eventType,
    };
    await ctx.db.insert("apiWebhookDeliveries", {
      attempts: 0,
      createdAt: now,
      deliveryId,
      eventType,
      jobId: link.jobId,
      nextAttemptAt: now,
      partnerId: link.partnerId,
      payload,
      status: "pending",
      updatedAt: now,
    });
  }
  return { delivery_id: deliveryId, finalized: true };
}

export const list = query({
  args: { monthKey: v.string(), secret: v.string() },
  returns: v.any(),
  handler: async (ctx, args) => {
    requireSecret(args.secret);
    if (!MONTH_KEY_PATTERN.test(args.monthKey)) {
      throw new Error("Month key must use YYYY-MM format");
    }
    const partners = await ctx.db.query("apiPartners").order("desc").take(100);
    return await Promise.all(partners.map(async (partner) => {
      const keys = await ctx.db
        .query("apiKeys")
        .withIndex("by_partner_id", (q) => q.eq("partnerId", partner.partnerId))
        .order("desc")
        .take(100);
      const usage = await ctx.db
        .query("apiMonthlyUsage")
        .withIndex("by_partner_id_and_month_key", (q) =>
          q.eq("partnerId", partner.partnerId).eq("monthKey", args.monthKey)
        )
        .unique();
      const active = await ctx.db
        .query("apiReviewLinks")
        .withIndex("by_partner_id_and_status_and_created_at", (q) =>
          q.eq("partnerId", partner.partnerId).eq("status", "active")
        )
        .take(partner.unlimitedConcurrency ? 1_000 : partner.concurrentReviewLimit + 1);
      return {
        ...publicPartner(partner),
        active_reviews: active.length,
        keys: keys.map(publicKey),
        month_key: args.monthKey,
        monthly_reviews_created: usage?.reviewsCreated ?? 0,
      };
    }));
  },
});

export const upsert = mutation({
  args: {
    accountType: v.optional(v.union(v.literal("production"), v.literal("testing"))),
    allowedOrigins: v.optional(v.array(v.string())),
    allowedOfferIds: v.array(v.string()),
    allowCustomPolicy: v.boolean(),
    concurrentReviewLimit: v.number(),
    description: v.string(),
    maxUploadMb: v.number(),
    monthlyReviewLimit: v.number(),
    name: v.string(),
    partnerId: v.string(),
    retentionDays: v.number(),
    sharedReviewOfferIds: v.optional(v.array(v.string())),
    secret: v.string(),
    status: v.union(v.literal("active"), v.literal("suspended")),
    unlimitedConcurrency: v.boolean(),
    unlimitedReviews: v.boolean(),
    webhookUrl: v.optional(v.string()),
  },
  returns: v.any(),
  handler: async (ctx, args) => {
    requireSecret(args.secret);
    const existing = await ctx.db
      .query("apiPartners")
      .withIndex("by_partner_id", (q) => q.eq("partnerId", args.partnerId))
      .unique();
    const allowedOrigins = normalizeAllowedOrigins(args.allowedOrigins ?? existing?.allowedOrigins ?? []);
    const now = Date.now();
    const value = {
      accountType: args.accountType ?? existing?.accountType ?? "production",
      allowedOrigins,
      allowedOfferIds: [...new Set(args.allowedOfferIds)].sort(),
      allowCustomPolicy: args.allowCustomPolicy,
      concurrentReviewLimit: args.concurrentReviewLimit,
      description: args.description,
      maxUploadMb: args.maxUploadMb,
      monthlyReviewLimit: args.monthlyReviewLimit,
      name: args.name,
      partnerId: args.partnerId,
      retentionDays: args.retentionDays,
      sharedReviewOfferIds: [
        ...new Set(args.sharedReviewOfferIds ?? existing?.sharedReviewOfferIds ?? []),
      ].sort(),
      status: args.status,
      unlimitedConcurrency: args.unlimitedConcurrency,
      unlimitedReviews: args.unlimitedReviews,
      updatedAt: now,
      webhookSigningSecret: args.webhookUrl && args.webhookUrl === existing?.webhookUrl
        ? existing.webhookSigningSecret
        : undefined,
      webhookUrl: args.webhookUrl,
    };
    if (existing) await ctx.db.patch(existing._id, value);
    else await ctx.db.insert("apiPartners", { ...value, createdAt: now });
    const oldOrigins = await ctx.db.query("apiAllowedOrigins")
      .withIndex("by_partner_id", q => q.eq("partnerId", args.partnerId)).take(21);
    for (const row of oldOrigins) await ctx.db.delete(row._id);
    for (const origin of allowedOrigins) {
      await ctx.db.insert("apiAllowedOrigins", { origin, partnerId: args.partnerId, active: args.status === 'active' });
    }
    return publicPartner({ ...existing, ...value, createdAt: existing?.createdAt ?? now });
  },
});

export const rotateWebhookSecret = mutation({
  args: {
    partnerId: v.string(),
    secret: v.string(),
    webhookSigningSecret: v.string(),
  },
  returns: v.any(),
  handler: async (ctx, args) => {
    requireSecret(args.secret);
    const partner = await ctx.db
      .query("apiPartners")
      .withIndex("by_partner_id", (q) => q.eq("partnerId", args.partnerId))
      .unique();
    if (!partner) throw new Error("API partner not found");
    if (!partner.webhookUrl) throw new Error("Save a webhook URL before creating its secret");
    await ctx.db.patch(partner._id, {
      webhookSigningSecret: args.webhookSigningSecret,
      updatedAt: Date.now(),
    });
    return { partner_id: partner.partnerId, webhook_configured: true };
  },
});

export const issueKey = mutation({
  args: {
    expiresAt: v.optional(v.number()),
    keyId: v.string(),
    name: v.string(),
    partnerId: v.string(),
    prefix: v.string(),
    scopes: v.array(v.string()),
    secret: v.string(),
    tokenHash: v.string(),
  },
  returns: v.any(),
  handler: async (ctx, args) => {
    requireSecret(args.secret);
    const partner = await ctx.db
      .query("apiPartners")
      .withIndex("by_partner_id", (q) => q.eq("partnerId", args.partnerId))
      .unique();
    if (!partner) throw new Error("API partner not found");
    if (args.scopes.some(scope => scope.startsWith('advertiser:manage:') && !partner.sharedReviewOfferIds?.includes(scope.split(':')[2]))) {
      throw new Error('Advertiser management requires shared history for this offer');
    }
    const duplicate = await ctx.db
      .query("apiKeys")
      .withIndex("by_token_hash", (q) => q.eq("tokenHash", args.tokenHash))
      .unique();
    if (duplicate) throw new Error("API key token already exists");
    const now = Date.now();
    const value = {
      createdAt: now,
      expiresAt: args.expiresAt,
      keyId: args.keyId,
      name: args.name,
      partnerId: args.partnerId,
      prefix: args.prefix,
      scopes: normalizeScopes(args.scopes),
      status: "active" as const,
      tokenHash: args.tokenHash,
      updatedAt: now,
    };
    await ctx.db.insert("apiKeys", value);
    return publicKey(value);
  },
});

export const revokeKey = mutation({
  args: { keyId: v.string(), partnerId: v.string(), secret: v.string() },
  returns: v.any(),
  handler: async (ctx, args) => {
    requireSecret(args.secret);
    const key = await ctx.db
      .query("apiKeys")
      .withIndex("by_key_id", (q) => q.eq("keyId", args.keyId))
      .unique();
    if (!key || key.partnerId !== args.partnerId) throw new Error("API key not found");
    const now = Date.now();
    if (key.status !== "revoked") {
      await ctx.db.patch(key._id, { revokedAt: now, status: "revoked", updatedAt: now });
    }
    return { key_id: key.keyId, revoked_at: key.revokedAt ?? now, status: "revoked" };
  },
});

export const authenticate = mutation({
  args: { now: v.number(), secret: v.string(), tokenHash: v.string() },
  returns: v.any(),
  handler: async (ctx, args) => {
    requireSecret(args.secret);
    const key = await ctx.db
      .query("apiKeys")
      .withIndex("by_token_hash", (q) => q.eq("tokenHash", args.tokenHash))
      .unique();
    if (!key || key.status !== "active" || (key.expiresAt ?? Number.MAX_SAFE_INTEGER) <= args.now) {
      return null;
    }
    const partner = await ctx.db
      .query("apiPartners")
      .withIndex("by_partner_id", (q) => q.eq("partnerId", key.partnerId))
      .unique();
    if (!partner || partner.status !== "active") return null;
    if (!key.lastUsedAt || key.lastUsedAt < args.now - 5 * 60 * 1000) {
      await ctx.db.patch(key._id, { lastUsedAt: args.now, updatedAt: args.now });
    }
    const monthKey = new Date(args.now).toISOString().slice(0, 7);
    const usage = await ctx.db
      .query("apiMonthlyUsage")
      .withIndex("by_partner_id_and_month_key", (q) =>
        q.eq("partnerId", partner.partnerId).eq("monthKey", monthKey)
      )
      .unique();
    return {
      ...publicPartner(partner),
      api_key_id: key.keyId,
      api_key_name: key.name,
      api_key_prefix: key.prefix,
      month_key: monthKey,
      monthly_reviews_created: usage?.reviewsCreated ?? 0,
      scopes: key.scopes,
    };
  },
});

export const claimReview = mutation({
  args: {
    requestedOfferId: v.optional(v.string()),
    routeId: v.optional(v.string()),
    offerName: v.optional(v.string()),
    apiKeyId: v.string(),
    creativeName: v.optional(v.string()),
    externalId: v.optional(v.string()),
    fileName: v.string(),
    fileSize: v.optional(v.number()),
    idempotencyKey: v.optional(v.string()),
    jobId: v.string(),
    mediaKind: v.string(),
    partnerId: v.string(),
    secret: v.string(),
  },
  returns: v.any(),
  handler: async (ctx, args) => {
    requireSecret(args.secret);
    const partner = await ctx.db
      .query("apiPartners")
      .withIndex("by_partner_id", (q) => q.eq("partnerId", args.partnerId))
      .unique();
    const key = await ctx.db
      .query("apiKeys")
      .withIndex("by_key_id", (q) => q.eq("keyId", args.apiKeyId))
      .unique();
    if (!partner || partner.status !== "active" || !key || key.status !== "active") {
      throw new Error("API credentials are no longer active");
    }
    if (key.partnerId !== partner.partnerId || !key.scopes.includes("reviews:create")) {
      throw new Error("API key is not permitted to create reviews");
    }
    if (args.idempotencyKey) {
      const duplicate = await ctx.db
        .query("apiReviewLinks")
        .withIndex("by_partner_id_and_idempotency_key", (q) =>
          q.eq("partnerId", partner.partnerId).eq("idempotencyKey", args.idempotencyKey)
        )
        .unique();
      if (duplicate) {
        if (duplicate.requestedOfferId !== args.requestedOfferId || duplicate.routeId !== args.routeId) throw new Error("Idempotency-Key was already used for a different offer");
        return { created: false, review_id: duplicate.jobId };
      }
    }
    if (!partner.unlimitedConcurrency) {
      const active = await ctx.db
        .query("apiReviewLinks")
        .withIndex("by_partner_id_and_status_and_created_at", (q) =>
          q.eq("partnerId", partner.partnerId).eq("status", "active")
        )
        .take(partner.concurrentReviewLimit);
      if (active.length >= partner.concurrentReviewLimit) {
        throw new Error("Concurrent review limit reached");
      }
    }
    const now = Date.now();
    const monthKey = new Date(now).toISOString().slice(0, 7);
    const usage = await ctx.db
      .query("apiMonthlyUsage")
      .withIndex("by_partner_id_and_month_key", (q) =>
        q.eq("partnerId", partner.partnerId).eq("monthKey", monthKey)
      )
      .unique();
    const reviewsCreated = usage?.reviewsCreated ?? 0;
    if (!partner.unlimitedReviews && reviewsCreated >= partner.monthlyReviewLimit) {
      throw new Error("Monthly review limit reached");
    }
    const existingJob = await ctx.db
      .query("apiReviewLinks")
      .withIndex("by_job_id", (q) => q.eq("jobId", args.jobId))
      .unique();
    if (existingJob) throw new Error("Review ID already exists");
    await ctx.db.insert("apiReviewLinks", {
      requestedOfferId: args.requestedOfferId,
      routeId: args.routeId,
      offerName: args.offerName,
      apiKeyId: key.keyId,
      createdAt: now,
      creativeName: args.creativeName,
      externalId: args.externalId,
      fileName: args.fileName,
      fileSize: args.fileSize,
      idempotencyKey: args.idempotencyKey,
      jobId: args.jobId,
      mediaKind: args.mediaKind,
      partnerId: partner.partnerId,
      status: "active",
      updatedAt: now,
    });
    if (usage) {
      await ctx.db.patch(usage._id, { reviewsCreated: reviewsCreated + 1, updatedAt: now });
    } else {
      await ctx.db.insert("apiMonthlyUsage", {
        createdAt: now,
        monthKey,
        partnerId: partner.partnerId,
        reviewsCreated: 1,
        updatedAt: now,
      });
    }
    return {
      created: true,
      month_key: monthKey,
      monthly_limit: partner.monthlyReviewLimit,
      monthly_reviews_created: reviewsCreated + 1,
      review_id: args.jobId,
    };
  },
});

export const claimScanReview = mutation({
  args: {
    accountId: v.optional(v.string()),
    accountName: v.optional(v.string()),
    adSetId: v.optional(v.string()),
    adSetName: v.optional(v.string()),
    apiKeyId: v.string(),
    campaignId: v.optional(v.string()),
    campaignName: v.optional(v.string()),
    contentFingerprint: v.string(),
    creativeName: v.optional(v.string()),
    externalAdId: v.string(),
    fieldsSha256: v.string(),
    fileName: v.string(),
    fileSize: v.number(),
    jobId: v.string(),
    mediaKind: v.string(),
    mediaSha256: v.string(),
    observationId: v.string(),
    partnerId: v.string(),
    secret: v.string(),
  },
  returns: v.any(),
  handler: async (ctx, args) => {
    requireSecret(args.secret);
    const partner = await ctx.db
      .query("apiPartners")
      .withIndex("by_partner_id", (q) => q.eq("partnerId", args.partnerId))
      .unique();
    const key = await ctx.db
      .query("apiKeys")
      .withIndex("by_key_id", (q) => q.eq("keyId", args.apiKeyId))
      .unique();
    if (!partner || partner.status !== "active" || !key || key.status !== "active") {
      throw new Error("API credentials are no longer active");
    }
    if (key.partnerId !== partner.partnerId || !key.scopes.includes("scans:write")) {
      throw new Error("API key is not permitted to submit creative scans");
    }

    const current = await ctx.db
      .query("apiScanAds")
      .withIndex("by_partner_id_and_external_ad_id", (q) =>
        q.eq("partnerId", partner.partnerId).eq("externalAdId", args.externalAdId)
      )
      .unique();
    const now = Date.now();
    const previousContentFingerprint = current?.contentFingerprint;
    let reusable = false;
    if (current?.contentFingerprint === args.contentFingerprint) {
      const [link, review] = await Promise.all([
        ctx.db
          .query("apiReviewLinks")
          .withIndex("by_job_id", (q) => q.eq("jobId", current.currentReviewId))
          .unique(),
        ctx.db
          .query("reviews")
          .withIndex("by_job_id", (q) => q.eq("jobId", current.currentReviewId))
          .unique(),
      ]);
      reusable = Boolean(
        link
        && link.partnerId === partner.partnerId
        && (link.status === "active" || link.status === "complete")
        && review?.deletedAt === undefined
        && review?.status !== "failed"
      );
    }

    if (current && reusable) {
      await ctx.db.insert("apiScanObservations", {
        apiKeyId: key.keyId,
        changeStatus: "unchanged",
        contentFingerprint: args.contentFingerprint,
        externalAdId: args.externalAdId,
        expiresAt: now + partner.retentionDays * 24 * 60 * 60 * 1000,
        fieldsSha256: args.fieldsSha256,
        mediaSha256: args.mediaSha256,
        observationId: args.observationId,
        observedAt: now,
        partnerId: partner.partnerId,
        previousContentFingerprint,
        reviewCreated: false,
        reviewId: current.currentReviewId,
      });
      await ctx.db.patch(current._id, {
        accountId: args.accountId,
        accountName: args.accountName,
        adSetId: args.adSetId,
        adSetName: args.adSetName,
        apiKeyId: key.keyId,
        campaignId: args.campaignId,
        campaignName: args.campaignName,
        creativeName: args.creativeName,
        lastObservedAt: now,
        scanCount: current.scanCount + 1,
      });
      return {
        change_status: "unchanged",
        content_fingerprint: args.contentFingerprint,
        created: false,
        fields_sha256: args.fieldsSha256,
        media_sha256: args.mediaSha256,
        observation_id: args.observationId,
        observed_at: now,
        previous_content_fingerprint: previousContentFingerprint ?? null,
        review_id: current.currentReviewId,
      };
    }

    if (!partner.unlimitedConcurrency) {
      const active = await ctx.db
        .query("apiReviewLinks")
        .withIndex("by_partner_id_and_status_and_created_at", (q) =>
          q.eq("partnerId", partner.partnerId).eq("status", "active")
        )
        .take(partner.concurrentReviewLimit);
      if (active.length >= partner.concurrentReviewLimit) {
        throw new Error("Concurrent review limit reached");
      }
    }
    const monthKey = new Date(now).toISOString().slice(0, 7);
    const usage = await ctx.db
      .query("apiMonthlyUsage")
      .withIndex("by_partner_id_and_month_key", (q) =>
        q.eq("partnerId", partner.partnerId).eq("monthKey", monthKey)
      )
      .unique();
    const reviewsCreated = usage?.reviewsCreated ?? 0;
    if (!partner.unlimitedReviews && reviewsCreated >= partner.monthlyReviewLimit) {
      throw new Error("Monthly review limit reached");
    }
    const existingJob = await ctx.db
      .query("apiReviewLinks")
      .withIndex("by_job_id", (q) => q.eq("jobId", args.jobId))
      .unique();
    if (existingJob) throw new Error("Review ID already exists");

    let changeStatus:
      | "new"
      | "media_changed"
      | "fields_changed"
      | "media_and_fields_changed"
      | "retry";
    if (!current) changeStatus = "new";
    else if (current.contentFingerprint === args.contentFingerprint) changeStatus = "retry";
    else if (current.mediaSha256 !== args.mediaSha256 && current.fieldsSha256 !== args.fieldsSha256) {
      changeStatus = "media_and_fields_changed";
    } else if (current.mediaSha256 !== args.mediaSha256) changeStatus = "media_changed";
    else changeStatus = "fields_changed";

    await ctx.db.insert("apiReviewLinks", {
      apiKeyId: key.keyId,
      createdAt: now,
      creativeName: args.creativeName,
      externalId: args.externalAdId,
      fileName: args.fileName,
      fileSize: args.fileSize,
      jobId: args.jobId,
      mediaKind: args.mediaKind,
      partnerId: partner.partnerId,
      status: "active",
      updatedAt: now,
    });
    if (usage) {
      await ctx.db.patch(usage._id, { reviewsCreated: reviewsCreated + 1, updatedAt: now });
    } else {
      await ctx.db.insert("apiMonthlyUsage", {
        createdAt: now,
        monthKey,
        partnerId: partner.partnerId,
        reviewsCreated: 1,
        updatedAt: now,
      });
    }
    const scanValue = {
      accountId: args.accountId,
      accountName: args.accountName,
      adSetId: args.adSetId,
      adSetName: args.adSetName,
      apiKeyId: key.keyId,
      campaignId: args.campaignId,
      campaignName: args.campaignName,
      contentFingerprint: args.contentFingerprint,
      creativeName: args.creativeName,
      currentReviewId: args.jobId,
      externalAdId: args.externalAdId,
      fieldsSha256: args.fieldsSha256,
      lastObservedAt: now,
      mediaSha256: args.mediaSha256,
      partnerId: partner.partnerId,
    };
    if (current) {
      await ctx.db.patch(current._id, {
        ...scanValue,
        lastChangedAt: changeStatus === "retry" ? current.lastChangedAt : now,
        scanCount: current.scanCount + 1,
      });
    } else {
      await ctx.db.insert("apiScanAds", {
        ...scanValue,
        firstObservedAt: now,
        lastChangedAt: now,
        scanCount: 1,
      });
    }
    await ctx.db.insert("apiScanObservations", {
      apiKeyId: key.keyId,
      changeStatus,
      contentFingerprint: args.contentFingerprint,
      externalAdId: args.externalAdId,
      expiresAt: now + partner.retentionDays * 24 * 60 * 60 * 1000,
      fieldsSha256: args.fieldsSha256,
      mediaSha256: args.mediaSha256,
      observationId: args.observationId,
      observedAt: now,
      partnerId: partner.partnerId,
      previousContentFingerprint,
      reviewCreated: true,
      reviewId: args.jobId,
    });
    return {
      change_status: changeStatus,
      content_fingerprint: args.contentFingerprint,
      created: true,
      fields_sha256: args.fieldsSha256,
      media_sha256: args.mediaSha256,
      month_key: monthKey,
      monthly_limit: partner.monthlyReviewLimit,
      monthly_reviews_created: reviewsCreated + 1,
      observation_id: args.observationId,
      observed_at: now,
      previous_content_fingerprint: previousContentFingerprint ?? null,
      review_id: args.jobId,
    };
  },
});

export const getScanAd = query({
  args: { externalAdId: v.string(), partnerId: v.string(), secret: v.string() },
  returns: v.any(),
  handler: async (ctx, args) => {
    requireSecret(args.secret);
    const scan = await ctx.db
      .query("apiScanAds")
      .withIndex("by_partner_id_and_external_ad_id", (q) =>
        q.eq("partnerId", args.partnerId).eq("externalAdId", args.externalAdId)
      )
      .unique();
    return scan ? publicScanAd(scan) : null;
  },
});

export const listScanAds = query({
  args: {
    paginationOpts: paginationOptsValidator,
    partnerId: v.string(),
    secret: v.string(),
  },
  returns: v.any(),
  handler: async (ctx, args) => {
    requireSecret(args.secret);
    const result = await ctx.db
      .query("apiScanAds")
      .withIndex("by_partner_id_and_last_observed_at", (q) => q.eq("partnerId", args.partnerId))
      .order("desc")
      .paginate(args.paginationOpts);
    return { ...result, page: result.page.map(publicScanAd) };
  },
});

export const listScanObservations = query({
  args: {
    externalAdId: v.string(),
    paginationOpts: paginationOptsValidator,
    partnerId: v.string(),
    secret: v.string(),
  },
  returns: v.any(),
  handler: async (ctx, args) => {
    requireSecret(args.secret);
    const result = await ctx.db
      .query("apiScanObservations")
      .withIndex("by_partner_id_and_external_ad_id_and_observed_at", (q) =>
        q.eq("partnerId", args.partnerId).eq("externalAdId", args.externalAdId)
      )
      .order("desc")
      .paginate(args.paginationOpts);
    return { ...result, page: result.page.map(publicScanObservation) };
  },
});

export const getReview = query({
  args: { jobId: v.string(), partnerId: v.string(), secret: v.string() },
  returns: v.any(),
  handler: async (ctx, args) => {
    requireSecret(args.secret);
    const link = await ctx.db
      .query("apiReviewLinks")
      .withIndex("by_job_id", (q) => q.eq("jobId", args.jobId))
      .unique();
    if (!link || link.partnerId !== args.partnerId) return null;
    const [review, stats] = await Promise.all([
      ctx.db
        .query("reviews")
        .withIndex("by_job_id", (q) => q.eq("jobId", args.jobId))
        .unique(),
      offerStatsForJob(ctx, args.jobId),
    ]);
    return publicReview(link, review, stats);
  },
});

export const getAccessibleReview = query({
  args: { jobId: v.string(), partnerId: v.string(), secret: v.string() },
  returns: v.any(),
  handler: async (ctx, args) => {
    requireSecret(args.secret);
    const [link, partner] = await Promise.all([
      ctx.db
        .query("apiReviewLinks")
        .withIndex("by_job_id", (q) => q.eq("jobId", args.jobId))
        .unique(),
      ctx.db
        .query("apiPartners")
        .withIndex("by_partner_id", (q) => q.eq("partnerId", args.partnerId))
        .unique(),
    ]);
    if (!partner || partner.status !== "active") return null;
    const review = await ctx.db
      .query("reviews")
      .withIndex("by_job_id", (q) => q.eq("jobId", args.jobId))
      .unique();
    if (link?.partnerId === args.partnerId) {
      const stats = await offerStatsForJob(ctx, args.jobId);
      return publicReview(link, review, stats);
    }
    if (!review || review.deletedAt !== undefined) return null;
    const accessibleStats = await sharedOfferStatsForJob(ctx, partner, args.jobId);
    const accessibleOfferIds = accessibleStats.map((stat) => stat.offerId);
    return accessibleOfferIds.length
      ? publicSharedReview(review, accessibleOfferIds, accessibleStats)
      : null;
  },
});

export const listReviews = query({
  args: {
    paginationOpts: paginationOptsValidator,
    partnerId: v.string(),
    secret: v.string(),
  },
  returns: v.any(),
  handler: async (ctx, args) => {
    requireSecret(args.secret);
    const result = await ctx.db
      .query("apiReviewLinks")
      .withIndex("by_partner_id_and_created_at", (q) => q.eq("partnerId", args.partnerId))
      .order("desc")
      .paginate(args.paginationOpts);
    const page = await Promise.all(result.page.map(async (link) => {
      const [review, stats] = await Promise.all([
        ctx.db
          .query("reviews")
          .withIndex("by_job_id", (q) => q.eq("jobId", link.jobId))
          .unique(),
        offerStatsForJob(ctx, link.jobId),
      ]);
      const item = publicReview(link, review, stats);
      const stat = stats.find(row => row.offerId === (link.requestedOfferId ?? item.primary_offer_id)) ?? stats[0];
      const current = item.status === "deleted" ? undefined : stat;
      return { ...item, ...await advertiserDecisionFields(ctx, current), updated_at: Math.max(item.updated_at, current?.updatedAt ?? 0) };
    }));
    return { ...result, page };
  },
});

export const listSharedOfferReviews = query({
  args: {
    offerId: v.string(),
    paginationOpts: paginationOptsValidator,
    partnerId: v.string(),
    secret: v.string(),
    vertical: v.optional(v.string()),
    updatedAfter: v.optional(v.number()),
  },
  returns: v.any(),
  handler: async (ctx, args) => {
    requireSecret(args.secret);
    const partner = await ctx.db
      .query("apiPartners")
      .withIndex("by_partner_id", (q) => q.eq("partnerId", args.partnerId))
      .unique();
    if (
      !partner
      || partner.status !== "active"
      || !(partner.sharedReviewOfferIds ?? []).includes(args.offerId)
    ) {
      throw new Error("API partner is not permitted to read this offer's shared review history");
    }
    // Filter before pagination so unrelated verticals cannot consume the page.
    // syncReviewOfferStats and its existing backfill maintain the stored vertical.
    const table = ctx.db.query("reviewOfferStats");
    let reviews;
    if (args.updatedAfter !== undefined) {
      const since = args.updatedAfter;
      reviews = args.vertical
        ? table.withIndex("by_offer_visibility_vertical_updated", q => q.eq("offerId", args.offerId).eq("deletedAt", undefined).eq("withheld", undefined).eq("vertical", args.vertical).gte("updatedAt", since))
        : table.withIndex("by_offer_visibility_updated", q => q.eq("offerId", args.offerId).eq("deletedAt", undefined).eq("withheld", undefined).gte("updatedAt", since));
    } else {
      reviews = args.vertical
        ? table.withIndex("by_offer_deleted_withheld_vertical_status_created", (q) =>
            q.eq("offerId", args.offerId).eq("deletedAt", undefined).eq("withheld", undefined).eq("vertical", args.vertical)
          )
        : table.withIndex("by_offer_deleted_withheld_status_created", (q) =>
            q.eq("offerId", args.offerId).eq("deletedAt", undefined).eq("withheld", undefined)
          );
    }
    const result = await reviews.order("desc").paginate(args.paginationOpts);
    const page = await Promise.all(result.page.map(async (stat) => {
      const review = await ctx.db
        .query("reviews")
        .withIndex("by_job_id", (q) => q.eq("jobId", stat.jobId))
        .unique();
      return review && review.deletedAt === undefined
        ? { ...publicSharedReview(review, [args.offerId], [stat]), ...await advertiserDecisionFields(ctx, stat), updated_at: stat.updatedAt }
        : null;
    }));
    return { ...result, page: page.filter((review) => review !== null), sync_started_at: Date.now() };
  },
});

export const getSharedOfferReport = query({
  args: {
    jobId: v.string(),
    offerId: v.string(),
    partnerId: v.string(),
    secret: v.string(),
  },
  returns: v.any(),
  handler: async (ctx, args) => {
    requireSecret(args.secret);
    const partner = await ctx.db
      .query("apiPartners")
      .withIndex("by_partner_id", (q) => q.eq("partnerId", args.partnerId))
      .unique();
    if (
      !partner
      || partner.status !== "active"
      || !(partner.sharedReviewOfferIds ?? []).includes(args.offerId)
    ) {
      return null;
    }
    const [stat, review, stored] = await Promise.all([
      ctx.db
        .query("reviewOfferStats")
        .withIndex("by_job_id_and_offer_id", (q) =>
          q.eq("jobId", args.jobId).eq("offerId", args.offerId)
        )
        .unique(),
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
    ]);
    if (
      !stat
      || stat.withheld
      || stat.deletedAt !== undefined
      || stat.status !== "complete"
      || !review
      || review.deletedAt !== undefined
      || !review.reportReady
    ) {
      return null;
    }
    if (stored) return stored.report;
    const legacyOfferId = review.primaryOfferId ?? "acp";
    return legacyOfferId === args.offerId ? review.report ?? null : null;
  },
});

export const saveEvidence = mutation({
  args: {
    apiLeaseId: v.optional(v.string()),
    bundle: v.any(),
    jobId: v.string(),
    partnerId: v.string(),
    secret: v.string(),
  },
  returns: v.any(),
  handler: async (ctx, args) => {
    requireSecret(args.secret);
    await assertApiLease(ctx, args.jobId, args.apiLeaseId);
    const link = await ctx.db
      .query("apiReviewLinks")
      .withIndex("by_job_id", (q) => q.eq("jobId", args.jobId))
      .unique();
    if (!link || link.partnerId !== args.partnerId) throw new Error("API review not found");
    const partner = await ctx.db
      .query("apiPartners")
      .withIndex("by_partner_id", (q) => q.eq("partnerId", args.partnerId))
      .unique();
    if (!partner) throw new Error("API partner not found");
    const existing = await ctx.db
      .query("apiEvidenceBundles")
      .withIndex("by_job_id", (q) => q.eq("jobId", args.jobId))
      .unique();
    const now = Date.now();
    const expiresAt = now + partner.retentionDays * 24 * 60 * 60 * 1000;
    const value = {
      bundle: args.bundle,
      expiresAt,
      jobId: args.jobId,
      partnerId: args.partnerId,
      updatedAt: now,
    };
    if (existing) await ctx.db.patch(existing._id, value);
    else await ctx.db.insert("apiEvidenceBundles", { ...value, createdAt: now });
    await ctx.db.patch(link._id, { evidenceExpiresAt: expiresAt });
    return { expires_at: expiresAt, review_id: args.jobId };
  },
});

export const getEvidence = query({
  args: { jobId: v.string(), now: v.number(), partnerId: v.string(), secret: v.string() },
  returns: v.any(),
  handler: async (ctx, args) => {
    requireSecret(args.secret);
    const link = await ctx.db
      .query("apiReviewLinks")
      .withIndex("by_job_id", (q) => q.eq("jobId", args.jobId))
      .unique();
    if (!link || link.partnerId !== args.partnerId) return null;
    const evidence = await ctx.db
      .query("apiEvidenceBundles")
      .withIndex("by_job_id", (q) => q.eq("jobId", args.jobId))
      .unique();
    if (!evidence) return { bundle: null, expired: (link.evidenceExpiresAt ?? Infinity) <= args.now, expires_at: link.evidenceExpiresAt ?? null };
    if (evidence.expiresAt <= args.now) {
      return { bundle: null, expired: true, expires_at: evidence.expiresAt };
    }
    return { bundle: evidence.bundle, expired: false, expires_at: evidence.expiresAt };
  },
});

export const finalizeReview = mutation({
  args: { jobId: v.string(), secret: v.string(), status: v.union(v.literal("complete"), v.literal("failed")) },
  returns: v.any(),
  handler: async (ctx, args) => {
    requireSecret(args.secret);
    const link = await ctx.db
      .query("apiReviewLinks")
      .withIndex("by_job_id", (q) => q.eq("jobId", args.jobId))
      .unique();
    if (!link) return { finalized: false, reason: "not_api_review" };
    if (link.queueManaged) return { finalized: false, reason: "managed_queue" };
    return await finalizeReviewRecord(ctx, link, args.status);
  },
});

export const reconcileTerminalReviews = mutation({
  args: { limit: v.number(), secret: v.string() },
  returns: v.any(),
  handler: async (ctx, args) => {
    requireSecret(args.secret);
    const active = await ctx.db
      .query("apiReviewLinks")
      .withIndex("by_status_and_updated_at", (q) => q.eq("status", "active"))
      .order("asc")
      .take(Math.max(1, Math.min(args.limit, 100)));
    let finalized = 0;
    for (const link of active) {
      if (link.queueManaged) continue;
      const review = await ctx.db
        .query("reviews")
        .withIndex("by_job_id", (q) => q.eq("jobId", link.jobId))
        .unique();
      if (
        review?.deletedAt === undefined
        && (review?.status === "complete" || review?.status === "failed")
      ) {
        await finalizeReviewRecord(ctx, link, review.status);
        finalized += 1;
      }
    }
    return { finalized };
  },
});

export const markReviewDeleted = mutation({
  args: { jobId: v.string(), partnerId: v.string(), secret: v.string() },
  returns: v.any(),
  handler: async (ctx, args) => {
    requireSecret(args.secret);
    const link = await ctx.db
      .query("apiReviewLinks")
      .withIndex("by_job_id", (q) => q.eq("jobId", args.jobId))
      .unique();
    if (!link || link.partnerId !== args.partnerId) throw new Error("API review not found");
    const evidence = await ctx.db
      .query("apiEvidenceBundles")
      .withIndex("by_job_id", (q) => q.eq("jobId", args.jobId))
      .unique();
    if (evidence) await ctx.db.delete(evidence._id);
    const webhookDeliveries = await ctx.db
      .query("apiWebhookDeliveries")
      .withIndex("by_job_id", (q) => q.eq("jobId", args.jobId))
      .collect();
    for (const delivery of webhookDeliveries) await ctx.db.delete(delivery._id);
    await ctx.db.delete(link._id);
    const now = Date.now();
    return { deleted_at: now, review_id: args.jobId };
  },
});

export const claimWebhookDeliveries = mutation({
  args: { limit: v.number(), now: v.number(), secret: v.string() },
  returns: v.any(),
  handler: async (ctx, args) => {
    requireSecret(args.secret);
    const limit = Math.max(1, Math.min(args.limit, 20));
    const expiredClaims = await ctx.db
      .query("apiWebhookDeliveries")
      .withIndex("by_status_and_lease_expires_at", (q) =>
        q.eq("status", "claimed").lte("leaseExpiresAt", args.now)
      )
      .take(limit);
    for (const delivery of expiredClaims) {
      if (delivery.attempts >= WEBHOOK_MAX_ATTEMPTS) {
        await ctx.db.patch(delivery._id, {
          claimId: undefined,
          lastError: delivery.lastError ?? "Webhook delivery lease expired after the final attempt",
          leaseExpiresAt: undefined,
          status: "failed",
          updatedAt: args.now,
        });
        continue;
      }
      await ctx.db.patch(delivery._id, {
        claimId: undefined,
        leaseExpiresAt: undefined,
        nextAttemptAt: args.now,
        status: "pending",
        updatedAt: args.now,
      });
    }
    const deliveries = await ctx.db
      .query("apiWebhookDeliveries")
      .withIndex("by_status_and_next_attempt_at", (q) =>
        q.eq("status", "pending").lte("nextAttemptAt", args.now)
      )
      .take(limit);
    const claimed = [];
    for (const delivery of deliveries) {
      if (delivery.attempts >= WEBHOOK_MAX_ATTEMPTS) {
        await ctx.db.patch(delivery._id, {
          claimId: undefined,
          lastError: delivery.lastError ?? "Webhook delivery retry limit reached",
          leaseExpiresAt: undefined,
          status: "failed",
          updatedAt: args.now,
        });
        continue;
      }
      const partner = await ctx.db
        .query("apiPartners")
        .withIndex("by_partner_id", (q) => q.eq("partnerId", delivery.partnerId))
        .unique();
      let eligible = partner?.status === 'active';
      if (eligible && partner && delivery.eventType === 'approval.updated') {
        const offerId = delivery.payload.data.offer_id;
        const link = await ctx.db.query('apiReviewLinks').withIndex('by_job_id', q => q.eq('jobId', delivery.jobId)).unique();
        const stat = await ctx.db.query('reviewOfferStats').withIndex('by_job_id_and_offer_id', q =>
          q.eq('jobId', delivery.jobId).eq('offerId', offerId)).unique();
        const config = await approvalSettings(ctx, offerId);
        const owned = link?.partnerId === partner.partnerId && link.status === 'complete'
          && (!link.requestedOfferId || link.requestedOfferId === offerId)
          && (!partner.allowedOfferIds.length || partner.allowedOfferIds.includes(offerId));
        eligible = Boolean(stat && !stat.withheld && !stat.deletedAt && (owned ||
          (config.webhookPartner === partner.partnerId && config.webhookKey &&
          await authorizedWebhook(ctx, offerId, partner.partnerId, config.webhookKey))));
      }
      if (!eligible || !partner?.webhookUrl || !partner.webhookSigningSecret) {
        await ctx.db.patch(delivery._id, {
          lastError: "Webhook configuration is unavailable",
          status: "failed",
          updatedAt: args.now,
        });
        continue;
      }
      const attempts = delivery.attempts + 1;
      const claimId = crypto.randomUUID();
      await ctx.db.patch(delivery._id, {
        attempts,
        claimId,
        leaseExpiresAt: args.now + WEBHOOK_LEASE_MS,
        status: "claimed",
        updatedAt: args.now,
      });
      claimed.push({
        attempts,
        claim_id: claimId,
        delivery_id: delivery.deliveryId,
        event_type: delivery.eventType,
        payload: delivery.payload,
        signing_secret: partner.webhookSigningSecret,
        webhook_url: partner.webhookUrl,
      });
    }
    return claimed;
  },
});

export const completeWebhookDelivery = mutation({
  args: {
    claimId: v.optional(v.string()),
    deliveryId: v.string(),
    error: v.optional(v.string()),
    now: v.number(),
    responseStatus: v.optional(v.number()),
    secret: v.string(),
    success: v.boolean(),
  },
  returns: v.any(),
  handler: async (ctx, args) => {
    requireSecret(args.secret);
    const delivery = await ctx.db
      .query("apiWebhookDeliveries")
      .withIndex("by_delivery_id", (q) => q.eq("deliveryId", args.deliveryId))
      .unique();
    if (!delivery) throw new Error("Webhook delivery not found");
    const claimMatches = delivery.claimId !== undefined
      ? args.claimId === delivery.claimId
      : args.claimId === undefined;
    if (delivery.status !== "claimed" || !claimMatches) {
      return { stale: true, status: delivery.status };
    }
    if (args.success) {
      await ctx.db.patch(delivery._id, {
        claimId: undefined,
        lastError: undefined,
        leaseExpiresAt: undefined,
        responseStatus: args.responseStatus,
        status: "delivered",
        updatedAt: args.now,
      });
      return { status: "delivered" };
    }
    if (delivery.attempts >= WEBHOOK_MAX_ATTEMPTS) {
      await ctx.db.patch(delivery._id, {
        claimId: undefined,
        lastError: args.error,
        leaseExpiresAt: undefined,
        responseStatus: args.responseStatus,
        status: "failed",
        updatedAt: args.now,
      });
      return { status: "failed" };
    }
    const delays = [60_000, 5 * 60_000, 30 * 60_000, 2 * 60 * 60_000];
    const nextAttemptAt = args.now + delays[Math.min(delivery.attempts - 1, delays.length - 1)];
    await ctx.db.patch(delivery._id, {
      claimId: undefined,
      lastError: args.error,
      leaseExpiresAt: undefined,
      nextAttemptAt,
      responseStatus: args.responseStatus,
      status: "pending",
      updatedAt: args.now,
    });
    return { next_attempt_at: nextAttemptAt, status: "pending" };
  },
});

export const tickState = query({
  args: { now: v.number(), secret: v.string() },
  returns: v.any(),
  handler: async (ctx, args) => {
    requireSecret(args.secret);
    const [pending, claimed, expiredEvidence, expiredScanObservations] = await Promise.all([
      ctx.db
        .query("apiWebhookDeliveries")
        .withIndex("by_status_and_next_attempt_at", (q) =>
          q.eq("status", "pending").lte("nextAttemptAt", args.now)
        )
        .take(1),
      ctx.db
        .query("apiWebhookDeliveries")
        .withIndex("by_status_and_lease_expires_at", (q) =>
          q.eq("status", "claimed").lte("leaseExpiresAt", args.now)
        )
        .take(1),
      ctx.db
        .query("apiEvidenceBundles")
        .withIndex("by_expires_at", (q) => q.lte("expiresAt", args.now))
        .take(1),
      ctx.db
        .query("apiScanObservations")
        .withIndex("by_expires_at", (q) => q.lte("expiresAt", args.now))
        .take(1),
    ]);
    return {
      needs_evidence_cleanup: expiredEvidence.length > 0 || expiredScanObservations.length > 0,
      needs_webhook_delivery: pending.length > 0 || claimed.length > 0,
    };
  },
});

export const pruneExpiredEvidence = mutation({
  args: { limit: v.number(), now: v.number(), secret: v.string() },
  returns: v.any(),
  handler: async (ctx, args) => {
    requireSecret(args.secret);
    const expired = await ctx.db
      .query("apiEvidenceBundles")
      .withIndex("by_expires_at", (q) => q.lte("expiresAt", args.now))
      .take(Math.max(1, Math.min(args.limit, 100)));
    for (const evidence of expired) await ctx.db.delete(evidence._id);
    const remaining = Math.max(0, Math.min(args.limit, 100) - expired.length);
    const expiredScanObservations = remaining > 0
      ? await ctx.db
        .query("apiScanObservations")
        .withIndex("by_expires_at", (q) => q.lte("expiresAt", args.now))
        .take(remaining)
      : [];
    for (const observation of expiredScanObservations) await ctx.db.delete(observation._id);
    return { removed: expired.length + expiredScanObservations.length };
  },
});

export const allowsOrigin = query({
  args: { secret: v.string(), origin: v.string() },
  returns: v.boolean(),
  handler: async (ctx, args) => {
    requireSecret(args.secret);
    const allowed = await ctx.db.query("apiAllowedOrigins")
      .withIndex("by_origin_and_active", q => q.eq("origin", args.origin).eq("active", true)).first();
    return allowed !== null;
  },
});
