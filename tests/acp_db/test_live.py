"""Private owner workflow with a disposable Convex database and no calls to Meta or AI."""

import asyncio
import io
import time
from urllib.parse import urlsplit
from uuid import uuid4

import httpx
import pytest
from app import acp_live
from app.main import app
from app.review_pipeline import storage
from app.review_pipeline.models import JobStatus
from PIL import Image


@pytest.fixture
def local_database():
    assert urlsplit(storage.CONVEX_URL).hostname == "127.0.0.1"
    assert storage.CONVEX_HTTP_SECRET == "batch-completion-test"


def test_acp_private_comparison_isolation_and_refresh(monkeypatch, local_database):
    monkeypatch.setenv("ADMIN_PASSWORD", "fixture-owner")

    def mutate(action, **kwargs):
        return storage._convex_call("mutation", action, kwargs)

    def team():
        key = uuid4().hex
        mutate(
            "workspaces:invitePublisher",
            clientId="acp",
            publisherId=key,
            name="Test " + key,
            username="fixture-" + key,
            inviteHash=key,
        )
        mutate("workspaces:acceptInvite", inviteHash=key, passwordHash="not-a-login")
        return key

    a, b = team(), team()
    mutate(
        "offers:upsert",
        offerId="acp",
        displayName="ACP",
        enabled=True,
        isDefault=False,
        internalOverrides=[],
        officialGuidelines="No guarantees.",
    )
    data = io.BytesIO()
    Image.new("RGB", (50, 70), "navy").save(data, format="PNG")

    def upload(content):
        url = mutate("reviewPayloads:generateUploadUrl")
        return httpx.post(url, content=content).raise_for_status().json()["storageId"]

    def submission(publisher, release):
        job = uuid4().hex
        mutate(
            "workspaces:claimSubmission",
            clientId="acp",
            publisherId=publisher,
            jobId=job,
            verticalId="auto-insurance",
        )
        storage.set_status(
            job, JobStatus.complete, 100, file_name="same.png", has_creative=True, offer_ids=["acp"]
        )
        storage.set_report(
            job, {"offer_id": "acp", "overall_status": "yellow", "summary": "Review", "findings": []}
        )
        mutate(
            "learning:saveEvidence",
            jobId=job,
            offerId="acp",
            guidelineVersion=1,
            learningVersion=0,
            fingerprint=job,
            evidence={"media_type": "image", "submitted_ad_copy": {"text": "Example"}},
            complete=True,
        )
        mutate(
            "reviewPayloads:save",
            jobId=job,
            manifestStorageId=upload(b"{}"),
            mediaStorageId=upload(data.getvalue()),
        )
        mutate("reviewPayloads:remove", jobId=job)
        if release:
            mutate("reviewReleases:release", jobIds=[job], offerIds=["acp"], confirmed=True, releasedBy="test")
        return job

    job = submission(a, True)
    submission(a, False)
    submission(b, True)

    async def scenario():
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app),
            base_url="http://test/api/admin/acp-live/",
            follow_redirects=True,
            headers={"x-admin-password": "fixture-owner"},
        ) as c:
            account = {
                "accountId": "12345678",
                "publisherId": a,
                "revision": 0,
                "enabled": True,
                "name": "Fixture",
            }

            async def save(row):
                res = await c.post("accounts", json=row)
                assert res.status_code == 200, res.text
                return (await c.get("")).json()["monitors"][0]

            m = await save(account)
            target = {"accountId": m["accountId"], "assignment": m["assignment"]}
            path = m["accountId"] + "/" + m["assignment"]
            catalog, complete = await acp_live.library(target)
            assert complete and [r["jobId"] for r in catalog] == [job]
            assert (await c.post(path + "/request")).status_code == 200
            timestamp = int(time.time() * 1000)
            live = {
                "adId": "9876543",
                "name": "renamed",
                "copy": "Example",
                "headline": "",
                "complete": True,
                "delivery": "delivering",
                "creativeId": "1234",
                "assetId": "fixture",
            }
            body = {
                "accountId": m["accountId"],
                "revision": 1,
                "observedAt": timestamp,
                "expected": 1,
                "complete": True,
                "items": [live],
            }
            res = await c.post(path + "/inventory", json=body)
            assert res.status_code == 200, res.text
            assert (await c.post(path + "/inventory", json=body)).status_code == 409

            async def read():
                response = await c.get(path)
                assert response.status_code == 200, response.text
                return response.json()[0]

            row = await read()
            assert row["status"] == "unverified"
            # Run the very same background work in this test's event loop and fail loudly.
            slot = {**target, "id": row["id"]}
            ticket = uuid4().hex
            info = await acp_live.db("begin", {**slot, "ticket": ticket})
            assert await acp_live.db("begin", {**slot, "ticket": uuid4().hex}) is None
            import tempfile
            from pathlib import Path

            with tempfile.TemporaryDirectory() as temp:
                file = Path(temp) / "file"
                file.write_bytes(data.getvalue())
                await acp_live.process(slot, ticket, info, file)
            await acp_live.db("closeTicket", {**slot, "ticket": ticket, "error": ""})
            assert (await read())["status"] == "pending"
            storage.set_client_review_decision("acp", "acp", job, "approved", reviewer="human")
            assert (await read())["status"] == "unverified"
            body.update(revision=2, observedAt=int(time.time() * 1000) + 1000)
            assert (await c.post(path + "/inventory", json=body)).status_code == 200
            timestamp = body["observedAt"]
            assert (await read())["status"] == "approved"
            storage.set_client_review_decision("acp", "acp", job, "disapproved", reviewer="human")
            assert (await read())["status"] == "rejected"
            details = (await c.get(path + "/items/" + row["id"])).json()
            assert details["report"]["thumbnail"] and details["original"]["copy"] == "Example"
            assert "url" not in details["original"]
            failed = {**body, "revision": 3, "expected": 2, "observedAt": timestamp + 10}
            assert (await c.post(path + "/inventory", json=failed)).status_code == 409
            assert (await read())["status"] == "rejected"
            changed = {
                **body,
                "revision": 4,
                "observedAt": timestamp + 20,
                "items": [{**live, "headline": "New price"}],
            }
            assert (await c.post(path + "/inventory", json=changed)).status_code == 200
            assert (await read())["status"] == "unverified"
            await save({**account, "revision": 5, "publisherId": b})
            assert (await c.get(path)).status_code == 409
            assert (await c.get(path + "/items/" + row["id"])).status_code == 409

    asyncio.run(scenario())
