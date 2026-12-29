import httpx
import pytest

from app import workspace_offers
from test_workspaces import anyio_backend, main, portal


@pytest.mark.anyio
async def test_offer_management_is_advertiser_only_and_scoped(portal, monkeypatch):
    writes = []
    def request(name, values):
        writes.append((name, values))
        return {'id':'one'}
    monkeypatch.setattr(workspace_offers,'call',request)
    url='/api/client/kissterra/offers'
    data=dict(name='Offer 2',categoryId='auto-insurance',newSet={'name':'My rules','text':'Use only supported savings.'})
    def session(role):
        return httpx.AsyncClient(transport=httpx.ASGITransport(app=main.app),base_url='https://app.adchecked.com',
            headers={'origin':'https://app.adchecked.com'},cookies=portal['cookies'](role))
    async with session('publisher') as browser:
        assert (await browser.get(url)).status_code==403
        assert (await browser.post(url,json=data)).status_code==403
        assert (await browser.get(url+'/guideline?id=x&revision=1')).status_code==403
    async with session('client') as browser:
        assert (await browser.post('/api/client/acp/offers',json=data)).status_code==404
        assert (await browser.post(url,json={**data,'clientId':'acp'})).status_code==422
        assert (await browser.post(url,json={**data,'selection':{'id':'other','revision':1}})).status_code==422
        assert not writes
        response=await browser.post(url,json=data)
        assert response.status_code==200 and writes[0][0]=='save'
        assert writes[0][1]['clientId']=='kissterra'
        assert writes[0][1]['newSet']['policy']['officialGuidelines']=='Use only supported savings.'
        assert 'no-store' in (await browser.get(url)).headers['cache-control']
