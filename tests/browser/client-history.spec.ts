import { expect, test, type Page } from '@playwright/test';
import { historyPage, type HistoryFilters } from '../../shared/clientHistory';
import type { ClientReviewItem } from '../../frontend/src/lib/api';

async function openHistory(page: Page) {
  const rows: ClientReviewItem[] = Array.from({ length: 102 }, (_, i) => {
    const created = i < 2 ? new Date(2025, 2, 9, 23, 50).getTime() : Date.now() - i;
    return {
      job_id: String(i), file_name: `Creative ${i}.txt`, created_at: created,
      batch_id: i < 2 ? 'archive' : 'current', batch_source_label: i < 2 ? 'Winter campaign' : 'New releases',
      batch_created_at: created, ai_status: 'yellow', effective_status: i < 2 ? 'green' : 'yellow',
      decision: i < 2 ? { decision: 'approved', decided_at: created, feedback_note: null, feedback_reason: null } : null,
      previous_decision: null, issue_summary: null, vertical: 'auto-insurance', media_kind: 'copy_only',
      preview: { summary: 'A sample ad', findings: [], finding_count: 0, google_drive_url: null },
    };
  });
  await page.route('**/api/client/session', route => route.fulfill({ json: {
    role: 'client', username: 'fixture', portals: [{ client_id: 'fixture', display_name: 'Fixture Insurance' }],
  } }));
  await page.route('**/api/client/fixture/**', route => {
    const url = new URL(route.request().url());
    if (url.pathname.endsWith('/activity')) return route.fulfill({ json: {} });
    if (url.pathname.endsWith('/publishers') || url.pathname.endsWith('/verticals')) return route.fulfill({ json: [] });
    if (!url.pathname.endsWith('/reviews')) return route.fulfill({ status: 404 });
    const params = url.searchParams;
    const filters: HistoryFilters = { ...Object.fromEntries(params), overview: params.get('view') === 'overview' };
    if (params.has('start')) filters.start = Number(params.get('start'));
    if (params.has('end')) filters.end = Number(params.get('end'));
    const { jobIds, ...page } = historyPage(rows, filters);
    return route.fulfill({ json: { ...page, reviews: rows.filter(row => jobIds.includes(row.job_id)) } });
  });
  await page.goto('/client/reviews?surface=client');
  await expect(page.getByRole('button', { name: 'Load more' })).toBeVisible();
}

test.use({ timezoneId: 'America/Toronto' });

test('queue searches older pages, honors a custom local day and keeps dates on the overview', async ({ page }) => {
  await page.setViewportSize({ width: 1920, height: 1080 });
  await openHistory(page);
  const archive = page.getByRole('button', { name: /Winter campaign/ }).first();
  await expect(archive).toHaveCount(0);
  await expect(page.getByRole('img', { name: 'Final client decisions: 2 Approved, 100 Pending, 0 Disapproved' })).toBeVisible();
  await page.getByRole('button', { name: 'Load more' }).click();
  await expect(archive).toBeVisible();
  await page.getByRole('searchbox').fill('winter');
  await expect(page.getByText('Showing 2 of 2', { exact: false })).toBeVisible();
  await page.getByRole('button', { name: 'Clear filters' }).click();
  await page.getByRole('button', { name: 'Upload date: All time' }).click();
  await page.getByLabel('From', { exact: true }).fill('2025-03-09');
  await page.getByLabel('To', { exact: true }).fill('2025-03-08');
  await expect(page.getByRole('button', { name: 'Apply dates' })).toBeDisabled();
  await page.getByLabel('To', { exact: true }).fill('2025-03-09');
  await page.getByRole('button', { name: 'Apply dates' }).click();
  await expect(archive).toBeVisible();
  await expect(page.getByRole('img', { name: 'Final client decisions: 2 Approved, 0 Pending, 0 Disapproved' })).toBeVisible();
  await page.getByRole('button', { name: 'Select', exact: true }).click();
  await page.getByRole('button', { name: 'Select all', exact: true }).click();
  await expect(page.getByText('2 selected')).toBeVisible();
  const toolbar = page.getByRole('region', { name: 'Selection and filters' });
  expect(await toolbar.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  await page.getByRole('button', { name: 'Collapse navigation' }).click();
  await expect(page.getByRole('button', { name: 'Expand navigation' })).toBeVisible();
  await expect.poll(() => toolbar.evaluate(el => el.getBoundingClientRect().left)).toBeLessThan(100);
  await expect(page.locator('body')).toHaveJSProperty('scrollWidth', 1920);
  await page.getByRole('button', { name: 'Overview', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Creative performance' })).toBeVisible();
  await expect(page.getByRole('img', { name: 'Final client decisions: 2 Approved, 0 Pending, 0 Disapproved' })).toBeVisible();
});

test('phone queue can filter, select and open navigation without horizontal scrolling', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await openHistory(page);
  await page.getByRole('button', { name: 'Filters', exact: true }).click();
  await page.getByRole('button', { name: 'Upload date: All time' }).click();
  await page.getByRole('button', { name: 'Last 7 days' }).click();
  await expect(page.getByText('100 total')).toBeVisible();
  await page.getByRole('button', { name: 'Select', exact: true }).click();
  await page.getByRole('button', { name: 'Select all', exact: true }).click();
  await expect(page.getByText('100 selected')).toBeVisible();
  await expect(page.locator('body')).toHaveJSProperty('scrollWidth', 390);
  await page.getByRole('button', { name: 'Open navigation' }).click();
  await expect(page.getByRole('button', { name: 'Overview', exact: true })).toBeVisible();
  await expect(page.locator('body')).toHaveJSProperty('scrollWidth', 390);
});
