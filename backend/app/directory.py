"""Owner-only organization directory. Edits never provision accounts or permissions."""
from typing import Literal

from fastapi import HTTPException, Request, Response
from pydantic import BaseModel, ConfigDict, Field

from .review_pipeline import storage


class Record(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True)
    id: str = Field(max_length=256)


class Organization(Record):
    kind: Literal['organization']
    name: str = Field(min_length=1, max_length=160)
    contact: str = Field(max_length=160)


class Assignment(Record):
    organizationId: str = Field(max_length=256)


class Offer(Assignment):
    kind: Literal['offer']
    name: str = Field(min_length=1, max_length=160)
    vertical: str = Field(max_length=100)
    website: str = Field(max_length=2048)
    publisherIds: list[str] = Field(max_length=2000)
    confirmed: bool


class Account(Assignment):
    kind: Literal['account']


class Integration(Assignment):
    kind: Literal['integration']
    offerIds: list[str] = Field(max_length=2000)


class Edit(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True)
    revision: int = Field(ge=0)
    entry: Organization | Offer | Account | Integration = Field(discriminator='kind')


def directory_call(request: Request, response: Response, edit: Edit | None = None):
    from .main import require_settings_admin
    require_settings_admin(request)
    response.headers['Cache-Control'] = 'private, no-store'
    try:
        result = (storage._convex_call('mutation', 'directory:save', edit.model_dump()) if edit
                  else storage._convex_call('query', 'directory:list', {}))
    except Exception as exc:
        errors = {
            'Directory record changed': (409, 'This record changed. Close the panel and reload the directory.'),
            'Invalid directory field': (422, 'Check the name and length of each field.'),
            'Unknown directory relationship': (422, 'Choose distinct organizations or offers from this directory.'),
            'Confirmed offers need an owner and vertical': (422, 'Select an owner and enter a vertical to confirm the offer.'),
            'Invalid website': (422, 'Enter an HTTP or HTTPS website without credentials.'),
            'Directory capacity reached': (503, 'The directory is too large to load completely.'),
        }
        status, message = errors.get(str(exc), (503, 'Could not reach the directory. Reload and try again.'))
        raise HTTPException(status, message) from None
    if result is None:
        raise HTTPException(503, 'Directory unavailable.')
    return result


def register(app):
    @app.get('/api/admin/directory')
    def read_directory(request: Request, response: Response):
        return directory_call(request, response)

    @app.put('/api/admin/directory')
    def save_directory(request: Request, response: Response, edit: Edit):
        return directory_call(request, response, edit)
