from __future__ import annotations
from enum import Enum
from typing import Literal
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError
from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

from .limits import MAX_BATCH_ITEMS

ResultStatus = Literal['green','yellow','red']
from .verticals import ReviewVertical
EnforcementConsequence = Literal[
    'none',
    'payment_withheld_or_forfeited',
    'campaign_or_account_paused',
    'account_blocked_disabled_or_terminated',
    'partnership_suspended_or_terminated',
]
ReviewSourceKind = Literal['google_drive_file','google_sheet','meta_ads']
ReviewSourceStatus = Literal['linked','not_found','ambiguous','unavailable']
LEGACY_RESULT_STATUSES = {
    'pass': 'green',
    'amber': 'yellow',
    'yellow': 'yellow',
    'orange': 'yellow',
    'needs_review': 'yellow',
    'likely_violation': 'red',
}

def normalize_result_status(value):
    return LEGACY_RESULT_STATUSES.get(value, value)


def normalize_result_counts(value):
    if not isinstance(value, dict):
        return value
    normalized={}
    for status,count in value.items():
        canonical=normalize_result_status(status)
        normalized[canonical]=normalized.get(canonical, 0) + count
    return normalized

class JobStatus(str, Enum):
    queued='queued'; downloading_from_drive='downloading_from_drive'; processing_video='processing_video'; processing_image='processing_image'; extracting_audio='extracting_audio'; extracting_frames='extracting_frames'; running_ocr='running_ocr'; analyzing_visuals='analyzing_visuals'; preparing_transcript='preparing_transcript'; reviewing_with_llm='reviewing_with_llm'; complete='complete'; failed='failed'

class OfferOverride(BaseModel):
    override_id: str = Field(min_length=1, max_length=80)
    title: str = Field(min_length=1, max_length=160)
    guidance: str = Field(min_length=1, max_length=10_000)
    rationale: str = Field(default='', max_length=5_000)
    enabled: bool = True

class AppliedOverride(BaseModel):
    override_id: str
    title: str = ''
    disposition: Literal['accepted','partial','uncertain'] = 'uncertain'
    rationale: str = ''


class AppliedPolicyOverride(BaseModel):
    override_id: str
    title: str = ''
    source: Literal['audio','onscreen_text','visual','ad_copy','policy'] = 'policy'
    evidence: str = ''
    rationale: str = ''

class OfferVerticalPolicy(BaseModel):
    category_id: str | None = None
    offer_name: str | None = None
    vertical_id: str
    name: str
    enabled: bool
    include_default: bool
    official_guidelines: str = Field(max_length=200_000)
    internal_overrides: list[OfferOverride] = Field(default_factory=list)
    version: int = Field(ge=0)


class OfferProfile(BaseModel):
    offer_id: str = Field(min_length=1, max_length=80)
    display_name: str = Field(min_length=1, max_length=160)
    official_guidelines: str = Field(default='', max_length=200_000)
    internal_overrides: list[OfferOverride] = Field(default_factory=list)
    enabled: bool = True
    is_default: bool = False
    version: int = Field(default=1, ge=1)
    created_at: int | None = None
    updated_at: int | None = None
    review_category: str | None = None
    # Present only on review snapshots, never on the editable shared profile.
    vertical_policies: list[OfferVerticalPolicy] | None = None
    vertical_policy_version: int | None = None
    vertical_policy_name: str | None = None
    vertical_uses_default: bool = True

    @model_validator(mode='after')
    def validate_availability(self):
        if self.enabled and not self.official_guidelines.strip():
            raise ValueError('Enabled offers must include official guidelines.')
        if self.is_default and not self.enabled:
            raise ValueError('The default offer must be enabled.')
        return self

    @property
    def configured(self) -> bool:
        return bool(self.official_guidelines.strip())

class OfferProfileInput(BaseModel):
    display_name: str = Field(min_length=1, max_length=160)
    official_guidelines: str = Field(default='', max_length=200_000)
    internal_overrides: list[OfferOverride] = Field(default_factory=list)
    enabled: bool = True
    is_default: bool = False

    @model_validator(mode='after')
    def validate_availability(self):
        if self.enabled and not self.official_guidelines.strip():
            raise ValueError('Enabled offers must include official guidelines.')
        if self.is_default and not self.enabled:
            raise ValueError('The default offer must be enabled.')
        return self

class OfferProfileList(BaseModel):
    offers: list[OfferProfile] = Field(default_factory=list)

class Finding(BaseModel):
    severity: Literal['low','medium','high']
    source: Literal['audio','onscreen_text','visual','ad_copy','policy']
    timestamp_start: str | None = None
    timestamp_end: str | None = None
    evidence: str
    policy_reason: str
    suggested_fix: str
    confidence: Literal['low','medium','high']
    enforcement_consequence: EnforcementConsequence = 'none'
    consequence_policy_basis: str = ''
    controlling_internal_rule_id: str | None = None
    internal_override: AppliedOverride | None = None

class SafeRewrite(BaseModel):
    ad_copy: str = ''
    onscreen_text: list[str] = Field(default_factory=list)

class SourceResult(BaseModel):
    status: ResultStatus
    summary: str = ''

    @field_validator('status', mode='before')
    @classmethod
    def normalize_legacy_status(cls, value):
        return normalize_result_status(value)

class SourceResults(BaseModel):
    creative: SourceResult | None = None
    ad_copy: SourceResult | None = None


class StrictLLMModel(BaseModel):
    model_config = ConfigDict(extra='forbid')


class IssueBasis(StrictLLMModel):
    category: Literal['public_figure', 'government_angle', 'profanity', 'monthly_minimum', 'discount_maximum', 'average_expenditure', 'actor_label', 'other']
    subject: str = Field(max_length=160)


class LLMFinding(IssueBasis):
    severity: Literal['low','medium','high']
    source: Literal['audio','onscreen_text','visual','ad_copy','policy']
    timestamp_start: str | None
    timestamp_end: str | None
    evidence: str = Field(min_length=1, max_length=1_500)
    policy_reason: str = Field(min_length=1, max_length=1_500)
    suggested_fix: str = Field(min_length=1, max_length=1_500)
    confidence: Literal['low','medium','high']
    enforcement_consequence: EnforcementConsequence
    consequence_policy_basis: str = Field(max_length=1_500)
    controlling_internal_rule_id: str | None


class LLMSafeRewrite(StrictLLMModel):
    ad_copy: str = Field(max_length=5_000)
    onscreen_text: list[str] = Field(max_length=25)


class LLMSourceResult(StrictLLMModel):
    status: ResultStatus
    summary: str = Field(min_length=1, max_length=1_500)


class LLMSourceResults(StrictLLMModel):
    creative: LLMSourceResult | None
    ad_copy: LLMSourceResult | None


class LLMAppliedPolicyOverride(StrictLLMModel):
    override_id: str = Field(min_length=1, max_length=80)
    title: str = Field(min_length=1, max_length=160)
    source: Literal['audio','onscreen_text','visual','ad_copy','policy']
    evidence: str = Field(min_length=1, max_length=1_500)
    rationale: str = Field(min_length=1, max_length=1_500)


class LLMComplianceResult(StrictLLMModel):
    overall_status: ResultStatus
    summary: str = Field(min_length=1, max_length=1_500)
    source_results: LLMSourceResults
    findings: list[LLMFinding] = Field(max_length=25)
    applied_overrides: list[LLMAppliedPolicyOverride] = Field(max_length=25)
    safe_rewrite: LLMSafeRewrite
    limitations: list[str] = Field(max_length=25)


class LandingPageSnapshot(BaseModel):
    url: str
    destination: str
    captured_at: str
    images_found: int
    images_read: int
    complete: bool


class OfferComplianceResult(BaseModel):
    landing_page: LandingPageSnapshot | None = None
    offer_id: str = 'acp'
    offer_name: str = 'ACP'
    guideline_version: int | None = None
    vertical_policy_version: int | None = None
    vertical_policy_name: str | None = None
    learning_version: int = 0
    applied_learning: list[str] = Field(default_factory=list)
    overall_status: ResultStatus
    summary: str
    source_results: SourceResults = Field(default_factory=SourceResults)
    findings: list[Finding] = Field(default_factory=list)
    recommendations: list[str] = Field(default_factory=list)
    applied_overrides: list[AppliedPolicyOverride] = Field(default_factory=list)
    safe_rewrite: SafeRewrite = Field(default_factory=SafeRewrite)
    limitations: list[str] = Field(default_factory=list)
    policy_sources: list[str] = Field(default_factory=list)
    internal_disposition: Literal[
        'clear',
        'accepted_with_override',
        'action_required',
        'human_review',
    ] = 'clear'

    @field_validator('overall_status', mode='before')
    @classmethod
    def normalize_legacy_status(cls, value):
        return normalize_result_status(value)


class OfferOutcome(BaseModel):
    offer_id: str
    offer_name: str
    evaluation_state: Literal['evaluated', 'disabled', 'missing_guidelines']
    overall_status: ResultStatus | None = None
    creative_result: ResultStatus | None = None
    ad_copy_result: ResultStatus | None = None
    with_override: bool = False
    automated_status: ResultStatus | None = None
    effective_status: ResultStatus | None = None
    client_decision: Literal['approved','disapproved'] | None = None
    client_decided_at: int | None = None
    client_feedback_note: str | None = None
    client_feedback_reason: str | None = None
    message: str = ''

    @field_validator(
        'overall_status',
        'creative_result',
        'ad_copy_result',
        'automated_status',
        'effective_status',
        mode='before',
    )
    @classmethod
    def normalize_legacy_status(cls, value):
        return normalize_result_status(value) if value is not None else None

class ComplianceReport(OfferComplianceResult):
    schema_version: int = 1
    primary_offer_id: str | None = None
    offer_results: list[OfferComplianceResult] = Field(default_factory=list)
    offer_outcomes: list[OfferOutcome] = Field(default_factory=list)
    client_decisions: list[dict] = Field(default_factory=list)

class JobRecord(BaseModel):
    job_id: str
    overall_status: ResultStatus | None = None

    @field_validator('overall_status', mode='before')
    @classmethod
    def normalize_overall_status(cls, value):
        return normalize_result_status(value) if value is not None else None

    file_name: str = ''
    file_size: int | None = None
    status: JobStatus = JobStatus.queued
    progress: int = 0
    message: str = ''
    report_ready: bool = False
    has_creative: bool = True
    has_ad_copy: bool = True
    batch_id: str | None = None
    batch_item_id: str | None = None
    offer_ids: list[str] = Field(default_factory=lambda: ['acp'])
    primary_offer_id: str = 'acp'
    released_offer_ids: list[str] | None = None
    released_at: int | None = None
    source_kind: ReviewSourceKind | None = None
    source_status: ReviewSourceStatus | None = None
    source_url: str | None = None
    source_file_id: str | None = None
    source_message: str = ''
    source_checked_at: int | None = None
    created_at: int | None = None
    updated_at: int | None = None
    vertical: ReviewVertical = 'auto-insurance'

    def with_source(self, source: ReviewSource) -> JobRecord:
        return self.model_copy(update={
            'source_kind': source.kind,
            'source_status': source.status,
            'source_url': source.url,
            'source_file_id': source.file_id,
            'source_message': source.message,
            'source_checked_at': source.checked_at,
        })


class ReviewSource(BaseModel):
    kind: ReviewSourceKind | None = None
    status: ReviewSourceStatus
    url: str | None = None
    file_id: str | None = None
    label: str
    message: str
    checked_at: int

class ReviewSources(BaseModel):
    sources: list[ReviewSource] = Field(default_factory=list)

class ReviewHistoryItem(JobRecord):
    history_source: str | None = None
    creative_result: ResultStatus | None = None
    ad_copy_result: ResultStatus | None = None
    offer_outcomes: list[OfferOutcome] = Field(default_factory=list)

    @field_validator('creative_result', 'ad_copy_result', mode='before')
    @classmethod
    def normalize_legacy_status(cls, value):
        return normalize_result_status(value) if value is not None else None

class ReviewHistoryPage(BaseModel):
    reviews: list[ReviewHistoryItem] = Field(default_factory=list)
    next_cursor: str | None = None
    has_more: bool = False

class ReviewTarget(BaseModel):
    model_config = ConfigDict(extra='forbid')
    client_id: str | None = Field(None, pattern=r'^[a-z0-9][a-z0-9_-]{0,79}$')
    id: str = Field(min_length=1, max_length=160)
    batch_id: str | None = Field(None, pattern='^[0-9a-f]{32}$')
    batch_item_id: str | None = Field(None, pattern='^[0-9a-f]{32}$')


class ReviewRequestMeta(BaseModel):
    # Random per uploaded creative. Never accepted as a client-supplied cache key.
    comparison_group: str | None = None
    copy_kind: Literal['ad_copy', 'headline'] = 'ad_copy'
    landing_page_url: str = ''
    ad_copy: str = ''
    policy_text: str = ''
    notes: str = ''
    manual_transcript: str = ''
    model: str | None = None
    frame_interval_seconds: float = 1.0
    scene_detection: bool = False
    batch_id: str | None = None
    batch_item_id: str | None = None
    vertical: ReviewVertical | None = None
    offer_profiles: list[OfferProfile] = Field(default_factory=list)
    offer_outcomes: list[OfferOutcome] = Field(default_factory=list)
    automation_id: str | None = None
    automation_run_id: str | None = None
    automation_file_id: str | None = None
    automation_file_modified_time: str = ''
    vertical_policy_version: int | None = None
    vertical_policy_name: str | None = None
    vertical_uses_default: bool = True
    publisher_id: str | None = None
    api_partner_id: str | None = None
    api_key_id: str | None = None
    api_external_id: str = ''
    live_scan_kind: Literal['creative','copy'] | None = None
    live_scan_key: str = ''
    live_scan_creative_name: str = ''
    live_scan_account_id: str = ''
    live_scan_account_name: str = ''
    live_scan_observation_date: str = ''

    @property
    def has_ad_copy(self) -> bool:
        return bool(self.ad_copy.strip() or self.landing_page_url)

    @property
    def has_batch(self) -> bool:
        return bool(self.batch_id and self.batch_item_id)

    @property
    def offer_ids(self) -> list[str]:
        return [profile.offer_id for profile in self.offer_profiles] or ['acp']

    @property
    def primary_offer_id(self) -> str:
        return self.offer_ids[0]


class LiveScanAd(BaseModel):
    ad_id: str = Field(min_length=1, max_length=256)
    creative_name: str = Field(min_length=1, max_length=300)
    primary_texts: list[str] = Field(default_factory=list, max_length=25)
    delivery_status: str = Field(default='active', max_length=80)
    campaign_name: str = Field(default='', max_length=300)
    ad_set_name: str = Field(default='', max_length=300)
    media_url: str | None = Field(default=None, max_length=4_000)
    media_type: Literal['video','image','unknown'] = 'unknown'
    media_file_name: str = Field(default='', max_length=300)
    is_live: bool = True

    @field_validator('primary_texts')
    @classmethod
    def validate_primary_texts(cls, values):
        normalized=[]
        for value in values:
            text=' '.join(str(value).split()).strip()
            if not text or text in normalized:
                continue
            if len(text) > 5_000:
                raise ValueError('Primary text must be 5,000 characters or fewer.')
            normalized.append(text)
        return normalized


class LiveScanObservation(BaseModel):
    account_id: str = Field(min_length=1, max_length=256)
    account_name: str = Field(min_length=1, max_length=300)
    observation_date: str = Field(pattern=r'^\d{4}-\d{2}-\d{2}$')
    observed_at: int = Field(gt=0)
    source_url: str | None = Field(default=None, max_length=4_000)
    ads: list[LiveScanAd] = Field(default_factory=list, max_length=500)


class LiveScanMediaRequest(BaseModel):
    creative_key: str
    creative_name: str
    job_id: str
    media_type: Literal['video','image','unknown'] = 'unknown'
    media_url: str | None = None


class LiveScanIngestResult(BaseModel):
    account_id: str
    observation_date: str
    observed_at: int
    live_ads: int
    unique_creatives: int
    unique_primary_texts: int
    queued_copy_jobs: int
    media_requests: list[LiveScanMediaRequest] = Field(default_factory=list)


class LiveReviewState(BaseModel):
    job_id: str | None = None
    message: str = ''
    progress: int = 0
    result: ResultStatus | None = None
    status: str

    @field_validator('result', mode='before')
    @classmethod
    def normalize_legacy_status(cls, value):
        return normalize_result_status(value) if value is not None else None


class LiveScanCopyFinding(BaseModel):
    ad_count: int
    ad_ids: list[str] = Field(default_factory=list)
    copy_key: str
    first_observed_at: int
    last_observed_at: int
    primary_text: str
    review: LiveReviewState


class LiveScanCreativeFinding(BaseModel):
    ad_count: int
    ad_ids: list[str] = Field(default_factory=list)
    ad_set_names: list[str] = Field(default_factory=list)
    campaign_names: list[str] = Field(default_factory=list)
    copies: list[LiveScanCopyFinding] = Field(default_factory=list)
    creative_key: str
    creative_name: str
    delivery_statuses: list[str] = Field(default_factory=list)
    first_observed_at: int
    last_observed_at: int
    review: LiveReviewState


class LiveScanAccount(BaseModel):
    account_id: str
    account_name: str
    creatives: list[LiveScanCreativeFinding] = Field(default_factory=list)
    first_observed_at: int
    last_observed_at: int
    live_ad_count: int
    scan_count: int
    source_url: str | None = None


class LiveScanTotals(BaseModel):
    accounts_observed: int = 0
    copy_variants: int = 0
    live_ads: int = 0
    outcomes: dict[ResultStatus, int] = Field(default_factory=dict)
    pending: int = 0
    unique_creatives: int = 0

    @field_validator('outcomes', mode='before')
    @classmethod
    def normalize_legacy_outcomes(cls, value):
        return normalize_result_counts(value)


class LiveScanDay(BaseModel):
    accounts: list[LiveScanAccount] = Field(default_factory=list)
    observation_date: str
    totals: LiveScanTotals

class DriveCreativeFile(BaseModel):
    file_id: str
    name: str
    mime_type: str
    size: int | None = None
    modified_time: str | None = None
    web_view_link: str

class DriveBrowserItem(DriveCreativeFile):
    kind: Literal['folder','creative']
    selectable: bool = True
    disabled_reason: str | None = None

class DriveFolder(BaseModel):
    folder_id: str
    name: str
    web_view_link: str

class DriveOption(BaseModel):
    drive_id: str
    name: str

class DriveOptionList(BaseModel):
    default_drive_id: str = 'default'
    options: list[DriveOption] = Field(default_factory=list)

class DriveBrowserList(BaseModel):
    current_folder: DriveFolder
    items: list[DriveBrowserItem] = Field(default_factory=list)
    max_selection: int = MAX_BATCH_ITEMS

class ResolveDriveSelection(BaseModel):
    drive_id: str = Field(default='default', min_length=1, max_length=100)
    folder_ids: list[str] = Field(default_factory=list, max_length=MAX_BATCH_ITEMS)
    file_ids: list[str] = Field(default_factory=list, max_length=MAX_BATCH_ITEMS)

class DriveSelectionResult(BaseModel):
    files: list[DriveCreativeFile] = Field(default_factory=list)
    max_selection: int = MAX_BATCH_ITEMS

class DriveCreativeList(BaseModel):
    files: list[DriveCreativeFile] = Field(default_factory=list)

class CreateDriveReview(BaseModel):
    offer_checks: list[ReviewTarget] | None = Field(None, min_length=2, max_length=10)
    drive_id: str = Field(default='default', min_length=1, max_length=100)
    file_id: str = Field(min_length=1, max_length=512)
    ad_copy: str = ''
    policy_text: str = ''
    notes: str = ''
    manual_transcript: str = ''
    model: str | None = None
    frame_interval_seconds: float = Field(default=1.0, ge=0.5, le=60)
    scene_detection: bool = False
    batch_id: str | None = None
    batch_item_id: str | None = None
    offer_ids: list[str] | None = Field(default=None, max_length=10)
    vertical: ReviewVertical = 'auto-insurance'

class ReviewOutcomeCounts(BaseModel):
    green: int = 0
    yellow: int = 0
    red: int = 0

    @model_validator(mode='before')
    @classmethod
    def normalize_legacy_outcomes(cls, value):
        return normalize_result_counts(value)

class ReviewStats(BaseModel):
    offer_id: str = 'acp'
    offer_ids: list[str] = Field(default_factory=lambda: ['acp'])
    total_reviews: int = 0
    completed_reviews: int = 0
    creative_reviews: int = 0
    copy_only_reviews: int = 0
    in_progress_reviews: int = 0
    failed_reviews: int = 0
    accepted_overrides: int = 0
    client_overrides: int = 0
    vertical: ReviewVertical | Literal['all'] = 'all'
    outcomes: ReviewOutcomeCounts = Field(default_factory=ReviewOutcomeCounts)

class DeletedReview(BaseModel):
    job_id: str
    deleted_at: int

class CreateBatchItem(BaseModel):
    item_id: str
    file_name: str
    media_kind: Literal['video','image','copy_only']
    drive_id: str | None = Field(default=None, max_length=100)
    drive_file_id: str | None = Field(default=None, max_length=512)
    vertical: ReviewVertical | None = None


class BatchReviewContext(BaseModel):
    drive_id: str | None = Field(default=None, max_length=100)
    ad_copy: str = ''
    policy_text: str = ''
    notes: str = ''
    manual_transcript: str = ''
    model: str | None = None
    frame_interval_seconds: float = Field(default=1.0, ge=0.5, le=60)
    scene_detection: bool = False
    offer_ids: list[str] = Field(default_factory=list, max_length=10)


class RetryBatchItem(BaseModel):
    drive_id: str | None = Field(default=None, max_length=100)
    file_id: str | None = Field(default=None, max_length=512)
    ad_copy: str = ''
    policy_text: str = ''
    notes: str = ''
    manual_transcript: str = ''
    model: str | None = None
    frame_interval_seconds: float = Field(default=1.0, ge=0.5, le=60)
    scene_detection: bool = False

class CreateReviewBatch(BaseModel):
    batch_id: str
    offer_ids: list[str] = Field(default_factory=list, max_length=10)
    source_label: str | None = Field(default=None, max_length=500)
    review_context: BatchReviewContext | None = None
    items: list[CreateBatchItem]

class BatchFailure(BaseModel):
    message: str = 'Upload failed before the review could start.'

class ReviewBatchItem(CreateBatchItem):
    status: str = 'pending'
    has_releases: bool | None = None
    job_id: str | None = None
    result: ResultStatus | None = None
    offer_outcomes: list[OfferOutcome] = Field(default_factory=list)
    message: str = ''

    @field_validator('result', mode='before')
    @classmethod
    def normalize_legacy_status(cls, value):
        return normalize_result_status(value) if value is not None else None

class ReviewBatch(BaseModel):
    batch_id: str
    created_at: int
    updated_at: int
    expected_count: int
    source_label: str | None = None
    review_context: BatchReviewContext | None = None
    items: list[ReviewBatchItem]
    notification_claim_id: str | None = None
    notification_status: str = 'pending'


class ClientReviewDecisionInput(BaseModel):
    feedback_scope: Literal['similar_creatives', 'this_creative'] | None = None
    finding_index: int | None = Field(default=None, ge=0, le=24)
    decision: Literal['pending', 'approved', 'disapproved']
    feedback_reason: Literal[
        'false_positive',
        'confirmed_issue',
        'missed_policy_issue',
        'partner_preference',
        'one_off_exception',
        'business_decision',
    ] | None = None
    feedback_note: str = Field(default='', max_length=1_000)


class ReviewAutomationInput(BaseModel):
    name: str = Field(min_length=1, max_length=160)
    enabled: bool = False
    folder_id: str = Field(min_length=1, max_length=512)
    file_name_pattern: str = Field(default='*', min_length=1, max_length=200)
    time_of_day: str = Field(pattern=r'^(?:[01]\d|2[0-3]):[0-5]\d$')
    timezone: str = Field(default='America/Toronto', min_length=1, max_length=100)
    days_of_week: list[int] = Field(default_factory=lambda:list(range(7)), min_length=1, max_length=7)
    include_subfolders: bool = True

    @field_validator('timezone')
    @classmethod
    def validate_timezone(cls, value):
        try:
            ZoneInfo(value)
        except ZoneInfoNotFoundError:
            raise ValueError('Choose a valid IANA timezone.') from None
        return value

    @field_validator('days_of_week')
    @classmethod
    def validate_days_of_week(cls, value):
        if any(day < 0 or day > 6 for day in value):
            raise ValueError('Schedule days must be between Monday (0) and Sunday (6).')
        return sorted(set(value))


class ReviewAutomation(ReviewAutomationInput):
    automation_id: str
    created_at: int
    updated_at: int
    last_run_at: int | None = None
    last_run_status: str | None = None
    last_run_message: str = ''
    last_batch_id: str | None = None
    last_scheduled_for: str | None = None


class ReviewAutomationList(BaseModel):
    automations: list[ReviewAutomation] = Field(default_factory=list)


class AutomationRunResult(BaseModel):
    automation: ReviewAutomation
    status: str
    message: str
    matched_count: int = 0
    queued_count: int = 0
    batch_id: str | None = None
    job_ids: list[str] = Field(default_factory=list)
