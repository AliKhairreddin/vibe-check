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
    check_comparison(call, a, b)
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


def check_comparison(call, first, second):
    """Exercise partner admission and worker claims on the disposable database only."""
    import secrets
    from fastapi.testclient import TestClient
    from app.main import app
    from app.review_pipeline.partner_api import hash_api_token
    from app import comparisons
    assert urlsplit(storage.CONVEX_URL).hostname == '127.0.0.1'
    client = 'kissterra'
    publisher = 'digital-nudge-kissterra'
    call('mutation', 'workspaces:setupDigitalNudge', dict(inviteHash='local-only'))
    call('mutation', 'workspaces:acceptInvite', dict(inviteHash='local-only', passwordHash='fixture-only'))
    args = dict(clientId=client, publisherId=publisher)
    ids = ['a' * 32, 'b' * 32]
    checks = [dict(jobId=i, verticalId=t) for i,t in zip(ids, [first, second])]
    with pytest.raises(RuntimeError):
        call('mutation', 'workspaces:claimComparison', dict(**args, checks=[checks[0], dict(jobId=ids[1], verticalId='missing')]))
    assert not call('query', 'workspaces:getSubmission', dict(clientId=client, jobId=ids[0]))
    call('mutation', 'workspaces:claimComparison', dict(**args, checks=checks))
    for i in ids:
        assert call('query', 'workspaces:getSubmission', dict(clientId=client, jobId=i))['publisherId']==publisher
    # The admin can mix a canonical Auto, a second Auto, and a different advertiser's Home.
    plan = comparisons.prepare('[{"id":"offer:kissterra"},{"id":"'+second+'"},{"id":"directory:hcp"}]',
                               None, 'copy', '', '', '', '', 1, False)
    assert [meta.primary_offer_id for _,meta in plan] == ['kissterra','kissterra','acp']
    assert [meta.vertical for _,meta in plan] == ['auto-insurance',second,'home-insurance']
    assert len({meta.comparison_group for _,meta in plan})==1

    token = 'vc_live_' + secrets.token_hex(32)
    partner = 'partner_'+'a'*32
    call('mutation','apiPartners:upsert',dict(partnerId=partner,allowedOfferIds=[client],allowCustomPolicy=False,
        concurrentReviewLimit=4,description='Local comparison fixture',maxUploadMb=10,monthlyReviewLimit=4,
        name='Local test',retentionDays=30,status='active',unlimitedConcurrency=False,unlimitedReviews=False))
    call('mutation','apiPartners:issueKey',dict(name='Local test',partnerId=partner,keyId='key_'+'a'*32,
        prefix=token[:12],tokenHash=hash_api_token(token),scopes=['reviews:read','reviews:create','evidence:read']))
    http = TestClient(app, headers={'authorization':'Bearer '+token})
    offers = http.get('/api/v1/offers?expand=true').json()['data']
    assert {o['advertiser_id'] for o in offers}=={client}
    legacy = http.get('/api/v1/offers').json()['data']
    assert [o['offer_id'] for o in legacy]==[client]
    keys=['offer:kissterra',second]
    creative=dict(asset_id='one',creative_name='HOME.png',media_url='https://cdn.example.com/test.png')
    payload=dict(**creative,offer_ids=keys)
    def post(data, key='local-1'):
        return http.post('/api/v1/jobs',json=data,headers={'Idempotency-Key':key})
    for bad,status in [([second,second],422),([second,'directory:hcp'],403),([client,keys[0]],422)]:
        assert post(dict(**creative,offer_ids=bad)).status_code==status
    assert post(dict(**payload,offer_name=client)).status_code==422
    response=post(payload)
    assert response.status_code==202, response.text
    body=response.json()
    assert [r['offer_id'] for r in body['assets']]==keys
    assert len({r['review_id'] for r in body['assets']})==2
    assert len({r['result_url'] for r in body['assets']})==2
    assert post(payload).json()==body==http.get(body['status_url']).json()
    assert post(dict(**creative,offer_ids=[first,second])).status_code==409
    assert post(dict(offer_ids=[first,second],creatives=[creative,dict(creative,asset_id='two')]),'large').status_code==429
    second_batch=post(dict(offer_ids=[first,second],creatives=[creative]),'local-2')
    assert second_batch.status_code==202, second_batch.text
    assert post(payload,'local-3').status_code==429
    claimed={}
    for _ in range(4):
        claim=call('mutation','apiJobs:claim',{})
        meta=ReviewRequestMeta.model_validate_json(claim['request_meta'])
        claimed[claim['job_id']]=(meta,claim['comparison_group'])
    assert call('mutation','apiJobs:claim',{}) is None
    pair = [claimed[r['review_id']] for r in body['assets']]
    assert pair[0][1]==pair[1][1]
    assert pair[0][0].vertical=='auto-insurance'
    assert pair[1][0].vertical==second
    assert pair[0][0].offer_profiles[0].official_guidelines!=pair[1][0].offer_profiles[0].official_guidelines
    assert pair[1][0].offer_profiles[0].official_guidelines=='Only use these rules.'

    # Direct media and copy comparisons share the admission/usage contract and
    # preserve independent ownership, while allowing the normal recovery queue.
    import json
    from unittest.mock import patch
    from app import main
    from app.review_pipeline.models import JobStatus
    call('mutation','apiPartners:upsert',dict(partnerId=partner,allowedOfferIds=[client],allowCustomPolicy=False,
        concurrentReviewLimit=20,description='Local comparison fixture',maxUploadMb=10,monthlyReviewLimit=20,
        name='Local test',retentionDays=30,status='active',unlimitedConcurrency=False,unlimitedReviews=False))
    seen={}
    async def capture(job_id, path, kind, meta, name, **kwargs):
        assert job_id not in seen
        if path:
            assert path.read_bytes()==b'fixture'
        seen[job_id]=meta
        return storage.set_status(job_id, JobStatus.queued, 0, 'Queued', name, kwargs.get('file_size'),
            meta.has_ad_copy, bool(path), offer_ids=meta.offer_ids, primary_offer_id=meta.primary_offer_id, vertical=meta.vertical)
    with patch.object(main,'enqueue_job',capture):
        params=dict(offer_ids=json.dumps(keys),external_id='copy',ad_copy='Example ad copy')
        headers={'Idempotency-Key':'local-copy'}
        res=http.post('/api/v1/reviews',data=params,headers=headers)
        assert res.status_code==202, res.text
        direct=res.json()
        assert [r['offer_id'] for r in direct['assets']]==keys
        assert {r['review_id'] for r in direct['assets']}==set(seen)
        assert http.post('/api/v1/reviews',data=params,headers=headers).json()['job_id']==direct['job_id']
        assert http.post('/api/v1/reviews',data=dict(params,ad_copy='Different'),headers=headers).status_code==409
        assert len(seen)==2
        assert http.post('/api/v1/reviews',data=dict(params,policy_text='Override')).status_code==403
        file=http.post('/api/v1/reviews',data=params,files={'creative':('test.png',b'fixture','image/png')})
        assert file.status_code==202,file.text
        assert len(seen)==4
        start=http.post('/api/v1/uploads',json=dict(file_name='file.png',content_type='image/png',size=7))
        assert start.status_code==201,start.text
        url='/api/v1/uploads/'+start.json()['upload_id']
        assert http.put(url+'/chunks/0',content=b'fixture').status_code==200
        chunk=http.post(url+'/complete',data=params)
        assert chunk.status_code==202,chunk.text
        assert chunk.json()['job_id']==http.post(url+'/complete',data=params).json()['job_id']
        assert len(seen)==6
        assert call('mutation','apiJobs:claim',{}) is None
        assert len({m.comparison_group for m in seen.values()})==3
        assert all(m.api_partner_id==partner and m.api_external_id=='copy' for m in seen.values())
        for row in direct['assets']:
            m=seen[row['review_id']]
            assert m.vertical==('auto-insurance' if row['offer_id']==keys[0] else second)
            assert m.offer_profiles[0].display_name==row['offer_name']
            assert call('query','apiJobs:getAsset',dict(partnerId=partner,assetId='copy',reviewId=row['review_id']))['offer_id']==row['offer_id']
        # Test web upload and operator policy isolation on the actual HTTP handlers.
        with patch.object(main, 'authenticate_client', return_value=dict(role='publisher',username='fixture',
                          portal_ids=[client],publisher_id=publisher)):
            targets=json.dumps([dict(id='auto-insurance'),dict(id=second)])
            result=http.post('/api/client/kissterra/reviews',data=dict(ad_copy='Test',offer_checks=targets,
                model='forged',policy_text='forged',offer_ids='acp'))
            assert result.status_code==200,result.text
            for check in result.json()['checks']:
                m=seen[check['review']['job_id']]
                assert m.publisher_id==publisher and m.vertical==check['id']
                assert not m.model and not m.policy_text and m.primary_offer_id=='kissterra'
            cross = ['kissterra', 'lead-economy', 'smart-financial']
            destinations = [dict(id='auto-insurance', client_id=c) for c in cross]
            body = dict(offer_checks=json.dumps(destinations),submission_set='e'*32,upload_index='1')
            endpoint = '/api/client/kissterra'
            # A login for only one advertiser cannot expand its own scope.
            assert http.post(endpoint+'/reviews', data=dict(**body, ad_copy='Copy')).status_code == 404
        assert len(seen)==8

        from app import workspaces
        linked = workspaces.publisher_session(call('query','workspaces:getPublisher',dict(publisherId=publisher)))
        def usage():
            return [call('query','workspaces:getPlan',dict(clientId=c))['monthlyReviews'] for c in cross]
        with patch.object(main, 'authenticate_client', return_value=linked):
            before = usage()
            def submit_to_three(**params):
                return http.post(endpoint+'/reviews', data=body, **params)
            assert http.post(endpoint+'/reviews',data=dict(ad_copy='Test',
                offer_checks=json.dumps([destinations[0],dict(id='auto-insurance')]))).status_code == 422
            assert http.post(endpoint+'/reviews',data=dict(ad_copy='Test',
                offer_checks=json.dumps(destinations[::-1]))).status_code == 422
            result = submit_to_three(files={'creative':('same.png',b'fixture','image/png')})
            assert result.status_code == 200, result.text
            def check_owners(response):
                checks = response.json()['checks']
                assert [row['client_id'] for row in checks] == cross
                jobs = [row['review']['job_id'] for row in checks]
                assert len(set(jobs)) == 3
                assert len({seen[j].comparison_group for j in jobs}) == 1
                for c, j, name in zip(cross,jobs,['QuoteScan','Coverage Professor','SmartFinancial']):
                    assert seen[j].offer_ids == [c] and seen[j].vertical == 'auto-insurance'
                    assert seen[j].offer_profiles[0].display_name == name
                    assert seen[j].publisher_id == linked['publisher_ids'][c]
                    for workspace in cross:
                        owner = call('query','workspaces:getSubmission',dict(clientId=workspace,jobId=j))
                        if c == workspace:
                            assert owner['publisherId'] == seen[j].publisher_id
                            assert owner['creativeIndex'] == 1 and owner['submissionSet']
                        else:
                            assert owner is None
            check_owners(result)
            assert usage() == [n+1 for n in before]
            # A full third workspace rolls back the first two reservations.
            def limit(n):
                call('mutation','workspaces:setPlan', dict(clientId=cross[2],plan='pilot',
                    publisherLimit=5,monthlyReviewLimit=n))
            limit(before[2]+1)
            blocked = http.post(endpoint+'/reviews', data=dict(**body,ad_copy='Copy'))
            assert blocked.status_code == 409 and 'Smart Financial' in blocked.text, blocked.text
            assert usage() == [n+1 for n in before] and len(seen) == 11
            limit(250)
            start = http.post(endpoint+'/uploads',json=dict(file_name='same.png',content_type='image/png',size=7))
            url = endpoint+'/uploads/'+start.json()['upload_id']
            assert http.put(url+'/chunks/0',content=b'fixture').is_success
            chunk = http.post(url+'/complete',data=body)
            assert chunk.is_success, chunk.text
            check_owners(chunk)
            assert chunk.json() == http.post(url+'/complete',data=body).json()
            assert usage() == [n+2 for n in before] and len(seen) == 14

            def collect(client_id):
                return http.get(f'/api/client/{client_id}/submissions').raise_for_status().json()

            def release(selection, confirmed=True):
                return http.post(endpoint+'/reviews/release-results', json=dict(items=selection, confirmed=confirmed))

            preview = []
            upload_sets = set()
            for check, color in zip(result.json()['checks'], ['green', 'yellow', 'red']):
                c, job = check['client_id'], check['review']['job_id']
                report = dict(offer_id=c, overall_status=color, summary='Test', findings=[])
                storage.set_report(job, dict(**report, primary_offer_id=c, schema_version=2, offer_results=[report]))
                storage.set_status(job, JobStatus.complete, 100, 'Complete')
                row = next(r for r in collect(c) if r['jobId'] == job)
                upload_sets.add(row['submissionSet'])
                assert row['result'] == color and not row['released']
                preview.append(dict(client_id=c, job_id=job, vertical=row['vertical'], result=color, version=row['releaseVersion']))
            assert len(upload_sets) == 1
            assert release(preview,False).status_code == 409
            assert release(preview,'true').status_code == 422
            assert release([preview[0],preview[0]]).status_code == 422
            assert release([dict(preview[0],publisher_id='forged')]).status_code == 422
            with patch.object(main,'authenticate_client',return_value=dict(role='publisher',
                       publisher_id=publisher,portal_ids=[client],username='test')):
                assert release(preview).status_code == 404
            stale = [dict(preview[0],version=0),dict(preview[1],result='green'),dict(preview[2],vertical='home-insurance')]
            assert len(release(stale).raise_for_status().json()['skipped']) == 3
            assert not any(storage.get_client_review_detail(p['client_id'],p['client_id'],p['job_id']) for p in preview)
            chosen = [preview[0],preview[2]]
            saved = release(chosen).raise_for_status().json()
            assert saved['released'] == [p['job_id'] for p in chosen] and not saved['skipped']
            assert release(chosen).raise_for_status().json() == dict(released=[],skipped=saved['released'])
            for i,p in enumerate(preview):
                c,job = p['client_id'], p['job_id']
                after = next(r for r in collect(c) if r['jobId']==job)
                assert after['released'] == (i!=1)
                assert ('releaseVersion' in after) == (i==1)
                assert bool(storage.get_client_review_detail(c,c,job)) == (i!=1)
                assert not any(storage.get_client_review_detail(other,other,job) for other in cross if other!=c)
            yellow = http.post('/api/client/lead-economy/reviews/release-results',json=dict(items=[preview[1]],confirmed=True))
            assert yellow.raise_for_status().json()['released'] == [preview[1]['job_id']]
            check_large_release(http, cross, linked['publisher_ids'])

        # Two different outcomes on one asset must have distinct retrieval URLs
        # even after a later submission has reused its external asset ID.
        for row, color in zip(direct['assets'], ['green', 'red']):
            job_id=row['review_id']
            item=dict(offer_id=client,offer_name=row['offer_name'],overall_status=color,
                      summary=row['offer_name']+' decision',findings=[])
            storage.set_report(job_id,dict(**item,primary_offer_id=client,schema_version=2,offer_results=[item]))
            storage.set_status(job_id,JobStatus.complete,100,'Complete')
            result=http.get(row['result_url'])
            assert result.status_code==200,result.text
            assert result.json()['result']['offer_id']==row['offer_id']
            assert result.json()['result']['overall_status']==color
            assert result.json()['result']['summary']==item['summary']
            assert storage.get_status(job_id).overall_status==color
        status=http.get(direct['status_url']).json()
        assert [r['color'] for r in status['assets']]==['green','red']
        assert status['counts']['completed']==2


def check_large_release(http, clients, owners):
    import json
    import tempfile
    import uuid
    assert urlsplit(storage.CONVEX_URL).hostname == '127.0.0.1'
    reviews, stats, uploads, selection, reports = [], [], [], [], []
    upload_id = uuid.uuid4().hex
    for client, green, yellow in zip(clients, [40, 35, 45], [7, 10, 3]):
        for i in range(50):
            job = uuid.uuid4().hex
            color = 'green' if i < green else 'yellow' if i < green+yellow else 'red'
            item = dict(jobId=job, status='complete', fileName=f'{i}.mp4', vertical='auto-insurance',
                        createdAt=1, updatedAt=2, progress=100, message='Ready')
            reviews.append(dict(**item, reportReady=True, offerIds=[client], releasedOfferIds=[]))
            reports.append(dict(jobId=job, offerId=client, createdAt=1, updatedAt=2, position=0,
                                report=dict(summary=f'{client} result', findings=[], recommendations=[],
                                            overall_status=color, private='internal only')))
            stats.append(dict(**item, offerId=client, publisherId=owners[client], hasCreative=True,
                              resultStatus=color, withheld=True))
            uploads.append(dict(jobId=job,clientId=client,publisherId=owners[client],countsTowardUsage=True,
                                createdAt=1,submissionSet=upload_id,creativeIndex=i))
            if color == 'green':
                selection.append(dict(job_id=job,client_id=client,vertical='auto-insurance',result=color,version=2))
    with tempfile.TemporaryDirectory() as tmp:
        for name, rows in [('reviews',reviews),('reviewOfferStats',stats),('publisherSubmissions',uploads),('reviewOfferReports',reports)]:
            path = Path(tmp) / f'{name}.json'
            path.write_text(json.dumps(rows))
            subprocess.check_call(['./node_modules/.bin/convex','import','--append','--table',name,str(path)])
    path = '/api/client/kissterra/reviews/release-results'
    from app import main
    from unittest.mock import patch
    emails = []
    for client in clients:
        endpoint = f'/api/client/{client}/release-emails/recipients'
        prefs = http.get(endpoint).raise_for_status().json()
        assert not prefs['enabled'] and not prefs['to']
        change = dict(prefs, enabled=True, to=[f'{client}@example.test'])
        assert http.put(endpoint,json=dict(change,to=['invalid'])).status_code == 422
        saved = http.put(endpoint,json=change).raise_for_status().json()
        assert http.put(endpoint,json=change).status_code == 409
        assert http.get(endpoint).json() == saved
        emails.append(dict(client_id=client,version=saved['version']))
    headers = {'x-release-email-transport':storage.CONVEX_HTTP_SECRET}
    data = dict(items=selection,confirmed=True,emails=emails)
    assert http.post(path,json=data).status_code == 503
    invalid = [dict(emails[0],version=10),*emails[1:]]
    assert http.post(path,json=dict(data,emails=invalid),headers=headers).status_code==409
    # Split each advertiser over multiple transactions. An outdated yellow
    # result must be skipped even though the publisher had selected it.
    stale = dict(selection[0], job_id=uploads[40]['jobId'], version=1, result='yellow')
    with patch('app.workspaces.MAX_BATCH_ITEMS', 27):
        response = http.post(path,json=dict(data, items=[*selection,stale]),headers=headers)
    assert response.status_code==200, response.text
    assert len(response.json()['released'])==120 and response.json()['skipped']==[stale['job_id']]
    assert len(response.json()['dispatch']) == 3
    assert http.post(path,json=data,headers=headers).json()['dispatch'] == []
    from app.workspaces import token_hash
    import secrets
    links = {}
    for entry in response.json()['dispatch']:
        client = entry['client_id']
        token = secrets.token_urlsafe(32)
        args = dict(emailId=entry['email_id'],ownerKey=entry['owner_key'],claimId='synthetic',
                    publisherShareHash=token_hash(token), **{'from':'test@example.test'})
        claim = storage._convex_call('mutation','releaseEmails:claim',args)
        assigned = {item['job_id'] for item in selection if item['client_id']==client}
        assert claim['claimed'] and claim['email']['to'] == [f'{client}@example.test']
        assert set(claim['email']['publisherResults']['jobIds']) == assigned
        assert not claim['email']['links']
        assert not storage._convex_call('mutation','releaseEmails:claim',args)['claimed']
        storage._convex_call('mutation','releaseEmails:finish',dict(emailId=entry['email_id'],claimId='synthetic',status='sent'))
        share_id = claim['email']['publisherResults']['shareId']
        listing = http.get(f'/api/client/{client}/shares').raise_for_status()
        assert http.get(f'/api/client/{client}/shares?cursor=').raise_for_status().json() == {
            'links': listing.json(), 'next': None}
        matching = [link for link in listing.json() if link['shareId'] == share_id]
        assert len(matching) == 1 and matching[0]['count'] == len(assigned)
        assert matching[0]['expiresAt'] - matching[0]['createdAt'] == 30 * 86400000
        assert token not in listing.text and 'tokenHash' not in listing.text
        public = f'/api/public/shares/{token}'
        own_job = next(iter(assigned))
        foreign = next(item['job_id'] for item in selection if item['client_id'] != client)
        with patch.object(main, 'authenticate_client', side_effect=AssertionError('unexpected login')):
            page = http.get(public).raise_for_status()
            assert set(page.json()['job_ids']) == assigned
            assert page.json()['expires_at'] == matching[0]['expiresAt']
            assert '@example.test' not in page.text and 'tokenHash' not in page.text
            detail = http.get(f'{public}/reviews/{own_job}').raise_for_status()
            assert detail.json()['report']['summary'] == f'{client} result'
            assert 'internal only' not in detail.text and 'no-store' in detail.headers['cache-control']
            for excluded in (foreign, stale['job_id']):
                for suffix in ('','/media','/frames/1.jpg'):
                    assert http.get(f'{public}/reviews/{excluded}{suffix}').status_code == 404
        links[client] = (share_id, public, own_job)
        context = f'/api/client/shared/{token}'
        for viewer in clients:
            with patch.object(main,'authenticate_client',return_value=dict(role='client',portal_ids=[viewer],username='test')):
                assert http.get(f'/api/client/{viewer}/release-emails/recipients').status_code==403
                page = http.get(f'/api/client/{viewer}/shared/{token}/reviews')
                if viewer != client:
                    assert page.status_code == 404 and not http.get(context).json()['client_ids']
                    assert all(link['shareId'] != share_id for link in http.get(f'/api/client/{viewer}/shares').json())
                else:
                    assert http.get(context).json()['client_ids']==[client]
                    assert http.get('/api/client/shared/release.'+entry['email_id']).status_code==404
                    assert {row['job_id'] for row in page.raise_for_status().json()['reviews']} == assigned
    first, second, third = clients
    share_id, public, job = links[first]
    http.delete(f'/api/client/{first}/shares/{share_id}').raise_for_status()
    for suffix in ('', '/creatives.zip', f'/reviews/{job}', f'/reviews/{job}/media', f'/reviews/{job}/frames/1.jpg'):
        assert http.get(public + suffix).status_code == 404
    assert http.get(public.replace('/api/public/shares/', '/api/client/shared/')).status_code == 404
    assert http.get(links[second][1]).status_code == http.get(links[third][1]).status_code == 200
    assert any(row['shareId']==share_id and row['revokedAt'] for row in http.get(f'/api/client/{first}/shares').json())
    for client, count in zip(clients,[40,35,45]):
        saved = http.get(f'/api/client/{client}/submissions').raise_for_status().json()
        matching = [row for row in saved if row.get('submissionSet') == upload_id]
        assert len(matching) == 50 and sum(row['released'] for row in matching) == count
        assert all(row['released'] == (row['result']=='green') for row in matching)
    # A contact change between release and delivery must prevent a stale draft from sending.
    yellow = dict(data, items=[dict(stale, version=2)], emails=emails[:1])
    one = http.post(path,json=yellow,headers=headers).raise_for_status().json()['dispatch'][0]
    endpoint = f"/api/client/{clients[0]}/release-emails/recipients"
    prefs = http.get(endpoint).raise_for_status().json()
    http.put(endpoint, json=dict(prefs, enabled=False)).raise_for_status()
    with pytest.raises(RuntimeError, match='Recipients changed'):
        storage._convex_call('mutation','releaseEmails:claim', dict(
            emailId=one['email_id'], ownerKey=one['owner_key'], claimId='blocked', publisherShareHash=token_hash(secrets.token_urlsafe(32)),
            **{'from':'test@example.test'}))
    assert len(http.get(f'/api/client/{first}/shares').json()) == 1
