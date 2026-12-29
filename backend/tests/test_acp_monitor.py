import asyncio
import base64
import time
import uuid
from types import SimpleNamespace

import httpx
import pytest
from app import acp_live
from app.main import app
from app.review_pipeline.acp_match import (
    compare,
    exact_match,
    frame_mark,
    visual_similarity,
)
from app.review_pipeline.ocr import OcrResult
from PIL import Image
from pydantic import ValidationError


def live(**updates):
    return dict(
        {
            "adId": "412345",
            "name": "Test",
            "copy": "Actual primary text",
            "headline": "",
            "creativeId": "4321",
            "assetId": "12345",
            "complete": True,
            "delivery": "active",
        },
        **updates,
    )


def test_snapshot_fields_and_transient_urls():
    ad = acp_live.Ad(**live(mediaUrl="https://scontent.fbcdn.net/image?signature=private")).record()
    assert "mediaUrl" not in ad and "private" not in str(ad)
    assert ad["version"] == acp_live.Ad(**live(name="New name")).record()["version"]
    for changes in [
        dict(copy="New"),
        dict(headline="Headline"),
        dict(assetId="changed"),
        dict(creativeId="2222"),
    ]:
        assert acp_live.Ad(**live(**changes)).record()["version"] != ad["version"]
    for url in [
        "https://fbcdn.net.example.org/a",
        "http://graph.facebook.com",
        "https://x.fbcdn.net@localhost",
        "https://127.0.0.1",
        "https://x.fbcdn.net:9999",
        "https://s.fbcdn.net\\@evil.org/",
    ]:
        assert not acp_live.public_media(url)
    assert acp_live.public_media("https://scontent-a1.xx.fbcdn.net/a?token=test")
    for stamp in [time.time() * 1000 - 86400000, time.time() * 1000 + 3600000]:
        with pytest.raises(ValidationError):
            acp_live.Snapshot(
                accountId="765432", revision=2, observedAt=int(stamp), expected=0, items=[], complete=True
            )


def test_decision_requires_proven_content_and_copy():
    sha = "11" * 32
    ref = {
        "jobId": "before",
        "copy": "Actual primary text",
        "sha": base64.b64encode(bytes.fromhex(sha)).decode(),
        "marks": [],
        "speech": "",
        "onscreen": "",
    }
    assert exact_match(live(), sha, [ref])[0] == "exact"
    assert exact_match(live(headline="Same price"), sha, [ref])[0] == "modified"
    assert exact_match(live(copy="Actual\nprimary   text"), sha, [ref])[0] == "exact"
    assert exact_match(live(), sha, [ref, ref])[0] == "unverified"
    assert exact_match(live(), sha, [{**ref, "copy": None}])[0] == "unverified"
    mark = frame_mark(Image.new("RGB", (123, 213), "black"))
    white = frame_mark(Image.new("RGB", (123, 213), "white"))
    assert visual_similarity([white], [mark]) == 0
    result = dict(hash="22" * 32, marks=[mark] * 6, speech="", onscreen="", coverage="", duration=8)
    assert compare(live(), result, [ref])[0] == "unverified"
    assert compare(live(), result, [])[0] == "unmatched"
    assert compare(live(), result, [], False)[0] == "unverified"
    for match in [
        {"marks": [white] + [mark] * 6},
        {"speech": "an original audio claim"},
        {"onscreen": "an original screen claim"},
    ]:
        assert (
            compare(
                live(),
                {**result, "speech": "an original audio claim", "onscreen": "an original screen claim"},
                [{**ref, **match}],
            )[0]
            == "modified"
        )


def test_owner_api_blocks_employee_and_anonymous(monkeypatch):
    monkeypatch.setenv("ADMIN_PASSWORD", "owner")
    monkeypatch.setenv("EMPLOYEE_ADMIN_PASSWORD", "employee")
    monkeypatch.setenv("SESSION_SECRET", uuid.uuid4().hex)

    async def exercise():
        host = "https://admin.adchecked.com"
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url=host, headers={"origin": host}
        ) as c:
            path = "/api/admin/acp-live"
            assert (await c.get(path)).status_code == 401
            assert (await c.post("/api/admin/session", json={"password": "employee"})).status_code == 200
            assert (await c.get(path)).status_code == 403
            assert (await c.post(path + "/accounts", json={})).status_code == 403
            assert (await c.post(path + "/12345/" + "a" * 32 + "/inventory", json={})).status_code == 403

    asyncio.run(exercise())


def test_private_pipeline_uses_existing_cloud_evidence_and_never_attaches_to_a_review(tmp_path, monkeypatch):
    async def cloud(profile, kind, meta, voice, ocr, frames, visuals, note, **kwargs):
        assert not meta.manual_transcript and not kwargs.get("job_id")
        assert kind == "video" and meta.ad_copy == "Actual primary text"
        assert voice["chunks"][0]["text"] == "Voice" and ocr[0]["text"] == "On screen"
        return SimpleNamespace(summary="Private", overall_status="green", findings=[])

    async def vision(*args):
        return {"observations": [{"filename": "frame.jpg"}]}

    def prepare(path, folder):
        folder.mkdir()
        Image.new("RGB", (330, 240), "red").save(folder / "frame.jpg")
        return "video", [{"filename": "frame.jpg"}], 2, True

    monkeypatch.setattr(acp_live, "prepare", prepare)
    monkeypatch.setattr(acp_live, "extract_audio", lambda *args: True)
    monkeypatch.setattr(
        acp_live, "transcribe", lambda *args: {"source": "fixture", "chunks": [{"text": "Voice"}]}
    )
    monkeypatch.setattr(acp_live, "run_ocr", lambda *args: OcrResult([{"text": "On screen"}], 1, 1))
    monkeypatch.setattr(acp_live, "observe_frames_with_openrouter", vision)
    monkeypatch.setattr(acp_live, "_review_offer", cloud)
    from app.review_pipeline.models import OfferProfile

    profile = OfferProfile(
        offer_id="acp", display_name="ACP", enabled=True, version=1, official_guidelines="Sample"
    )
    result, match = asyncio.run(acp_live.review(tmp_path / "ad", live(), "0" * 64, profile, [], True))
    assert result["assessment"] == "green" and result["speech"] == "Voice"
    assert match[0] == "unmatched"
