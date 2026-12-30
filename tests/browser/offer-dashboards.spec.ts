import {expect, test, type Page} from '@playwright/test';

const companies = ['Digital Nudge','Kissterra','Lead Economy','Smart Financial'];
const clients = ['acp','kissterra','lead-economy','smart-financial'];
const names = ['Auto Coverage Pro','Home Coverage Pro','QuoteScan','Kissterra Home','Coverage Professor','Lead Economy Home','SmartFinancial','Smart Financial Home'];
const destinations = names.map((name,i) => {
  const index = Math.floor(i/2);
  const clientId = clients[index];
  return {clientId,company:companies[index],name,enabled:true,verticalId:i%2?'home-insurance':'auto-insurance',
    id:i%2?(index?'home:'+clientId:'directory:hcp'):'offer:'+clientId};
});

async function capture(page:Page,name:string) {
  await expect.poll(() => page.evaluate(()=>document.documentElement.scrollWidth)).toBeLessThanOrEqual(page.viewportSize()!.width);
  if (process.env.DIRECTORY_PREVIEW) await page.screenshot({path:'output/playwright/directory-'+name+'.png', animations:'disabled'});
}

async function layouts(page:Page,name:string) {
  if (process.env.DIRECTORY_PREVIEW && name.endsWith('-overview')) await page.waitForTimeout(1600);
  await capture(page,name+'-wide');
  await page.getByRole('button',{name:'Collapse navigation'}).click();
  await capture(page,name+'-collapsed');
  await page.setViewportSize({width:390,height:844});
  await capture(page,name+'-mobile');
  await page.getByRole('button',{name:'Open navigation'}).click();
  await expect(page.getByRole('button',{name:'Close navigation'}).first()).toBeVisible();
  await capture(page,name+'-nav');
  await page.keyboard.press('Escape');
}

test('Digital Nudge operations can compare Auto and Home totals and explicitly clear or combine selected offers',async ({page})=>{
  await page.setViewportSize({width:1920,height:1080});
  await page.route('**/api/admin/session',r=>r.fulfill({json:{role:'owner',username:'owner',authorized:true,can_manage_settings:true}}));
  await page.route('**/api/offers/catalog',r=>r.fulfill({json:{offers:clients.map((offer_id,i)=>({offer_id,display_name:companies[i],enabled:true,configured:true,is_default:i===0,version:6}))}}));
  await page.route('**/api/admin/review-destinations',r=>r.fulfill({json:destinations}));
  const requests:string[]=[];
  await page.route('**/api/reviews/stats?*',r=>{
    requests.push(r.request().url());
    return r.fulfill({json:{offer_id:'all',offer_ids:clients,vertical:'all',total_reviews:120,completed_reviews:120,
      creative_reviews:100,copy_only_reviews:20,in_progress_reviews:0,failed_reviews:0,accepted_overrides:2,
      client_overrides:4,outcomes:{green:94,yellow:21,red:5}}});
  });
  await page.route('**/api/reviews?*',r=>r.fulfill({json:['Home coverage comparison','Compare auto quotes'].map((file_name,i)=>({
    job_id:'sample'+i,created_at:Date.now()-86400000,file_name,status:'complete',report_ready:true,has_creative:false,
    released_offer_ids:clients,offer_ids:clients,vertical:i?'auto-insurance':'home-insurance',
    offer_outcomes:clients.map((offer_id,j)=>({offer_id,offer_name:companies[j],evaluation_state:'evaluated',overall_status:j===2?'yellow':'green'}))}))}));
  await page.goto('/publisher?surface=admin');
  await expect(page.getByText('Kissterra Home',{exact:true})).toBeVisible();
  await layouts(page,'operations');
  await page.getByRole('button',{name:'All offers'}).click();
  await page.getByText('QuoteScan',{exact:true}).first().click();
  await page.getByText('Smart Financial Home',{exact:true}).first().click();
  await expect.poll(()=>requests.some(s=>s.includes('offer_ids=smart-financial&vertical=home-insurance'))).toBe(true);
  expect(requests.some(s=>s.includes('offer_ids=kissterra&vertical=auto-insurance'))).toBe(true);
  await page.setViewportSize({width:1920,height:1080});
  await page.route('**/api/drive/options',r=>r.fulfill({json:{default_drive_id:'default',options:[]}}));
  await page.route('**/api/drive/browse?*',r=>r.fulfill({json:{current_folder:{folder_id:'root',name:'Drive'},items:[],max_selection:300}}));
  await page.goto('/reviews/new?surface=admin');
  await expect(page.getByRole('button',{name:'This computer'})).toBeVisible();
  const expand=page.getByRole('button',{name:'Expand navigation'});
  if (await expand.isVisible()) await expand.click();
  await page.getByRole('button',{name:'This computer'}).click();
  await page.getByRole('button',{name:/Include Home Coverage Pro/}).click();
  await page.getByRole('button',{name:/Include Kissterra Home/}).click();
  await expect(page.getByRole('button',{name:/Exclude .* in this review/})).toHaveCount(6);
  await page.getByRole('button',{name:'Clear offers'}).click();
  await page.getByRole('button',{name:/Include Home Coverage Pro/}).click();
  await page.getByRole('button',{name:/Include Kissterra Home/}).click();
  await expect(page.getByRole('button',{name:/Exclude .* in this review/})).toHaveCount(2);
  await expect(page.getByRole('button',{name:/Include Auto Coverage Pro/})).toBeVisible();
  await layouts(page,'new-review');
});

for (const publisher of [false,true]) {
  test('dashboard performance and navigation show '+(publisher?'publisher':'advertiser')+' offer names',async({page})=>{
    await page.setViewportSize({width:1920,height:1080});
    await page.route('**/api/client/session',r=>r.fulfill({json:{role:publisher?'publisher':'client',username:'fixture',publisher_name:'Digital Nudge',
      portals:[{client_id:'kissterra',display_name:'Kissterra'},...(publisher?[{client_id:'acp',display_name:'Digital Nudge'}]:[])]}}));
    await page.route('**/api/client/*/activity',r=>r.fulfill({json:{}}));
    await page.route('**/api/client/kissterra/verticals',r=>r.fulfill({json:destinations.filter(d=>d.clientId==='kissterra').map(d=>({
      verticalId:d.verticalId,name:publisher?d.name:d.verticalId==='auto-insurance'?'Auto Insurance':'Home Insurance',
      ...(!publisher?{offerName:d.name,enabled:true,includeDefault:true,officialGuidelines:'Sample guidelines',version:1,internalOverrides:[]}:{}),
    }))}));
    await page.route('**/api/client/kissterra/publishers',r=>r.fulfill({json:[{name:'Digital Nudge',publisherId:'dn',status:'active'}]}));
    await page.route('**/api/client/kissterra/reviews?*',r=>r.fulfill({json:{reviews:[],recent:[],
      summary:{total:120,pending:12,approved:92,disapproved:16,overrides:4,batches:8,status:{green:96,yellow:18,red:6}},
      verticals:{'auto-insurance':{green:72,yellow:12,red:4},'home-insurance':{green:24,yellow:6,red:2}}}}));
    await page.goto('/client?surface=client');
    await expect(page.getByRole('link',{name:/Kissterra Home/})).toBeVisible();
    await expect(page.getByRole('link',{name:/QuoteScan/})).toBeVisible();
    await layouts(page,publisher?'publisher-overview':'advertiser-overview');
  });
}
