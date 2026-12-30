import { mode, assessment, state, activity } from './approvalTypes.ts';
import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";
import { candidateValidator, feedbackFields, lessonValidator, learningMetricsValidator } from './learningTypes.ts';
import { emailFields } from './releaseEmailTypes.ts';
import { deliveryFields, releaseSection } from './telegramMessageTypes.ts';
import { statusSyncFields } from './lemonmaxxTypes.ts';
import { directoryEntry, directoryPolicy } from '../shared/directory.ts';

import { liveTables } from './acpLiveTypes.ts';

export default defineSchema({
  ...liveTables,
  directoryReleases: defineTable({
    offerId: v.string(), sequence: v.number(), name: v.string(), guidelineId: v.string(), revision: v.number(),
    baseVersion: v.number(), verticalVersion: v.number(), publishedAt: v.number(), comparison: v.any(),
  }).index('by_offer_sequence', ['offerId', 'sequence']),
  directoryEntries: defineTable({
    entry: directoryEntry, revision: v.number(), updatedAt: v.number(),
  }).index('by_entry', ['entry.id']),
  directoryGuidelineVersions: defineTable({
    guidelineId: v.string(), name: v.string(), revision: v.number(), updatedAt: v.number(), policy: directoryPolicy,
  }).index('by_guideline_revision', ['guidelineId', 'revision']),
  activityEvents: defineTable(activity)
    .index('by_advertiser', ['advertiser']).index('by_publisher', ['publisher'])
    .index('by_advertiser_publisher', ['advertiser', 'publisher']),
  approvalSettings: defineTable({
    offerId: v.string(), mode, version: v.number(), webhookPartner: v.optional(v.string()), webhookKey: v.optional(v.string()),
  }).index('by_offer', ['offerId']),
  approvalEvidence: defineTable({ jobId: v.string(), evidence: v.any() }).index('by_job', ['jobId']),
  approvalChecks: defineTable({
    jobId: v.string(), offerId: v.string(), state, mode, attempts: v.number(),
    due: v.optional(v.number()), token: v.optional(v.string()), settingsVersion: v.number(),
    settingsPublisherId: v.optional(v.string()),
    baseVersion: v.optional(v.number()), verticalVersion: v.optional(v.number()),
    message: v.optional(v.string()), second: v.optional(assessment), tie: v.optional(assessment),
    truncated: v.optional(v.boolean()),
    decision: v.optional(v.union(v.literal('approved'), v.literal('disapproved'))),
    updatedAt: v.number(),
  }).index('by_job_offer', ['jobId', 'offerId']).index('by_due', ['due']),
  advertiserAccounts: defineTable({
    clientId: v.string(), name: v.string(), category: v.string(), username: v.string(),
    status: v.union(v.literal('invited'), v.literal('active'), v.literal('suspended')),
    passwordHash: v.optional(v.string()), inviteHash: v.optional(v.string()),
    selfServe: v.optional(v.boolean()), contactName: v.optional(v.string()),
    inviteExpiresAt: v.optional(v.number()), authVersion: v.number(), createdAt: v.number(),
  }).index('by_client_id', ['clientId']).index('by_username', ['username']).index('by_invite_hash', ['inviteHash']),
  signupLimits: defineTable({ key: v.string(), count: v.number(), expiresAt: v.number() })
    .index('by_key', ['key']),
  billingWorkspaces: defineTable({
    clientId: v.string(), accessMode: v.union(v.literal('grandfathered'), v.literal('complimentary'), v.literal('subscription')),
    isTest: v.boolean(), customerGeneration: v.optional(v.number()), createdAt: v.number(), customerId: v.optional(v.string()),
    subscriptionId: v.optional(v.string()), status: v.string(), priceId: v.optional(v.string()),
    paidThrough: v.optional(v.number()), cancelAtPeriodEnd: v.optional(v.boolean()),
    syncedAt: v.optional(v.number()), requestedSyncAt: v.optional(v.number()), nextSyncAt: v.number(), syncError: v.optional(v.boolean()),
    syncLease: v.optional(v.string()), syncLeaseUntil: v.optional(v.number()), revision: v.number(),
    checkoutAttempt: v.optional(v.string()), checkoutPrice: v.optional(v.string()),
    checkoutExpiresAt: v.optional(v.number()), checkoutId: v.optional(v.string()),
    checkoutUrl: v.optional(v.string()), checkoutLeaseUntil: v.optional(v.number()),
  }).index('by_client_id', ['clientId']).index('by_customer_id', ['customerId']).index('by_next_sync_at', ['nextSyncAt']),
  billingEvents: defineTable({ eventId: v.string(), createdAt: v.number() })
    .index('by_event_id', ['eventId']).index('by_created_at', ['createdAt']),
  // Demo data never enters production tables or their notification/AI queues.
  // One bounded snapshot owns every record, so expiry cannot leave orphan data.
  demoWorkspaces: defineTable({
    tokenHash: v.string(), role: v.union(v.literal('owner'), v.literal('employee'), v.literal('advertiser'), v.literal('publisher')),
    createdAt: v.number(), expiresAt: v.number(), state: v.any(),
    windowStart: v.number(), requests: v.number(), writes: v.number(),
  }).index('by_token_hash', ['tokenHash']).index('by_expires_at', ['expiresAt']),
  demoLimits: defineTable({ key: v.string(), count: v.number(), expiresAt: v.number() })
    .index('by_key', ['key']).index('by_expires_at', ['expiresAt']),
  lemonmaxxStatusSync: defineTable(statusSyncFields)
    .index('by_partner_id_and_asset_id', ['partnerId', 'assetId'])
    .index('by_state_and_next_attempt_at', ['state', 'nextAttemptAt']),
  publisherEmailSettings: defineTable({
    publisherId: v.string(), clientId: v.string(), enabled: v.boolean(), version: v.number(),
    to: v.array(v.string()), cc: v.array(v.string()), replyTo: v.string(),
  }).index('by_publisher_client', ['publisherId','clientId']),
  releaseEmails: defineTable(emailFields)
    .index('by_email_id', ['emailId'])
    .index('by_owner_key_and_offer_id', ['ownerKey', 'offerId']),
  publishers: defineTable({
    organizationId: v.optional(v.string()), publisherId: v.string(), clientId: v.string(), name: v.string(), username: v.string(),
    approvalMode: v.optional(mode), approvalVersion: v.optional(v.number()),
    status: v.union(v.literal('invited'), v.literal('active'), v.literal('suspended')),
    passwordHash: v.optional(v.string()), inviteHash: v.optional(v.string()),
    inviteExpiresAt: v.optional(v.number()), authVersion: v.number(), createdAt: v.number(),
  }).index('by_publisher_id', ['publisherId']).index('by_client_id', ['clientId'])
    .index('by_username', ['username']).index('by_invite_hash', ['inviteHash']).index('by_organization_id', ['organizationId']),
  publisherSubmissions: defineTable({
    submissionSet: v.optional(v.string()), creativeIndex: v.optional(v.number()),
    uploadGroup: v.optional(v.string()), uploadIndex: v.optional(v.number()),
    jobId: v.string(), clientId: v.string(), publisherId: v.string(), createdAt: v.number(), countsTowardUsage: v.optional(v.boolean()),
  }).index('by_job_id', ['jobId']).index('by_client_id_and_job_id', ['clientId', 'jobId']).index('by_client_id', ['clientId'])
    .index('by_client_id_and_created_at', ['clientId', 'createdAt'])
    .index('by_client_id_and_counts_toward_usage_and_created_at', ['clientId', 'countsTowardUsage', 'createdAt'])
    .index('by_publisher_id', ['publisherId']),
  // New offer IDs also key existing policy revisions, review history and approval checks.
  workspaceGuidelines: defineTable({
    clientId:v.string(),categoryId:v.string(),guidelineId:v.string(),revision:v.number(),name:v.string(),
  }).index('by_client',['clientId']),
  workspaceOffers: defineTable({
    offerId: v.string(), clientId: v.string(), categoryId: v.string(), archived: v.boolean(),
    publisherIds: v.optional(v.array(v.string())), approvalMode: v.optional(mode),
    revision: v.number(),
  }).index('by_offer', ['offerId']).index('by_client', ['clientId']),
  advertiserVerticals: defineTable({
    clientId: v.string(), verticalId: v.string(), categoryId: v.optional(v.string()), name: v.string(), enabled: v.boolean(),
    includeDefault: v.boolean(), officialGuidelines: v.string(),
    internalOverrides: v.array(v.object({ overrideId: v.string(), title: v.string(), guidance: v.string(), rationale: v.string(), enabled: v.boolean() })),
    version: v.number(), updatedAt: v.number(),
  }).index('by_client_category', ['clientId','categoryId']).index('by_client_id', ['clientId']).index('by_client_and_vertical', ['clientId', 'verticalId']),
  advertiserVerticalRevisions: defineTable({
    clientId: v.string(), verticalId: v.string(), categoryId: v.optional(v.string()), name: v.string(), enabled: v.boolean(),
    includeDefault: v.boolean(), officialGuidelines: v.string(),
    internalOverrides: v.array(v.object({ overrideId: v.string(), title: v.string(), guidance: v.string(), rationale: v.string(), enabled: v.boolean() })),
    version: v.number(), updatedAt: v.number(),
  }).index('by_client_and_vertical_version', ['clientId', 'verticalId', 'version']),
  advertiserPlans: defineTable({
    clientId: v.string(), plan: v.union(v.literal('pilot'), v.literal('starter'), v.literal('growth'), v.literal('enterprise')),
    publisherLimit: v.number(), monthlyReviewLimit: v.number(), updatedAt: v.number(),
  }).index('by_client_id', ['clientId']),
  publicShares: defineTable({
    shareId: v.string(), tokenHash: v.string(), ownerKey: v.string(), clientId: v.optional(v.string()),
    publisherId: v.optional(v.string()), title: v.string(), createdAt: v.number(),
    expiresAt: v.number(), revokedAt: v.optional(v.number()),
    items: v.array(v.object({ jobId: v.string(), offerId: v.string() })),
  }).index('by_share_id', ['shareId']).index('by_token_hash', ['tokenHash'])
    .index('by_owner_key', ['ownerKey']).index('by_client_id', ['clientId']),
  reviewMedia: defineTable({ jobId: v.string(), storageId: v.id('_storage') })
    .index('by_job_id', ['jobId']),
  platformInstances: defineTable({
    backendObjectId: v.optional(v.string()),
    instanceId: v.string(), updatedAt: v.number(), startedAt: v.number(), requests: v.number(), errors: v.number(),
    active: v.number(), pending: v.number(), workers: v.number(), cpuPercent: v.optional(v.number()),
    memoryBytes: v.optional(v.number()), memoryLimitBytes: v.optional(v.number()),
  }).index('by_instance_id', ['instanceId']).index('by_updated_at', ['updatedAt']),
  platformTrafficHours: defineTable({ hour: v.number(), shard: v.optional(v.number()), requests: v.number(), errors: v.number() })
    .index('by_hour', ['hour']).index('by_hour_and_shard', ['hour', 'shard']),
  platformEdgeTrafficHours: defineTable({ hour: v.number(), shard: v.number(), requests: v.number() })
    .index('by_hour_and_shard', ['hour', 'shard']),
  telegramNotifications: defineTable({
    eventKey: v.string(),
    message: v.string(),
    pdfJobId: v.optional(v.string()),
    revision: v.optional(v.number()),
    claimedRevision: v.optional(v.number()),
    messageId: v.optional(v.number()),
    chatId: v.optional(v.string()),
    status: v.union(v.literal('pending'), v.literal('claimed'), v.literal('sent'), v.literal('exhausted')),
    attempts: v.number(),
    claimId: v.optional(v.string()),
    nextAttemptAt: v.number(),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index('by_event_key', ['eventKey'])
    .index('by_status_and_next_attempt_at', ['status', 'nextAttemptAt']),
  telegramReleaseSummaries: defineTable({
    eventKey: v.string(), batchId: v.string(), title: v.string(), sections: v.array(releaseSection), createdAt: v.number(),
  }).index('by_batch_id', ['batchId']).index('by_event_key', ['eventKey']),
  telegramBatchDeliveries: defineTable(deliveryFields)
    .index('by_batch_id_and_offer_id', ['batchId', 'offerId']).index('by_status_and_updated_at', ['status', 'updatedAt']),
  telegramDigestEntries: defineTable({
    day: v.string(), batchId: v.string(), offerId: v.string(), name: v.string(), message: v.string(),
  }).index('by_day_and_name', ['day', 'name']).index('by_day_and_batch_id', ['day', 'batchId']),
  telegramDigestRuns: defineTable({
    day: v.string(), startedAt: v.number(), since: v.number(),
    status: v.union(v.literal('emails'), v.literal('scanning'), v.literal('sending'), v.literal('complete')),
    cursor: v.union(v.string(), v.null()), part: v.number(), buffer: v.array(v.string()),
  }).index('by_day', ['day']).index('by_started_at', ['startedAt']),
  maintenanceState: defineTable({
    complete: v.boolean(),
    cursor: v.optional(v.string()),
    resumeAt: v.optional(v.number()),
    key: v.string(),
    updatedAt: v.number(),
  }).index("by_key", ["key"]),
  reviewPayloads: defineTable({
    createdAt: v.number(),
    jobId: v.string(),
    manifestStorageId: v.id("_storage"),
    mediaStorageId: v.optional(v.id("_storage")),
    updatedAt: v.number(),
  }).index("by_job_id", ["jobId"]),
  reviewEvidenceFrames: defineTable({
    createdAt: v.number(),
    frames: v.array(v.object({
      filename: v.string(),
      storageId: v.id("_storage"),
      timestamp: v.optional(v.number()),
    })),
    jobId: v.string(),
    updatedAt: v.number(),
  }).index("by_job_id", ["jobId"]),
  reviewProcessingMetrics: defineTable({
    completed: v.boolean(),
    createdAt: v.number(),
    errorType: v.optional(v.string()),
    finishedAt: v.number(),
    jobId: v.string(),
    mediaKind: v.string(),
    queueWaitMs: v.optional(v.number()),
    stages: v.array(v.object({
      durationMs: v.number(),
      name: v.string(),
      startedOffsetMs: v.number(),
    })),
    startedAt: v.number(),
    totalMs: v.number(),
    updatedAt: v.number(),
  })
    .index("by_job_id", ["jobId"])
    .index("by_started_at", ["startedAt"]),
  clientReviewDecisions: defineTable({
    automated: v.optional(v.boolean()),
    reviewer: v.optional(v.string()),
    ...feedbackFields,
    learningFindings: v.optional(v.any()),
    aiFindings: v.optional(v.array(v.string())),
    aiStatus: v.optional(v.union(
      v.literal("green"),
      v.literal("yellow"),
      v.literal("red")
    )),
    aiSummary: v.optional(v.string()),
    clientId: v.string(),
    createdAt: v.number(),
    decidedAt: v.number(),
    decision: v.union(v.literal("approved"), v.literal("disapproved")),
    feedbackNote: v.optional(v.string()),
    feedbackReason: v.optional(v.union(
      v.literal("false_positive"),
      v.literal("confirmed_issue"),
      v.literal("missed_policy_issue"),
      v.literal("partner_preference"),
      v.literal("one_off_exception"),
      v.literal("business_decision")
    )),
    jobId: v.string(),
    offerId: v.string(),
    updatedAt: v.number(),
  })
    .index("by_client_id_and_offer_id_and_job_id", ["clientId", "offerId", "jobId"])
    .index("by_client_id_and_decided_at", ["clientId", "decidedAt"])
    .index("by_job_id", ["jobId"])
    .index("by_offer_id_and_decided_at", ["offerId", "decidedAt"]),
  clientReviewDecisionHistory: defineTable({
    reviewer: v.optional(v.string()),
    ...feedbackFields,
    learningFindings: v.optional(v.any()),
    aiFindings: v.optional(v.array(v.string())),
    aiStatus: v.optional(v.union(
      v.literal("green"),
      v.literal("yellow"),
      v.literal("red")
    )),
    aiSummary: v.optional(v.string()),
    archivedAt: v.number(),
    clientId: v.string(),
    decidedAt: v.number(),
    decision: v.union(v.literal("approved"), v.literal("disapproved")),
    feedbackNote: v.optional(v.string()),
    feedbackReason: v.optional(v.union(
      v.literal("false_positive"),
      v.literal("confirmed_issue"),
      v.literal("missed_policy_issue"),
      v.literal("partner_preference"),
      v.literal("one_off_exception"),
      v.literal("business_decision")
    )),
    jobId: v.string(),
    offerId: v.string(),
  })
    .index("by_client_id_and_offer_id_and_archived_at", ["clientId", "offerId", "archivedAt"])
    .index("by_client_id_and_offer_id_and_job_id_and_archived_at", ["clientId", "offerId", "jobId", "archivedAt"])
    .index("by_job_id", ["jobId"]),
  reportArtifacts: defineTable({
    contentType: v.string(),
    createdAt: v.number(),
    filename: v.string(),
    ownerId: v.string(),
    ownerType: v.union(v.literal("review"), v.literal("batch")),
    storageId: v.id("_storage"),
    updatedAt: v.number(),
  }).index("by_owner_type_and_owner_id", ["ownerType", "ownerId"]),
  reviewAutomations: defineTable({
    automationId: v.string(),
    createdAt: v.number(),
    daysOfWeek: v.array(v.number()),
    driveFolderId: v.string(),
    enabled: v.boolean(),
    fileNamePattern: v.string(),
    includeSubfolders: v.boolean(),
    lastBatchId: v.optional(v.string()),
    lastRunAt: v.optional(v.number()),
    lastRunMessage: v.optional(v.string()),
    lastRunStatus: v.optional(v.string()),
    lastScheduledFor: v.optional(v.string()),
    localTime: v.string(),
    name: v.string(),
    timeZone: v.string(),
    updatedAt: v.number(),
  })
    .index("by_automation_id", ["automationId"])
    .index("by_enabled", ["enabled"])
    .index("by_last_batch_id", ["lastBatchId"]),
  automationRuns: defineTable({
    attempts: v.optional(v.number()),
    automationId: v.string(),
    batchId: v.optional(v.string()),
    createdAt: v.number(),
    finishedAt: v.optional(v.number()),
    jobIds: v.array(v.string()),
    leaseExpiresAt: v.optional(v.number()),
    matchedCount: v.number(),
    message: v.string(),
    queuedCount: v.number(),
    retryRequired: v.optional(v.boolean()),
    runId: v.string(),
    scheduledFor: v.string(),
    status: v.string(),
    updatedAt: v.number(),
  })
    .index("by_run_id", ["runId"])
    .index("by_automation_scheduled", ["automationId", "scheduledFor"])
    .index("by_automation_status", ["automationId", "status"])
    .index("by_batch_id", ["batchId"])
    .index("by_status", ["status"])
    .index("by_status_lease", ["status", "leaseExpiresAt"]),
  automationFileClaims: defineTable({
    automationId: v.string(),
    claimedAt: v.number(),
    fileId: v.string(),
    fileName: v.string(),
    jobId: v.optional(v.string()),
    modifiedTime: v.string(),
    runId: v.string(),
  })
    .index("by_automation_file_modified", ["automationId", "fileId", "modifiedTime"])
    .index("by_run_id", ["runId"]),
  automationJobStates: defineTable({
    batchId: v.optional(v.string()),
    batchItemId: v.optional(v.string()),
    jobId: v.string(),
    reviewId: v.optional(v.id("reviews")),
    runId: v.string(),
    status: v.string(),
    updatedAt: v.number(),
  })
    .index("by_job_id", ["jobId"])
    .index("by_run_id", ["runId"]),
  reviews: defineTable({
    historySource: v.optional(v.string()),
    historySourceKind: v.optional(v.union(v.literal("internal"), v.literal("api"), v.literal("publisher"))),
    processingInstanceId: v.optional(v.string()),
    recoveryLastTriedAt: v.optional(v.number()),
    apiBatchId: v.optional(v.string()),
    automationRunId: v.optional(v.string()),
    batchId: v.optional(v.string()),
    batchItemId: v.optional(v.string()),
    createdAt: v.number(),
    deletedAt: v.optional(v.number()),
    fileName: v.string(),
    fileSize: v.optional(v.number()),
    hasAdCopy: v.optional(v.boolean()),
    hasCreative: v.optional(v.boolean()),
    jobId: v.string(),
    message: v.string(),
    releasedOfferIds: v.optional(v.array(v.string())),
    blockedReleaseOfferIds: v.optional(v.array(v.string())),
    releasedAt: v.optional(v.number()),
    offerIds: v.optional(v.array(v.string())),
    primaryOfferId: v.optional(v.string()),
    progress: v.number(),
    report: v.optional(v.any()),
    reportReady: v.boolean(),
    status: v.string(),
    sourceCheckedAt: v.optional(v.number()),
    sourceFileId: v.optional(v.string()),
    sourceKind: v.optional(v.string()),
    sourceMessage: v.optional(v.string()),
    sourceStatus: v.optional(v.string()),
    sourceUrl: v.optional(v.string()),
    updatedAt: v.number(),
    vertical: v.optional(v.string()),
  })
    .index("by_job_id", ["jobId"])
    .index("by_batch_id", ["batchId"])
    .index("by_file_name", ["fileName"])
    .index("by_created_at", ["createdAt"])
    .index("by_status_deleted_automation_updated", [
      "status",
      "deletedAt",
      "automationRunId",
      "updatedAt",
    ])
    .index("by_recovery_attempt", [
      "deletedAt", "automationRunId", "apiBatchId", "recoveryLastTriedAt", "status", "updatedAt",
    ])
    .index("by_history_source_and_deleted_at_and_created_at", ["historySource", "deletedAt", "createdAt"])
    .index("by_history_source_kind_and_deleted_at_and_created_at", ["historySourceKind", "deletedAt", "createdAt"])
    .index("by_deleted_at_created_at", ["deletedAt", "createdAt"]),
  reviewReleaseEvents: defineTable({
    jobId: v.string(), offerIds: v.array(v.string()), releasedBy: v.string(), createdAt: v.number(),
    action: v.optional(v.union(v.literal('release'), v.literal('retract'))),
    reason: v.optional(v.string()), previousReleasedOfferIds: v.optional(v.array(v.string())),
  }).index("by_job_id", ["jobId"]),
  reviewOfferStats: defineTable({
    // undefined means legacy/unprojected; null means no publisher ownership.
    publisherId: v.optional(v.union(v.string(), v.null())),
    withheld: v.optional(v.literal(true)),
    progress: v.optional(v.number()),
    message: v.optional(v.string()),
    batchId: v.optional(v.string()),
    createdAt: v.number(),
    deletedAt: v.optional(v.number()),
    fileName: v.optional(v.string()),
    hasCreative: v.boolean(),
    internalDisposition: v.optional(v.string()),
    jobId: v.string(),
    offerId: v.string(),
    previewFindingCount: v.optional(v.number()),
    previewFindings: v.optional(v.array(v.string())),
    previewReady: v.optional(v.boolean()),
    previewSummary: v.optional(v.string()),
    resultStatus: v.optional(v.union(
      v.literal("green"),
      v.literal("amber"),
      v.literal("yellow"),
      v.literal("orange"),
      v.literal("red")
    )),
    sourceKind: v.optional(v.string()),
    sourceStatus: v.optional(v.string()),
    sourceUrl: v.optional(v.string()),
    status: v.string(),
    updatedAt: v.number(),
    vertical: v.optional(v.string()),
  })
    .index("by_offer_batch", ["offerId", "batchId", "deletedAt", "status"])
    .index("by_offer_visibility_updated", ["offerId", "deletedAt", "withheld", "updatedAt"])
    .index("by_offer_visibility_vertical_updated", ["offerId", "deletedAt", "withheld", "vertical", "updatedAt"])
    .index("by_offer_deleted_withheld_status_created", ["offerId", "deletedAt", "withheld", "status", "createdAt"])
    .index("by_offer_deleted_withheld_vertical_status_created", ["offerId", "deletedAt", "withheld", "vertical", "status", "createdAt"])
    .index("by_offer_id_deleted_at", ["offerId", "deletedAt"])
    .index("by_offer_id_and_vertical_and_deleted_at", [
      "offerId",
      "vertical",
      "deletedAt",
    ])
    .index("by_offer_id_and_deleted_at_and_status_and_created_at", [
      "offerId",
      "deletedAt",
      "status",
      "createdAt",
    ])
    .index("by_created_at", ["createdAt"])
    .index("by_job_id", ["jobId"])
    .index("by_job_id_and_offer_id", ["jobId", "offerId"]),
  reviewOfferReports: defineTable({
    createdAt: v.number(),
    jobId: v.string(),
    offerId: v.string(),
    position: v.number(),
    report: v.any(),
    updatedAt: v.number(),
  })
    .index("by_job_id", ["jobId"])
    .index("by_job_id_offer_id", ["jobId", "offerId"]),
  reviewBatches: defineTable({
    batchId: v.string(),
    createdAt: v.number(),
    expectedCount: v.number(),
    sourceLabel: v.optional(v.string()),
    items: v.array(v.object({
      offerOutcomes: v.optional(v.array(v.object({
        adCopyResult: v.optional(v.string()),
        creativeResult: v.optional(v.string()),
        evaluationState: v.string(),
        message: v.string(),
        offerId: v.string(),
        offerName: v.string(),
        overallStatus: v.optional(v.string()),
        withOverride: v.optional(v.boolean()),
      }))),
      driveFileId: v.optional(v.string()),
      driveId: v.optional(v.string()),
      fileName: v.string(),
      itemId: v.string(),
      jobId: v.optional(v.string()),
      mediaKind: v.string(),
      message: v.string(),
      result: v.optional(v.string()),
      status: v.string(),
      vertical: v.optional(v.string()),
    })),
    reviewContext: v.optional(v.object({
      adCopy: v.string(),
      driveId: v.optional(v.string()),
      frameIntervalSeconds: v.number(),
      manualTranscript: v.string(),
      model: v.optional(v.string()),
      notes: v.string(),
      offerIds: v.array(v.string()),
      policyText: v.string(),
      sceneDetection: v.boolean(),
    })),
    notificationStatus: v.string(),
    notificationAttempts: v.optional(v.number()),
    notificationClaimId: v.optional(v.string()),
    notificationLeaseExpiresAt: v.optional(v.number()),
    notificationReady: v.optional(v.boolean()),
    attentionNotifiedAt: v.optional(v.number()),
    updatedAt: v.number(),
  })
    .index("by_batch_id", ["batchId"])
    .index("by_created_at", ["createdAt"])
    .index("by_notification_status", ["notificationStatus"])
    .index("by_notification_ready_status_lease", ["notificationReady", "notificationStatus", "notificationLeaseExpiresAt"])
    .index('by_notification_ready_and_attention_notified_at_and_updated_at', ['notificationReady', 'attentionNotifiedAt', 'updatedAt']),
  liveScanAccounts: defineTable({
    accountId: v.string(),
    accountName: v.string(),
    firstObservedAt: v.number(),
    lastObservedAt: v.number(),
    observationDate: v.string(),
    scanCount: v.number(),
    sourceUrl: v.optional(v.string()),
  })
    .index("by_date", ["observationDate"])
    .index("by_date_account", ["observationDate", "accountId"]),
  liveScanCreatives: defineTable({
    accountId: v.string(),
    adCount: v.number(),
    adIds: v.array(v.string()),
    adSetNames: v.array(v.string()),
    campaignNames: v.array(v.string()),
    creativeKey: v.string(),
    creativeName: v.string(),
    deliveryStatuses: v.array(v.string()),
    firstObservedAt: v.number(),
    lastObservedAt: v.number(),
    observationDate: v.string(),
  })
    .index("by_date", ["observationDate"])
    .index("by_date_account", ["observationDate", "accountId"])
    .index("by_date_account_creative", ["observationDate", "accountId", "creativeKey"]),
  liveScanCopies: defineTable({
    accountId: v.string(),
    adCount: v.number(),
    adIds: v.array(v.string()),
    copyKey: v.string(),
    creativeKey: v.string(),
    creativeName: v.string(),
    firstObservedAt: v.number(),
    lastObservedAt: v.number(),
    observationDate: v.string(),
    primaryText: v.string(),
  })
    .index("by_date", ["observationDate"])
    .index("by_date_account", ["observationDate", "accountId"])
    .index("by_date_account_creative_copy", [
      "observationDate",
      "accountId",
      "creativeKey",
      "copyKey",
    ]),
  liveScanReviewClaims: defineTable({
    createdAt: v.number(),
    displayName: v.string(),
    jobId: v.string(),
    key: v.string(),
    kind: v.union(v.literal("creative"), v.literal("copy")),
    leaseExpiresAt: v.optional(v.number()),
    result: v.optional(v.union(
      v.literal("green"),
      v.literal("amber"),
      v.literal("yellow"),
      v.literal("orange"),
      v.literal("red")
    )),
    status: v.string(),
    updatedAt: v.number(),
  })
    .index("by_kind_key", ["kind", "key"])
    .index("by_job_id", ["jobId"]),
  apiAllowedOrigins: defineTable({
    origin: v.string(), partnerId: v.string(), active: v.boolean(),
  }).index("by_origin_and_active", ["origin", "active"]).index("by_partner_id", ["partnerId"]),
  apiPartners: defineTable({
    accountType: v.optional(v.union(v.literal("production"), v.literal("testing"))),
    allowedOrigins: v.optional(v.array(v.string())),
    allowedOfferIds: v.array(v.string()),
    allowCustomPolicy: v.boolean(),
    concurrentReviewLimit: v.number(),
    createdAt: v.number(),
    description: v.string(),
    maxUploadMb: v.number(),
    monthlyReviewLimit: v.number(),
    name: v.string(),
    partnerId: v.string(),
    retentionDays: v.number(),
    sharedReviewOfferIds: v.optional(v.array(v.string())),
    status: v.union(v.literal("active"), v.literal("suspended")),
    unlimitedConcurrency: v.boolean(),
    unlimitedReviews: v.boolean(),
    updatedAt: v.number(),
    webhookSigningSecret: v.optional(v.string()),
    webhookUrl: v.optional(v.string()),
  })
    .index("by_partner_id", ["partnerId"])
    .index("by_status", ["status"]),
  apiKeys: defineTable({
    createdAt: v.number(),
    expiresAt: v.optional(v.number()),
    keyId: v.string(),
    lastUsedAt: v.optional(v.number()),
    name: v.string(),
    partnerId: v.string(),
    prefix: v.string(),
    revokedAt: v.optional(v.number()),
    scopes: v.array(v.string()),
    status: v.union(v.literal("active"), v.literal("revoked")),
    tokenHash: v.string(),
    updatedAt: v.number(),
  })
    .index("by_key_id", ["keyId"])
    .index("by_partner_id", ["partnerId"])
    .index("by_token_hash", ["tokenHash"]),
  // One immutable request per offer, shared by all its assets in this batch.
  apiJobTargets: defineTable({
    batchId: v.string(), routeId: v.string(), requestMeta: v.string(),
  }).index("by_batch", ["batchId"]),
  apiJobBatches: defineTable({
    comparisonIds: v.optional(v.array(v.string())),
    batchId: v.string(),
    partnerId: v.string(),
    idempotencyKey: v.optional(v.string()),
    requestHash: v.string(),
    offerId: v.string(),
    offerName: v.string(),
    requestMeta: v.string(),
    maxBytes: v.number(),
    total: v.number(),
    createdAt: v.number(),
  })
    .index("by_batch_id", ["batchId"])
    .index("by_partner_id_and_idempotency_key", ["partnerId", "idempotencyKey"]),
  apiReviewLinks: defineTable({
    comparisonTarget: v.optional(v.id("apiJobTargets")),
    comparisonGroup: v.optional(v.string()),
    apiKeyId: v.string(),
    batchId: v.optional(v.string()),
    batchPosition: v.optional(v.number()),
    requestedOfferId: v.optional(v.string()),
    routeId: v.optional(v.string()),
    offerName: v.optional(v.string()),
    executionStatus: v.optional(v.union(
      v.literal("queued"), v.literal("processing"), v.literal("completed"), v.literal("failed")
    )),
    resultColor: v.optional(v.union(v.literal("green"), v.literal("yellow"), v.literal("red"))),
    findingCount: v.optional(v.number()),
    evidenceExpiresAt: v.optional(v.number()),
    reportReady: v.optional(v.boolean()),
    progress: v.optional(v.number()),
    message: v.optional(v.string()),
    queueManaged: v.optional(v.boolean()),
    mediaUrl: v.optional(v.string()),
    leaseId: v.optional(v.string()),
    availableAt: v.optional(v.number()),
    attempts: v.optional(v.number()),
    createdAt: v.number(),
    creativeName: v.optional(v.string()),
    externalId: v.optional(v.string()),
    fileName: v.string(),
    fileSize: v.optional(v.number()),
    idempotencyKey: v.optional(v.string()),
    jobId: v.string(),
    mediaKind: v.string(),
    partnerId: v.string(),
    status: v.union(
      v.literal("active"),
      v.literal("complete"),
      v.literal("failed"),
      v.literal("deleted")
    ),
    terminalAt: v.optional(v.number()),
    updatedAt: v.number(),
  })
    .index("by_job_id", ["jobId"])
    .index("by_batch_id_and_batch_position", ["batchId", "batchPosition"])
    .index("by_partner_id_and_external_id", ["partnerId", "externalId"])
    .index("by_partner_asset_route", ["partnerId", "externalId", "routeId", "requestedOfferId"])
    .index("by_partner_id_and_external_id_and_requested_offer_id", ["partnerId", "externalId", "requestedOfferId"])
    .index("by_queue_managed_and_status_and_available_at", ["queueManaged", "status", "availableAt"])
    .index("by_partner_id_and_created_at", ["partnerId", "createdAt"])
    .index("by_partner_id_and_idempotency_key", ["partnerId", "idempotencyKey"])
    .index("by_partner_id_and_status_and_created_at", ["partnerId", "status", "createdAt"])
    .index("by_status_and_updated_at", ["status", "updatedAt"]),
  apiScanAds: defineTable({
    accountId: v.optional(v.string()),
    accountName: v.optional(v.string()),
    adSetId: v.optional(v.string()),
    adSetName: v.optional(v.string()),
    apiKeyId: v.string(),
    campaignId: v.optional(v.string()),
    campaignName: v.optional(v.string()),
    contentFingerprint: v.string(),
    creativeName: v.optional(v.string()),
    currentReviewId: v.string(),
    externalAdId: v.string(),
    fieldsSha256: v.string(),
    firstObservedAt: v.number(),
    lastChangedAt: v.number(),
    lastObservedAt: v.number(),
    mediaSha256: v.string(),
    partnerId: v.string(),
    scanCount: v.number(),
  })
    .index("by_partner_id_and_external_ad_id", ["partnerId", "externalAdId"])
    .index("by_partner_id_and_last_observed_at", ["partnerId", "lastObservedAt"]),
  apiScanObservations: defineTable({
    apiKeyId: v.string(),
    changeStatus: v.union(
      v.literal("new"),
      v.literal("unchanged"),
      v.literal("media_changed"),
      v.literal("fields_changed"),
      v.literal("media_and_fields_changed"),
      v.literal("retry")
    ),
    contentFingerprint: v.string(),
    externalAdId: v.string(),
    fieldsSha256: v.string(),
    mediaSha256: v.string(),
    observationId: v.string(),
    observedAt: v.number(),
    expiresAt: v.number(),
    partnerId: v.string(),
    previousContentFingerprint: v.optional(v.string()),
    reviewCreated: v.boolean(),
    reviewId: v.string(),
  })
    .index("by_observation_id", ["observationId"])
    .index("by_expires_at", ["expiresAt"])
    .index("by_partner_id_and_observed_at", ["partnerId", "observedAt"])
    .index("by_partner_id_and_external_ad_id_and_observed_at", [
      "partnerId",
      "externalAdId",
      "observedAt",
    ]),
  apiMonthlyUsage: defineTable({
    createdAt: v.number(),
    monthKey: v.string(),
    partnerId: v.string(),
    reviewsCreated: v.number(),
    updatedAt: v.number(),
  }).index("by_partner_id_and_month_key", ["partnerId", "monthKey"]),
  apiEvidenceBundles: defineTable({
    bundle: v.any(),
    createdAt: v.number(),
    expiresAt: v.number(),
    jobId: v.string(),
    partnerId: v.string(),
    updatedAt: v.number(),
  })
    .index("by_job_id", ["jobId"])
    .index("by_expires_at", ["expiresAt"]),
  apiWebhookDeliveries: defineTable({
    attempts: v.number(),
    claimId: v.optional(v.string()),
    createdAt: v.number(),
    deliveryId: v.string(),
    eventType: v.string(),
    jobId: v.string(),
    lastError: v.optional(v.string()),
    leaseExpiresAt: v.optional(v.number()),
    nextAttemptAt: v.number(),
    partnerId: v.string(),
    payload: v.any(),
    responseStatus: v.optional(v.number()),
    status: v.union(
      v.literal("pending"),
      v.literal("claimed"),
      v.literal("delivered"),
      v.literal("failed")
    ),
    updatedAt: v.number(),
  })
    .index("by_delivery_id", ["deliveryId"])
    .index("by_job_id", ["jobId"])
    .index("by_partner_id_and_created_at", ["partnerId", "createdAt"])
    .index("by_status_and_next_attempt_at", ["status", "nextAttemptAt"])
    .index("by_status_and_lease_expires_at", ["status", "leaseExpiresAt"]),
  learningEvidence: defineTable({
    jobId: v.string(), offerId: v.string(), guidelineVersion: v.number(), learningVersion: v.number(),
    fingerprint: v.string(), evidence: v.any(), complete: v.boolean(), createdAt: v.number(),
  }).index('by_job_id_and_offer_id', ['jobId', 'offerId']),
  learningStates: defineTable({
    offerId: v.string(), enabled: v.boolean(), generation: v.number(), version: v.number(),
    minimumRunGeneration: v.optional(v.number()),
    rerunRequested: v.optional(v.boolean()),
    status: v.union(v.literal('pending'), v.literal('processing'), v.literal('idle'), v.literal('failed'), v.literal('paused')),
    nextAttemptAt: v.number(), attempts: v.number(), leaseToken: v.optional(v.string()),
    message: v.string(), updatedAt: v.number(), suppressedKeys: v.array(v.string()),
  }).index('by_offer_id', ['offerId']).index('by_status_and_next_attempt_at', ['status', 'nextAttemptAt']),
  learningVersions: defineTable({
    offerId: v.string(), version: v.number(), guidelineVersion: v.number(), generation: v.number(),
    lessons: v.array(lessonValidator), baseText: v.string(),
    reason: v.string(), actor: v.string(), createdAt: v.number(), metrics: learningMetricsValidator,
    decisions: v.array(v.object({ id: v.string(), jobId: v.string(), decidedAt: v.number(),
      decision: v.string(), note: v.string(), reason: v.string() })),
  }).index('by_offer_id_and_version', ['offerId', 'version']),
  learningRuns: defineTable({
    offerId: v.string(), generation: v.number(), guidelineVersion: v.number(), createdAt: v.number(),
    candidates: v.array(candidateValidator), message: v.string(),
  }).index('by_offer_id_and_created_at', ['offerId', 'createdAt']),
  learningShadows: defineTable({
    offerId: v.string(), jobId: v.string(), runId: v.id('learningRuns'), fingerprint: v.string(),
    baseline: v.string(), candidate: v.string(), createdAt: v.number(),
  }).index('by_offer_id_and_run_id', ['offerId', 'runId'])
    .index('by_job_id_and_offer_id', ['jobId', 'offerId']),
  offerProfiles: defineTable({
    createdAt: v.number(),
    displayName: v.string(),
    enabled: v.boolean(),
    internalOverrides: v.array(v.object({
      enabled: v.boolean(),
      guidance: v.string(),
      overrideId: v.string(),
      rationale: v.string(),
      title: v.string(),
    })),
    isDefault: v.boolean(),
    offerId: v.string(),
    officialGuidelines: v.string(),
    updatedAt: v.number(),
    version: v.number(),
  })
    .index("by_offer_id", ["offerId"])
    .index("by_enabled", ["enabled"])
    .index("by_default", ["isDefault"]),
  offerProfileRevisions: defineTable({
    createdAt: v.number(),
    displayName: v.string(),
    enabled: v.boolean(),
    internalOverrides: v.array(v.object({
      enabled: v.boolean(),
      guidance: v.string(),
      overrideId: v.string(),
      rationale: v.string(),
      title: v.string(),
    })),
    isDefault: v.boolean(),
    offerId: v.string(),
    officialGuidelines: v.string(),
    updatedAt: v.number(),
    version: v.number(),
  })
    .index("by_offer_id_version", ["offerId", "version"]),
});
