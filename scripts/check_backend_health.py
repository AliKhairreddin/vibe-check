"""Check the activated backend without logging credentials or request headers."""
import os
import time

import httpx

from convex_secret import read_backend_secret


def check_backend_health():
    secret = read_backend_secret()
    expected_shards = int(os.environ['CONFIGURED_BACKEND_SHARDS'])
    expected_revision = os.environ['GITHUB_SHA']
    failure = 'Backend health check failed'
    for attempt in range(7):
        try:
            response = httpx.get('https://admin.adchecked.com/api/internal/queue-state',
                                 headers={'x-automation-secret': secret}, timeout=120)
            response.raise_for_status()
            state = response.json()
            assert state['workers'] > 0, 'No live job workers'
            assert state['configured_shards'] == expected_shards, 'Wrong shard configuration'
            assert state['ocr'] == {'engine': 'PP-OCRv6_small', 'ready': True, 'workers': 2, 'cpu_threads': 2}, 'Wrong OCR engine or readiness'
            if state.get('image_revision') != expected_revision:
                raise AssertionError('Activated backend image revision differs from the checked-out release')
            signup = httpx.post('https://app.adchecked.com/api/client/signup',
                                headers={'origin': 'https://app.adchecked.com'}, json={}, timeout=120)
            assert signup.status_code == 422, 'Activated backend does not serve the current signup route'
            missing = {tuple(item.get('loc', [])) for item in signup.json().get('detail', []) if item.get('type') == 'missing'}
            assert {('body', field) for field in ('workspace_name', 'email', 'password')} <= missing, 'Activated backend has an unexpected signup schema'
            schema = httpx.get('https://api.adchecked.com/api/v1/openapi.json', timeout=90)
            schema.raise_for_status()
            paths = schema.json()['paths']
            for method, suffix in [('post', 'release'), ('post', 'approval-email'), ('get', 'approval')]:
                assert method in paths.get('/api/v1/reviews/{job_id}/' + suffix, {}), 'Partner approval route missing'
            print(f'Activated backend {expected_revision} passed shard, OCR, signup and partner approval route checks.')
            return
        except AssertionError as exc:
            failure = str(exc)
        except Exception as exc:
            # HTTP libraries can include raw header values in their exceptions.
            failure = f'Backend health check failed ({type(exc).__name__}); request details withheld.'
        if attempt < 6:
            time.sleep(10)
    raise RuntimeError(failure) from None


if __name__ == '__main__':
    check_backend_health()
