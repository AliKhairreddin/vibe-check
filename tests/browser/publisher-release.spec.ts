import { test, expect, type Page } from '@playwright/test';

const clients = [
  { client_id: 'kissterra', display_name: 'Kissterra', offer: 'QuoteScan', green: 40, yellow: 7 },
  { client_id: 'lead-economy', display_name: 'Lead Economy', offer: 'Coverage Professor', green: 35, yellow: 10 },
  {
    client_id: 'smart-financial',
    display_name: 'Smart Financial',
    offer: 'SmartFinancial',
    green: 45,
    yellow: 3,
  },
];
const id = (client: number, i: number) => (client * 100 + i + 1).toString(16).padStart(32, '0');
const file = (i: number) => 'Summer rates ' + String(i + 1).padStart(2, '0') + '.mp4';
type Post = { confirmed: boolean; items: { client_id: string; job_id: string; result: string }[] };

async function setup(page: Page) {
  const posts: Post[] = [];
  const delivered = new Set<string>();
  await page.route('**/api/client/session', (r) =>
    r.fulfill({
      json: {
        role: 'publisher',
        username: 'fixture',
        publisher_name: 'Digital Nudge',
        portals: clients,
        publisher_ids: Object.fromEntries(clients.map((c) => [c.client_id, 'digital-nudge-' + c.client_id])),
      },
    }),
  );
  await page.route('**/api/client/*/activity', (r) => r.fulfill({ json: {} }));
  for (const [i, c] of clients.entries()) {
    const url = '**/api/client/' + c.client_id;
    await page.route(url + '/verticals', (r) =>
      r.fulfill({ json: [{ name: c.offer, verticalId: 'auto-insurance' }] }),
    );
    await page.route(url + '/submissions', (r) => {
      const items = Array.from({ length: 50 }, (_, n) => ({
        jobId: id(i, n),
        fileName: file(n),
        status: 'complete',
        progress: 100,
        message: 'Review complete',
        releaseVersion: 200 + n,
        vertical: 'auto-insurance',
        createdAt: 1798600050000 - n,
        released: delivered.has(id(i, n)),
        result: n < c.green ? 'green' : n < c.green + c.yellow ? 'yellow' : 'red',
        submissionSet: 'first',
        creativeIndex: n,
      }));
      const base = { ...items[0], createdAt: 1798500050000 };
      return r.fulfill({
        json: [
          ...items,
          { ...base, jobId: id(i, 60), submissionSet: 'older', fileName: 'Earlier upload.mp4' },
          { ...base, jobId: id(i, 61), released: true },
          { ...base, jobId: id(i, 62), releaseVersion: undefined, submissionSet: undefined },
          { ...base, jobId: id(i, 63), status: 'failed' },
        ],
      });
    });
  }
  await page.route('**/api/client/*/reviews/release-results', (r) => {
    const body: Post = r.request().postDataJSON();
    posts.push(body);
    expect(r.request().url()).toContain('/client/' + body.items[0].client_id + '/reviews');
    body.items.forEach((item) => delivered.add(item.job_id));
    return r.fulfill({ json: { released: body.items.map((item) => item.job_id), skipped: [] } });
  });
  await page.goto('/client/uploads?surface=client');
  await page.getByRole('button', { name: 'Select multiple offers' }).click();
  await expect(page.getByRole('button', { name: 'Release results' })).toBeEnabled();
  return posts;
}

async function capture(page: Page, name: string) {
  await expect
    .poll(() => page.evaluate(() => document.documentElement.scrollWidth))
    .toBeLessThanOrEqual(page.viewportSize()!.width);
  const modal = page.getByRole('alertdialog');
  await expect(modal).toBeInViewport();
  expect(
    await modal.evaluate((el) => el.scrollWidth <= el.clientWidth && el.scrollHeight <= el.clientHeight + 1),
  ).toBeTruthy();
  if (process.env.OFFERS_PREVIEW) {
    await page.waitForTimeout(180);
    await page.screenshot({ path: 'output/playwright/release-' + name + '.png', animations: 'disabled' });
  }
}

for (const mode of ['desktop', 'collapsed', 'mobile']) {
  test('release selected publisher colors across three workspaces once · ' + mode, async ({ page }) => {
    await page.setViewportSize(mode === 'mobile' ? { width: 390, height: 844 } : { width: 1920, height: 1080 });
    const posts = await setup(page);
    if (mode === 'collapsed') await page.getByRole('button', { name: 'Collapse navigation' }).click();
    await page.getByRole('button', { name: 'Release results' }).click();
    const modal = page.getByRole('alertdialog');
    await expect(modal.getByText('120 reviews for 3 advertisers')).toBeVisible();
    await capture(page, 'open-' + mode);
    await modal.getByRole('button', { name: /Yellow results/ }).click();
    await modal.getByRole('button', { name: /Red results/ }).click();
    await expect(modal.getByText('150 reviews for 3 advertisers')).toBeVisible();
    await modal.getByRole('checkbox', { name: 'Include Lead Economy' }).uncheck();
    await modal.getByRole('button', { name: /Kissterra.*QuoteScan/ }).click();
    await modal.getByRole('checkbox', { name: file(0) + ' · Kissterra · QuoteScan' }).uncheck();
    await expect(modal.getByText('99 reviews for 2 advertisers')).toBeVisible();
    await capture(page, 'edit-' + mode);
    await modal.getByRole('button', { name: 'By creative' }).click();
    await expect(modal.getByRole('checkbox', { name: 'Include ' + file(1) })).toBeChecked();
    await modal.getByRole('checkbox', { name: 'Include ' + file(1) }).uncheck();
    await expect(modal.getByText('97 reviews for 2 advertisers')).toBeVisible();
    await modal.getByRole('button', { name: 'By advertiser' }).click();
    await expect(modal.getByRole('checkbox', { name: 'Include Lead Economy' })).not.toBeChecked();
    expect(posts.length).toBe(0);
    await modal.getByRole('button', { name: 'Confirm release' }).click();
    await expect(modal.getByText('97 of 97 reviews released.')).toBeVisible();
    expect(posts).toHaveLength(1);
    expect(posts[0].confirmed).toBe(true);
    const sent = posts[0].items;
    expect(sent).toHaveLength(97);
    expect([...new Set(sent.map((row) => row.result))].sort()).toEqual(['green', 'red', 'yellow']);
    expect([...new Set(sent.map((row) => row.client_id))].sort()).toEqual(['kissterra', 'smart-financial']);
    expect(sent.some((item) => [id(0, 0), id(0, 1), id(2, 1)].includes(item.job_id))).toBe(false);
    expect(sent.some((item) => item.job_id === id(2, 0))).toBe(true);
  });
}

test('green is the default and cancelling never releases anything', async ({ page }) => {
  const posts = await setup(page);
  const open = page.getByRole('button', { name: 'Release results', exact: true });
  await open.click();
  const modal = page.getByRole('alertdialog');
  await modal.getByRole('button', { name: 'Clear all' }).click();
  await expect(modal.getByRole('button', { name: 'Confirm release' })).toBeDisabled();
  await modal.getByRole('button', { name: 'Cancel' }).click();
  expect(posts.length).toBe(0);
  await open.click();
  await modal.getByRole('button', { name: 'Confirm release' }).click();
  await expect(modal.getByText('120 of 120 reviews released.')).toBeVisible();
  expect(posts).toHaveLength(1);
  expect(posts[0].items.every((row) => row.result === 'green')).toBe(true);
  expect(posts[0].items).toHaveLength(120);
});

test('a publisher can choose yellow and red only, without including any earlier uploads', async ({ page }) => {
  const posts = await setup(page);
  await page.getByRole('button', { name: 'Release results' }).click();
  const modal = page.getByRole('alertdialog');
  await modal.getByRole('button', { name: /Green results/ }).click();
  await expect(modal.getByRole('button', { name: 'Confirm release' })).toBeDisabled();
  await modal.getByRole('button', { name: /Yellow results/ }).click();
  await modal.getByRole('button', { name: /Red results/ }).click();
  await expect(modal.getByText('30 reviews for 3 advertisers')).toBeVisible();
  await modal.getByRole('button', { name: 'By creative' }).click();
  await capture(page, 'creative-desktop');
  await modal.getByRole('button', { name: 'Confirm release' }).click();
  await expect(modal.getByText('30 of 30 reviews released.')).toBeVisible();
  expect(posts[0].items.filter((row) => row.result === 'yellow')).toHaveLength(20);
  expect(posts[0].items.filter((row) => row.result === 'red')).toHaveLength(10);
  await modal.getByRole('button', { name: 'Done' }).click();
  await page.getByRole('button', { name: 'Release results' }).click();
  await modal.getByRole('combobox', { name: 'Results to include' }).click();
  await page.getByRole('option', { name: 'All loaded publisher uploads' }).click();
  await expect(modal.getByText('123 reviews for 3 advertisers')).toBeVisible();
  await modal.getByRole('button', { name: 'Cancel' }).click();
  expect(posts).toHaveLength(1);
});
