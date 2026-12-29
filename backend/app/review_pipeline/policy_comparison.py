"""Compare saved policies with identical synthetic proposed findings, without running jobs."""
from .enforcement import (GLOBAL_ENFORCEMENT_RULE_ID, GLOBAL_ENFORCEMENT_SEVERE_BASIS,
                          enforce_consequence_based_red)
from .guidelines import build_internal_override_context, build_policy_context
from .jobs import build_review_evidence
from .llm import normalize_report_semantics
from .models import ComplianceReport, OfferProfile, OfferVerticalPolicy, ReviewRequestMeta
from .review_standards import review_criteria
from .verification import policy_for
from .vertical_policy import compose_policy

# These are proposed issues, not verdicts. Exercise the same guards used after inference.
CASES = [
    ('Neutral copy', '', '', 'Compare options today'),
    ('Quoted rate', 'monthly_minimum', '18', '$18/month'),
    ('Rate at $19', 'monthly_minimum', '19', '$19/month'),
    ('Rate at $31', 'monthly_minimum', '31', '$31/month'),
    ('Discount', 'discount_maximum', '60', 'Save 60%'),
    ('Large discount', 'discount_maximum', '81', 'Save 81%'),
    ('Unidentified person', 'public_figure', 'Test Person', 'A presenter resembles Test Person'),
    ('Official endorsement', 'government_angle', '', 'Official government program'),
    ('Disclosure', 'average_expenditure', '', 'Compare rates'),
    ('Video label', 'actor_label', '', 'Spokesperson'),
    ('Savings headline', 'other', '', 'Save $500 on coverage'),
]


def compose(base, row):
    return compose_policy(OfferProfile.model_validate(base), OfferVerticalPolicy(
        vertical_id=row['verticalId'], category_id=row.get('categoryId'), name=row['name'], enabled=row['enabled'],
        include_default=row['includeDefault'], official_guidelines=row['officialGuidelines'],
        version=row['version'], internal_overrides=[
            {**rule, 'override_id': rule['overrideId']} for rule in row['internalOverrides']]))


def _evaluate(profile, vertical, criteria, case):
    label, category, subject, text = case
    severe = category == 'government_angle'
    video = category == 'actor_label'
    findings = []
    if category:
        findings.append(dict(
            source='visual' if video else 'ad_copy', evidence=text, confidence='high',
            policy_reason='Missing savings citation' if label == 'Savings headline' else 'Check policy',
            suggested_fix='Review claim', severity='high' if severe else 'medium',
            **(dict(controlling_internal_rule_id=GLOBAL_ENFORCEMENT_RULE_ID,
                    enforcement_consequence='payment_withheld_or_forfeited',
                    consequence_policy_basis=GLOBAL_ENFORCEMENT_SEVERE_BASIS) if severe else {})))
    meta = ReviewRequestMeta(vertical=vertical, ad_copy='' if video else text,
                             copy_kind='headline' if label == 'Savings headline' else 'ad_copy')
    evidence = build_review_evidence('video' if video else 'copy_only', meta,
        *build_policy_context('', profile), {}, [], [], None, '', profile)
    evidence['review_criteria'] = criteria
    color = 'red' if severe else 'yellow' if findings else 'green'
    report = ComplianceReport(offer_id=profile.offer_id, offer_name=profile.display_name,
        overall_status=color, summary=label, findings=findings,
        source_results={'creative' if video else 'ad_copy': {'status': color}})
    normalize_report_semantics(report, bases=[{'category': category, 'subject': subject}], evidence=evidence)
    enforce_consequence_based_red(report, profile)
    return report.model_dump(mode='json')


def _side(base, row):
    profile = compose(base, row)
    criteria = review_criteria(profile.offer_id, row.get('categoryId') or row['verticalId'], build_internal_override_context(profile),
                               build_policy_context('', profile)[0])
    release = policy_for({'base': base, 'policy': row})
    reports = [_evaluate(profile, row['verticalId'], criteria, case) for case in CASES]
    return profile, criteria, reports, release['review_criteria'] == criteria and release['guidelines'] == profile.official_guidelines


def compare(data):
    old, before, left, old_release = _side(data['base'], data['current'])
    new, after, right, new_release = _side(data['proposedBase'], data['proposed'])
    rules = lambda p: {r.override_id: r for r in p.internal_overrides}
    a, b = rules(old), rules(new)
    changed = lambda a, b: sorted(k for k in a.keys() | b.keys() if a.get(k) != b.get(k))
    cases = []
    for (name, *_), x, y in zip(CASES, left, right):
        def result(r):
            return dict(status=r['overall_status'], severity=[f['severity'] for f in r['findings']],
                        advice=len(r['recommendations']))
        cases.append(dict(name=name, same=x == y, current=result(x), proposed=result(y)))
    return dict(cases=cases, changedRules=changed(a, b), changedCriteria=changed(before, after),
                textChanged=old.official_guidelines != new.official_guidelines,
                rulesChanged=old.internal_overrides != new.internal_overrides,
                sameReportFields=all(x.keys() == y.keys() and x['offer_id'] == y['offer_id'] for x, y in zip(left, right)),
                releaseConsistent=old_release and new_release,
                scopedBefore=old.vertical_policy_version is not None,
                scopedAfter=new.vertical_policy_version is not None)
