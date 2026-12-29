import { test, expect, type Page } from '@playwright/test';

const assignment = 'a'.repeat(32);
const root = '/api/admin/acp-live';
const account = {
  accountId: '1234567890',
  publisherId: 'team-1',
  name: 'ACP • East',
  assignment,
  enabled: true,
  revision: 1,
  checkedAt: Date.now(),
};
const labels = ['rejected', 'modified', 'unmatched', 'pending', 'approved', 'unverified'];
const ads = labels.map((status, i) => ({
  status,
  id: 'r' + i,
  name: ['Auto · Summer 2026', 'Quote test', 'Winter cover', 'Offer video', 'Winter campaign', 'Mobile preview'][
    i
  ],
  adId: '10000' + i,
  campaign: 'Traffic • Auto • US',
  reason: 'Fixture evidence',
  assessment: '',
  delivery: 'delivering',
  card: 0,
  firstSeen: Date.now(),
  lastSeen: Date.now(),
}));

async function start(page: Page, blank = false, role = 'owner') {
  let monitors = blank ? [] : [account];
  const writes: string[] = [];
  await page.route('**/api/admin/session', (r) =>
    r.fulfill({ json: { authorized: true, role, username: 'fixture', can_manage_settings: role === 'owner' } }),
  );
  await page.route('**/api/admin/acp-live**', (r) => {
    const path = new URL(r.request().url()).pathname.slice(root.length);
    if (r.request().method() === 'POST') {
      writes.push(path);
      if (path === '/accounts') {
        const body = r.request().postDataJSON();
        expect(body.accountId).toBe(account.accountId);
        monitors = [account];
      }
      return r.fulfill({ json: { saved: true } });
    }
    if (!path)
      return r.fulfill({ json: { publishers: [{ name: 'Publisher One', publisherId: 'team-1' }], monitors } });
    if (path.endsWith('/items/r0'))
      return r.fulfill({
        json: {
          ...ads[0],
          decision: 'disapproved',
          jobId: 'alpha',
          original: { copy: 'Original copy' },
          filename: 'auto.mp4',
        },
      });
    return r.fulfill({ json: ads });
  });
  await page.goto('/live-scans?surface=admin');
  return writes;
}

test('employee cannot access owner monitoring', async ({ page }) => {
  let reads = 0;
  page.on('request', (r) => {
    if (r.url().includes(root)) reads++;
  });
  await start(page, false, 'employee');
  await expect(page.getByText('Owner access required')).toBeVisible();
  expect(reads).toBe(0);
});
test('assign from an Ads Manager link, request an inventory and reject unrelated accounts', async ({ page }) => {
  const writes = await start(page, true);
  await page.getByText('Set up first account').click();
  await page
    .getByLabel('Meta account ID or Ads Manager link')
    .fill('https://adsmanager.facebook.com/adsmanager/manage/ads?act=1234567890');
  await page.getByLabel('ACP publisher').selectOption('team-1');
  await page.getByRole('dialog').getByText('Assign account').click();
  await page.getByText('Scan now').click();
  await page.getByRole('button', { name: 'Request scan' }).click();
  await page.getByLabel('Meta snapshot').fill('{"accountId":"654321"}');
  await page.getByText('Check inventory').click();
  await expect(page.getByText(/different account/)).toBeVisible();
  expect(writes).toEqual(['/accounts', '/' + account.accountId + '/' + assignment + '/request']);
});

for (const width of [390, 1920])
  test('private comparison and coverage at ' + width, async ({ page }) => {
    await page.setViewportSize({ width, height: 1000 });
    const writes = await start(page);
    await expect(page.getByText(ads[0].name)).toBeVisible();
    const fits = async () => {
      expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(1);
    };
    await fits();
    await page.screenshot({ path: test.info().outputPath('overview.png') });
    if (width === 1920) {
      await page.getByRole('button', { name: 'Collapse navigation' }).click();
      await expect(page.getByRole('button', { name: 'Expand navigation' })).toBeVisible();
    } else {
      await page
        .getByRole('button', { name: /Open navigation|Toggle Sidebar/ })
        .first()
        .click();
      await expect(page.getByRole('link', { name: 'Live scans' })).toBeVisible();
    }
    await fits();
    await page.evaluate(async () => {
      await Promise.all(
        document
          .getAnimations()
          .filter((a) => a.effect?.getTiming().iterations !== Infinity)
          .map((a) => a.finished.catch(() => {})),
      );
    });
    await page.screenshot({ path: test.info().outputPath('sidebar.png') });
    if (width === 390) await page.keyboard.press('Escape');
    await page.getByLabel('Filter result').selectOption('rejected');
    await expect(page.getByText(ads[1].name)).not.toBeVisible();
    await page.getByText(ads[0].name).click();
    await expect(page.getByText('Original copy')).toBeVisible();
    await expect(page.getByRole('button', { name: /Share|Release/ })).toHaveCount(0);
    await fits();
    await page.screenshot({ path: test.info().outputPath('compare.png') });
    expect(writes).toHaveLength(0);
  });

test('preview capture requires tab audio and owner confirmation before private upload', async ({ page }) => {
  await page.addInitScript(() => {
    let attempt = 0;
    const canvas = document.createElement('canvas');
    canvas.width = 640;
    canvas.height = 480;
    Object.defineProperty(navigator.mediaDevices, 'getDisplayMedia', {
      value: async () => {
        const stream = canvas.captureStream(24);
        const video = stream.getVideoTracks()[0];
        Object.defineProperty(video, 'getSettings', { value: () => ({ displaySurface: 'browser' }) });
        if (attempt++) {
          const context = new AudioContext();
          const silence = context.createMediaStreamDestination();
          stream.addTrack(silence.stream.getAudioTracks()[0]);
        }
        const timer = setInterval(() => {
          if (!stream.active) clearInterval(timer);
          else canvas.getContext('2d')!.fillRect(0, 0, 640, 480);
        }, 50);
        return stream;
      },
    });
  });
  const writes = await start(page);
  await page.getByText('Mobile preview').click();
  const record = page.getByText('Record preview tab');
  if (!(await page.evaluate(() => MediaRecorder.isTypeSupported('video/mp4')))) {
    await expect(page.getByText(/browser requires an existing MP4/)).toBeVisible();
    return;
  }
  await record.click();
  await expect(page.getByText(/enable tab audio/)).toBeVisible();
  await record.click();
  await page.getByText('Use whole preview tab').click();
  await page.getByText('Start recording').click();
  await page.waitForFunction(() =>
    Array.from(document.querySelectorAll('video')).some((v) => v.currentTime > 0.7),
  );
  await page.getByText('Stop recording').click();
  await page.getByText('Attach recording').click();
  await expect(page.getByText(/Selected · meta-preview.mp4/)).toBeVisible();
  expect(writes).toEqual([]);
  await page.getByText('Check privately').click();
  await expect.poll(() => writes).toEqual(['/' + account.accountId + '/' + assignment + '/items/r5']);
});

test('full observed inventory preserves ad IDs as strings and binds the current revision', async ({ page }) => {
  const writes = await start(page);
  await page.getByText('Scan now').click();
  const path = '/' + account.accountId + '/' + assignment + '/inventory';
  const payload = {
    accountId: account.accountId,
    observedAt: new Date().toISOString(),
    expected: 1,
    complete: true,
    items: [
      {
        adId: '123456789012345678',
        name: 'Sample',
        copy: 'Full copy',
        headline: '',
        complete: true,
        delivery: 'recent',
      },
    ],
  };
  const request = page.waitForRequest((r) => r.url().endsWith(path));
  await page.getByLabel('Meta snapshot').fill(JSON.stringify(payload));
  await page.getByText('Check inventory').click();
  const body = (await request).postDataJSON();
  expect(body).toEqual({ ...payload, revision: account.revision, observedAt: Date.parse(payload.observedAt) });
  expect(writes).toEqual([path]);
});
