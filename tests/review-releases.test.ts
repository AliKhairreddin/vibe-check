import * as approval from '../convex/approvalChecks.ts';
import assert from 'node:assert/strict';
import test from 'node:test';
import { getSelection, release, restrictSmartFinancialAutoBatch } from '../convex/reviewReleases.ts';
import { retractKissterraOctober23Agt, kissterraOctober23BatchId, kissterraOctober23AgtTargets } from '../convex/reviewReleaseRepairs.ts';
import { upsertStatus, softDelete, syncReviewOfferStats, getStatus, getReport as getAdminReport, listRecent } from '../convex/reviews.ts';
import { list, getDetail, getReport, hasReview, decide, clearDecision } from '../convex/clientReviews.ts';
import { listSubmissions, createShare, getShare } from '../convex/workspaces.ts';
import { getAccessibleReview, getSharedOfferReport, listSharedOfferReviews } from '../convex/apiPartners.ts';
import { getBatch, getBatches } from '../convex/batches.ts';
import { deletableBatchReviewIds, hasBatchReleases, hasReviewReleases, isReviewDeletable } from '../frontend/src/lib/review-releases.ts';
import { hasReviewReleases as hasStoredReviewReleases } from '../convex/reviewReleaseState.ts';

const secret = 'release-test-secret';
process.env.CONVEX_HTTP_SECRET = secret;

test('release button distinguishes private, released, and legacy reviews', () => {
  const complete = { status: 'complete', report_ready: true };
  assert.equal(hasReviewReleases({ ...complete, released_offer_ids: [] }), false);
  assert.equal(hasReviewReleases({ ...complete, released_offer_ids: ['smart-financial'] }), true);
  assert.equal(hasReviewReleases({ ...complete, released_offer_ids: ['smart-financial', 'kissterra'] }), true);
  assert.equal(hasReviewReleases({ ...complete, released_offer_ids: null }), true);
  assert.equal(hasReviewReleases(complete), true);
  assert.equal(hasReviewReleases({ status: 'queued', report_ready: false }), false);
  assert.equal(hasReviewReleases(undefined), false);
});

test('Manage and deletion agree for legacy, partial, timestamp-only, private and active reviews', () => {
  const cases = [
    { status: 'complete', report_ready: true, released_offer_ids: [], released: false, deletable: true },
    { status: 'complete', report_ready: true, released_offer_ids: ['kissterra'], released: true, deletable: false },
    { status: 'complete', report_ready: true, released_offer_ids: null, released: true, deletable: false },
    { status: 'complete', report_ready: true, released: true, deletable: false },
    { status: 'complete', report_ready: true, released_offer_ids: [], released_at: 0, released: true, deletable: false },
    { status: 'failed', report_ready: false, released_offer_ids: [], released: false, deletable: true },
    { status: 'failed', report_ready: false, released: false, deletable: true },
    { status: 'failed', report_ready: false, released_offer_ids: ['kissterra'], released: true, deletable: false },
    { status: 'queued', report_ready: true, released_offer_ids: [], released: false, deletable: false },
  ];
  for (const review of cases) {
    assert.equal(hasReviewReleases(review), review.released);
    assert.equal(isReviewDeletable(review), review.deletable);
    assert.equal(hasStoredReviewReleases({
      status: review.status, reportReady: review.report_ready,
      releasedOfferIds: review.released_offer_ids ?? undefined, releasedAt: review.released_at,
    }), review.released);
  }
});
const invoke = (fn: any, ctx: any, args: any = {}) => fn._handler(ctx, { secret, ...args });
function fixture() {
  const tables: Record<string, any[]> = {};
  let serial = 0;
  const db = {
    query(table: string) {
      const predicates: ((row: any) => boolean)[] = [];
      let descending = false;
      const index = {
        gt(key: string, value: number) { predicates.push(row => row[key] > value); return index; },
        lte(key: string, value: number) { predicates.push(row => row[key] <= value); return index; },
        eq(key: string, value: unknown) { predicates.push(row => row[key] === value); return index; } };
      const rows = () => (tables[table] ?? []).filter(row => predicates.every(test => test(row))).sort((a, b) => (a._creationTime - b._creationTime) * (descending ? -1 : 1));
      const query = {
        withIndex(_name: string, configure?: (index: any) => void) { configure?.(index); return query; },
        order(order: string) { descending = order === 'desc'; return query; },
        async take(n: number) { return rows().slice(0, n); }, async collect() { return rows(); },
        async paginate(opts: any) {
          const start = Number(opts.cursor ?? 0);
          const matching = rows();
          const end = Math.min(start + opts.numItems, matching.length);
          return { page: matching.slice(start, end), isDone: end >= matching.length, continueCursor: String(end) };
        },
        async unique() { const result = rows(); assert.ok(result.length < 2); return result[0] ?? null; }, async first() { return rows()[0] ?? null; },
      };
      return query;
    },
    async insert(table: string, value: any) { const row = { ...value, _id: `${table}:${++serial}`, _creationTime: serial }; (tables[table] ??= []).push(row); return row._id; },
    async patch(id: string, value: any) { const row = Object.values(tables).flat().find(row => row._id === id); assert.ok(row); Object.assign(row, value); },
    async replace(id: string, value: any) { const row = Object.values(tables).flat().find(row => row._id === id); assert.ok(row); const createdAt = row._creationTime; for (const key of Object.keys(row)) delete row[key]; Object.assign(row, value, { _id: id, _creationTime: createdAt }); },
    async delete(id: string) { for (const rows of Object.values(tables)) { const i = rows.findIndex(row => row._id === id); if (i >= 0) rows.splice(i, 1); } },
  };
  const ctx = { db, storage: { delete: async () => {} }, scheduler: { runAfter: async () => 'scheduled' } } as any;
  async function add(jobId = 'creative', extra: any = {}) {
    const report = { offer_results: ['kissterra', 'smart-financial'].map(offerId => ({ offer_id: offerId, overall_status: 'green', summary: 'Checked', findings: [] })) };
    const id = await db.insert('reviews', { jobId, fileName: 'creative.mp4', status: 'complete', hasCreative: true, reportReady: true, offerIds: ['kissterra', 'smart-financial'], releasedOfferIds: [], report, createdAt: 1, updatedAt: 1, ...extra });
    const review = tables.reviews.find(row => row._id === id);
    await syncReviewOfferStats(ctx, review, 1);
    return review;
  }
  const releaseArgs = { jobIds: ['creative'], offerIds: ['smart-financial'], confirmed: true, releasedBy: 'admin' };
  return { ctx, tables, add, releaseArgs };
}

test('October 23 retraction removes only the 20 verified Kissterra releases and prevents repeat release', async () => {
  const { ctx, tables, add } = fixture();
  const batchId = kissterraOctober23BatchId;
  const targets = new Set(kissterraOctober23AgtTargets.map(([id]) => id));
  for (const [jobId, fileName] of kissterraOctober23AgtTargets) {
    await add(jobId, { fileName, batchId, releasedOfferIds: ['kissterra', 'smart-financial'], releasedAt: 123 });
  }
  for (let i = 0; i < 41; i++) await add(`keep-${i}`, { batchId, releasedOfferIds: ['kissterra'], releasedAt: 123 });
  const batch = { batchId, sourceLabel: '23 Oct 2026 Auto', expectedCount: 61, items: tables.reviews.map(row => ({ jobId: row.jobId, fileName: row.fileName, status: 'complete' })) };
  await ctx.db.insert('reviewBatches', batch);
  await invoke(createShare, ctx, { shareId: 'oct23', tokenHash: 'oct23', ownerKey: 'admin', title: 'October 23', expiresAt: Date.now() + 100000,
    items: tables.reviews.map(row => ({ jobId: row.jobId, offerId: 'kissterra' })) });
  const before = structuredClone(tables);
  const preview = await invoke(retractKissterraOctober23Agt, ctx, { dryRun: true });
  assert.equal(preview.matched, 20);
  assert.equal(preview.changed, 20);
  assert.deepEqual(tables, before);
  tables.reviews[19].fileName = 'unexpected.mp4';
  const mismatched = structuredClone(tables);
  await assert.rejects(invoke(retractKissterraOctober23Agt, ctx, { dryRun: false }), /verified retraction target/);
  assert.deepEqual(tables, mismatched);
  tables.reviews[19].fileName = kissterraOctober23AgtTargets[19][1];
  assert.equal((await invoke(retractKissterraOctober23Agt, ctx, { dryRun: false })).changed, 20);
  assert.equal(tables.reviewReleaseEvents.length, 20);
  assert.ok(tables.reviewReleaseEvents.every(event => event.action === 'retract' && event.previousReleasedOfferIds.includes('kissterra')));
  for (const row of tables.reviews) {
    const original = before.reviews.find(r => r.jobId === row.jobId);
    if (!targets.has(row.jobId)) { assert.deepEqual(row, original); continue; }
    assert.deepEqual(row.releasedOfferIds, ['smart-financial']);
    assert.deepEqual(row.blockedReleaseOfferIds, ['kissterra']);
    assert.equal(row.releasedAt, 123);
    assert.deepEqual(row.report, original.report);
    const args = { jobId: row.jobId, clientId: 'kissterra', offerId: 'kissterra' };
    assert.equal(await invoke(hasReview, ctx, args), false);
    assert.equal(await invoke(getDetail, ctx, args), null);
    assert.equal(await invoke(getReport, ctx, args), null);
    assert.equal(await invoke(hasReview, ctx, { ...args, offerId: 'smart-financial' }), true);
    await assert.rejects(invoke(decide, ctx, { ...args, decision: 'approved' }), /unavailable/i);
  }
  assert.equal((await invoke(list, ctx, { clientId: 'kissterra', offerId: 'kissterra', limit: 100 })).length, 41);
  assert.equal((await invoke(getShare, ctx, { tokenHash: 'oct23' })).items.length, 41);
  assert.equal((await invoke(retractKissterraOctober23Agt, ctx, { dryRun: false })).changed, 0);
  assert.equal(tables.reviewReleaseEvents.length, 20);
  const selection = await invoke(getSelection, ctx, { batchId });
  assert.equal(selection.offers.find((offer: any) => offer.offer_id === 'kissterra').total, 41);
  assert.equal((await invoke(release, ctx, { jobIds: selection.job_ids, offerIds: ['kissterra'], confirmed: true, releasedBy: 'admin' })).released, 0);
  await assert.rejects(invoke(release, ctx, { jobIds: [kissterraOctober23AgtTargets[0][0]], offerIds: ['kissterra'], confirmed: true, releasedBy: 'admin' }), /Choose offers/);
  // Later report/status projection refreshes must preserve the withdrawal.
  for (const row of tables.reviews.filter(row => targets.has(row.jobId))) await syncReviewOfferStats(ctx, row, 456);
  assert.equal((await invoke(getShare, ctx, { tokenHash: 'oct23' })).items.length, 41);
  assert.equal((await invoke(list, ctx, { clientId: 'kissterra', offerId: 'kissterra', limit: 100 })).length, 41);
});

test('pending keeps the assessment, decisions override it, and reset restores it across review and batch responses', async () => {
  for (const assessment of ['green', 'yellow', 'red']) {
    const { ctx, tables, add } = fixture();
    await add('creative', { releasedOfferIds: undefined, batchId: 'batch', batchItemId: 'item', report: {
      offer_outcomes: ['kissterra', 'smart-financial'].map(offer_id => ({ offer_id, offer_name: offer_id, evaluation_state: 'evaluated', overall_status: assessment, message: '' })),
      offer_results: ['kissterra', 'smart-financial'].map(offer_id => ({ offer_id, overall_status: assessment, summary: 'Original assessment', findings: [] })),
    } });
    await ctx.db.insert('reviewBatches', { batchId: 'batch', createdAt: 1, updatedAt: 1, expectedCount: 1, notificationStatus: 'sent', items: [{
      itemId: 'item', jobId: 'creative', fileName: 'creative.mp4', mediaKind: 'video', status: 'complete', message: '',
      offerOutcomes: ['kissterra', 'smart-financial'].map(offerId => ({ offerId, offerName: offerId, evaluationState: 'evaluated', overallStatus: assessment, message: '' })),
    }] });
    const args = { clientId: 'kissterra', offerId: 'kissterra', jobId: 'creative' };
    for (const [decision, expected] of [[null, assessment], ['approved', 'green'], ['disapproved', 'red'], [null, assessment]]) {
      if (decision) await invoke(decide, ctx, { ...args, decision, feedbackReason: 'business_decision' });
      else await invoke(clearDecision, ctx, args);
      const [review] = await invoke(list, ctx, { ...args, limit: 100 });
      const detail = await invoke(getDetail, ctx, args);
      for (const value of [review, detail.review]) {
        assert.equal(value.aiStatus, assessment);
        assert.equal(value.effectiveStatus, expected);
        assert.equal(value.decision?.decision ?? null, decision);
      }
      const batch = await invoke(getBatch, ctx, { batchId: 'batch' });
      const [listedBatch] = await invoke(getBatches, ctx, { batchIds: ['batch'] });
      const status = await invoke(getStatus, ctx, { jobId: 'creative' });
      const report = await invoke(getAdminReport, ctx, { jobId: 'creative' });
      const [recent] = await invoke(listRecent, ctx, { limit: 100 });
      for (const value of [batch.items[0], listedBatch.items[0], status, report, recent]) {
        const result = value.offer_outcomes.find((outcome: any) => outcome.offer_id === 'kissterra');
        assert.equal(result.automated_status ?? result.overall_status, assessment);
        assert.equal(result.effective_status ?? result.overall_status, expected);
        assert.equal(result.overall_status, expected);
        assert.equal(result.client_decision ?? null, decision);
        assert.equal(value.offer_outcomes.find((outcome: any) => outcome.offer_id === 'smart-financial').overall_status, assessment);
      }
      assert.equal(tables.reviewBatches[0].items[0].offerOutcomes[0].overallStatus, assessment);
      assert.equal(tables.reviewOfferStats[0].resultStatus, assessment);
    }
  }
});

test('review lists retain saved decisions beyond 1,000 account decisions, including after changes and reset', async () => {
  const { ctx, tables, add } = fixture();
  for (let i = 0; i < 1_005; i++) {
    await ctx.db.insert('clientReviewDecisions', {
      clientId: 'kissterra', offerId: 'kissterra', jobId: `a-${String(i).padStart(4, '0')}`,
      decision: 'approved', decidedAt: i, createdAt: i, updatedAt: i,
    });
  }
  await add('z-visible', { releasedOfferIds: undefined, report: {
    offer_results: [{ offer_id: 'kissterra', overall_status: 'yellow', summary: 'Needs review', findings: [] }],
  } });
  await ctx.db.insert('publisherSubmissions', { clientId: 'kissterra', publisherId: 'publisher', jobId: 'z-visible', createdAt: 1 });
  const args = { clientId: 'kissterra', offerId: 'kissterra', jobId: 'z-visible' };
  for (const [decision, color] of [['approved', 'green'], ['disapproved', 'red'], [null, 'yellow']] as const) {
    if (decision) await invoke(decide, ctx, { ...args, decision, feedbackNote: 'Keep my feedback' });
    else await invoke(clearDecision, ctx, args);
    for (const publisherId of [undefined, 'publisher']) {
      const [row] = await invoke(list, ctx, { clientId: args.clientId, offerId: args.offerId, publisherId, limit: 1 });
      const detail = await invoke(getDetail, ctx, args);
      assert.equal(row.decision?.decision ?? null, decision);
      assert.equal(row.effectiveStatus, color);
      assert.deepEqual(row.decision, detail.review.decision);
      if (decision) assert.equal(row.decision.feedbackNote, 'Keep my feedback');
    }
  }
  assert.equal(tables.clientReviewDecisions.length, 1_005, 'unrelated decisions are untouched');
});

test('review lists retrieve the latest history for each visible job without account-wide truncation or scope leakage', async () => {
  const { ctx, add } = fixture();
  await add('visible', { releasedOfferIds: undefined });
  const args = { clientId: 'kissterra', offerId: 'kissterra', jobId: 'visible' };
  await ctx.db.insert('clientReviewDecisionHistory', { ...args, archivedAt: 1, decidedAt: 1, decision: 'approved', feedbackNote: 'Older' });
  await ctx.db.insert('clientReviewDecisionHistory', { ...args, archivedAt: 2, decidedAt: 2, decision: 'disapproved', feedbackNote: 'Latest for this creative' });
  for (let i = 0; i < 1_005; i++) {
    await ctx.db.insert('clientReviewDecisionHistory', { ...args, jobId: `other-${i}`, archivedAt: i + 3, decidedAt: i + 3, decision: 'approved' });
  }
  for (const scope of [{ clientId: 'another-client' }, { offerId: 'smart-financial' }]) {
    await ctx.db.insert('clientReviewDecisions', { ...args, ...scope, decision: 'approved', decidedAt: 2_000 });
    await ctx.db.insert('clientReviewDecisionHistory', { ...args, ...scope, archivedAt: 2_000, decidedAt: 2_000, decision: 'approved' });
  }
  const [row] = await invoke(list, ctx, { ...args, limit: 1 });
  const detail = await invoke(getDetail, ctx, args);
  assert.equal(row.decision, null);
  assert.equal(row.previousDecision?.decision, 'disapproved');
  assert.equal(row.previousDecision?.feedbackNote, 'Latest for this creative');
  assert.deepEqual(row.previousDecision, detail.review.previousDecision);
});

test('new jobs start private, including when their first update is already complete', async () => {
  const { ctx, tables } = fixture();
  await invoke(upsertStatus, ctx, { jobId: 'new', fileName: 'new.mp4', status: 'complete', progress: 100, reportReady: true, message: 'Complete', offerIds: ['kissterra'] });
  assert.deepEqual(tables.reviews[0].releasedOfferIds, []);
  assert.equal(tables.reviewOfferStats[0].withheld, true);
});

test('completion is private on advertiser list, detail, report, media and decisions', async () => {
  const { ctx, add } = fixture(); await add();
  const args = { clientId: 'kissterra', offerId: 'kissterra', jobId: 'creative' };
  assert.deepEqual(await invoke(list, ctx, { ...args, limit: 100 }), []);
  assert.equal(await invoke(getDetail, ctx, args), null);
  assert.equal(await invoke(getReport, ctx, args), null);
  assert.equal(await invoke(hasReview, ctx, args), false);
  await assert.rejects(invoke(decide, ctx, { ...args, decision: 'approved' }), /unavailable/);
  await assert.rejects(invoke(clearDecision, ctx, args), /unavailable/);
});

test('publisher can preview own private results but advertiser publisher filters and other publishers cannot', async () => {
  const { ctx, add } = fixture(); await add();
  await ctx.db.insert('publisherSubmissions', { clientId: 'kissterra', publisherId: 'owner', jobId: 'creative' });
  const args = { clientId: 'kissterra', offerId: 'kissterra', jobId: 'creative', publisherId: 'owner' };
  assert.deepEqual(await invoke(list, ctx, { ...args, limit: 100 }), []);
  const privateReviews = await invoke(list, ctx, { ...args, limit: 100, previewPublisherId: 'owner' });
  assert.equal(privateReviews.length, 1);
  assert.equal(privateReviews[0].released, false);
  const privateDetail = (await invoke(getDetail, ctx, { ...args, previewPublisherId: 'owner' })).review;
  assert.equal(privateDetail.jobId, 'creative');
  assert.equal(privateDetail.released, false);
  assert.equal(await invoke(hasReview, ctx, { ...args, previewPublisherId: 'owner' }), true);
  assert.equal(await invoke(getDetail, ctx, { ...args, previewPublisherId: 'other' }), null);
  assert.deepEqual(await invoke(listSubmissions, ctx, args), []);
  assert.equal((await invoke(listSubmissions, ctx, { ...args, previewPublisherId: 'owner' }))[0].released, false);
  await ctx.db.insert('publisherSubmissions', { clientId: 'kissterra', publisherId: 'owner', jobId: 'not-started' });
  assert.deepEqual(await invoke(listSubmissions, ctx, { clientId: 'kissterra' }), []);
});

test('release is confirmed, per-offer, additive, idempotent and blocks deletion', async () => {
  const { ctx, tables, add, releaseArgs } = fixture(); const review = await add();
  await assert.rejects(invoke(release, ctx, { ...releaseArgs, confirmed: false }), /Confirm/);
  assert.equal(review.releasedAt, undefined);
  await invoke(release, ctx, releaseArgs);
  assert.equal(await invoke(hasReview, ctx, { jobId: 'creative', offerId: 'smart-financial' }), true);
  assert.equal(await invoke(hasReview, ctx, { jobId: 'creative', offerId: 'kissterra' }), false);
  await assert.rejects(invoke(softDelete, ctx, { jobId: 'creative' }), /cannot be deleted/);
  assert.equal((await invoke(release, ctx, releaseArgs)).released, 0);
  assert.equal(tables.reviewReleaseEvents.length, 1);
  await invoke(release, ctx, { ...releaseArgs, offerIds: ['kissterra'] });
  assert.deepEqual(new Set(review.releasedOfferIds), new Set(['smart-financial', 'kissterra']));
  assert.equal(tables.reviewReleaseEvents.length, 2);
  await syncReviewOfferStats(ctx, review, 2);
  assert.ok(tables.reviewOfferStats.every(row => !row.withheld));
});

test('Convex rejects deletion without modifying released reviews, media or statistics', async () => {
  for (const extra of [
    { releasedOfferIds: undefined },
    { releasedOfferIds: ['smart-financial'] },
    { releasedOfferIds: [], releasedAt: 0 },
    { status: 'failed', releasedOfferIds: ['kissterra'] },
  ]) {
    const { ctx, tables, add } = fixture();
    const review = await add('protected', extra);
    await ctx.db.insert('reviewMedia', { jobId: review.jobId, storageId: 'media' });
    const before = structuredClone(tables);
    ctx.storage.delete = async () => assert.fail('Released media must not be deleted');
    await assert.rejects(invoke(softDelete, ctx, { jobId: review.jobId }), /Released reviews cannot be deleted/);
    assert.deepEqual(tables, before);
  }
});

test('private completed and failed reviews remain deletable, including legacy failures', async () => {
  for (const extra of [{}, { status: 'failed', reportReady: false }, { status: 'failed', reportReady: false, releasedOfferIds: undefined }]) {
    const { ctx, add } = fixture();
    const review = await add('private', extra);
    await invoke(softDelete, ctx, { jobId: review.jobId });
    assert.equal(typeof review.deletedAt, 'number');
  }
});

test('invalid, failed, deleted, unreviewed, unauthorized or foreign releases cannot write', async () => {
  const { ctx, add, releaseArgs, tables } = fixture(); const review = await add();
  for (const args of [{ secret: 'wrong' }, { confirmed: false }, { offerIds: ['acp'] }, { clientId: 'kissterra', publisherId: 'other' }]) {
    await assert.rejects(invoke(release, ctx, { ...releaseArgs, ...args }));
    assert.equal(review.releasedAt, undefined);
  }
  await ctx.db.insert('publisherSubmissions', { clientId: 'kissterra', publisherId: 'owner', jobId: 'creative' });
  await assert.rejects(invoke(release, ctx, { ...releaseArgs, clientId: 'kissterra', publisherId: 'owner' }), /Choose offers/);
  for (const patch of [{ status: 'failed' }, { status: 'queued' }, { status: 'complete', deletedAt: 1 }]) {
    Object.assign(review, patch);
    await assert.rejects(invoke(release, ctx, releaseArgs));
  }
  assert.equal(tables.reviewReleaseEvents, undefined);
});

test('batch selection checks completion, releases all eligible creatives, and skips failed items', async () => {
  const { ctx, add, releaseArgs } = fixture();
  await add('a', { batchId: 'batch' }); await add('b', { batchId: 'batch' }); await add('failed', { batchId: 'batch', status: 'failed' });
  const batch = { batchId: 'batch', expectedCount: 3, items: [{ status: 'complete' }, { status: 'queued' }, { status: 'failed' }] };
  await ctx.db.insert('reviewBatches', batch);
  for (const jobId of ['a', 'b']) await ctx.db.insert('publisherSubmissions', { clientId: 'kissterra', publisherId: 'owner', jobId });
  const queueArgs = { clientId: 'kissterra', offerId: 'kissterra', publisherId: 'owner', previewPublisherId: 'owner', limit: 100 };
  assert.ok((await invoke(list, ctx, queueArgs)).every((row: any) => !row.batchComplete && !row.released));
  await assert.rejects(invoke(getSelection, ctx, { batchId: 'batch' }), /Wait/);
  batch.items[1].status = 'complete';
  assert.ok((await invoke(list, ctx, queueArgs)).every((row: any) => row.batchComplete && !row.released));
  const preview = await invoke(getSelection, ctx, { batchId: 'batch' });
  assert.deepEqual(preview.job_ids, ['a', 'b']);
  assert.ok(preview.offers.every((offer: any) => offer.pending === 2));
  assert.equal((await invoke(release, ctx, { ...releaseArgs, jobIds: preview.job_ids })).released, 2);
  assert.ok((await invoke(list, ctx, { clientId: 'smart-financial', offerId: 'smart-financial', limit: 100 })).every((row: any) => row.batchComplete && row.released));
});

test('batch responses include releases beyond the loaded history page and retain legacy visibility', async () => {
  const { ctx, add, releaseArgs } = fixture();
  await add('private', { batchId: 'batch', batchItemId: 'private' });
  await add('released', { batchId: 'batch', batchItemId: 'released' });
  // Older reviews may link to a batch item by job ID alone.
  await add('legacy', { batchId: 'batch', releasedOfferIds: undefined });
  await add('failed', { batchId: 'batch', batchItemId: 'failed', status: 'failed' });
  await ctx.db.insert('reviewBatches', {
    batchId: 'batch', createdAt: 1, updatedAt: 1, expectedCount: 4, notificationStatus: 'sent',
    items: ['private', 'released', 'legacy', 'failed'].map(jobId => ({
      itemId: jobId, jobId, fileName: `${jobId}.mp4`, mediaKind: 'video',
      status: jobId === 'failed' ? 'failed' : 'complete', message: '',
    })),
  });
  await invoke(release, ctx, { ...releaseArgs, jobIds: ['released'] });
  const single = await invoke(getBatch, ctx, { batchId: 'batch' });
  const [listed] = await invoke(getBatches, ctx, { batchIds: ['batch'] });
  for (const batch of [single, listed]) {
    assert.deepEqual(batch.items.map((item: any) => [item.job_id, item.has_releases]), [
      ['private', false], ['released', true], ['legacy', true], ['failed', false],
    ]);
  }
  assert.equal(hasReviewReleases({ status: 'complete', report_ready: true, released_offer_ids: [] }), false);
  assert.equal(listed.items.some((item: any) => item.has_releases), true);
  const loadedReviews = [{ status: 'complete', report_ready: true, released_offer_ids: [] }];
  assert.equal(hasBatchReleases(loadedReviews, listed), true);
  assert.deepEqual(deletableBatchReviewIds(loadedReviews, listed), []);
  assert.deepEqual(deletableBatchReviewIds(loadedReviews), []);
  const privateBatch = { items: listed.items.filter((item: any) => ['private', 'failed'].includes(item.job_id)) };
  assert.equal(hasBatchReleases(loadedReviews, privateBatch), false);
  assert.deepEqual(deletableBatchReviewIds(loadedReviews, privateBatch), ['private', 'failed']);
  assert.deepEqual(deletableBatchReviewIds([{ status: 'complete', report_ready: true }], privateBatch), []);
});

test('API owners retain private previews while shared offer access is gated', async () => {
  const { ctx, add, releaseArgs } = fixture(); await add();
  await ctx.db.insert('apiPartners', { partnerId: 'partner', status: 'active', sharedReviewOfferIds: ['kissterra', 'smart-financial'] });
  const args = { partnerId: 'partner', jobId: 'creative', offerId: 'smart-financial' };
  assert.equal(await invoke(getAccessibleReview, ctx, args), null);
  assert.equal(await invoke(getSharedOfferReport, ctx, args), null);
  assert.deepEqual((await invoke(listSharedOfferReviews, ctx, { ...args, paginationOpts: { numItems: 100, cursor: null } })).page, []);
  await invoke(release, ctx, releaseArgs);
  assert.deepEqual((await invoke(getAccessibleReview, ctx, args)).accessible_offer_ids, ['smart-financial']);
  assert.equal((await invoke(listSharedOfferReviews, ctx, { ...args, paginationOpts: { numItems: 100, cursor: null } })).page.length, 1);
});

test('public links cannot publish private reviews and recalled offers disappear from existing links', async () => {
  const { ctx, add, releaseArgs, tables } = fixture(); await add();
  const args = { shareId: 'share', tokenHash: 'token', ownerKey: 'admin', title: 'Review', expiresAt: Date.now() + 10000, items: [{ jobId: 'creative', offerId: 'smart-financial' }] };
  await assert.rejects(invoke(createShare, ctx, args), /available/);
  await invoke(release, ctx, releaseArgs); await invoke(createShare, ctx, args);
  assert.equal((await invoke(getShare, ctx, { tokenHash: 'token' })).items.length, 1);
  tables.reviewOfferStats.find(row => row.offerId === 'smart-financial').withheld = true;
  assert.equal(await invoke(getShare, ctx, { tokenHash: 'token' }), null);
});

test('private deletion hides all offers, while legacy advertiser visibility is protected', async () => {
  const { ctx, add } = fixture(); await add();
  await invoke(softDelete, ctx, { jobId: 'creative' });
  await assert.rejects(invoke(release, ctx, { jobIds: ['creative'], offerIds: ['kissterra'], confirmed: true, releasedBy: 'admin' }), /unavailable/);
  const legacy = await add('legacy', { releasedOfferIds: undefined });
  assert.equal(await invoke(hasReview, ctx, { jobId: 'legacy', offerId: 'kissterra' }), true);
  assert.equal((await invoke(getSelection, ctx, { jobIds: ['legacy'] })).offers[0].pending, 0);
  await assert.rejects(invoke(softDelete, ctx, { jobId: legacy.jobId }), /Released reviews cannot be deleted/);
  assert.equal(await invoke(hasReview, ctx, { jobId: legacy.jobId, offerId: 'kissterra' }), true);
});

test('SmartFinancial repair matches only the verified batch and survives projection refresh', async () => {
  const { ctx, add, tables } = fixture();
  await assert.rejects(invoke(restrictSmartFinancialAutoBatch, ctx), /verified repair target/);
  for (const fileName of ['SFI_IM_EN_AUTO_0001.jpeg', 'SFI_VD_EN_AUTO_0004.mp4', 'SFI_VD_EN_AUTO_0005.mp4']) {
    await add(fileName, { fileName, batchId: '676aee6dedc94bf0be11f0eeff8e297b', releasedOfferIds: undefined });
  }
  await add('unrelated', { releasedOfferIds: undefined });
  await invoke(restrictSmartFinancialAutoBatch, ctx);
  await invoke(restrictSmartFinancialAutoBatch, ctx);
  assert.equal(tables.reviewReleaseEvents.length, 3);
  for (const row of tables.reviews.filter(row => row.batchId)) {
    await syncReviewOfferStats(ctx, row, 2);
    assert.equal(await invoke(hasReview, ctx, { jobId: row.jobId, offerId: 'kissterra' }), false);
    assert.equal(await invoke(hasReview, ctx, { jobId: row.jobId, offerId: 'smart-financial' }), true);
  }
  assert.equal(await invoke(hasReview, ctx, { jobId: 'unrelated', offerId: 'kissterra' }), true);
});

test('an API owner can still inspect a private job, while deleted jobs expose no result preview', async () => {
  const { ctx, add } = fixture(); await add('owned');
  await ctx.db.insert('apiPartners', { partnerId: 'owner', status: 'active' });
  await ctx.db.insert('apiReviewLinks', { jobId: 'owned', partnerId: 'owner', status: 'complete', fileName: 'owned.mp4', createdAt: 1, updatedAt: 1 });
  const args = { partnerId: 'owner', jobId: 'owned' };
  assert.equal((await invoke(getAccessibleReview, ctx, args)).report_ready, true);
  await invoke(softDelete, ctx, { jobId: 'owned' });
  const deleted = await invoke(getAccessibleReview, ctx, args);
  assert.equal(deleted.status, 'deleted');
  assert.equal(deleted.report_ready, false);
  assert.equal(deleted.summary, null);
  assert.equal(deleted.thumbnail_url, null);
});

test('shared API category filtering happens before pagination and keeps releases and offer access enforced', async () => {
  const { ctx, tables, add } = fixture();
  await ctx.db.insert('apiPartners', { partnerId: 'coveragepro', status: 'active', sharedReviewOfferIds: ['acp'] });
  const acp = { offerIds: ['acp'], primaryOfferId: 'acp', releasedOfferIds: ['acp'], report: {
    offer_results: [{ offer_id: 'acp', overall_status: 'green', summary: 'Checked', findings: [] }],
  } };
  await add('home-legacy', { ...acp, fileName: 'creative_HOME.mp4', batchId: 'dashboard-batch' });
  await add('auto-legacy', { ...acp });
  await add('home-selected', { ...acp, fileName: 'creative_AUTO.mp4', vertical: 'home-insurance', batchId: 'dashboard-batch' });
  await add('home-private', { ...acp, vertical: 'home-insurance', releasedOfferIds: [] });
  await add('home-deleted', { ...acp, vertical: 'home-insurance', deletedAt: 100 });
  await add('home-other-offer', { vertical: 'home-insurance', releasedOfferIds: ['kissterra'] });
  await add('auto-selected', { ...acp, vertical: 'auto-insurance' });
  const args = { partnerId: 'coveragepro', offerId: 'acp', paginationOpts: { numItems: 1, cursor: null }, vertical: 'home-insurance' };
  const first = await invoke(listSharedOfferReviews, ctx, args);
  assert.deepEqual(first.page.map((r: any) => r.review_id), ['home-selected']);
  assert.equal(first.isDone, false);
  assert.equal(first.page[0].vertical, 'home-insurance');
  assert.equal(first.page[0].batch_id, 'dashboard-batch');
  assert.deepEqual(first.page[0].accessible_offer_ids, ['acp']);
  assert.equal(first.page[0].result_url, '/api/v1/reviews/home-selected/result?offer_id=acp');
  const second = await invoke(listSharedOfferReviews, ctx, { ...args, paginationOpts: { numItems: 1, cursor: first.continueCursor } });
  assert.deepEqual(second.page.map((r: any) => r.review_id), ['home-legacy']);
  assert.equal(second.isDone, true);
  assert.equal(second.page[0].vertical, 'home-insurance');
  const all = await invoke(listSharedOfferReviews, ctx, { ...args, vertical: undefined, paginationOpts: { numItems: 100, cursor: null } });
  assert.deepEqual(all.page.map((r: any) => r.review_id), ['auto-selected', 'home-selected', 'auto-legacy', 'home-legacy']);
  const auto = await invoke(listSharedOfferReviews, ctx, { ...args, vertical: 'auto-insurance', paginationOpts: { numItems: 100, cursor: null } });
  assert.deepEqual(auto.page.map((r: any) => r.review_id), ['auto-selected', 'auto-legacy']);
  assert.ok(auto.page.every((r: any) => r.vertical === 'auto-insurance' && r.batch_id === null));
  const detail = await invoke(getAccessibleReview, ctx, { partnerId: 'coveragepro', jobId: 'home-selected' });
  assert.equal(detail.vertical, 'home-insurance');
  assert.equal(detail.batch_id, 'dashboard-batch');
  assert.equal(await invoke(getAccessibleReview, ctx, { partnerId: 'coveragepro', jobId: 'home-private' }), null);
  await assert.rejects(invoke(listSharedOfferReviews, ctx, { ...args, offerId: 'kissterra' }), /not permitted/);
  await assert.rejects(invoke(listSharedOfferReviews, ctx, { ...args, secret: 'wrong' }), /Unauthorized/);
  tables.apiPartners[0].status = 'suspended';
  await assert.rejects(invoke(listSharedOfferReviews, ctx, args), /not permitted/);
});

test('shared API returns an empty final page when no released creatives match the category', async () => {
  const { ctx, add } = fixture();
  await add('auto', { releasedOfferIds: ['kissterra'] });
  await add('private-home', { vertical: 'home-insurance' });
  await ctx.db.insert('apiPartners', { partnerId: 'partner', status: 'active', sharedReviewOfferIds: ['kissterra'] });
  const result = await invoke(listSharedOfferReviews, ctx, {
    partnerId: 'partner', offerId: 'kissterra', vertical: 'home-insurance', paginationOpts: { numItems: 50, cursor: null },
  });
  assert.deepEqual(result.page, []);
  assert.equal(result.isDone, true);
});

test('owned API review metadata uses the saved category and originating API batch', async () => {
  const { ctx, add } = fixture();
  await add('owned-home', { fileName: 'creative_AUTO.mp4', vertical: 'home-insurance', apiBatchId: 'batch_api' });
  await ctx.db.insert('apiPartners', { partnerId: 'owner', status: 'active' });
  await ctx.db.insert('apiReviewLinks', { jobId: 'owned-home', partnerId: 'owner', status: 'complete', fileName: 'creative_AUTO.mp4', createdAt: 1, updatedAt: 1 });
  const result = await invoke(getAccessibleReview, ctx, { partnerId: 'owner', jobId: 'owned-home' });
  assert.equal(result.vertical, 'home-insurance');
  assert.equal(result.batch_id, 'batch_api');
});


test('released review text stays scoped to its offer and withheld evidence is unavailable', async () => {
  const { ctx, add } = fixture();
  await add('text-creative', { releasedOfferIds: ['kissterra'] });
  await ctx.db.insert('learningEvidence', { jobId: 'text-creative', offerId: 'kissterra', evidence: {
    audio_transcript: { chunks: [{ text: 'Original spoken words' }] }, notes: 'Private notes',
  } });
  await ctx.db.insert('learningEvidence', { jobId: 'text-creative', offerId: 'smart-financial', evidence: {
    audio_transcript: { chunks: [{ text: 'Other offer evidence' }] },
  } });
  const detail = await invoke(getDetail, ctx, { clientId: 'kissterra', offerId: 'kissterra', jobId: 'text-creative' });
  assert.equal(detail.creativeText.transcript, 'Original spoken words');
  assert.equal(JSON.stringify(detail.creativeText).includes('Private notes'), false);
  assert.equal(await invoke(getDetail, ctx, { clientId: 'smart-financial', offerId: 'smart-financial', jobId: 'text-creative' }), null);
});

const approvalArgs = { jobId: 'creative', offerId: 'kissterra', token: 'worker' };
const assessment = { model: 'fixture', result: 'green', rule: 'Savings', evidence: 'Terms', explanation: 'Checked', durationMs: 14 };
async function releaseForVerification(mode = 'automatic') {
  const f = fixture();
  const { ctx, add, releaseArgs } = f;
  const offerId = 'kissterra';
  await ctx.db.insert('offerProfiles', { offerId, enabled: true, officialGuidelines: 'Savings', version: 3, internalOverrides: [] });
  await ctx.db.insert('learningEvidence', { offerId, jobId: 'creative', guidelineVersion: 3, evidence: { media_type: 'copy_only' } });
  await add('creative', { hasCreative: false });
  if (mode !== 'automatic') await invoke(approval.save, ctx, { offerId, mode, actor: 'owner', api: false, expectedVersion: 0 });
  const args = { ...releaseArgs, offerIds: [offerId] };
  await invoke(release, ctx, args);
  await invoke(release, ctx, args);
  return f;
}

test('only new Kissterra releases default to automatic and automatic decisions skip feedback learning', async () => {
  const { ctx, tables } = await releaseForVerification();
  assert.equal((await invoke(approval.get, ctx, { offerId: 'acp' })).mode, 'manual');
  assert.equal(tables.approvalChecks.length, 1);
  const job = await invoke(approval.claim, ctx, { token: 'worker' });
  assert.equal(job.base.version, 3);
  assert.equal(await invoke(approval.claim, ctx, { token: 'other' }), null);
  await invoke(approval.finish, ctx, { ...approvalArgs, token: 'other', second: assessment });
  assert.equal(tables.clientReviewDecisions, undefined);
  await invoke(approval.finish, ctx, { ...approvalArgs, second: assessment });
  assert.equal(tables.clientReviewDecisions[0].decision, 'approved');
  assert.equal(tables.clientReviewDecisions[0].automated, true);
  assert.equal(tables.learningStates, undefined);
  assert.equal(tables.activityEvents.at(-1).source, 'automation');
  const detail = await invoke(getDetail, ctx, { clientId: 'kissterra', ...approvalArgs });
  assert.equal(detail.review.verification.second.result, 'green');
  await invoke(decide, ctx, { clientId: 'kissterra', offerId: 'kissterra', jobId: 'creative', decision: 'disapproved', feedbackReason: 'business_decision' });
  assert.equal(tables.approvalChecks[0].state, 'overridden');
  assert.equal(tables.clientReviewDecisionHistory[0].reviewer, 'AdChecked · automatic');
});

test('automatic approves final yellow results, balanced asks and manual skips the queue', async () => {
  for (const mode of ['manual', 'balanced', 'automatic']) {
    const { ctx, tables } = await releaseForVerification(mode);
    const job = await invoke(approval.claim, ctx, { token: 'worker' });
    if (mode === 'manual') { assert.equal(job, null); continue; }
    await invoke(approval.finish, ctx, { ...approvalArgs, second: { ...assessment, result: 'red' }, tie: { ...assessment, result: 'yellow' } });
    assert.equal(tables.clientReviewDecisions?.[0]?.decision, mode === 'automatic' ? 'approved' : undefined);
    assert.equal(tables.approvalChecks[0].state, mode === 'automatic' ? 'complete' : 'attention');
  }
});

test('old strict settings and API inputs resolve to Automatic for new reviews', async () => {
  const { ctx, tables } = fixture();
  const offerId = 'kissterra';
  await ctx.db.insert('approvalSettings', { offerId, mode: 'strict', version: 3 });
  assert.equal((await invoke(approval.get, ctx, { offerId })).mode, 'automatic');
  const saved = await invoke(approval.save, ctx, { offerId, mode: 'strict', actor: 'owner', api: true, expectedVersion: 3 });
  assert.equal(saved.mode, 'automatic');
  assert.equal(tables.approvalSettings[0].mode, 'automatic');
});

test('a final confirmed red rejects in both modes and yellow requires the final check', async () => {
  for (const mode of ['automatic', 'balanced']) {
    const { ctx, tables } = await releaseForVerification(mode);
    await invoke(approval.claim, ctx, { token: 'worker' });
    const second = { ...assessment, result: 'yellow' };
    await invoke(approval.finish, ctx, { ...approvalArgs, second });
    assert.equal(tables.clientReviewDecisions, undefined);
    assert.equal(tables.approvalChecks[0].state, 'retrying');
    tables.approvalChecks[0].due = Date.now();
    await invoke(approval.claim, ctx, { token: 'retry' });
    await invoke(approval.finish, ctx, { ...approvalArgs, token: 'retry', second, tie: { ...assessment, result: 'red' } });
    assert.equal(tables.clientReviewDecisions[0].decision, 'disapproved');
  }
});

test('a failed final review resumes only under the same policy and still requires arbitration', async () => {
  for (const change of ['none', 'policy', 'mode']) {
    const { ctx, tables } = await releaseForVerification();
    await invoke(approval.claim, ctx, { token: 'worker' });
    const now = Date.now();
    await invoke(approval.finish, ctx, { ...approvalArgs, second: assessment, error: 'Final review failed (HTTP 429)', retryAfter: 75000 });
    const check = tables.approvalChecks[0];
    assert.equal(check.state, 'retrying');
    assert.ok(check.due >= now + 75000);
    assert.equal(tables.clientReviewDecisions, undefined);
    if (change === 'policy') tables.offerProfiles[0].version++;
    if (change === 'mode') await invoke(approval.save, ctx, { offerId: 'kissterra', mode: 'balanced', actor: 'owner', api: false, expectedVersion: 0 });
    check.due = Date.now();
    const retry = await invoke(approval.claim, ctx, { token: 'retry' });
    assert.deepEqual(retry.resumeSecond, change === 'none' ? assessment : undefined);
    if (change !== 'none') continue;
    await invoke(approval.finish, ctx, { ...approvalArgs, token: 'retry', second: assessment });
    assert.equal(tables.clientReviewDecisions, undefined);
    check.due = Date.now();
    await invoke(approval.claim, ctx, { token: 'last' });
    await invoke(approval.finish, ctx, { ...approvalArgs, token: 'last', second: assessment, tie: { ...assessment, result: 'yellow' } });
    assert.equal(tables.clientReviewDecisions[0].decision, 'approved');
  }
});

test('truncation cannot decide a review and raises the limit for only the next matching attempt', async () => {
  for (const changed of [false, true]) {
    const { ctx, tables } = await releaseForVerification();
    await invoke(approval.claim, ctx, { token: 'worker' });
    await invoke(approval.finish, ctx, { ...approvalArgs, truncated: true, error: 'Response truncated' });
    const row = tables.approvalChecks[0];
    assert.equal(row.state, 'retrying');
    assert.equal(tables.clientReviewDecisions, undefined);
    if (changed) tables.offerProfiles[0].version++;
    row.due = Date.now();
    const retry = await invoke(approval.claim, ctx, { token: 'retry' });
    assert.equal(retry.truncated, !changed);
    await invoke(approval.finish, ctx, { ...approvalArgs, token: 'retry', error: 'Service unavailable' });
    row.due = Date.now();
    assert.equal((await invoke(approval.claim, ctx, { token: 'last' })).truncated, false);
  }
});

test('publisher approval settings are versioned per membership and cannot cross advertisers', async () => {
  const { ctx, tables, add } = fixture();
  const args = { offerId: 'kissterra', publisherId: 'one', expectedVersion: 0, actor: 'advertiser', mode: 'manual' };
  await ctx.db.insert('publishers', { clientId: 'kissterra', publisherId: 'one', name: 'One' });
  await assert.rejects(invoke(approval.savePublisher, ctx, { ...args, offerId: 'acp' }), /Publisher unavailable/);
  await assert.rejects(invoke(approval.savePublisher, ctx, { ...args, secret: 'invalid' }), /Unauthorized/);
  assert.deepEqual(await invoke(approval.savePublisher, ctx, args), { approvalMode: 'manual', approvalVersion: 1 });
  assert.equal(tables.activityEvents[0].publisher, 'one');
  await assert.rejects(invoke(approval.savePublisher, ctx, { ...args, mode: null }), /Settings changed/);
  assert.deepEqual(await invoke(approval.get, ctx, { offerId: 'kissterra' }), { mode: 'automatic', version: 0, subscribed: false });
  for (const jobId of ['override', 'other', 'unowned']) {
    if (jobId !== 'unowned') await ctx.db.insert('publisherSubmissions', {
      clientId: 'kissterra', jobId, publisherId: jobId === 'override' ? 'one' : 'two',
    });
    await add(jobId);
  }
  await invoke(release, ctx, { jobIds: ['override', 'other', 'unowned'], offerIds: ['kissterra'], confirmed: true, releasedBy: 'admin' });
  assert.deepEqual(tables.approvalChecks.map(row => row.jobId), ['other', 'unowned']);
});

test('a publisher edit supersedes in-flight verification even if both settings versions are equal', async () => {
  const { ctx, tables } = await releaseForVerification('balanced');
  const publisher = { offerId: 'kissterra', publisherId: 'one', actor: 'advertiser' };
  await ctx.db.insert('publishers', { clientId: 'kissterra', publisherId: 'one', name: 'One' });
  await ctx.db.insert('publisherSubmissions', { clientId: 'kissterra', publisherId: 'one', jobId: 'creative' });
  await invoke(approval.claim, ctx, { token: 'worker' });
  await invoke(approval.savePublisher, ctx, { ...publisher, mode: 'automatic', expectedVersion: 0 });
  await invoke(approval.finish, ctx, { ...approvalArgs, second: assessment });
  assert.equal(tables.approvalChecks[0].state, 'queued');
  assert.equal(tables.approvalChecks[0].mode, 'automatic');
  assert.equal(tables.clientReviewDecisions, undefined);
  await invoke(approval.claim, ctx, { token: 'retry' });
  await invoke(approval.savePublisher, ctx, { ...publisher, mode: 'manual', expectedVersion: 1 });
  await invoke(approval.finish, ctx, { ...approvalArgs, token: 'retry', second: assessment });
  assert.equal(tables.approvalChecks[0].state, 'cancelled');
  assert.equal(tables.clientReviewDecisions, undefined);
});

test('a policy edit invalidates an in-flight result and manual decisions always win', async () => {
  const { ctx, tables } = await releaseForVerification();
  await invoke(approval.claim, ctx, { token: 'worker' });
  tables.offerProfiles[0].version++;
  await invoke(approval.finish, ctx, { ...approvalArgs, second: assessment });
  assert.equal(tables.approvalChecks[0].state, 'queued');
  assert.equal(tables.clientReviewDecisions, undefined);
  assert.equal((await invoke(approval.claim, ctx, { token: 'worker2' })).base.version, 4);
  await invoke(decide, ctx, { clientId: 'kissterra', jobId: 'creative', offerId: 'kissterra', decision: 'approved', reviewer: 'human' });
  await invoke(approval.finish, ctx, { ...approvalArgs, token: 'worker2', second: assessment, tie: { ...assessment, result: 'red' } });
  assert.equal(tables.clientReviewDecisions[0].reviewer, 'human');
  assert.equal(tables.approvalChecks[0].state, 'overridden');
});

test('missing evidence and throttled model responses leave the decision pending', async () => {
  const { ctx, tables } = await releaseForVerification();
  await invoke(approval.claim, ctx, { token: 'worker' });
  const now = Date.now();
  await invoke(approval.finish, ctx, { ...approvalArgs, error: 'Busy', retryAfter: 90000 });
  assert.ok(tables.approvalChecks[0].due >= now + 90000);
  tables.approvalChecks[0].due = now;
  tables.learningEvidence.length = 0;
  await invoke(approval.claim, ctx, { token: 'worker2' });
  assert.equal(tables.approvalChecks[0].state, 'failed');
  assert.equal(tables.clientReviewDecisions, undefined);
});

test('a shared provider cooldown protects untouched jobs and concurrent responses can only extend it', async () => {
  const { ctx, tables, add, releaseArgs } = await releaseForVerification();
  for (const jobId of ['in-flight', 'waiting']) {
    await add(jobId, { hasCreative: false });
    await ctx.db.insert('learningEvidence', { jobId, offerId: 'kissterra', guidelineVersion: 3, evidence: { media_type: 'copy_only' } });
    await invoke(release, ctx, { ...releaseArgs, jobIds: [jobId], offerIds: ['kissterra'] });
  }
  await invoke(approval.claim, ctx, { token: 'worker' });
  await invoke(approval.claim, ctx, { token: 'other' });
  const before = Date.now();
  const limited = { ...approvalArgs, rateLimited: true, error: 'Busy' };
  await invoke(approval.finish, ctx, { ...limited, retryAfter: 90000 });
  await invoke(approval.finish, ctx, { ...limited, jobId: 'in-flight', token: 'other', retryAfter: 2000 });
  assert.equal(tables.maintenanceState.length, 1);
  assert.ok(tables.maintenanceState[0].resumeAt >= before + 90000);
  assert.equal(await invoke(approval.claim, ctx, { token: 'third' }), null);
  assert.equal(tables.approvalChecks[2].attempts, 0);
  tables.maintenanceState[0].resumeAt = before;
  assert.equal((await invoke(approval.claim, ctx, { token: 'third' })).jobId, 'waiting');
  assert.equal(tables.clientReviewDecisions, undefined);
});

test('automatic approval uses the selected offer policy and respects an explicit manual override',async()=>{
  const f=fixture();
  const {ctx,add,releaseArgs,tables}=f;
  const offerId='kissterra';
  const id='custom-offer-'+'a'.repeat(32);
  await ctx.db.insert('offerProfiles',{offerId,enabled:true,officialGuidelines:'Default',version:3,internalOverrides:[]});
  await ctx.db.insert('workspaceOffers',{offerId:id,clientId:offerId,categoryId:'auto-insurance',approvalMode:'manual',revision:1});
  await ctx.db.insert('advertiserVerticals',{clientId:offerId,verticalId:id,categoryId:'auto-insurance',enabled:true,
    includeDefault:false,officialGuidelines:'Independent rules',version:1,internalOverrides:[]});
  for(const jobId of ['creative','second']){
    if(jobId==='second')tables.workspaceOffers[0].approvalMode='automatic';
    await ctx.db.insert('learningEvidence',{offerId,jobId,guidelineVersion:3,evidence:{media_type:'copy_only'}});
    await add(jobId,{hasCreative:false,vertical:id});
    await invoke(release,ctx,{...releaseArgs,jobIds:[jobId],offerIds:[offerId]});
  }
  assert.deepEqual(tables.approvalChecks.map(c=>c.jobId),['second']);
  const claimed=await invoke(approval.claim,ctx,{token:'check'});
  assert.equal(claimed.policy.officialGuidelines,'Independent rules');
});
