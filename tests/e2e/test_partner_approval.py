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
    scopes = ['reviews:create', 'reviews:read', 'reviews:release', 'approval-emails:send']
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
            assert (await decision())['released'] is False
            assert (await client.post(url+'/approval-email', json=invite, headers=email_headers)).status_code == 409
            for value, status in [(limited, 403), (foreign, 404)]:
                assert (await client.post(url+'/release', json={'offer_id': offer}, headers=auth(value))).status_code == status
            assert (await client.post(url+'/release', json={'offer_id': 'kissterra'}, headers=auth(token))).status_code == 404
            for count in [1, 0]:
                response = await client.post(url+'/release', json={'offer_id': offer}, headers=auth(token))
                assert response.json()['released'] == count
            assert (await decision()) == {'review_id': job, 'offer_id': offer, 'external_id': 'original',
                                          'released': True, 'decision': 'pending', 'decided_at': None}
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
            assert (await decision())['decision'] == 'approved'
            storage.clear_client_review_decision(offer, offer, job)
            assert (await decision())['decision'] == 'pending'
    asyncio.run(verify())
