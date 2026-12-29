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
