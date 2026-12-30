from __future__ import annotations

import asyncio
import hashlib
import hmac
import ipaddress
import json
import logging
import re
import secrets
import socket
import time
import uuid
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Literal
from urllib.parse import quote, urljoin, urlsplit

import httpx
from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

from . import storage
from .limits import MAX_BATCH_ITEMS
from .models import ReviewVertical

logger = logging.getLogger(__name__)

DEFAULT_API_SCOPES = (
    'reviews:create',
    'reviews:read',
    'history:read',
    'evidence:read',
    'reports:download',
    'scans:write',
    'scans:read',
)
API_SCOPES = (*DEFAULT_API_SCOPES, 'reviews:delete', 'reviews:release', 'approval-emails:send', 'approvals:write:kissterra')
PARTNER_ID_PREFIX = 'partner_'
KEY_ID_PREFIX = 'key_'
MAX_EVIDENCE_BUNDLE_BYTES = 750_000
MEDIA_DOWNLOAD_TIMEOUT = httpx.Timeout(300.0, connect=20.0)
MEDIA_REDIRECT_LIMIT = 5
MEDIA_SIGNATURE_BYTES = 64


class PartnerApiUnavailable(RuntimeError):
    pass


class PartnerMediaError(RuntimeError):
    def __init__(self, status_code: int, detail: str):
        super().__init__(detail)
        self.status_code = status_code
        self.detail = detail


class ApiCreativeInput(BaseModel):
    model_config = ConfigDict(extra='forbid')
    asset_id: str = Field(min_length=1, max_length=200)
    creative_name: str = Field(min_length=1, max_length=300)
    media_url: str = Field(min_length=1, max_length=4_000)

    @field_validator('asset_id')
    @classmethod
    def normalize_asset_id(cls, value: str) -> str:
        normalized = value.strip()
        if not normalized:
            raise ValueError('asset_id must not be empty.')
        if any(ord(character) < 32 for character in normalized):
            raise ValueError('asset_id cannot contain control characters.')
        return normalized

    @field_validator('creative_name')
    @classmethod
    def normalize_creative_name(cls, value: str) -> str:
        normalized = ' '.join(value.split()).strip()
        if not normalized:
            raise ValueError('creative_name must not be empty.')
        return normalized

    @field_validator('media_url')
    @classmethod
    def normalize_media_url(cls, value: str) -> str:
        return validate_media_url(value)


class ApiJobInput(ApiCreativeInput):
    offer_name: str | None = Field(default=None, min_length=1, max_length=200)


class ApiBatchJobInput(BaseModel):
    model_config = ConfigDict(extra='forbid')
    offer_name: str = Field(min_length=1, max_length=200)
    creatives: list[ApiCreativeInput] = Field(min_length=1, max_length=MAX_BATCH_ITEMS)

    @model_validator(mode='after')
    def unique_assets(self):
        if len({creative.asset_id for creative in self.creatives}) != len(self.creatives):
            raise ValueError('Each asset_id must be unique within a batch.')
        if not self.offer_name.strip():
            raise ValueError('offer_name must not be empty.')
        return self


class ComparisonSelection(BaseModel):
    model_config = ConfigDict(extra='forbid')
    offer_ids: list[str] = Field(min_length=2, max_length=10,
        description='Distinct offer IDs from GET /api/v1/offers?expand=true. Each creative and offer counts as one review.')

    @field_validator('offer_ids')
    @classmethod
    def validate_offers(cls, ids):
        if len(set(ids)) != len(ids) or any(not re.fullmatch(r'[a-z0-9][a-z0-9_:-]{0,159}', i) for i in ids):
            raise ValueError('Select distinct IDs from the expanded offers list.')
        return ids


class ApiComparisonInput(ComparisonSelection, ApiCreativeInput):
    pass


class ApiComparisonBatchInput(ComparisonSelection):
    creatives: list[ApiCreativeInput] = Field(min_length=1, max_length=MAX_BATCH_ITEMS)

    @model_validator(mode='after')
    def check_size(self):
        if len(self.creatives) * len(self.offer_ids) > MAX_BATCH_ITEMS:
            raise ValueError(f'At most {MAX_BATCH_ITEMS} creative and offer combinations per batch.')
        if len({c.asset_id for c in self.creatives}) != len(self.creatives):
            raise ValueError('Each asset_id must be unique within a batch.')
        return self


class ApiStatusColorsInput(BaseModel):
    model_config = ConfigDict(extra='forbid')
    asset_id: str | None = Field(default=None, min_length=1, max_length=200)
    asset_ids: list[str] | None = Field(default=None, min_length=1, max_length=MAX_BATCH_ITEMS)
    offer_name: str | None = Field(default=None, min_length=1, max_length=200)

    @model_validator(mode='after')
    def validate_ids(self):
        if (self.asset_id is None) == (self.asset_ids is None):
            raise ValueError('Provide exactly one of asset_id or asset_ids.')
        values = [self.asset_id] if self.asset_id is not None else self.asset_ids or []
        normalized = [ApiCreativeInput.normalize_asset_id(value) for value in values]
        if any(len(value) > 200 for value in normalized):
            raise ValueError('Asset IDs must be 200 characters or fewer.')
        if self.asset_id is not None:
            self.asset_id = normalized[0]
        else:
            self.asset_ids = normalized
        return self


ApiExecutionStatus = Literal['queued', 'processing', 'completed', 'failed']
ApiColor = Literal['green', 'yellow', 'red']


class ApiSimpleJobResponse(BaseModel):
    asset_id: str | None
    job_id: str
    creative_name: str | None
    status: ApiExecutionStatus
    progress: int
    message: str
    status_url: str
    result_url: str


class ApiAssetCard(ApiSimpleJobResponse):
    review_id: str
    offer_id: str | None
    offer_name: str | None
    color: ApiColor | None
    clean: bool | None
    finding_count: int | None
    report_ready: bool
    updated_at: int


class ApiBatchJobResponse(BaseModel):
    job_id: str
    status: ApiExecutionStatus
    total: int
    counts: dict[ApiExecutionStatus, int]
    assets: list[ApiAssetCard]
    offer_id: str
    offer_name: str
    progress: int
    status_url: str
    created_at: int


class ApiComparisonResponse(BaseModel):
    job_id: str
    status: ApiExecutionStatus
    total: int
    counts: dict[ApiExecutionStatus, int]
    assets: list[ApiAssetCard]
    offer_ids: list[str]
    progress: int
    status_url: str
    created_at: int


class ApiStatusColor(BaseModel):
    asset_id: str
    status: Literal['queued', 'processing', 'completed', 'failed', 'not_found']
    color: ApiColor | None
    review_id: str | None
    job_id: str | None
    offer_id: str | None = None
    clean: bool | None = None
    finding_count: int | None = None


class ApiStatusColorsResponse(BaseModel):
    data: list[ApiStatusColor]


class ApiLegacyJobResult(BaseModel):
    asset_id: str | None
    job_id: str
    creative_name: str | None
    status: Literal['completed']
    result: dict[str, Any]


class ApiAssetResult(ApiAssetCard):
    result: dict[str, Any]
    transcript: Any
    evidence: dict[str, Any] | None
    evidence_status: Literal['available', 'expired', 'unavailable']
    evidence_expires_at: int | None


def normalize_allowed_origins(values: list[str]) -> list[str]:
    normalized = set()
    for value in values:
        origin = value.strip()
        if not origin or len(origin) > 300 or re.search(r'[\s\\*?#]', origin):
            raise ValueError('Enter exact website origins without wildcards, paths, or query strings.')
        try:
            parsed = urlsplit(origin)
            host = (parsed.hostname or '').encode('idna').decode('ascii').lower()
            port = parsed.port
        except (ValueError, UnicodeError):
            raise ValueError('Invalid website origin.') from None
        if (not host or parsed.username is not None or parsed.password is not None
            or parsed.path not in ('', '/') or port == 0
            or (parsed.scheme != 'https' and not (parsed.scheme == 'http' and host in {'localhost', '127.0.0.1', '::1'}))):
            raise ValueError('Use HTTPS (or HTTP on localhost), without a path, credentials, or wildcard.')
        host = f'[{host}]' if ':' in host else host
        suffix = f':{port}' if port and port != (443 if parsed.scheme == 'https' else 80) else ''
        normalized.add(f'{parsed.scheme}://{host}{suffix}')
    return sorted(normalized)


def browser_origin_allowed(origin: str) -> bool:
    if not storage.convex_enabled():
        return False
    return _convex_call('query', 'apiPartners:allowsOrigin', {'origin': origin}) is True


class ApiPartnerInput(BaseModel):
    account_type: Literal['production', 'testing'] = 'production'
    name: str = Field(min_length=1, max_length=120)
    description: str = Field(default='', max_length=1_000)
    status: Literal['active', 'suspended'] = 'active'
    allowed_origins: list[str] = Field(default_factory=list, max_length=20)
    allowed_offer_ids: list[str] = Field(default_factory=list, max_length=10)
    allow_custom_policy: bool = False
    monthly_review_limit: int = Field(default=500, ge=1, le=100_000)
    concurrent_review_limit: int = Field(default=5, ge=1, le=50)
    max_upload_mb: int = Field(default=400, ge=1, le=400)
    retention_days: int = Field(default=30, ge=1, le=365)
    shared_review_offer_ids: list[str] = Field(default_factory=list, max_length=10)
    unlimited_reviews: bool = False
    unlimited_concurrency: bool = False
    webhook_url: str | None = Field(default=None, max_length=2_000)

    @field_validator('name', 'description')
    @classmethod
    def strip_text(cls, value: str) -> str:
        return value.strip()

    @field_validator('allowed_offer_ids', 'shared_review_offer_ids')
    @classmethod
    def normalize_offer_ids(cls, values: list[str]) -> list[str]:
        normalized = []
        for value in values:
            offer_id = value.strip().lower()
            if not storage.OFFER_ID_PATTERN.fullmatch(offer_id):
                raise ValueError(f'Invalid offer ID: {value}')
            if offer_id not in normalized:
                normalized.append(offer_id)
        return normalized

    @field_validator('allowed_origins')
    @classmethod
    def validate_origins(cls, values: list[str]) -> list[str]:
        return normalize_allowed_origins(values)

    @field_validator('webhook_url')
    @classmethod
    def validate_webhook(cls, value: str | None) -> str | None:
        return validate_webhook_url(value)


class ApiKeyInput(BaseModel):
    name: str = Field(min_length=1, max_length=120)
    scopes: list[str] = Field(default_factory=lambda: list(DEFAULT_API_SCOPES))
    expires_at: int | None = Field(default=None, ge=1)

    @field_validator('name')
    @classmethod
    def strip_name(cls, value: str) -> str:
        return value.strip()

    @field_validator('scopes')
    @classmethod
    def validate_scopes(cls, values: list[str]) -> list[str]:
        normalized = sorted(set(value.strip() for value in values if value.strip()))
        if not normalized:
            raise ValueError('Choose at least one API permission.')
        invalid = [scope for scope in normalized if scope not in API_SCOPES and not re.fullmatch(r'advertiser:manage:[a-z0-9][a-z0-9_-]{0,79}', scope)]
        if invalid:
            raise ValueError(f'Invalid API permission: {invalid[0]}')
        return normalized


@dataclass(frozen=True)
class ApiPrincipal:
    partner_id: str
    partner_name: str
    api_key_id: str
    api_key_name: str
    api_key_prefix: str
    scopes: frozenset[str]
    allowed_offer_ids: tuple[str, ...]
    allow_custom_policy: bool
    monthly_review_limit: int
    monthly_reviews_created: int
    concurrent_review_limit: int
    max_upload_mb: int
    retention_days: int
    shared_review_offer_ids: tuple[str, ...]
    unlimited_reviews: bool
    unlimited_concurrency: bool
    webhook_configured: bool
    allowed_origins: tuple[str, ...] = ()

    def require_scope(self, scope: str) -> None:
        if scope not in self.scopes:
            raise PermissionError(f'This API key does not include the {scope} permission.')


@dataclass(frozen=True)
class DownloadedMedia:
    file_name: str
    file_size: int
    media_kind: Literal['video', 'image']
    path: Path


def _convex_call(kind: str, path: str, args: dict[str, Any]) -> Any:
    if not storage.convex_enabled():
        raise PartnerApiUnavailable('Partner API storage is unavailable because Convex is not configured.')
    return storage._convex_call_with_retry(kind, path, args)


def hash_api_token(token: str) -> str:
    return hashlib.sha256(token.encode('utf-8')).hexdigest()


def validate_webhook_url(value: str | None) -> str | None:
    normalized = (value or '').strip()
    if not normalized:
        return None
    parsed = urlsplit(normalized)
    if parsed.scheme != 'https' or not parsed.hostname or parsed.username or parsed.password:
        raise ValueError('Webhook URL must be a public HTTPS URL without embedded credentials.')
    if parsed.port not in {None, 443}:
        raise ValueError('Webhook URL must use the standard HTTPS port.')
    hostname = parsed.hostname.rstrip('.').lower()
    if hostname == 'localhost' or hostname.endswith('.localhost') or hostname.endswith('.local'):
        raise ValueError('Webhook URL must use a public hostname.')
    try:
        address = ipaddress.ip_address(hostname)
    except ValueError:
        address = None
    if address is not None and not address.is_global:
        raise ValueError('Webhook URL must use a public IP address.')
    return normalized


def validate_media_url(value: str) -> str:
    normalized = value.strip()
    parsed = urlsplit(normalized)
    if parsed.scheme != 'https' or not parsed.hostname or parsed.username or parsed.password:
        raise ValueError('media_url must be a public HTTPS URL without embedded credentials.')
    if parsed.port not in {None, 443}:
        raise ValueError('media_url must use the standard HTTPS port.')
    hostname = parsed.hostname.rstrip('.').lower()
    if hostname == 'localhost' or hostname.endswith('.localhost') or hostname.endswith('.local'):
        raise ValueError('media_url must use a public hostname.')
    try:
        address = ipaddress.ip_address(hostname)
    except ValueError:
        address = None
    if address is not None and not address.is_global:
        raise ValueError('media_url must use a public IP address.')
    return normalized


def _assert_public_destination(url: str, label: str) -> None:
    parsed = urlsplit(url)
    hostname = parsed.hostname or ''
    addresses = socket.getaddrinfo(hostname, 443, type=socket.SOCK_STREAM)
    if not addresses:
        raise ValueError(f'{label} hostname did not resolve.')
    for address in addresses:
        ip = ipaddress.ip_address(address[4][0])
        if not ip.is_global:
            raise ValueError(f'{label} hostname resolves to a non-public address.')


def _assert_public_webhook_destination(url: str) -> None:
    _assert_public_destination(url, 'Webhook')


def _assert_public_media_destination(url: str) -> None:
    _assert_public_destination(url, 'Media URL')


def _downloaded_media_format(signature: bytes) -> tuple[Literal['video', 'image'], str] | None:
    if len(signature) >= 12 and b'ftyp' in signature[4:32]:
        return 'video', '.mp4'
    if signature.startswith(b'\xff\xd8\xff'):
        return 'image', '.jpg'
    if signature.startswith(b'\x89PNG\r\n\x1a\n'):
        return 'image', '.png'
    if len(signature) >= 12 and signature.startswith(b'RIFF') and signature[8:12] == b'WEBP':
        return 'image', '.webp'
    return None


def _downloaded_media_file_name(creative_name: str, suffix: str) -> str:
    normalized = re.sub(r'[\x00-\x1f/\\]+', '-', creative_name).strip(' .')
    if Path(normalized).suffix.lower() in {'.mp4', '.jpg', '.jpeg', '.png', '.webp'}:
        normalized = Path(normalized).stem.strip(' .')
    if not normalized:
        normalized = 'creative'
    stem = normalized.encode('utf-8')[:180].decode('utf-8', errors='ignore').rstrip(' .-')
    return f'{stem or "creative"}{suffix}'


async def download_api_media(
    media_url: str,
    creative_name: str,
    destination_dir: Path,
    max_bytes: int,
) -> DownloadedMedia:
    current_url = validate_media_url(media_url)
    destination_dir.mkdir(parents=True, exist_ok=True)
    temporary = destination_dir / f'.remote-{uuid.uuid4().hex}.part'
    try:
        async with httpx.AsyncClient(
            timeout=MEDIA_DOWNLOAD_TIMEOUT,
            follow_redirects=False,
            trust_env=False,
        ) as client:
            for redirect_count in range(MEDIA_REDIRECT_LIMIT + 1):
                try:
                    await asyncio.to_thread(_assert_public_media_destination, current_url)
                except (OSError, ValueError) as exc:
                    raise PartnerMediaError(400, str(exc)) from None
                try:
                    async with client.stream(
                        'GET',
                        current_url,
                        headers={
                            'accept': 'video/mp4,image/jpeg,image/png,image/webp,application/octet-stream',
                            'user-agent': 'Vibe-Check-Media-Fetch/1.0',
                        },
                    ) as response:
                        if response.status_code in {301, 302, 303, 307, 308}:
                            location = response.headers.get('location', '').strip()
                            if not location:
                                raise PartnerMediaError(400, 'media_url returned a redirect without a location.')
                            if redirect_count >= MEDIA_REDIRECT_LIMIT:
                                raise PartnerMediaError(400, 'media_url returned too many redirects.')
                            try:
                                current_url = validate_media_url(urljoin(current_url, location))
                            except ValueError as exc:
                                raise PartnerMediaError(400, str(exc)) from None
                            continue
                        if not 200 <= response.status_code < 300:
                            raise PartnerMediaError(
                                400,
                                f'media_url returned HTTP {response.status_code}.',
                            )
                        content_length = response.headers.get('content-length', '').strip()
                        if content_length:
                            try:
                                declared_size = int(content_length)
                            except ValueError:
                                declared_size = 0
                            if declared_size > max_bytes:
                                raise PartnerMediaError(
                                    413,
                                    f'Max media size is {max_bytes // (1024 * 1024)} MB.',
                                )
                        received = 0
                        signature = bytearray()
                        with temporary.open('wb') as output:
                            async for chunk in response.aiter_bytes(1024 * 1024):
                                if not chunk:
                                    continue
                                received += len(chunk)
                                if received > max_bytes:
                                    raise PartnerMediaError(
                                        413,
                                        f'Max media size is {max_bytes // (1024 * 1024)} MB.',
                                    )
                                if len(signature) < MEDIA_SIGNATURE_BYTES:
                                    remaining = MEDIA_SIGNATURE_BYTES - len(signature)
                                    signature.extend(chunk[:remaining])
                                output.write(chunk)
                        if received == 0:
                            raise PartnerMediaError(400, 'media_url returned an empty file.')
                        detected = _downloaded_media_format(bytes(signature))
                        if detected is None:
                            raise PartnerMediaError(
                                415,
                                'media_url must resolve to an MP4, JPG, PNG, or WebP file.',
                            )
                        media_kind, suffix = detected
                        file_name = _downloaded_media_file_name(creative_name, suffix)
                        media_path = destination_dir / file_name
                        temporary.replace(media_path)
                        return DownloadedMedia(
                            file_name=file_name,
                            file_size=received,
                            media_kind=media_kind,
                            path=media_path,
                        )
                except PartnerMediaError:
                    raise
                except httpx.TimeoutException:
                    raise PartnerMediaError(504, 'Timed out while downloading media_url.') from None
                except httpx.HTTPError as exc:
                    raise PartnerMediaError(
                        502,
                        f'Could not download media_url: {type(exc).__name__}.',
                    ) from None
    finally:
        temporary.unlink(missing_ok=True)
    raise PartnerMediaError(400, 'media_url could not be downloaded.')


def list_api_partners() -> list[dict[str, Any]]:
    value = _convex_call('query', 'apiPartners:list', {
        'monthKey':time.strftime('%Y-%m', time.gmtime()),
    })
    return value if isinstance(value, list) else []


def save_api_partner(partner_id: str, payload: ApiPartnerInput) -> dict[str, Any]:
    args: dict[str, Any] = {
        'allowedOfferIds': payload.allowed_offer_ids,
        'allowCustomPolicy': payload.allow_custom_policy,
        'concurrentReviewLimit': payload.concurrent_review_limit,
        'description': payload.description,
        'maxUploadMb': payload.max_upload_mb,
        'monthlyReviewLimit': payload.monthly_review_limit,
        'name': payload.name,
        'partnerId': partner_id,
        'retentionDays': payload.retention_days,
        'sharedReviewOfferIds': payload.shared_review_offer_ids,
        'status': payload.status,
        'unlimitedConcurrency': payload.unlimited_concurrency,
        'unlimitedReviews': payload.unlimited_reviews,
    }
    if 'account_type' in payload.model_fields_set:
        args['accountType'] = payload.account_type
    if 'allowed_origins' in payload.model_fields_set:
        args['allowedOrigins'] = payload.allowed_origins
    if payload.webhook_url is not None:
        args['webhookUrl'] = payload.webhook_url
    value = _convex_call('mutation', 'apiPartners:upsert', args)
    if not isinstance(value, dict):
        raise RuntimeError('Partner API storage returned an invalid partner record.')
    return value


def create_api_partner(payload: ApiPartnerInput) -> dict[str, Any]:
    partner_id = f'{PARTNER_ID_PREFIX}{uuid.uuid4().hex}'
    return save_api_partner(partner_id, payload)


def issue_api_key(partner_id: str, payload: ApiKeyInput) -> dict[str, Any]:
    token = f'vc_live_{secrets.token_urlsafe(36)}'
    prefix = f'{token[:16]}…'
    key_id = f'{KEY_ID_PREFIX}{uuid.uuid4().hex}'
    args: dict[str, Any] = {
        'keyId': key_id,
        'name': payload.name,
        'partnerId': partner_id,
        'prefix': prefix,
        'scopes': payload.scopes,
        'tokenHash': hash_api_token(token),
    }
    if payload.expires_at is not None:
        args['expiresAt'] = payload.expires_at
    value = _convex_call('mutation', 'apiPartners:issueKey', args)
    if not isinstance(value, dict):
        raise RuntimeError('Partner API storage returned an invalid key record.')
    return {**value, 'token': token}


def revoke_api_key(partner_id: str, key_id: str) -> dict[str, Any]:
    value = _convex_call('mutation', 'apiPartners:revokeKey', {
        'keyId': key_id,
        'partnerId': partner_id,
    })
    if not isinstance(value, dict):
        raise RuntimeError('Partner API storage returned an invalid revocation response.')
    return value


def rotate_webhook_secret(partner_id: str) -> dict[str, Any]:
    webhook_secret = f'whsec_{secrets.token_urlsafe(36)}'
    value = _convex_call('mutation', 'apiPartners:rotateWebhookSecret', {
        'partnerId': partner_id,
        'webhookSigningSecret': webhook_secret,
    })
    if not isinstance(value, dict):
        raise RuntimeError('Partner API storage returned an invalid webhook response.')
    return {**value, 'webhook_signing_secret': webhook_secret}


def authenticate_api_token(token: str) -> ApiPrincipal | None:
    token = token.strip()
    if not token.startswith('vc_live_') or len(token) < 32:
        return None
    value = _convex_call('mutation', 'apiPartners:authenticate', {
        'now': storage.now_ms(),
        'tokenHash': hash_api_token(token),
    })
    if not isinstance(value, dict):
        return None
    return ApiPrincipal(
        allowed_origins=tuple(value.get('allowed_origins', [])),
        partner_id=str(value['partner_id']),
        partner_name=str(value['name']),
        api_key_id=str(value['api_key_id']),
        api_key_name=str(value['api_key_name']),
        api_key_prefix=str(value['api_key_prefix']),
        scopes=frozenset(str(scope) for scope in value.get('scopes', [])),
        allowed_offer_ids=tuple(str(offer_id) for offer_id in value.get('allowed_offer_ids', [])),
        allow_custom_policy=bool(value.get('allow_custom_policy')),
        monthly_review_limit=int(value.get('monthly_review_limit') or 0),
        monthly_reviews_created=int(value.get('monthly_reviews_created') or 0),
        concurrent_review_limit=int(value.get('concurrent_review_limit') or 0),
        max_upload_mb=int(value.get('max_upload_mb') or 0),
        retention_days=int(value.get('retention_days') or 0),
        shared_review_offer_ids=tuple(
            str(offer_id) for offer_id in value.get('shared_review_offer_ids', [])
        ),
        unlimited_reviews=bool(value.get('unlimited_reviews')),
        unlimited_concurrency=bool(value.get('unlimited_concurrency')),
        webhook_configured=bool(value.get('webhook_configured')),
    )


def claim_api_review(
    principal: ApiPrincipal,
    *,
    job_id: str,
    creative_name: str = '',
    external_id: str,
    idempotency_key: str,
    media_kind: str,
    file_name: str,
    file_size: int | None,
    requested_offer_id: str | None = None,
    route_id: str | None = None,
    offer_name: str | None = None,
) -> dict[str, Any]:
    args: dict[str, Any] = {
        'apiKeyId': principal.api_key_id,
        'fileName': file_name,
        'jobId': job_id,
        'mediaKind': media_kind,
        'partnerId': principal.partner_id,
    }
    if creative_name:
        args['creativeName'] = creative_name
    if external_id:
        args['externalId'] = external_id
    if file_size is not None:
        args['fileSize'] = file_size
    if idempotency_key:
        args['idempotencyKey'] = idempotency_key
    if route_id:
        args['routeId'] = route_id
    if requested_offer_id:
        args['requestedOfferId'] = requested_offer_id
        args['offerName'] = offer_name or requested_offer_id
    value = _convex_call('mutation', 'apiPartners:claimReview', args)
    if not isinstance(value, dict):
        raise RuntimeError('Partner API storage returned an invalid review claim.')
    return value


def claim_api_scan_review(
    principal: ApiPrincipal,
    *,
    observation_id: str,
    job_id: str,
    external_ad_id: str,
    media_sha256: str,
    fields_sha256: str,
    content_fingerprint: str,
    media_kind: str,
    file_name: str,
    file_size: int,
    account_id: str = '',
    account_name: str = '',
    campaign_id: str = '',
    campaign_name: str = '',
    ad_set_id: str = '',
    ad_set_name: str = '',
    creative_name: str = '',
) -> dict[str, Any]:
    args: dict[str, Any] = {
        'apiKeyId': principal.api_key_id,
        'contentFingerprint': content_fingerprint,
        'externalAdId': external_ad_id,
        'fieldsSha256': fields_sha256,
        'fileName': file_name,
        'fileSize': file_size,
        'jobId': job_id,
        'mediaKind': media_kind,
        'mediaSha256': media_sha256,
        'observationId': observation_id,
        'partnerId': principal.partner_id,
    }
    optional_fields = {
        'accountId': account_id,
        'accountName': account_name,
        'campaignId': campaign_id,
        'campaignName': campaign_name,
        'adSetId': ad_set_id,
        'adSetName': ad_set_name,
        'creativeName': creative_name,
    }
    args.update({key: value for key, value in optional_fields.items() if value})
    value = _convex_call('mutation', 'apiPartners:claimScanReview', args)
    if not isinstance(value, dict):
        raise RuntimeError('Partner API storage returned an invalid scan claim.')
    return value


def get_api_scan_ad(principal: ApiPrincipal, external_ad_id: str) -> dict[str, Any] | None:
    value = _convex_call('query', 'apiPartners:getScanAd', {
        'externalAdId': external_ad_id,
        'partnerId': principal.partner_id,
    })
    return value if isinstance(value, dict) else None


def list_api_scan_ads(
    principal: ApiPrincipal,
    *,
    limit: int,
    cursor: str | None,
) -> dict[str, Any]:
    value = _convex_call('query', 'apiPartners:listScanAds', {
        'paginationOpts': {'cursor': cursor, 'numItems': max(1, min(limit, 100))},
        'partnerId': principal.partner_id,
    })
    if not isinstance(value, dict):
        raise RuntimeError('Partner API storage returned an invalid scanned-ad page.')
    return {
        'data': value.get('page', []),
        'has_more': not bool(value.get('isDone')),
        'next_cursor': None if value.get('isDone') else value.get('continueCursor'),
    }


def list_api_scan_observations(
    principal: ApiPrincipal,
    *,
    external_ad_id: str,
    limit: int,
    cursor: str | None,
) -> dict[str, Any]:
    value = _convex_call('query', 'apiPartners:listScanObservations', {
        'externalAdId': external_ad_id,
        'paginationOpts': {'cursor': cursor, 'numItems': max(1, min(limit, 100))},
        'partnerId': principal.partner_id,
    })
    if not isinstance(value, dict):
        raise RuntimeError('Partner API storage returned an invalid scan-observation page.')
    return {
        'data': value.get('page', []),
        'has_more': not bool(value.get('isDone')),
        'next_cursor': None if value.get('isDone') else value.get('continueCursor'),
    }


def get_api_review(principal: ApiPrincipal, job_id: str) -> dict[str, Any] | None:
    value = _convex_call('query', 'apiPartners:getAccessibleReview', {
        'jobId': job_id,
        'partnerId': principal.partner_id,
    })
    return value if isinstance(value, dict) else None


def get_owned_api_review(principal: ApiPrincipal, job_id: str) -> dict[str, Any] | None:
    value = _convex_call('query', 'apiPartners:getReview', {
        'jobId': job_id,
        'partnerId': principal.partner_id,
    })
    return value if isinstance(value, dict) else None


def list_api_reviews(
    principal: ApiPrincipal,
    *,
    limit: int,
    cursor: str | None,
    offer_id: str | None = None,
    vertical: ReviewVertical | None = None,
    updated_after: int | None = None,
) -> dict[str, Any]:
    if vertical is not None and not offer_id:
        raise ValueError('The vertical filter requires a shared offer_id.')
    function_name = 'apiPartners:listSharedOfferReviews' if offer_id else 'apiPartners:listReviews'
    args: dict[str, Any] = {
        'paginationOpts': {'cursor': cursor, 'numItems': max(1, min(limit, 100))},
        'partnerId': principal.partner_id,
    }
    if offer_id:
        args['offerId'] = offer_id
    if vertical is not None:
        args['vertical'] = vertical
    if updated_after is not None:
        args['updatedAfter'] = updated_after
    value = _convex_call('query', function_name, args)
    if not isinstance(value, dict):
        raise RuntimeError('Partner API storage returned an invalid review page.')
    return {
        **({'sync_started_at': value['sync_started_at']} if 'sync_started_at' in value else {}),
        'data': value.get('page', []),
        'has_more': not bool(value.get('isDone')),
        'next_cursor': None if value.get('isDone') else value.get('continueCursor'),
    }


def get_shared_api_offer_report(
    principal: ApiPrincipal,
    job_id: str,
    offer_id: str,
) -> dict[str, Any] | None:
    value = _convex_call('query', 'apiPartners:getSharedOfferReport', {
        'jobId': job_id,
        'offerId': offer_id,
        'partnerId': principal.partner_id,
    })
    return value if isinstance(value, dict) else None


def public_api_evidence(job_id: str, bundle: dict[str, Any]) -> dict[str, Any]:
    """Give both evidence routes supported URLs, including for older stored bundles."""
    frames = [
        {**frame, 'url': f'/api/v1/reviews/{job_id}/frames/{quote(frame["filename"], safe="")}' }
        for frame in bundle.get('visual_frame_references', [])
        if isinstance(frame, dict) and isinstance(frame.get('filename'), str)
        and frame['filename'] and Path(frame['filename']).name == frame['filename']
    ]
    metadata = dict(bundle.get('media_metadata') or {})
    media_format = metadata.get('format')
    if isinstance(media_format, dict) and isinstance(media_format.get('filename'), str):
        metadata['format'] = {**media_format, 'filename': Path(media_format['filename']).name}
    return {**bundle, 'media_metadata': metadata, 'visual_frame_references': frames,
            'frames': frames, 'media_url': f'/api/v1/reviews/{job_id}/media'}


def persist_api_evidence(
    *,
    job_id: str,
    partner_id: str,
    bundle: dict[str, Any],
) -> dict[str, Any]:
    size = len(json.dumps(bundle, ensure_ascii=False).encode('utf-8'))
    if size > MAX_EVIDENCE_BUNDLE_BYTES:
        raise ValueError(
            f'The extracted evidence bundle is {size:,} bytes; the API limit is '
            f'{MAX_EVIDENCE_BUNDLE_BYTES:,} bytes.'
        )
    value = _convex_call('mutation', 'apiPartners:saveEvidence', {
        'bundle': bundle,
        'jobId': job_id,
        'partnerId': partner_id,
    })
    if not isinstance(value, dict):
        raise RuntimeError('Partner API storage returned an invalid evidence response.')
    return value


def get_api_evidence(principal: ApiPrincipal, job_id: str) -> dict[str, Any] | None:
    value = _convex_call('query', 'apiPartners:getEvidence', {
        'jobId': job_id,
        'now': storage.now_ms(),
        'partnerId': principal.partner_id,
    })
    return value if isinstance(value, dict) else None


def finalize_api_review(job_id: str, status: Literal['complete', 'failed']) -> dict[str, Any]:
    value = _convex_call('mutation', 'apiPartners:finalizeReview', {
        'jobId': job_id,
        'status': status,
    })
    return value if isinstance(value, dict) else {'finalized': False}


def mark_api_review_deleted(principal: ApiPrincipal, job_id: str) -> dict[str, Any]:
    value = _convex_call('mutation', 'apiPartners:markReviewDeleted', {
        'jobId': job_id,
        'partnerId': principal.partner_id,
    })
    if not isinstance(value, dict):
        raise RuntimeError('Partner API storage returned an invalid deletion response.')
    return value


def prune_expired_api_evidence(limit: int = 100) -> int:
    value = _convex_call('mutation', 'apiPartners:pruneExpiredEvidence', {
        'limit': max(1, min(limit, 100)),
        'now': storage.now_ms(),
    })
    return int(value.get('removed') or 0) if isinstance(value, dict) else 0


def reconcile_terminal_api_reviews(limit: int = 100) -> int:
    value = _convex_call('mutation', 'apiPartners:reconcileTerminalReviews', {
        'limit': max(1, min(limit, 100)),
    })
    return int(value.get('finalized') or 0) if isinstance(value, dict) else 0


def api_tick_state() -> dict[str, bool]:
    value = _convex_call('query', 'apiPartners:tickState', {'now': storage.now_ms()})
    return value if isinstance(value, dict) else {}


async def deliver_pending_api_webhooks(limit: int = 5) -> int:
    deliveries = await asyncio.to_thread(
        _convex_call,
        'mutation',
        'apiPartners:claimWebhookDeliveries',
        {'limit': max(1, min(limit, 20)), 'now': storage.now_ms()},
    )
    if not isinstance(deliveries, list) or not deliveries:
        return 0
    completed = 0
    async with httpx.AsyncClient(timeout=15, follow_redirects=False) as client:
        for delivery in deliveries:
            claim_id = str(delivery.get('claim_id') or '')
            delivery_id = str(delivery.get('delivery_id') or '')
            webhook_url = str(delivery.get('webhook_url') or '')
            signing_secret = str(delivery.get('signing_secret') or '')
            payload = delivery.get('payload')
            response_status: int | None = None
            error = ''
            success = False
            try:
                await asyncio.to_thread(_assert_public_webhook_destination, webhook_url)
                body = json.dumps(payload, ensure_ascii=False, separators=(',', ':'), sort_keys=True)
                timestamp = str(int(time.time()))
                signed = f'{timestamp}.{body}'.encode('utf-8')
                signature = hmac.new(
                    signing_secret.encode('utf-8'),
                    signed,
                    hashlib.sha256,
                ).hexdigest()
                response = await client.post(
                    webhook_url,
                    content=body.encode('utf-8'),
                    headers={
                        'content-type': 'application/json',
                        'user-agent': 'Vibe-Check-Webhooks/1.0',
                        'x-vibe-event-id': delivery_id,
                        'x-vibe-signature': f'v1={signature}',
                        'x-vibe-timestamp': timestamp,
                    },
                )
                response_status = response.status_code
                success = 200 <= response.status_code < 300
                if not success:
                    error = f'Webhook returned HTTP {response.status_code}'
            except Exception as exc:
                error = f'{type(exc).__name__}: {str(exc)[:300]}'
            completion_args: dict[str, Any] = {
                'deliveryId': delivery_id,
                'now': storage.now_ms(),
                'success': success,
            }
            if claim_id:
                completion_args['claimId'] = claim_id
            if error:
                completion_args['error'] = error
            if response_status is not None:
                completion_args['responseStatus'] = response_status
            await asyncio.to_thread(
                _convex_call,
                'mutation',
                'apiPartners:completeWebhookDelivery',
                completion_args,
            )
            if success:
                completed += 1
            elif error:
                logger.warning(
                    'Partner webhook delivery failed. delivery_id=%s error_type=%s',
                    delivery_id,
                    error.split(':', 1)[0],
                )
    return completed
