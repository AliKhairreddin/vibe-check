"""Advertiser release and approval requests from a partner's own integration."""
from __future__ import annotations

import asyncio
import hashlib
import json
import secrets
from typing import Literal

from fastapi import Header, HTTPException, Request
from pydantic import BaseModel, ConfigDict, Field, field_validator

from .release_emails import EmailInput
from .review_pipeline.models import ClientReviewDecisionInput
from .review_pipeline import storage


class SelectedOffer(BaseModel):
    model_config = ConfigDict(extra='forbid')
    offer_id: str = Field(pattern=r'^[a-z0-9](?:[a-z0-9_-]{0,78}[a-z0-9])?$')


class ApprovalEmail(SelectedOffer):
    to: list[str] = Field(min_length=1, max_length=50)

    @field_validator('to')
    @classmethod
    def normalize_addresses(cls, value: list[str]) -> list[str]:
        return sorted(EmailInput.normalize_recipients(value))


class AdvertiserDecisionInput(ClientReviewDecisionInput):
    model_config = ConfigDict(extra='forbid')
    offer_id: str = Field(pattern=r'^[a-z0-9][a-z0-9_-]{0,79}$')
    decision: Literal['approved', 'disapproved']


class ReleaseResult(BaseModel):
    released: int
    offer_ids: list[str]


class EmailDelivery(BaseModel):
    email_id: str
    status: Literal['sent', 'sending', 'uncertain']
    audit_pending: bool = False


class Decision(BaseModel):
    verification: dict | None = None
    review_id: str
    external_id: str | None
    offer_id: str
    released: bool
    decision: Literal['pending', 'approved', 'disapproved']
    decided_at: int | None
    reviewer: str | None
    feedback_note: str | None
    feedback_reason: str | None
    file_name: str
    overall_status: Literal['green', 'yellow', 'red'] | None
    batch_id: str | None
    created_at: int
    updated_at: int


def register(app):
    from .main import JOB_ID_PATTERN, require_api_principal

    async def access(request, job_id, offer_id, scope):
        request.state.offer_id = offer_id
        if scope == 'advertiser:manage:kissterra':
            try:
                principal = await require_api_principal(request, scope)
            except HTTPException as exc:
                if exc.status_code != 403:
                    raise
                principal = await require_api_principal(request, 'approvals:write:kissterra')
        else:
            principal = await require_api_principal(request, scope)
        if not JOB_ID_PATTERN.fullmatch(job_id) or (
            principal.allowed_offer_ids and offer_id not in principal.allowed_offer_ids
            and not ((scope == 'reviews:read' or scope.startswith('advertiser:manage:')) and offer_id in principal.shared_review_offer_ids)
        ):
            raise HTTPException(404, 'Review or offer not found')
        return {'partnerId': principal.partner_id, 'keyId': principal.api_key_id, 'jobId': job_id, 'offerId': offer_id}

    async def call(kind, function, args):
        try:
            result = await asyncio.to_thread(storage._convex_call, kind, function, args)
            if result is not None:
                return result
        except Exception as exc:
            for status, message in (
                (404, 'Client review is unavailable'), (409, 'Client review result is unavailable'),
                (422, 'Tell us why your decision differs from AdChecked'),
                (422, 'Add a short note so AdChecked can learn the policy distinction'),
                (422, 'Choose a finding from this review'), (422, 'Feedback note must be 1000 characters or fewer'),
                (403, 'Partner permission denied'), (404, 'Review or offer not found'), (404, 'Creative unavailable'), (409, 'A completed review is required'),
                (409, 'Choose offers that were evaluated for these creatives'), (409, 'Only completed creatives can be released'),
                (409, 'Release the creative to this advertiser first'), (409, 'Idempotency-Key already used for another approval email'),
            ):
                if message in str(exc):
                    raise HTTPException(status, message) from None
        raise HTTPException(503, 'Approval service is temporarily unavailable.')

    @app.post('/api/v1/reviews/{job_id}/release', response_model=ReleaseResult)
    async def release(job_id: str, payload: SelectedOffer, request: Request):
        """Release a completed, partner-owned creative to one evaluated advertiser. Safe to repeat."""
        args = await access(request, job_id, payload.offer_id, 'reviews:release')
        return await call('mutation', 'reviewReleases:releasePartnerReview', args)

    @app.get('/api/v1/reviews/{job_id}/approval', response_model=Decision)
    async def approval(job_id: str, offer_id: str, request: Request):
        """Read the advertiser decision on an owned creative or a review released to a shared offer."""
        args = await access(request, job_id, offer_id, 'reviews:read')
        return await call('query', 'reviewReleases:partnerDecision', args)

    @app.put('/api/v1/reviews/{job_id}/approval', response_model=Decision)
    async def submit_approval(job_id: str, payload: AdvertiserDecisionInput, request: Request):
        """Record a decision with advertiser:manage:<offer> and shared history.
        Existing approvals:write:kissterra grants remain valid. The decision appears in both dashboards. To override red or green,
        include feedback_reason. Policy feedback also requires a note of at least three characters."""
        args = await access(request, job_id, payload.offer_id, 'advertiser:manage:' + payload.offer_id)
        args['decision'] = payload.decision
        for field, value in [
            ('feedbackReason', payload.feedback_reason), ('feedbackNote', payload.feedback_note),
            ('feedbackScope', payload.feedback_scope), ('findingIndex', payload.finding_index),
        ]:
            if value is not None:
                args[field] = value
        return await call('mutation', 'reviewReleases:submitAdvertiserDecision', args)

    # The Worker replaces the private transport authorization with the public delivery receipt.
    @app.post('/api/v1/reviews/{job_id}/approval-email', responses={200: {'model': EmailDelivery}})
    async def send_approval_email(job_id: str, payload: ApprovalEmail, request: Request,
                                  idempotency_key: str = Header(alias='Idempotency-Key', min_length=1, max_length=200)):
        """Email the signed-in review link after release. Requires Idempotency-Key. Returns email_id and delivery status."""
        args = await access(request, job_id, payload.offer_id, 'approval-emails:send')
        if any(not 33 <= ord(c) <= 126 for c in idempotency_key):
            raise HTTPException(400, 'Idempotency-Key must contain visible ASCII characters only.')
        if not storage.CONVEX_HTTP_SECRET or not secrets.compare_digest(
            request.headers.get('x-release-email-transport', ''), storage.CONVEX_HTTP_SECRET
        ):
            raise HTTPException(503, 'Email delivery is available through the deployed AdChecked API.')
        identity = json.dumps(['partner-approval-email', args['partnerId'], idempotency_key], separators=(',', ':'))
        args.update(emailId=hashlib.sha256(identity.encode()).hexdigest()[:32], to=payload.to)
        return await call('mutation', 'releaseEmails:preparePartnerApproval', args)
