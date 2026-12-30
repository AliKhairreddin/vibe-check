"""Resolve explicit offers before admitting a creative. Each decision has its own durable review."""
import asyncio
import logging
import uuid

from fastapi import HTTPException
from fastapi.responses import JSONResponse
from pydantic import TypeAdapter, ValidationError

from . import advertiser_verticals, directory, workspaces
from .review_pipeline.models import ReviewTarget
from .review_pipeline.comparison_cache import link_file

logger = logging.getLogger(__name__)


def catalog(principal=None):
    return {row['id']: row for row in directory.migration_call('labels', {})
            if not principal or not principal.allowed_offer_ids or row['clientId'] in principal.allowed_offer_ids}


def resolve(ids, principal=None):
    rows = catalog(principal)
    # Old API workspace IDs continue to refer to the original Auto offer here.
    keys = [key if key in rows else 'offer:' + key for key in ids]
    if len(set(keys)) != len(keys):
        raise HTTPException(422, 'Each offer can only be selected once.')
    result = []
    for key in keys:
        if key not in rows:
            raise HTTPException(403 if principal else 409,
                                'An offer is unknown or unavailable to this account. Refresh the offer list.')
        row = rows[key]
        if not row['enabled']:
            raise HTTPException(409, f"{row['name']} is paused. Choose another offer.")
        result.append(row)
    return result


def prepare(targets, context, ad_copy, policy_text, notes, manual_transcript, model,
            frame_interval_seconds, scene_detection, *, landing_page_url='', copy_kind='ad_copy', request=None):
    from .main import parse_review_vertical, review_meta
    if isinstance(targets, str):
        try:
            targets = TypeAdapter(list[ReviewTarget]).validate_json(targets)
        except ValidationError:
            raise HTTPException(422, 'Provide an array of offers to review.') from None
    if not 2 <= len(targets) <= 10:
        raise HTTPException(422, 'Choose between 2 and 10 distinct offers.')
    if context:
        # The browser selects advertisers, never publisher identities. Resolve
        # each membership from the authenticated session, including on chunk completion.
        if any(t.batch_id or t.batch_item_id for t in targets):
            raise HTTPException(422, 'Batch references are not allowed on publisher uploads.')
        if targets[0].client_id and targets[0].client_id != context['clientId']:
            raise HTTPException(422, 'Upload the creative through the first selected advertiser.')
        memberships = {context['clientId']: context}
        rows = []
        for target in targets:
            client_id = target.client_id or context['clientId']
            if client_id not in memberships:
                if request is None:
                    raise HTTPException(403, 'Publisher access required.')
                memberships[client_id] = workspaces.upload_context(request, client_id)
            rows.append({'clientId': client_id, 'verticalId': parse_review_vertical(target.id)})
        if len({(r['clientId'], r['verticalId']) for r in rows}) != len(targets):
            raise HTTPException(422, 'Each offer can only be selected once.')
        policy_text = model = ''
    else:
        if any(t.client_id for t in targets):
            raise HTTPException(422, 'Select offers by ID in the admin dashboard.')
        rows = resolve([t.id for t in targets])
    group = uuid.uuid4().hex
    checks = []
    for target, row in zip(targets, rows):
        if bool(target.batch_id) != bool(target.batch_item_id):
            raise HTTPException(422, 'Incomplete batch reference.')
        owner = row['clientId']
        scope = dict(memberships[owner]) if context else dict(clientId=owner, offerId=owner)
        snapshot, selected = advertiser_verticals.review_snapshot(scope, row['verticalId'])
        meta = review_meta(ad_copy, policy_text, notes, manual_transcript, model,
                           frame_interval_seconds, scene_detection, target.batch_id, target.batch_item_id,
                           [owner], snapshot=snapshot)
        meta.vertical = row['verticalId']
        meta.comparison_group = group
        meta.landing_page_url = landing_page_url
        meta.copy_kind = copy_kind
        if context:
            if meta.primary_offer_id != owner:
                raise HTTPException(409, 'The selected offer no longer belongs to this advertiser.')
            meta.publisher_id = scope['publisherId']
        if selected:
            meta.vertical_policy_version = int(selected['version'])
            meta.vertical_policy_name = selected['name']
            meta.vertical_uses_default = selected['includeDefault']
        checks.append((target.id, meta))
    return checks


async def dispatch(checks, context, first_id, media_path, media_kind, file_name, size=None, drive_file=None,
                   reserved_ids=None):
    from .main import enqueue_job, job_dir, link_queued_drive_review
    ids = reserved_ids or [first_id] + [uuid.uuid4().hex for _ in checks[1:]]
    owners = [None] * len(ids)
    if context:
        owners = [dict(clientId=meta.primary_offer_id, publisherId=meta.publisher_id) for _, meta in checks]
        args = {k: context[k] for k in ('clientId', 'publisherId', 'uploadGroup', 'uploadIndex', 'submissionSet', 'creativeIndex') if k in context}
        args['checks'] = []
        for job_id, (_, meta), owner in zip(ids, checks, owners):
            check = {'jobId': job_id, 'verticalId': meta.vertical}
            if owner['clientId'] != context['clientId']:
                check.update(owner)
                if context.get('uploadGroup'):
                    check['uploadGroup'] = uuid.uuid5(uuid.NAMESPACE_URL, f"{owner['publisherId']}:{context['uploadGroup']}").hex
            args['checks'].append(check)
        await asyncio.to_thread(workspaces.call, 'claimComparison', args, mutation=True)
    # A fast worker can finish and delete its source before a later enqueue.
    # Give every sibling a private path before allowing the first one to start.
    if media_path:
        try:
            for job_id in ids[1:]:
                await asyncio.to_thread(link_file, media_path, job_dir(job_id) / file_name)
        except OSError:
            for job_id, owner in zip(ids, owners):
                workspaces.release_unstarted_submission(owner, job_id)
                if job_id != first_id:
                    (job_dir(job_id) / file_name).unlink(missing_ok=True)
            raise HTTPException(503, 'Could not prepare this upload for all selected offers.') from None
    results = []
    for job_id, (key, meta), owner in zip(ids, checks, owners):
        target = {'id': key}
        if owner:
            target['client_id'] = owner['clientId']
        try:
            folder = job_dir(job_id)
            path = folder / file_name if media_path or drive_file else None
            (folder / 'request.json').write_text(meta.model_dump_json(), encoding='utf-8')
            record = await enqueue_job(job_id, path, media_kind, meta, file_name, file_size=size,
                                       **({'drive_file': drive_file} if drive_file else {}))
        except Exception as exc:
            logger.exception('Could not enqueue offer review %s', job_id)
            workspaces.release_unstarted_submission(owner, job_id)
            results.append({**target, 'error': str(exc.detail) if isinstance(exc, HTTPException)
                            else 'Unable to queue this offer. Check history before retrying.'})
            continue
        if drive_file:
            record = link_queued_drive_review(record, drive_file, f'Selected “{file_name}” from Drive.')
        results.append({**target, 'review': record.model_dump(mode='json')})
    return JSONResponse({'checks': results})


def partner_checks(principal, ids):
    from .review_pipeline.models import ReviewRequestMeta
    checks = []
    for row in resolve(ids, principal):
        workspace = row['clientId']
        (profiles, outcomes), selected = advertiser_verticals.review_snapshot(
            dict(clientId=workspace, offerId=workspace), row['verticalId'])
        checks.append((row['id'], ReviewRequestMeta(
            offer_profiles=profiles, offer_outcomes=outcomes, vertical=row['verticalId'],
            api_partner_id=principal.partner_id, api_key_id=principal.api_key_id,
            vertical_policy_version=selected['version'] if selected else None,
            vertical_policy_name=selected['name'] if selected else None,
            vertical_uses_default=selected['includeDefault'] if selected else True)))
    return checks


def result_key(principal, name):
    from .main import resolve_partner_offer_id
    if name is None:
        return None
    if ':' in name:
        if name not in catalog(principal):
            raise HTTPException(403, 'This API key cannot access that offer.')
        return name
    return resolve_partner_offer_id(principal, name)


def upload_targets(principal, value, offer_name, ad_copy, policy_text, notes, transcript, interval, scenes, external_id):
    from .review_pipeline.partner_api import ComparisonSelection
    if offer_name is not None:
        raise HTTPException(422, 'Choose either offer_ids or offer_name.')
    try:
        keys = ComparisonSelection(offer_ids=TypeAdapter(list[str]).validate_json(value)).offer_ids
    except ValidationError:
        raise HTTPException(422, 'offer_ids must be a JSON array of 2–10 distinct offer IDs.') from None
    if policy_text.strip() and not principal.allow_custom_policy:
        raise HTTPException(403, 'This partner is not permitted to submit custom policy supplements.')
    if not 0.25 <= interval <= 30:
        raise HTTPException(400, 'frame_interval_seconds must be between 0.25 and 30.')
    checks = partner_checks(principal, keys)
    group = uuid.uuid4().hex
    for _, meta in checks:
        meta.ad_copy = ad_copy.strip()
        meta.policy_text = policy_text
        meta.notes = notes
        meta.manual_transcript = transcript
        meta.frame_interval_seconds = interval
        meta.scene_detection = scenes
        meta.api_external_id = external_id
        meta.comparison_group = group
    return checks


async def partner_upload(principal, checks, key, name, file_name, kind, path, size, *, source_id=None):
    """Reserve the entire comparison once, including for retried chunk completion."""
    import hashlib
    import json
    import os
    from .main import partner_storage_error, fail_claimed_api_review, job_dir
    from .review_pipeline import partner_jobs, comparison_cache
    meta = checks[0][1]
    job_id = uuid.uuid4().hex
    batch_id = 'batch_' + (source_id or uuid.uuid4().hex)
    request = [name, file_name, kind, meta.api_external_id, [t for t, _ in checks], meta.ad_copy,
               meta.notes, meta.manual_transcript, meta.policy_text, meta.frame_interval_seconds,
               meta.scene_detection, (await asyncio.to_thread(comparison_cache.fingerprint, path)).hex() if path else '']
    args = {
        'partnerId': principal.partner_id, 'apiKeyId': principal.api_key_id, 'batchId': batch_id,
        'requestHash': hashlib.sha256(json.dumps(request).encode()).hexdigest(),
        'offerId': meta.primary_offer_id, 'offerName': 'Comparison', 'requestMeta': '',
        'maxBytes': min(principal.max_upload_mb, int(os.getenv('MAX_UPLOAD_MB', '400'))) * 1024 * 1024,
        'upload': {'fileName': file_name, 'fileSize': size, 'mediaKind': kind, 'hasAdCopy': meta.has_ad_copy},
        'targets': [{'id': target, 'workspace': item.primary_offer_id, 'vertical': item.vertical,
                     'name': item.offer_profiles[0].display_name, 'requestMeta': '{}'} for target, item in checks],
        'creatives': [{'jobId': job_id, 'assetId': meta.api_external_id or job_id,
                       'creativeName': name or file_name, 'mediaUrl': ''}],
    }
    if key:
        args['idempotencyKey'] = key
    try:
        batch = await asyncio.to_thread(partner_jobs._convex_call, 'mutation', 'apiJobs:submit', args)
    except Exception as exc:
        raise partner_storage_error(exc) from None
    ids = [row['review_id'] for row in batch['assets']]
    if ids[0] != job_id:
        return batch
    try:
        first_path = None
        if path:
            first_path = job_dir(job_id) / file_name
            await asyncio.to_thread(link_file, path, first_path)
        result = await dispatch(checks, None, job_id, first_path, kind, file_name, size, reserved_ids=ids)
        errors = [row.get('error') for row in json.loads(result.body)['checks']]
    except OSError:
        errors = ['Could not prepare comparison upload.'] * len(ids)
    except HTTPException as exc:
        errors = [str(exc.detail)] * len(ids)
    if any(errors):
        for child, error in zip(ids, errors):
            if error:
                await fail_claimed_api_review(child, file_name=file_name, file_size=size,
                    has_ad_copy=meta.has_ad_copy, has_creative=bool(path), message=error)
        return await asyncio.to_thread(partner_jobs.get_batch, principal, batch['job_id'])
    return batch
