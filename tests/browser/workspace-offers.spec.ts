import { test, expect, type Page } from '@playwright/test';

const key = 'custom-offer-' + 'a'.repeat(32);
const guidelines = [
  { name: 'QuoteScan guidelines', id: 'rules-auto', revision: 3, categoryId: 'auto-insurance' },
  { name: 'Kissterra Home guidelines', id: 'rules-home', revision: 1, categoryId: 'home-insurance' },
];
const clients = [{ client_id: 'kissterra', display_name: 'Kissterra' }];
const productNames = ['QuoteScan', 'Kissterra Home'];
const verticals = guidelines.map((g, i) => ({
  verticalId: g.categoryId,
  name: i ? 'Home Insurance' : 'Auto Insurance',
  enabled: true,
  offerName: productNames[i],
}));
const published = guidelines.map((g, i) => ({
  id: i ? 'home:kissterra' : 'offer:kissterra',
  name: productNames[i],
  version: 'initial',
  website: '',
  categoryId: g.categoryId,
  category: verticals[i].name,
  status: 'active',
  approval: 'inherit',
  managed: false,
  guideline: g.name,
  guidelineId: g.id,
  guidelineRevision: g.revision,
}));
const added = { ...published[0], managed: true, id: key, name: 'DriveWise', publisherIds: ['media'] };
async function setup(page: Page, publisher = false) {
  let created = publisher;
  await page.route('**/api/client/session', (r) =>
    r.fulfill({
      json: {
        role: publisher ? 'publisher' : 'client',
        username: 'fixture',
        publisher_name: 'Example Media',
        portals: clients,
      },
    }),
  );
  await page.route('**/api/client/kissterra/activity', (r) => r.fulfill({ json: {} }));
  await page.route('**/api/client/kissterra/publishers', (r) => r.fulfill({ json: [] }));
  await page.route('**/api/client/kissterra/submissions', (r) => r.fulfill({ json: [] }));
  await page.route('**/api/client/kissterra/verticals', (r) => {
    const data = [
      ...verticals,
      ...(created
        ? [{ ...verticals[0], verticalId: key, categoryId: 'auto-insurance', offerName: added.name }]
        : []),
    ];
    return r.fulfill({
      json: publisher ? data.map((row) => ({ name: row.offerName, verticalId: row.verticalId })) : data,
    });
  });
  await page.route('**/api/client/kissterra/offers/guideline?*', (r) =>
    r.fulfill({ json: { officialGuidelines: 'Only use verifiable quotes.', internalOverrides: [] } }),
  );
  const submissions: Record<string, unknown>[] = [];
  await page.route('**/api/client/kissterra/offers', (r) => {
    if (r.request().method() === 'POST') {
      submissions.push(r.request().postDataJSON());
      created = true;
      return r.fulfill({ json: added });
    }
    return r.fulfill({
      json: {
        offers: [...published, ...(created ? [added] : [])],
        guidelines,
        publishers: [
          { id: 'media', name: 'Example Media' },
          { id: 'dn', name: 'Digital Nudge' },
        ],
      },
    });
  });
  return submissions;
}
async function capture(page: Page, name: string) {
  await expect
    .poll(() => page.evaluate(() => document.documentElement.scrollWidth))
    .toBeLessThanOrEqual(page.viewportSize()!.width);
  if (process.env.OFFERS_PREVIEW) {
    await page.waitForTimeout(320);
    await page.screenshot({ path: 'output/playwright/phase4-' + name + '.png', animations: 'disabled' });
  }
}
for (const mode of ['desktop', 'collapsed', 'mobile']) {
  test('advertiser adds an Auto offer with existing rules · ' + mode, async ({ page }) => {
    await page.setViewportSize(mode === 'mobile' ? { width: 390, height: 844 } : { width: 1920, height: 1080 });
    const submissions = await setup(page);
    await page.goto('/client/offers?surface=client');
    if (mode === 'collapsed') await page.getByRole('button', { name: 'Collapse navigation' }).click();
    await expect(page.getByRole('heading', { name: 'Offers' })).toBeVisible();
    await page.getByRole('button', { name: 'New offer' }).click();
    await page.getByLabel('Offer name', { exact: true }).fill('DriveWise');
    await page.getByLabel('Offer URL (optional)').fill('https://example.com/drivewise');
    await page.locator('#offer-category').click();
    await page.getByRole('option', { name: 'Auto Insurance', exact: true }).click();
    await page.locator('#offer-guideline').click();
    await expect(page.getByRole('option', { name: /Kissterra Home/ })).toHaveCount(0);
    await capture(page, mode + '-choose');
    await page.getByRole('option', { name: /QuoteScan guidelines/ }).click();
    await expect(page.getByText('Preview guidelines')).toBeVisible();
    await page.locator('#offer-access').click();
    await page.getByRole('option', { name: 'Selected publishers' }).click();
    await page.getByRole('checkbox', { name: 'Example Media' }).check();
    await capture(page, mode + '-form');
    await page.getByRole('button', { name: 'Create offer' }).click();
    await expect(page.getByText(/DriveWise saved/)).toBeVisible();
    expect(submissions).toEqual([
      {
        name: 'DriveWise',
        website: 'https://example.com/drivewise',
        categoryId: 'auto-insurance',
        selection: { id: 'rules-auto', revision: 3 },
        publisherIds: ['media'],
        status: 'active',
        approval: 'inherit',
      },
    ]);
    const drive = page.getByRole('button', { name: /DriveWise Auto Insurance/ });
    await expect(drive).toBeVisible();
    await capture(page, mode + '-offers');
    await drive.click();
    await page.getByRole('button', { name: 'Duplicate and edit' }).click();
    await expect(page.getByLabel('Official guidelines')).toHaveValue('Only use verifiable quotes.');
    await page.getByLabel('Guideline set name').fill('DriveWise guidelines');
    await page.getByLabel('Official guidelines').fill('Apply DriveWise rules only.');
    await page.getByRole('button', { name: 'Save changes' }).click();
    await expect.poll(() => submissions.length).toBe(2);
    expect(submissions[1]).toMatchObject({
      id: key,
      version: 'initial',
      newSet: { name: 'DriveWise guidelines', text: 'Apply DriveWise rules only.' },
    });
  });
}
test('publisher submits only against the selected second Auto offer', async ({ page }) => {
  const submissions = await setup(page, true);
  let selected: FormDataEntryValue | null = null;
  await page.route('**/api/client/kissterra/reviews', async (r) => {
    const req = r.request();
    const form = await new Response(req.postDataBuffer(), {
      headers: { 'content-type': req.headers()['content-type'] },
    }).formData();
    selected = form.get('vertical');
    return r.fulfill({ json: { job_id: '1', status: 'queued' } });
  });
  await page.setViewportSize({ width: 1920, height: 1080 });
  await page.goto('/client/uploads?surface=client');
  await expect(page.getByRole('button', { name: 'Offers', exact: true })).toHaveCount(0);
  await page.getByLabel('Offer', { exact: true }).click();
  await expect(page.getByRole('option', { name: 'QuoteScan' })).toBeVisible();
  await expect(page.getByRole('option', { name: 'DriveWise' })).toBeVisible();
  await capture(page, 'desktop-publisher');
  await page.keyboard.press('Escape');
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByLabel('Offer', { exact: true }).click();
  await capture(page, 'mobile-publisher');
  await page.getByRole('option', { name: 'DriveWise' }).click();
  await page.getByRole('button', { name: 'Ad copy', exact: true }).click();
  await page.getByLabel('Ad copy', { exact: true }).fill('Sample');
  await page.getByRole('button', { name: 'Submit for review', exact: true }).click();
  await expect.poll(() => selected).toBe(key);
  expect(submissions).toHaveLength(0);
});

test('a saved offer can receive a new named policy and a conflicting save leaves the draft intact', async ({
  page,
}) => {
  await setup(page);
  await page.goto('/client/offers?surface=client');
  await page.getByRole('button', { name: /QuoteScan Auto Insurance/ }).click();
  await page.locator('#offer-guideline').click();
  await page.getByRole('option', { name: 'Create new guidelines' }).click();
  await page.getByLabel('Guideline set name').fill('New Auto guidelines');
  await page.getByLabel('Official guidelines').fill('Check every price against the source.');
  let request;
  await page.route('**/api/client/kissterra/offers', (r) => {
    request = r.request().postDataJSON();
    return r.fulfill({ status: 409, json: { detail: 'That guideline name is already in use.' } });
  });
  await page.getByRole('button', { name: 'Assign guidelines' }).click();
  await expect(page.getByRole('alert')).toContainText('already in use');
  await expect(page.getByLabel('Official guidelines')).toHaveValue('Check every price against the source.');
  expect(request).toMatchObject({
    id: 'offer:kissterra',
    version: 'initial',
    categoryId: 'auto-insurance',
    newSet: { name: 'New Auto guidelines', text: 'Check every price against the source.' },
  });
});

test('a paused offer cannot silently redirect a publisher draft', async ({ page }) => {
  await page.clock.install();
  await setup(page, true);
  await page.goto('/client/uploads?surface=client');
  await page.getByLabel('Offer', { exact: true }).click();
  await page.getByRole('option', { name: 'DriveWise' }).click();
  await page.getByRole('button', { name: 'Ad copy', exact: true }).click();
  await expect(page.getByLabel('Offer', { exact: true })).toContainText('DriveWise');
  await page.getByLabel('Ad copy', { exact: true }).fill('Existing draft');
  await page.route('**/api/client/kissterra/verticals', (r) =>
    r.fulfill({ json: [{ verticalId: 'auto-insurance', name: 'QuoteScan' }] }),
  );
  await page.clock.fastForward(31000);
  await expect(page.getByText(/selected offer is no longer available/)).toBeVisible();
  await expect(page.getByRole('button', { name: 'Submit for review', exact: true })).toBeDisabled();
  await expect(page.getByLabel('Ad copy', { exact: true })).toHaveValue('Existing draft');
  await page.getByLabel('Offer', { exact: true }).click();
  await page.getByRole('option', { name: 'QuoteScan' }).click();
  await expect(page.getByRole('button', { name: 'Submit for review', exact: true })).toBeEnabled();
});

test('the agency portal does not advertise or open offer management', async ({ page }) => {
  await page.route('**/api/client/session', (r) =>
    r.fulfill({
      json: {
        role: 'client',
        username: 'agency-fixture',
        portals: [{ client_id: 'rezono', display_name: 'Rezono' }],
      },
    }),
  );
  const requests: string[] = [];
  await page.route('**/api/client/rezono/**', (r) => {
    requests.push(r.request().url());
    return r.fulfill({ json: [] });
  });
  await page.goto('/client/offers?surface=client');
  await expect(page.getByText('Only advertisers can manage offers.')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Offers', exact: true })).toHaveCount(0);
  expect(requests.filter((url) => url.endsWith('/offers'))).toHaveLength(0);
});

for (const mode of ['desktop', 'collapsed', 'mobile']) {
  test('publisher can submit the same creative to two Auto offers · ' + mode, async ({ page }) => {
    await page.setViewportSize(mode === 'mobile' ? {width:390,height:844} : {width:1920,height:1080});
    await setup(page, true);
    const sent: FormData[] = [];
    await page.route('**/api/client/kissterra/reviews', async r => {
      const req = r.request();
      sent.push(await new Response(req.postDataBuffer(), {
        headers: { 'content-type': req.headers()['content-type'] },
      }).formData());
      return r.fulfill({json:{checks:['auto-insurance',key].map((id,i) => ({id,review:{job_id:String(i+1)}}))}});
    });
    await page.goto('/client/uploads?surface=client');
    if (mode === 'collapsed') await page.getByRole('button',{name:'Collapse navigation'}).click();
    await page.getByRole('button',{name:'Select multiple offers'}).click();
    for (const name of ['QuoteScan','DriveWise']) await page.getByRole('checkbox',{name}).check();
    await page.getByRole('button',{name:'Ad copy', exact:true}).click();
    await page.getByLabel('Ad copy',{exact:true}).fill('Compare auto insurance quotes online.');
    await capture(page,'compare-publisher-'+mode);
    await page.getByRole('button',{name:'Submit to 2 offers'}).click();
    await expect(page.getByText(/2 of 2 submitted/)).toBeVisible();
    expect(sent.length).toBe(1);
    expect(JSON.parse(String(sent[0].get('offer_checks')))).toEqual([{id:'auto-insurance'},{id:key}]);
    expect(sent[0].has('vertical')).toBe(false);
  });
}

for (const mode of ['desktop', 'collapsed', 'mobile']) {
  test('Digital Nudge uploads once for three advertisers · ' + mode, async ({ page }) => {
    await page.setViewportSize(mode === 'mobile' ? {width:390,height:844} : {width:1920,height:1080});
    const accounts = [
      ['acp','Digital Nudge','Auto Coverage Pro','Home Coverage Pro'],
      ['kissterra','Kissterra','QuoteScan','Kissterra Home'],
      ['lead-economy','Lead Economy','Coverage Professor','Lead Economy Home'],
      ['smart-financial','Smart Financial','SmartFinancial','Smart Financial Home'],
    ];
    const sent: FormData[] = [];
    const selected = accounts.slice(1);
    const checks = selected.map(([client_id], index) => ({
      id: 'auto-insurance', client_id, review: {job_id:String(index+1).repeat(32)},
    }));
    await page.route('**/api/client/session', r => r.fulfill({json:{
      role:'publisher', username:'publisher-fixture', publisher_name:'Digital Nudge',
      portals:accounts.map(([client_id,display_name]) => ({client_id,display_name})),
      publisher_ids:Object.fromEntries(accounts.map(([id])=>[id, 'digital-nudge-'+id])),
    }}));
    await page.route('**/api/client/*/activity', r => r.fulfill({json:{}}));
    await page.route('**/api/client/*/reviews',async r => {
      const req = r.request();
      sent.push(await new Response(req.postDataBuffer(),{
        headers:{'content-type':req.headers()['content-type']},
      }).formData());
      expect(req.url()).toContain('/client/kissterra/reviews');
      return r.fulfill({json:{checks}});
    });
    for (const [id,,auto,home] of accounts) {
      await page.route('**/api/client/'+id+'/verticals', r=>r.fulfill({json:[
        {verticalId:'auto-insurance',name:auto},{verticalId:'home-insurance',name:home},
      ]}));
      const i = checks.findIndex(c => c.client_id === id);
      await page.route('**/api/client/'+id+'/submissions', r=>r.fulfill({json:i < 0 || !sent.length ? [] : [{
        vertical:'auto-insurance', fileName:'summer-rates.png', status:'complete', result:['green','yellow','red'][i],
        message:'Review complete', progress:100, released:false, jobId:checks[i].review.job_id, createdAt:100-i,
      }]}));
    }
    await page.goto('/client/uploads?surface=client');
    if (mode === 'collapsed') await page.getByRole('button',{name:'Collapse navigation'}).click();
    await page.getByLabel('Creative files',{exact:true}).setInputFiles({
      name:'summer-rates.png',mimeType:'image/png',buffer:Buffer.from('sample content'),
    });
    await page.getByRole('button',{name:'Select multiple offers'}).click();
    for (const [,,offer] of selected) await page.getByRole('checkbox',{name:offer,exact:true}).check();
    const submit = page.getByRole('button',{name:'Submit to 3 offers'});
    await expect(submit).toBeEnabled();
    if (mode === 'mobile') await page.getByText('Offers · 3 of 10').evaluate(el=>{
      el.scrollIntoView({block:'start'});
      window.scrollBy(0,-80);
    });
    await capture(page,'cross-pick-'+mode);
    await submit.click();
    await expect(page.getByText(/3 of 3 submitted/)).toBeVisible();
    expect(sent.length).toEqual(1);
    expect(sent[0].getAll('creative')).toHaveLength(1);
    expect(JSON.parse(String(sent[0].get('offer_checks')))).toEqual(checks.map(({client_id,id})=>({client_id,id})));
    for (const [i,check] of checks.entries()) {
      const link = page.locator('a[href="/client/'+check.client_id+'/reviews/'+check.review.job_id+'"]');
      await expect(link).toBeVisible();
      await expect(page.getByText(selected[i][1]+' · '+selected[i][2],{exact:true})).toBeVisible();
    }
    await expect(page.getByText('Private',{exact:true})).toHaveCount(3);
    await page.getByRole('heading',{name:'Your submissions · All advertisers'}).evaluate(el=>el.scrollIntoView({block:'start'}));
    await capture(page,'cross-results-'+mode);
    await page.reload();
    await expect(page.getByText('Offers · 0 of 10')).toBeVisible();
    await expect(page.getByRole('link',{name:'View review'})).toHaveCount(3);
    await page.getByRole('button',{name:'Single offer',exact:true}).click();
    await expect(page.getByRole('link',{name:'View review'})).toHaveCount(0);
  });
}

for (const mode of ['desktop','collapsed','mobile']) {
  test('admin can compare two Auto offers and keep the reports distinct · ' + mode, async ({ page }) => {
    await page.setViewportSize(mode === 'mobile' ? {width:390,height:844} : {width:1920,height:1080});
    const targets=[...published,added].map(o=>({
      id:o.id, name:o.name, company:'Kissterra',clientId:'kissterra',enabled:true,
      verticalId:o.managed ? key : o.categoryId, ...(o.managed ? {categoryId:o.categoryId} : {})
    }));
    await page.route('**/api/admin/session',r=>r.fulfill({json:{authorized:true,role:'owner',username:'fixture',can_manage_settings:true}}));
    await page.route('**/api/admin/review-destinations',r=>r.fulfill({json:targets}));
    await page.route('**/api/offers/catalog',r=>r.fulfill({json:{offers:[{
      offer_id:'kissterra',display_name:'Kissterra',enabled:true,configured:true,version:1,
    }]}}));
    await page.route('**/api/drive/options',r=>r.fulfill({json:{default_drive_id:'default',options:[]}}));
    await page.route('**/api/drive/browse?*',r=>r.fulfill({json:{current_folder:{folder_id:'root',name:'Fixture'},items:[],max_selection:300}}));
    const sent: FormData[]=[];
    const jobs = ['offer:kissterra',key].map((id,i)=>({id,review:{
      job_id:'test-'+i, file_name:'Ad copy', status:'complete', progress:100, report_ready:true,
      message:'Complete', overall_status:i ? 'red' : 'green', offer_ids:['kissterra'], primary_offer_id:'kissterra'
    }}));
    await page.route('**/api/reviews/test-*',r=>r.fulfill({json:jobs[r.request().url().endsWith('0')?0:1].review}));
    await page.route('**/api/reviews',async r=>{
      const req=r.request();
      sent.push(await new Response(req.postDataBuffer(),{headers:{'content-type':req.headers()['content-type']}}).formData());
      await r.fulfill({json:{checks:jobs}});
    });
    await page.goto('/reviews/new?surface=admin');
    if(mode==='collapsed') await page.getByRole('button',{name:'Collapse navigation'}).click();
    await page.getByRole('button',{name:/DriveWise/}).click();
    await expect(page.getByRole('button',{name:/QuoteScan/})).toHaveAttribute('aria-pressed','true');
    await page.getByLabel('Ad copy / platform captions').fill('Compare auto insurance quotes online.');
    await page.evaluate(()=>window.scrollTo(0,0));
    await capture(page,'compare-admin-'+mode);
    await page.getByRole('button',{name:'Compare 2 offers'}).click();
    const progress=page.getByRole('table').filter({has:page.getByRole('columnheader',{name:'Progress'})});
    for (const name of ['DriveWise','QuoteScan']) await expect(progress.getByText(name,{exact:true})).toBeVisible();
    expect(sent).toHaveLength(1);
    expect(JSON.parse(String(sent[0].get('offer_checks')))).toEqual(jobs.map(({id})=>({id})));
    expect(sent[0].has('vertical')).toBe(false);
    await expect(progress.getByRole('row').filter({hasText:'QuoteScan'})).toContainText(/green/i);
    await expect(progress.getByRole('row').filter({hasText:'DriveWise'})).toContainText(/red/i);
    await page.evaluate(()=>window.scrollTo(0,document.documentElement.scrollHeight));
    await capture(page,'compare-results-'+mode);
  });
}
