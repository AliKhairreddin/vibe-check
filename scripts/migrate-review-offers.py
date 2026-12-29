"""Check eight production routes. Explicit --activate commits them in one Convex transaction."""
import argparse
import json
from pathlib import Path
import subprocess
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'backend'))
from app.review_pipeline.policy_comparison import compare

NAMES = {'offer:acp':'Auto Coverage Pro', 'directory:hcp':'Home Coverage Pro', 'offer:kissterra':'QuoteScan',
         'offer:lead-economy':'Coverage Professor', 'offer:smart-financial':'SmartFinancial', 'home:kissterra':'Kissterra Home',
         'home:lead-economy':'Lead Economy Home','home:smart-financial':'Smart Financial Home'}


def run(name, args, prod):
    cmd = ['./node_modules/.bin/convex', 'run', *(['--prod'] if prod else []),
           '--typecheck', 'disable', '--codegen', 'disable', 'migration:' + name, json.dumps(args)]
    result = subprocess.run(cmd, capture_output=True, text=True)
    if result.returncode:
        raise RuntimeError('Convex failed at ' + name + '. Check the deployment and compare current revisions again.')
    return json.loads(result.stdout)


def migrate(prod, activate):
    items = []
    previous = []
    for key, name in NAMES.items():
        data = run('inspectRoute', {'id': key}, prod)
        row = data['summary']
        if row['reasons'] or not data['inputs'] or (not row['history'] and row['name'] != name):
            raise ValueError('Check assignment or offer name for ' + key + ' ' + str(row['reasons']))
        result = compare(data['inputs'])
        diffs = [c['name'] for c in result['cases'] if not c['same']]
        print(name, 'v' + str(row['revision']), len(result['cases']), 'checks, differences', diffs,
              'criteria', result['changedCriteria'], 'rules', result['changedRules'],
              'release', result['releaseConsistent'], 'published', len(row['history']))
        if not result['releaseConsistent'] or not result['sameReportFields']:
            raise ValueError('Inconsistent report or verification policy')
        if row['history']:
            if row['stale'] or result['textChanged'] or result['rulesChanged'] or diffs or result['changedCriteria']:
                raise ValueError('Published policy has drifted for ' + name)
            previous.append(key)
            continue
        if key == 'directory:hcp':
            if set(result['changedRules']) != {'audience-and-fear-imagery', 'savings-discounts-and-pricing',
                    'rate-disclaimer-sync', 'testimonials-email-sms-domain'} or set(result['changedCriteria']) - {'discount_maximum','acp_copy'}:
                raise ValueError('Unexpected Home policy change')
        elif diffs or result['changedCriteria'] or (key == 'offer:acp' and result['changedRules'] != ['audience-and-fear-imagery']) or (
                key != 'offer:acp' and (result['rulesChanged'] or result['textChanged'])):
            raise ValueError('Review unexpected differences for ' + name)
        items.append(dict(id=key, revision=row['revision'], stamp=row['stamp'], comparison=result))
    if previous and items:
        raise ValueError('Partial activation requires investigation')
    if activate and items:
        print(run('activate', {'items':items}, prod))
    return len(items)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--prod', action='store_true')
    parser.add_argument('--activate', action='store_true')
    flags = parser.parse_args()
    if migrate(flags.prod, flags.activate) and flags.activate:
        if migrate(flags.prod, False):
            raise RuntimeError('Incomplete migration')
