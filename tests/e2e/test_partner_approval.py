import asyncio
from uuid import uuid4

import httpx

from app.main import app
from app.review_pipeline import partner_api as api, storage
from app.review_pipeline.models import JobStatus


def test_partner_approval_lifecycle():
    offer = 'acp'
    owner = api.create_api_partner(api.ApiPartnerInput(name='Approval test', allowed_offer_ids=[offer]))
    other = api.create_api_partner(api.ApiPartnerInput(name='Other test', shared_review_offer_ids=[offer]))
    scopes = ['reviews:create', 'reviews:read', 'history:read', 'reviews:release', 'approval-emails:send']
    def key(partner, permissions):
        return api.issue_api_key(partner['partner_id'], api.ApiKeyInput(name='Test', scopes=permissions))['token']
    token = key(owner, scopes)
    foreign = key(other, scopes)
    limited = key(owner, ['reviews:read'])
    job = uuid4().hex
    api.claim_api_review(api.authenticate_api_token(token), job_id=job, external_id='original', idempotency_key='',
                         requested_offer_id=offer, media_kind='copy_only', file_name='Copy', file_size=1)
    storage.set_status(job, JobStatus.complete, 100, file_name='Copy', offer_ids=[offer])
    storage.set_report(job, {'overall_status': 'green', 'summary': 'Reviewed', 'findings': []})
    api.finalize_api_review(job, 'complete')
    async def verify():
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url='http://test') as client:
            url = f'/api/v1/reviews/{job}'
            def auth(value):
                return {'Authorization': f'Bearer {value}'}
            async def decision():
                response = await client.get(url+'/approval', params={'offer_id': offer}, headers=auth(token))
                assert response.status_code == 200, response.text
                return response.json()
            email_headers = {**auth(token), 'Idempotency-Key': 'invite', 'x-release-email-transport': storage.CONVEX_HTTP_SECRET}
            invite = {'offer_id': offer, 'to': ['reviewer@example.test']}
            async def shared_page(**params):
                response = await client.get('/api/v1/reviews', params={'offer_id': offer, **params}, headers=auth(foreign))
                assert response.status_code == 200, response.text
                return response.json()

            async def shared_detail():
                return await client.get(url+'/approval', params={'offer_id': offer}, headers=auth(foreign))

            assert (await shared_detail()).status_code == 404
            baseline = (await shared_page())['sync_started_at']
            assert (await decision())['released'] is False
            assert (await client.post(url+'/approval-email', json=invite, headers=email_headers)).status_code == 409
            for value, status in [(limited, 403), (foreign, 404)]:
                assert (await client.post(url+'/release', json={'offer_id': offer}, headers=auth(value))).status_code == status
            assert (await client.post(url+'/release', json={'offer_id': 'kissterra'}, headers=auth(token))).status_code == 404
            for count in [1, 0]:
                response = await client.post(url+'/release', json={'offer_id': offer}, headers=auth(token))
                assert response.json()['released'] == count
            owned = await decision()
            assert owned['external_id'] == 'original' and owned['released'] and owned['decision'] == 'pending'
            assert (await shared_detail()).json()['reviewer'] is None
            assert (await client.post(url+'/approval-email', json=invite, headers={**email_headers, **auth(foreign)})).status_code == 404
            assert (await client.post(url+'/approval-email', json=invite, headers={**email_headers, **auth(limited)})).status_code == 403
            response = await client.post(url+'/approval-email', json=invite, headers=email_headers)
            assert response.status_code == 200, response.text
            authorization = response.json()
            assert (await client.post(url+'/approval-email', json=invite, headers=email_headers)).json() == authorization
            assert (await client.post(url+'/approval-email', json={**invite, 'to': ['second@example.test']}, headers=email_headers)).status_code == 409
            claim = {'emailId': authorization['email_id'], 'ownerKey': authorization['owner_key'], 'partnerKeyId': authorization['partner_key_id'],
                     'from': 'test@example.test', 'claimId': 'first'}
            first = storage._convex_call('mutation', 'releaseEmails:claim', claim)
            assert first['claimed'] and first['email']['partnerApproval']['jobId'] == job
            assert not storage._convex_call('mutation', 'releaseEmails:claim', {**claim, 'claimId': 'retry'})['claimed']
            storage.set_client_review_decision(offer, offer, job, 'approved')
            legacy = (await shared_detail()).json()
            assert legacy['decision'] == 'approved' and legacy['reviewer'] is None
            storage.set_client_review_decision(offer, offer, job, 'disapproved', feedback_reason='business_decision',
                                               feedback_note='Please update the copy', reviewer='reviewer@example.test')
            detail = (await shared_detail()).json()
            assert detail['file_name'] == 'Copy' and detail['overall_status'] == 'green' and detail['decision'] == 'disapproved'
            assert detail['reviewer'] == 'reviewer@example.test' and detail['feedback_reason'] == 'business_decision'
            assert detail['feedback_note'] == 'Please update the copy' and detail['decided_at'] >= baseline
            changed = await shared_page(updated_after=baseline)
            row = next(r for r in changed['data'] if r['review_id'] == job)
            for field in ['file_name', 'overall_status', 'decision', 'reviewer', 'decided_at', 'feedback_reason',
                          'feedback_note', 'created_at', 'batch_id', 'updated_at']:
                assert row[field] == detail[field]
            assert all(r['review_id'] != job for r in (await shared_page(updated_after=detail['updated_at']+1))['data'])
            storage.clear_client_review_decision(offer, offer, job)
            reset = next(r for r in (await shared_page(updated_after=changed['sync_started_at']))['data'] if r['review_id'] == job)
            assert reset['decision'] == 'pending' and reset['reviewer'] is None and reset['feedback_note'] is None
            assert (await decision())['decision'] == 'pending'
    asyncio.run(verify())


def test_kissterra_api_decisions_appear_in_both_dashboards():
    offer = 'kissterra'
    scope = 'approvals:write:kissterra'
    advertiser = api.create_api_partner(api.ApiPartnerInput(name='Kissterra test', shared_review_offer_ids=[offer]))
    submitter = api.create_api_partner(api.ApiPartnerInput(name='Submitter', allowed_offer_ids=[offer]))
    def issue(account, scopes):
        return api.issue_api_key(account['partner_id'], api.ApiKeyInput(name='Integration', scopes=scopes))
    writer = issue(advertiser, [scope, 'reviews:read'])
    reader = issue(advertiser, ['reviews:read'])
    unentitled = issue(submitter, [scope])
    job = uuid4().hex
    storage.set_status(job, JobStatus.complete, 100, file_name='Kissterra test.png', offer_ids=[offer], primary_offer_id=offer)
    storage.set_report(job, {'offer_id': offer, 'overall_status': 'green', 'summary': 'Reviewed', 'findings': []})

    async def verify():
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url='http://test') as client:
            url = f'/api/v1/reviews/{job}/approval'
            async def put(key, decision='approved', **fields):
                body = {'offer_id': offer, 'decision': decision, **fields}
                return await client.put(url, json=body, headers={'Authorization': 'Bearer ' + key['token']})

            assert (await put(writer)).status_code == 404
            storage._convex_call('mutation', 'reviewReleases:release', {
                'jobIds': [job], 'offerIds': [offer], 'confirmed': True, 'releasedBy': 'test',
            })
            assert (await put(reader)).status_code == 403
            assert (await put(unentitled)).status_code == 403
            assert (await put(writer, offer_id='acp')).status_code == 403  # valid offer, missing explicit management grant
            assert (await put(writer, reviewer='someone else')).status_code == 422
            approved = await put(writer)
            assert approved.status_code == 200, approved.text
            assert approved.json()['decision'] == 'approved'
            assert approved.json()['reviewer'] == f"Kissterra API ({writer['key_id']})"
            assert (await put(writer)).json() == approved.json()
            assert (await put(writer, 'disapproved')).status_code == 422
            assert (await put(writer, 'disapproved', feedback_reason='partner_preference')).status_code == 422
            assert storage.get_report(job)['client_decisions'][0]['decision'] == 'approved'

            feedback = {'feedback_reason': 'partner_preference', 'feedback_note': 'Remove the price claim.'}
            rejected = await put(writer, 'disapproved', **feedback)
            assert rejected.status_code == 200, rejected.text
            receipt = rejected.json()
            admin = storage.get_report(job)['client_decisions'][0]
            portal = storage.get_client_review_detail(offer, offer, job)['review']
            assert receipt['decision'] == admin['decision'] == portal['decision']['decision'] == 'disapproved'
            assert receipt['decided_at'] == admin['decided_at'] == portal['decision']['decidedAt']
            assert admin['feedback_note'] == portal['decision']['feedbackNote'] == feedback['feedback_note']
            assert portal['previousDecision']['decision'] == 'approved'
            assert portal['effectiveStatus'] == 'red'
            storage.set_client_review_decision(offer, offer, job, 'approved', reviewer='portal-user')
            latest = await client.get(url, params={'offer_id': offer}, headers={'Authorization': 'Bearer ' + reader['token']})
            assert latest.json()['decision'] == 'approved' and latest.json()['reviewer'] == 'portal-user'
            api.revoke_api_key(advertiser['partner_id'], writer['key_id'])
            assert (await put(writer)).status_code == 401
    asyncio.run(verify())


def test_release_verification_with_real_storage_and_scoped_api(monkeypatch):
    from app.review_pipeline import verification
    offer = 'sample-' + uuid4().hex
    job = uuid4().hex
    storage._convex_call('mutation', 'offers:upsert', {'offerId': offer, 'displayName': 'Test advertiser',
        'enabled': True, 'isDefault': False, 'internalOverrides': [], 'officialGuidelines': 'No guarantees.'})
    account = api.create_api_partner(api.ApiPartnerInput(name='Automatic review test', shared_review_offer_ids=[offer]))
    writer = api.issue_api_key(account['partner_id'], api.ApiKeyInput(name='Writer', scopes=['reviews:read', 'advertiser:manage:' + offer]))
    reader = api.issue_api_key(account['partner_id'], api.ApiKeyInput(name='History only', scopes=['reviews:read']))
    storage.set_status(job, JobStatus.complete, 100, file_name='Ad copy', has_creative=False, offer_ids=[offer])
    storage.set_report(job, {'offer_id': offer, 'overall_status': 'green', 'summary': 'Reviewed', 'findings': []})
    storage._convex_call('mutation', 'learning:saveEvidence', {'jobId': job, 'offerId': offer, 'guidelineVersion': 1,
        'learningVersion': 0, 'fingerprint': 'fixture', 'evidence': {'media_type': 'copy_only',
            'submitted_ad_copy': {'text': 'Compare quotes'}}, 'complete': True})
    async def check():
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url='http://test',
                                     headers={'Authorization': 'Bearer ' + writer['token']}) as client:
            base = '/api/v1/advertisers/' + offer
            config = (await client.get(base + '/approval-settings')).json()
            assert config['mode'] == 'manual'
            result = await client.put(base + '/approval-settings', json={'expected_version': config['version'], 'mode': 'automatic'})
            assert result.status_code == 200, result.text
            result = await client.put(base + '/guidelines', json={'official_guidelines': 'No guaranteed prices.',
                'enabled': True, 'internal_overrides': [], 'expected_version': 1})
            assert result.status_code == 200, result.text
            assert (await client.get(base + '/guidelines/versions/1')).json()['official_guidelines'] == 'No guarantees.'
            storage._convex_call('mutation', 'reviewReleases:release', {
                'jobIds': [job], 'offerIds': [offer], 'confirmed': True, 'releasedBy': 'test'})
            calls = []
            async def assess(client, model, policy, evidence, images, previous=None, *, extended=False):
                calls.append((model, policy, previous))
                return {'model': model, 'result': 'green', 'rule': 'No guaranteed prices.',
                        'evidence': 'Compare quotes', 'explanation': 'No guarantee.', 'durationMs': 1}
            monkeypatch.setattr(verification, 'assess', assess)
            await verification.work()
            assert [row[0] for row in calls] == [verification.REVIEWER, verification.ARBITER]
            assert calls[0][1]['guidelines'] == 'No guaranteed prices.' and calls[0][2] is None
            url = f'/api/v1/reviews/{job}/approval'
            result = (await client.get(url, params={'offer_id': offer})).json()
            assert result['decision'] == 'approved' and result['verification']['baseVersion'] == 2
            assert storage.list_client_reviews(offer, offer)[0]['verification']['state'] == 'complete'
            limited = await client.get(url, params={'offer_id': offer}, headers={'Authorization': 'Bearer ' + reader['token']})
            assert limited.json()['verification'] == {'mode': 'automatic', 'state': 'complete', 'decision': 'approved'}
            manual = await client.put(url, json={'offer_id': offer, 'decision': 'disapproved', 'feedback_reason': 'business_decision'})
            assert manual.json()['verification']['state'] == 'overridden'
            events = storage._convex_call('query', 'activity:list', {'advertiser': offer, 'start': 1, 'end': storage.now_ms()+5000})['events']
            assert {row['source'] for row in events} >= {'api', 'automation'}
            assert all(row['advertiser'] == offer for row in events)
    asyncio.run(check())
