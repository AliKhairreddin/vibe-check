import { defineTable } from 'convex/server';
import { v } from 'convex/values';

export const creative = v.object({
  adId: v.string(),
  name: v.string(),
  campaign: v.string(),
  card: v.number(),
  creativeId: v.string(),
  assetId: v.string(),
  copy: v.string(),
  headline: v.string(),
  delivery: v.union(v.literal('delivering'), v.literal('recent'), v.literal('active')),
  complete: v.boolean(),
  version: v.string(),
});

export const capture = v.object({
  hash: v.string(),
  kind: v.string(),
  thumbnail: v.string(),
  speech: v.string(),
  onscreen: v.string(),
  marks: v.array(v.string()),
  duration: v.number(),
  coverage: v.string(),
  summary: v.string(),
  assessment: v.string(),
  findings: v.array(v.string()),
  policy: v.string(),
});

export const liveTables = {
  acpMonitors: defineTable({
    accountId: v.string(),
    name: v.string(),
    publisherId: v.string(),
    assignment: v.string(),
    enabled: v.boolean(),
    requestedAt: v.optional(v.number()),
    checkedAt: v.optional(v.number()),
    observedCount: v.optional(v.number()),
    attemptedAt: v.optional(v.number()),
    issue: v.optional(v.string()),
    revision: v.number(),
  }).index('by_account', ['accountId']),
  acpObservations: defineTable({
    assignment: v.string(),
    item: creative,
    firstSeen: v.number(),
    lastSeen: v.number(),
    mediaAt: v.optional(v.number()),
    check: v.optional(v.string()),
    error: v.optional(v.string()),
    ticket: v.optional(v.string()),
    started: v.optional(v.number()),
  })
    .index('by_current', ['assignment', 'lastSeen'])
    .index('by_expiry', ['lastSeen'])
    .index('by_item', ['assignment', 'item.adId', 'item.card', 'item.version']),
  acpChecks: defineTable({
    assignment: v.string(),
    key: v.string(),
    updatedAt: v.number(),
    lease: v.optional(v.string()),
    result: v.optional(capture),
    candidate: v.optional(v.string()),
    match: v.string(),
    reason: v.string(),
  })
    .index('by_key', ['assignment', 'key'])
    .index('by_expiry', ['updatedAt']),
  acpFrameIndex: defineTable({
    jobId: v.string(),
    marks: v.array(v.string()),
    lastFrame: v.number(),
    updatedAt: v.number(),
  })
    .index('by_job', ['jobId'])
    .index('by_expiry', ['updatedAt']),
};
