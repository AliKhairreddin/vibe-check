"""Owner-only audit history. Never collect request bodies, raw URLs, form data or DOM text."""
import asyncio
import logging
import re
from typing import Literal

from fastapi import HTTPException, Request
from pydantic import BaseModel, ConfigDict, Field

from .review_pipeline import storage

logger = logging.getLogger(__name__)
ACTIONS = {
    'signup': 'Created workspace', 'accept': 'Accepted advertiser invitation',
    'create_review': 'Submitted creative', 'partner_create_review': 'Submitted creative', 'partner_create_job': 'Submitted job',
    'partner_delete_review': 'Deleted creative', 'client_review_pdf': 'Downloaded review PDF',
    'create_client_session': 'Signed in', 'delete_client_session': 'Signed out',
    'create_publisher': 'Invited publisher', 'reset_invite': 'Reset publisher invitation',
    'accept_invitation': 'Accepted invitation', 'suspend_publisher': 'Suspended publisher',
    'delete_submission': 'Deleted submission', 'create_client_share': 'Created share link',
    'revoke_client_link': 'Revoked share link', 'import_guidelines': 'Imported guidelines',
    'organize': 'Organized guidelines', 'decide_client_review': 'Changed decision',
    'publisher_release': 'Released creatives', 'save_guidelines': 'Saved guidelines',
}
ID = re.compile(r'^[a-zA-Z0-9_.-]{1,110}$')


class Interaction(BaseModel):
    model_config = ConfigDict(extra='forbid')
    page: Literal['Reviews', 'Review details', 'Publishers', 'Guidelines', 'Plan', 'Settings',
                  'Shared links', 'Submissions', 'Upload', 'Approvals', 'Workspace']
    control: Literal['Disapprove', 'Override', 'Reset', 'Add note', 'Edit note', 'Automatic approvals', 'Guidelines',
                     'Publishers', 'Review queue', 'Shared links', 'Overview', 'Settings', 'Version history', 'View', 'Button', 'Link', 'Menu', 'Select', 'Toggle', 'Approve', 'Reject',
                     'Save guidelines', 'Save settings', 'Share', 'Release', 'Delete', 'Download',
                     'Open review', 'Sign out', 'Retry', 'Filter', 'Restore', 'Cancel', 'Invite', 'Edit']


class Interactions(BaseModel):
    events: list[Interaction] = Field(min_length=1, max_length=20)


def identity(session, client):
    result = {'actor': session['username'][:160], 'advertiser': client}
    if session.get('role') == 'publisher':
        result['publisher'] = session.get('publisher_ids', {}).get(client, session['publisher_id'])
    return result


async def record(rows):
    if rows:
        await asyncio.to_thread(storage._convex_call_with_retry, 'mutation', 'activity:record', {'events': rows})


async def audit(request, status):
    if not storage.convex_enabled():
        return
    route = request.scope.get('route')
    name = getattr(route, 'name', '')
    if not name or name == 'interactions' or request.method in {'OPTIONS', 'HEAD'}:
        return
    if request.method == 'GET' and not any(word in name for word in ('download', 'pdf', 'evidence', 'export', 'read_policy', 'revision')):
        return
    if status < 300 and name in {'save_guidelines', 'save_vertical', 'update_policy', 'update_vertical', 'save', 'retry',
                                 'release', 'publisher_release', 'submit_approval'}:
        return
    if status < 300 and getattr(request.state, 'decision_recorded', False):
        return
    session = getattr(request.state, 'client_session', None)
    key = getattr(request.state, 'api_principal', None)
    params = request.path_params
    target = next((params[k] for k in ('job_id', 'review_id', 'publisher_id', 'share_id', 'batch_id', 'vertical_id', 'upload_id')
                   if k in params and ID.fullmatch(params[k])), None)
    target = target or getattr(request.state, 'activity_target', None)
    action = ACTIONS.get(name, name.replace('_', ' ').capitalize())
    if name == 'decide_client_review' and status < 300:
        action = 'Reset decision to pending'
    event = {'action': action, 'status': status, **({'target': target} if target else {})}
    try:
        if session:
            ids = session['portal_ids']
            requested = params.get('client_id')
            if requested and requested not in ids:
                return
            rows = [{**identity(session, client), **event, 'source': 'dashboard'} for client in ([requested] if requested else ids)]
            publisher_id = params.get('publisher_id') or getattr(request.state, 'activity_publisher', None)
            if publisher_id and status < 300:
                for row in rows:
                    row['publisher'] = publisher_id
            await record(rows)
        elif key:
            offer = getattr(request.state, 'offer_id', None) or params.get('client_id')
            if not offer and len(key.allowed_offer_ids) == 1:
                offer = key.allowed_offer_ids[0]
            offers = getattr(request.state, 'offer_ids', None) or [offer]
            rows = [{**event, 'advertiser': item if item and ID.fullmatch(item) else '',
                     'actor': key.api_key_id, 'source': 'api'} for item in offers]
            for index in range(0, len(rows), 30):
                await record(rows[index:index+30])
    except Exception as exc:
        logger.warning('Activity capture unavailable (%s)', type(exc).__name__)


def register(app):

    @app.post('/api/client/{client_id}/activity', status_code=202)
    async def interactions(client_id: str, payload: Interactions, request: Request):
        from .main import authenticate_client
        session = await asyncio.to_thread(authenticate_client, request)
        if client_id not in session['portal_ids']:
            raise HTTPException(404, 'Workspace unavailable.')
        actor = identity(session, client_id)
        await record([{**actor, 'source': 'browser', 'status': 202, 'target': item.page,
                       'action': 'Viewed page' if item.control == 'View' else 'Clicked ' + item.control}
                      for item in payload.events])
        return {'recorded': len(payload.events)}

    @app.get('/api/admin/activity')
    def history(request: Request, start: int, end: int, advertiser: str = '', publisher: str = '', cursor: str = ''):
        from .main import require_settings_admin
        require_settings_admin(request)
        if end <= start or end - start > 366 * 86400000:
            raise HTTPException(422, 'Select a period of up to one year.')
        args = {'start': start, 'end': end, **{k: val for k, val in (
            ('advertiser', advertiser), ('publisher', publisher), ('cursor', cursor)) if val}}
        result = storage._convex_call('query', 'activity:list', args)
        if result is None:
            raise HTTPException(503, 'Activity history unavailable.')
        return result
