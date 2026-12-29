import { v } from 'convex/values';
import { internalMutation, mutation, query, type QueryCtx } from './_generated/server';
import type { Doc, Id } from './_generated/dataModel';
import { creative, capture } from './acpLiveTypes.ts';
import { creativeText } from './creativeText.ts';
import { classifyReviewVertical } from './reviewVerticals.ts';

const DAY = 86400000;
const leaseMs = 15 * 60_000;
const auth = { secret: v.string() };
const scope = { ...auth, accountId: v.string(), assignment: v.string() };
const slot = { ...scope, id: v.id('acpObservations') };
function authorize(secret: string) {
  if (!secret || secret !== process.env.CONVEX_HTTP_SECRET) throw Error('Unauthorized');
}
function monitor(ctx: QueryCtx, id: string) {
  return ctx.db
    .query('acpMonitors')
    .withIndex('by_account', (q) => q.eq('accountId', id))
    .unique();
}
async function active(ctx: QueryCtx, id: string) {
  const p = await ctx.db
    .query('publishers')
    .withIndex('by_publisher_id', (q) => q.eq('publisherId', id))
    .unique();
  return p?.clientId === 'acp' && p.status === 'active';
}
async function assigned(ctx: QueryCtx, a: { secret: string; accountId: string; assignment: string }) {
  authorize(a.secret);
  const m = await monitor(ctx, a.accountId);
  if (!m || m.assignment !== a.assignment || !m.enabled || !(await active(ctx, m.publisherId)))
    throw Error('Assignment unavailable');
  return m;
}
async function current(
  ctx: QueryCtx,
  a: { secret: string; accountId: string; assignment: string; id: Id<'acpObservations'> },
) {
  const m = await assigned(ctx, a);
  const row = await ctx.db.get(a.id);
  if (!row || row.assignment !== m.assignment || row.lastSeen !== m.checkedAt) throw Error('Observation changed');
  return row;
}
const check = (ctx: QueryCtx, assignment: string, key: string) =>
  ctx.db
    .query('acpChecks')
    .withIndex('by_key', (q) => q.eq('assignment', assignment).eq('key', key))
    .unique();

export const dashboard = query({
  args: auth,
  handler: async (ctx, a) => {
    authorize(a.secret);
    const publishers = (
      await ctx.db
        .query('publishers')
        .withIndex('by_client_id', (q) => q.eq('clientId', 'acp'))
        .collect()
    )
      .filter((p) => p.status === 'active')
      .map(({ publisherId, name }) => ({ publisherId, name }));
    const monitors = (await ctx.db.query('acpMonitors').collect()).map(({ _id, _creationTime, ...m }) => m);
    return { publishers, monitors };
  },
});

export const configure = mutation({
  args: {
    ...auth,
    accountId: v.string(),
    name: v.string(),
    publisherId: v.string(),
    enabled: v.boolean(),
    revision: v.number(),
    nonce: v.string(),
  },
  handler: async (ctx, a) => {
    authorize(a.secret);
    const m = await monitor(ctx, a.accountId);
    if ((m?.revision ?? 0) !== a.revision) return false;
    if (!(await active(ctx, a.publisherId)) && (!m || a.enabled || m.publisherId !== a.publisherId)) return false;
    const changed = m?.publisherId !== a.publisherId;
    const value = {
      accountId: a.accountId,
      name: a.name,
      publisherId: a.publisherId,
      enabled: a.enabled,
      assignment: changed ? a.nonce : m.assignment,
      revision: a.revision + 1,
    };
    if (!m) await ctx.db.insert('acpMonitors', value);
    else if (changed) await ctx.db.replace(m._id, value);
    else await ctx.db.patch(m._id, { ...value, requestedAt: a.enabled ? m.requestedAt : undefined });
    return true;
  },
});

export const requestScan = mutation({
  args: scope,
  handler: async (ctx, a) => {
    const m = await assigned(ctx, a);
    if (!m.requestedAt) await ctx.db.patch(m._id, { requestedAt: Date.now() });
    return true;
  },
});

// Only an explicitly reconciled snapshot can advance the current inventory pointer.
// Optimistic concurrency also prevents a previous publisher's in-flight scan from landing.
export const observe = mutation({
  args: {
    ...scope,
    revision: v.number(),
    observedAt: v.number(),
    expected: v.number(),
    issue: v.string(),
    items: v.array(creative),
  },
  handler: async (ctx, a) => {
    const m = await assigned(ctx, a);
    if (m.revision !== a.revision || a.observedAt <= (m.checkedAt ?? 0) || a.observedAt > Date.now() + 60_000)
      return false;
    const keys = new Set(a.items.map((i) => i.adId + ':' + i.card));
    const malformed = a.items.some((i) => {
      const cards = a.items.filter((other) => other.adId === i.adId);
      return i.card === 0 ? cards.length !== 1 : i.card > cards.length;
    });
    const issue =
      a.issue ||
      (malformed || a.items.length > 150 || keys.size !== a.items.length || a.expected !== a.items.length
        ? 'Incomplete inventory. Previous results retained.'
        : '');
    const attempt = { attemptedAt: Date.now(), revision: m.revision + 1, requestedAt: undefined };
    if (issue) {
      await ctx.db.patch(m._id, { ...attempt, issue });
      return false;
    }
    for (const item of a.items) {
      const prev = await ctx.db
        .query('acpObservations')
        .withIndex('by_item', (q) =>
          q
            .eq('assignment', m.assignment)
            .eq('item.adId', item.adId)
            .eq('item.card', item.card)
            .eq('item.version', item.version),
        )
        .unique();
      if (prev) {
        // Reusing previously captured bytes requires stable creative and asset identities.
        const reusable =
          prev.lastSeen === m.checkedAt &&
          item.creativeId &&
          item.assetId &&
          prev.mediaAt &&
          a.observedAt - prev.mediaAt < DAY;
        await ctx.db.patch(prev._id, {
          item,
          lastSeen: a.observedAt,
          ...(reusable || (prev.started && Date.now() - prev.started < leaseMs)
            ? {}
            : { check: undefined, mediaAt: undefined, error: undefined, started: undefined, ticket: undefined }),
        });
      } else
        await ctx.db.insert('acpObservations', {
          assignment: m.assignment,
          item,
          firstSeen: a.observedAt,
          lastSeen: a.observedAt,
        });
    }
    await ctx.db.patch(m._id, {
      ...attempt,
      checkedAt: a.observedAt,
      observedCount: a.items.length,
      issue: undefined,
    });
    return true;
  },
});

async function visible(ctx: QueryCtx, publisher: string, job: string) {
  const owner = await ctx.db
    .query('publisherSubmissions')
    .withIndex('by_client_id_and_job_id', (q) => q.eq('clientId', 'acp').eq('jobId', job))
    .unique();
  if (owner?.publisherId !== publisher) return null;
  const s = await ctx.db
    .query('reviewOfferStats')
    .withIndex('by_job_id_and_offer_id', (q) => q.eq('jobId', job).eq('offerId', 'acp'))
    .unique();
  if (
    !s ||
    s.withheld ||
    s.deletedAt !== undefined ||
    !s.hasCreative ||
    s.status !== 'complete' ||
    (s.publisherId && s.publisherId !== publisher) ||
    (s.vertical ?? classifyReviewVertical(s.fileName || '')) !== 'auto-insurance'
  )
    return null;
  return s;
}
async function decision(ctx: QueryCtx, job: string) {
  return ctx.db
    .query('clientReviewDecisions')
    .withIndex('by_client_id_and_offer_id_and_job_id', (q) =>
      q.eq('clientId', 'acp').eq('offerId', 'acp').eq('jobId', job),
    )
    .unique();
}
async function original(ctx: QueryCtx, job: string) {
  const source = await ctx.db
    .query('learningEvidence')
    .withIndex('by_job_id_and_offer_id', (q) => q.eq('jobId', job).eq('offerId', 'acp'))
    .unique();
  const evidence = source?.evidence?.summary
    ? (
        await ctx.db
          .query('approvalEvidence')
          .withIndex('by_job', (q) => q.eq('jobId', job))
          .unique()
      )?.evidence
    : source?.evidence;
  const text = creativeText(evidence);
  return {
    copy: evidence?.submitted_ad_copy?.text ?? null,
    speech: (text.transcript || '').slice(0, 3000),
    onscreen: (text.onscreen_text || '').slice(0, 3000),
  };
}
async function frames(ctx: QueryCtx, job: string) {
  const f = await ctx.db
    .query('reviewEvidenceFrames')
    .withIndex('by_job_id', (q) => q.eq('jobId', job))
    .unique();
  return f?.frames.slice(0, 8) ?? [];
}
export const library = query({
  args: { ...scope, cursor: v.union(v.string(), v.null()) },
  handler: async (ctx, a) => {
    const m = await assigned(ctx, a);
    const page = await ctx.db
      .query('publisherSubmissions')
      .withIndex('by_publisher_id', (q) => q.eq('publisherId', m.publisherId))
      .order('desc')
      .paginate({ numItems: 8, cursor: a.cursor });
    const rows = [];
    for (const { jobId, clientId } of page.page) {
      if (clientId !== 'acp') continue;
      const s = await visible(ctx, m.publisherId, jobId);
      if (!s) continue;
      const media = await ctx.db
        .query('reviewMedia')
        .withIndex('by_job_id', (q) => q.eq('jobId', jobId))
        .unique();
      const file = media ? await ctx.db.system.get('_storage', media.storageId) : null;
      const cached = await ctx.db
        .query('acpFrameIndex')
        .withIndex('by_job', (q) => q.eq('jobId', jobId))
        .unique();
      const images = cached ? [] : await frames(ctx, jobId);
      rows.push({
        jobId,
        created: s.createdAt,
        sha: file?.sha256 ?? '',
        marks: cached?.marks ?? [],
        lastFrame: cached?.lastFrame ?? Math.max(0, ...images.map((i) => i.timestamp ?? 0)),
        urls: await Promise.all(images.map((i) => ctx.storage.getUrl(i.storageId))),
        ...(await original(ctx, jobId)),
      });
    }
    return { rows, cursor: page.isDone ? null : page.continueCursor };
  },
});
export const indexFrames = mutation({
  args: { ...scope, jobId: v.string(), marks: v.array(v.string()), lastFrame: v.number() },
  handler: async (ctx, a) => {
    const m = await assigned(ctx, a);
    if (!(await visible(ctx, m.publisherId, a.jobId))) return;
    if (
      !(await ctx.db
        .query('acpFrameIndex')
        .withIndex('by_job', (q) => q.eq('jobId', a.jobId))
        .unique())
    )
      await ctx.db.insert('acpFrameIndex', {
        jobId: a.jobId,
        marks: a.marks,
        lastFrame: a.lastFrame,
        updatedAt: Date.now(),
      });
  },
});

export const begin = mutation({
  args: { ...slot, ticket: v.string() },
  handler: async (ctx, a) => {
    const row = await current(ctx, a);
    if (row.started && Date.now() - row.started < leaseMs) return null;
    await ctx.db.patch(row._id, { ticket: a.ticket, started: Date.now(), error: undefined });
    return row.item;
  },
});
export const claim = mutation({
  args: { ...slot, ticket: v.string(), key: v.string() },
  handler: async (ctx, a) => {
    const row = await current(ctx, a);
    if (row.ticket !== a.ticket) return false;
    const existing = await check(ctx, a.assignment, a.key);
    const now = Date.now();
    const take = !existing || (!existing.result && (!existing.lease || now - existing.updatedAt >= leaseMs));
    if (!existing)
      await ctx.db.insert('acpChecks', {
        assignment: a.assignment,
        key: a.key,
        lease: a.ticket,
        updatedAt: now,
        match: '',
        reason: '',
      });
    else if (take) await ctx.db.patch(existing._id, { lease: a.ticket, updatedAt: now });
    else if (existing.result) await ctx.db.patch(existing._id, { updatedAt: now });
    await ctx.db.patch(row._id, {
      check: a.key,
      mediaAt: now,
      ...(take ? {} : { started: undefined, ticket: undefined }),
    });
    return take;
  },
});
export const finish = mutation({
  args: {
    ...scope,
    ticket: v.string(),
    key: v.string(),
    result: capture,
    match: v.string(),
    reason: v.string(),
    candidate: v.string(),
  },
  handler: async (ctx, a) => {
    await assigned(ctx, a);
    const entry = await check(ctx, a.assignment, a.key);
    if (!entry || entry.lease !== a.ticket) return false;
    await ctx.db.patch(entry._id, {
      lease: undefined,
      result: a.result,
      updatedAt: Date.now(),
      match: a.match,
      reason: a.reason,
      candidate: a.candidate || undefined,
    });
    return true;
  },
});
export const closeTicket = mutation({
  args: { ...slot, ticket: v.string(), error: v.string() },
  handler: async (ctx, a) => {
    authorize(a.secret);
    const row = await ctx.db.get(a.id);
    if (row?.ticket !== a.ticket || row.assignment !== a.assignment) return;
    if (a.error && row.check) {
      const entry = await check(ctx, a.assignment, row.check);
      if (entry?.lease === a.ticket) await ctx.db.patch(entry._id, { lease: undefined });
    }
    await ctx.db.patch(row._id, { started: undefined, ticket: undefined, error: a.error || undefined });
  },
});

async function describe(ctx: QueryCtx, m: Doc<'acpMonitors'>, row: Doc<'acpObservations'>, detail: boolean) {
  const entry = row.check ? await check(ctx, m.assignment, row.check) : null;
  const result = entry?.result;
  const job = entry?.candidate;
  const s = job ? await visible(ctx, m.publisherId, job) : null;
  const d = s ? await decision(ctx, s.jobId) : null;
  const busy = Boolean(
    (row.started && Date.now() - row.started < leaseMs) ||
    (entry?.lease && Date.now() - entry.updatedAt < leaseMs),
  );
  let status = 'unverified';
  let reason =
    row.error || (row.started || entry ? 'Check interrupted. Retry with a fresh capture.' : 'Media needed');
  if (busy) {
    status = 'checking';
    reason = 'Checking the captured creative';
  } else if (!row.error && result && entry) {
    status = entry.match;
    reason = entry.reason;
    if (job && !s) {
      status = 'unverified';
      reason = 'Original submission is no longer available.';
    } else if (status === 'exact')
      status = d?.decision === 'disapproved' ? 'rejected' : (d?.decision ?? 'pending');
    if (!row.item.complete) {
      status = 'unverified';
      reason = 'Incomplete creative or missing variants.';
    }
    if (status === 'approved' && d && d.decidedAt > row.lastSeen) {
      reason = 'Approved after this observation. Earlier delivery needs verification.';
      status = 'unverified';
    }
    if (status === 'rejected' && d && d.decidedAt > row.lastSeen) {
      reason = 'Disapproved after the observation. Check for continued delivery.';
    }
  }
  const same = Boolean(job && s);
  const image = detail && s ? (await frames(ctx, s.jobId))[0] : undefined;
  const comparison =
    detail && s
      ? { ...(await original(ctx, s.jobId)), url: image ? await ctx.storage.getUrl(image.storageId) : null }
      : null;
  return {
    id: row._id,
    ...row.item,
    firstSeen: row.firstSeen,
    lastSeen: row.lastSeen,
    mediaAt: row.mediaAt,
    status,
    reason,
    assessment: result?.assessment ?? '',
    jobId: same ? job : null,
    filename: s?.fileName ?? '',
    decision: d?.decision ?? null,
    decidedAt: d?.decidedAt,
    original: comparison,
    report: detail ? (result ?? null) : null,
  };
}
export const inventory = query({
  args: scope,
  handler: async (ctx, a) => {
    const m = await assigned(ctx, a);
    if (!m.checkedAt) return [];
    const rows = await ctx.db
      .query('acpObservations')
      .withIndex('by_current', (q) => q.eq('assignment', m.assignment).eq('lastSeen', m.checkedAt!))
      .collect();
    if (rows.length !== m.observedCount) throw Error('Inventory expired');
    return Promise.all(rows.map((row) => describe(ctx, m, row, false)));
  },
});
export const detail = query({
  args: slot,
  handler: async (ctx, a) => describe(ctx, await assigned(ctx, a), await current(ctx, a), true),
});
export const cleanup = internalMutation({
  args: {},
  handler: async (ctx) => {
    const before = Date.now() - 30 * DAY;
    for (const table of ['acpFrameIndex', 'acpChecks'] as const) {
      for (const row of await ctx.db
        .query(table)
        .withIndex('by_expiry', (q) => q.lt('updatedAt', before))
        .take(60))
        await ctx.db.delete(row._id);
    }
    for (const row of await ctx.db
      .query('acpObservations')
      .withIndex('by_expiry', (q) => q.lt('lastSeen', before))
      .take(150))
      await ctx.db.delete(row._id);
  },
});
