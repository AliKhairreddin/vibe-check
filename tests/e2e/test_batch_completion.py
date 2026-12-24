import asyncio
import json
import subprocess
from itertools import permutations
from concurrent.futures import ThreadPoolExecutor
from uuid import uuid4

import httpx
import pytest

from app.main import app
from app.review_pipeline import partner_api, storage
from app.review_pipeline.models import CreateBatchItem


@pytest.fixture(scope='module')
def mutate(local_database):
    with httpx.Client(base_url=storage.CONVEX_URL) as client:
        def call(name, **args):
            response = client.post('/api/mutation', json={
                'path': name, 'args': {'secret': storage.CONVEX_HTTP_SECRET, **args},
            })
            result = response.raise_for_status().json()
            assert result['status'] == 'success', result
            return result['value']

        yield call


def import_rows(tmp_path, table, rows):
    snapshot = tmp_path / f'{table}.json'
    snapshot.write_text(json.dumps(rows))
    subprocess.run(['./node_modules/.bin/convex', 'import', '--append', '--table', table, str(snapshot)],
                   check=True)


def create_batch(count=2):
    items = [
        CreateBatchItem(item_id=f'item-{i}', file_name=f'creative-{i}.mp4', media_kind='video')
        for i in range(count)
    ]
    return storage.create_batch(uuid4().hex, items, offer_outcomes=[]).batch_id


def finish(batch_id, index=0, **changes):
    return storage.finish_batch_item(batch_id, f'item-{index}', **{
        'status': 'complete', 'job_id': f'job-{index}', 'result': 'yellow',
        'message': 'Complete', **changes,
    })


def test_concurrent_completions_persist_every_item_and_claim_one_notification():
    batch_id = create_batch(300)
    with ThreadPoolExecutor(max_workers=3) as workers:
        completions = list(workers.map(lambda i: finish(batch_id, i, offer_outcomes=[], only_when_ready=True), range(300)))
    assert all(batch is None for batch, should_notify in completions if not should_notify)
    owners = [batch for batch, should_notify in completions if should_notify]
    assert len(owners) == 1
    assert all(item.status == 'complete' for item in owners[0].items)
    persisted = storage.get_batch(batch_id)
    assert [(item.job_id, item.status) for item in persisted.items] == [
        (f'job-{i}', 'complete') for i in range(300)
    ]
    assert persisted.notification_claim_id
    assert persisted.notification_claim_id == owners[0].notification_claim_id


def test_replayed_completion_preserves_the_batch_and_notification_claim(mutate):
    batch_id = create_batch()
    outcome = {'offerId': 'offer', 'offerName': 'Offer', 'evaluationState': 'evaluated',
               'overallStatus': 'yellow', 'message': 'Evaluated'}
    payload = {'batchId': batch_id, 'itemId': 'item-0',
               'jobId': 'job-0', 'status': 'complete', 'message': 'Complete', 'offerOutcomes': [outcome]}
    assert mutate('batches:finishItem', **payload)['shouldNotify'] is False
    before = storage.get_batch(batch_id)
    payload['offerOutcomes'] = [dict(reversed(outcome.items()))]
    assert mutate('batches:finishItem', **payload)['shouldNotify'] is False
    assert storage.get_batch(batch_id) == before

    _, should_notify = finish(batch_id, 1)
    assert should_notify
    claimed = storage.get_batch(batch_id)
    assert finish(batch_id, 1)[1] is False
    assert storage.get_batch(batch_id) == claimed


def test_late_failure_keeps_the_completed_item_in_the_batch_api():
    async def scenario():
        batch_id, item_id, sibling_id = [uuid4().hex for _ in range(3)]
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url='http://test') as client:
            created = await client.post('/api/batches', json={
                'batch_id': batch_id,
                'items': [{'item_id': item, 'file_name': 'creative.mp4', 'media_kind': 'video'}
                          for item in [item_id, sibling_id]],
            })
            created.raise_for_status()
            storage.finish_batch_item(batch_id, item_id, status='complete', job_id='job', result='green')
            expected = (await client.get(f'/api/batches/{batch_id}')).raise_for_status().json()
            assert expected['items'][0]['status'] == 'complete'
            late = await client.post(f'/api/batches/{batch_id}/items/{item_id}/failed',
                                     json={'message': 'Late worker failure'})
            assert late.raise_for_status().json()['items'][0]['status'] == 'complete'
            fetched = await client.get(f'/api/batches/{batch_id}')
            assert fetched.raise_for_status().json() == expected

    asyncio.run(scenario())


def test_retry_accepts_the_replacement_job_and_rejects_its_predecessor(mutate):
    batch_id = create_batch()
    finish(batch_id, status='upload_failed', result=None)
    legacy = mutate('batches:claimItemRetry', batchId=batch_id, itemId='item-0')
    assert legacy == {'claimed': False, 'status': 'upload_failed'}
    assert storage.claim_batch_item_retry(batch_id, 'item-0', 'replacement')
    claimed = storage.get_batch(batch_id)
    assert (claimed.items[0].job_id, claimed.items[0].status) == ('replacement', 'retrying')
    assert finish(batch_id)[1] is False
    assert storage.get_batch(batch_id) == claimed
    storage.update_batch_item(batch_id, 'item-0', job_id='replacement', status='queued')
    before = storage.get_batch(batch_id)
    assert finish(batch_id)[1] is False
    assert storage.get_batch(batch_id) == before
    finish(batch_id, job_id='replacement')
    changed, should_notify = finish(batch_id, job_id='replacement', result='red')
    assert changed.items[0].result == 'red'
    assert should_notify is False
    item = storage.get_batch(batch_id).items[0]
    assert (item.job_id, item.status, item.result) == ('replacement', 'complete', 'red')


@pytest.mark.parametrize(('attempts', 'should_notify', 'status'), [
    (0, True, 'claimed'), (3, False, 'failed_exhausted'),
])
def test_replaying_a_ready_pending_batch_respects_its_saved_attempts(tmp_path, attempts, should_notify, status):
    batch_id = uuid4().hex
    import_rows(tmp_path, 'reviewBatches', [{
        'batchId': batch_id, 'createdAt': 1, 'updatedAt': 1, 'expectedCount': 1,
        'notificationReady': True, 'notificationStatus': 'pending', 'notificationAttempts': attempts,
        'items': [{'itemId': 'item-0', 'fileName': 'creative.mp4', 'mediaKind': 'video',
                   'jobId': 'job-0', 'status': 'complete', 'message': 'Complete', 'result': 'yellow'}],
    }])
    assert finish(batch_id)[1] is should_notify
    saved = storage.get_batch(batch_id)
    assert saved.notification_status == status
    assert bool(saved.notification_claim_id) is should_notify


def test_missing_items_and_unauthorized_callers_do_not_mutate_batches():
    batch_id = create_batch()
    before = storage.get_batch(batch_id)
    with httpx.Client(base_url=storage.CONVEX_URL) as client:
        for item_id, secret, reason in [
            ('missing', storage.CONVEX_HTTP_SECRET, 'Batch item not found'),
            ('item-0', 'wrong', 'Unauthorized'),
        ]:
            response = client.post('/api/mutation', json={
                'path': 'batches:finishItem',
                'args': {'secret': secret, 'batchId': batch_id, 'itemId': item_id,
                         'status': 'complete', 'message': 'Complete'},
            })
            error = response.json()
            assert error['status'] == 'error'
            assert reason in error['errorMessage']
            assert storage.get_batch(batch_id) == before


def test_recovery_preserves_the_replacement_batch_for_every_delivery_order(tmp_path, mutate):
    orders = list(permutations(('finish replacement', 'fail old review', 'late upload failure')))
    cases = [(uuid4().hex, uuid4().hex, uuid4().hex, order) for order in orders]
    reviews = [{
        'jobId': old, 'batchId': batch, 'batchItemId': 'item', 'fileName': 'creative.mp4',
        'status': 'queued', 'reportReady': False, 'message': 'Queued',
        'progress': 0, 'createdAt': 1, 'updatedAt': 1,
    } for batch, old, _, _ in cases]
    owner_batch, owner_job = uuid4().hex, uuid4().hex
    reviews.append({**reviews[0], 'batchId': owner_batch, 'jobId': owner_job})
    reviews.extend({
        **reviews[0], 'jobId': replacement, 'batchId': batch, 'status': 'running_ocr', 'updatedAt': 2,
    } for batch, _, replacement, _ in cases)
    import_rows(tmp_path, 'reviews', reviews)
    item = {'itemId': 'item', 'fileName': 'creative.mp4', 'mediaKind': 'video'}
    for batch, old, replacement, order in cases:
        mutate('batches:createBatch', batchId=batch, items=[item])
        mutate('batches:updateItemStatus', batchId=batch, itemId='item', jobId=replacement,
             status='queued', message='Queued')
        expected_status = 'queued'
        for event in order:
            if event == 'finish replacement':
                result = mutate('batches:finishItem', batchId=batch, itemId='item', jobId=replacement,
                              status='complete', message='Complete')
                assert result['shouldNotify'], order
                expected_status = 'complete'
            elif event == 'fail old review':
                result = mutate('reviews:failInterrupted', snapshots=[{'jobId': old, 'expectedUpdatedAt': 1}],
                              message='Missing media')
                assert result['failedJobIds'] == [old], order
            else:
                mutate('batches:updateItemStatus', batchId=batch, itemId='item',
                     status='upload_failed', message='Late upload failure')
            stored = mutate('batches:createBatch', batchId=batch, items=[item])['items'][0]
            assert (stored['job_id'], stored['status']) == (replacement, expected_status), (order, event)
            visible = storage.get_batch(batch).items[0]
            visible_status = 'complete' if expected_status == 'complete' else 'running_ocr'
            assert (visible.job_id, visible.status) == (replacement, visible_status), (order, event)

    mutate('batches:createBatch', batchId=owner_batch, items=[item])
    mutate('batches:updateItemStatus', batchId=owner_batch, itemId='item', jobId=owner_job,
         status='queued', message='Queued')
    failed = mutate('reviews:failInterrupted', snapshots=[{'jobId': owner_job, 'expectedUpdatedAt': 1}],
                  message='Missing media')
    assert failed['failedJobIds'] == [owner_job]
    current = storage.get_batch(owner_batch).items[0]
    assert (current.job_id, current.status) == (owner_job, 'failed')


def test_automation_recovery_preserves_a_replacement_batch(tmp_path, mutate):
    batch = create_batch()
    finish(batch, job_id='replacement')
    storage.update_batch_item(batch, 'item-1', status='queued', job_id='current')
    run = uuid4().hex
    import_rows(tmp_path, 'automationRuns', [{
        'runId': run, 'automationId': 'automation', 'batchId': batch, 'status': 'queued',
        'jobIds': ['stale', 'current'], 'createdAt': 1, 'updatedAt': 1, 'leaseExpiresAt': 1,
        'matchedCount': 2, 'queuedCount': 2, 'scheduledFor': '2026-10-22', 'message': 'Queued',
    }])
    import_rows(tmp_path, 'automationJobStates', [{
        'batchId': batch, 'batchItemId': item, 'jobId': job, 'runId': run, 'status': 'queued', 'updatedAt': 1,
    } for item, job in [('item-0', 'stale'), ('item-1', 'current')]])
    assert mutate('automations:recoverInterrupted')['processed'] == 1
    stored = storage.get_batch(batch)
    assert [(item.job_id, item.status) for item in stored.items] == [
        ('replacement', 'complete'), ('current', 'failed'),
    ]


def test_full_admin_batch_progress_and_limit(tmp_path):
    batch_id = uuid4().hex
    items = [{'item_id': uuid4().hex, 'file_name': f'{i}.png', 'media_kind': 'image'} for i in range(301)]
    jobs = [uuid4().hex for _ in range(300)]

    async def scenario():
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url='http://test') as client:
            payload = {'batch_id': batch_id, 'offer_ids': ['acp'], 'items': items}
            assert (await client.post('/api/batches', json=payload)).status_code == 400
            created = await client.post('/api/batches', json={**payload, 'items': items[:300]})
            assert created.raise_for_status().json()['expected_count'] == 300
            import_rows(tmp_path, 'reviews', [{
                'batchId': batch_id, 'batchItemId': item['item_id'], 'jobId': job,
                'fileName': item['file_name'], 'createdAt': 1, 'updatedAt': 1, 'message': 'Processing',
                'status': 'running_ocr', 'progress': i % 100, 'reportReady': False,
            } for i, (job, item) in enumerate(zip(jobs, items))])
            response = await client.get(f'/api/batches/{batch_id}/progress')
            rows = response.raise_for_status().json()
            assert {row['job_id']: row['progress'] for row in rows} == {job: i % 100 for i, job in enumerate(jobs)}
            assert [item.job_id for item in storage.get_batch(batch_id).items] == jobs

    asyncio.run(scenario())


def test_full_partner_batch_is_saved_once_and_read_in_submission_order():
    partner = partner_api.create_api_partner(partner_api.ApiPartnerInput(
        name='Batch test', allowed_offer_ids=['acp'], unlimited_concurrency=True, monthly_review_limit=300,
    ))
    key = partner_api.issue_api_key(partner['partner_id'], partner_api.ApiKeyInput(
        name='Batch test', scopes=['reviews:create', 'reviews:read'],
    ))
    headers = {'Authorization': f"Bearer {key['token']}", 'Idempotency-Key': uuid4().hex}
    ids = [f'asset-{i}' for i in range(300)]
    payload = {'offer_name': 'acp', 'creatives': [
        {'asset_id': asset, 'creative_name': asset, 'media_url': f'https://cdn.example.com/{asset}.png'}
        for asset in ids
    ]}

    async def scenario():
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url='http://test', headers=headers) as client:
            result = await client.post('/api/v1/jobs', json=payload)
            assert result.status_code == 202, result.text[:500]
            batch = result.json()
            assert batch['counts']['queued'] == batch['total'] == 300
            assert [row['asset_id'] for row in batch['assets']] == ids
            replay = await client.post('/api/v1/jobs', json=payload)
            assert replay.raise_for_status().json() == batch
            assert (await client.get(batch['status_url'])).raise_for_status().json() == batch
            colors = await client.post('/api/v1/assets/status-colors', json={'asset_ids': ids})
            assert [row['asset_id'] for row in colors.raise_for_status().json()['data']] == ids
            over_quota = await client.post('/api/v1/jobs', json=payload, headers={'Idempotency-Key': uuid4().hex})
            assert over_quota.status_code == 429

    asyncio.run(scenario())


def test_full_batch_can_be_released_and_shared_without_dropping_items(tmp_path, mutate):
    batch_id = uuid4().hex
    jobs = [uuid4().hex for _ in range(300)]
    items = [{'jobId': job, 'itemId': uuid4().hex, 'status': 'complete', 'message': 'Complete',
              'fileName': f'{i}.png', 'mediaKind': 'image'} for i, job in enumerate(jobs)]
    import_rows(tmp_path, 'reviewBatches', [{
        'batchId': batch_id, 'createdAt': 1, 'updatedAt': 1, 'expectedCount': len(items),
        'notificationReady': True, 'notificationStatus': 'sent', 'items': items,
    }])
    rows = [{'jobId': job, 'batchId': batch_id, 'createdAt': 1, 'updatedAt': 1, 'status': 'complete'}
            for job in jobs]
    prior_attempts = [{**rows[0], 'jobId': uuid4().hex, 'status': 'failed', 'reportReady': False,
                       'progress': 100, 'fileName': 'old.png', 'message': 'Failed'} for _ in range(2)]
    import_rows(tmp_path, 'reviews', prior_attempts + [
        {**row, 'reportReady': True, 'progress': 100, 'message': 'Complete', 'fileName': item['fileName'],
         'releasedOfferIds': [], 'offerIds': ['batch-test']} for row, item in zip(rows, items)
    ])
    import_rows(tmp_path, 'reviewOfferStats', [
        {**row, 'offerId': 'batch-test', 'hasCreative': True, 'resultStatus': 'green', 'withheld': True}
        for row in rows
    ])
    assert set(storage.get_batch_offer_summaries(jobs)) == set(jobs)
    selection = storage._convex_call('query', 'reviewReleases:getSelection', {'batchId': batch_id})
    assert set(selection['job_ids']) == set(jobs)
    result = mutate('reviewReleases:release', jobIds=jobs, offerIds=['batch-test'], confirmed=True, releasedBy='admin')
    assert result['released'] == len(jobs)
    options = storage._convex_call('query', 'releaseEmails:batches', {
        'offerId': 'batch-test', 'cursor': None, 'initialBatchId': batch_id,
    })
    assert options['batches'][0]['count'] == 300
    token = uuid4().hex
    mutate('workspaces:createShare', shareId=uuid4().hex, tokenHash=token, ownerKey='admin', title='Test',
           expiresAt=storage.now_ms()+60_000, items=[{'jobId': job, 'offerId': 'batch-test'} for job in jobs])
    share = storage._convex_call('query', 'workspaces:getShare', {'tokenHash': token})
    assert [item['jobId'] for item in share['items']] == jobs


def test_automation_claims_attaches_and_releases_all_300_files(tmp_path, mutate):
    scope = {'automationId': uuid4().hex, 'runId': uuid4().hex}
    import_rows(tmp_path, 'automationRuns', [{
        **scope, 'status': 'running', 'jobIds': [], 'createdAt': 1, 'updatedAt': 1,
        'leaseExpiresAt': storage.now_ms()+60_000, 'matchedCount': 0, 'queuedCount': 0,
        'scheduledFor': '2026-12-17', 'message': 'Scanning',
    }])
    files = [{'fileId': uuid4().hex, 'fileName': f'{i}.png', 'modifiedTime': 'today', 'jobId': uuid4().hex}
             for i in range(300)]
    assert mutate('automations:claimFiles', **scope, files=files) == files
    batch_id = uuid4().hex
    mapping = [{'batchId': batch_id, 'jobId': f['jobId'], 'batchItemId': uuid4().hex} for f in files]
    assert mutate('automations:attachBatchItems', **scope, items=mapping)['attached'] == 300
    claimed = [{'fileId': f['fileId'], 'modifiedTime': f['modifiedTime']} for f in files]
    assert mutate('automations:releaseFiles', **scope, files=claimed)['released'] == 300


def test_client_history_past_1000_includes_whole_batches_and_respects_publishers(tmp_path):
    offer, publisher, batch = uuid4().hex, uuid4().hex, uuid4().hex
    jobs = [uuid4().hex for _ in range(1010)]
    items = [{'jobId': job, 'itemId': uuid4().hex, 'status': 'complete', 'message': 'Done',
              'fileName': f'{i}.jpg', 'mediaKind': 'image'} for i, job in enumerate(jobs[:3])]
    import_rows(tmp_path, 'reviewBatches', [{
        'batchId': batch, 'createdAt': 1, 'updatedAt': 1, 'expectedCount': 3, 'sourceLabel': 'Winter campaign',
        'notificationReady': True, 'notificationStatus': 'sent', 'items': items,
    }])
    import_rows(tmp_path, 'reviewOfferStats', [
        {'offerId': offer, 'jobId': job, 'createdAt': i+1, 'updatedAt': i+1, 'status': 'complete',
         'hasCreative': True, 'fileName': f'{i}.jpg', 'previewReady': True, 'resultStatus': 'red',
         **({'batchId': batch} if i < 3 else {}), **({'withheld': True} if i == 2 else {})}
        for i, job in enumerate(jobs)
    ])
    import_rows(tmp_path, 'publisherSubmissions', [
        {'clientId': offer, 'publisherId': publisher, 'jobId': job, 'createdAt': i+1}
        for i, job in enumerate(jobs) if i != 1
    ])
    import_rows(tmp_path, 'clientReviewDecisions', [
        {'clientId': offer, 'offerId': offer, 'jobId': jobs[0], 'createdAt': 1, 'updatedAt': 1,
         'decidedAt': 1, 'decision': 'approved'}
    ])
    page = storage.client_history_page(offer, offer, {})
    assert len(page['reviews']) == 100 and page['summary']['total'] == 1009
    assert page['summary']['approved'] == 1 and page['summary']['pending'] == 1008
    assert page['summary']['status'] == {'green': 1, 'yellow': 0, 'red': 1008}
    older = storage.client_history_page(offer, offer, {'cursor': page['nextCursor']})
    assert len(older['reviews']) == 100
    assert not set(page['matchedIds']).intersection(older['matchedIds'])
    found = storage.client_history_page(offer, offer, {'search': 'WINTER', 'end': 2, 'decision': 'approved'})
    assert found['matchedIds'] == [jobs[0]] and found['summary']['total'] == 2
    assert {r['jobId'] for r in found['reviews']} == set(jobs[:2])
    assert {r['jobId'] for r in storage.list_client_reviews(offer, offer, batch_id=batch)} == set(jobs[:2])
    for preview, expected in [(None, {jobs[0]}), (publisher, {jobs[0], jobs[2]})]:
        scope = dict(publisher_id=publisher, preview_publisher_id=preview)
        found = storage.client_history_page(offer, offer, {'search': 'winter'}, **scope)
        assert set(found['matchedIds']) == expected
        assert {r['jobId'] for r in storage.list_client_reviews(offer, offer, batch_id=batch, **scope)} == expected
