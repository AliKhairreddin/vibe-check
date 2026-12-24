import asyncio
from uuid import uuid4

import httpx

from app.main import app
from app.review_pipeline import storage, verification
from app.review_pipeline.models import JobStatus


def test_one_publisher_uses_automatic_inside_manual_advertiser(monkeypatch):
    monkeypatch.setenv('ACP_CLIENT_PASSWORD', 'fixture-password')
    monkeypatch.setenv('SESSION_SECRET', 'fixture-session')
    storage._convex_call('mutation', 'offers:upsert', {'offerId': 'acp', 'displayName': 'ACP',
        'enabled': True, 'isDefault': False, 'internalOverrides': [], 'officialGuidelines': 'No guarantees.'})

    async def assess(client, model, policy, evidence, images, previous=None, *, extended=False):
        result = evidence['submitted_ad_copy']['text']
        return {'model': model, 'result': result, 'rule': 'No guarantees.',
                'evidence': 'Fixture', 'explanation': 'Checked', 'durationMs': 1}
    monkeypatch.setattr(verification, 'assess', assess)

    def submit(publisher_id, color, group, index):
        job = uuid4().hex
        storage._convex_call('mutation', 'workspaces:claimSubmission', {
            'clientId': 'acp', 'publisherId': publisher_id, 'jobId': job, 'verticalId': 'auto-insurance',
            'uploadGroup': group, 'uploadIndex': index})
        storage.set_status(job, JobStatus.complete, 100, file_name='Copy', has_creative=False, offer_ids=['acp'])
        storage.set_report(job, {'offer_id': 'acp', 'overall_status': color, 'summary': 'Checked', 'findings': []})
        storage._convex_call('mutation', 'learning:saveEvidence', {'jobId': job, 'offerId': 'acp', 'guidelineVersion': 1,
            'learningVersion': 0, 'fingerprint': job, 'evidence': {'media_type': 'copy_only',
                'submitted_ad_copy': {'text': color}}, 'complete': True})
        return job

    def review(job):
        return storage.get_client_review_detail('acp', 'acp', job)['review']

    async def check():
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url='http://test',
                                     headers={'x-client-username': 'acp', 'x-client-password': 'fixture-password'}) as client:
            base = '/api/client/acp'
            publishers = base + '/publishers'
            invitations = [(await client.post(publishers, json={'name': name})).json() for name in ('First', 'Second')]
            first, second = [invite['publisher_id'] for invite in invitations]
            path = f'{publishers}/{first}/approval-settings'
            edit = {'mode': 'automatic', 'expected_version': 0}
            assert (await client.put(path, json=edit)).json() == {'approvalMode': 'automatic', 'approvalVersion': 1}
            assert (await client.put(path, json=edit)).status_code == 409
            assert (await client.get(base + '/approval-settings')).json()['mode'] == 'manual'
            for invite in invitations:
                token = invite['invite_url'].rsplit('/', 1)[1]
                async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url='http://test') as team:
                    activated = await team.post('/api/client/invitations/accept',
                                                json={'token': token, 'password': 'publisher-password'})
                    assert activated.status_code == 200
                    assert (await team.put(path, json=edit)).status_code == 403
                    owner = invite['publisher_id']
                    group = uuid4().hex
                    colors = ['green', 'red', 'yellow']
                    jobs = [submit(owner, color, group, i) for i, color in enumerate(colors)]
                    submissions = (await team.get(base + '/submissions')).json()
                    assert sorted((row['uploadGroup'], row['uploadIndex'], row['result']) for row in submissions) == [
                        (group, i, color) for i, color in enumerate(colors)]
                    page = (await team.get(base + '/reviews?view=queue')).json()
                    assert page['summary']['groups'] == 1
                    queue = page['reviews']
                    assert sorted((row['upload_group'], row['upload_index'], row['job_id']) for row in queue) == [
                        (group, i, job) for i, job in enumerate(jobs)]
                    assert not storage.get_client_review_detail('acp', 'acp', jobs[0])
                    released = await team.post(base + '/reviews/release',
                        json={'job_ids': jobs, 'offer_ids': ['acp'], 'confirmed': True})
                    assert released.json()['released'] == 3
                    await verification.work()
                    rows = [review(job) for job in jobs]
                    if owner == second:
                        assert all(not row.get('decision') and not row.get('verification') for row in rows)
                        continue
                    assert all(row['verification']['mode'] == 'automatic' for row in rows)
                    assert [row['decision']['decision'] for row in rows] == ['approved', 'disapproved', 'approved']
                    storage.set_client_review_decision('acp', 'acp', jobs[1], 'approved', reviewer='human',
                                                       feedback_reason='business_decision')
                    assert review(jobs[1])['verification']['state'] == 'overridden'
                    assert review(jobs[1])['decision']['decision'] == 'approved'
            reset = await client.put(path, json={'mode': None, 'expected_version': 1})
            assert reset.json() == {'approvalMode': None, 'approvalVersion': 2}
            assert all(row['approvalMode'] is None for row in (await client.get(publishers)).json())
    asyncio.run(check())
