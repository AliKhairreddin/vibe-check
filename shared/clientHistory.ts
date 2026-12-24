// Shared by Convex and the self-contained demo / file-only dashboard.
type Color = 'green' | 'yellow' | 'red';
export type HistoryFilters = {
  start?: number;
  end?: number;
  search?: string;
  decision?: string;
  result?: string;
  batches?: string;
  vertical?: string;
  cursor?: string;
  overview?: boolean;
};

export type HistoryRow = {
  job_id: string;
  batch_id: string | null;
  batch_source_label: string | null;
  batch_created_at: number;
  created_at: number;
  upload_group?: string | null;
  vertical: string;
  ai_status: Color;
  decision: { decision: 'approved' | 'disapproved' } | null;
  verification?: { state: string } | null;
  file_name: string;
  preview: { summary: string };
};

function colors() { return { green: 0, yellow: 0, red: 0 }; }
function effective(row: HistoryRow) {
  return row.decision ? row.decision.decision === 'approved' ? 'green' : 'red' : row.ai_status;
}

function groupKey(row: HistoryRow) {
  if (row.batch_id) return 'batch:' + row.batch_id;
  if (row.upload_group) return 'upload:' + row.upload_group;
  return 'individual:' + new Date(row.created_at).toISOString().slice(0, 10);
}

// The cursor is an exclusive sort key, never an offset. Inserting a newer
// review or removing the last row of a page cannot shift the next page.
function sortKey(time: number, id: string) {
  return String(time).padStart(16, '0') + ':' + id;
}

export function historyPage(rows: Iterable<HistoryRow>, filters: HistoryFilters) {
  const groups = new Map<string, HistoryRow[]>();
  const verticals = new Map<string, ReturnType<typeof colors>>();
  const summary = {
    total: 0, approved: 0, disapproved: 0, pending: 0, overrides: 0, verifying: 0, automated: 0,
    groups: 0, checked: 0, batches: 0, status: colors(), ai: colors(),
  };
  const search = filters.search?.trim().toLowerCase();
  const seen = new Set<string>();
  for (const row of rows) {
    if (seen.has(row.job_id)) continue;
    seen.add(row.job_id);
    const key = groupKey(row);
    const group = groups.get(key);
    if (group) group.push(row);
    else groups.set(key, [row]);
  }

  type Unit = { key: string; members: HistoryRow[]; matches: HistoryRow[] };
  const units: Unit[] = [];
  const recent: { id: string; label: string | null; createdAt: number; counts: ReturnType<typeof colors>; jobIds: string[] }[] = [];
  let matching = 0;
  for (const [key, members] of groups) {
    // Treat a batch as a single upload, including when processing spans midnight.
    const first = members[0];
    const grouped = Boolean(first.batch_id || first.upload_group);
    const time = members.reduce((min, row) => Math.min(min, row.batch_created_at), first.batch_created_at);
    const dated = members.filter(row => {
      const date = grouped ? time : row.created_at;
      return (filters.start === undefined || date >= filters.start) && (filters.end === undefined || date < filters.end);
    });
    const selected: HistoryRow[] = [];
    const counts = colors();
    for (const row of dated) {
      const color = effective(row);
      const byVertical = verticals.get(row.vertical) ?? colors();
      byVertical[color]++;
      verticals.set(row.vertical, byVertical);
      if (filters.vertical && filters.vertical !== row.vertical) continue;
      selected.push(row);
      counts[color]++;
      summary.total++;
      summary.status[color]++;
      summary.ai[row.ai_status]++;
      summary[row.decision?.decision ?? 'pending']++;
      if (row.decision && row.ai_status !== 'yellow' && color !== row.ai_status) summary.overrides++;
      if (!row.decision && ['checking', 'queued', 'retrying'].includes(row.verification?.state ?? '')) summary.verifying++;
      if (row.verification?.state === 'complete') summary.automated++;
    }
    if (!selected.length) continue;
    summary.groups++;
    const checked = selected.every(row => row.decision);
    if (checked) summary.checked++;
    if (first.batch_id) {
      summary.batches++;
      if (filters.overview) recent.push({
        id: first.batch_id, label: first.batch_source_label, createdAt: time, counts,
        jobIds: members.map(row => row.job_id),
      });
    }
    if (filters.overview || (filters.batches === 'checked' && !checked) || (filters.batches === 'unchecked' && checked)) continue;
    const matches = selected.filter(row => {
      if (filters.decision && filters.decision !== (row.decision?.decision ?? 'pending')) return false;
      if (filters.result && filters.result !== effective(row)) return false;
      if (!search) return true;
      const label = row.batch_source_label || (row.batch_id ? 'Batch' : 'Individual reviews');
      return [label, row.file_name, row.preview.summary, row.job_id, row.batch_id].some(value => value?.toLowerCase().includes(search));
    });
    matching += matches.length;
    if (!matches.length) continue;
    if (grouped) units.push({ key: sortKey(time, key), members, matches });
    else for (const row of matches) units.push({ key: sortKey(row.created_at, row.job_id), members: [row], matches: [row] });
  }

  units.sort((a, b) => a.key > b.key ? -1 : a.key < b.key ? 1 : 0);
  const jobIds: string[] = [];
  const matchedIds: string[] = [];
  let nextCursor: string | null = null;
  let last: string | null = null;
  for (const unit of units) {
    if (filters.cursor && unit.key >= filters.cursor) continue;
    // Finish the last batch. Send its whole accessible membership so actions
    // on a filtered subset can never mistake it for the whole batch.
    if (jobIds.length >= 100) { nextCursor = last; break; }
    last = unit.key;
    for (const row of unit.members) jobIds.push(row.job_id);
    for (const row of unit.matches) matchedIds.push(row.job_id);
  }
  return {
    summary, verticals: Object.fromEntries(verticals), matching, jobIds, matchedIds, nextCursor,
    recent: recent.sort((a, b) => b.createdAt - a.createdAt || a.id.localeCompare(b.id)).slice(0, 8),
  };
}

export type HistoryPage = ReturnType<typeof historyPage>;
