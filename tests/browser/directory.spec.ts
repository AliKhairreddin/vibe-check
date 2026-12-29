import { test, expect, type Page } from '@playwright/test';
import type { Directory, Entry } from '../../shared/directory';

const entries: Entry[] = [
  {kind: 'organization', id: 'co', name: 'Digital Nudge', contact: ''},
  {kind: 'organization', id: 'pub', name: 'Test Publisher', contact: ''},
  {kind: 'organization', id: 'client', name: 'Partner Insurance', contact: 'Example contact'},
  {kind: 'offer', id: 'offer:acp', name: 'Auto Coverage Pro', website: '', confirmed: true,
    vertical: 'Auto Insurance', organizationId: 'co', publisherIds: ['pub','co']},
  {kind: 'offer', id: 'offer:second', name: 'Second brand', website: '', confirmed: false,
    vertical: 'Auto Insurance', organizationId: 'client', publisherIds: ['co']},
  {kind: 'account', id: 'member', organizationId: 'pub'},
  {kind: 'integration', id: 'partner', organizationId: '', offerIds: ['offer:acp']},
];

async function openDirectory(page: Page, role = 'owner') {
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
  await page.route('**/api/admin/directory', async route => {
    const request = route.request();
    requests.push(request.method());
    if (request.method() === 'GET') return route.fulfill({json: data});
    const body = request.postDataJSON();
    const row = {entry: {...body.entry, id: body.entry.id || 'new'}, revision: body.revision + 1};
    data.entries = [...data.entries.filter(r => r.entry.id !== row.entry.id), row];
    return route.fulfill({json: row});
  });
  await page.goto('/organizations?surface=admin');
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
