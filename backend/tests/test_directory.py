import httpx
import pytest

from app.main import app
from app.review_pipeline import storage


@pytest.mark.anyio
async def test_directory_requires_owner_and_keeps_client_fields_out_of_writes(monkeypatch):
    monkeypatch.setenv('ADMIN_PASSWORD', 'owner-password')
    monkeypatch.setenv('EMPLOYEE_ADMIN_PASSWORD', 'employee-password')
    monkeypatch.setenv('SESSION_SECRET', 'directory-fixture-session')
    calls = []

    def call(kind, path, args):
        calls.append((kind, path, args))
        if args.get('revision') == 3:
            raise RuntimeError('Directory record changed')
        return {'entries': []} if kind == 'query' else args

    monkeypatch.setattr(storage, '_convex_call', call)
    site = 'https://admin.adchecked.com'
    path = '/api/admin/directory'
    version = path + '/guideline?id=set&revision=1'
    edit = {'entry': {'kind': 'organization', 'name': 'Directory company', 'contact': '', 'id': ''}, 'revision': 0}
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url=site, headers={'Origin': site}) as client:
        assert (await client.get(path)).status_code == 401
        assert (await client.get(version)).status_code == 401
        assert (await client.put(path, json=edit)).status_code == 401
        assert (await client.post('/api/admin/session', json={'password': 'employee-password'})).is_success
        assert (await client.get(path)).status_code == 403
        assert (await client.get(version)).status_code == 403
        assert (await client.put(path, json=edit)).status_code == 403
        assert (await client.post('/api/admin/session', json={'password': 'owner-password'})).is_success
        assert (await client.put(path, json=edit, headers={'Origin': 'https://app.adchecked.com'})).status_code == 403
        assert (await client.put(path, json={**edit, 'entry': {**edit['entry'], 'allowedOfferIds': []}})).status_code == 422
        assert not calls
        response = await client.get(path)
        assert response.is_success and 'no-store' in response.headers['cache-control']
        assert (await client.put(path, json=edit)).is_success
        assert calls == [('query', 'directory:list', {}), ('mutation', 'directory:save', edit)]
        assert (await client.put(path, json={**edit, 'revision': 3})).status_code == 409
        response = await client.get(version)
        assert response.is_success and 'no-store' in response.headers['cache-control']
        assert calls[-1] == ('query', 'directory:guideline', {'id': 'set', 'revision': 1})
        new_set = {'entry': {'kind': 'guideline', 'id': '', 'organizationId': 'co', 'name': 'Policy'}, 'revision': 0,
                   'policy': {'officialGuidelines': 'Requirements', 'internalOverrides': []}, 'expectedOfferIds': [],
                   'assignmentChanges': [{'id': 'offer:one', 'assign': True, 'revision': 1}]}
        assert (await client.put(path, json=new_set)).is_success
        assert calls[-1] == ('mutation', 'directory:save', new_set)
        spoofed = {**new_set, 'entry': {**new_set['entry'], 'source': {'offerId': 'acp'}}}
        assert (await client.put(path, json=spoofed)).status_code == 422


@pytest.mark.anyio
async def test_offer_publications_require_owner_and_recompute_server_checks(monkeypatch):
    monkeypatch.setenv('ADMIN_PASSWORD', 'owner-password')
    monkeypatch.setenv('EMPLOYEE_ADMIN_PASSWORD', 'employee-password')
    monkeypatch.setenv('SESSION_SECRET', 'migration-fixture-session')
    calls = []
    base = dict(offer_id='acp',display_name='ACP',official_guidelines='Shared',enabled=True,version=5)
    current = dict(verticalId='home-insurance',name='Home Insurance',enabled=True,includeDefault=False,
                   officialGuidelines='Current',internalOverrides=[],version=1)
    def call(kind, path, args):
        calls.append((kind,path,args))
        if path == 'migration:details':
            return dict(inputs=dict(base=base, proposedBase=base, current=current,
                                    proposed={**current,'version':2,'officialGuidelines':'New'}),
                        summary=dict(stamp='checked'))
        return {'published':1}
    monkeypatch.setattr(storage,'_convex_call',call)
    site = 'https://admin.adchecked.com'
    path = '/api/admin/directory/migration'
    payload = dict(id='directory:hcp',revision=2,stamp='checked')
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app),base_url=site,headers={'Origin':site}) as browser:
        assert (await browser.get(path)).status_code == 401
        await browser.post('/api/admin/session',json={'password':'employee-password'})
        assert (await browser.get(path + '/compare',params={'id':'directory:hcp','revision':2})).status_code == 403
        assert (await browser.post(path+'/publish',json=payload)).status_code == 403
        assert not calls
        await browser.post('/api/admin/session',json={'password':'owner-password'})
        assert (await browser.post(path+'/publish',json={**payload,'comparison':{}})).status_code == 422
        assert (await browser.post(path+'/publish',json={**payload,'stamp':'old'})).status_code == 409
        assert all(c[0]=='query' for c in calls)
        result = await browser.post(path+'/publish',json=payload)
        assert result.is_success and 'no-store' in result.headers['cache-control']
        assert calls[-1][:2] == ('mutation','migration:release')
        assert len(calls[-1][2]['item']['comparison']['cases']) == 11
