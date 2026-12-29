import { test, expect, type Page } from '@playwright/test';
import type { Directory, Entry, GuidelineVersion } from '../../shared/directory';

const entries: Entry[] = [
  {kind: 'organization', id: 'co', name: 'Digital Nudge', contact: ''},
  {kind: 'organization', id: 'pub', name: 'Test Publisher', contact: ''},
  {kind: 'organization', id: 'client', name: 'Partner Insurance', contact: 'Example contact'},
  {kind: 'organization', id: 'rez', name: 'Rezono', contact: '', agency: true, agencyPublisherIds: ['co']},
  {kind: 'guideline', id: 'rules', name: 'Agency standards', organizationId: 'rez'},
  {kind: 'guideline', id: 'add', name: 'Auto supplement', organizationId: 'rez'},
  {kind: 'guideline', id: 'base', name: 'General requirements', organizationId: 'co'},
  {kind: 'offer', id: 'directory:hcp', name: 'Home Coverage Pro', website: '', confirmed: true,
    vertical: 'Home Insurance', organizationId: 'co', publisherIds: []},
  {kind: 'offer', id: 'offer:acp', name: 'Auto Coverage Pro', website: '', confirmed: true,
    vertical: 'Auto Insurance', organizationId: 'co', publisherIds: ['pub','co']},
  {kind: 'offer', id: 'offer:second', name: 'Second brand', website: '', confirmed: false,
    vertical: 'Auto Insurance', organizationId: 'client', publisherIds: ['co']},
  {kind: 'account', id: 'member', organizationId: 'pub'},
  {kind: 'integration', id: 'partner', organizationId: '', offerIds: ['offer:acp']},
];

async function openDirectory(page: Page, role = 'owner', preview = false) {
  const data: Directory = {
    entries: entries.map(entry => ({entry, revision: 1})),
    liveOffers: [{id: 'offer:acp', code: 'acp', name: 'ACP', enabled: true},
      {id: 'offer:second', code: 'second', name: 'Partner Insurance', enabled: true}],
    accounts: [{id: 'member', name: 'Test Publisher', role: 'Publisher', offerId: 'offer:acp', status: 'active', access: 'publisher login'}],
    integrations: [{id: 'partner', name: 'Partner API', status: 'active', testing: false,
      activeKeys: 1, scopes: ['reviews:read'], shared: ['acp'], allowed: ['acp']}],
  };
  await page.route('**/api/admin/session', route => route.fulfill({json: {authorized: true, role, username: 'fixture'}}));
  const requests: string[] = [];
  const versions = new Map<string, GuidelineVersion>();
  if (preview) {
    data.entries = data.entries.filter(r => !['rules','add'].includes(r.entry.id));
    const home = 'guideline:hcp:home-insurance';
    data.entries.push({entry:{kind:'guideline',id:home,name:'HCP Guidelines',organizationId:'co'},revision:1});
    for (const r of data.entries) {
      if (r.entry.kind === 'offer' && r.entry.organizationId === 'co') {
        r.entry = {...r.entry, guidelineId:r.entry.id === 'offer:acp' ? 'base' : home};
      }
      if (r.entry.kind === 'guideline') versions.set(r.entry.id + '-1', {name:r.entry.name,revision:1,updatedAt:1000,
        policy:{officialGuidelines:'Private rules for ' + r.entry.name,internalOverrides:[]}});
    }
  }
  await page.route('**/api/admin/directory/guideline?*', route => {
    const q = new URL(route.request().url()).searchParams;
    const result = versions.get(q.get('id') + '-' + q.get('revision'));
    return result ? route.fulfill({json: result}) : route.fulfill({status: 404});
  });
  await page.route('**/api/admin/directory', async route => {
    const request = route.request();
    requests.push(request.method());
    if (request.method() === 'GET') return route.fulfill({json: data});
    const body = request.postDataJSON();
    const row = {entry: {...body.entry, id: body.entry.id || 'new'}, revision: body.revision + 1};
    if (body.policy) versions.set(row.entry.id + '-' + row.revision,
      {name: row.entry.name, policy: body.policy, revision: row.revision, updatedAt: Date.now()});
    for (const change of body.assignmentChanges ?? []) {
      const current = data.entries.find(r => r.entry.id === change.id)!;
      if (current.entry.kind === 'offer') {
        current.entry = {...current.entry, guidelineId: change.assign ? row.entry.id : ''};
        current.revision++;
      }
    }
    data.entries = [...data.entries.filter(r => r.entry.id !== row.entry.id), row];
    return route.fulfill({json: row});
  });
  await page.goto(preview ? '/organizations?preview=portals' : '/organizations?surface=admin');
  return {data, requests};
}

async function contained(page: Page) {
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(page.viewportSize()!.width);
}

async function capture(page: Page, name: string) {
  await contained(page);
  if (process.env.DIRECTORY_PREVIEW) await page.screenshot({animations: 'disabled', path: 'output/playwright/directory-' + name + '.png'});
}

test('directory changes labels and relationships while keeping live identifiers visible', async ({page}) => {
  await page.setViewportSize({width: 1920, height: 1020});
  const {data} = await openDirectory(page);
  const dialog = page.getByRole('dialog');
  await expect(page.getByRole('button', {name: 'Digital Nudge'})).toBeVisible();
  await capture(page, 'wide');
  await page.getByRole('button', {name: 'Collapse navigation'}).click();
  await expect(page.getByRole('button', {name: 'Expand navigation'})).toBeVisible();
  await capture(page, 'collapsed');
  await page.getByRole('button', {name: 'Digital Nudge'}).click();
  await dialog.getByRole('button', {name: /Auto Coverage Pro/}).first().click();
  await dialog.getByLabel('Name', {exact: true}).fill('A corrected name');
  await dialog.getByRole('checkbox', {name: 'Test Publisher'}).uncheck();
  await dialog.getByLabel('Organization', {exact: true}).click();
  await page.getByRole('option', {name: 'Partner Insurance'}).click();
  await capture(page, 'editing');
  await dialog.getByRole('button', {name: 'Save to directory'}).click();
  await expect(dialog).toBeHidden();
  await page.getByRole('button', {name: /^Offers/}).click();
  await expect(page.getByRole('row').filter({hasText: 'A corrected name'})).toContainText('Live · ACP');
  expect(data.entries.find(row => row.entry.id === 'offer:acp')?.entry).toMatchObject({publisherIds: ['co'], organizationId: 'client'});
  await page.getByRole('button', {name: /^API integrations/}).click();
  await page.getByRole('button', {name: 'Partner API'}).click();
  await expect(dialog).toContainText('Shared history · acp');
  await dialog.getByRole('checkbox', {name: /Second brand/}).check();
  await dialog.getByRole('button', {name: 'Save to directory'}).click();
  await expect(dialog).toBeHidden();
  await expect(page.getByRole('row').filter({hasText: 'Partner API'})).toContainText('Second brand');
});

test('mobile navigation and directory-only draft creation', async ({page}) => {
  await page.setViewportSize({width: 375, height: 812});
  await openDirectory(page);
  await expect(page.getByRole('button', {name: 'Digital Nudge'})).toBeVisible();
  await capture(page, 'mobile');
  await page.getByRole('button', {name: 'Open navigation'}).click();
  await expect(page.getByRole('link', {name: 'Organizations'})).toBeVisible();
  await capture(page, 'mobile-nav');
  await page.getByRole('link', {name: 'Organizations'}).click();
  await page.getByLabel('Directory section', {exact: true}).click();
  await page.getByRole('option', {name: /^Offers/}).click();
  await page.getByRole('button', {name: 'New offer'}).click();
  await page.getByLabel('Name', {exact: true}).fill('New home product');
  await page.getByLabel('Vertical', {exact: true}).fill('Home Insurance');
  await page.getByRole('checkbox', {name: 'Test Publisher'}).check();
  await capture(page, 'mobile-edit');
  await page.getByRole('button', {name: 'Save to directory'}).click();
  await expect(page.getByRole('row').filter({hasText: 'New home product'})).toContainText('Directory only');
  await contained(page);
});

test('employee cannot load or navigate to the directory', async ({page}) => {
  const {requests} = await openDirectory(page, 'employee');
  await expect(page.getByText('Only the platform owner can open the directory.')).toBeVisible();
  await expect(page.getByRole('link', {name: 'Organizations'})).toHaveCount(0);
  expect(requests).toEqual([]);
});

test('an owner can link an account to a newly recorded organization and see the reverse link', async ({page}) => {
  await openDirectory(page);
  const panel = page.getByRole('dialog');
  await page.getByRole('button', {name: 'New organization'}).click();
  await panel.getByLabel('Name', {exact:true}).fill('Test Group');
  await panel.getByLabel('Contact name').fill('Sample contact');
  await panel.getByRole('button', {name: 'Save to directory'}).click();
  await expect(panel).toBeHidden();
  await page.getByRole('button', {name: /^Portal accounts/}).click();
  await page.getByRole('button', {name: 'Test Publisher'}).click();
  await panel.getByLabel('Organization', {exact: true}).click();
  await page.getByRole('option', {name:'Test Group'}).click();
  await panel.getByRole('button', {name: 'Save to directory'}).click();
  await expect(panel).toBeHidden();
  await page.reload();
  await page.getByRole('button', {name:'Test Group'}).click();
  await expect(panel.getByRole('button', {name:/Test Publisher/})).toContainText('Publisher · ACP · active');
});

test('owner can create, reuse, rename and inspect a version of a guideline set', async ({page}) => {
  await page.setViewportSize({width: 1920, height: 1080});
  const {data} = await openDirectory(page);
  const panel = page.getByRole('dialog');
  await page.getByRole('button', {name: /^Offers/}).click();
  await page.getByRole('button', {name: 'Home Coverage Pro'}).click();
  await expect(panel).toContainText('Earlier Home reviews remain under ACP');
  await panel.getByRole('button', {name: 'New guideline set for this offer'}).click();
  await expect(panel.getByRole('checkbox', {name: /Home Coverage Pro/})).toBeChecked();
  await expect(panel.getByRole('checkbox', {name: /Second brand/})).toHaveCount(0);
  await panel.getByRole('checkbox', {name: /Auto Coverage Pro/}).check();
  await panel.getByLabel('Name', {exact:true}).fill('Disclosure standards');
  await panel.getByLabel('Official guidelines').fill('Include all required disclosures.');
  await panel.getByRole('button', {name:'Add rule'}).click();
  await panel.getByLabel('Rule title').fill('Required copy');
  await panel.getByLabel('Guidance').fill('Check for a visible disclaimer.');
  await capture(page, 'library');
  const save = panel.getByRole('button', {name:'Save to directory'});
  page.once('dialog', async dialog => {
    expect(dialog.message()).toContain('Home Coverage Pro');
    await dialog.accept();
  });
  await save.click();
  await expect(panel).toBeHidden();
  expect(data.entries.filter(({entry}) => entry.kind === 'offer' && entry.guidelineId === 'new')).toHaveLength(2);
  await page.getByRole('button', {name: /^Guidelines/}).click();
  await capture(page, 'sets');
  await page.getByRole('button', {name:'Disclosure standards'}).click();
  await expect(panel.getByLabel('Official guidelines')).toHaveValue('Include all required disclosures.');
  await panel.getByLabel('Name', {exact:true}).fill('Shared requirements');
  page.once('dialog', dialog => dialog.accept());
  await save.click();
  await page.getByRole('button', {name:'Shared requirements'}).click();
  await panel.getByLabel('Version history').selectOption('1');
  await expect(panel).toContainText('Disclosure standards');
  await panel.getByRole('button', {name:'Duplicate saved set'}).click();
  await expect(panel.getByLabel('Name', {exact:true})).toHaveValue('Shared requirements copy');
  await expect(panel.getByRole('checkbox', {name: /Home Coverage Pro/})).not.toBeChecked();
  await panel.getByRole('button', {name:'Cancel'}).click();
  await page.getByRole('button', {name: /^Offers/}).click();
  await page.getByRole('button', {name: 'Home Coverage Pro'}).click();
  await panel.getByLabel('Guideline set', {exact:true}).click();
  await expect(page.getByRole('option', {name:'Agency standards'})).toHaveCount(0);
  await page.getByRole('option', {name:'General requirements'}).click();
  await save.click();
  await expect(page.getByRole('row').filter({hasText: 'Home Coverage Pro'})).toContainText('General requirements');
});

test('an agency can preview general and category rules without creating an offer', async ({page}) => {
  await page.setViewportSize({width:375,height:812});
  const {data} = await openDirectory(page);
  const panel = page.getByRole('dialog');
  await page.getByRole('button', {name:'Rezono'}).click();
  await expect(panel.getByRole('checkbox', {name:/Agency/})).toBeChecked();
  await panel.getByLabel('Agency review guidelines').click();
  await page.getByRole('option', {name:'Agency standards'}).click();
  await panel.getByRole('button', {name:'Add category rules'}).click();
  await panel.getByLabel('Category 1', {exact:true}).fill('Auto Insurance');
  await panel.getByLabel('Additional guidelines 1').click();
  await page.getByRole('option', {name:'Auto supplement'}).click();
  await expect(panel).toContainText('Hold for a reviewer');
  await panel.getByLabel('Example submission').click();
  await page.getByRole('option', {name:/Example · Auto Coverage Pro/}).click();
  await expect(panel).toContainText('Agency standards + Auto supplement');
  await expect(panel.getByLabel('Preview destination')).toHaveCount(0);
  await capture(page, 'agency');
  await panel.getByRole('button', {name:'Save to directory'}).click();
  await expect(panel).toBeHidden();
  expect(data.entries.find(r => r.entry.id === 'rez')?.entry).toMatchObject({agency:true, generalGuidelineId:'rules'});
  await page.getByRole('button', {name:'Digital Nudge'}).click();
  await panel.getByLabel('Preview as publisher').click();
  await page.getByRole('option', {name:'Preview as Test Publisher'}).click();
  await expect(panel.getByLabel('Preview destination')).toHaveCount(0);
  await expect(panel).toContainText('Submit for Auto Coverage Pro approval');
  await panel.getByLabel('Company review guidelines').click();
  await page.getByRole('option', {name:'General requirements'}).click();
  await expect(panel.getByLabel('Preview destination')).toBeVisible();
  await panel.getByRole('checkbox', {name:'Accept general submissions only'}).check();
  await expect(panel.getByLabel('Preview destination')).toHaveCount(0);
  await expect(panel).toContainText('Approval covers this check only');
  await panel.getByRole('button', {name:'Save to directory'}).click();
  await expect(panel).toBeHidden();
  await page.getByLabel('Directory section', {exact:true}).click();
  await page.getByRole('option', {name:/^Guidelines/}).click();
  await page.getByRole('button', {name:'New guideline set'}).click();
  await capture(page, 'mobile-library');
});

test('portal preview isolates advertiser setup, publisher routing and agency decisions from all live writes', async ({page}) => {
  await page.setViewportSize({width:1920,height:1060});
  const network: string[] = [];
  page.on('request', request => {
    const path = new URL(request.url()).pathname;
    if (path.startsWith('/api/') && (request.method() !== 'GET' ||
      !['/api/admin/session','/api/admin/directory','/api/admin/directory/guideline'].includes(path))) network.push(path);
  });
  const {requests} = await openDirectory(page,'owner',true);
  const button = (name: string) => page.getByRole('button',{name,exact:true});
  const tabs = page.getByRole('group',{name:'Advertiser sections'});
  await expect(page.getByRole('heading',{name:'Portal preview'})).toBeVisible();
  await expect(page.getByText(/Confirm Home rates/)).toBeVisible();
  await capture(page,'preview-advertiser');
  await page.getByRole('button',{name:'Collapse navigation'}).click();
  await button('New offer').click();
  const editor = page.getByRole('dialog');
  await editor.getByLabel('Offer name').fill('Additional offer');
  await editor.getByLabel('Category').fill('Auto Insurance');
  await editor.getByLabel('Choose guideline set').click();
  await page.getByRole('option',{name:'General requirements'}).click();
  await editor.getByRole('checkbox',{name:'Test Publisher'}).check();
  await capture(page,'preview-edit');
  await button('Apply to preview').click();
  await expect(page.getByRole('heading',{name:'Additional offer'})).toBeVisible();
  await tabs.getByRole('button',{name:'Guidelines'}).click();
  await button('Edit').first().click();
  await expect(editor.getByLabel('Official guidelines')).toHaveValue('Private rules for General requirements');
  await editor.getByLabel('Guideline name').fill('Shared preview set');
  await button('Apply to preview').click();
  await button('Agency').click();
  await expect(button('New offer')).toHaveCount(0);
  await button('Try sample setup').click();
  await expect(page.getByText('General checks enabled in preview')).toBeVisible();
  await capture(page,'preview-agency');
  await button('Try as publisher').click();
  const submit = page.getByLabel('Submit to',{exact:true});
  await submit.click();
  await page.getByRole('option',{name:/Auto Coverage Pro/}).click();
  await page.getByRole('checkbox',{name:/Also request an agency check/}).check();
  await button('Use sample').click();
  await expect(page.getByText('Shared preview set')).toHaveCount(0);
  await expect(page.getByText(/Creative vertical/)).toHaveCount(0);
  await capture(page,'preview-publisher');
  await button('Simulate submission').click();
  await button('View Rezono review').click();
  await expect(page.getByText(/General agency standards · v1 \+ Auto claim checks · v1/)).toBeVisible();
  await expect(page.getByText(/Shared preview set/)).toHaveCount(0);
  await button('Simulate approval').click();
  await button('Publisher').click();
  await expect(page.getByText('Approved',{exact:true})).toBeVisible();
  await expect(page.getByText('In review',{exact:true})).toBeVisible();
  await submit.click();
  await page.getByRole('option',{name:/Agency check/}).click();
  await button('Use sample').click();
  await button('Simulate submission').click();
  await button('View Rezono review').click();
  await expect(page.getByText('Needs clarification')).toBeVisible();
  await button('Reset preview').click();
  await expect(button('Try sample setup')).toBeVisible();
  await button('Advertiser').click();
  await expect(page.getByRole('heading',{name:'Additional offer'})).toHaveCount(0);
  await page.getByRole('link',{name:'Exit preview'}).click();
  await expect(page.getByRole('heading',{name:'Directory'})).toBeAttached();
  expect(network).toEqual([]);
  expect(requests.every(r => r === 'GET')).toBe(true);
});

test('mobile publisher preview defaults to one offer and never sends files', async ({page}) => {
  await page.setViewportSize({width:375,height:812});
  await openDirectory(page,'owner',true);
  const button = (name: string) => page.getByRole('button',{name,exact:true});
  await expect(button('New offer')).toBeVisible();
  await capture(page,'phone-advertiser');
  await button('Open navigation').click();
  await capture(page,'phone-nav');
  await page.keyboard.press('Escape');
  await button('Publisher').click();
  await page.getByLabel('Preview organization').click();
  await page.getByRole('option',{name:'Test Publisher'}).click();
  await expect(page.getByLabel('Submit to',{exact:true})).toHaveCount(0);
  await expect(page.getByText('Auto Coverage Pro · Digital Nudge')).toBeVisible();
  await page.getByLabel('Choose a creative').setInputFiles({name:'Example.png',mimeType:'image/png',buffer:Buffer.from('sample')});
  await button('Simulate submission').click();
  await expect(page.getByText('Example.png')).toBeVisible();
  await capture(page,'phone-publisher');
  await button('View Digital Nudge review').click();
  await expect(page.getByText('From Test Publisher')).toBeVisible();
  await button('Agency').click();
  await button('Try sample setup').click();
  await capture(page,'phone-agency');
});

test('portal preview rejects employees even from the direct URL',async({page}) => {
  const {requests} = await openDirectory(page,'employee',true);
  await expect(page.getByText('Only the platform owner can open the directory.')).toBeVisible();
  expect(requests).toEqual([]);
});

test('company-only preview preserves offer assignments, while approval stays general', async ({page}) => {
  const {requests} = await openDirectory(page,'owner',true);
  const button = (name:string) => page.getByRole('button',{name,exact:true});
  await button('Submissions').click();
  await page.getByLabel('Company review guidelines').click();
  await page.getByRole('option',{name:'General requirements'}).click();
  await page.getByRole('checkbox',{name:'Accept general submissions only'}).check();
  await button('Publisher').click();
  await page.getByLabel('Preview organization').click();
  await page.getByRole('option',{name:'Test Publisher'}).click();
  await expect(page.getByText('Digital Nudge · General review')).toBeVisible();
  await expect(page.getByText('Auto Coverage Pro · Digital Nudge')).toHaveCount(0);
  await button('Headlines').click();
  await button('Use sample').click();
  await button('Simulate submission').click();
  await button('View Digital Nudge review').click();
  await expect(page.getByText('Company review · Preview only')).toBeVisible();
  await button('Simulate approval').click();
  await button('Publisher').click();
  await expect(page.getByText('Approved',{exact:true})).toBeVisible();
  await button('Reset preview').click();
  await expect(page.getByText('Auto Coverage Pro · Digital Nudge')).toBeVisible();
  await expect(page.getByText('Approved',{exact:true})).toHaveCount(0);
  await page.getByRole('link',{name:'Exit preview'}).click();
  await page.getByRole('link',{name:'Preview portals'}).click();
  await expect(page.getByRole('heading',{name:'Portal preview'})).toBeVisible();
  expect(requests.every(r => r === 'GET')).toBe(true);
});

test('review policies compares the exact version before publishing from the owner dashboard', async ({page}) => {
  await page.setViewportSize({width:1920,height:1000});
  const result = {status:'green',severity:[],advice:0};
  const comparison = {cases:[{name:'Disclosure',same:true,current:result,proposed:result}],changedRules:[],changedCriteria:[],
    rulesChanged:false,textChanged:true,releaseConsistent:true,sameReportFields:true,scopedBefore:true,scopedAfter:true};
  const names = ['Auto Coverage Pro','Home Coverage Pro','QuoteScan','Kissterra Home','Coverage Professor','Lead Economy Home','SmartFinancial','Smart Financial Home'];
  const rows = names.map((name,i) => ({name,company:['Digital Nudge','Kissterra','Lead Economy','Smart Financial'][Math.floor(i/2)],id:'offer-'+i,approval:i===2?'automatic':'manual',
    revision:2,latest:2,stamp:'marker',reasons:[],guideline:name+' guidelines',guidelineId:'set'+i,learning:{count:0},publishers:[],partners:[],
    history:[{sequence:1,revision:i===3?1:2,guidelineId:'set'+i,name,publishedAt:1,comparison}]}));
  await openDirectory(page);
  await page.route('**/api/admin/directory/migration',r=>r.fulfill({json:rows}));
  await page.route('**/api/admin/directory/migration/compare?*',r=>r.fulfill({json:{summary:rows[3],comparison,
    current:{text:'old rule',rules:[]},proposed:{text:'new rule',rules:[]}}}));
  let body;
  await page.route('**/api/admin/directory/migration/publish',r=>{
    body=r.request().postDataJSON();
    return r.fulfill({json:{published:1}});
  });
  await page.getByRole('link',{name:'Review policies'}).click();
  await expect(page.getByText('Draft ready')).toBeVisible();
  await capture(page,'policies');
  await page.getByRole('button',{name:'Collapse navigation'}).click();
  await capture(page,'policies-collapsed');
  await page.getByRole('button',{name:'Review Kissterra Home'}).click();
  const dialog=page.getByRole('dialog');
  await dialog.getByText('Read both policies').click();
  await expect(dialog).toContainText('new rule');
  await capture(page,'policies-compare');
  await page.setViewportSize({width:390,height:844});
  await capture(page,'policies-compare-mobile');
  await dialog.getByRole('button',{name:'Publish v2'}).click();
  expect(body).toBeUndefined();
  await dialog.getByRole('button',{name:'Confirm publication'}).click();
  await expect(page.getByText(/Published guidelines for/)).toBeVisible();
  expect(body).toEqual({id:'offer-3',revision:2,stamp:'marker'});
  await capture(page,'policies-mobile');
  await page.getByRole('button',{name:'Open navigation'}).click();
  await expect(page.getByRole('link',{name:'Organizations'})).toBeVisible();
  await capture(page,'policies-nav');
});
