"""Advertiser-managed offers. Authorization remains tied to the signed-in workspace."""
from typing import Literal

from fastapi import HTTPException, Request, Response
from pydantic import BaseModel, ConfigDict, Field, model_validator

from .advertiser_guidelines import GuidelineRule, own_offer
from .review_pipeline import storage


class Input(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True)


class Selection(Input):
    id: str = Field(min_length=1, max_length=256)
    revision: int = Field(ge=1)


class NewSet(Input):
    name: str = Field(min_length=1, max_length=160)
    text: str = Field(min_length=1, max_length=200_000)
    rules: list[GuidelineRule] = Field(default_factory=list, max_length=100)


class SaveOffer(Input):
    id: str | None = Field(None, pattern=r'^(?:custom-offer-[a-f0-9]{32}|(?:offer|home):[a-z0-9-]+|directory:hcp)$')
    version: str | None = Field(None, max_length=200)
    name: str = Field(min_length=1, max_length=160)
    website: str = Field('', max_length=2048)
    categoryId: str = Field(min_length=1, max_length=80)
    publisherIds: list[str] | None = Field(None, min_length=1, max_length=1000)
    approval: Literal['inherit', 'automatic', 'manual', 'balanced'] = 'inherit'
    status: Literal['active', 'paused', 'archived'] = 'active'
    selection: Selection | None = None
    newSet: NewSet | None = None

    @model_validator(mode='after')
    def check_offer(self):
        if not self.name.strip():
            raise ValueError('Enter an offer name.')
        if bool(self.id) != bool(self.version):
            raise ValueError('Reload this offer before saving changes.')
        if (self.selection and self.newSet) or (not self.id and not (self.selection or self.newSet)):
            raise ValueError('Choose an existing guideline set or add new guidelines.')
        return self


ERRORS = {
    'Offer changed': (409, 'This offer changed. Reload Offers and check the latest version before saving.'),
    'Workspace unavailable': (403, 'Offer management requires an active advertiser workspace.'),
    'Duplicate offer name': (409, 'You already have an offer with this name. Choose a different name.'),
    'Duplicate guideline name': (409, 'That guideline name is already in use. Select the saved set or choose another name.'),
    'Invalid publishers': (422, 'Choose active publishers from this advertiser or allow all authorized publishers.'),
    'Unknown category': (422, 'Choose a category for this offer.'),
    'Guideline unavailable': (409, 'Choose a published guideline set for this advertiser and category. Reload if the set changed.'),
    'Invalid guideline content': (422, 'Enter guidelines and check the internal rules for duplicate or incomplete entries.'),
    'Invalid guideline name': (422, 'Enter a name for these guidelines.'),
    'Invalid directory field': (422, 'Check the offer name and website.'),
    'Invalid website': (422, 'Enter a full http or https URL without login details, or leave it blank.'),
    'Guideline too large': (422, 'Shorten the guidelines or internal rules before saving.'),
    'Directory capacity reached': (409, 'The offer directory is full. Contact AdChecked support.'),
    'Pending assignment': (409, 'An administrator has a pending guideline assignment. Resolve it before replacing the guidelines.'),
}


def call(name, data):
    try:
        value = storage._convex_call('mutation' if name == 'save' else 'query', 'workspaceOffers:' + name, data)
    except Exception as exc:
        if str(exc) in ERRORS:
            raise HTTPException(*ERRORS[str(exc)]) from None
        raise HTTPException(503, 'Offers are temporarily unavailable. Try again.') from None
    if value is None:
        raise HTTPException(404, 'The requested offer or guidelines could not be found.')
    return value


def require_partner_access(principal, offer_id):
    owner = call('resolve', {'id': offer_id})['clientId']
    if principal.allowed_offer_ids and owner not in principal.allowed_offer_ids:
        raise HTTPException(403, 'This API partner is not permitted to evaluate that offer.')
    return owner


def register(app):
    path = '/api/client/{client_id}/offers'

    @app.get(path)
    def offers(client_id: str, request: Request, response: Response):
        workspace = own_offer(request, client_id)
        response.headers['Cache-Control'] = 'private, no-store'
        return call('list', {'clientId': workspace})

    @app.get(path + '/guideline')
    def read(client_id: str, request: Request, response: Response, id: str, revision: int):
        workspace = own_offer(request, client_id)
        response.headers['Cache-Control'] = 'private, no-store'
        return call('read', {'clientId': workspace, 'selection': {'id': id, 'revision': revision}})

    @app.post(path)
    def save(client_id: str, request: Request, payload: SaveOffer):
        from .main import authenticate_client
        workspace = own_offer(request, client_id)
        data = payload.model_dump(exclude_none=True, exclude={'newSet'})
        if payload.newSet:
            new = payload.newSet
            data['newSet'] = {'name': new.name, 'policy': {
                'officialGuidelines': new.text.strip(),
                'internalOverrides': [dict(overrideId=r.override_id, **r.model_dump(exclude={'override_id'})) for r in new.rules]}}
        return call('save', {**data, 'clientId': workspace, 'actor': authenticate_client(request)['username']})
