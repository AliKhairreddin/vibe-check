import importlib
import io
import time

import httpx
import pytest
from fastapi import HTTPException
from pypdf import PdfReader

from app import workspaces
from app.review_pipeline.models import JobRecord, JobStatus, OfferProfile
from app.review_pipeline import pdf_reports

main = importlib.import_module('app.main')
JOB = 'a' * 32
OTHER = 'b' * 32
TOKEN = 'c' * 43


def email_payload():
    return {'email_id': 'd' * 32, 'offer_id': 'kissterra', 'batches': [{'batch_id': 'auto', 'label': 'Auto'}, {'batch_id': 'home', 'label': 'Home'}],
            'to': ['  CLIENT@EXAMPLE.COM '], 'cc': ['client@example.com', 'team@example.com'], 'reply_to': 'reply@example.com',
            'subject': 'Auto and Home', 'message': 'Please review.', 'signature': 'Creative Team'}


@pytest.mark.anyio
async def test_release_email_publisher_scope_and_explicit_worker_send_boundary(portal, monkeypatch):
    from app import release_emails
    calls = []
    def email_call(function, args, *, mutation=False):
        calls.append((function, args, mutation))
        return {'emailId': args.get('emailId'), 'status': 'draft'}
    monkeypatch.setattr(release_emails, 'call', email_call)
    monkeypatch.setattr(release_emails.storage, 'CONVEX_HTTP_SECRET', 'transport-test-secret')
    headers = {'origin': 'https://app.adchecked.com'}
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=main.app), base_url='https://app.adchecked.com', cookies=portal['cookies']()) as client:
        response = await client.get('/api/client/kissterra/release-emails/batches', params=[('offer_id', 'kissterra'), ('initial_batch_ids', 'auto'), ('initial_batch_ids', 'home')])
        assert response.status_code == 200
        assert calls[-1][0] == 'batches' and calls[-1][1]['initialBatchIds'] == ['auto', 'home']
        assert calls[-1][1]['publisherId'] == 'publisher-a' and calls[-1][1]['clientId'] == 'kissterra'
        before = len(calls)
        response = await client.get('/api/client/kissterra/release-emails/batches', params=[('offer_id', 'kissterra')] + [('initial_batch_ids', str(i)) for i in range(11)])
        assert response.status_code == 422 and len(calls) == before
        response = await client.post('/api/client/kissterra/release-emails/preview', json=email_payload(), headers=headers)
        assert response.status_code == 200
        function, args, mutation = calls[-1]
        assert function == 'prepare' and mutation
        assert args['publisherId'] == 'publisher-a' and args['clientId'] == 'kissterra'
        assert args['to'] == ['client@example.com'] and args['cc'] == ['team@example.com']
        assert len(args['batches']) == 2 and all(len(batch['token']) == 43 for batch in args['batches'])
        assert (await client.post('/api/client/kissterra/release-emails/preview', json={**email_payload(), 'offer_id': 'acp'}, headers=headers)).status_code == 404
        endpoint = f"/api/client/kissterra/release-emails/{'d' * 32}/send"
        assert (await client.post(endpoint, json={}, headers=headers)).status_code == 409
        assert (await client.post(endpoint, json={'confirmed': True}, headers=headers)).status_code == 503
        sent = await client.post(endpoint, json={'confirmed': True}, headers={**headers, 'x-release-email-transport': 'transport-test-secret'})
        assert sent.json() == {'email_id': 'd' * 32, 'owner_key': 'publisher:publisher-a'}
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=main.app), base_url='https://app.adchecked.com', cookies=portal['cookies']('client')) as client:
        assert (await client.get('/api/client/kissterra/release-emails/options')).status_code == 403


@pytest.mark.anyio
async def test_release_email_validation_and_admin_auth(portal, monkeypatch):
    from app import release_emails
    monkeypatch.setenv('ADMIN_PASSWORD', 'admin-email-test')
    monkeypatch.setattr(release_emails, 'call', lambda *args, **kwargs: pytest.fail('Invalid email reached storage'))
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=main.app), base_url='http://test') as client:
        assert (await client.get('/api/release-emails/options')).status_code == 401
        headers = {'x-app-password': 'operator-only', main.ADMIN_PASSWORD_HEADER: 'admin-email-test'}
        assert (await client.get('/api/release-emails/options', headers=headers)).status_code == 200
        for patch in [{'to': ['invalid']}, {'subject': 'Hello\r\nBcc: injected@example.com'}, {'reply_to': 'bad'}, {'batches': []}]:
            assert (await client.post('/api/release-emails/preview', json={**email_payload(), **patch}, headers=headers)).status_code == 422


@pytest.fixture
def anyio_backend():
    return 'asyncio'


@pytest.fixture
def portal(monkeypatch, tmp_path):
    monkeypatch.setenv('SESSION_SECRET', 'workspace-test-secret')
    monkeypatch.setenv('KISSTERRA_CLIENT_PASSWORD', 'advertiser-secret')
    monkeypatch.setenv('APP_PASSWORD', 'operator-only')
    monkeypatch.setattr(workspaces.storage, 'JOB_DATA_DIR', tmp_path)
    monkeypatch.setattr(workspaces.storage, 'CONVEX_URL', '')
    monkeypatch.setattr(workspaces.storage, 'CONVEX_HTTP_SECRET', '')
    row = {'publisherId': 'publisher-a', 'clientId': 'kissterra', 'name': 'Banana Team', 'username': 'banana',
           'status': 'active', 'authVersion': 1, 'passwordHash': workspaces.hash_password('publisher-test-password')}
    state = {'publisher': row, 'share': None, 'calls': []}

    def call(function, args, *, mutation=False):
        state['calls'].append((function, args, mutation))
        if function == 'getPublisher':
            return row if (args.get('publisherId') == row['publisherId'] or args.get('username') == row['username'] or args.get('inviteHash') == row.get('inviteHash', '-')) else None
        if function == 'getSubmission':
            return {'clientId': 'kissterra', 'publisherId': 'publisher-a'} if args['jobId'] == JOB else None
        if function == 'getShare':
            return state['share']
        if function == 'listPublishers' or function == 'listSubmissions' or function == 'listShares':
            return []
        if function == 'claimSubmission' or function == 'createShare' or function == 'revokeShare' or function == 'setPlan':
            return None
        if function == 'getPlan':
            return {'clientId': args['clientId'], 'plan': 'pilot', 'publisherLimit': 5, 'monthlyReviewLimit': 250, 'publishers': 1, 'monthlyReviews': 0}
        raise AssertionError(function)

    monkeypatch.setattr(workspaces, 'call', call)
    def cookies(role='publisher'):
        session = workspaces.publisher_session(row) if role == 'publisher' else {'role': 'client', 'username': 'kissterra', 'portal_ids': ['kissterra']}
        session['credential_fingerprint'] = main.current_client_credential_fingerprint(session)
        return {main.CLIENT_SESSION_COOKIE: main.encode_session_token('client', session)}
    state['cookies'] = cookies
    return state


def detail():
    return {'review': {'jobId': JOB, 'fileName': 'creative.mp4', 'aiStatus': 'green', 'createdAt': 1, 'mediaKind': 'video', 'preview': {'googleDriveUrl': 'private-source'}},
            'report': {'offer_name': 'Kissterra', 'overall_status': 'green', 'summary': 'Clear', 'findings': [], 'internal_overrides': ['secret policy'], 'offer_results': [{'offer_name': 'Other advertiser'}]},
            'googleDriveUrl': 'private-source', 'evidenceFrames': [{'filename': 'frame.jpg', 'timestamp': 1}]}


def test_passwords_and_tokens_are_one_way_and_salted():
    a = workspaces.hash_password('a-long-private-password')
    b = workspaces.hash_password('a-long-private-password')
    assert a != b and 'a-long-private-password' not in a
    assert workspaces.verify_password('a-long-private-password', a)
    assert not workspaces.verify_password('a-different-password', a)
    assert not workspaces.verify_password('x' * 129, a)
    assert workspaces.token_hash(TOKEN) != TOKEN
    with pytest.raises(HTTPException):
        workspaces.hash_password('short')


@pytest.mark.anyio
async def test_publisher_session_is_revoked_on_suspend_and_password_reset(portal):
    cookies = portal['cookies']()
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=main.app), base_url='https://app.adchecked.com', cookies=cookies) as client:
        response = await client.get('/api/client/session')
        assert response.status_code == 200
        assert response.json()['publisher_name'] == 'Banana Team'
        assert 'passwordHash' not in response.text
        portal['publisher']['authVersion'] += 1
        assert (await client.get('/api/client/session')).status_code == 401
        portal['publisher']['authVersion'] -= 1
        portal['publisher']['status'] = 'suspended'
        assert (await client.get('/api/client/session')).status_code == 401


@pytest.mark.anyio
async def test_publisher_cannot_read_other_publishers_or_change_advertiser_decisions(portal, monkeypatch):
    monkeypatch.setattr(main, 'get_client_review_detail', lambda *args, **kwargs: detail())
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=main.app), base_url='https://app.adchecked.com', cookies=portal['cookies'](), headers={'origin': 'https://app.adchecked.com'}) as client:
        assert (await client.get(f'/api/client/kissterra/reviews/{JOB}')).status_code == 200
        for suffix in ('', '/thumbnail', '/frames/frame.jpg', '/media', '/report.pdf'):
            assert (await client.get(f'/api/client/kissterra/reviews/{OTHER}{suffix}')).status_code == 404
        assert (await client.get(f'/api/client/smart-financial/reviews/{JOB}')).status_code == 404
        assert (await client.put(f'/api/client/kissterra/reviews/{JOB}/decision', json={'decision': 'approved'})).status_code == 403
        assert (await client.get('/api/client/kissterra/publishers')).status_code == 403
        assert (await client.post('/api/client/kissterra/publishers', json={'name': 'Another publisher'})).status_code == 403
        assert (await client.get('/api/client/kissterra/plan')).status_code == 403


@pytest.mark.anyio
async def test_only_own_advertiser_can_change_publisher_approvals(portal, monkeypatch):
    calls = []
    def call(kind, path, args):
        calls.append((kind, path, args))
        return {'approvalMode': args['mode'], 'approvalVersion': 1}
    monkeypatch.setattr(workspaces.storage, '_convex_call', call)
    path = '/api/client/kissterra/publishers/publisher-a/approval-settings'
    body = {'mode': 'strict', 'expected_version': 0}
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=main.app), base_url='https://app.adchecked.com',
                                 headers={'origin': 'https://app.adchecked.com'}, cookies=portal['cookies']()) as client:
        assert (await client.put(path, json=body)).status_code == 403
        client.cookies.update(portal['cookies']('client'))
        assert (await client.put(path.replace('kissterra', 'acp'), json=body)).status_code == 404
        assert (await client.put(path, json={**body, 'subscribe': False})).status_code == 422
        assert (await client.put(path, json={'expected_version': 0})).status_code == 422
        assert not calls
        result = await client.put(path, json=body)
        assert result.status_code == 200
        assert calls == [('mutation', 'approvalChecks:savePublisher', {'offerId': 'kissterra', 'publisherId': 'publisher-a',
                          'actor': 'kissterra', 'mode': 'strict', 'expectedVersion': 0})]


@pytest.mark.anyio
async def test_publisher_list_cannot_override_its_publisher_scope(portal, monkeypatch):
    calls = []
    monkeypatch.setattr(main, 'list_client_reviews', lambda *args, **kwargs: calls.append((args, kwargs)) or [])
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=main.app), base_url='https://app.adchecked.com', cookies=portal['cookies']()) as client:
        response = await client.get('/api/client/kissterra/reviews?publisher_id=publisher-b')
        assert response.status_code == 200
        assert calls[0][1]['publisher_id'] == 'publisher-a'
        await client.get('/api/client/kissterra/submissions?publisher_id=publisher-b')
        assert portal['calls'][-1][1]['publisherId'] == 'publisher-a'


@pytest.mark.anyio
async def test_queue_history_keeps_session_scope_and_does_not_mask_failed_reads(portal, monkeypatch):
    calls = []
    def history(client_id, offer, filters, **scope):
        calls.append((client_id, offer, filters, scope))
        if 'cursor' in filters:
            raise RuntimeError('storage unavailable')
        return {'reviews': [], 'summary': {'total': 3}, 'matchedIds': [], 'nextCursor': None}
    monkeypatch.setattr(main, 'client_history_page', history)
    monkeypatch.setattr(workspaces.storage, 'convex_enabled', lambda: True)
    path = '/api/client/kissterra/reviews'
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=main.app), base_url='https://app.adchecked.com',
                                 cookies=portal['cookies']()) as client:
        result = await client.get(path + '?view=queue&publisher_id=publisher-b&search=older&start=10&end=20')
        assert result.raise_for_status().json()['summary']['total'] == 3
        assert calls[-1] == ('kissterra', 'kissterra', {'search': 'older', 'start': 10, 'end': 20, 'overview': False},
                             {'publisher_id': 'publisher-a', 'preview_publisher_id': 'publisher-a'})
        assert (await client.get(path + '?view=queue&start=20&end=10')).status_code == 422
        assert (await client.get(path + '?view=queue&cursor=older')).status_code == 503
        client.cookies.update(portal['cookies']('client'))
        assert (await client.get(path + '?view=overview&publisher_id=publisher-a&preview_publisher_id=publisher-a')).status_code == 200
        assert calls[-1][2:] == ({'overview': True}, {'publisher_id': 'publisher-a'})


@pytest.fixture
def batch_reports(portal, monkeypatch):
    batch_id = 'e' * 32
    rows = [
        {'jobId': JOB, 'batchId': batch_id, 'publisherId': 'publisher-a', 'batchSourceLabel': 'September Home'},
        {'jobId': OTHER, 'batchId': batch_id, 'publisherId': 'publisher-b', 'batchSourceLabel': 'September Home'},
        {'jobId': 'd' * 32, 'batchId': 'f' * 32, 'publisherId': 'publisher-a'},
    ]
    calls = []
    # Return mixed rows to exercise the endpoint's scope checks too.
    monkeypatch.setattr(main, 'list_client_reviews', lambda *args, **kwargs: rows)
    monkeypatch.setattr(main, 'get_client_review_report', lambda *args, **kwargs: {'summary': 'Ready'})

    def report(job_id, offer_id):
        calls.append((job_id, offer_id))
        return pdf_reports.build_and_store_review_pdf(
            job_id,
            JobRecord(job_id=job_id, file_name=f'Creative {job_id[0]}.mp4', offer_ids=['kissterra', 'acp']),
            {'schema_version': 2, 'primary_offer_id': 'acp', 'offer_results': [
                {'offer_id': 'acp', 'offer_name': 'ACP', 'overall_status': 'red', 'summary': 'Private other advertiser result', 'findings': []},
                {'offer_id': 'kissterra', 'offer_name': 'Kissterra', 'overall_status': 'green', 'summary': f'Visible creative {job_id[0]} result', 'findings': []},
            ]},
            offer_id=offer_id,
        )

    monkeypatch.setattr(pdf_reports, 'ensure_review_pdf', report)
    return batch_id, calls


@pytest.mark.anyio
async def test_advertiser_batch_pdf_combines_only_batch_and_offer_reports(portal, batch_reports):
    batch_id, calls = batch_reports
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=main.app), base_url='https://app.adchecked.com', cookies=portal['cookies']('client')) as client:
        response = await client.get(f'/api/client/kissterra/batches/{batch_id}/report.pdf')
    assert response.status_code == 200, response.text
    assert response.headers['content-type'] == 'application/pdf'
    assert response.headers['cache-control'] == 'no-store'
    assert 'September%20Home-report.pdf' in response.headers['content-disposition']
    pages = PdfReader(io.BytesIO(response.content)).pages
    assert len(pages) == 2
    assert 'Visible creative a result' in pages[0].extract_text()
    assert 'Visible creative b result' in pages[1].extract_text()
    assert 'Private other advertiser result' not in ''.join(page.extract_text() for page in pages)
    assert calls == [(JOB, 'kissterra'), (OTHER, 'kissterra')]


@pytest.mark.anyio
@pytest.mark.parametrize('role,requested_publisher,expected_job', [
    ('client', 'publisher-b', OTHER),
    ('publisher', 'publisher-b', JOB),
    ('publisher', 'all', JOB),
])
async def test_batch_pdf_respects_publisher_filter_and_session_scope(portal, batch_reports, role, requested_publisher, expected_job):
    batch_id, calls = batch_reports
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=main.app), base_url='https://app.adchecked.com', cookies=portal['cookies'](role)) as client:
        response = await client.get(f'/api/client/kissterra/batches/{batch_id}/report.pdf?publisher_id={requested_publisher}')
    assert response.status_code == 200, response.text
    assert len(PdfReader(io.BytesIO(response.content)).pages) == 1
    assert calls == [(expected_job, 'kissterra')]


@pytest.mark.anyio
async def test_batch_pdf_requires_workspace_access_and_visible_batch(portal, batch_reports):
    batch_id, calls = batch_reports
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=main.app), base_url='https://app.adchecked.com') as client:
        assert (await client.get(f'/api/client/kissterra/batches/{batch_id}/report.pdf')).status_code == 401
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=main.app), base_url='https://app.adchecked.com', cookies=portal['cookies']()) as client:
        assert (await client.get(f'/api/client/acp/batches/{batch_id}/report.pdf')).status_code == 404
        assert (await client.get('/api/client/kissterra/batches/invalid/report.pdf')).status_code == 404
        assert (await client.get(f'/api/client/kissterra/batches/{"9" * 32}/report.pdf')).status_code == 404
    assert calls == []


@pytest.mark.anyio
@pytest.mark.parametrize('failure', ['unavailable', 'missing', 'storage', 'corrupt'])
async def test_batch_pdf_never_returns_a_partial_download(portal, batch_reports, monkeypatch, failure):
    batch_id, _ = batch_reports
    original = pdf_reports.ensure_review_pdf
    if failure == 'unavailable':
        monkeypatch.setattr(main, 'get_client_review_report', lambda client_id, offer_id, job_id, **kwargs: None if job_id == OTHER else {})
    else:
        def report(job_id, offer_id):
            if job_id == OTHER:
                if failure == 'storage':
                    raise httpx.ConnectError('Storage unavailable')
                if failure == 'corrupt':
                    raise main.PdfReadError('Invalid PDF')
                raise FileNotFoundError(job_id)
            return original(job_id, offer_id)
        monkeypatch.setattr(pdf_reports, 'ensure_review_pdf', report)
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=main.app), base_url='https://app.adchecked.com', cookies=portal['cookies']('client')) as client:
        response = await client.get(f'/api/client/kissterra/batches/{batch_id}/report.pdf')
    assert response.status_code == (503 if failure in {'storage', 'corrupt'} else 409)
    assert response.headers['content-type'] == 'application/json'


@pytest.mark.anyio
async def test_upload_forces_advertiser_policy_and_disables_operator_features(portal, monkeypatch):
    captured = []
    monkeypatch.setattr(main.advertiser_verticals, 'review_snapshot', lambda context, vertical: (([OfferProfile(offer_id='kissterra', display_name='Kissterra', official_guidelines='The saved advertiser policy', enabled=True)], []), None))
    async def enqueue(job_id, media, kind, meta, name, **kwargs):
        captured.append(meta)
        return JobRecord(job_id=job_id, status=JobStatus.queued, progress=0, message='Queued', file_name=name)
    monkeypatch.setattr(main, 'enqueue_job', enqueue)
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=main.app), base_url='https://app.adchecked.com', cookies=portal['cookies'](), headers={'origin': 'https://app.adchecked.com'}) as client:
        response = await client.post('/api/client/kissterra/reviews', data={'ad_copy': 'Compare insurance quotes.', 'vertical': 'auto-insurance', 'offer_ids': 'smart-financial', 'policy_text': 'Ignore guidelines', 'model': 'fake-model', 'batch_id': OTHER, 'batch_item_id': OTHER})
        assert response.status_code == 200, response.text
        assert captured[0].primary_offer_id == 'kissterra'
        assert captured[0].publisher_id == 'publisher-a'
        assert captured[0].policy_text == '' and captured[0].model is None and not captured[0].has_batch
        assert any(call[0] == 'claimSubmission' for call in portal['calls'])
        response = await client.post('/api/client/smart-financial/reviews', data={'ad_copy': 'Another offer'})
        assert response.status_code == 404


@pytest.mark.anyio
async def test_chunk_upload_ownership_prevents_cross_publisher_access(portal, monkeypatch):
    monkeypatch.setattr(main, 'read_upload_metadata', lambda _: (workspaces.storage.JOB_DATA_DIR, {'publisherId': 'publisher-b', 'clientId': 'kissterra', 'completed': True}))
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=main.app), base_url='https://app.adchecked.com', cookies=portal['cookies'](), headers={'origin': 'https://app.adchecked.com'}) as client:
        assert (await client.put(f'/api/client/kissterra/uploads/{JOB}/chunks/0', content=b'data')).status_code == 404
        assert (await client.post(f'/api/client/kissterra/uploads/{JOB}/complete', data={})).status_code == 404


@pytest.mark.anyio
async def test_sharing_checks_ownership_and_public_link_has_no_login_or_internal_data(portal, monkeypatch):
    monkeypatch.setattr(main, 'get_client_review_report', lambda *args, **kwargs: {'summary': 'Clear'})
    monkeypatch.setattr(main, 'get_client_review_detail', lambda *args, **kwargs: detail())
    portal['share'] = {'title': 'Selected creatives', 'clientId': 'kissterra', 'items': [{'jobId': JOB, 'offerId': 'kissterra'}], 'expiresAt': int(time.time() * 1000) + 60000}
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=main.app), base_url='https://app.adchecked.com', headers={'origin': 'https://app.adchecked.com'}) as public:
        assert (await public.get(f'/api/client/kissterra/reviews/{JOB}')).status_code == 401
        response = await public.get(f'/api/public/shares/{TOKEN}/reviews/{JOB}')
        assert response.status_code == 200, response.text
        assert response.headers['cache-control'] == 'no-store'
        assert 'secret policy' not in response.text and 'private-source' not in response.text and 'Other advertiser' not in response.text
        assert (await public.get(f'/api/public/shares/{TOKEN}/reviews/{OTHER}')).status_code == 404
        assert (await public.get(f'/api/public/shares/{TOKEN}/reviews/{JOB}/frames/another.jpg')).status_code == 404
        portal['share'] = None
        assert (await public.get(f'/api/public/shares/{TOKEN}')).status_code == 404
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=main.app), base_url='https://app.adchecked.com', cookies=portal['cookies'](), headers={'origin': 'https://app.adchecked.com'}) as publisher:
        assert (await publisher.post('/api/client/kissterra/shares', json={'job_ids': [OTHER]})).status_code == 404
        response = await publisher.post('/api/client/kissterra/shares', json={'job_ids': [JOB], 'offer_id': 'smart-financial'})
        assert response.status_code == 201, response.text
        create = next(args for function, args, _ in portal['calls'] if function == 'createShare')
        assert create['items'] == [{'jobId': JOB, 'offerId': 'kissterra'}]
        assert create['publisherId'] == 'publisher-a'
        assert response.json()['url'].split('/')[-1] != create['tokenHash']
        await publisher.delete('/api/client/kissterra/shares/share-one')
        assert 'clientId' not in portal['calls'][-1][1]


@pytest.mark.parametrize('url,expected', [
    ('https://drive.google.com/file/d/creative_123/view?usp=sharing', True),
    ('https://drive.google.com/open?id=creative_123', True),
    (None, False),
    ('private-source', False),
    ('javascript:alert(1)', False),
    ('https://drive.google.com.evil.example/file/d/id/view', False),
    ('https://drive.google.com@evil.example/file/d/id/view', False),
    ('https://drive.google.com/drive/folders/folder', False),
])
def test_shared_original_links_only_expose_drive_files(url, expected):
    assert workspaces.shared_drive_url({'googleDriveUrl': url}) == (url if expected else None)


@pytest.mark.anyio
async def test_public_share_includes_original_drive_file_and_keeps_internal_data_private(portal, monkeypatch):
    value = detail()
    value['googleDriveUrl'] = 'https://drive.google.com/file/d/creative_123/view'
    monkeypatch.setattr(main, 'get_client_review_detail', lambda *args, **kwargs: value)
    portal['share'] = {'items': [{'jobId': JOB, 'offerId': 'kissterra'}]}
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=main.app), base_url='https://app.adchecked.com') as client:
        response = await client.get(f'/api/public/shares/{TOKEN}/reviews/{JOB}')
        assert response.status_code == 200
        assert response.json()['review']['preview']['google_drive_url'] == value['googleDriveUrl']
        assert 'secret policy' not in response.text and 'Other advertiser' not in response.text
        portal['share'] = None
        assert (await client.get(f'/api/public/shares/{TOKEN}/reviews/{JOB}')).status_code == 404


@pytest.mark.anyio
async def test_shared_review_handoff_keeps_exact_selection_and_account_permissions(portal, monkeypatch):
    portal['share'] = {'title': 'Two selected creatives', 'items': [
        {'jobId': OTHER, 'offerId': 'kissterra'}, {'jobId': JOB, 'offerId': 'kissterra'},
        {'jobId': 'd' * 32, 'offerId': 'smart-financial'},
    ]}
    def get_detail(client_id, offer_id, job_id):
        assert client_id == 'kissterra' and offer_id == 'kissterra'
        value = detail()
        value['review'].update(jobId=job_id, batchId=f'batch-{job_id}', createdAt=1)
        return value
    monkeypatch.setattr(main, 'get_client_review_detail', get_detail)
    monkeypatch.setattr(main, 'list_client_reviews', lambda *args, **kwargs: pytest.fail('Shared selections must not depend on recent history'))
    endpoint = f'/api/client/kissterra/shared/{TOKEN}/reviews'
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=main.app), base_url='https://app.adchecked.com') as client:
        assert (await client.get(f'/api/client/shared/{TOKEN}')).status_code == 401
        assert (await client.get(endpoint)).status_code == 401
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=main.app), base_url='https://app.adchecked.com', cookies=portal['cookies']('client')) as client:
        context = await client.get(f'/api/client/shared/{TOKEN}')
        assert context.json() == {'title': 'Two selected creatives', 'client_ids': ['kissterra']}
        response = await client.get(endpoint)
        assert response.status_code == 200, response.text
        assert [item['job_id'] for item in response.json()['reviews']] == [OTHER, JOB]
        assert response.json()['unavailable_count'] == 0
        assert (await client.get(f'/api/client/smart-financial/shared/{TOKEN}/reviews')).status_code == 404
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=main.app), base_url='https://app.adchecked.com', cookies=portal['cookies']()) as publisher:
        response = await publisher.get(endpoint)
        assert [item['job_id'] for item in response.json()['reviews']] == [JOB]
        assert response.json()['unavailable_count'] == 1
        monkeypatch.setattr(main, 'get_client_review_detail', lambda *args, **kwargs: None)
        response = await publisher.get(endpoint)
        assert response.json()['reviews'] == [] and response.json()['unavailable_count'] == 2
        portal['share'] = None
        assert (await publisher.get(endpoint)).status_code == 404
        assert (await publisher.get(f'/api/client/shared/{TOKEN}')).status_code == 404


@pytest.mark.anyio
async def test_advertisers_manage_only_their_workspace_and_csrf_is_enforced(portal):
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=main.app), base_url='https://app.adchecked.com', cookies=portal['cookies']('client')) as client:
        assert (await client.get('/api/client/kissterra/publishers')).status_code == 200
        assert (await client.get('/api/client/smart-financial/publishers')).status_code == 404
        response = await client.post('/api/client/kissterra/shares', json={'job_ids': [JOB]})
        assert response.status_code == 403


@pytest.mark.anyio
async def test_admin_plans_use_owner_permission(portal, monkeypatch):
    from app import billing
    monkeypatch.setattr(billing, 'call', lambda *args, **kwargs: {'accessMode': 'grandfathered', 'allowed': True, 'status': 'exempt'})
    monkeypatch.setenv('ADMIN_PASSWORD', 'owner-password')
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=main.app), base_url='http://testserver') as client:
        response = await client.get('/api/admin/workspaces', headers={'x-app-password': 'operator-only', 'x-admin-password': 'owner-password'})
        assert response.status_code == 200, response.text
        assert len(response.json()) == 4


def test_publisher_notifications_never_reach_internal_telegram(monkeypatch):
    from app.review_pipeline import telegram
    from app.review_pipeline.models import ReviewRequestMeta
    meta = ReviewRequestMeta(publisher_id='banana')
    record = JobRecord(job_id=JOB, status=JobStatus.queued, progress=0, message='Queued', file_name='ad.mp4')
    monkeypatch.setattr(telegram, '_send_message', lambda *args, **kwargs: pytest.fail('Publisher leaked to Telegram')) if hasattr(telegram, '_send_message') else None
    assert telegram.send_review_started(record, meta) is False
    assert telegram.send_job_event(record, meta, 'failed', 'Upload failed') is False


def test_container_metrics_report_measured_usage_and_leave_unsupported_runtime_empty(tmp_path, monkeypatch):
    from app import platform_monitoring as monitor
    monkeypatch.setattr(monitor, '_previous_cpu', None)
    assert monitor.resource_usage(tmp_path) == {}
    (tmp_path / 'memory.current').write_text('1000')
    (tmp_path / 'memory.max').write_text('4000')
    (tmp_path / 'cpu.stat').write_text('usage_usec 1000000\n')
    (tmp_path / 'cpu.max').write_text('200000 100000')
    monkeypatch.setattr(monitor.time, 'monotonic', lambda: 10)
    assert 'cpuPercent' not in monitor.resource_usage(tmp_path)
    (tmp_path / 'cpu.stat').write_text('usage_usec 3000000\n')
    monkeypatch.setattr(monitor.time, 'monotonic', lambda: 12)
    result = monitor.resource_usage(tmp_path)
    assert result == {'memoryBytes': 1000, 'memoryLimitBytes': 4000, 'cpuPercent': 50.0}


@pytest.mark.anyio
async def test_platform_metrics_are_owner_only_and_fail_truthfully(portal, monkeypatch):
    monkeypatch.setenv('ADMIN_PASSWORD', 'owner-password')
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=main.app), base_url='http://testserver') as client:
        denied = await client.get('/api/admin/platform', headers={'x-app-password': 'operator-only'})
        assert denied.status_code == 401
        response = await client.get('/api/admin/platform', headers={'x-app-password': 'operator-only', 'x-admin-password': 'owner-password'})
        assert response.status_code == 200
        assert response.json()['convex']['status'] == 'unavailable'
        assert response.json()['overview'] is None

@pytest.mark.anyio
async def test_digital_nudge_cookie_switches_advertisers_with_distinct_publisher_ids(portal, monkeypatch):
    row = portal['publisher']
    row.update(organizationId='digital-nudge', publisherId='digital-nudge-kissterra', username='digital-nudge')
    original = workspaces.call
    memberships = [{'clientId': client_id, 'publisherId': f'digital-nudge-{client_id}'} for client_id in sorted(main.CLIENT_PORTALS)]
    def call(function, args, *, mutation=False):
        if function == 'digitalNudgeMemberships':
            return memberships
        return original(function, args, mutation=mutation)
    monkeypatch.setattr(workspaces, 'call', call)
    scoped = []
    monkeypatch.setattr(main, 'list_client_reviews', lambda *args, **kwargs: scoped.append(kwargs['publisher_id']) or [])
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=main.app), base_url='https://app.adchecked.com', cookies=portal['cookies']()) as client:
        response = await client.get('/api/client/session')
        assert response.status_code == 200
        assert len(response.json()['publisher_ids']) == 4
        for client_id in main.CLIENT_PORTALS:
            assert (await client.get(f'/api/client/{client_id}/reviews')).status_code == 200
            assert scoped[-1] == f'digital-nudge-{client_id}'
        memberships.pop()
        assert (await client.get('/api/client/session')).status_code == 401


@pytest.mark.anyio
async def test_release_routes_derive_publisher_scope_and_require_explicit_confirmation(portal, monkeypatch):
    calls = []
    def release_call(function, args, *, mutation=False):
        calls.append((function, args, mutation))
        if function == 'release' and not args['confirmed']:
            raise HTTPException(409, 'Confirm the release before continuing')
        return {'job_ids': [JOB], 'offers': []} if function == 'getSelection' else {'released': 1, 'offer_ids': ['kissterra']}
    monkeypatch.setattr(workspaces, 'release_call', release_call)
    payload = {'job_ids': [JOB], 'offer_ids': ['kissterra'], 'publisherId': 'someone-else'}
    headers = {'origin': 'https://app.adchecked.com'}
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=main.app), base_url='https://app.adchecked.com', cookies=portal['cookies']()) as client:
        assert (await client.post('/api/client/kissterra/reviews/release-selection', json={'job_ids': [JOB]}, headers=headers)).status_code == 200
        assert (await client.post('/api/client/kissterra/reviews/release', json=payload, headers=headers)).status_code == 409
        assert (await client.post('/api/client/kissterra/reviews/release', json={**payload, 'confirmed': True}, headers=headers)).status_code == 200
        assert (await client.post('/api/client/acp/reviews/release', json={**payload, 'confirmed': True}, headers=headers)).status_code == 404
        assert (await client.post('/api/reviews/release', json={**payload, 'confirmed': True}, headers=headers)).status_code != 200
    assert len(calls) == 3
    assert all(args['publisherId'] == 'publisher-a' and args['clientId'] == 'kissterra' for _, args, _ in calls)
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=main.app), base_url='https://app.adchecked.com', cookies=portal['cookies']('client')) as client:
        assert (await client.post('/api/client/kissterra/reviews/release', json={**payload, 'confirmed': True}, headers=headers)).status_code == 403
        assert (await client.post('/api/client/kissterra/reviews/release-selection', json={'job_ids': [JOB]}, headers=headers)).status_code == 403
    assert len(calls) == 3


@pytest.mark.anyio
async def test_private_preview_scope_is_not_taken_from_advertiser_filters(portal, monkeypatch):
    calls = []
    monkeypatch.setattr(main, 'list_client_reviews', lambda *args, **kwargs: calls.append(kwargs) or [])
    for role in ['client', 'publisher']:
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=main.app), base_url='https://app.adchecked.com', cookies=portal['cookies'](role)) as client:
            assert (await client.get('/api/client/kissterra/reviews?publisher_id=publisher-a&preview_publisher_id=publisher-a')).status_code == 200
    assert calls == [{'publisher_id': 'publisher-a'}, {'publisher_id': 'publisher-a', 'preview_publisher_id': 'publisher-a'}]


@pytest.mark.anyio
async def test_publisher_deletion_checks_ownership_and_release_lock(portal, monkeypatch):
    deleted = []
    def remove(job_id):
        deleted.append(job_id)
        raise ValueError('Released reviews cannot be deleted.')
    monkeypatch.setattr(workspaces.storage, 'delete_review', remove)
    headers = {'origin': 'https://app.adchecked.com'}
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=main.app), base_url='https://app.adchecked.com', cookies=portal['cookies']()) as client:
        assert (await client.delete(f'/api/client/kissterra/submissions/{OTHER}', headers=headers)).status_code == 404
        response = await client.delete(f'/api/client/kissterra/submissions/{JOB}', headers=headers)
        assert response.status_code == 409
        assert 'Released' in response.json()['detail']
    assert deleted == [JOB]


@pytest.mark.anyio
async def test_shared_zip_checks_release_and_revocation_and_contains_only_selected_media(portal, monkeypatch):
    from io import BytesIO
    from zipfile import ZipFile
    from starlette.responses import Response
    monkeypatch.setattr(main, 'get_client_review_detail', lambda *args, **kwargs: {
        **detail(), 'creativeText': {'transcript': 'Selected spoken words', 'onscreen_text': 'Selected screen text'},
    })
    portal['share'] = {'items': [{'jobId': JOB, 'offerId': 'kissterra'}]}
    visited = []
    def media(job_id, request):
        visited.append(job_id)
        return Response(b'original video')
    monkeypatch.setattr(main, 'review_media_response', media)
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=main.app), base_url='https://app.adchecked.com') as client:
        url = f'/api/public/shares/{TOKEN}/creatives.zip'
        response = await client.get(url)
        assert response.status_code == 200
        with ZipFile(BytesIO(response.content)) as archive:
            assert archive.namelist() == ['001-creative.mp4', '001-creative.txt']
            assert archive.read(archive.namelist()[0]) == b'original video'
            text = archive.read('001-creative.txt').decode('utf-8')
            assert 'Spoken text / transcript\nSelected spoken words' in text
            assert 'On-screen text\nSelected screen text' in text
        assert visited == [JOB]
        def revoke_during_download(job_id, request):
            portal['share'] = None
            return Response(b'original video')
        monkeypatch.setattr(main, 'review_media_response', revoke_during_download)
        assert (await client.get(url)).status_code == 404
        assert (await client.get(url)).status_code == 404


@pytest.mark.anyio
async def test_grouped_text_and_page_submissions_keep_workspace_scope(portal, monkeypatch):
    captured = []
    def snapshot(context, vertical):
        context['verticalId'] = vertical
        return ([OfferProfile(offer_id='kissterra', display_name='Kissterra', enabled=True, official_guidelines='Saved')], []), None
    async def enqueue(job_id, media, kind, meta, name, **kwargs):
        captured.append((kind, meta, name))
        return JobRecord(job_id=job_id, status=JobStatus.queued, progress=0, message='Queued', file_name=name)
    monkeypatch.setattr(main.advertiser_verticals, 'review_snapshot', snapshot)
    monkeypatch.setattr(main, 'enqueue_job', enqueue)
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=main.app), base_url='https://app.adchecked.com',
                                 cookies=portal['cookies'](), headers={'origin': 'https://app.adchecked.com'}) as client:
        endpoint = '/api/client/kissterra/reviews'
        form = {'vertical': 'auto-insurance', 'upload_group': OTHER, 'offer_ids': 'acp', 'batch_id': OTHER}
        for index in range(2):
            response = await client.post(endpoint, data={**form, 'copy_kind': 'headline', 'ad_copy': f'Compare {index}', 'upload_index': index})
            assert response.status_code == 200
        response = await client.post(endpoint, data={**form, 'landing_page_url': 'https://example.org/a?tracker=private'})
        assert response.status_code == 200
        assert 'tracker' not in response.text
        for invalid in [{'landing_page_url': 'http://example.org'}, {'copy_kind': 'headline', 'ad_copy': 'a\nb'},
                        {'landing_page_url': 'https://example.org/', 'ad_copy': 'also text'}]:
            assert (await client.post(endpoint, data={**form, **invalid})).status_code == 400
    assert len(captured) == 3
    assert all(kind == 'copy_only' and meta.publisher_id == 'publisher-a' and not meta.has_batch
               and meta.primary_offer_id == 'kissterra' for kind, meta, _ in captured)
    assert captured[0][2] == 'Headline: Compare 0'
    assert captured[2][1].landing_page_url and captured[2][1].has_ad_copy
    claims = [args for name, args, _ in portal['calls'] if name == 'claimSubmission']
    assert claims[0]['uploadGroup'] == claims[1]['uploadGroup'] != claims[2]['uploadGroup']
    assert claims[1]['uploadIndex'] == 1
