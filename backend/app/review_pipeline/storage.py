from __future__ import annotations

import atexit
import json
import os
import random
import re
import shutil
import tempfile
import threading
import time
import urllib.error
from contextvars import ContextVar
from pathlib import Path
from typing import Any

import httpx

# Propagates through asyncio tasks and anyio/asyncio thread workers. Durable API
# attempts carry a fencing token so an expired worker cannot publish a result.
api_job_lease: ContextVar[str | None] = ContextVar('api_job_lease', default=None)

from .limits import MAX_BATCH_ITEMS, MAX_BATCHES_PER_LOOKUP
from .models import (
    BatchReviewContext,
    CreateBatchItem,
    DeletedReview,
    JobRecord,
    JobStatus,
    OfferOutcome,
    OfferProfile,
    OfferProfileInput,
    ReviewBatch,
    ReviewBatchItem,
    ReviewHistoryItem,
    ReviewHistoryPage,
    ReviewOutcomeCounts,
    ReviewStats,
    ReviewSource,
)
from .guidelines import built_in_acp_profile
from .offer_catalog import KNOWN_OFFERS, KNOWN_OFFER_NAMES, offer_sort_key
from .verticals import ReviewVertical, classify_review_vertical

JOB_DATA_DIR = Path(os.getenv('JOB_DATA_DIR', 'data/jobs'))
CONVEX_URL = os.getenv('CONVEX_URL', '').rstrip('/')
CONVEX_HTTP_SECRET = os.getenv('CONVEX_HTTP_SECRET', '')
OFFER_SETTINGS_FILE = 'offer_profiles.json'
OFFER_REVISIONS_FILE = 'offer_profile_revisions.json'
CLIENT_DECISIONS_FILE = 'client_review_decisions.json'
CLIENT_DECISION_HISTORY_FILE = 'client_review_decision_history.json'
PROCESSING_METRICS_FILE = 'processing_metrics.json'
REPORT_PDF_LAYOUT_VERSION = 3
MAX_OFFER_PROFILE_BYTES = 850_000
MAX_REPORT_RESULT_BYTES = 800_000
MAX_OFFER_OVERRIDES = 100
OFFER_ID_PATTERN = re.compile(r'^[a-z0-9](?:[a-z0-9_-]{0,78}[a-z0-9])?$')
RESULT_STATUSES = {'green','yellow','red'}
TRANSIENT_CONVEX_HTTP_CODES = {408, 409, 425, 429}
CONVEX_CALL_ATTEMPTS = 4
CONVEX_RETRY_BASE_SECONDS = 0.2
# Completions from different containers contend on the same batch document.
# Allow a burst to drain without repeating media processing or AI review.
BATCH_COMPLETION_ATTEMPTS = 12
_convex_client: httpx.Client | None = None
_convex_client_lock = threading.Lock()


def _get_convex_client() -> httpx.Client:
    # One thread-safe pool per backend process, shared by API and review workers.
    global _convex_client
    with _convex_client_lock:
        if _convex_client is None:
            _convex_client = httpx.Client(
                timeout=30,
                limits=httpx.Limits(
                    max_connections=100,
                    max_keepalive_connections=20,
                    keepalive_expiry=60,
                ),
            )
        return _convex_client


@atexit.register
def close_convex_client() -> None:
    global _convex_client
    with _convex_client_lock:
        client, _convex_client = _convex_client, None
    if client is not None:
        client.close()


LEGACY_RESULT_STATUSES = {
    'pass': 'green',
    'amber': 'yellow',
    'yellow': 'yellow',
    'orange': 'yellow',
    'needs_review': 'yellow',
    'likely_violation': 'red',
}
CALIBRATION_FEEDBACK_REASONS = {
    'false_positive',
    'confirmed_issue',
    'missed_policy_issue',
    'partner_preference',
}
CLIENT_FEEDBACK_REASONS = {
    *CALIBRATION_FEEDBACK_REASONS,
    'one_off_exception',
    'business_decision',
}

def _normalize_result_status(status:Any)->str|None:
    if status in RESULT_STATUSES:
        return status
    return LEGACY_RESULT_STATUSES.get(status)


REPORT_STATUS_FIELDS = {
    'ad_copy_result',
    'adCopyResult',
    'creative_result',
    'creativeResult',
    'overall_status',
    'overallStatus',
    'status',
}


def _normalize_report_statuses(value:Any)->Any:
    if isinstance(value, list):
        return [_normalize_report_statuses(item) for item in value]
    if not isinstance(value, dict):
        return value
    normalized={}
    for key,item in value.items():
        if key in REPORT_STATUS_FIELDS:
            normalized[key]=_normalize_result_status(item) or item
        else:
            normalized[key]=_normalize_report_statuses(item)
    return normalized

def job_dir(job_id:str)->Path:
    p=JOB_DATA_DIR/job_id; p.mkdir(parents=True, exist_ok=True); return p

def write_json(path:Path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    encoded=json.dumps(data, indent=2, ensure_ascii=False)
    descriptor,temp_name=tempfile.mkstemp(
        dir=path.parent,
        prefix=f'.{path.name}.',
        suffix='.tmp',
        text=True,
    )
    temp_path=Path(temp_name)
    try:
        with os.fdopen(descriptor,'w',encoding='utf-8') as handle:
            handle.write(encoded)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(temp_path,path)
    finally:
        temp_path.unlink(missing_ok=True)

def read_json(path:Path):
    return json.loads(path.read_text(encoding='utf-8'))

def now_ms()->int:
    return int(time.time() * 1000)

def batch_path(batch_id:str)->Path:
    return JOB_DATA_DIR/'batches'/f'{batch_id}.json'

def convex_enabled()->bool:
    return bool(CONVEX_URL and CONVEX_HTTP_SECRET)


def backfill_review_offer_stats(*, max_pages:int=10)->dict[str, Any]:
    if not convex_enabled():
        return {'processed':0, 'is_done':True}
    processed=0
    is_done=False
    for _page in range(max(1, min(max_pages, 20))):
        result=_convex_call('mutation', 'reviews:backfillOfferStats', {})
        if not isinstance(result, dict):
            raise RuntimeError('Review stats backfill returned an invalid response.')
        processed += int(result.get('processed', 0))
        is_done=bool(result.get('isDone'))
        if is_done:
            break
    return {'processed':processed, 'is_done':is_done}

class ConvexContentionError(RuntimeError):
    """A system OCC failure after Convex's own automatic attempts."""


def _convex_call(kind:str, path:str, args:dict[str, Any])->Any:
    if not convex_enabled():
        return None
    lease_id = api_job_lease.get()
    if lease_id and path in {'reviews:upsertStatus', 'reviews:setReport', 'apiPartners:saveEvidence', 'reviewEvidenceFrames:save', 'reportArtifacts:save'}:
        args = {**args, 'apiLeaseId': lease_id}
    payload={
        'path': path,
        'args': {**args, 'secret': CONVEX_HTTP_SECRET},
        'format': 'json',
    }
    url=f'{CONVEX_URL}/api/{kind}'
    try:
        response=_get_convex_client().post(url, json=payload, headers={'accept':'application/json'})
        response.raise_for_status()
    except httpx.HTTPStatusError as exc:
        # Preserve the existing caller/retry contract when changing transport.
        raise urllib.error.HTTPError(
            url, exc.response.status_code, exc.response.reason_phrase,
            exc.response.headers, None,
        ) from None
    except httpx.RequestError as exc:
        raise urllib.error.URLError(type(exc).__name__) from None
    data=response.json()
    if data.get('status') != 'success':
        # Production Convex deployments redact ordinary exception messages.
        # Explicit string ConvexError data is the server's public application error.
        public_error = data.get('errorData')
        if isinstance(public_error, str):
            raise RuntimeError(public_error)
        message=data.get('errorMessage') or 'Convex request failed'
        if re.search(
            r'Documents read from or written to.+changed while this mutation was being run'
            r'.+every subsequent retry', message, re.S,
        ):
            raise ConvexContentionError(message)
        raise RuntimeError(message)
    return data.get('value')

def _convex_call_with_retry(kind:str, path:str, args:dict[str, Any])->Any:
    """Retry transient Convex transport and contention responses.

    A batch can advance several review jobs simultaneously. Convex already
    retries optimistic-concurrency conflicts inside a mutation, but a sustained
    burst can still surface as a transient HTTP error. Progress persistence is
    idempotent, so retrying the whole call keeps infrastructure contention from
    being misclassified as a failed creative.
    """
    attempts = BATCH_COMPLETION_ATTEMPTS if path == 'batches:finishItem' else CONVEX_CALL_ATTEMPTS
    for attempt in range(1, attempts + 1):
        try:
            return _convex_call(kind, path, args)
        except urllib.error.HTTPError as exc:
            transient = (
                exc.code in TRANSIENT_CONVEX_HTTP_CODES
                or exc.code >= 500
            )
            if not transient or attempt == attempts:
                raise
        except (urllib.error.URLError, TimeoutError, ConvexContentionError):
            if attempt == attempts:
                raise
        delay=min(5.0, CONVEX_RETRY_BASE_SECONDS * (2 ** (attempt - 1)))
        time.sleep(delay + random.uniform(0, delay))
    raise RuntimeError('Convex retry loop exited unexpectedly.')

def set_status(job_id:str, status:JobStatus, progress:int, message:str='', file_name:str='', file_size:int|None=None, has_ad_copy:bool|None=None, has_creative:bool|None=None, batch_id:str|None=None, batch_item_id:str|None=None, offer_ids:list[str]|None=None, primary_offer_id:str|None=None, automation_run_id:str|None=None, vertical:ReviewVertical|None=None)->JobRecord:
    from ..platform_monitoring import INSTANCE_ID
    current_file_name=file_name
    current_file_size=file_size
    current_has_ad_copy=True if has_ad_copy is None else has_ad_copy
    current_has_creative=True if has_creative is None else has_creative
    current_batch_id=batch_id
    current_batch_item_id=batch_item_id
    current_offer_ids=offer_ids or ['acp']
    current_primary_offer_id=primary_offer_id or current_offer_ids[0]
    current_vertical=vertical or classify_review_vertical(current_file_name)
    source_values:dict[str, Any]={}
    local_path=job_dir(job_id)/'status.json'
    created_at=now_ms()
    if local_path.exists():
        current=JobRecord.model_validate(read_json(local_path))
        if not current_file_name:
            current_file_name=current.file_name
        if current_file_size is None:
            current_file_size=current.file_size
        if has_ad_copy is None:
            current_has_ad_copy=current.has_ad_copy
        if has_creative is None:
            current_has_creative=current.has_creative
        if current_batch_id is None:
            current_batch_id=current.batch_id
        if current_batch_item_id is None:
            current_batch_item_id=current.batch_item_id
        if offer_ids is None:
            current_offer_ids=current.offer_ids
        if primary_offer_id is None:
            current_primary_offer_id=current.primary_offer_id
        if vertical is None:
            current_vertical=current.vertical
        source_values={
            'source_kind':current.source_kind,
            'source_status':current.source_status,
            'source_url':current.source_url,
            'source_file_id':current.source_file_id,
            'source_message':current.source_message,
            'source_checked_at':current.source_checked_at,
        }
        created_at=current.created_at or created_at

    release_values = {'released_offer_ids': current.released_offer_ids, 'released_at': current.released_at} if local_path.exists() else {'released_offer_ids': []}
    rec=JobRecord(**release_values,job_id=job_id,file_name=current_file_name,file_size=current_file_size,status=status,progress=progress,message=message,report_ready=(status==JobStatus.complete),has_creative=current_has_creative,has_ad_copy=current_has_ad_copy,batch_id=current_batch_id,batch_item_id=current_batch_item_id,offer_ids=current_offer_ids,primary_offer_id=current_primary_offer_id,created_at=created_at,updated_at=now_ms(),vertical=current_vertical,**source_values)
    write_json(local_path, rec.model_dump(mode='json'))
    review_args = {
        'processingInstanceId': INSTANCE_ID,
        'fileName': rec.file_name,
        'hasAdCopy': rec.has_ad_copy,
        'hasCreative': rec.has_creative,
        'jobId': rec.job_id,
        'message': rec.message,
        'progress': rec.progress,
        'reportReady': rec.report_ready,
        'status': rec.status.value,
        'vertical': rec.vertical,
        'offerIds': rec.offer_ids,
        'primaryOfferId': rec.primary_offer_id,
    }
    if rec.batch_id:
        review_args['batchId'] = rec.batch_id
    if rec.batch_item_id:
        review_args['batchItemId'] = rec.batch_item_id
    if rec.file_size is not None:
        review_args['fileSize'] = rec.file_size
    if automation_run_id:
        review_args['automationRunId'] = automation_run_id
    _convex_call_with_retry('mutation', 'reviews:upsertStatus', review_args)
    # Convex hydrates batch progress from these review rows. Fetching the entire
    # batch (including every job's client decisions) per progress event is quadratic.
    if rec.batch_id and rec.batch_item_id and not convex_enabled():
        _update_local_batch_item(
            rec.batch_id,
            rec.batch_item_id,
            status=rec.status.value,
            job_id=rec.job_id,
            message=rec.message,
        )
    return rec

def set_review_source(job_id:str, source:ReviewSource)->None:
    local_path=JOB_DATA_DIR/job_id/'status.json'
    if local_path.exists():
        current=JobRecord.model_validate(read_json(local_path)).with_source(source)
        current.updated_at=now_ms()
        write_json(local_path, current.model_dump(mode='json'))
    args:dict[str, Any]={
        'jobId':job_id,
        'status':source.status,
        'message':source.message,
        'checkedAt':source.checked_at,
    }
    if source.kind:
        args['kind']=source.kind
    if source.url:
        args['url']=source.url
    if source.file_id:
        args['fileId']=source.file_id
    _convex_call('mutation', 'reviews:setSource', args)

def get_status(job_id:str)->JobRecord:
    remote=_convex_call('query', 'reviews:getStatus', {'jobId': job_id})
    if convex_enabled():
        if remote:
            return JobRecord.model_validate(remote)
        raise FileNotFoundError(job_id)
    if (JOB_DATA_DIR/job_id/'deleted.json').exists():
        raise FileNotFoundError(job_id)
    p=job_dir(job_id)/'status.json'
    if not p.exists(): raise FileNotFoundError(job_id)
    return JobRecord.model_validate(read_json(p))

def set_report(job_id:str, report:dict[str, Any], automation_run_id:str|None=None)->None:
    offer_results=report.get('offer_results')
    results=offer_results if isinstance(offer_results, list) and offer_results else [report]
    for result in results:
        if not isinstance(result, dict):
            raise ValueError('Offer report results must be JSON objects.')
        result_size=len(json.dumps(result, ensure_ascii=False).encode('utf-8'))
        if result_size > MAX_REPORT_RESULT_BYTES:
            offer_id=result.get('offer_id') or 'unknown offer'
            raise ValueError(
                f'The generated report for {offer_id} is too large to save. '
                'Run the review again with shorter policy supplements or fewer findings.'
            )
    if report.get('schema_version') == 2:
        record=get_status(job_id)
        actual_ids={
            str(result.get('offer_id') or '').strip().lower()
            for result in results
            if isinstance(result, dict) and str(result.get('offer_id') or '').strip()
        }
        expected_ids=set(record.offer_ids)
        if actual_ids != expected_ids:
            raise ValueError('Report offer results do not match the review offer snapshot.')
        primary_offer_id=str(report.get('primary_offer_id') or '').strip().lower()
        if primary_offer_id not in expected_ids:
            raise ValueError('Report primary offer is not part of the review offer snapshot.')
    write_json(job_dir(job_id)/'report.json', report)
    args={'jobId': job_id, 'report': report}
    if automation_run_id:
        args['automationRunId']=automation_run_id
    _convex_call('mutation', 'reviews:setReport', args)


def save_processing_metrics(job_id:str, metrics:dict[str, Any])->None:
    if metrics.get('jobId') != job_id:
        raise ValueError('Processing metrics must match the review job ID.')
    write_json(job_dir(job_id)/PROCESSING_METRICS_FILE, metrics)
    _convex_call_with_retry(
        'mutation',
        'reviewProcessingMetrics:save',
        metrics,
    )

def get_report(job_id:str)->dict[str, Any]|None:
    remote=_convex_call('query', 'reviews:getReport', {'jobId': job_id})
    if convex_enabled():
        return _normalize_report_statuses(remote)
    if (JOB_DATA_DIR/job_id/'deleted.json').exists():
        return None
    p=job_dir(job_id)/'report.json'
    if not p.exists():
        return None
    return _normalize_report_statuses(read_json(p))


def get_batch_offer_summaries(job_ids:list[str])->dict[str, dict[str, Any]]:
    unique_job_ids=list(dict.fromkeys(job_id for job_id in job_ids if job_id))[:MAX_BATCH_ITEMS]
    if not unique_job_ids:
        return {}
    remote=_convex_call(
        'query',
        'reviews:getBatchOfferSummaries',
        {'jobIds':unique_job_ids},
    )
    if remote is not None:
        return {
            value['job_id']:{'offer_results':value.get('offer_results', [])}
            for value in remote
            if isinstance(value, dict) and value.get('job_id')
        }
    if convex_enabled():
        return {}
    summaries={}
    for job_id in unique_job_ids:
        report=get_report(job_id)
        if isinstance(report, dict):
            summaries[job_id]=report
    return summaries

def create_batch(
    batch_id:str,
    items:list[CreateBatchItem],
    offer_outcomes:list[OfferOutcome]|None=None,
    *,
    source_label:str|None=None,
    review_context:BatchReviewContext|None=None,
)->ReviewBatch:
    timestamp=now_ms()
    outcome_snapshot=(
        [outcome.model_copy(deep=True) for outcome in offer_outcomes]
        if offer_outcomes is not None
        else current_offer_outcomes()
    )
    batch=ReviewBatch(
        batch_id=batch_id,
        created_at=timestamp,
        updated_at=timestamp,
        expected_count=len(items),
        source_label=source_label,
        review_context=review_context,
        items=[
            ReviewBatchItem(
                **item.model_dump(),
                offer_outcomes=[outcome.model_copy(deep=True) for outcome in outcome_snapshot],
            )
            for item in items
        ],
    )
    write_json(batch_path(batch_id), batch.model_dump(mode='json'))
    remote=_convex_call('mutation', 'batches:createBatch', {
        'batchId': batch_id,
        **({'sourceLabel': source_label} if source_label else {}),
        **({
            'reviewContext': {
                **({'driveId': review_context.drive_id} if review_context.drive_id else {}),
                'adCopy': review_context.ad_copy,
                'policyText': review_context.policy_text,
                'notes': review_context.notes,
                'manualTranscript': review_context.manual_transcript,
                **({'model': review_context.model} if review_context.model else {}),
                'frameIntervalSeconds': review_context.frame_interval_seconds,
                'sceneDetection': review_context.scene_detection,
                'offerIds': review_context.offer_ids,
            },
        } if review_context else {}),
        'items': [
            {
                'itemId': item.item_id,
                'fileName': item.file_name,
                'mediaKind': item.media_kind,
                **({'driveId': item.drive_id} if item.drive_id else {}),
                **({'driveFileId': item.drive_file_id} if item.drive_file_id else {}),
                **({'vertical': item.vertical} if item.vertical else {}),
                'offerOutcomes': [
                    {
                        'offerId':outcome.offer_id,
                        'offerName':outcome.offer_name,
                        'evaluationState':outcome.evaluation_state,
                        **({'withOverride':True} if outcome.with_override else {}),
                        'message':outcome.message,
                    }
                    for outcome in outcome_snapshot
                ],
            }
            for item in items
        ],
    })
    return ReviewBatch.model_validate(remote) if remote is not None else batch

def _local_batch_with_decisions(batch:ReviewBatch)->ReviewBatch:
    decisions=_latest_local_client_decisions()
    for item in batch.items:
        for outcome in item.offer_outcomes:
            if outcome.evaluation_state != 'evaluated':
                continue
            assessment=outcome.automated_status or outcome.overall_status
            decision=decisions.get((outcome.offer_id, item.job_id))
            outcome.automated_status=assessment
            outcome.client_decision=decision.get('decision') if decision else None
            outcome.client_decided_at=decision.get('decidedAt') if decision else None
            outcome.client_feedback_note=decision.get('feedbackNote') if decision else None
            outcome.client_feedback_reason=decision.get('feedbackReason') if decision else None
            outcome.effective_status=(
                'green' if outcome.client_decision == 'approved'
                else 'red' if outcome.client_decision == 'disapproved'
                else assessment
            )
            outcome.overall_status=outcome.effective_status
    return batch

def get_batch(batch_id:str)->ReviewBatch:
    remote=_convex_call('query', 'batches:getBatch', {'batchId': batch_id})
    if remote is not None:
        return ReviewBatch.model_validate(remote)
    path=batch_path(batch_id)
    if not path.exists():
        raise FileNotFoundError(batch_id)
    return _local_batch_with_decisions(ReviewBatch.model_validate(read_json(path)))

def get_batch_progress(batch_id: str) -> list[JobRecord]:
    if convex_enabled():
        rows = _convex_call('query', 'reviews:getBatchProgress', {'batchId': batch_id})
        return [JobRecord.model_validate(row) for row in rows]
    records = []
    for item in get_batch(batch_id).items:
        if item.job_id:
            try:
                records.append(get_status(item.job_id))
            except FileNotFoundError:
                continue
    return records

def get_batches(batch_ids:list[str])->list[ReviewBatch]:
    unique_batch_ids=list(dict.fromkeys(batch_id for batch_id in batch_ids if batch_id))[:MAX_BATCHES_PER_LOOKUP]
    if not unique_batch_ids:
        return []
    remote=_convex_call('query', 'batches:getBatches', {'batchIds':unique_batch_ids})
    if remote is not None:
        return [ReviewBatch.model_validate(batch) for batch in remote]
    if convex_enabled():
        return []
    batches=[]
    for batch_id in unique_batch_ids:
        path=batch_path(batch_id)
        if not path.exists():
            continue
        batches.append(_local_batch_with_decisions(ReviewBatch.model_validate(read_json(path))))
    return batches

def _update_local_batch_item(
    batch_id:str,
    item_id:str,
    *,
    status:str,
    job_id:str|None=None,
    result:str|None=None,
    offer_outcomes:list[OfferOutcome]|None=None,
    message:str='',
    claim_notification:bool=False,
)->tuple[ReviewBatch,bool]:
    batch=get_batch(batch_id)
    target=next((item for item in batch.items if item.item_id == item_id), None)
    if target is None:
        raise KeyError(item_id)
    if (target.job_id is not None and target.job_id != job_id) or (target.status == 'complete' and status != 'complete'):
        return batch,False
    # Persist the assessment snapshot, never the decision overlay returned to viewers.
    for item in batch.items:
        for outcome in item.offer_outcomes:
            outcome.overall_status=outcome.automated_status or outcome.overall_status
            outcome.automated_status=None
            outcome.effective_status=None
            outcome.client_decision=None
            outcome.client_decided_at=None
            outcome.client_feedback_note=None
            outcome.client_feedback_reason=None
    normalized_result=_normalize_result_status(result)
    target.status=status
    if job_id:
        target.job_id=job_id
    if normalized_result:
        target.result=normalized_result
    if offer_outcomes is not None:
        target.offer_outcomes=[outcome.model_copy(deep=True) for outcome in offer_outcomes]
    elif normalized_result:
        unrated_evaluated=[
            outcome
            for outcome in target.offer_outcomes
            if outcome.evaluation_state == 'evaluated' and outcome.overall_status is None
        ]
        # Legacy callers only provide the primary result. Fill it when the
        # eligibility snapshot has exactly one possible target; otherwise
        # leave the per-offer cells unrated instead of guessing.
        if len(unrated_evaluated) == 1:
            unrated_evaluated[0].overall_status=normalized_result
    target.message=message
    batch.updated_at=now_ms()
    should_notify=(
        claim_notification
        and batch.notification_status == 'pending'
        and all(item.status in {'complete','failed','upload_failed'} for item in batch.items)
    )
    if should_notify:
        batch.notification_status='claimed'
    write_json(batch_path(batch_id), batch.model_dump(mode='json'))
    return batch, should_notify

def update_batch_item(batch_id:str, item_id:str, *, status:str, job_id:str|None=None, message:str='')->ReviewBatch:
    local,_=_update_local_batch_item(
        batch_id,
        item_id,
        status=status,
        job_id=job_id,
        message=message,
    )
    args={'batchId':batch_id,'itemId':item_id,'status':status,'message':message}
    if job_id:
        args['jobId']=job_id
    remote=_convex_call_with_retry('mutation', 'batches:updateItemStatus', args)
    return ReviewBatch.model_validate(remote) if remote is not None else local


def claim_batch_item_retry(batch_id:str, item_id:str, job_id:str)->bool:
    remote=_convex_call_with_retry('mutation', 'batches:claimItemRetry', {
        'jobId':job_id,
        'batchId':batch_id,
        'itemId':item_id,
    })
    if remote is not None:
        return bool(remote.get('claimed')) if isinstance(remote, dict) else False
    batch=get_batch(batch_id)
    for item in batch.items:
        if item.item_id != item_id:
            continue
        if item.status == 'retrying' and item.job_id == job_id:
            return True
        if item.status != 'upload_failed':
            return False
        item.status='retrying'
        item.job_id=job_id
        item.result=None
        item.message='Retrying Drive submission'
        batch.notification_claim_id=None
        batch.notification_status='pending'
        batch.updated_at=now_ms()
        write_json(batch_path(batch_id), batch.model_dump(mode='json'))
        return True
    raise KeyError(item_id)

def finish_batch_item(
    batch_id: str, item_id: str, *, status: str, job_id: str | None = None,
    result: str | None = None, offer_outcomes: list[OfferOutcome] | None = None,
    message: str = '', only_when_ready: bool = False,
) -> tuple[ReviewBatch | None, bool]:
    normalized_result=_normalize_result_status(result)
    # Only legacy result-only callbacks need the original offer snapshot.
    if not convex_enabled() or (normalized_result and offer_outcomes is None):
        local,local_should_notify=_update_local_batch_item(
            batch_id, item_id, status=status, job_id=job_id, result=normalized_result,
            offer_outcomes=offer_outcomes, message=message, claim_notification=True,
        )
        if not convex_enabled():
            return local,local_should_notify
        offer_outcomes=next(item.offer_outcomes for item in local.items if item.item_id == item_id)
    args={'batchId':batch_id,'itemId':item_id,'status':status,'message':message}
    if only_when_ready:
        args['onlyWhenReady'] = True
    if job_id:
        args['jobId']=job_id
    if normalized_result:
        args['result']=normalized_result
    if offer_outcomes is not None:
        args['offerOutcomes']=[
            {
                'offerId':outcome.offer_id,
                'offerName':outcome.offer_name,
                'evaluationState':outcome.evaluation_state,
                **({'overallStatus':outcome.overall_status} if outcome.overall_status else {}),
                **({'creativeResult':outcome.creative_result} if outcome.creative_result else {}),
                **({'adCopyResult':outcome.ad_copy_result} if outcome.ad_copy_result else {}),
                **({'withOverride':True} if outcome.with_override else {}),
                'message':outcome.message,
            }
            for outcome in offer_outcomes
        ]
    remote=_convex_call_with_retry('mutation', 'batches:finishItem', args)
    if only_when_ready and remote['batch'] is None and not remote['shouldNotify']:
        return None, False
    return ReviewBatch.model_validate(remote['batch']),bool(remote['shouldNotify'])

def mark_batch_notification(
    batch_id:str,
    success:bool,
    claim_id:str|None=None,
)->bool:
    status='sent' if success else 'failed'
    args={
        'batchId':batch_id,
        'status':status,
    }
    if claim_id:
        args['claimId']=claim_id
    remote=_convex_call('mutation', 'batches:markNotification', args)
    if isinstance(remote,dict) and remote.get('updated') is False:
        return False
    local_path=batch_path(batch_id)
    if local_path.exists():
        batch=ReviewBatch.model_validate(read_json(local_path))
        batch.notification_claim_id=None
        batch.notification_status=status
        batch.updated_at=now_ms()
        write_json(local_path, batch.model_dump(mode='json'))
    return True

def _overall_status(report:dict[str, Any]|None)->str|None:
    status=report.get('overall_status') if isinstance(report, dict) else None
    return _normalize_result_status(status)

def _finding_source(finding:Any)->str:
    if not isinstance(finding, dict):
        return ''
    source=finding.get('source')
    return source if isinstance(source, str) else ''

def _source_result_status(report:dict[str, Any]|None, key:str)->str|None:
    if not isinstance(report, dict):
        return None
    results=report.get('source_results')
    if not isinstance(results, dict):
        return None
    result=results.get(key)
    if not isinstance(result, dict):
        return None
    status=result.get('status')
    return _normalize_result_status(status)

def _split_result(report:dict[str, Any]|None, source_matches)->str|None:
    status=_overall_status(report)
    if not isinstance(report, dict):
        return None

    findings=report.get('findings')
    if not isinstance(findings, list) or not findings:
        return status

    relevant=[
        finding for finding in findings
        if source_matches(_finding_source(finding))
    ]
    if not relevant:
        return 'green' if status in RESULT_STATUSES else None
    if any(isinstance(finding, dict) and finding.get('severity') == 'high' for finding in relevant):
        return 'red'
    return 'yellow'

def _creative_result(report:dict[str, Any]|None, has_creative:bool=True)->str|None:
    if not has_creative:
        return None
    return _source_result_status(report, 'creative') or _split_result(report, lambda source: source != 'ad_copy')

def _ad_copy_result(report:dict[str, Any]|None, has_ad_copy:bool)->str|None:
    if not has_ad_copy:
        return None
    return _source_result_status(report, 'ad_copy') or _split_result(report, lambda source: source == 'ad_copy')


def _offer_outcomes(
    report:dict[str, Any]|None,
    *,
    has_creative:bool=True,
    has_ad_copy:bool=True,
)->list[OfferOutcome]:
    # An in-progress or failed review has no durable verdict snapshot yet. Keep
    # this empty so the UI can distinguish active eligible offers (Not ready)
    # from completed legacy reviews where non-primary offers are genuinely N/A.
    if not isinstance(report, dict):
        return []
    if isinstance(report, dict):
        raw_outcomes=report.get('offer_outcomes')
        if isinstance(raw_outcomes, list):
            outcomes=[]
            for value in raw_outcomes:
                try:
                    outcomes.append(OfferOutcome.model_validate(value))
                except (TypeError, ValueError):
                    continue
            if outcomes:
                return sorted(outcomes, key=offer_sort_key)

        raw_results=report.get('offer_results')
        if isinstance(raw_results, list) and raw_results:
            results=[value for value in raw_results if isinstance(value, dict)]
        else:
            results=[report]
    by_offer_id={
        str(result.get('offer_id') or report.get('primary_offer_id') or 'acp'): result
        for result in results
        if isinstance(result, dict)
    }
    outcomes=[]
    for offer in KNOWN_OFFERS:
        offer_id=offer['offer_id']
        result=by_offer_id.get(offer_id)
        if result is None:
            outcomes.append(OfferOutcome(
                offer_id=offer_id,
                offer_name=offer['display_name'],
                evaluation_state='disabled',
                message='Not evaluated for this review.',
            ))
            continue
        outcomes.append(OfferOutcome(
            offer_id=offer_id,
            offer_name=str(result.get('offer_name') or offer['display_name']),
            evaluation_state='evaluated',
            overall_status=_overall_status(result),
            creative_result=_creative_result(result, has_creative),
            ad_copy_result=_ad_copy_result(result, has_ad_copy),
            with_override=result.get('internal_disposition') == 'accepted_with_override',
            message=(
                'Green under the saved current internal rules.'
                if result.get('internal_disposition') == 'accepted_with_override'
                else 'Evaluated using the effective saved policy.'
            ),
        ))
    for offer_id,result in by_offer_id.items():
        if offer_id in KNOWN_OFFER_NAMES:
            continue
        outcomes.append(OfferOutcome(
            offer_id=offer_id,
            offer_name=str(result.get('offer_name') or offer_id),
            evaluation_state='evaluated',
            overall_status=_overall_status(result),
            creative_result=_creative_result(result, has_creative),
            ad_copy_result=_ad_copy_result(result, has_ad_copy),
            with_override=result.get('internal_disposition') == 'accepted_with_override',
            message=(
                'Green under the saved current internal rules.'
                if result.get('internal_disposition') == 'accepted_with_override'
                else 'Evaluated using the effective saved policy.'
            ),
        ))
    return sorted(outcomes, key=offer_sort_key)

def _local_reviews()->list[ReviewHistoryItem]:
    if not JOB_DATA_DIR.exists():
        return []

    latest_decisions=_latest_local_client_decisions()
    items=[]
    for status_path in JOB_DATA_DIR.glob('*/status.json'):
        if (status_path.parent/'deleted.json').exists():
            continue
        try:
            rec=JobRecord.model_validate(read_json(status_path))
        except (OSError, ValueError):
            continue
        stat=status_path.stat()
        report_path=status_path.parent/'report.json'
        report=read_json(report_path) if report_path.exists() else None
        data=rec.model_dump(mode='json')
        request_path=status_path.parent/'request.json'
        metadata=read_json(request_path) if request_path.exists() else {}
        partner_id=metadata.get('api_partner_id')
        publisher_id=metadata.get('publisher_id')
        data['history_source']=(f'api:{partner_id}' if partner_id else
            f'publisher:{publisher_id}' if publisher_id and not publisher_id.startswith('digital-nudge-') else 'digital-nudge')
        data['created_at']=rec.created_at or int(stat.st_ctime * 1000)
        data['updated_at']=rec.updated_at or int(stat.st_mtime * 1000)
        data['overall_status']=_overall_status(report)
        data['creative_result']=_creative_result(report, rec.has_creative)
        data['ad_copy_result']=_ad_copy_result(report, rec.has_ad_copy)
        offer_outcomes=[]
        for outcome in _offer_outcomes(
            report,
            has_creative=rec.has_creative,
            has_ad_copy=rec.has_ad_copy,
        ):
            decision=latest_decisions.get((outcome.offer_id, rec.job_id))
            if decision and outcome.evaluation_state == 'evaluated' and outcome.overall_status:
                automated_status=outcome.overall_status
                effective_status=(
                    'green' if decision.get('decision') == 'approved' else 'red'
                )
                outcome=outcome.model_copy(update={
                    'automated_status':automated_status,
                    'client_decided_at':decision.get('decidedAt'),
                    'client_decision':decision.get('decision'),
                    'client_feedback_note':decision.get('feedbackNote'),
                    'client_feedback_reason':decision.get('feedbackReason'),
                    'effective_status':effective_status,
                    'overall_status':effective_status,
                })
                if outcome.offer_id == rec.primary_offer_id:
                    data['overall_status']=effective_status
            offer_outcomes.append(outcome.model_dump(mode='json'))
        data['offer_outcomes']=offer_outcomes
        data['vertical']=rec.vertical
        items.append(ReviewHistoryItem(**data))

    items.sort(key=lambda item: item.created_at or 0, reverse=True)
    return items

def list_reviews(limit:int=50, source:str|None=None)->list[ReviewHistoryItem]:
    limit=max(1, min(limit, 100))
    remote=_convex_call('query', 'reviews:listRecent', {'limit': limit, **({'source': source} if source else {})})
    if remote is not None:
        return [ReviewHistoryItem.model_validate(item) for item in remote]
    return [item for item in _local_reviews() if not source or source == 'all' or item.history_source == source][:limit]

def list_reviews_page(limit:int=50, cursor:str|None=None, source:str|None=None)->ReviewHistoryPage:
    limit=max(1, min(limit, 100))
    remote=_convex_call('query', 'reviews:listPage', {
        'paginationOpts': {'numItems':limit, 'cursor':cursor},
        **({'source': source} if source else {}),
    })
    if remote is not None:
        return ReviewHistoryPage(
            reviews=[ReviewHistoryItem.model_validate(item) for item in remote['page']],
            next_cursor=None if remote['isDone'] else remote['continueCursor'],
            has_more=not remote['isDone'],
        )

    items=_local_reviews()
    if source and source != 'all':
        items=[item for item in items if item.history_source == source or
               (source == 'publishers' and (item.history_source or '').startswith('publisher:'))]

    try:
        offset=max(0, int(cursor or '0'))
    except ValueError:
        offset=0
    page=items[offset:offset + limit]
    next_offset=offset + len(page)
    has_more=next_offset < len(items)
    return ReviewHistoryPage(
        reviews=page,
        next_cursor=str(next_offset) if has_more else None,
        has_more=has_more,
    )


def _client_decisions_path()->Path:
    return JOB_DATA_DIR/'settings'/CLIENT_DECISIONS_FILE


def _client_decision_history_path()->Path:
    return JOB_DATA_DIR/'settings'/CLIENT_DECISION_HISTORY_FILE


def _read_local_client_decisions()->dict[str, dict[str, Any]]:
    path=_client_decisions_path()
    if not path.exists():
        return {}
    try:
        value=read_json(path)
    except (OSError, ValueError):
        return {}
    return value if isinstance(value, dict) else {}


def _read_local_client_decision_history()->list[dict[str, Any]]:
    path=_client_decision_history_path()
    if not path.exists():
        return []
    try:
        value=read_json(path)
    except (OSError, ValueError):
        return []
    return [item for item in value if isinstance(item, dict)] if isinstance(value, list) else []


def _archive_local_client_decision(decision:dict[str, Any])->None:
    history=_read_local_client_decision_history()
    history.append({**decision, 'archivedAt':now_ms()})
    write_json(_client_decision_history_path(), history)


def _latest_local_previous_decisions()->dict[tuple[str, str, str], dict[str, Any]]:
    latest={}
    for decision in _read_local_client_decision_history():
        key=(
            str(decision.get('clientId') or ''),
            str(decision.get('offerId') or ''),
            str(decision.get('jobId') or ''),
        )
        if not all(key):
            continue
        current=latest.get(key)
        if current is None or int(decision.get('archivedAt') or 0) > int(current.get('archivedAt') or 0):
            latest[key]=decision
    return latest


def _latest_local_client_decisions()->dict[tuple[str, str], dict[str, Any]]:
    latest={}
    for decision in _read_local_client_decisions().values():
        if not isinstance(decision, dict):
            continue
        offer_id=str(decision.get('offerId') or '').strip().lower()
        job_id=str(decision.get('jobId') or '').strip()
        if not offer_id or not job_id or decision.get('decision') not in {'approved','disapproved'}:
            continue
        key=(offer_id, job_id)
        current=latest.get(key)
        if current is None or int(decision.get('decidedAt') or 0) > int(current.get('decidedAt') or 0):
            latest[key]=decision
    return latest


def _client_review_preview(
    report:dict[str, Any]|None,
    status:str,
    review:JobRecord,
)->dict[str, Any]:
    findings=report.get('findings') if report and isinstance(report.get('findings'), list) else []
    evidence=[]
    for finding in findings:
        if not isinstance(finding, dict):
            continue
        value=str(finding.get('evidence') or '').strip()
        if value:
            evidence.append(value[:400])
        if len(evidence) == 3:
            break
    summary=str(report.get('summary') or '').strip() if report else ''
    if not summary:
        summary=(
            'No policy issues were identified.' if status == 'green'
            else 'Critical issue' if status == 'red'
            else 'Needs review'
        )
    google_drive_url=(
        review.source_url
        if (
            review.source_kind == 'google_drive_file'
            and review.source_status == 'linked'
            and review.source_url
        )
        else None
    )
    return {
        'findingCount':len(findings),
        'findings':evidence,
        'googleDriveUrl':google_drive_url,
        'summary':summary[:600],
    }


def client_history_page(client_id:str, offer_id:str, filters:dict, publisher_id:str|None=None, preview_publisher_id:str|None=None)->dict:
    remote=_convex_call('action', 'clientReviews:history', {
        'clientId':client_id, 'offerId':offer_id, 'filters':filters,
        **({'publisherId':publisher_id} if publisher_id else {}),
        **({'previewPublisherId':preview_publisher_id} if preview_publisher_id else {}),
    })
    if not isinstance(remote, dict) or not isinstance(remote.get('reviews'), list) or not remote.get('summary'):
        raise RuntimeError('Review history is unavailable.')
    return remote


def list_client_reviews(client_id:str, offer_id:str, limit:int|None=1000, publisher_id:str|None=None,
                        preview_publisher_id:str|None=None, *, batch_id:str|None=None)->list[dict[str, Any]]:
    remote=_convex_call('query', 'clientReviews:batch' if batch_id else 'clientReviews:list', {
        **({'publisherId':publisher_id} if publisher_id else {}),
        **({'previewPublisherId':preview_publisher_id} if preview_publisher_id else {}),
        'clientId':client_id,
        'offerId':offer_id,
        **({'batchId':batch_id} if batch_id else {'limit':max(1, min(limit if limit is not None else 1000, 1000))}),
    })
    if isinstance(remote, list):
        return remote
    if convex_enabled():
        raise RuntimeError('Review list is unavailable.')
    decisions=_read_local_client_decisions()
    previous_decisions=_latest_local_previous_decisions()
    reviews=[]
    for review in _local_reviews():
        if batch_id and review.batch_id != batch_id:
            continue
        if not batch_id and limit is not None and len(reviews) >= max(1, limit):
            break
        if publisher_id:
            path=job_dir(review.job_id)/'request.json'
            if not path.exists() or read_json(path).get('publisher_id') != publisher_id:
                continue
        if review.status != JobStatus.complete or (review.released_offer_ids is not None and offer_id not in review.released_offer_ids):
            continue
        outcome=next((
            value for value in review.offer_outcomes
            if value.offer_id == offer_id and value.evaluation_state == 'evaluated'
        ), None)
        if outcome is None or outcome.overall_status is None:
            continue
        ai_status=outcome.automated_status or outcome.overall_status
        decision=decisions.get(f'{client_id}:{offer_id}:{review.job_id}')
        batch_source_label=None
        batch_created_at=review.created_at or 0
        if review.batch_id:
            try:
                batch=get_batch(review.batch_id)
                batch_source_label=batch.source_label
                batch_created_at=batch.created_at
            except FileNotFoundError:
                pass
        report=_report_offer_result(get_report(review.job_id), offer_id)
        issue_summary=None
        if ai_status != 'green' and report:
            issue_summary=str(report.get('summary') or '').strip()
            if not issue_summary:
                findings=report.get('findings') if isinstance(report.get('findings'), list) else []
                first_finding=findings[0] if findings and isinstance(findings[0], dict) else {}
                issue_summary=str(first_finding.get('evidence') or '').strip()
            if len(issue_summary) > 300:
                issue_summary=f'{issue_summary[:297].rstrip()}...'
        if ai_status != 'green' and not issue_summary:
            issue_summary='Needs review' if ai_status == 'yellow' else 'Critical issue'
        suffix=Path(review.file_name).suffix.lower()
        media_kind=(
            'copy_only' if not review.has_creative
            else 'image' if suffix in {'.jpg','.jpeg','.png','.webp'}
            else 'video'
        )
        reviews.append({
            'aiStatus':ai_status,
            'effectiveStatus':(
                'green' if decision and decision.get('decision') == 'approved'
                else 'red' if decision and decision.get('decision') == 'disapproved'
                else ai_status
            ),
            **({'publisherId':publisher_id} if publisher_id else {}),
            'batchCreatedAt':batch_created_at,
            'batchId':review.batch_id,
            'batchSourceLabel':batch_source_label,
            'createdAt':review.created_at or 0,
            'decision':decision,
            'fileName':review.file_name,
            'issueSummary':issue_summary,
            'jobId':review.job_id,
            'mediaKind':media_kind,
            'preview':_client_review_preview(report, ai_status, review),
            'previousDecision':previous_decisions.get((client_id, offer_id, review.job_id)),
            'vertical':review.vertical,
        })
    return reviews


def get_client_review_report(client_id:str, offer_id:str, job_id:str, preview_publisher_id:str|None=None)->dict[str, Any]|None:
    remote=_convex_call('query', 'clientReviews:getReport', {
        'clientId':client_id,
        'offerId':offer_id,
        'jobId':job_id,
        **({'previewPublisherId':preview_publisher_id} if preview_publisher_id else {}),
    })
    if convex_enabled():
        return remote if isinstance(remote, dict) else None
    try:
        record=get_status(job_id)
        if record.status != JobStatus.complete or offer_id not in record.offer_ids or (record.released_offer_ids is not None and offer_id not in record.released_offer_ids):
            return None
        return _report_offer_result(get_report(job_id), offer_id)
    except FileNotFoundError:
        return None


def get_client_review_detail(client_id:str, offer_id:str, job_id:str, preview_publisher_id:str|None=None)->dict[str, Any]|None:
    remote=_convex_call('query', 'clientReviews:getDetail', {
        'clientId':client_id,
        'offerId':offer_id,
        'jobId':job_id,
        **({'previewPublisherId':preview_publisher_id} if preview_publisher_id else {}),
    })
    return remote if isinstance(remote, dict) else None


def client_review_exists(offer_id:str, job_id:str, preview_publisher_id:str|None=None)->bool:
    remote=_convex_call('query', 'clientReviews:hasReview', {
        'offerId':offer_id,
        'jobId':job_id,
        **({'previewPublisherId':preview_publisher_id} if preview_publisher_id else {}),
    })
    if isinstance(remote, bool):
        return remote
    return get_client_review_report('', offer_id, job_id) is not None


def set_client_review_decision(
    client_id:str,
    offer_id:str,
    job_id:str,
    decision:str,
    feedback_reason:str|None=None,
    feedback_note:str='',
    feedback_scope:str|None=None,
    finding_index:int|None=None,
    reviewer:str|None=None,
)->dict[str, Any]:
    if decision not in {'approved','disapproved'}:
        raise ValueError('Decision must be approved or disapproved.')
    feedback_note=feedback_note.strip()
    if feedback_reason is not None and feedback_reason not in CLIENT_FEEDBACK_REASONS:
        raise ValueError('Feedback reason is invalid.')
    if len(feedback_note) > 1_000:
        raise ValueError('Feedback note must be 1,000 characters or fewer.')
    args={
        'clientId':client_id,
        'offerId':offer_id,
        'jobId':job_id,
        'decision':decision,
    }
    if reviewer:
        args['reviewer']=reviewer
    if feedback_scope is not None:
        args['feedbackScope']=feedback_scope
    if finding_index is not None:
        args['findingIndex']=finding_index
    if feedback_reason is not None:
        args['feedbackReason']=feedback_reason
    if feedback_note:
        args['feedbackNote']=feedback_note
    remote=_convex_call('mutation', 'clientReviews:decide', args)
    if isinstance(remote, dict):
        return remote
    report=get_client_review_report(client_id, offer_id, job_id)
    if report is None:
        raise FileNotFoundError(job_id)
    ai_status=_normalize_result_status(report.get('overall_status'))
    if ai_status is None:
        raise ValueError('Client review result is unavailable.')
    expected_decision=None if ai_status == 'yellow' else 'disapproved' if ai_status == 'red' else 'approved'
    is_override=expected_decision is not None and decision != expected_decision
    if is_override and feedback_reason is None:
        raise ValueError('Tell us why your decision differs from AdChecked.')
    if (
        feedback_reason in CALIBRATION_FEEDBACK_REASONS
        and len(feedback_note) < 3
    ):
        raise ValueError('Add a short note so AdChecked can learn the policy distinction.')
    findings=[]
    for finding in report.get('findings', []):
        if not isinstance(finding, dict):
            continue
        evidence=str(finding.get('evidence') or '').strip()
        if evidence:
            findings.append(evidence[:400])
        if len(findings) == 3:
            break
    summary=str(report.get('summary') or '').strip() or (
        'No policy issues were identified.' if ai_status == 'green'
        else 'Critical issue' if ai_status == 'red'
        else 'Needs review'
    )
    value={
        'aiFindings':findings,
        'aiStatus':ai_status,
        'aiSummary':summary[:600],
        'clientId':client_id,
        'decidedAt':now_ms(),
        'decision':decision,
        'jobId':job_id,
        'offerId':offer_id,
    }
    if reviewer:
        value['reviewer']=reviewer
    if feedback_scope is not None:
        value['feedbackScope']=feedback_scope
    if finding_index is not None:
        if finding_index < 0 or finding_index >= len(report.get('findings', [])):
            raise ValueError('Choose a finding from this review.')
        value['findingIndex']=finding_index
    value['guidelineVersion']=report.get('guideline_version')
    value['learningVersion']=report.get('learning_version', 0)
    if feedback_reason is not None:
        value['feedbackReason']=feedback_reason
    if feedback_note:
        value['feedbackNote']=feedback_note
    decisions=_read_local_client_decisions()
    existing=decisions.get(f'{client_id}:{offer_id}:{job_id}')
    if isinstance(existing, dict):
        _archive_local_client_decision(existing)
    decisions[f'{client_id}:{offer_id}:{job_id}']=value
    write_json(_client_decisions_path(), decisions)
    return value


def list_client_feedback_examples(offer_id:str, limit:int=8)->list[dict[str, Any]]:
    limit=max(1, min(int(limit), 12))
    remote=_convex_call('query', 'clientReviews:listCalibrationExamples', {
        'offerId':offer_id,
        'limit':limit,
    })
    values=remote if isinstance(remote, list) else list(_read_local_client_decisions().values())
    examples=[]
    for value in values:
        if not isinstance(value, dict):
            continue
        if remote is None and value.get('offerId') != offer_id:
            continue
        ai_status=_normalize_result_status(value.get('aiStatus'))
        decision=value.get('decision')
        reason=value.get('feedbackReason')
        note=str(value.get('feedbackNote') or '').strip()
        if (
            ai_status is None
            or decision not in {'approved','disapproved'}
            or reason not in CALIBRATION_FEEDBACK_REASONS
            or not note
        ):
            continue
        expected_decision='disapproved' if ai_status == 'red' else 'approved'
        if decision == expected_decision:
            continue
        raw_findings=value.get('aiFindings')
        findings=[
            str(finding)[:400]
            for finding in raw_findings
            if isinstance(finding, str) and finding.strip()
        ][:3] if isinstance(raw_findings, list) else []
        examples.append({
            'client_decision':decision,
            'decided_at':value.get('decidedAt'),
            'feedback_reason':reason,
            'partner_note':note[:1_000],
            'vibe_check_findings':findings,
            'vibe_check_status':ai_status,
            'vibe_check_summary':str(value.get('aiSummary') or '')[:600],
        })
    examples.sort(key=lambda example:int(example.get('decided_at') or 0), reverse=True)
    return examples[:limit]


def clear_client_review_decision(
    client_id:str,
    offer_id:str,
    job_id:str,
    reviewer:str|None=None,
)->None:
    remote=_convex_call('mutation', 'clientReviews:clearDecision', {
        **({'reviewer': reviewer} if reviewer else {}),
        'clientId':client_id,
        'offerId':offer_id,
        'jobId':job_id,
    })
    if isinstance(remote, dict):
        return
    report=get_client_review_report(client_id, offer_id, job_id)
    if report is None:
        raise FileNotFoundError(job_id)
    decisions=_read_local_client_decisions()
    existing=decisions.pop(f'{client_id}:{offer_id}:{job_id}', None)
    if isinstance(existing, dict):
        _archive_local_client_decision(existing)
    write_json(_client_decisions_path(), decisions)


def _offer_settings_path()->Path:
    return JOB_DATA_DIR/'settings'/OFFER_SETTINGS_FILE


def _read_local_offer_profiles()->list[OfferProfile]:
    path=_offer_settings_path()
    if not path.exists():
        return []
    try:
        payload=read_json(path)
        return [OfferProfile.model_validate(item) for item in payload]
    except (OSError, ValueError, TypeError):
        return []


def _write_local_offer_profiles(profiles:list[OfferProfile])->None:
    write_json(_offer_settings_path(), [profile.model_dump(mode='json') for profile in profiles])


def _offer_revisions_path()->Path:
    return JOB_DATA_DIR/'settings'/OFFER_REVISIONS_FILE


def _read_local_offer_revisions()->list[OfferProfile]:
    path=_offer_revisions_path()
    if not path.exists():
        return []
    try:
        payload=read_json(path)
        return [OfferProfile.model_validate(item) for item in payload]
    except (OSError, ValueError, TypeError):
        return []


def _write_local_offer_revision(profile:OfferProfile)->None:
    revisions=_read_local_offer_revisions()
    revisions=[
        revision
        for revision in revisions
        if not (
            revision.offer_id == profile.offer_id
            and revision.version == profile.version
        )
    ]
    revisions.append(profile)
    revisions.sort(key=lambda revision:(revision.offer_id, revision.version))
    write_json(_offer_revisions_path(), [revision.model_dump(mode='json') for revision in revisions])


def _validate_offer_payload(args:dict[str, Any])->None:
    overrides=args['internalOverrides']
    if len(overrides) > MAX_OFFER_OVERRIDES:
        raise ValueError(f'An offer can have at most {MAX_OFFER_OVERRIDES} internal overrides.')
    seen:set[str]=set()
    for override in overrides:
        override_id=str(override['overrideId']).strip()
        if not OFFER_ID_PATTERN.fullmatch(override_id):
            raise ValueError('Internal override IDs must be lowercase slugs.')
        if override_id in seen:
            raise ValueError(f'Duplicate internal override ID: {override_id}.')
        seen.add(override_id)
    payload_size=len(json.dumps(args, ensure_ascii=False).encode('utf-8'))
    if payload_size > MAX_OFFER_PROFILE_BYTES:
        raise ValueError(
            'This offer profile is too large to save. Shorten the guidelines or internal overrides.'
        )


def list_offer_profiles(*, include_disabled:bool=True)->list[OfferProfile]:
    # Always fetch the complete durable catalog before filtering locally. Otherwise
    # a stored disabled ACP row would be omitted and incorrectly replaced by the
    # bundled enabled fallback below.
    remote=_convex_call('query', 'offers:list', {'includeDisabled': True})
    if remote is not None:
        profiles=[OfferProfile.model_validate(item) for item in remote]
    else:
        profiles=_read_local_offer_profiles()

    if not any(profile.offer_id == 'acp' for profile in profiles):
        acp=built_in_acp_profile()
        if any(profile.is_default for profile in profiles):
            acp=acp.model_copy(update={'is_default':False})
        profiles.append(acp)
    existing_ids={profile.offer_id for profile in profiles}
    for offer in KNOWN_OFFERS:
        if offer['offer_id'] in existing_ids:
            continue
        profiles.append(OfferProfile(
            offer_id=offer['offer_id'],
            display_name=offer['display_name'],
            official_guidelines='',
            enabled=False,
            is_default=False,
            version=1,
        ))
    if not include_disabled:
        profiles=[profile for profile in profiles if profile.enabled and profile.configured]
    return sorted(profiles, key=lambda profile: (offer_sort_key(profile), not profile.is_default, profile.display_name.casefold()))


def get_offer_profile(offer_id:str)->OfferProfile:
    for profile in list_offer_profiles(include_disabled=True):
        if profile.offer_id == offer_id:
            return profile
    raise KeyError(offer_id)


def upsert_offer_profile(offer_id:str, payload:OfferProfileInput)->OfferProfile:
    args={
        'offerId':offer_id,
        'displayName':payload.display_name.strip(),
        'officialGuidelines':payload.official_guidelines.strip(),
        'internalOverrides':[
            {
                'overrideId':override.override_id,
                'title':override.title,
                'guidance':override.guidance,
                'rationale':override.rationale,
                'enabled':override.enabled,
            }
            for override in payload.internal_overrides
        ],
        'enabled':payload.enabled,
        'isDefault':payload.is_default,
    }
    _validate_offer_payload(args)
    remote=_convex_call('mutation', 'offers:upsert', args)
    if remote is not None:
        profile=OfferProfile.model_validate(remote)
        return profile

    existing={profile.offer_id:profile for profile in _read_local_offer_profiles()}
    previous=existing.get(offer_id)
    if previous is None and offer_id == 'acp':
        previous=built_in_acp_profile()
    timestamp=now_ms()
    profile=OfferProfile(
        offer_id=offer_id,
        display_name=payload.display_name.strip(),
        official_guidelines=payload.official_guidelines.strip(),
        internal_overrides=payload.internal_overrides,
        enabled=payload.enabled,
        is_default=payload.is_default,
        version=(previous.version + 1) if previous else 1,
        created_at=previous.created_at if previous else timestamp,
        updated_at=timestamp,
    )
    if profile.is_default:
        for current_id,current in list(existing.items()):
            if current.is_default:
                existing[current_id]=current.model_copy(update={'is_default':False})
    existing[offer_id]=profile
    _write_local_offer_profiles(list(existing.values()))
    _write_local_offer_revision(profile)
    return profile


def get_offer_profile_revision(offer_id:str, version:int)->OfferProfile:
    if version < 1:
        raise KeyError(f'{offer_id}@{version}')
    remote=_convex_call(
        'query',
        'offers:getRevision',
        {'offerId':offer_id, 'version':version},
    )
    if remote is not None:
        return OfferProfile.model_validate(remote)
    if offer_id == 'acp' and version == 1:
        return built_in_acp_profile()
    for revision in _read_local_offer_revisions():
        if revision.offer_id == offer_id and revision.version == version:
            return revision
    raise KeyError(f'{offer_id}@{version}')


def disable_offer_profile(offer_id:str)->OfferProfile:
    remote=_convex_call('mutation', 'offers:disable', {'offerId':offer_id})
    if remote is not None:
        return OfferProfile.model_validate(remote)
    existing=get_offer_profile(offer_id)
    return upsert_offer_profile(
        offer_id,
        OfferProfileInput(
            display_name=existing.display_name,
            official_guidelines=existing.official_guidelines,
            internal_overrides=existing.internal_overrides,
            enabled=False,
            is_default=False,
        ),
    )


def resolve_offer_profiles(offer_ids:list[str])->list[OfferProfile]:
    unique_ids=list(dict.fromkeys(offer_id.strip().lower() for offer_id in offer_ids if offer_id.strip()))
    if not unique_ids:
        unique_ids=['acp']
    if len(unique_ids) > 10:
        raise ValueError('Select no more than 10 offers per review.')
    available={profile.offer_id:profile for profile in list_offer_profiles(include_disabled=False)}
    missing=[offer_id for offer_id in unique_ids if offer_id not in available]
    if missing:
        raise KeyError(', '.join(missing))
    return [available[offer_id].model_copy(deep=True) for offer_id in unique_ids]


def resolve_review_offer_snapshot()->tuple[list[OfferProfile], list[OfferOutcome]]:
    catalog=[
        profile.model_copy(deep=True)
        for profile in list_offer_profiles(include_disabled=True)
    ]
    # The bundled fallback on an empty deployment has no durable policy row.
    audited_ids = [p.offer_id for p in catalog if p.configured and (
        p.offer_id in {'lead-economy', 'kissterra', 'smart-financial'} or
        (p.offer_id == 'acp' and p.created_at is not None))]
    if audited_ids and convex_enabled():
        remote = _convex_call('query', 'verticals:reviewCatalog', {'offerIds': audited_ids})
        scoped = {row['offer_id']: OfferProfile.model_validate(row) for row in remote}
        if set(scoped) != set(audited_ids):
            raise RuntimeError('The vertical policy snapshot is incomplete. Please retry.')
        catalog = [scoped.get(p.offer_id, p) for p in catalog]
    active_profiles=[
        profile.model_copy(deep=True)
        for profile in catalog
        if profile.enabled and profile.configured
    ]
    outcomes=[]
    for profile in catalog:
        if not profile.configured:
            state='missing_guidelines'
            message='Official guidelines have not been saved.'
        elif not profile.enabled:
            state='disabled'
            message='Offer was turned off when this review started.'
        else:
            state='evaluated'
            message='Evaluated using the saved official guidelines.'
        outcomes.append(OfferOutcome(
            offer_id=profile.offer_id,
            offer_name=profile.display_name,
            evaluation_state=state,
            message=message,
        ))
    return (
        sorted(active_profiles, key=lambda profile:(not profile.is_default, offer_sort_key(profile))),
        sorted(outcomes, key=offer_sort_key),
    )


def resolve_active_offer_profiles()->list[OfferProfile]:
    profiles,_=resolve_review_offer_snapshot()
    return profiles


def current_offer_outcomes()->list[OfferOutcome]:
    _,outcomes=resolve_review_offer_snapshot()
    return outcomes


def _report_offer_result(report:dict[str, Any]|None, offer_id:str)->dict[str, Any]|None:
    if not isinstance(report, dict):
        return None
    results=report.get('offer_results')
    if isinstance(results, list):
        for result in results:
            if isinstance(result, dict) and result.get('offer_id') == offer_id:
                return result
    primary=report.get('primary_offer_id') or report.get('offer_id') or 'acp'
    return report if primary == offer_id else None


def get_review_stats(
    offer_ids:str|list[str]='acp',
    vertical:ReviewVertical|None=None,
)->ReviewStats:
    requested_offer_ids=[offer_ids] if isinstance(offer_ids, str) else offer_ids
    normalized_offer_ids=list(dict.fromkeys(
        offer_id.strip().lower()
        for offer_id in requested_offer_ids
        if offer_id.strip()
    )) or ['acp']
    remote=_convex_call('query', 'reviews:getStats', {
        'offerIds':normalized_offer_ids,
        **({'vertical':vertical} if vertical else {}),
    })
    if remote is not None:
        return ReviewStats.model_validate(remote)

    stats=ReviewStats(
        offer_id=normalized_offer_ids[0] if len(normalized_offer_ids) == 1 else 'all',
        offer_ids=normalized_offer_ids,
        vertical=vertical or 'all',
    )
    outcomes=stats.outcomes.model_dump()
    if not JOB_DATA_DIR.exists():
        return stats
    latest_decisions=_latest_local_client_decisions()
    for status_path in JOB_DATA_DIR.glob('*/status.json'):
        if (status_path.parent/'deleted.json').exists():
            continue
        try:
            record=JobRecord.model_validate(read_json(status_path))
        except (OSError, ValueError):
            continue
        if vertical and record.vertical != vertical:
            continue
        matched_offer_ids=[offer_id for offer_id in normalized_offer_ids if offer_id in record.offer_ids]
        if not matched_offer_ids:
            continue
        stats.total_reviews += 1
        if record.has_creative:
            stats.creative_reviews += 1
        else:
            stats.copy_only_reviews += 1
        if record.status == JobStatus.failed:
            stats.failed_reviews += 1
            continue
        if record.status != JobStatus.complete:
            stats.in_progress_reviews += 1
            continue
        stats.completed_reviews += 1
        report_path=status_path.parent/'report.json'
        report=read_json(report_path) if report_path.exists() else None
        for offer_id in matched_offer_ids:
            result=_report_offer_result(report, offer_id)
            automated_status=_overall_status(result)
            decision=latest_decisions.get((offer_id, record.job_id))
            effective_status=(
                'green' if decision and decision.get('decision') == 'approved'
                else 'red' if decision and decision.get('decision') == 'disapproved'
                else automated_status
            )
            if effective_status:
                outcomes[effective_status] += 1
            expected_decision=(
                'disapproved' if automated_status == 'red' else 'approved'
            )
            if decision and automated_status and decision.get('decision') != expected_decision:
                stats.client_overrides += 1
            if isinstance(result, dict) and result.get('internal_disposition') == 'accepted_with_override':
                stats.accepted_overrides += 1
    stats.outcomes=ReviewOutcomeCounts(**outcomes)
    return stats


def delete_review(job_id:str)->DeletedReview:
    record=get_status(job_id)
    if record.status not in {JobStatus.complete, JobStatus.failed}:
        raise ValueError('Only completed or failed reviews can be removed from history.')
    has_releases = (
        bool(record.released_offer_ids)
        if record.released_offer_ids is not None
        else record.status == JobStatus.complete and record.report_ready
    )
    if record.released_at is not None or has_releases:
        raise ValueError('Released reviews cannot be deleted.')
    try:
        remote=_convex_call('mutation', 'reviews:softDelete', {'jobId':job_id})
    except RuntimeError as exc:
        if 'Released reviews cannot be deleted' in str(exc):
            raise ValueError('Released reviews cannot be deleted.') from None
        raise
    deleted_at=int(remote.get('deleted_at')) if isinstance(remote, dict) else now_ms()
    write_json(JOB_DATA_DIR/job_id/'deleted.json', {'job_id':job_id, 'deleted_at':deleted_at})
    artifact_owner_ids=[job_id, f'{job_id}:layout:{REPORT_PDF_LAYOUT_VERSION}']
    for offer_id in record.offer_ids:
        (JOB_DATA_DIR/job_id/f'report-{offer_id}.pdf').unlink(missing_ok=True)
        artifact_owner_ids.append(f'{job_id}:offer:{offer_id}')
        artifact_owner_ids.append(
            f'{job_id}:layout:{REPORT_PDF_LAYOUT_VERSION}:offer:{offer_id}'
        )
    (JOB_DATA_DIR/job_id/'report.pdf').unlink(missing_ok=True)
    shutil.rmtree(JOB_DATA_DIR/job_id/'evidence_frames', ignore_errors=True)
    (JOB_DATA_DIR/job_id/'evidence_frames.json').unlink(missing_ok=True)
    if convex_enabled():
        for owner_id in artifact_owner_ids:
            try:
                _convex_call(
                    'mutation',
                    'reportArtifacts:remove',
                    {'ownerType':'review', 'ownerId':owner_id},
                )
            except Exception:
                # The review remains deleted even if artifact cleanup must be retried later.
                pass
        try:
            _convex_call(
                'mutation',
                'reviewEvidenceFrames:remove',
                {'jobId':job_id},
            )
        except Exception:
            pass
    return DeletedReview(job_id=job_id, deleted_at=deleted_at)
