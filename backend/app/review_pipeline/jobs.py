from __future__ import annotations
import asyncio, contextlib, logging, re, shutil, anyio
from functools import partial
from . import comparison_cache
from pathlib import Path
from .media import MediaKind, image_metadata, prepare_image_frame
from .models import ComplianceReport, Finding, JobStatus, LandingPageSnapshot, OfferComplianceResult, OfferOutcome, OfferProfile, ReviewRequestMeta
from .offer_catalog import offer_sort_key
from .automation_storage import (
    record_review_automation_job_result,
    release_review_automation_claim,
)
from .storage import (
    get_status,
    job_dir,
    list_client_feedback_examples,
    read_json,
    save_processing_metrics,
    set_report,
    set_status,
    write_json,
)
from .pdf_reports import build_and_store_review_pdf_variants
from .evidence_frames import persist_review_evidence_frames
from .live_scan_storage import finish_live_review
from .telegram import finish_batch_item_and_notify, send_job_event
from .video import metadata, extract_frames
from .audio import extract_audio, transcribe
from .guidelines import build_internal_override_context, build_policy_context, built_in_acp_profile
from .enforcement import enforce_consequence_based_red
from .ocr import OcrResult, run_ocr
from .vision import observe_frames_with_openrouter
from .landing_pages import capture_page
from .llm import review_with_openrouter
from .timing import ProcessingTimer
from .partner_api import persist_api_evidence
from . import learning
from .vertical_policy import select_review_policies

INTERMEDIATE_FILES=('request.json','upload.json','metadata.json','frames.json','ocr.json','visual_observations.json','transcript.json')


async def _set_status(*args, **kwargs):
    # Convex writes and local fsync must not pause every review on this event loop.
    return await anyio.to_thread.run_sync(partial(set_status, *args, **kwargs))


async def _timed_thread_call(timer:ProcessingTimer, stage:str, function, *args):
    with timer.stage(stage):
        return await anyio.to_thread.run_sync(function, *args)


async def _timed_transcription(
    timer:ProcessingTimer,
    audio_path:Path,
    manual_transcript:str,
)->dict:
    return await _timed_thread_call(
        timer,
        'transcription',
        transcribe,
        audio_path,
        manual_transcript,
    )


async def _persist_evidence_with_timing(
    timer:ProcessingTimer,
    job_id:str,
    report_json:dict,
    frames_dir:Path,
    frames:list[dict],
)->None:
    with timer.stage('persist_evidence_frames'):
        await anyio.to_thread.run_sync(
            lambda: persist_review_evidence_frames(
                job_id,
                report_json,
                frames_dir,
                frames,
            )
        )


async def _build_pdfs_with_timing(
    timer:ProcessingTimer,
    job_id:str,
    report_json:dict,
    frames_dir:Path,
    frames:list[dict],
    transcript:dict,
    ad_copy:str,
)->None:
    with timer.stage('build_pdf_reports'):
        await anyio.to_thread.run_sync(
            lambda: build_and_store_review_pdf_variants(
                job_id,
                get_status(job_id),
                report_json,
                frames_dir=frames_dir,
                frames=frames,
                transcript=transcript,
                ad_copy=ad_copy,
            )
        )


def _failure_message(error: Exception) -> str:
    detail=str(error).strip()
    if detail:
        return detail
    return f'{type(error).__name__}: review processing failed without an upstream error message.'
logger = logging.getLogger(__name__)


def build_review_evidence(
    media_kind: MediaKind,
    meta: ReviewRequestMeta,
    policy_text: str,
    policy_sources: list[str],
    transcript: dict,
    ocr: list[dict],
    frames: list[dict],
    visual_observations: dict | None,
    evidence_note: str,
    offer_profile: OfferProfile | None = None,
    partner_feedback_precedents: list[dict] | None = None,
    ocr_coverage: dict | None = None,
) -> dict:
    profile=offer_profile or built_in_acp_profile()
    return {
        'offer': {
            'offer_id': profile.offer_id,
            'display_name': profile.display_name,
            'guideline_version': profile.version,
            'vertical': profile.review_category or meta.vertical,
        },
        'source_definitions': {
            'ad_copy': ('Extracted landing page text including headings, links and disclosures.' if meta.landing_page_url
                        else 'Standalone headline.' if meta.copy_kind == 'headline'
                        else 'Submitted platform caption/body text from the form only.'),
            'audio': 'Spoken words from the extracted or manually supplied audio transcript only.',
            'onscreen_text': 'Text detected inside creative frames by OCR only.',
            'visual': 'Non-text visual creative elements observed from sampled image/video frames.',
            'policy': 'Supplied saved or pasted policy/guideline text.',
        },
        'media_type': 'landing_page' if meta.landing_page_url else media_kind,
        **({'copy_kind': meta.copy_kind} if media_kind == 'copy_only' and not meta.landing_page_url else {}),
        'submitted_ad_copy': {
            'present': meta.has_ad_copy,
            'text': meta.ad_copy,
        },
        'audio_transcript': transcript,
        'onscreen_text_ocr': ocr[:200],
        'ocr_coverage': ocr_coverage or {},
        'visual_frame_references': frames[:200],
        'visual_observations': visual_observations or {'source':'not_run','observations':[]},
        'policy_text': policy_text,
        'policy_sources': policy_sources,
        'internal_overrides': build_internal_override_context(profile),
        'partner_feedback_precedents': partner_feedback_precedents or [],
        'notes': meta.notes,
        'cost_saving_note': evidence_note,
    }


def _internal_disposition(report:ComplianceReport)->str:
    if report.findings:
        return (
            'human_review'
            if any(finding.confidence != 'high' for finding in report.findings)
            else 'action_required'
        )
    if report.applied_overrides:
        return 'accepted_with_override'
    return 'clear' if report.overall_status == 'green' else 'human_review'


def _validate_applied_overrides(report:ComplianceReport, profile:OfferProfile)->None:
    available={override.override_id:override for override in profile.internal_overrides if override.enabled}
    invalid_ids:set[str]=set()
    invalid_applications=[]
    duplicate_ids:set[str]=set()
    retained=[]
    seen:set[str]=set()
    for applied in report.applied_overrides:
        configured=available.get(applied.override_id)
        if configured is None:
            invalid_ids.add(applied.override_id)
            invalid_applications.append(applied)
            continue
        if applied.override_id in seen:
            duplicate_ids.add(applied.override_id)
            continue
        seen.add(applied.override_id)
        applied.title=configured.title
        retained.append(applied)
    report.applied_overrides=retained
    if invalid_ids:
        report.limitations.append(
            'The model referenced unknown internal override IDs; those applications were removed: '
            + ', '.join(sorted(invalid_ids))
        )
        if report.overall_status == 'green':
            first_invalid=invalid_applications[0]
            report.overall_status='yellow'
            report.summary=(
                'The effective result needs human review because the model relied on an '
                'internal override that is not saved for this offer.'
            )
            report.findings.append(Finding(
                severity='medium',
                source=first_invalid.source,
                evidence=first_invalid.evidence or 'An unknown internal override was applied.',
                policy_reason='Only enabled overrides saved for this offer may change the run decision.',
                suggested_fix='Review the evidence manually or save an explicit approved rule before publishing.',
                confidence='medium',
            ))
            affected=(
                report.source_results.ad_copy
                if first_invalid.source == 'ad_copy'
                else report.source_results.creative
            )
            if affected is not None:
                affected.status='yellow'
                affected.summary='An unknown internal override requires human review.'
    if duplicate_ids:
        report.limitations.append(
            'The model returned duplicate internal override applications; only the first was kept: '
            + ', '.join(sorted(duplicate_ids))
        )


async def _check_copy_rewrite(report, evidence, profile, context, model):
    """Publish at most one replacement. Review it as a fresh submission, without recursion."""
    candidate = report.safe_rewrite.ad_copy.strip()
    report.safe_rewrite.ad_copy = ''
    report.safe_rewrite.onscreen_text = []
    if not report.findings:
        return
    for finding in report.findings:
        # Direct instructions are useful even if no replacement passes. Withhold
        # proposed copy and examples until we can check a single final version.
        fix = finding.suggested_fix
        if (fix == candidate or re.search(r'''["“”‘’']|e\.g\.|for example|such as|\blike\b|instead write|rewrite as''', fix, re.I)
                or not re.match(r'^(remove|verify|clarify|omit|cite|substantiate|avoid|document|provide|include|add)\b', fix, re.I)):
            finding.suggested_fix = 'Remove the flagged wording or revise it to address the cited rule.'
    if (not candidate or candidate == evidence['submitted_ad_copy']['text'].strip()
            or (evidence.get('copy_kind') == 'headline' and len(candidate.splitlines()) != 1)):
        return
    token = r'\$?\{[\w:.-]+\}\$?'
    if sorted(re.findall(token, candidate)) != sorted(re.findall(token, evidence['submitted_ad_copy']['text'])):
        return
    replacement = {**evidence, 'submitted_ad_copy': {'present': True, 'text': candidate}}
    try:
        async with asyncio.timeout(90):
            checked = await review_with_openrouter(replacement, model)
            _validate_applied_overrides(checked, profile)
            if context.get('lessons'):
                checked, _ = await learning.guarded_review(replacement, profile, context['lessons'], checked, model)
                _validate_applied_overrides(checked, profile)
        if (checked.overall_status != 'green' or checked.findings or not checked.source_results.ad_copy
                or checked.source_results.ad_copy.status != 'green'):
            return
    except Exception:
        logger.warning('Rewrite check unavailable for %s. Withholding replacement.', profile.offer_id)
        return
    report.safe_rewrite.ad_copy = candidate
    for finding in report.findings:
        finding.suggested_fix = candidate


async def _review_offer(
    profile:OfferProfile,
    media_kind:MediaKind,
    meta:ReviewRequestMeta,
    transcript:dict,
    ocr:list[dict],
    frames:list[dict],
    visual_observations:dict | None,
    evidence_note:str,
    job_id:str = '',
    ocr_coverage:dict | None = None,
    silent_video:bool = False,
    landing_page:dict | None = None,
)->OfferComplianceResult:
    policy_text,policy_sources=build_policy_context(meta.policy_text, profile)
    # Raw disagreements no longer bypass the tested, versioned learning process.
    partner_feedback_precedents=[]
    policy_version = profile.vertical_policy_version if profile.vertical_policy_version is not None else meta.vertical_policy_version
    policy_name = profile.vertical_policy_name or meta.vertical_policy_name
    uses_default = profile.vertical_uses_default if profile.vertical_policy_version is not None else meta.vertical_uses_default
    scoped_policy = policy_version is not None
    learning_context={} if scoped_policy else await learning.review_context(profile.offer_id, profile.version)
    evidence=build_review_evidence(
        media_kind,
        meta,
        policy_text,
        policy_sources,
        transcript,
        ocr,
        frames,
        visual_observations,
        evidence_note,
        profile,
        partner_feedback_precedents,
        ocr_coverage,
    )
    if landing_page:
        # Source links belong in the report, never in a model prompt.
        evidence['landing_page'] = {k: v for k, v in landing_page.items() if k not in {'url', 'destination'}}
    try:
        report=await review_with_openrouter(evidence, meta.model)
    except Exception:
        logger.exception('Offer review failed for %s', profile.offer_id)
        raise
    _validate_applied_overrides(report, profile)
    enforce_consequence_based_red(report, profile)
    # Supplemental per-review policy is outside the saved policy's tested scope.
    applied_learning=[]
    if not meta.policy_text.strip() and not scoped_policy:
        report,applied_learning=await learning.apply_learning(evidence, profile, report, learning_context, meta.model)
    report.learning_version=int(learning_context.get('version', 0)) if not meta.policy_text.strip() and not scoped_policy else 0
    report.applied_learning=applied_learning
    if media_kind == 'copy_only' and not landing_page and not meta.live_scan_kind:
        await _check_copy_rewrite(report, evidence, profile, learning_context if not meta.policy_text.strip() else {}, meta.model)
    if landing_page:
        report.safe_rewrite.ad_copy = ''
        report.safe_rewrite.onscreen_text = []
        report.landing_page = LandingPageSnapshot.model_validate(landing_page)
        if not landing_page['complete']:
            report.limitations.append('Some page images could not be fully reviewed. Inspect them manually.')
            if report.overall_status == 'green':
                report.overall_status = 'yellow'
                report.summary = 'Review the remaining landing page images manually before release.'
                report.findings.append(Finding(source='visual', severity='medium', confidence='medium',
                    evidence='Some landing page images were unavailable or unreadable.',
                    policy_reason='The page could not be checked in full against the visual rules.',
                    suggested_fix=report.summary))
                if report.source_results.ad_copy:
                    report.source_results.ad_copy.status = 'yellow'
                    report.source_results.ad_copy.summary = report.summary
    if job_id:
        await learning.persist_evidence(job_id, profile, {**evidence, 'silent_video':silent_video, 'ocr_truncated':len(ocr)>200, 'additional_policy_present':bool(meta.policy_text.strip()) or scoped_policy}, report.learning_version)
    report.offer_id=profile.offer_id
    report.offer_name=profile.display_name
    report.guideline_version=profile.version
    report.vertical_policy_version=policy_version
    report.vertical_policy_name=policy_name
    report.policy_sources=[*policy_sources] if not scoped_policy or uses_default else []
    if scoped_policy:
        report.policy_sources.append(f'{policy_name} vertical guidelines (version {policy_version})')
    if report.learning_version:
        report.policy_sources.append(f'{profile.display_name} learned clarifications (version {report.learning_version})')
    if build_internal_override_context(profile):
        report.policy_sources.append(
            f'{policy_name} scoped internal rules (vertical version {policy_version})' if scoped_policy else f'{profile.display_name} current internal rules (version {profile.version})'
        )
    if partner_feedback_precedents:
        report.policy_sources.append(
            f'{profile.display_name} partner feedback precedents ({len(partner_feedback_precedents)})'
        )
    if evidence_note not in report.limitations:
        report.limitations.append(evidence_note)
    for limitation in (ocr_coverage or {}).get('limitations', []):
        if limitation not in report.limitations:
            report.limitations.append(limitation)
    _validate_applied_overrides(report, profile)
    enforce_consequence_based_red(report, profile)
    if media_kind == 'copy_only' and report.source_results.ad_copy:
        if report.source_results.ad_copy.status != report.overall_status:
            report.source_results.ad_copy.status = report.overall_status
            report.source_results.ad_copy.summary = report.summary
    report.internal_disposition=_internal_disposition(report)
    if ((ocr_coverage or {}).get('status') in {'partial', 'unavailable'}
            and report.internal_disposition in {'clear', 'accepted_with_override'}):
        report.internal_disposition='human_review'
    return OfferComplianceResult.model_validate(
        report.model_dump(exclude={'schema_version','primary_offer_id','offer_results'})
    )


def _completed_offer_outcomes(
    meta:ReviewRequestMeta,
    offer_results:list[OfferComplianceResult],
)->list[OfferOutcome]:
    results_by_offer={result.offer_id:result for result in offer_results}
    snapshots=[outcome.model_copy(deep=True) for outcome in meta.offer_outcomes]
    if not snapshots:
        snapshots=[
            OfferOutcome(
                offer_id=result.offer_id,
                offer_name=result.offer_name,
                evaluation_state='evaluated',
            )
            for result in offer_results
        ]

    outcomes=[]
    seen:set[str]=set()
    for snapshot in snapshots:
        result=results_by_offer.get(snapshot.offer_id)
        if result is None:
            outcomes.append(snapshot)
            seen.add(snapshot.offer_id)
            continue
        outcomes.append(OfferOutcome(
            offer_id=result.offer_id,
            offer_name=result.offer_name,
            evaluation_state='evaluated',
            overall_status=result.overall_status,
            creative_result=(
                result.source_results.creative.status
                if result.source_results.creative is not None
                else None
            ),
            ad_copy_result=(
                result.source_results.ad_copy.status
                if result.source_results.ad_copy is not None
                else None
            ),
            with_override=result.internal_disposition == 'accepted_with_override',
            message=(
                'Green under the saved current internal rules.'
                if result.internal_disposition == 'accepted_with_override'
                else 'Evaluated using the effective saved policy.'
            ),
        ))
        seen.add(result.offer_id)
    for result in offer_results:
        if result.offer_id in seen:
            continue
        outcomes.append(OfferOutcome(
            offer_id=result.offer_id,
            offer_name=result.offer_name,
            evaluation_state='evaluated',
            overall_status=result.overall_status,
            creative_result=(
                result.source_results.creative.status
                if result.source_results.creative is not None
                else None
            ),
            ad_copy_result=(
                result.source_results.ad_copy.status
                if result.source_results.ad_copy is not None
                else None
            ),
            with_override=result.internal_disposition == 'accepted_with_override',
            message=(
                'Green under the saved current internal rules.'
                if result.internal_disposition == 'accepted_with_override'
                else 'Evaluated using the effective saved policy.'
            ),
        ))
    return sorted(outcomes, key=offer_sort_key)

async def _read_inputs(job_id, jd, media_path, media_kind, meta, timer):
    audio_path = jd / 'audio.wav'
    transcript_task = None
    media_metadata = {}
    ocr_result = OcrResult(not_applicable=media_kind == 'copy_only')
    try:
        landing_page = None
        if meta.landing_page_url:
            await _set_status(job_id, JobStatus.extracting_frames, 15, 'Reading landing page and images')
            with timer.stage('capture_page'):
                text, frames, landing_page = await capture_page(meta.landing_page_url, jd/'frames')
            meta = meta.model_copy(update={'ad_copy': text})
            transcript = {'source': 'not_applicable', 'chunks': []}
            if frames:
                await _set_status(job_id, JobStatus.running_ocr, 45, 'Reading text in page images')
                ocr_result = await _timed_thread_call(timer, 'ocr', run_ocr, jd/'frames', frames)
            ocr = ocr_result.rows
            await _set_status(job_id, JobStatus.analyzing_visuals, 65, 'Inspecting landing page images')
            with timer.stage('vision_analysis'):
                visual_observations = await observe_frames_with_openrouter(jd/'frames', frames, ocr)
            observed = {o.get('filename') for o in visual_observations.get('observations', [])}
            if frames and (ocr_result.coverage()['status'] != 'complete'
                           or any(f['filename'] not in observed for f in frames)):
                landing_page['complete'] = False
            evidence_note = ('Static HTML and up to six page images were checked. Scripts, embedded pages, '
                             'video, CSS backgrounds and click-through destinations were not inspected.')
            await _set_status(job_id, JobStatus.reviewing_with_llm, 88, 'Reviewing landing page')
        elif media_kind == 'copy_only':
            with timer.stage('prepare_copy_only_evidence'):
                frames=[]
                ocr=[]
                visual_observations={'source':'not_applicable','observations':[], 'limitations':['No creative was submitted for visual review.']}
                transcript={'source':'not_applicable','chunks':[], 'limitations':['No creative was submitted for this review.']}
                evidence_note='No creative was submitted; review is based on submitted ad copy, policy text, and notes only.'
                write_json(jd/'frames.json', frames)
                write_json(jd/'ocr.json', ocr)
                write_json(jd/'visual_observations.json', visual_observations)
                write_json(jd/'transcript.json', transcript)
            await _set_status(job_id, JobStatus.reviewing_with_llm, 88, 'Reviewing ad copy with LLM', has_ad_copy=meta.has_ad_copy, has_creative=False)
        else:
            if media_path is None:
                raise ValueError('Creative file path is required for media review jobs.')
            if media_kind == 'video':
                await _set_status(job_id, JobStatus.processing_video, 10, 'Reading video metadata')
                media_metadata=await _timed_thread_call(timer, 'read_metadata', metadata, media_path)
                write_json(jd/'metadata.json', media_metadata)
                await _set_status(job_id, JobStatus.extracting_audio, 25, 'Extracting audio track')
                await _timed_thread_call(timer, 'extract_audio', extract_audio, media_path, audio_path)
                transcript_task=asyncio.create_task(
                    _timed_transcription(timer, audio_path, meta.manual_transcript)
                )
                await _set_status(job_id, JobStatus.extracting_frames, 40, 'Sampling frames')
                frames=await _timed_thread_call(
                    timer,
                    'extract_frames',
                    extract_frames,
                    media_path,
                    jd/'frames',
                    meta.frame_interval_seconds,
                    meta.scene_detection,
                )
                evidence_note='Selected sampled video frames may be sent to a vision model; the final LLM receives OCR, transcript chunks, frame references, and compact visual observations.'
            else:
                await _set_status(job_id, JobStatus.processing_image, 10, 'Reading image metadata')
                media_metadata=await _timed_thread_call(timer, 'read_metadata', image_metadata, media_path)
                write_json(jd/'metadata.json', media_metadata)
                await _set_status(job_id, JobStatus.extracting_frames, 40, 'Preparing image for OCR')
                frames=await _timed_thread_call(
                    timer,
                    'extract_frames',
                    prepare_image_frame,
                    media_path,
                    jd/'frames',
                )
                evidence_note='The prepared still image frame may be sent to a vision model; the final LLM receives OCR, supplied copy, notes, image metadata, and compact visual observations.'
            write_json(jd/'frames.json', frames)
            await _set_status(job_id, JobStatus.running_ocr, 60, 'Running OCR')
            try:
                ocr_result=await _timed_thread_call(timer, 'ocr', run_ocr, jd/'frames', frames)
            except Exception:
                logger.exception('OCR stage failed for %s; continuing with available evidence.', job_id)
                ocr_result=OcrResult.unavailable(frames, 'stage_error')
            ocr=ocr_result.rows
            write_json(jd/'ocr.json', ocr)
            await _set_status(job_id, JobStatus.analyzing_visuals, 70, 'Analyzing sampled frames with vision model')
            with timer.stage('vision_analysis'):
                visual_observations=await observe_frames_with_openrouter(jd/'frames', frames, ocr)
            write_json(jd/'visual_observations.json', visual_observations)
            await _set_status(job_id, JobStatus.preparing_transcript, 80, 'Finishing timestamped transcript')
            if transcript_task is not None:
                transcript=await transcript_task
            else:
                transcript=await _timed_transcription(timer, audio_path, meta.manual_transcript)
            write_json(jd/'transcript.json', transcript)
            await _set_status(job_id, JobStatus.reviewing_with_llm, 90, 'Reviewing with LLM')
        return (jd, media_metadata, transcript, frames, ocr_result, visual_observations,
                evidence_note, landing_page, meta.ad_copy)
    finally:
        if transcript_task is not None:
            with contextlib.suppress(Exception):
                await transcript_task


def _copy_inputs(jd, prepared):
    source, metadata, transcript, frames, ocr, visuals, note, page, copy = prepared
    if source != jd:
        if frames:
            shutil.copytree(source / 'frames', jd / 'frames', dirs_exist_ok=True,
                            copy_function=comparison_cache.link_file)
        if metadata:
            write_json(jd / 'metadata.json', metadata)
        write_json(jd / 'frames.json', frames)
        write_json(jd / 'ocr.json', ocr.rows)
        write_json(jd / 'visual_observations.json', visuals)
        write_json(jd / 'transcript.json', transcript)
    return prepared


async def process_job(job_id:str, media_path:Path|None, media_kind:MediaKind, meta:ReviewRequestMeta):
    jd=job_dir(job_id)
    queued_at_ms=None
    status_path=jd/'status.json'
    if status_path.exists():
        try:
            queued_at_ms=int(read_json(status_path).get('created_at'))
        except (OSError, TypeError, ValueError):
            queued_at_ms=None
    timer=ProcessingTimer(job_id, media_kind, queued_at_ms)
    completed=False
    error_type=''
    try:
        # Durable partner jobs bypass the in-memory queue, so also select here
        # from their frozen batch snapshot. Previously selected jobs are a no-op.
        selected_meta = select_review_policies(meta, media_path.name if media_path else '')
        if selected_meta is not meta:
            meta = selected_meta
            write_json(jd/'request.json', meta.model_dump(mode='json'))
        key = None
        if meta.comparison_group and (media_path or meta.landing_page_url):
            # A remote asset may be replaced between downloads. Only share
            # analysis of exactly the same bytes within this single submission.
            digest = await asyncio.to_thread(comparison_cache.fingerprint, media_path) if media_path else None
            key = ('analysis', meta.comparison_group, media_kind, digest)
        prepared = await comparison_cache.reuse(
            key, lambda: _read_inputs(job_id, jd, media_path, media_kind, meta, timer),
            partial(_copy_inputs, jd))
        source, media_metadata, transcript, frames, ocr_result, visual_observations, evidence_note, landing_page, copy = prepared
        ocr = ocr_result.rows
        if meta.landing_page_url:
            meta = meta.model_copy(update={'ad_copy': copy})
        if source != jd:
            await _set_status(job_id, JobStatus.reviewing_with_llm, 90, 'Reviewing shared creative evidence')
        profiles=meta.offer_profiles or [built_in_acp_profile()]
        with timer.stage('offer_reviews'):
            offer_results=await asyncio.gather(*[
                _review_offer(
                    profile,
                    media_kind,
                    meta,
                    transcript,
                    ocr,
                    frames,
                    visual_observations,
                    evidence_note,
                    job_id=job_id,
                    ocr_coverage=ocr_result.coverage(),
                    landing_page=landing_page,
                    silent_video=bool(media_metadata.get('streams')) and all(
                        stream.get('codec_type') != 'audio' for stream in media_metadata['streams']),
                )
                for profile in profiles
            ])
        primary=offer_results[0]
        offer_outcomes=_completed_offer_outcomes(meta, offer_results)
        report=ComplianceReport(
            **primary.model_dump(),
            schema_version=2,
            primary_offer_id=primary.offer_id,
            offer_results=offer_results,
            offer_outcomes=offer_outcomes,
        )
        report_json=report.model_dump(mode='json')
        with timer.stage('persist_report'):
            await anyio.to_thread.run_sync(set_report, job_id, report_json, meta.automation_run_id)
        if meta.api_partner_id:
            api_evidence={
                'schema_version':1,
                'review_id':job_id,
                'media_type':media_kind,
                'media_metadata':media_metadata,
                'submitted_ad_copy':meta.ad_copy,
                'submitted_notes':meta.notes,
                'submitted_policy_supplement':meta.policy_text,
                'audio_transcript':transcript,
                'onscreen_text_ocr':ocr[:200],
                'ocr_coverage':ocr_result.coverage(),
                'visual_frame_references':frames[:200],
                'visual_observations':visual_observations,
                'limitations':[evidence_note, *ocr_result.coverage()['limitations']],
            }
            with timer.stage('persist_api_evidence'):
                await anyio.to_thread.run_sync(
                    lambda: persist_api_evidence(
                        job_id=job_id,
                        partner_id=meta.api_partner_id or '',
                        bundle=api_evidence,
                    )
                )
        artifact_results=await asyncio.gather(
            _persist_evidence_with_timing(
                timer,
                job_id,
                report_json,
                jd/'frames',
                frames,
            ),
            _build_pdfs_with_timing(
                timer,
                job_id,
                report_json,
                jd/'frames',
                frames,
                transcript,
                meta.ad_copy,
            ),
            return_exceptions=True,
        )
        if isinstance(artifact_results[0], Exception):
            logger.error(
                'Could not persist evidence frames for job %s. error_type=%s',
                job_id,
                type(artifact_results[0]).__name__,
            )
        if isinstance(artifact_results[1], Exception):
            logger.error(
                'Could not generate PDF report for job %s. error_type=%s',
                job_id,
                type(artifact_results[1]).__name__,
            )
        await _set_status(job_id, JobStatus.complete, 100, 'Complete')
        with timer.stage('completion_notifications'):
            try:
                await anyio.to_thread.run_sync(record_review_automation_job_result, meta, job_id)
            except Exception:
                logger.exception('Could not finalize automation run for job %s', job_id)
            if meta.live_scan_kind and meta.live_scan_key:
                try:
                    await asyncio.to_thread(
                        finish_live_review,
                        meta.live_scan_kind,
                        meta.live_scan_key,
                        job_id,
                        status='complete',
                        result=report.overall_status,
                    )
                except Exception:
                    logger.exception('Could not finalize live scan review %s',job_id)
            elif meta.has_batch:
                try:
                    await asyncio.to_thread(
                        finish_batch_item_and_notify,
                        meta.batch_id or '',
                        meta.batch_item_id or '',
                        status='complete',
                        job_id=job_id,
                        result=report.overall_status,
                        offer_outcomes=offer_outcomes,
                        message='Complete',
                    )
                except Exception:
                    logger.exception('Batch completion notification failed for job %s', job_id)
        completed=True
    except Exception as e:
        error_type=type(e).__name__
        failure_message=_failure_message(e)
        failed_record = await _set_status(job_id, JobStatus.failed, 100, failure_message)
        if meta.live_scan_kind and meta.live_scan_key:
            try:
                await asyncio.to_thread(
                    finish_live_review,
                    meta.live_scan_kind,
                    meta.live_scan_key,
                    job_id,
                    status='failed',
                )
            except Exception:
                logger.exception('Could not fail live scan review %s',job_id)
        try:
            await anyio.to_thread.run_sync(release_review_automation_claim, meta)
        except Exception:
            logger.exception('Could not release automation claim for failed job %s', job_id)
        try:
            await anyio.to_thread.run_sync(record_review_automation_job_result, meta, job_id)
        except Exception:
            logger.exception('Could not finalize failed automation run for job %s', job_id)
        if meta.has_batch:
            try:
                await asyncio.to_thread(
                    finish_batch_item_and_notify,
                    meta.batch_id or '',
                    meta.batch_item_id or '',
                    status='failed',
                    job_id=job_id,
                    message=failure_message,
                )
            except Exception:
                logger.exception('Batch failure notification failed for job %s', job_id)
        elif not meta.api_partner_id and not meta.publisher_id:
            await asyncio.to_thread(send_job_event, failed_record, meta, 'failed', failure_message)
    finally:
        metrics=timer.finish(completed=completed, error_type=error_type)
        try:
            await anyio.to_thread.run_sync(save_processing_metrics, job_id, metrics)
            logger.info(
                'Review processing timing job_id=%s media_kind=%s completed=%s total_ms=%s stages=%s',
                job_id,
                media_kind,
                completed,
                metrics['totalMs'],
                metrics['stages'],
            )
        except Exception:
            logger.exception('Could not persist processing timings for job %s.', job_id)
        for path in (media_path, jd / 'audio.wav'):
            if path is None:
                continue
            try:
                path.unlink(missing_ok=True)
            except OSError:
                pass
        for name in INTERMEDIATE_FILES:
            try:
                (jd/name).unlink(missing_ok=True)
            except OSError:
                pass
        shutil.rmtree(jd/'upload_chunks', ignore_errors=True)
        shutil.rmtree(jd/'frames', ignore_errors=True)
