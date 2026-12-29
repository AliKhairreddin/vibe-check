"""Complete offer cutover in a disposable database, including API and portal scope."""
import os
from pathlib import Path
import subprocess
import sys
from urllib.parse import urlsplit

import pytest
from fastapi import HTTPException

from app import advertiser_verticals
from app.review_pipeline import storage
from app.review_pipeline.policy_seeds import seeded_offer_inputs
from app.review_pipeline.models import ReviewRequestMeta
from app.review_pipeline.vertical_policy import select_review_policies
from app.review_pipeline.policy_comparison import compare


def test_offer_migration():
    assert os.environ.get('CONVEX_DEPLOYMENT') == 'anonymous:anonymous-agent'
    assert urlsplit(storage.CONVEX_URL).hostname == '127.0.0.1'
    call = storage._convex_call
    for code, item in seeded_offer_inputs().items():
        call('mutation','offers:upsert',dict(offerId=code,displayName=item.display_name,
            officialGuidelines=item.official_guidelines,enabled=True,isDefault=False,internalOverrides=[
                dict(overrideId=r.override_id, **r.model_dump(exclude={'override_id'})) for r in item.internal_overrides]))
        if code != 'acp':
            for vertical in ['auto-insurance', 'home-insurance']:
                call('mutation','verticals:save',dict(clientId=code,offerId=code,verticalId=vertical,name=vertical,
                    enabled=True,includeDefault=True,officialGuidelines=vertical,internalOverrides=[],expectedVersion=0))
    call('mutation','workspaces:setupDigitalNudge',{})
    for name in ['initialize', 'initializeLibrary', 'splitCoverage']:
        subprocess.check_call(['./node_modules/.bin/convex','run','directory:'+name,'{}'])
    before = ReviewRequestMeta(offer_profiles=storage.resolve_review_offer_snapshot()[0])
    script = str(Path(__file__).resolve().parents[2] / 'scripts' / 'migrate-review-offers.py')
    subprocess.check_call([sys.executable, script, '--activate'])
    after = ReviewRequestMeta(offer_profiles=storage.resolve_review_offer_snapshot()[0])
    assert len(select_review_policies(before,'HOME.jpg').offer_profiles) == 4
    home = select_review_policies(after,'HOME.jpg')
    assert set(home.offer_ids) == {'acp','kissterra','lead-economy','smart-financial'}
    hcp = next(p for p in home.offer_profiles if p.offer_id == 'acp')
    assert hcp.display_name == 'Home Coverage Pro'
    assert 'house-fire' in str(hcp) and 'car-crash' not in str(hcp)
    auto = select_review_policies(after, 'AUTO.jpg')
    assert len(auto.offer_profiles) == 4
    acp = next(p for p in auto.offer_profiles if p.offer_id == 'acp')
    assert 'house-fire' not in str(acp) and 'car-crash' in str(acp)
    for code,name in [('kissterra','Kissterra Home'),('lead-economy','Lead Economy Home'),('smart-financial','Smart Financial Home')]:
        prof = advertiser_verticals.review_snapshot({'offerId':code,'clientId':code},'home-insurance')[0][0][0]
        assert prof.display_name == name and prof.official_guidelines == next(p.official_guidelines for p in home.offer_profiles if p.offer_id == code)
        assert [r['verticalId'] for r in call('query','verticals:list',dict(clientId=code,publisher=True))]==['auto-insurance','home-insurance']
    renamed = next(r for r in call('query','directory:list',{})['entries'] if r['entry']['id']=='home:kissterra')
    call('mutation','directory:save',{**renamed,'entry':{**renamed['entry'],'name':'New home name'}})
    labels = call('query','verticals:list',dict(clientId='kissterra',publisher=True,portal=True))
    assert [r['name'] for r in labels] == ['QuoteScan','New home name']
    assert next(p for p in home.offer_profiles if p.offer_id == 'kissterra').display_name == 'Kissterra Home'
    assert next(p for p in select_review_policies(after.model_copy(update={'api_partner_id':'test'}), 'HOME.jpg').offer_profiles if p.offer_id == 'kissterra').display_name == 'Kissterra'
    snapshot,_ = advertiser_verticals.review_snapshot({'offerId':'acp','clientId':'acp'},'home-insurance')
    assert snapshot[0][0].official_guidelines == hcp.official_guidelines
    row = next(r for r in call('query','directory:list',{})['entries'] if r['entry']['id']=='guideline:hcp:home-insurance')
    old = call('query','directory:guideline',dict(id=row['entry']['id'],revision=1))
    call('mutation','directory:save',{**row,'policy':{**old['policy'],'officialGuidelines':'Replacement Home policy'},
        'expectedOfferIds':['directory:hcp']})
    def release(revision):
        request = dict(id='directory:hcp',revision=revision)
        data = call('query','migration:details',request)
        return dict(item=dict(**request, stamp=data['summary']['stamp'], comparison=compare(data['inputs'])))
    assert 'Replacement' not in str(select_review_policies(after,'HOME.jpg'))
    item = release(2)
    call('mutation','migration:release',item)
    with pytest.raises(RuntimeError,match='Comparison expired'):
        call('mutation','migration:release',item)
    assert 'Replacement' in str(advertiser_verticals.review_snapshot({'offerId':'acp','clientId':'acp'},'home-insurance'))
    assert 'Replacement' not in str(select_review_policies(after,'HOME.jpg'))
    call('mutation','migration:release',release(1))
    assert 'Replacement' not in str(advertiser_verticals.review_snapshot({'offerId':'acp','clientId':'acp'},'home-insurance'))

    # A pause affects one offer, including partner submissions, never the other
    # product or a previously accepted snapshot.
    call('mutation','verticals:save',dict(clientId='kissterra',offerId='kissterra',verticalId='home-insurance',
        name='Home Insurance',enabled=False,includeDefault=True,officialGuidelines='Home',internalOverrides=[],expectedVersion=1))
    labels=call('query','verticals:list',dict(clientId='kissterra',publisher=True,portal=True))
    assert [r['name'] for r in labels] == ['QuoteScan']
    current=next(p for p in storage.resolve_review_offer_snapshot()[0] if p.offer_id=='kissterra')
    with pytest.raises(HTTPException,match='New home name is paused'):
        select_review_policies(ReviewRequestMeta(offer_profiles=[current],api_partner_id='partner'),'HOME.jpg')
    assert select_review_policies(after,'HOME.jpg').offer_ids == home.offer_ids
    assert next(r for r in call('query','migration:overview',{}) if r['id']=='home:kissterra')['stale']

    check_self_service_offers(call)


def check_self_service_offers(call):
    from types import SimpleNamespace
    from app.main import partner_review_meta, review_meta
    from app.review_pipeline.verification import policy_for
    from app.review_pipeline.jobs import build_review_evidence

    def catalog(code='kissterra'):
        return call('query', 'workspaceOffers:list', dict(clientId=code))

    before = catalog()
    base = next(g for g in before['guidelines'] if g['categoryId'] == 'auto-insurance')
    def save(**changes):
        data = dict(clientId='kissterra', actor='test', categoryId='auto-insurance', name='Another Auto',
                    status='active', approval='inherit', website='https://example.com')
        return call('mutation', 'workspaceOffers:save', {**data, **changes})

    def new(title, text):
        return dict(name=title, policy=dict(officialGuidelines=text, internalOverrides=[]))

    ref = {k:base[k] for k in ('id','revision')}
    a = save(selection=ref)['id']
    assert a.startswith('custom-offer-')
    original = advertiser_verticals.review_snapshot(dict(clientId='kissterra', offerId='kissterra'), 'auto-insurance')[0][0][0]
    def preview(key, publisher=None):
        ctx = dict(clientId='kissterra', offerId='kissterra')
        if publisher:
            ctx['publisherId'] = publisher
        return advertiser_verticals.review_snapshot(ctx,key)[0][0][0]

    assert preview(a).official_guidelines == original.official_guidelines
    b = save(name='Another Auto 2', newSet=new('Distinct auto rules','Only use these rules.'), approval='manual')['id']
    assert a != b
    assert preview(b).official_guidelines == 'Only use these rules.'
    assert preview(b).review_category == 'auto-insurance'
    assert build_review_evidence('copy_only', ReviewRequestMeta(vertical=b), '', [], {}, [], [], None, '', preview(b))['offer']['vertical']=='auto-insurance'
    release = call('query','verticals:reviewPolicy',dict(clientId='kissterra',offerId='kissterra',verticalId=b))
    assert policy_for(release)['guidelines'] == 'Only use these rules.'
    admin=review_meta('', '', '', '', '', 1, False, '', '', ['kissterra'],destination=b)
    assert admin.offer_profiles[0].official_guidelines == 'Only use these rules.'
    def api(offer, allowed):
        principal=SimpleNamespace(allowed_offer_ids=allowed,partner_id='test',api_key_id='test')
        return partner_review_meta(principal,ad_copy='',policy_text='',notes='',manual_transcript='',
            frame_interval_seconds=1,scene_detection=False,external_id='',offer_name=offer)
    assert api(b,['kissterra']).vertical==b
    assert select_review_policies(api(b,['kissterra']),'HOME.jpg').offer_profiles[0].official_guidelines=='Only use these rules.'
    with pytest.raises(HTTPException, match='not permitted'):
        api(b,['acp'])
    assert select_review_policies(api('Kissterra',['kissterra']),'AUTO.jpg').offer_profiles[0].official_guidelines==original.official_guidelines
    assert all(not p.vertical_id.startswith('custom-offer-') for p in api('kissterra',[]).offer_profiles[0].vertical_policies)
    def options(publisher=None):
        return call('query','verticals:list',dict(clientId='kissterra',publisher=True,portal=True,
            **({'publisherId':publisher} if publisher else {})))
    assert [p['name'] for p in options()]==['QuoteScan','Another Auto','Another Auto 2']
    assert all(set(p)=={'name','verticalId'} for p in options())
    with pytest.raises(RuntimeError,match='Duplicate offer name'):
        save(selection=ref)
    with pytest.raises(RuntimeError,match='Guideline unavailable'):
        save(clientId='acp',selection=ref)
    with pytest.raises(RuntimeError,match='Guideline unavailable'):
        save(categoryId='home-insurance',selection=ref,name='Test home')
    with pytest.raises(RuntimeError,match='Invalid publishers'):
        save(publisherIds=['invalid'],selection=ref,name='Private')
    def current():
        return next(o for o in catalog()['offers'] if o['id']==b)
    first=current()
    assert first['approval']=='manual'
    member=before['publishers'][0]['id']
    save(id=b,version=first['version'],name='Second copy',publisherIds=[member],selection=ref)
    assert preview(b,member).official_guidelines==original.official_guidelines
    assert not any(row['verticalId']==b for row in options('foreign'))
    with pytest.raises(HTTPException,match='unavailable'):
        preview(b,'foreign')
    with pytest.raises(RuntimeError,match='Offer changed'):
        save(id=b,version=first['version'],name='Old')
    assert admin.offer_profiles[0].official_guidelines=='Only use these rules.'
    for state in ('paused','archived','active'):
        save(id=b,version=current()['version'],name='Second copy',status=state)
        assert current()['status']==state
        assert any(row['verticalId']==b for row in options()) == (state=='active')
        if state!='active':
            with pytest.raises(HTTPException,match='paused'):
                api(b,['kissterra'])
    assert preview(a).display_name=='Another Auto'
    assert not any(o['id']==b for o in catalog('acp')['offers'])
    assert any(d['id']==b and d['categoryId']=='auto-insurance' for d in call('query','migration:labels',{}))
    info=call('query','migration:details',dict(id=b,revision=ref['revision']))
    assert not info['summary']['stale'] and not info['summary']['reasons']
    assert compare(info['inputs'])['releaseConsistent']

    # Assigning back to a built-in offer must leave both sibling offers and partner IDs intact.
    canonical=next(o for o in catalog()['offers'] if o['id']=='offer:kissterra')
    source=next(g for g in catalog()['guidelines'] if g['name']=='Distinct auto rules')
    save(id=canonical['id'],version=canonical['version'],name=canonical['name'],website=canonical['website'],
         selection={k:source[k] for k in ('id','revision')})
    assert preview('auto-insurance').official_guidelines.endswith('Only use these rules.')
    assert preview(a).official_guidelines==original.official_guidelines
    assert api('kissterra',['kissterra']).primary_offer_id=='kissterra'
    assert select_review_policies(api('kissterra',['kissterra']),'AUTO.jpg').offer_profiles[0].official_guidelines==preview('auto-insurance').official_guidelines
    # A direct edit of the original policy is available as a versioned source, without exposing owner drafts.
    vertical=call('query','verticals:reviewPolicy',dict(clientId='kissterra',offerId='kissterra',verticalId='auto-insurance'))['policy']
    call('mutation','verticals:save',dict(clientId='kissterra',offerId='kissterra',verticalId='auto-insurance',
        name='Auto Insurance',enabled=True,includeDefault=False,officialGuidelines='Updated rules',internalOverrides=[],expectedVersion=vertical['version']))
    newer=next(g for g in catalog()['guidelines'] if g['id'].startswith('current:offer:kissterra:'))
    edited=next(o for o in catalog()['offers'] if o['id']=='offer:kissterra')
    assert (edited['guidelineId'],edited['guidelineRevision'])==(newer['id'],newer['revision'])
    current=call('query','workspaceOffers:read',dict(clientId='kissterra',selection={k:newer[k] for k in ('id','revision')}))
    assert current['officialGuidelines']==preview('auto-insurance').official_guidelines
    copied=save(name='Reuse latest',selection={k:newer[k] for k in ('id','revision')})
    assert preview(copied['id']).official_guidelines==preview('auto-insurance').official_guidelines
    # ACP remains the sole default under Digital Nudge. HCP must never inherit its text.
    acp=next(o for o in catalog('acp')['offers'] if o['id']=='offer:acp')
    homeBefore=advertiser_verticals.review_snapshot(dict(clientId='acp',offerId='acp'),'home-insurance')[0][0][0]
    save(clientId='acp', id=acp['id'],version=acp['version'],name=acp['name'],website=acp['website'],
         newSet=new('Updated ACP guidelines','Auto only.'))
    assert advertiser_verticals.review_snapshot(dict(clientId='acp',offerId='acp'),'auto-insurance')[0][0][0].official_guidelines=='Auto only.'
    assert homeBefore.official_guidelines==advertiser_verticals.review_snapshot(dict(clientId='acp',offerId='acp'),'home-insurance')[0][0][0].official_guidelines
