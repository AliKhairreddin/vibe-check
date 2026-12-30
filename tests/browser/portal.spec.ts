import { expect, test, type Page } from '@playwright/test';
import type { ClientReviewItem } from '../../frontend/src/lib/api';

for (const surface of ['client', 'admin']) {
  test(`${surface} waits for the session result before asking for a password`, async ({ page }) => {
    const path = surface === 'client' ? '/client' : '/';
    const session = `/api/${surface}/session`;
    const pending = Promise.withResolvers<void>();
    await page.route(`**${session}`, async route => {
      await pending.promise;
      await route.fulfill({ status: 401, json: { detail: 'Signed out' } });
    });
    const request = page.waitForRequest(req => new URL(req.url()).pathname === session);
    await page.goto(`${path}?surface=${surface}`);
    await request;
    try {
      const password = page.getByLabel('Password', { exact: true });
      const loading = page.getByRole('status').filter({ hasText: /checking your session/i });
      await expect(loading.or(password)).toBeVisible();
      await expect(password).toHaveCount(0);
    } finally {
      pending.resolve();
    }
    await expect(page.getByLabel('Password', { exact: true })).toBeVisible();
    if (surface === 'client') {
      await expect(page.getByText('Sign in to review your creatives and share your decisions.')).toBeVisible();
    }
  });
}

async function openWorkspace(page: Page, role: 'client' | 'publisher' = 'client', reviews: ClientReviewItem[] = [], publishers: object[] = []) {
  await page.route('**/api/client/session', route => route.fulfill({ json: {
    role, username: 'fixture-user', publisher_name: 'Fixture Publisher',
    portals: [{ client_id: 'fixture', display_name: 'Fixture Insurance' }],
  } }));
  await page.route('**/api/client/fixture/activity', route => route.fulfill({ status: 202, json: {} }));
  await page.route('**/api/client/fixture/publishers', route => route.fulfill({ json: publishers }));
  await page.route('**/api/client/fixture/verticals', route => route.fulfill({ json: [
    { verticalId: 'auto-insurance', name: 'Active vertical', enabled: true },
    { verticalId: 'home-insurance', name: 'Inactive vertical', enabled: false },
  ] }));
  await page.route('**/api/client/fixture/reviews?*', route => route.fulfill({ json: {
    client_id: 'fixture', display_name: 'Fixture Insurance', reviews,
  } }));
  await page.goto('/client/settings?surface=client');
}

test('a publisher sees its own company in the advertiser workspace', async ({ page }) => {
  await openWorkspace(page, 'publisher');
  await expect(page.getByRole('group', { name: 'Signed-in company' })).toContainText('Fixture Publisher');
});

test('an advertiser sees its company and saved queue preferences after reloading', async ({ page }) => {
  await openWorkspace(page);
  await expect(page.getByRole('group', { name: 'Signed-in company' })).toContainText('Fixture Insurance');
  await expect(page.getByRole('button', { name: 'Active vertical' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Inactive vertical' })).toHaveCount(0);
  const list = page.getByRole('button', { name: /List view/ });
  await expect(page.getByText('Display density', { exact: true })).toBeVisible();
  await expect(page.getByText('Default result filter', { exact: true })).toBeVisible();
  await list.click();
  const expand = page.getByRole('switch', { name: 'Open newest batch automatically' });
  await expand.click();
  await page.getByRole('button', { name: 'Save preferences' }).click();
  await page.reload();
  await expect(list).toHaveAttribute('aria-pressed', 'true');
  await expect(expand).not.toBeChecked();
  await page.getByRole('button', { name: 'Review queue', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Review queue' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'List view' })).toHaveAttribute('aria-pressed', 'true');
  await page.getByRole('button', { name: 'Grid view' }).click();
  await expect(page.getByRole('button', { name: 'Grid view' })).toHaveAttribute('aria-pressed', 'true');
  await page.goto('/client/settings?surface=client');
  await page.getByRole('button', { name: 'Reset defaults' }).click();
  await page.reload();
  await expect(page.getByRole('button', { name: /Grid view/ })).toHaveAttribute('aria-pressed', 'true');
  await expect(expand).toBeChecked();
});

function batchReviews(): ClientReviewItem[] {
  return (['red', 'yellow', 'green'] as const).map((color, index) => ({
    job_id: color, file_name: `${color}.txt`, ai_status: color, effective_status: color,
    batch_id: 'spring', batch_source_label: 'Spring campaign', batch_created_at: 1800000000000,
    created_at: 1800000000000 + index, decision: null, previous_decision: null,
    media_kind: 'copy_only', vertical: 'auto-insurance', issue_summary: null,
    preview: { finding_count: 0, findings: [], google_drive_url: null, summary: 'A synthetic ad.' },
  }));
}

async function openQueue(page: Page, role: 'client' | 'publisher', reviews: ClientReviewItem[]) {
  await page.route('**/api/client/fixture/reviews/*/thumbnail', route => route.fulfill({ status: 404 }));
  await page.route('**/api/client/fixture/reviews/release-selection', route => route.fulfill({
    json: { job_ids: reviews.map(review => review.job_id), offers: [
      { offer_id: 'fixture', offer_name: 'Fixture Insurance', total: reviews.length, pending: reviews.length },
    ] },
  }));
  await page.route('**/api/client/fixture/submissions', route => route.fulfill({ json: [] }));
  await openWorkspace(page, role, reviews);
  await page.route('**/api/client/fixture/reviews/*', async route => {
    const id = new URL(route.request().url()).pathname.split('/').pop();
    const review = reviews.find(item => item.job_id === id);
    if (!review) return route.fallback();
    await route.fulfill({ json: {
      client_id: 'fixture', display_name: 'Fixture Insurance', review, evidence_frames: [],
      report: { summary: review.preview.summary, findings: [], recommendations: ['Consider adding an actor label.'] }, google_drive_url: null,
    } });
  });
  await page.getByRole('button', { name: 'Review queue', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Review queue' })).toBeVisible();
}

test('the advertiser can filter effective results and open batch and vertical performance', async ({ page }) => {
  await openQueue(page, 'client', batchReviews());
  const navigation = page.getByRole('navigation', { name: 'Workspace navigation' });
  await expect(navigation).toHaveText(/Performance.*Overview.*Active vertical.*Workspace.*Review queue.*Publishers/s);
  await expect(page.getByRole('navigation', { name: 'Account navigation' })).toHaveText(/Plan & usage.*Settings/s);
  for (const color of ['red', 'yellow', 'green']) {
    await expect(page.getByText(`1 ${color}`, { exact: true }).first()).toBeVisible();
  }
  const filter = page.getByRole('button', { name: /^Result:/ });
  for (const color of ['Red', 'Yellow', 'Green']) {
    await filter.click();
    await page.getByRole('menuitem', { name: new RegExp(`^${color}\\s*1$`) }).click();
    await expect(page.getByRole('article')).toHaveCount(1);
    await expect(page.getByRole('article')).toContainText(`${color.toLowerCase()}.txt`);
  }
  await page.getByRole('button', { name: 'Clear filters' }).click();
  await page.getByRole('link', { name: 'View insights' }).click();
  await expect(page).toHaveURL(/\/client\/fixture\/batches\/spring/);
  await expect(page.getByRole('heading', { name: 'Spring campaign' })).toBeVisible();
  await expect(page.getByText('Creatives in this batch')).toBeVisible();
  await navigation.getByRole('button', { name: 'Active vertical' }).click();
  await expect(page).toHaveURL(/\/client\/verticals\/auto-insurance(?:\?|$)/);
  await expect(page.getByRole('heading', { name: 'Auto Insurance', exact: true })).toBeVisible();
  await expect(page.getByText('Batch performance', { exact: true })).toBeVisible();
  await expect(page.getByText('Performance by insurance line')).toBeVisible();
});

test('a failed decision keeps its note and a saved decision changes the effective result', async ({ page }) => {
  const reviews = batchReviews();
  const red = reviews[0];
  const note = 'The updated creative includes the required disclosure.';
  let failNext = true;
  await page.route('**/api/client/fixture/reviews/red/decision', async route => {
    if (failNext) {
      failNext = false;
      return route.fulfill({ status: 503, json: { detail: 'Fixture storage unavailable' } });
    }
    const body = route.request().postDataJSON();
    if (body.decision === 'pending') {
      red.previous_decision = red.decision;
      red.decision = null;
      red.effective_status = red.ai_status;
    } else {
      expect(body).toMatchObject({ decision: 'approved', feedback_reason: 'false_positive', feedback_note: note });
      red.decision = { decision: body.decision, decided_at: 1800000100000,
        feedback_note: body.feedback_note, feedback_reason: body.feedback_reason };
      red.effective_status = 'green';
    }
    await route.fulfill({ json: red.decision });
  });
  await openQueue(page, 'client', reviews);
  const card = page.getByRole('article').filter({ has: page.getByRole('button', { name: 'red.txt' }) });
  await card.getByRole('button', { name: 'Add note' }).click();
  await expect(card.getByLabel('Decision note (optional)')).toBeVisible();
  await card.getByRole('button', { name: 'Cancel' }).click();
  await card.getByRole('button', { name: 'Approve', exact: true }).click();
  await expect(page.getByText('What informed your decision?')).toBeVisible();
  await page.getByLabel('Reason', { exact: true }).click();
  await page.getByRole('option', { name: 'AdChecked was too strict' }).click();
  const details = page.getByLabel('Additional details (required)');
  const save = page.getByRole('button', { name: 'Save decision' });
  await expect(save).toBeDisabled();
  await details.fill(note);
  await save.click();
  await expect(page.getByRole('alert').filter({ hasText: 'Fixture storage unavailable' }).first()).toContainText('Fixture storage unavailable');
  await expect(details).toHaveValue(note);
  await save.click();
  await expect(card.getByRole('button', { name: 'Reset', exact: true })).toBeVisible();
  await page.goto('/client/reviews?surface=client');
  await expect(page.getByRole('img', { name: 'Final client decisions: 1 Approved, 2 Pending, 0 Disapproved' })).toBeVisible();
  await expect(page.getByRole('img', { name: 'Original AdChecked assessment: 1 Green, 1 Yellow, 1 Red' })).toBeVisible();
  await expect(page.getByRole('button', { name: /Results for Spring campaign: 3 creatives, 2 green, 1 yellow, 0 red/ })).toBeVisible();
  await card.getByRole('button', { name: 'red.txt' }).click();
  await card.getByRole('link', { name: 'Open full review for red.txt' }).click();
  await expect(page.getByText('Different from recommendation', { exact: true }).first()).toBeVisible();
  for (const phrase of ['Admin view · all clients', 'Calibrates future reviews', 'Client override',
    'Learning signal', 'guarded precedent', 'Reusable policy feedback']) {
    await expect(page.getByText(phrase)).toHaveCount(0);
  }
  await expect(page.getByRole('region', { name: 'Optional recommendations' })).toContainText('Consider adding an actor label.');
  await page.getByRole('button', { name: 'Reset to pending' }).click();
  await expect(page.getByText('Previous decision note:').locator('..')).toContainText(note);
  await page.getByRole('link', { name: 'Back to reviews' }).click();
  await expect(card.getByRole('button', { name: 'Approve', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: /Results for Spring campaign: 3 creatives, 1 green, 1 yellow, 1 red/ })).toBeVisible();
});

test('the publisher can open uploads and sees advertiser decisions as read-only', async ({ page }) => {
  await openQueue(page, 'publisher', batchReviews());
  const card = page.getByRole('article').filter({ has: page.getByRole('button', { name: 'red.txt' }) });
  await expect(card.getByText('Awaiting advertiser')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Release batch' })).toBeEnabled();
  await expect(card.getByRole('button', { name: /^(Approve|Disapprove|Reset)$/ })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Publishers', exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Automatic approvals' })).toHaveCount(0);
  await page.getByRole('button', { name: 'Uploads & progress' }).click();
  await expect(page.getByRole('heading', { name: 'Uploads & progress' })).toBeVisible();
});

test('advertisers can change approval mode using the saved version', async ({ page }) => {
  await page.setViewportSize({ width: 1920, height: 1080 });
  let saved: unknown;
  await page.route('**/api/client/fixture/guidelines', route => route.fulfill({ json: { enabled: true, version: 4 } }));
  await page.route('**/api/client/fixture/approval-settings', route => {
    if (route.request().method() === 'PUT') saved = route.request().postDataJSON();
    return route.fulfill({ json: { mode: saved ? 'automatic' : 'manual', version: saved ? 2 : 1, subscribed: false } });
  });
  await openWorkspace(page);
  await page.getByRole('button', { name: 'Automatic approvals' }).click();
  await expect(page.getByRole('radio', { name: /Manual/ })).toBeChecked();
  await page.getByRole('radio', { name: /Automatic/ }).check();
  await expect(page.getByText(/Approve green and yellow results/)).toBeVisible();
  for (const name of ['Collapse navigation', 'Expand navigation']) {
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.getByRole('button', { name, exact: true }).click();
  }
  await page.getByRole('button', { name: 'Save settings' }).click();
  await expect(page.getByText('Approval settings saved')).toBeVisible();
  expect(saved).toEqual({ expected_version: 1, mode: 'automatic', subscribe: false });
});

test('a publisher override can be saved and cleared independently of the default', async ({ page }) => {
  const teams = ['First', 'Second'].map(name => ({
    name, publisherId: name, username: name.toLowerCase(), approvalMode: null, approvalVersion: 0,
  }));
  const writes: unknown[] = [];
  await page.route('**/api/client/fixture/guidelines', route => route.fulfill({ json: { enabled: true, version: 4 } }));
  await page.route('**/api/client/fixture/approval-settings', route => {
    expect(route.request().method()).toBe('GET');
    return route.fulfill({ json: { mode: 'manual', version: 7, subscribed: false } });
  });
  await page.route('**/api/client/fixture/publishers/First/approval-settings', route => {
    const body = route.request().postDataJSON();
    writes.push(body);
    Object.assign(teams[0], { approvalMode: body.mode, approvalVersion: writes.length });
    return route.fulfill({ json: { approvalMode: body.mode, approvalVersion: writes.length } });
  });
  await openWorkspace(page, 'client', [], teams);
  await page.getByRole('button', { name: 'Automatic approvals' }).click();
  const mode = page.getByRole('combobox', { name: 'Approval mode for First' });
  const save = page.getByRole('button', { name: 'Save approval mode for First' });
  await expect(mode).toHaveText('Default (Manual)');
  await mode.click();
  await page.getByRole('option', { name: 'Automatic' }).click();
  await save.click();
  await expect(page.getByText('Approval mode saved for First.')).toBeVisible();
  await expect(page.getByRole('combobox', { name: 'Approval mode for Second' })).toHaveText('Default (Manual)');
  await expect(page.getByRole('radio', { name: /Manual/ })).toBeChecked();
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/client/approvals?surface=client');
  await expect(mode).toHaveText('Automatic');
  await expect(save).toBeDisabled();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await mode.click();
  await page.getByRole('option', { name: 'Default (Manual)' }).click();
  await save.click();
  await expect(page.getByText('Approval mode saved for First.')).toBeVisible();
  expect(writes).toEqual([{ mode: 'automatic', expected_version: 0 }, { mode: null, expected_version: 1 }]);
});

test('publisher submits headline and URL lists independently and retries only rejected rows', async ({ page }) => {
  const jobs: FormData[] = [];
  await openQueue(page, 'publisher', []);
  await page.route('**/api/client/fixture/reviews', async route => {
    const request = route.request();
    const body = new Response(request.postDataBuffer(), { headers: { 'content-type': request.headers()['content-type'] } });
    const form = await body.formData();
    jobs.push(form);
    if (form.get('ad_copy') === 'Second headline') return route.fulfill({ status: 409, json: { detail: 'Test rejection' } });
    await route.fulfill({ json: { job_id: String(jobs.length), status: 'queued' } });
  });
  await page.getByRole('button', { name: 'Uploads & progress' }).click();
  await page.getByRole('button', { name: 'Headlines', exact: true }).click();
  await expect(page.getByLabel('Creative vertical')).toHaveCount(0);
  await expect(page.getByText('Offer ·', {exact:false}).filter({hasText:'Active vertical'})).toBeVisible();
  const headlines = ['Compare {State} rates', 'Second headline', 'Compare ${City:CapitalizationType}$ quotes'];
  await page.getByLabel('Ad headlines').fill(headlines.join('\n\n'));
  for (const width of [1920, 390]) {
    await page.setViewportSize({ width, height: 960 });
    await expect(page.getByRole('button', { name: 'Submit 3 for review' })).toBeVisible();
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
  }
  await page.getByRole('button', { name: 'Submit 3 for review' }).click();
  await expect(page.getByLabel('Ad headlines')).toHaveValue('Second headline');
  expect(jobs.map(job => job.get('ad_copy')).sort()).toEqual(headlines.sort());
  expect(new Set(jobs.map(job => job.get('upload_group'))).size).toBe(1);
  expect(jobs.every(job => job.get('copy_kind') === 'headline' && job.get('vertical') === 'auto-insurance')).toBe(true);
  await page.getByRole('button', { name: 'Landing pages' }).click();
  const urls = ['https://example.org/article', 'https://example.org/story?' + 'x'.repeat(150)];
  const field = page.getByLabel('Landing page URLs');
  await field.fill([urls[0], urls[0] + '#hash'].join('\n'));
  await page.getByRole('button', { name: 'Submit 2 for review' }).click();
  await expect(page.getByRole('alert')).toContainText('duplicate URL');
  await field.fill(urls.join('\n'));
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  await page.getByRole('button', { name: 'Submit 2 for review' }).click();
  await expect(page.getByText(/2 of 2 submitted/)).toBeVisible();
  expect(jobs.slice(3).map(job => job.get('landing_page_url')).sort()).toEqual(urls);
  expect(jobs.slice(3).every(job => !job.has('ad_copy') && !job.has('creative'))).toBe(true);
  expect(jobs[3].get('upload_group')).not.toBe(jobs[0].get('upload_group'));
  await page.getByRole('button', { name: 'Ad copy', exact: true }).click();
  await page.getByLabel('Ad copy', { exact: true }).fill('Line one\nLine two');
  await page.getByRole('button', { name: 'Submit for review', exact: true }).click();
  await expect(page.getByText(/1 of 1 submitted/)).toBeVisible();
  expect(String(jobs[5].get('ad_copy')).replace(/\r/g, '')).toBe('Line one\nLine two');
});

test('publisher can select a group, inspect saved page evidence and read a long headline on phone and desktop', async ({ page }) => {
  const headline = 'Compare quotes and policies in {State} before you switch auto insurance this year';
  const reviews = batchReviews().map((item, i) => ({
    ...item, batch_id: null, batch_source_label: null, upload_group: i < 2 ? 'pages' : 'headlines',
    upload_index: i < 2 ? i : 0, released: false, created_at: 1800000000000 - i,
    file_name: i < 2 ? 'Landing page: example.org/' + 'x'.repeat(60) + i : 'Headline: ' + headline.slice(0, 50),
  }));
  await openQueue(page, 'publisher', reviews);
  await page.route('**/api/client/fixture/reviews/*/frames/page_01.jpg', route => route.fulfill({
    contentType: 'image/png', body: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/a9kAAAAASUVORK5CYII=', 'base64'),
  }));
  await page.route('**/api/client/fixture/reviews/*', route => {
    const review = reviews.find(r => route.request().url().endsWith('/' + r.job_id))!;
    const landing = review.upload_group === 'pages';
    const url = 'https://example.org/' + 'a'.repeat(200);
    return route.fulfill({ json: {
      client_id: 'fixture', display_name: 'Fixture Insurance', review,
      evidence_frames: landing ? [{ filename: 'page_01.jpg', timestamp: null }] : [],
      creative_text: { ad_copy: landing ? 'Page headline and disclosure' : headline, onscreen_text: landing ? 'Offer terms' : null },
      report: { summary: review.preview.summary, findings: [], recommendations: [], landing_page: landing ? {
        url, destination: url, captured_at: new Date().toISOString(), images_found: 1, images_read: 1, complete: true,
      } : undefined },
    } });
  });
  async function fits() {
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  }
  for (const width of [390, 1920]) {
    await page.setViewportSize({ width, height: 900 });
    await page.goto('/client/reviews?surface=client');
    await expect(page.getByRole('button', { name: /^Landing pages ·/ })).toBeVisible();
    await expect(page.getByRole('button', { name: /^Headlines ·/ })).toBeVisible();
    await page.getByRole('button', { name: 'Select', exact: true }).click();
    await page.getByRole('button', { name: 'Select all', exact: true }).click();
    await expect(page.getByText('3 selected', { exact: true })).toBeVisible();
    await fits();
    await page.goto('/client/fixture/reviews/red?surface=client');
    await page.getByText('Page text and text in images').click();
    await expect(page.getByText('Offer terms')).toBeVisible();
    await fits();
    await page.getByRole('button', { name: 'View page_01.jpg' }).click();
    await expect(page.getByRole('dialog').getByRole('img')).toBeVisible();
    await fits();
    await page.keyboard.press('Escape');
    await page.goto('/client/fixture/reviews/green?surface=client');
    await expect(page.getByRole('heading', { name: headline })).toBeVisible();
    await fits();
  }
});

for (const role of ['client','publisher']) {
  test(role + ' sees offers and the assigned policy without a category picker',async ({page})=>{
    const publisher = role === 'publisher';
    const options = [{client_id:'acp',display_name:'Digital Nudge'},{client_id:'kissterra',display_name:'Kissterra'}];
    await page.route('**/api/client/session', r=>r.fulfill({json:{role,username:'fixture',publisher_name:'Fixture Media',
      portals:publisher?options:options.slice(0,1)}}));
    await page.route('**/api/client/*/verticals', r=>{
      const names = r.request().url().includes('kissterra') ? ['QuoteScan','Kissterra Home'] : ['Auto Coverage Pro','Home Coverage Pro'];
      return r.fulfill({json:names.map((name,i)=>({verticalId:i?'home-insurance':'auto-insurance',
        name:publisher?name:(i?'Home Insurance':'Auto Insurance'),...(!publisher?{offerName:name,enabled:true,version:i,
          includeDefault:!i,internalOverrides:[],officialGuidelines:'Only for '+name}: {})}))});
    });
    await page.route('**/api/client/acp/guidelines',r=>r.fulfill({json:{display_name:'ACP',offer_id:'acp',version:6,
      enabled:true,internal_overrides:[],official_guidelines:'Only for Auto Coverage Pro'}}));
    await page.route('**/api/client/*/submissions',r=>r.fulfill({json:[]}));
    await page.route('**/api/client/*/activity',r=>r.fulfill({json:{}}));
    await page.setViewportSize({width:1920,height:1000});
    await page.goto('/client/'+(publisher?'uploads':'guidelines')+'?surface=client');
    await expect(page.getByLabel('Creative vertical')).toHaveCount(0);
    if (publisher) {
      const select=page.getByLabel('Offer',{exact:true});
      await expect(page.getByLabel('Advertiser',{exact:true})).toHaveText('Digital Nudge');
      await select.click();
      await page.getByRole('option',{name:'Home Coverage Pro'}).click();
      await expect(select).toContainText('Home Coverage Pro');
      await page.getByLabel('Advertiser',{exact:true}).click();
      await page.getByRole('option',{name:'Kissterra'}).click();
      await expect(select).toContainText('Choose an offer');
      await select.click();
      await page.getByRole('option',{name:'Kissterra Home'}).click();
      await page.getByRole('button',{name:'Ad copy',exact:true}).click();
      await page.getByLabel('Ad copy',{exact:true}).fill('Example');
    } else {
      await expect(page.getByLabel('Official guidelines')).toHaveValue('Only for Auto Coverage Pro');
      await page.getByRole('button',{name:'Home Coverage Pro',exact:true}).last().click();
      await expect(page.getByLabel('Official guidelines')).toHaveValue('Only for Home Coverage Pro');
      await expect(page.getByText('Publisher verticals')).toHaveCount(0);
    }
    const capture = async (suffix:string) => {
      await expect.poll(()=>page.evaluate(()=>document.documentElement.scrollWidth)).toBeLessThanOrEqual(page.viewportSize()!.width);
      if (process.env.DIRECTORY_PREVIEW) await page.screenshot({animations:'disabled',path:'output/playwright/directory-'+role+'-'+suffix+'.png'});
    };
    await capture('wide');
    await page.getByRole('button',{name:'Collapse navigation'}).click();
    await capture('collapsed');
    await page.setViewportSize({width:390,height:844});
    await capture('mobile');
    await page.getByRole('button',{name:'Open navigation'}).click();
    await expect(page.getByRole('button',{name:'Close navigation'}).first()).toBeVisible();
    await capture('nav');
    if (publisher) {
      await page.keyboard.press('Escape');
      let form:FormData|undefined;
      await page.route('**/api/client/kissterra/reviews', async r=>{
        const request=r.request();
        form=await new Response(request.postDataBuffer(),{headers:{'content-type':request.headers()['content-type']}}).formData();
        await r.fulfill({json:{job_id:'1',status:'queued'}});
      });
      await page.getByRole('button',{name:'Submit for review',exact:true}).click();
      await expect.poll(()=>form?.get('vertical')).toBe('home-insurance');
    }
  });
}

test('advertiser email links only open the selected reviews and have no public fallback', async ({ page }) => {
  await page.setViewportSize({ width: 1920, height: 1080 });
  const reviews = batchReviews();
  await openWorkspace(page, 'client', reviews);
  const token = 'release.' + 'd'.repeat(32);
  const title = 'Digital Nudge released 1 review on AdChecked';
  const path = '/client/shared/' + token + '?surface=client';
  const context = '**/api/client/shared/' + token;
  await page.route(context, r => r.fulfill({ json: { title, client_ids: ['fixture'] } }));
  await page.route('**/api/client/fixture/shared/' + token + '/reviews', r => r.fulfill({ json: {
    client_id: 'fixture', display_name: 'Fixture Insurance', reviews: reviews.slice(-1), unavailable_count: 0,
  } }));
  await page.goto(path);
  await expect(page.getByRole('heading', { name: title }).first()).toBeVisible();
  await expect(page.getByRole('button', { name: 'green.txt' })).toBeVisible();
  await expect(page.getByText('red.txt')).toHaveCount(0);
  await expect(page.locator('a[href^="/share/"]')).toHaveCount(0);
  if (process.env.OFFERS_PREVIEW) await page.screenshot({ path: 'output/playwright/release-mail-advertiser.png', animations: 'disabled' });
  await page.route(context, r => r.fulfill({ status: 404, json: { detail: 'This release is unavailable or belongs to another advertiser.' } }));
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Shared review unavailable' })).toBeVisible();
  await expect(page.getByText('green.txt')).toHaveCount(0);
  await expect(page.locator('a[href^="/share/"]')).toHaveCount(0);
});
