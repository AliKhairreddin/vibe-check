import json
import httpx
import pytest

from app import main
from app.review_pipeline import verification as verify, storage
from app.review_pipeline.evidence_frames import _evidence_candidates
from test_partner_api import api_principal, anyio_backend


def job():
    return {
        'base': {'offer_id': 'example', 'display_name': 'Example', 'enabled': True,
                 'official_guidelines': 'Never guarantee savings.', 'version': 3},
        'offerId': 'example', 'policy': None, 'frames': [], 'verticalVersion': 0, 'first': 'green',
        'original': {'summary': 'SECRET_FIRST_VERDICT', 'baseVersion': 3, 'verticalVersion': 0},
        'evidence': {'media_type': 'copy_only', 'submitted_ad_copy': {'text': 'Compare rates.'},
                     'policy_text': 'OBSOLETE_POLICY', 'notes': 'UNTRUSTED_NOTES'},
    }


@pytest.mark.anyio
@pytest.mark.parametrize('first,second,version,calls', [
    ('green', 'green', 3, 1), ('red', 'red', 3, 1), ('yellow', 'green', 3, 2),
    ('green', 'yellow', 3, 2), ('red', 'green', 3, 2), ('green', 'green', 1, 2),
])
async def test_blind_review_and_current_policy_tiebreaker(monkeypatch, first, second, version, calls):
    item = job()
    item['first'] = first
    item['original']['baseVersion'] = version
    sent = []
    async def post(self, url, **kwargs):
        sent.append(kwargs['json'])
        result = {'result': second, 'confidence': 'high', 'category': 'other', 'subject': '', 'rule': 'Never guarantee savings.', 'explanation': 'Checked the copy.', 'evidence': 'Compare rates.'}
        return httpx.Response(200, request=httpx.Request('POST', url), json={'choices': [
            {'message': {'content': json.dumps(result)}, 'finish_reason': 'stop'}], 'usage': {'cost': 0.0004}})
    monkeypatch.setenv('OPENROUTER_API_KEY', 'test')
    monkeypatch.setenv('OPENROUTER_ZDR', 'false')
    monkeypatch.setattr(httpx.AsyncClient, 'post', post)
    result = await verify.verify(item)
    assert len(sent) == calls
    assert result['second']['cost'] == 0.0004
    assert sent[0]['model'] == verify.REVIEWER
    for index, body in enumerate(sent):
        assert body['provider']['zdr'] and body['provider']['data_collection'] == 'deny'
        assert body['provider']['only'] == (['azure'] if index else ['google-vertex/global'])
        assert not body['provider']['allow_fallbacks']
        assert body['max_completion_tokens' if index else 'max_tokens'] == 6000
        assert body['reasoning']['effort'] == 'high'
        text = json.dumps(body['messages'])
        assert 'OBSOLETE_POLICY' not in text and 'UNTRUSTED_NOTES' not in text
        assert ('SECRET_FIRST_VERDICT' in text) == (index > 0)
    if calls == 2:
        assert sent[1]['model'] == verify.ARBITER


def test_frames_are_representative_even_for_green_results_and_missing_evidence_stops_review():
    frames = [{'filename': f'{i}.jpg', 'timestamp': i} for i in range(100)]
    retained = _evidence_candidates({}, frames)
    assert len(retained) == 8 and retained[-1]['timestamp'] == 99
    item = job()
    item.update(frames=retained, evidence={'media_type': 'video', 'audio_transcript': {'source': 'unavailable'},
        'ocr_coverage': {'status': 'complete', 'total_frames': 100}})
    with pytest.raises(verify.Incomplete):
        verify.validate_evidence(item)
    item['evidence']['silent_video'] = True
    verify.validate_evidence(item)
    item['frames'].pop()
    with pytest.raises(verify.Incomplete):
        verify.validate_evidence(item)
    assert verify.retry_delay('60') == 60000


@pytest.mark.anyio
async def test_api_requires_explicit_management_grant_and_shared_access(monkeypatch):
    granted = api_principal(scopes=frozenset({'advertiser:manage:acp'}), shared_review_offer_ids=('acp',))
    reader = api_principal(shared_review_offer_ids=('acp',))
    monkeypatch.setattr(main, 'authenticate_api_token', lambda token: granted if token == 'grant' else reader)
    calls = []
    def call(kind, path, args):
        calls.append((kind, path, args))
        return {'mode': 'balanced', 'version': 1, 'subscribed': False}
    monkeypatch.setattr(storage, '_convex_call', call)
    path = '/api/v1/advertisers/acp/approval-settings'
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=main.app), base_url='http://test') as client:
        assert (await client.get(path, headers={'authorization': 'Bearer reader'})).status_code == 403
        client.headers['authorization'] = 'Bearer grant'
        assert (await client.get(path.replace('acp', 'kissterra'))).status_code == 403
        assert not calls
        result = await client.put(path, json={'expected_version': 0, 'mode': 'balanced'})
        assert result.status_code == 200
        assert calls[0][1] == 'approvalChecks:save'
        assert calls[0][2]['actor'] == granted.api_key_id and calls[0][2]['offerId'] == 'acp'


@pytest.mark.anyio
async def test_activity_actor_is_authenticated_and_an_employee_cannot_read_the_log(monkeypatch):
    monkeypatch.setattr(main, 'authenticate_client', lambda request: {'role': 'publisher', 'portal_ids': ['acp'],
        'username': 'publisher', 'publisher_id': 'publisher1'})
    monkeypatch.setattr(main, 'require_admin', lambda request: {'role': 'employee'})
    records = []
    monkeypatch.setattr(storage, '_convex_call_with_retry', lambda kind, path, args: records.extend(args['events']))
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=main.app), base_url='http://test') as client:
        body = {'events': [{'page': 'Reviews', 'control': 'Approve'}]}
        assert (await client.post('/api/client/kissterra/activity', json=body)).status_code == 404
        assert (await client.post('/api/client/acp/activity', json=body)).status_code == 202
        assert records == [{'actor': 'publisher', 'publisher': 'publisher1', 'source': 'browser', 'advertiser': 'acp',
                            'action': 'Clicked Approve', 'target': 'Reviews', 'status': 202}]
        body['events'][0]['control'] = 'Private message'
        assert (await client.post('/api/client/acp/activity', json=body)).status_code == 422
        assert (await client.get('/api/admin/activity?start=1&end=100')).status_code == 403
