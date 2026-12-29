"""Exercise the actual Convex directory against a disposable deployment."""
import json
import subprocess

import pytest

from app.review_pipeline import partner_api as api, storage
from app.review_pipeline.policy_seeds import seeded_offer_inputs


def test_directory_isolated_from_portals_and_partner_grants(local_database):
    def initialize():
        return int(subprocess.check_output(['./node_modules/.bin/convex', 'run', 'directory:initialize', '{}']))

    def directory():
        return storage._convex_call('query', 'directory:list', {})

    def rows():
        return {row['entry']['id']: row for row in directory()['entries']}

    def save(row, **changes):
        return storage._convex_call('mutation', 'directory:save',
                                    {**row, 'entry': {**row['entry'], **changes}})

    storage._convex_call('mutation', 'offers:upsert', {'offerId': 'acp', 'displayName': 'ACP',
        'enabled': True, 'isDefault': False, 'internalOverrides': [], 'officialGuidelines': 'Fixture rules'})
    storage._convex_call('mutation', 'workspaces:setupDigitalNudge', {})
    storage._convex_call('mutation', 'workspaces:invitePublisher', {
        'clientId': 'acp', 'publisherId': 'external', 'username': 'fixture-external',
        'name': 'Same Name', 'inviteHash': 'private-invite'})
    partner = api.create_api_partner(api.ApiPartnerInput(name='Same Name', allowed_offer_ids=['acp'],
                                                        shared_review_offer_ids=['acp']))
    key = api.issue_api_key(partner['partner_id'], api.ApiKeyInput(name='Private key label', scopes=['reviews:read']))
    token = key['token']
    partner_id = 'api:' + partner['partner_id']

    def live_configuration():
        identity = api.authenticate_api_token(token)
        return (identity.allowed_offer_ids, identity.shared_review_offer_ids, identity.scopes,
                storage._convex_call('query', 'offers:list', {'includeDisabled': True}),
                storage._convex_call('query', 'workspaces:listPublishers', {'clientId': 'acp'}))

    original = live_configuration()
    assert initialize() > 0
    assert initialize() == 0
    snapshot = directory()
    for hidden in ('private-invite', 'Fixture rules', 'Private key label', token, 'tokenHash', 'passwordHash'):
        assert hidden not in json.dumps(snapshot)
    records = rows()
    offer = records['offer:acp']
    assert set(offer['entry']['publisherIds']) == {'company:digital-nudge', 'publisher:external'}
    assert offer['entry']['organizationId'] == 'company:digital-nudge'
    assert records[partner_id]['entry']['organizationId'] == ''
    assert len([a for a in snapshot['accounts'] if a['name'] == 'Digital Nudge']) == 4
    with pytest.raises(RuntimeError, match='Invalid website'):
        save(offer, website='javascript:alert(1)')
    with pytest.raises(RuntimeError, match='Unknown directory relationship'):
        save(offer, publisherIds=['offer:acp'])
    new = save({'entry': {'kind': 'organization', 'id': '', 'contact': ''}, 'revision': 0}, name='New owner')
    owner = new['entry']['id']
    edited = save(offer, name='New label', organizationId=owner, publisherIds=[], website='https://example.org')
    with pytest.raises(RuntimeError, match='Directory record changed'):
        save(offer, name='Stale')
    draft = save({'entry': edited['entry'], 'revision': 0}, id='', name='Home', vertical='Home Insurance', confirmed=False)
    save(records[partner_id], organizationId=owner, offerIds=[draft['entry']['id']])
    save(records['membership:external'], organizationId=owner)
    assert initialize() == 0
    updated = rows()
    assert updated['offer:acp'] == edited
    assert updated[partner_id]['entry']['offerIds'] == [draft['entry']['id']]
    assert updated['membership:external']['entry']['organizationId'] == owner
    assert directory()['liveOffers'] == snapshot['liveOffers']
    assert directory()['integrations'] == snapshot['integrations']
    assert live_configuration() == original


def test_library_versions_scopes_and_agency_are_directory_only(local_database):
    def run(function, args=None):
        return subprocess.check_output(['./node_modules/.bin/convex', 'run', function, json.dumps(args or {})])

    def directory():
        return storage._convex_call('query', 'directory:list', {})

    def rows():
        return {row['entry']['id']: row for row in directory()['entries']}

    def save(row, **args):
        return storage._convex_call('mutation', 'directory:save', {**row, **args})

    def version(guideline_id, number):
        return storage._convex_call('query', 'directory:guideline', {'id': guideline_id, 'revision': number})

    run('advertiserAccounts:createComplimentary', {'clientId': 'rezono', 'name': 'Rezono',
        'contactName': 'Fixture', 'inviteHash': 'b' * 64})
    acp = seeded_offer_inputs()['acp']
    storage._convex_call('mutation', 'offers:upsert', {'offerId': 'acp', 'displayName': 'ACP',
        'enabled': True, 'isDefault': False, 'officialGuidelines': acp.official_guidelines,
        'internalOverrides': [{'overrideId': r.override_id, **r.model_dump(exclude={'override_id'})}
                              for r in acp.internal_overrides]})
    storage._convex_call('mutation', 'offers:upsert', {'offerId': 'kissterra', 'displayName': 'Kissterra',
        'enabled': True, 'isDefault': False, 'internalOverrides': [], 'officialGuidelines': 'Private shared rules'})
    for vertical in ['Auto', 'Home']:
        storage._convex_call('mutation', 'verticals:save', {'clientId': 'kissterra', 'offerId': 'kissterra',
            'name': vertical + ' Insurance', 'verticalId': vertical.lower() + '-insurance', 'enabled': True,
            'includeDefault': vertical == 'Auto', 'officialGuidelines': 'Only for ' + vertical, 'expectedVersion': 0,
            'internalOverrides': [{'overrideId': 'custom', 'title': vertical, 'enabled': True, 'rationale': '',
                                   'guidance': 'Test only'}]})

    def live():
        return (storage._convex_call('query', 'offers:list', {'includeDisabled': True}),
                storage._convex_call('query', 'verticals:list', {'clientId': 'kissterra'}),
                directory()['accounts'], directory()['integrations'])

    before = live()
    run('directory:initialize')
    original = rows()['offer:acp']
    save(original, entry={**original['entry'], 'organizationId': 'company:digital-nudge'})
    assert int(run('directory:initializeLibrary')) > 0
    assert int(run('directory:initializeLibrary')) == 0
    d = rows()
    assert 'Private shared rules' not in json.dumps(directory())
    rezono = d['advertiser:rezono']
    assert rezono['entry']['agency'] is True and 'offer:rezono' not in d
    assert any(o['code'] == 'rezono' for o in directory()['liveOffers'])
    home = d['directory:hcp']
    nudge = 'company:digital-nudge'
    assert home['entry']['organizationId'] == nudge and home['entry']['vertical'] == 'Home Insurance'
    assert not home['entry'].get('guidelineId') and not home['entry']['publisherIds']
    assert all('directory:hcp' not in row['entry'].get('offerIds', []) for row in d.values())
    acp_id = d['offer:acp']['entry']['guidelineId']
    combined = version(acp_id, 1)
    run('directory:splitCoverage')
    home = rows()['directory:hcp']
    hcp_id = home['entry']['guidelineId']
    assert home['entry']['publisherIds'] == [] and hcp_id != acp_id
    assert rows()[acp_id]['revision'] == 2 and version(acp_id, 1) == combined
    acp_copy = json.dumps(version(acp_id, 2)['policy'])
    hcp_copy = json.dumps(version(hcp_id, 1)['policy'])
    for term in ('driving record', 'car-crash', 'DUIs', '$19', 'AutoCoverage Pro', '$89'):
        assert term in acp_copy and term not in hcp_copy
    for term in ('house fires', 'house-fire'):
        assert term in hcp_copy and term not in acp_copy
    for term in ('claims history', 'visible injury', 'government-and-public-figures', 'personalized by name or geography'):
        assert term in acp_copy and term in hcp_copy
    assert '### Health' not in acp_copy + hcp_copy
    auto_id = d['offer:kissterra']['entry']['guidelineId']
    auto = version(auto_id, 1)['policy']
    assert 'Private shared rules' in auto['officialGuidelines'] and 'Only for Home' not in auto['officialGuidelines']
    assert auto['internalOverrides'][0]['title'] == 'Auto'
    house = version('guideline:kissterra:home-insurance', 1)['policy']
    assert 'Only for Home' in house['officialGuidelines'] and 'Private shared rules' not in house['officialGuidelines']
    with pytest.raises(RuntimeError, match='Invalid guideline owner'):
        save(home, entry={**home['entry'], 'guidelineId': auto_id})
    with pytest.raises(RuntimeError, match='Invalid guideline owner'):
        save(rezono, entry={**rezono['entry'], 'generalGuidelineId': auto_id})
    extra = save({'revision': 0, 'entry': {**home['entry'], 'id': '', 'name': 'Another Home offer'}})
    create = {'revision': 0, 'entry': {'kind': 'guideline', 'organizationId': nudge, 'name': 'Standard', 'id': ''}}
    group = [home, extra]
    changes = [{'id': r['entry']['id'], 'revision': r['revision'], 'assign': True} for r in group]
    with pytest.raises(RuntimeError, match='Directory record changed'):
        save(create, policy=house, assignmentChanges=[changes[0], {**changes[1], 'revision': 42}])
    assert rows()['directory:hcp'] == home
    first = save(create, policy=house, assignmentChanges=changes)
    gid = first['entry']['id']
    ids = [r['entry']['id'] for r in group]
    assert all(rows()[key]['entry']['guidelineId'] == gid for key in ids)
    with pytest.raises(RuntimeError, match='Duplicate guideline name'):
        save(create, policy=house)
    with pytest.raises(RuntimeError, match='Directory record changed'):
        save(first, policy=house, expectedOfferIds=[ids[0]])
    second = save(first, entry={**first['entry'], 'name': 'Standard renamed'}, policy=auto, expectedOfferIds=ids)
    assert version(gid, 1)['policy'] == house and version(gid, 2)['policy'] == auto
    assert second['revision'] == 2 and rows()['directory:hcp']['entry']['guidelineId'] == gid
    with pytest.raises(RuntimeError, match='Directory record changed'):
        save(first, policy=auto, expectedOfferIds=ids)
    with pytest.raises(RuntimeError, match='Invalid guideline owner'):
        save(second, entry={**second['entry'], 'organizationId': 'advertiser:rezono'}, policy=house, expectedOfferIds=ids)
    org = d['advertiser:kissterra']
    supplement = {'vertical': 'Home Insurance', 'guidelineId': 'guideline:kissterra:home-insurance'}
    config = {**org['entry'], 'generalGuidelineId': auto_id, 'generalOnly': True, 'categoryRules': [supplement]}
    with pytest.raises(RuntimeError, match='Invalid category rules'):
        save(org, entry={**config, 'categoryRules': [supplement, supplement]})
    save(org, entry=config)
    save(rezono, entry={**rezono['entry'], 'agencyPublisherIds': [nudge]})
    run('directory:splitCoverage')
    assert rows()['directory:hcp']['entry']['guidelineId'] == gid
    assert int(run('directory:initializeLibrary')) == 0
    assert rows()['advertiser:rezono']['entry']['agencyPublisherIds'] == [nudge]
    assert rows()[gid] == second
    assert live() == before
