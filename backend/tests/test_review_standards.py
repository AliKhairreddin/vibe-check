"""New report calibration uses the SAME evidence and limits on both passes."""
import json

import httpx
import pytest

from app.review_pipeline import llm, verification
from app.review_pipeline.enforcement import GLOBAL_ENFORCEMENT_RULE_ID, GLOBAL_ENFORCEMENT_SEVERE_BASIS
from app.review_pipeline.review_standards import review_criteria
from test_automatic_approvals import job
from test_legacy_vertical_assignment import frozen_profile, policies
from test_pipeline import strict_report_payload
from app.review_pipeline.vertical_policy import compose_policy
from app.review_pipeline.guidelines import build_internal_override_context


@pytest.fixture
def anyio_backend():
    return 'asyncio'


TEAM = """Team Compliance Rules, Edge Cases & Exceptions
Rule #5 (Average expenditure): Missing Average expenditure $106.5/mo does NOT cause a rejection.
Rule #7 (Spokesperson): Missing Actor portrayal does NOT cause a rejection."""


def issue(category, subject='', **extra):
    return dict({
        'category': category, 'subject': subject, 'severity': 'medium', 'confidence': 'high',
        'source': 'visual', 'timestamp_start': None, 'timestamp_end': None, 'evidence': 'Test evidence',
        'policy_reason': 'The applicable policy requires this edit.', 'suggested_fix': 'Optional fix.',
        'controlling_internal_rule_id': None, 'enforcement_consequence': 'none', 'consequence_policy_basis': '',
    }, **extra)


def parse(*items, **extra):
    payload = strict_report_payload(overall_status='red', findings=items)
    payload['source_results']['creative'] = {'status': 'red', 'summary': 'Unsupported issue'}
    payload['safe_rewrite']['ad_copy'] = 'Remove the guessed celebrity.'
    return llm.parse_strict_report_json(json.dumps(payload), {
        'media_type': 'video', 'review_criteria': review_criteria('kissterra', 'auto-insurance', [
            {'guidance': TEAM}, {'guidance': 'The auto-rate floor is $19/month. Discounts up to 80%.'},
            {'override_id': GLOBAL_ENFORCEMENT_RULE_ID, 'guidance': GLOBAL_ENFORCEMENT_SEVERE_BASIS},
        ]), **extra,
    })


def test_saved_vertical_bounds_apply_only_to_matching_offers():
    expected = {'kissterra': ('19', None, '80'), 'smart-financial': ('39', '31', '50'),
                'lead-economy': ('31', None, '60')}
    for plan in policies():
        base = frozen_profile(plan)
        for v in base.vertical_policies:
            if not v.enabled:
                continue
            rules = build_internal_override_context(compose_policy(base, v))
            criteria = review_criteria(base.offer_id, v.vertical_id, rules)
            auto, home, ceiling = expected[base.offer_id]
            assert criteria.get('monthly_minimum') == (auto if v.vertical_id == 'auto-insurance' else home)
            assert criteria['discount_maximum'] == ceiling
            assert 'red_categories' in criteria
    assert review_criteria('kissterra', None, [{'guidance': TEAM, 'enabled': False}]) == {}
    assert review_criteria('other', None, [{'guidance': TEAM}]) == {}


@pytest.mark.parametrize('category,value,expected', [
    ('monthly_minimum', '21', 'green'), ('monthly_minimum', '19.00', 'green'),
    ('monthly_minimum', '18.99', 'yellow'), ('discount_maximum', '80', 'green'),
    ('discount_maximum', '80.01', 'yellow'),
])
def test_inclusive_limits(category, value, expected):
    report = parse(issue(category, value, evidence=value))
    assert report.overall_status == report.source_results.creative.status == expected
    assert len(report.findings) == int(expected == 'yellow')


def test_exception_is_advice_and_does_not_hide_a_real_separate_issue():
    rate = issue('monthly_minimum', '21', evidence='$21/month')
    advice = issue('average_expenditure', suggested_fix='Include the average expenditure.')
    actor = issue('actor_label', suggested_fix='Consider an actor label.')
    advisory = parse(rate, advice, actor, actor)
    assert advisory.overall_status == 'green'
    assert advisory.findings == []
    assert advisory.recommendations == [
        'Consider adding the current average expenditure alongside the monthly rate.', actor['suggested_fix']]
    assert parse(actor, media_type='image').overall_status == 'yellow'
    assert parse(actor, review_criteria={}).overall_status == 'yellow'
    mixed = parse(rate, advice, issue('other', source='ad_copy', evidence='A separate unqualified price.'))
    assert mixed.overall_status == 'yellow'
    assert mixed.source_results.creative.status == 'green'
    assert len(mixed.findings) == 1 and mixed.findings[0].source == 'ad_copy'


def test_identity_needs_direct_corroboration_and_high_confidence():
    person = issue('public_figure', 'Example Person', severity='high',
                   policy_reason='Prohibited celebrity endorsement.', evidence='Example Person appears unaltered.',
                   controlling_internal_rule_id=GLOBAL_ENFORCEMENT_RULE_ID,
                   enforcement_consequence='payment_withheld_or_forfeited',
                   consequence_policy_basis=GLOBAL_ENFORCEMENT_SEVERE_BASIS)
    name = {'onscreen_text_ocr': [{'text': 'Featuring Example Person'}]}
    assert parse(person, **name).overall_status == 'red'
    for report in (
        parse(person, notes='Example Person', visual_observations={'people': ['Example Person']}),
        parse({**person, 'confidence': 'medium'}, **name),
        parse({**person, 'evidence': 'Looks like Example Person.'}, **name),
        parse({**person, 'category': 'other', 'subject': ''}),
    ):
        assert report.overall_status == report.source_results.creative.status == 'green'
        assert not report.findings and not report.recommendations and not report.safe_rewrite.ad_copy
    separate = parse(person, issue('government_angle', evidence='Official department seal'))
    assert separate.overall_status == 'yellow' and len(separate.findings) == 1


@pytest.mark.anyio
@pytest.mark.parametrize('category,subject,observation,confidence,expected', [
    ('public_figure', 'Example Person', 'Looks like Example Person', 'high', 'green'),
    ('monthly_minimum', '21', '$21/month', 'high', 'green'),
    ('average_expenditure', '', 'Missing the old disclosure', 'high', 'green'),
    ('government_angle', '', 'Official agency seal', 'high', 'red'),
    ('government_angle', '', 'Unclear seal', 'medium', 'yellow'),
    ('other', '', 'Routine issue', 'high', 'yellow'),
])
async def test_independent_review_and_arbiter_use_same_guards(monkeypatch, category, subject,
                                                              observation, confidence, expected):
    item = job()
    item['base'].update(offer_id='kissterra', internal_overrides=[
        {'override_id': 'team', 'title': 'Team', 'guidance': TEAM},
        {'override_id': GLOBAL_ENFORCEMENT_RULE_ID, 'title': 'Enforcement', 'guidance': GLOBAL_ENFORCEMENT_SEVERE_BASIS},
    ])
    item.update(offerId='kissterra', policy={'verticalId': 'auto-insurance', 'name': 'Auto',
        'version': 1, 'enabled': True, 'includeDefault': True, 'officialGuidelines': 'No official agency seals.',
        'internalOverrides': [{'overrideId': 'prices', 'title': 'Rates', 'guidance': 'The auto-rate floor is $19/month.'}]})
    calls = []

    async def post(self, url, **kwargs):
        calls.append(kwargs['json']['model'])
        result = {'result': 'red', 'rule_id': 'P3', 'explanation': 'Observed violation.',
                  'evidence': observation, 'category': category, 'subject': subject, 'confidence': confidence}
        return httpx.Response(200, request=httpx.Request('POST', url), json={'choices': [
            {'message': {'content': json.dumps(result)}, 'finish_reason': 'stop'}]})

    monkeypatch.setenv('OPENROUTER_API_KEY', 'test')
    monkeypatch.setattr(httpx.AsyncClient, 'post', post)
    result = await verification.verify(item)
    assert calls == [verification.REVIEWER, verification.ARBITER]
    assert result['second']['result'] == result['tie']['result'] == expected
    if expected != 'green':
        assert result['tie']['rule'] == 'No official agency seals.'
    assert 'recheck' not in result['second'] and 'recheck' not in result['tie']


def test_repaired_report_also_discards_the_inverted_floor_comparison():
    result = llm.parse_report_json(json.dumps({
        'overall_status': 'yellow', 'summary': 'Incorrect minimum',
        'findings': [{'evidence': 'From $21/month', 'severity': 'medium',
                      'policy_reason': '$21/month is below the approved floor of $19/month.'}],
    }), {'review_criteria': {'monthly_minimum': '19'}})
    assert result.overall_status == 'green' and not result.findings


def test_valid_severe_reason_must_be_confident_and_allowed():
    flag = issue('government_angle', severity='high', evidence='Official government seal',
                 controlling_internal_rule_id=GLOBAL_ENFORCEMENT_RULE_ID,
                 enforcement_consequence='payment_withheld_or_forfeited',
                 consequence_policy_basis=GLOBAL_ENFORCEMENT_SEVERE_BASIS)
    assert parse(flag).overall_status == 'red'
    for update in ({'confidence': 'medium'}, {'category': 'other'}):
        report = parse({**flag, **update})
        assert report.overall_status == 'yellow'
        assert report.findings[0].enforcement_consequence == 'none'
