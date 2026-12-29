"""Owner-only ACP Live Scan. Captures never enter the submission or release queues."""

from __future__ import annotations

import asyncio
import io
import logging
import re
import tempfile
import time
import uuid
from pathlib import Path
from typing import Annotated, Literal
from urllib.parse import urlsplit

import httpx
from fastapi import (
    APIRouter,
    Depends,
    File,
    HTTPException,
    Request,
    Response,
    UploadFile,
)
from PIL import Image
from pydantic import BaseModel, ConfigDict, Field, model_validator

from . import advertiser_verticals
from .review_pipeline import storage
from .review_pipeline.acp_match import (
    compare,
    digest,
    exact_match,
    fingerprint,
    frame_mark,
    sample,
    thumbnail,
)
from .review_pipeline.audio import extract_audio, transcribe
from .review_pipeline.jobs import _review_offer
from .review_pipeline.media import prepare_image_frame
from .review_pipeline.models import ReviewRequestMeta
from .review_pipeline.ocr import run_ocr
from .review_pipeline.video import extract_frames, metadata
from .review_pipeline.vision import observe_frames_with_openrouter

logger = logging.getLogger(__name__)
limit = asyncio.Semaphore(2)
MAX_FILE = 80 * 1024 * 1024
AccountId = Annotated[str, Field(pattern=r"^[1-9][0-9]{3,24}$")]
Assignment = Annotated[str, Field(pattern=r"^[a-f0-9]{32}$")]


class Strict(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True, strict=True)


class Settings(Strict):
    accountId: AccountId
    name: str = Field(min_length=1, max_length=120)
    publisherId: str = Field(min_length=1, max_length=180)
    enabled: bool
    revision: int = Field(ge=0)


class Ad(Strict):
    adId: AccountId
    name: str = Field(min_length=1, max_length=240)
    campaign: str = Field(default="", max_length=240)
    card: int = Field(default=0, ge=0, le=100)
    creativeId: str = Field(default="", pattern=r"^[0-9]{0,30}$")
    assetId: str = Field(default="", pattern=r"^[a-zA-Z0-9_-]{0,100}$")
    primary: str = Field(alias="copy", max_length=12000)
    headline: str = Field(max_length=2000)
    delivery: Literal["delivering", "recent", "active"]
    complete: bool = False
    mediaUrl: str = Field(default="", max_length=8192)

    def record(self):
        values = self.model_dump(by_alias=True, exclude={"mediaUrl"})
        version = fingerprint(self.creativeId, self.assetId, self.primary, self.headline, self.complete)
        return {**values, "version": version}


class Snapshot(Strict):
    accountId: AccountId
    revision: int = Field(ge=1)
    observedAt: int = Field(gt=0)
    expected: int = Field(ge=0)
    complete: bool
    items: list[Ad] = Field(max_length=150)
    issue: Literal["", "access", "interrupted", "limited", "partial"] = ""

    @model_validator(mode="after")
    def fresh(self):
        if not -60000 <= time.time() * 1000 - self.observedAt < 4 * 3600000:
            raise ValueError("Use the timestamp of a fresh observation.")
        return self


def owner(request: Request, response: Response):
    from .main import require_settings_admin

    response.headers["Cache-Control"] = "private, no-store"
    response.headers["Referrer-Policy"] = "no-referrer"
    require_settings_admin(request)


router = APIRouter(prefix="/api/admin/acp-live", dependencies=[Depends(owner)])


async def db(name, args, *, read=False):
    if not storage.convex_enabled():
        raise HTTPException(503, "Live Scan storage is unavailable.")
    try:
        return await asyncio.to_thread(
            storage._convex_call, "query" if read else "mutation", "acpLive:" + name, args
        )
    except Exception as exc:
        if "Assignment unavailable" in str(exc) or "Observation changed" in str(exc):
            raise HTTPException(409, "The account or scan changed. Refresh before continuing.") from None
        raise HTTPException(503, "Live Scan storage could not complete the request. Try again.") from None


def scope(account: str, assignment: str):
    return {"accountId": account, "assignment": assignment}


@router.get("")
async def dashboard():
    return await db("dashboard", {}, read=True)


@router.post("/accounts")
async def configure(settings: Settings):
    saved = await db("configure", {**settings.model_dump(), "nonce": uuid.uuid4().hex})
    if not saved:
        raise HTTPException(409, "Refresh the account and select an active ACP publisher.")
    return {"saved": True}


@router.post("/{account}/{assignment}/request")
async def request_scan(account: AccountId, assignment: Assignment):
    await db("requestScan", scope(account, assignment))
    return {"requested": True}


@router.get("/{account}/{assignment}")
async def inventory(account: AccountId, assignment: Assignment):
    return await db("inventory", scope(account, assignment), read=True)


@router.get("/{account}/{assignment}/items/{row}")
async def detail(account: AccountId, assignment: Assignment, row: str):
    data = await db("detail", {**scope(account, assignment), "id": row}, read=True)
    original = data.get("original")
    if original:
        url = original.pop("url", None)
        if url:
            try:
                async with httpx.AsyncClient(timeout=10) as client:
                    image = await get_frame(client, url)
                    original["thumbnail"] = thumbnail(image)
            except Exception:
                original["thumbnail"] = ""
    return data


def public_media(url: str) -> bool:
    try:
        u = urlsplit(url)
        return (
            u.scheme == "https"
            and not u.username
            and not u.password
            and not u.fragment
            and u.port in (443, None)
            and bool(re.fullmatch(r"(?:[a-z0-9-]+\.)+(?:fbcdn\.net|cdninstagram\.com)", u.hostname or ""))
        )
    except ValueError:
        return False


async def download(url: str, path: Path):
    if not public_media(url):
        raise ValueError("A direct Meta media file is required.")
    # Never forward browser headers or credentials, follow a redirect, or persist signed URLs.
    async with httpx.AsyncClient(timeout=30, follow_redirects=False, trust_env=False) as client:
        async with client.stream("GET", url) as response:
            if response.status_code != 200 or response.headers.get("content-type", "").split(";")[0] not in (
                "video/mp4",
                "image/jpeg",
                "image/png",
                "image/webp",
            ):
                raise ValueError("Unavailable media")
            with path.open("wb") as fp:
                async for block in response.aiter_bytes(256 * 1024):
                    if fp.tell() + len(block) > MAX_FILE:
                        raise ValueError("Oversize media")
                    fp.write(block)


@router.post("/{account}/{assignment}/inventory")
async def ingest(account: AccountId, assignment: Assignment, payload: Snapshot):
    if payload.accountId != account:
        raise HTTPException(409, "The Meta account ID must match the assignment.")
    target = scope(account, assignment)
    problems = {
        "access": "Access unavailable. Check the signed-in Meta profile.",
        "interrupted": "Collection interrupted. Retry when the Mac is available.",
        "limited": "Collection was rate limited. Wait for the next scan.",
        "partial": "Inventory incomplete. Previous results retained.",
    }
    issue = problems.get(payload.issue, "") if payload.complete else problems[payload.issue or "partial"]
    saved = await db(
        "observe",
        {
            **target,
            "revision": payload.revision,
            "expected": payload.expected,
            "observedAt": payload.observedAt,
            "issue": issue,
            "items": [] if issue else [x.record() for x in payload.items],
        },
    )
    if not saved:
        raise HTTPException(
            409,
            issue or "The inventory changed, is incomplete, or is older than the last scan. Refresh and retry.",
        )
    urls = {(a.adId, a.card): a.mediaUrl for a in payload.items if public_media(a.mediaUrl)}
    if urls:
        from .main import start_background_task

        rows = await db("inventory", target, read=True)
        versions = {(a.adId, a.card): a.record()["version"] for a in payload.items}
        for item in rows:
            key = (item["adId"], item["card"])
            if (
                key in urls
                and item["version"] == versions[key]
                and (not item.get("mediaAt") or item["status"] == "unverified")
            ):
                start_background_task(capture_url({**target, "id": item["id"]}, urls[key]))
    return {"saved": True, "items": len(payload.items)}


async def get_frame(client, url):
    response = await client.get(url)
    response.raise_for_status()
    with Image.open(io.BytesIO(response.content)) as image:
        image.thumbnail((512, 512))
        return image.copy()


async def library(target):
    rows = []
    cursor = None
    budget = 48
    async with httpx.AsyncClient(timeout=15) as client:
        for _ in range(125):
            page = await db("library", {**target, "cursor": cursor}, read=True)
            for ref in page["rows"]:
                last_frame = ref.pop("lastFrame", 0)
                links = ref.pop("urls", [])
                if not ref["marks"] and links and budget and all(links):
                    budget -= 1
                    try:
                        images = await asyncio.gather(*(get_frame(client, url) for url in links))
                        marks = [frame_mark(image) for image in images]
                    except Exception:
                        logger.warning("Frame comparison unavailable for an ACP submission")
                    else:
                        ref["marks"] = marks
                        await db(
                            "indexFrames",
                            {**target, "jobId": ref["jobId"], "marks": marks, "lastFrame": last_frame},
                        )
                ref["duration"] = last_frame + 1 if last_frame else 0
                rows.append(ref)
            cursor = page["cursor"]
            if cursor is None:
                break
    return rows, cursor is None


def prepare(path, folder):
    with path.open("rb") as source:
        header = source.read(12)
    if header[4:8] == b"ftyp":
        info = metadata(path)
        duration = float(info.get("format", {}).get("duration", 0))
        if not 0 < duration <= 300 or not any(s.get("codec_type") == "video" for s in info.get("streams", [])):
            raise ValueError("Unsupported MP4")
        frames = extract_frames(path, folder, 1.0)
        return "video", frames, duration, any(s.get("codec_type") == "audio" for s in info["streams"])
    with Image.open(path) as im:
        if im.format not in ("JPEG", "WEBP", "PNG") or getattr(im, "is_animated", False):
            raise ValueError("Unsupported still")
    return "image", prepare_image_frame(path, folder), 0, False


async def review(path, ad, sha, profile, rows, exhaustive):
    folder = path.parent / "frames"
    kind, frames, duration, audio = await asyncio.to_thread(prepare, path, folder)
    if not frames:
        raise ValueError("Empty capture")
    marks, preview = await asyncio.to_thread(sample, folder, frames)
    result = dict(
        hash=sha,
        kind=kind,
        thumbnail=preview,
        marks=marks,
        duration=duration,
        speech="",
        onscreen="",
        summary="",
        coverage="",
        assessment="",
        findings=[],
        policy=f"ACP v{profile.version} · Auto v{profile.vertical_policy_version or 0}",
    )
    match = exact_match(ad, sha, rows)
    if match and match[0] == "exact" and ad["complete"] and exhaustive:
        return result, match
    voice = {"source": "not_applicable", "chunks": []}
    gaps = []
    if audio:
        wav = path.parent / "audio.wav"
        if await asyncio.to_thread(extract_audio, path, wav):
            voice = await asyncio.to_thread(transcribe, wav)
        if voice["source"] in ("unavailable", "not_applicable"):
            gaps.append("Audio unavailable")
    elif kind == "video":
        gaps.append("No audio track")
    ocr = await asyncio.to_thread(run_ocr, folder, frames)
    visuals = await observe_frames_with_openrouter(folder, frames, ocr.rows)
    if ocr.coverage()["status"] != "complete":
        gaps.append("Partial on-screen text")
    if audio and voice.get("limitations") and "Audio unavailable" not in gaps:
        gaps.append("Check transcript coverage")
    if not visuals.get("observations"):
        gaps.append("Visual descriptions unavailable")
    copy = "\n".join(t for t in (ad["copy"], ad["headline"]) if t)
    meta = ReviewRequestMeta(
        ad_copy=copy, vertical="auto-insurance", live_scan_kind="creative", offer_profiles=[profile]
    )
    report = await _review_offer(
        profile,
        kind,
        meta,
        voice,
        ocr.rows,
        frames,
        visuals,
        "Private Live Scan observation.",
        ocr_coverage=ocr.coverage(),
        silent_video=kind == "video" and not audio,
    )
    result.update(
        speech=" ".join(c["text"] for c in voice["chunks"])[:3000],
        onscreen=" ".join(dict.fromkeys(r.get("text", "") for r in ocr.rows))[:3000],
        summary=report.summary[:3000],
        assessment=report.overall_status,
        coverage=" · ".join(gaps),
        findings=[f"{f.evidence} — {f.policy_reason}"[:600] for f in report.findings[:10]],
    )
    match = compare(ad, result, rows, exhaustive)
    if not exhaustive and match[0] == "exact":
        match = "unverified", "Submission comparison limit reached.", match[2]
    return result, match


async def process(slot, ticket, ad, path):
    target = {k: slot[k] for k in ("accountId", "assignment")}
    sha = await asyncio.to_thread(digest, path)
    (profiles, _), _ = await asyncio.to_thread(
        advertiser_verticals.review_snapshot, {"clientId": "acp", "offerId": "acp"}, "auto-insurance"
    )
    profile = profiles[0]
    rows, exhaustive = await library(target)
    key = fingerprint(
        sha,
        ad["copy"],
        ad["headline"],
        ad["complete"],
        profile.version,
        profile.vertical_policy_version,
        [(r["jobId"], r["sha"], bool(r["marks"])) for r in rows],
        exhaustive,
    )
    if not await db("claim", {**slot, "ticket": ticket, "key": key}):
        return
    report, (match, reason, candidate) = await review(path, ad, sha, profile, rows, exhaustive)
    await db(
        "finish",
        {
            **target,
            "key": key,
            "ticket": ticket,
            "result": report,
            "match": match,
            "reason": reason,
            "candidate": candidate,
        },
    )


async def run(slot, ticket, ad, tmp, url=None):
    error = "Capture unavailable. Retry with an MP4 or still image."
    try:
        path = Path(tmp.name) / "creative"
        if url:
            await download(url, path)
        await asyncio.wait_for(process(slot, ticket, ad, path), timeout=720)
        error = ""
    except Exception as exc:
        logger.warning("ACP private scan failed (%s)", type(exc).__name__)
    finally:
        tmp.cleanup()
        await db("closeTicket", {**slot, "ticket": ticket, "error": error})


async def capture_url(slot, url):
    async with limit:
        ticket = uuid.uuid4().hex
        ad = await db("begin", {**slot, "ticket": ticket})
        if ad:
            await run(slot, ticket, ad, tempfile.TemporaryDirectory(), url)


@router.post("/{account}/{assignment}/items/{row}")
async def upload(account: AccountId, assignment: Assignment, row: str, media: UploadFile = File()):
    from .main import start_background_task

    slot = {**scope(account, assignment), "id": row}
    tmp = tempfile.TemporaryDirectory()
    try:
        with (Path(tmp.name) / "creative").open("wb") as out:
            while block := await media.read(256 * 1024):
                if out.tell() + len(block) > MAX_FILE:
                    raise HTTPException(413, "Use a file no larger than 80 MB.")
                out.write(block)
            if not out.tell():
                raise HTTPException(400, "The capture is empty.")
        ticket = uuid.uuid4().hex
        ad = await db("begin", {**slot, "ticket": ticket})
        if not ad:
            raise HTTPException(409, "A check is already running for this creative.")
    except BaseException:
        tmp.cleanup()
        raise

    async def work():
        async with limit:
            await run(slot, ticket, ad, tmp)

    start_background_task(work())
    return {"checking": True}
