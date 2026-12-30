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
type Post = {
  emails?: { client_id: string; version: number }[];
  confirmed: boolean;
  items: { client_id: string; job_id: string; result: string }[];
};

async function setup(page: Page, recipients = false) {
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
    let saved = {
      enabled: recipients,
      to: recipients ? ['review@' + c.client_id + '.example'] : [],
      cc: [] as string[],
      replyTo: '',
      version: recipients ? 2 : 0,
    };
    await page.route(url + '/release-emails/recipients', (r) => {
      if (r.request().method() === 'PUT') {
        const body = r.request().postDataJSON();
        expect(body.version).toBe(saved.version);
        saved = { ...body, version: body.version + 1 };
        return r.fulfill({ json: saved });
      }
      return r.fulfill({ json: { ...saved, sender: 'releases@adchecked.com', sending_enabled: true } });
    });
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
    return r.fulfill({
      json: {
        released: body.items.map((item) => item.job_id),
        skipped: [],
        emails: body.emails?.map(({ client_id }) => ({ client_id, status: 'sent' })),
      },
    });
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
  const modal = page.locator('[role="alertdialog"],[role="dialog"]');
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

for (const mode of ['desktop', 'collapsed', 'mobile']) {
  test('publisher confirms a single release with separate saved recipients · ' + mode, async ({ page }) => {
    await page.setViewportSize(mode === 'mobile' ? { width: 390, height: 844 } : { width: 1920, height: 1080 });
    const posts = await setup(page, true);
    if (mode === 'collapsed') await page.getByRole('button', { name: 'Collapse navigation' }).click();
    await page.getByRole('button', { name: 'Release results' }).click();
    const modal = page.getByRole('alertdialog');
    await expect(modal.getByText('Email to review@kissterra.example')).toBeVisible();
    await modal.getByRole('button', { name: /Emails/ }).click();
    await expect(modal.getByRole('switch', { checked: true })).toHaveCount(3);
    await capture(page, 'mail-' + mode);
    await modal.getByRole('button', { name: 'Edit Kissterra recipients' }).click();
    await modal.getByLabel('Kissterra recipients', { exact: true }).fill('ads@kissterra.example');
    await modal.getByLabel('Kissterra CC').fill('qa@kissterra.example');
    await capture(page, 'mail-edit-' + mode);
    expect(posts).toHaveLength(0);
    await modal.getByRole('button', { name: 'Release & email 3' }).click();
    await expect(modal.getByText('120 of 120 reviews released.')).toBeVisible();
    await expect(modal.getByText('Email sent')).toHaveCount(3);
    expect(posts).toHaveLength(1);
    expect(posts[0].emails).toEqual(clients.map(({ client_id }, i) => ({ client_id, version: i === 0 ? 3 : 2 })));
    expect(posts[0].items).toHaveLength(120);
    await capture(page, 'mail-summary-' + mode);
    const revoked: string[] = [];
    const now = Date.now();
    for (const client of clients) {
      const url = '**/api/client/' + client.client_id + '/shares';
      const shareId = 'link-' + client.client_id;
      await page.route(url + '?*', (route) => {
        const cursor = new URL(route.request().url()).searchParams.get('cursor');
        const older = cursor === 'older';
        return route.fulfill({
          json: {
            links: [
              {
                shareId: older ? 'previous' : shareId,
                createdAt: now,
                expiresAt: now + 2592000000,
                count: client.green,
                revokedAt: revoked.includes(shareId) ? now : null,
                title: older
                  ? 'Previous release'
                  : 'Digital Nudge released ' + client.green + ' reviews on AdChecked',
              },
            ],
            next: client.client_id === 'kissterra' && !older ? 'older' : null,
          },
        });
      });
      await page.route(url + '/' + shareId, (r) => {
        expect(r.request().method()).toBe('DELETE');
        revoked.push(shareId);
        return r.fulfill({ json: { revoked: true } });
      });
    }
    await modal.getByRole('link', { name: 'Shared links' }).click();
    const section = page.getByRole('region', { name: 'Lead Economy' });
    await expect(page.getByRole('button', { name: 'Revoke link' })).toHaveCount(3);
    await section.getByRole('button', { name: 'Revoke link' }).click();
    const dialog = page.getByRole('dialog');
    await expect(dialog).toContainText('Lead Economy');
    await dialog.getByRole('button', { name: 'Revoke link' }).click();
    await expect(section.getByText('Revoked', { exact: true })).toBeVisible();
    await expect(page.getByText('Active', { exact: true })).toHaveCount(2);
    expect(revoked).toEqual(['link-lead-economy']);
    await shot(page, 'shared-links-' + mode);
    await page.getByRole('button', { name: 'Show older links' }).click();
    await expect(page.getByText('Previous release')).toBeVisible();
  });
}

test('publisher saves defaults without releasing, disables just email, and excludes an advertiser entirely', async ({
  page,
}) => {
  const posts = await setup(page);
  await page.getByRole('button', { name: 'Email settings' }).click();
  const dialog = page.getByRole('dialog');
  for (const { client_id, display_name } of clients) {
    await dialog.getByRole('switch', { name: 'Email ' + display_name }).click();
    await expect(dialog.getByRole('button', { name: 'Save recipients' })).toBeDisabled();
    await dialog
      .getByLabel(display_name + ' recipients', { exact: true })
      .fill('review@' + client_id + '.example');
    await dialog.getByRole('button', { name: 'Collapse ' + display_name + ' recipients' }).click();
  }
  await dialog.getByRole('button', { name: 'Save recipients' }).click();
  await expect(dialog.getByText('Recipients saved. No email sent.')).toBeVisible();
  await dialog.getByRole('button', { name: 'Done', exact: true }).click();
  await page.getByRole('button', { name: 'Release results' }).click();
  const modal = page.getByRole('alertdialog');
  await modal.getByRole('checkbox', { name: 'Include Smart Financial' }).uncheck();
  await modal.getByRole('button', { name: 'Emails · 2' }).click();
  await expect(modal.getByRole('switch', { name: 'Email Smart Financial' })).toHaveCount(0);
  await modal.getByRole('switch', { name: 'Email Lead Economy' }).click();
  await modal.getByRole('button', { name: 'Edit Kissterra recipients' }).click();
  await modal.getByLabel('Kissterra recipients', { exact: true }).fill('invalid');
  await expect(modal.getByRole('button', { name: 'Release & email 1' })).toBeDisabled();
  await modal.getByLabel('Kissterra recipients', { exact: true }).fill('legal@kissterra.example');
  expect(posts).toHaveLength(0);
  await modal.getByRole('button', { name: 'Release & email 1' }).click();
  await expect(modal.getByText('75 of 75 reviews released.')).toBeVisible();
  await expect(modal.getByText('Email off')).toHaveCount(1);
  expect(posts[0].emails).toEqual([{ client_id: 'kissterra', version: 2 }]);
  expect(posts[0].items.some((r) => r.client_id === 'smart-financial')).toBe(false);
  await modal.getByRole('button', { name: 'Done' }).click();
  await page.getByRole('button', { name: 'Email settings' }).click();
  await expect(dialog.getByRole('switch', { name: 'Email Lead Economy' })).not.toBeChecked();
  await expect(dialog.getByRole('switch', { name: 'Email Smart Financial' })).toBeChecked();
  await expect(dialog.getByText('legal@kissterra.example')).toBeVisible();
  expect(posts).toHaveLength(1);
});

test('a recipient conflict prevents release and preserves the selected results', async ({ page }) => {
  const posts = await setup(page, true);
  await page.route('**/api/client/kissterra/release-emails/recipients', (r) =>
    r.request().method() === 'GET'
      ? r.fallback()
      : r.fulfill({ status: 409, json: { detail: 'Recipients changed. Reload before continuing.' } }),
  );
  await page.getByRole('button', { name: 'Release results' }).click();
  const modal = page.getByRole('alertdialog');
  await modal.getByRole('button', { name: /Emails/ }).click();
  await modal.getByRole('switch', { name: 'Email Kissterra' }).click();
  await modal.getByRole('button', { name: 'Release & email 2' }).click();
  await expect(modal.getByRole('alert')).toContainText('Recipients changed');
  await expect(modal.getByText('120 reviews for 3 advertisers')).toBeVisible();
  await modal.getByRole('button', { name: 'Cancel' }).click();
  expect(posts).toHaveLength(0);
});

test('release summary keeps each delivery status separate on an ambiguous email send', async ({ page }) => {
  await setup(page, true);
  let attempts = 0;
  await page.route('**/api/client/*/reviews/release-results', (r) => {
    attempts++;
    const body: Post = r.request().postDataJSON();
    return r.fulfill({
      json: {
        released: body.items.map((row) => row.job_id),
        skipped: [],
        emails: body.emails?.map(({ client_id }, i) => ({
          client_id,
          status: ['sent', 'uncertain', 'not_sent'][i],
        })),
      },
    });
  });
  await page.getByRole('button', { name: 'Release results' }).click();
  const modal = page.getByRole('alertdialog');
  await modal.getByRole('button', { name: 'Release & email 3' }).click();
  await expect(modal.getByText('120 of 120 reviews released.')).toBeVisible();
  for (const label of ['Email sent', 'Email unconfirmed', 'Email not sent'])
    await expect(modal.getByText(label, { exact: true })).toHaveCount(1);
  await expect(modal.getByRole('alert')).toContainText('before resending');
  expect(attempts).toBe(1);
});

async function shot(page: Page, name: string) {
  await expect
    .poll(() => page.evaluate(() => document.documentElement.scrollWidth))
    .toBeLessThanOrEqual(page.viewportSize()!.width);
  if (process.env.OFFERS_PREVIEW) {
    await page.waitForTimeout(180);
    await page.screenshot({
      path: 'output/playwright/release-' + name + '.png',
      animations: 'disabled',
      fullPage: true,
    });
  }
}

for (const mode of ['desktop', 'mobile']) {
  test('a signed-out email recipient sees a public selection until revocation · ' + mode, async ({ page }) => {
    await page.setViewportSize(mode === 'mobile' ? { width: 390, height: 844 } : { width: 1920, height: 1080 });
    const token = 's'.repeat(43);
    const job = id(0, 1);
    const url = '**/api/public/shares/' + token;
    await page.route('**/api/client/session', (r) => r.fulfill({ status: 401, json: { detail: 'Signed out' } }));
    await page.route(url, (r) =>
      r.fulfill({
        json: {
          title: 'Digital Nudge released 1 review on AdChecked',
          job_ids: [job],
          expires_at: Date.now() + 2592000000,
        },
      }),
    );
    await page.route(url + '/reviews/' + job, (r) =>
      r.fulfill({
        json: {
          review: {
            job_id: job,
            file_name: 'Spring campaign.txt',
            media_kind: 'copy_only',
            created_at: Date.now(),
            ai_status: 'green',
            effective_status: 'green',
            decision: null,
            preview: { google_drive_url: null },
          },
          report: {
            offer_name: 'QuoteScan',
            summary: 'The copy meets the offer’s guidelines.',
            findings: [],
            recommendations: [],
          },
          creative_text: { ad_copy: 'Compare auto insurance quotes in your area.' },
          evidence_frames: [],
        },
      }),
    );
    await page.goto('/share/' + token);
    await expect(page.getByText(/No login required/)).toBeVisible();
    await expect(page.getByText('Spring campaign.txt')).toBeVisible();
    await expect(page.getByRole('button', { name: /Download creatives/ })).toBeEnabled();
    await expect(page.getByRole('link', { name: 'Sign in to review' }).first()).toHaveAttribute(
      'href',
      '/client/shared/' + token,
    );
    await expect(page.getByRole('button', { name: 'Approve', exact: true })).toHaveCount(0);
    await shot(page, 'public-' + mode);
    await page.route(url, (r) =>
      r.fulfill({ status: 404, json: { detail: 'This shared link is unavailable or has expired.' } }),
    );
    await page.reload();
    await expect(page.getByRole('heading', { name: 'Shared link unavailable' })).toBeVisible();
    await expect(page.getByText('Spring campaign.txt')).toHaveCount(0);
  });
}
