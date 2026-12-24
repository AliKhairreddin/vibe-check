from io import BytesIO

import httpx
import pytest
from PIL import Image

from app.review_pipeline import jobs, landing_pages, verification
from app.review_pipeline.models import ComplianceReport, Finding, OfferProfile
from app.review_pipeline.policy_seeds import seeded_offer_inputs
from app.review_pipeline.review_standards import review_criteria, treatment
from test_review_standards import issue, parse


@pytest.fixture
def anyio_backend():
    return 'asyncio'


@pytest.fixture
def profile():
    return OfferProfile(offer_id='acp', **seeded_offer_inputs()['acp'].model_dump())


def headline(profile, text):
    return {
        'media_type': 'copy_only', 'copy_kind': 'headline', 'submitted_ad_copy': {'text': text},
        'review_criteria': review_criteria('acp', 'auto-insurance',
            [rule.model_dump() for rule in profile.internal_overrides], profile.official_guidelines),
    }


@pytest.mark.parametrize('url', [
    'http://example.org/test', 'https://127.0.0.1', 'https://[::1]', 'https://user:secret@example.org',
    'https://10.0.0.1', 'https://169.254.169.254', 'https://api.internal/', 'file:///tmp/test',
    'https://example.org:1234/test', 'https://[::ffff:127.0.0.1]', 'https://localhost/',
    'https://example.org/test path', 'https://example.org/' + 'z' * 4100,
])
def test_page_requires_public_https(url):
    with pytest.raises(ValueError):
        landing_pages.page_url(url)


@pytest.mark.anyio
async def test_redirect_and_images_use_only_validated_addresses(monkeypatch, tmp_path):
    real_client = httpx.AsyncClient
    buffer = BytesIO()
    Image.new('RGB', (200, 140)).save(buffer, 'PNG')
    seen = []

    async def resolve(host):
        assert host == 'landing.example.org'
        return '93.184.216.34'

    def respond(req):
        assert req.url.host == '93.184.216.34'
        assert req.headers['host'] == req.extensions['sni_hostname'] == 'landing.example.org'
        seen.append(req.url.path)
        if req.url.path == '/start':
            return httpx.Response(302, headers={'Location': '/offer?test=123'})
        if req.url.path == '/bad':
            return httpx.Response(302, headers={'Location': 'https://127.0.0.1/'})
        if req.url.path == '/photo':
            return httpx.Response(200, content=buffer.getvalue(), headers={'content-type': 'image/png'})
        return httpx.Response(200, headers={'content-type': 'text/html'}, text="""
          <head><title>ignored</title></head><h1>Compare quotes</h1><p>Compare coverage in your area today.</p>
          <script>ignored()</script><div hidden><span>ignored</span></div><button>Compare now</button>
          <img src="/photo"><img src="/photo#twice"><img src="https://localhost/invalid">
          <footer>Actual savings depend on your policy and your driving record.</footer>""")

    monkeypatch.setattr(landing_pages, '_pinned_address', resolve)
    monkeypatch.setattr(httpx, 'AsyncClient', lambda **kw: real_client(transport=httpx.MockTransport(respond), **kw))
    text, frames, page = await landing_pages.capture_page('https://landing.example.org/start?token=x', tmp_path)
    assert '[Headline] Compare quotes' in text and '[Button] Compare now' in text and 'ignored' not in text
    assert '[Footer]' in text and seen == ['/start', '/offer', '/photo']
    assert page['url'].endswith('/start') and page['destination'].endswith('/offer')
    assert len(frames) == page['images_read'] == 1 and page['images_found'] == 2 and not page['complete']
    with Image.open(tmp_path / frames[0]['filename']) as image:
        assert image.format == 'JPEG'
    with pytest.raises(ValueError):
        await landing_pages.capture_page('https://landing.example.org/bad', tmp_path)
    assert seen[-1] == '/bad'


@pytest.mark.parametrize('value', ['<script>render()</script>', 'Checking your browser ' + 'a' * 100, 'a' * 30001])
def test_incomplete_documents_do_not_produce_clear_results(value):
    with pytest.raises(ValueError):
        landing_pages._Page().extract(value)


def test_landing_page_cannot_be_verified_with_missing_images():
    evidence = {'media_type': 'landing_page', 'submitted_ad_copy': {'text': 'Read the terms.'},
                'landing_page': {'images_found': 1, 'complete': True}}
    job = {'evidence': evidence, 'frames': []}
    with pytest.raises(verification.Incomplete):
        verification.validate_evidence(job)
    job['frames'].append({})
    verification.validate_evidence(job)
    evidence['landing_page']['complete'] = False
    with pytest.raises(verification.Incomplete):
        verification.validate_evidence(job)


def test_savings_are_not_premiums_and_source_reminders_are_field_specific(profile):
    evidence = headline(profile, 'Auto-renewal may cost drivers $370 a year on average.')
    rate = issue('average_expenditure', source='ad_copy')
    cite = issue('other', source='ad_copy', policy_reason='Rule 22 requires a source for savings.')
    result = parse(rate, cite, **evidence)
    assert result.overall_status == 'green' and not result.findings
    assert 'source' in result.recommendations[0]
    assert parse(cite, **{**evidence, 'copy_kind': 'ad_copy'}).overall_status == 'yellow'
    assert parse(cite, **{**evidence, 'media_type': 'landing_page'}).overall_status == 'yellow'
    assert parse(rate, **headline(profile, 'Save $350 with a $29 monthly premium.')).overall_status == 'yellow'
    profile.official_guidelines += '\nSavings figures require an inline citation.'
    changed = headline(profile, 'Save $300')
    assert parse(rate, cite, **changed).overall_status == 'yellow'


def test_ordinary_calls_to_action_and_location_tokens_do_not_bypass_real_restrictions(profile):
    data = headline(profile, 'Check ${City:CapitalizationType}$ quotes in 2 minutes')
    assert treatment('other', '', 'high', 'deadline', 'Deadline prohibited', data, data['review_criteria']) == 'keep'
    assert parse(issue('average_expenditure'), **data).overall_status == 'green'
    assert parse(**headline(profile, 'Drivers over 55 may save in {State}')).overall_status == 'yellow'
    page = {**headline(profile, 'Compare rates. Terms include a refund.'), 'media_type': 'landing_page'}
    assert parse(**page).overall_status == 'yellow'


@pytest.mark.anyio
@pytest.mark.parametrize('verdict', ['yellow', 'green', 'timeout'])
async def test_replacement_is_checked_once_and_withheld_on_failure(profile, verdict, monkeypatch):
    original = headline(profile, 'Risky text in {State}')
    candidate = 'Compare quotes in {State}'
    calls = []

    async def review(data, model):
        calls.append(data)
        if verdict == 'timeout':
            raise TimeoutError
        return ComplianceReport(overall_status=verdict, summary='Review complete.',
                                source_results={'ad_copy': {'status': verdict}})

    monkeypatch.setattr(jobs, 'review_with_openrouter', review)
    result = ComplianceReport(overall_status='yellow', summary='Edit needed',
        findings=[Finding.model_validate(issue('other', source='ad_copy', suggested_fix=candidate))],
        safe_rewrite={'ad_copy': candidate})
    await jobs._check_copy_rewrite(result, original, profile, {}, None)
    assert len(calls) == 1 and calls[0]['submitted_ad_copy']['text'] == candidate
    assert original['submitted_ad_copy']['text'] == 'Risky text in {State}'
    assert (result.safe_rewrite.ad_copy == candidate) == (verdict == 'green')
    assert (result.findings[0].suggested_fix == candidate) == (verdict == 'green')
    assert result.overall_status == 'yellow'


def test_page_metrics_are_compared_with_disclosure_and_headline_reminder_does_not_need_model_issue(profile):
    data = headline(profile, 'Save $340 a year on average')
    assert parse(**data).recommendations
    data['media_type'] = 'landing_page'
    data['submitted_ad_copy']['text'] += '\nSource survey found median annual savings of $340.'
    report = parse(**data)
    assert report.overall_status == 'yellow'
    assert 'median annual savings of $340' in report.findings[0].evidence
    data['submitted_ad_copy']['text'] = 'Save $400 a year on average. Separate study found median annual savings of $340.'
    assert not parse(**data).findings


def test_landing_page_disclosure_covers_image_figures_only_when_matched(profile):
    data = headline(profile, '• Consumer survey: 21% of respondents saved over $250.')
    data['media_type'] = 'landing_page'
    concern = issue('other', source='onscreen_text', evidence='Infographic displays 21% and $250 without a citation.',
                    policy_reason='Rule 22 requires a source for all savings figures.')
    assert not parse(concern, **data).findings
    assert parse({**concern, 'policy_reason': 'Rule 22. Source contradicts the stated discount.'}, **data).findings
    data['submitted_ad_copy']['text'] = '• Savings study: 21% saved over $2500.'
    assert parse(concern, **data).findings
    data['submitted_ad_copy']['text'] = 'Save $250 or 21% with no purchase.'
    assert parse(concern, **data).findings


@pytest.mark.anyio
async def test_inline_example_cannot_bypass_the_rewrite_check(profile):
    result = ComplianceReport(overall_status='yellow', summary='Edit needed',
        findings=[Finding.model_validate(issue('other', source='ad_copy',
            suggested_fix="Remove the comparison. Use wording like 'Get a guaranteed quote'."))])
    await jobs._check_copy_rewrite(result, headline(profile, 'Compare plans'), profile, {}, None)
    assert 'guaranteed quote' not in result.findings[0].suggested_fix


def test_landing_page_matches_the_quoted_savings_in_context(profile):
    data = headline(profile, 'Drivers are pocketing an average of $360. That is $30 a month back in your budget. Plans cost $70.')
    data['media_type'] = 'landing_page'
    concern = issue('average_expenditure', evidence='Mentions $360 and $30 per month.', source='ad_copy')
    assert not parse(concern, **data).findings
    assert parse({**concern, 'evidence': 'Plans cost $70.'}, **data).findings
    assert parse({**concern, 'category': 'other'}, **data).findings
    data['submitted_ad_copy']['text'] += ' Premiums start at $30 a month.'
    assert parse(concern, **data).findings
