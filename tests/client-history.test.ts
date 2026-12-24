import test from 'node:test';
import assert from 'node:assert/strict';
import { historyPage, type HistoryRow } from '../shared/clientHistory.ts';

function makeRow(id: number, extra: Partial<HistoryRow> = {}): HistoryRow {
  return {
    job_id: 'job-' + id, file_name: 'file-' + id, batch_id: null, batch_source_label: null,
    batch_created_at: id, created_at: id, ai_status: 'red', vertical: 'auto', decision: null,
    preview: { summary: 'Needs attention' }, ...extra,
  };
}

test('history walks keyset pages through ties and finishes a batch straddling page 1', () => {
  const rows = Array.from({ length: 1120 }, (_, i) => makeRow(i, i < 1000 ? { created_at: 1 }
    : i < 1021 ? { batch_id: 'holiday', batch_created_at: 1000 } : {}));
  const first = historyPage(rows, {});
  assert.equal(first.jobIds.length, 120);
  assert.equal(first.summary.total, 1120);
  assert.ok(first.nextCursor);
  const seen = new Set(first.jobIds);
  let cursor = first.nextCursor;
  const updated = [makeRow(1200), ...rows.filter(row => row.batch_id === null)];
  while (cursor) {
    const page = historyPage(updated, { cursor });
    for (const id of page.jobIds) {
      assert.ok(!seen.has(id));
      seen.add(id);
    }
    if (!page.nextCursor) break;
    cursor = page.nextCursor;
  }
  assert.deepEqual(seen, new Set(rows.map(row => row.job_id)));
});

test('search and filters act across pages without changing range totals or full batch actions', () => {
  const rows = [
    makeRow(5, { batch_id: 'spring', batch_created_at: 2, decision: { decision: 'approved' }, preview: { summary: 'Price review' } }),
    makeRow(8, { batch_id: 'spring', batch_created_at: 2, verification: { state: 'checking' } }),
    makeRow(3, { ai_status: 'green', decision: { decision: 'disapproved' }, vertical: 'home' }),
    makeRow(4), makeRow(1),
  ];
  const page = historyPage(rows, { search: ' PrIcE ', result: 'green', batches: 'unchecked', start: 2, end: 4 });
  assert.deepEqual(page.matchedIds, ['job-5']);
  assert.deepEqual(page.jobIds, ['job-5', 'job-8']);
  assert.deepEqual(page.summary, {
    total: 3, approved: 1, disapproved: 1, pending: 1, overrides: 2, verifying: 1, automated: 0,
    groups: 2, checked: 1, batches: 1, status: { red: 2, yellow: 0, green: 1 }, ai: { red: 2, yellow: 0, green: 1 },
  });
  assert.deepEqual(historyPage(rows, { search: 'file-3', decision: 'disapproved' }).matchedIds, ['job-3']);
  const overview = historyPage(rows, { overview: true, vertical: 'auto', start: 2, end: 4 });
  assert.equal(overview.summary.total, 2);
  assert.deepEqual(overview.jobIds, []);
  assert.deepEqual(overview.recent[0].jobIds, ['job-5', 'job-8']);
  assert.equal(overview.verticals.home.red, 1);
});
