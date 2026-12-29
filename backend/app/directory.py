"""Owner-only organization directory. Edits never provision accounts or permissions."""
from typing import Literal

from fastapi import HTTPException, Query, Request, Response
from pydantic import BaseModel, ConfigDict, Field

from .review_pipeline import storage


class Record(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True)
    id: str = Field(max_length=256)


class CategoryRule(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True)
    vertical: str = Field(min_length=1, max_length=100)
    guidelineId: str = Field(min_length=1, max_length=256)


class Organization(Record):
    kind: Literal['organization']
    name: str = Field(min_length=1, max_length=160)
    contact: str = Field(max_length=160)
    agency: bool | None = None
    agencyPublisherIds: list[str] | None = Field(None, max_length=2000)
    generalGuidelineId: str | None = Field(None, max_length=256)
    generalOnly: bool | None = None
    categoryRules: list[CategoryRule] | None = Field(None, max_length=120)


class Assignment(Record):
    organizationId: str = Field(max_length=256)


class Offer(Assignment):
    kind: Literal['offer']
    name: str = Field(min_length=1, max_length=160)
    vertical: str = Field(max_length=100)
    website: str = Field(max_length=2048)
    publisherIds: list[str] = Field(max_length=2000)
    confirmed: bool
    guidelineId: str | None = Field(None, max_length=256)


class Guideline(Assignment):
    kind: Literal['guideline']
    name: str = Field(min_length=1, max_length=160)


class Rule(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True)
    overrideId: str = Field(min_length=1, max_length=80)
    title: str = Field(min_length=1, max_length=160)
    guidance: str = Field(min_length=1, max_length=10000)
    rationale: str = Field(max_length=5000)
    enabled: bool


class Policy(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True)
    officialGuidelines: str = Field(min_length=1, max_length=200000)
    internalOverrides: list[Rule] = Field(max_length=200)


class Account(Assignment):
    kind: Literal['account']


class Integration(Assignment):
    kind: Literal['integration']
    offerIds: list[str] = Field(max_length=2000)


class AssignmentChange(Record):
    revision: int = Field(ge=0)
    assign: bool


class Edit(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True)
    revision: int = Field(ge=0)
    entry: Organization | Offer | Account | Integration | Guideline = Field(discriminator='kind')
    policy: Policy | None = None
    expectedOfferIds: list[str] | None = Field(None, max_length=2000)
    assignmentChanges: list[AssignmentChange] | None = Field(None, max_length=2000)


def directory_call(request: Request, response: Response, function: str, args: dict):
    from .main import require_settings_admin
    require_settings_admin(request)
    response.headers['Cache-Control'] = 'private, no-store'
    try:
        result = storage._convex_call('mutation' if function == 'save' else 'query', 'directory:' + function, args)
    except Exception as exc:
        errors = {
            'Directory record changed': (409, 'This record changed. Close the panel and reload the directory.'),
            'Connected offer': (409, 'The advertiser and category are tied to a live workspace. Rename this offer without moving it.'),
            'Duplicate offer name': (409, 'This advertiser already has an offer with that name. Choose a different name.'),
            'Invalid directory field': (422, 'Check the name and length of each field.'),
            'Unknown directory relationship': (422, 'Choose distinct organizations or offers from this directory.'),
            'Confirmed offers need an owner and vertical': (422, 'Select an owner and enter a vertical to confirm the offer.'),
            'Invalid website': (422, 'Enter an HTTP or HTTPS website without credentials.'),
            'Invalid guideline owner': (422, 'Choose a guideline set from this organization.'),
            'Invalid category rules': (422, 'Choose one additional set per category, different from the general set.'),
            'Duplicate guideline name': (409, 'This organization already has a guideline set with that name.'),
            'Invalid guideline content': (422, 'Add official guidelines and check each internal rule.'),
            'Guideline too large': (422, 'Shorten the guidelines or rules before saving.'),
            'Directory capacity reached': (503, 'The directory is too large to load completely.'),
        }
        status, message = errors.get(str(exc), (503, 'Could not reach the directory. Reload and try again.'))
        raise HTTPException(status, message) from None
    if result is None:
        raise HTTPException(503, 'Directory unavailable.')
    return result


def register(app):
    @app.get('/api/admin/review-destinations')
    def destinations(request: Request, response: Response):
        from .main import require_admin
        require_admin(request)
        response.headers['Cache-Control'] = 'private, no-store'
        return migration_call('labels', {}) if storage.convex_enabled() else []

    @app.get('/api/admin/directory/migration')
    def overview(request: Request, response: Response):
        from .main import require_settings_admin
        require_settings_admin(request)
        response.headers['Cache-Control'] = 'private, no-store'
        return migration_call('overview', {})

    @app.get('/api/admin/directory/migration/compare')
    def check(request: Request, response: Response, id: str = Query(max_length=256), revision: int = Query(ge=1)):
        return comparison(request, response, id, revision)

    @app.post('/api/admin/directory/migration/publish')
    def publish(request: Request, response: Response, payload: Publication):
        result = comparison(request, response, payload.id, payload.revision)
        if payload.stamp != result['summary']['stamp']:
            raise HTTPException(409, 'The offer or its rules changed. Reload the comparison before publishing.')
        if not result['comparison']['releaseConsistent'] or not result['comparison']['sameReportFields']:
            raise HTTPException(409, 'Review and release checks disagree. Keep the current version and check the rules.')
        return migration_call('release', {'item': {**payload.model_dump(), 'comparison': result['comparison']}})


    @app.get('/api/admin/directory')
    def read_directory(request: Request, response: Response):
        return directory_call(request, response, 'list', {})

    @app.get('/api/admin/directory/guideline')
    def read_version(request: Request, response: Response, id: str = Query(max_length=256), revision: int = Query(ge=1)):
        return directory_call(request, response, 'guideline', {'id': id, 'revision': revision})

    @app.put('/api/admin/directory')
    def save_directory(request: Request, response: Response, edit: Edit):
        return directory_call(request, response, 'save', edit.model_dump(exclude_none=True))


class Publication(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True)
    id: str = Field(min_length=1, max_length=256)
    revision: int = Field(ge=1)
    stamp: str = Field(min_length=1, max_length=200_000)


def migration_call(function, args):
    try:
        result = storage._convex_call('mutation' if function == 'release' else 'query', 'migration:' + function, args)
    except Exception as exc:
        if str(exc) == 'Unknown review route':
            raise HTTPException(404, 'This offer has no connected review workspace.') from None
        if str(exc) in {'Comparison expired', 'Home needs independent guidelines'}:
            raise HTTPException(409, 'Policy or access changed. Reload the comparison before publishing.') from None
        result = None
    if result is None:
        raise HTTPException(503, 'Offer information is unavailable. Reload and try again.')
    return result


def comparison(request, response, id, revision):
    from .main import require_settings_admin
    from .review_pipeline.policy_comparison import compare, compose
    require_settings_admin(request)
    response.headers['Cache-Control'] = 'private, no-store'
    data = migration_call('details', {'id': id, 'revision': revision})
    inputs = data['inputs']
    if not inputs:
        raise HTTPException(409, ' '.join(data['summary']['reasons']) or 'Check the offer assignment before comparing.')
    def content(profile):
        return dict(text=profile.official_guidelines, rules=[r.model_dump() for r in profile.internal_overrides])
    try:
        return dict(summary=data['summary'], comparison=compare(inputs),
                    current=content(compose(inputs['base'], inputs['current'])),
                    proposed=content(compose(inputs['proposedBase'], inputs['proposed'])))
    except ValueError:
        raise HTTPException(409, 'Check the assigned rules and their size before comparing.') from None
