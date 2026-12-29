"""Exercise the actual Convex directory against a disposable deployment."""
import json
import subprocess

import pytest

from app.review_pipeline import partner_api as api, storage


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
