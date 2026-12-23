"""The logged-in advertiser and its explicitly delegated API key share the same controls."""
import asyncio
from typing import Literal
from fastapi import HTTPException, Request
from pydantic import BaseModel, ConfigDict, Field

from . import advertiser_guidelines as guidelines, advertiser_verticals as verticals
from .review_pipeline import storage, verification

Mode = Literal['automatic', 'strict', 'balanced', 'manual']


class Settings(BaseModel):
    model_config = ConfigDict(extra='forbid')
    mode: Mode
    expected_version: int = Field(ge=0)
    subscribe: bool | None = None


class PublisherSettings(BaseModel):
    model_config = ConfigDict(extra='forbid')
    mode: Mode | None
    expected_version: int = Field(ge=0)


async def access(request: Request, client_id: str):
    from .main import require_api_principal, authenticate_client
    if request.url.path.startswith('/api/v1/'):
        principal = await require_api_principal(request, 'advertiser:manage:' + client_id)
        if client_id not in principal.shared_review_offer_ids:
            raise HTTPException(403, 'Advertiser access required.')
        request.state.offer_id = client_id
        return client_id, {'api': True, 'actor': principal.api_key_id}
    offer_id = await asyncio.to_thread(guidelines.own_offer, request, client_id)
    return offer_id, {'api': False, 'actor': authenticate_client(request)['username']}


async def call(name, args, write=False):
    try:
        result = await asyncio.to_thread(storage._convex_call, 'mutation' if write else 'query', 'approvalChecks:' + name, args)
    except Exception as exc:
        if 'Settings changed' in str(exc):
            raise HTTPException(409, 'Approval settings changed. Reload and try again.') from None
        if 'Publisher unavailable' in str(exc):
            raise HTTPException(404, 'Publisher unavailable.') from None
        if 'Configure a signed webhook' in str(exc):
            raise HTTPException(409, 'Configure a signed webhook first.') from None
        raise HTTPException(503, 'Automatic review service unavailable.') from None
    if result is None:
        raise HTTPException(404 if name == 'revision' else 503, 'Record unavailable.')
    return result


def register(app):
    from .main import JOB_ID_PATTERN, start_background_task
    portal = '/api/client/{client_id}'
    api = '/api/v1/advertisers/{client_id}'

    @app.get(api + '/guidelines')
    async def read_policy(client_id: str, request: Request):
        offer, _ = await access(request, client_id)
        return await asyncio.to_thread(guidelines.policy_call, 'query', 'get', {'offerId': offer})

    @app.put(api + '/guidelines')
    async def update_policy(client_id: str, payload: guidelines.GuidelinesInput, request: Request):
        offer, actor = await access(request, client_id)
        return await asyncio.to_thread(guidelines.save_policy, offer, payload, actor)

    @app.get(api + '/verticals')
    async def read_verticals(client_id: str, request: Request):
        await access(request, client_id)
        return await asyncio.to_thread(verticals.call, 'list', {'clientId': client_id})

    @app.put(api + '/verticals/{vertical_id}')
    async def update_vertical(client_id: str, vertical_id: str, payload: verticals.VerticalInput, request: Request):
        offer, actor = await access(request, client_id)
        return await asyncio.to_thread(verticals.save_policy, client_id, offer, vertical_id, payload, actor)

    @app.get(api + '/guidelines/versions/{version}')
    @app.get(portal + '/guidelines/versions/{version}')
    async def revision(client_id: str, version: int, request: Request, vertical: str | None = None):
        """Preview a revision. Restore by saving its policy with the current expected_version."""
        offer, _ = await access(request, client_id)
        return await call('revision', {'offerId': offer, 'version': version, **({'vertical': vertical} if vertical else {})})

    @app.get(api + '/approval-settings')
    @app.get(portal + '/approval-settings')
    async def settings(client_id: str, request: Request):
        offer, _ = await access(request, client_id)
        return await call('get', {'offerId': offer})

    @app.put(api + '/approval-settings')
    @app.put(portal + '/approval-settings')
    async def save(client_id: str, request: Request, payload: Settings):
        offer, actor = await access(request, client_id)
        args = {**actor, 'offerId': offer, 'mode': payload.mode, 'expectedVersion': payload.expected_version}
        if payload.subscribe is not None:
            if not actor['api'] and payload.subscribe:
                raise HTTPException(422, 'Use a scoped API key to subscribe.')
            args['subscribe'] = payload.subscribe
            if actor['api']:
                key = request.state.api_principal
                args.update(partnerId=key.partner_id, keyId=key.api_key_id)
        return await call('save', args, True)

    @app.put(portal + '/publishers/{publisher_id}/approval-settings')
    async def save_publisher(client_id: str, publisher_id: str, request: Request, payload: PublisherSettings):
        offer, actor = await access(request, client_id)
        return await call('savePublisher', {
            'offerId': offer, 'publisherId': publisher_id, 'actor': actor['actor'],
            'mode': payload.mode, 'expectedVersion': payload.expected_version,
        }, True)

    @app.post(api + '/reviews/{job_id}/retry', status_code=202)
    @app.post(portal + '/reviews/{job_id}/retry', status_code=202)
    async def retry(client_id: str, job_id: str, request: Request):
        offer, actor = await access(request, client_id)
        if not JOB_ID_PATTERN.fullmatch(job_id) or not await call('retry', {**actor, 'offerId': offer, 'jobId': job_id}, True):
            raise HTTPException(409, 'No failed verification available to retry.')
        start_background_task(verification.process_pending())
        return {'queued': True}
