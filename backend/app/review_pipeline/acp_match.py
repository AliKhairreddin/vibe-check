"""Conservative comparisons for private ACP observations. Only exact evidence carries decisions."""

from __future__ import annotations

import base64
import hashlib
import io
import json
import unicodedata
from difflib import SequenceMatcher
from pathlib import Path

from PIL import Image, ImageOps

from .vision import select_frame_records


def fingerprint(*values) -> str:
    return hashlib.sha256(json.dumps(values, ensure_ascii=False, sort_keys=True).encode()).hexdigest()


def normalized(text: str) -> str:
    return " ".join(unicodedata.normalize("NFC", text).split())


def digest(path: Path) -> str:
    with path.open("rb") as fp:
        return hashlib.file_digest(fp, "sha256").hexdigest()


def frame_mark(image: Image.Image) -> str:
    # Gradients tolerate recompression, while a small luminance map distinguishes flat cards.
    small = ImageOps.exif_transpose(image).convert("L").resize((9, 8), Image.Resampling.LANCZOS)
    mask = 0
    for y in range(8):
        for x in range(8):
            mask = (mask << 1) | int(small.getpixel((x, y)) > small.getpixel((x + 1, y)))
    return f"{mask:016x}" + small.resize((4, 4)).tobytes().hex()


def thumbnail(image: Image.Image) -> str:
    im = ImageOps.exif_transpose(image).convert("RGB")
    im.thumbnail((300, 300))
    buffer = io.BytesIO()
    im.save(buffer, format="JPEG", quality=72)
    return base64.b64encode(buffer.getvalue()).decode()


def sample(folder: Path, frames: list[dict]):
    images = []
    for frame in select_frame_records(frames, 8):
        with Image.open(folder / frame["filename"]) as image:
            images.append(image.copy())
    return [frame_mark(i) for i in images], thumbnail(images[0])


def visual_similarity(left: list[str], right: list[str]) -> float:
    if not left or not right:
        return 0

    def close(a, b):
        difference = (int(a[:16], 16) ^ int(b[:16], 16)).bit_count()
        brightness = sum(abs(x - y) for x, y in zip(bytes.fromhex(a[16:]), bytes.fromhex(b[16:])))
        return difference <= 12 and brightness <= 16 * 25

    # Ordered subsequences keep a changed intro from hiding an otherwise familiar cut.
    scores = [0] * (len(right) + 1)
    for a in left:
        old = scores.copy()
        for j, b in enumerate(right, 1):
            scores[j] = max(old[j - 1] + int(close(a, b)), scores[j - 1], old[j])
    return scores[-1] / max(len(left), len(right))


def similarity(text, reference):
    a, b = (normalized(t).casefold()[:2000] for t in (text, reference))
    return SequenceMatcher(None, a, b).ratio() if min(len(a), len(b)) >= 12 else 0


def exact_match(ad, sha, rows):
    b64 = base64.b64encode(bytes.fromhex(sha)).decode()
    identical = [r for r in rows if r["sha"] in (sha, b64)]
    if not identical:
        return None
    exact = [
        r
        for r in identical
        if r["copy"] is not None and normalized(r["copy"]) == normalized(ad["copy"]) and not ad["headline"]
    ]
    if len(exact) == 1:
        return "exact", "Identical media and submitted copy.", exact[0]["jobId"]
    if len(exact) > 1:
        return (
            "unverified",
            "Several submissions use these exact bytes and text. Check their decisions.",
            exact[0]["jobId"],
        )
    if any(r["copy"] is None for r in identical):
        return "unverified", "Media matches. The original text is unavailable.", identical[0]["jobId"]
    return (
        "modified",
        "Media matches but the copy or headline differs from the submission.",
        identical[0]["jobId"],
    )


def compare(ad, result, rows, exhaustive=True):
    exact = exact_match(ad, result["hash"], rows)
    if exact:
        return exact
    best, candidate, reason = 0.0, "", ""
    for r in rows:
        visual = visual_similarity(result["marks"], r["marks"])
        speech = similarity(result["speech"], r["speech"])
        text = similarity(result["onscreen"], r["onscreen"])
        score = max(visual, speech * 0.91, text * 0.86)
        if score < 0.68 or score <= best:
            continue
        best, candidate = score, r["jobId"]
        cues = []
        if visual >= 0.68:
            cues.append("similar frames")
        if speech >= 0.75:
            cues.append("similar speech")
        if text >= 0.8:
            cues.append("similar on-screen text")
        if r.get("duration") and abs(result["duration"] - r["duration"]) > 1.6:
            cues.append("duration differs")
        if r["copy"] is not None and (normalized(r["copy"]) != normalized(ad["copy"]) or ad["headline"]):
            cues.append("copy or headline differs")
        reason = "Possible variant or re-encode · " + ", ".join(cues) + ". Verify side by side."
    if candidate:
        return "modified", reason, candidate
    if not exhaustive or any(not r["marks"] for r in rows) or result["coverage"]:
        return "unverified", "Evidence is incomplete. No reliable match yet.", ""
    return "unmatched", "No match among this publisher’s released ACP Auto submissions.", ""
