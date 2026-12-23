# AdChecked Partner API v1

The Partner API lets another server submit video, image, or copy-only creatives or read explicitly shared offer history from the same review pipeline used by the AdChecked application. Processing is asynchronous: a submission returns immediately with a review ID, and the caller polls or receives a signed webhook before downloading results.

## Access and credentials

Production base URL:

```text
https://api.adchecked.com/api/v1
```

Kissterra's public integration guide and the API schema are available without signing in. The admin console also includes developer tools.

- [Public Kissterra creative approval guide](https://api.adchecked.com/docs/kissterra/)
- Admin developer guide: `https://admin.adchecked.com/developers/api?view=guide`
- Admin interactive request console: `https://admin.adchecked.com/developers/api?view=reference`
- Machine-readable schema: `https://api.adchecked.com/api/v1/openapi.json`

An administrator creates an account in **Settings → API access**, chooses offer access and limits, and issues one or more API keys. Internal accounts can also receive explicit **Shared internal review history** access for selected offers. The full key is shown once. Store it only in the integrating service's secret manager and send it on every request:

```http
Authorization: Bearer vc_live_...
```

Keys are hashed before storage and can be independently scoped, expired, and revoked. Available scopes are:

| Scope | Access |
| --- | --- |
| `reviews:create` | Submit reviews and upload creative chunks |
| `reviews:read` | Read owned reviews plus explicitly authorized shared-offer results |
| `history:read` | Browse owned history or an explicitly authorized offer's shared history |
| `evidence:read` | Read transcripts, OCR, visual observations, thumbnails, source media, and evidence frames |
| `reports:download` | Download JSON and offer-specific PDF reports |
| `scans:write` | Upload live ad media, calculate fingerprints, and create reviews when content changes |
| `scans:read` | Read the account's current ad fingerprints and observation history |
| `reviews:release` | Release a completed, owned creative to an entitled advertiser |
| `advertiser:manage:{client_id}` | Manage one advertiser’s guidelines, modes, retries and overrides. Requires shared history for that advertiser and an explicit grant on the key |
| `approvals:write:kissterra` | Decide as Kissterra on creatives released to that advertiser. Requires shared Kissterra history and an explicit grant on the key |
| `approval-emails:send` | Send the advertiser an approval invitation for a released creative |
| `reviews:delete` | Permanently delete owned terminal reviews |

The admin account can use **Unlimited monthly reviews** and **Unlimited queued submissions**. These remove per-account admission quotas; they do not remove file-size limits or the platform's bounded worker concurrency.

## Browser origins and media downloads

Configure **Settings → API access → select/create partner → Allowed websites (CORS)**.
Enter one exact origin per line, for example `https://lemonmaxx.com` and
`http://localhost:9002`. A trailing slash is normalized; paths, query strings,
credentials, and wildcards are rejected. HTTPS is required except for HTTP on
`localhost`, `127.0.0.1`, or `[::1]`. Scheme and port matter; `https://www.lemonmaxx.com`
is a different origin and must be added separately if used.

Saving applies immediately to all keys for that partner. Removing an origin or
suspending the partner removes browser access. Preflight requests carry no API
key; the subsequent authenticated request checks that its origin belongs to the
key's partner. An origin allowed for another partner does not grant access.
The built-in AdChecked documentation console remains allowed. This setting only
applies to `/api/v1`; it does not expose the admin or advertiser APIs.

Keep production keys in your backend and proxy resources to the browser.
Server-to-server requests without an Origin header do not need an entry here.
CORS is browser policy, not a replacement for authentication or tenant permissions.

Use returned `media_url`, `evidence.frames[].url`, or `evidence_frames[].url`,
resolved against `https://api.adchecked.com`. Supported paths are:

- `/api/v1/reviews/{review_id}/media` for the original creative (when retained).
- `/api/v1/reviews/{review_id}/frames/{filename}` for evidence frames.

Both need `Authorization: Bearer ...`, `evidence:read`, and access to the review.
Never prepend the API hostname to `/tmp/vibe-check/...` or a metadata filename:
those are server file references, not HTTP routes. Allowlisting a website cannot
fix an invalid resource path. A completed review can still have unavailable or
expired media; inspect the API response status as well as browser CORS errors.

## Admin history sources

API settings has separate **Production** and **Testing** views. Choose **Account type**
when creating or editing a partner. Existing accounts default to Production. Testing
accounts stay out of the normal review source picker; use **View test review history**
on the saved account to browse their reviews separately. Changing account type groups
the existing account and its history without deleting reviews or rotating its keys.

Testing is an organizational category, not a simulated or free sandbox. It uses the
same API endpoints, authentication, real review processing, and configured limits.
Create a separate Testing account and key for development to keep that activity apart
from the production integration. Account type does not change permissions or reactivate
a suspended account.

Review history opens on **Digital Nudge**, covering internal dashboard uploads,
Drive imports, and internal automations. The Source selector switches to each
API partner or external publisher, with pagination scoped to that submitter.
Which offer is evaluated and who later reads a shared report do not change its
source. Partner and publisher access permissions remain independent of this admin view.

## Automatic advertiser approvals

Advertisers can use **Automatic approvals** and **Guidelines** in their portal. To delegate these controls to a server, grant the account shared history and issue a key with the specific management scope, such as `advertiser:manage:kissterra`. Add `reviews:read` for decision lookups and `history:read` for lists. Existing keys keep their original permissions.

Every path below is relative to `/api/v1/advertisers/{client_id}`. Read the current version before writing. A stale `expected_version` returns 409. Fetch the new version and reconcile the changes before retrying.

| Request | Behavior |
| --- | --- |
| `GET /approval-settings` | Returns the advertiser default `mode`, `version` and `subscribed`. |
| `PUT /approval-settings` | Send `{"mode":"automatic","expected_version":0}` if the current version is 0. Optionally include `subscribe` to enable or disable signed updates for this advertiser. Enabling requires a configured webhook and signing secret. |
| `GET /guidelines` | Read the current default policy. |
| `PUT /guidelines` | Replace the policy using `official_guidelines`, `internal_overrides`, `enabled` and `expected_version`. Each rule has `override_id`, `title`, `guidance`, `rationale` and `enabled`. Preserve any rules you want to keep. |
| `GET /verticals` | List categories, their versions and rules. The response uses camelCase field names. |
| `PUT /verticals/{vertical_id}` | Send the same fields as the default policy plus `name` and `include_default`. Use version 0 for an unsaved category. |
| `GET /guidelines/versions/{version}` | Preview an earlier revision. Add `?vertical=auto-insurance` for a category. To restore, save the desired fields with the current version. This creates a new revision. |
| `POST /reviews/{review_id}/retry` | Queue a failed verification again. Returns 202 when queued or 409 if ineligible. |

These settings control the advertiser default. Advertisers can configure [publisher overrides](publisher-workspaces.md#publisher-approval-modes) in their portal. Updating the default preserves those overrides.

Kissterra starts in `automatic` mode. Other advertisers start in `manual`. `automatic` and `balanced` start an independent check when a creative is released. It uses saved copy, sampled frames, text recognition and transcripts against current applicable guidelines. Disagreement, a yellow result or changed rules prompt a final review. A verified green approves and a confirmed red rejects. A final yellow approves in Automatic and waits for a person in Balanced. The legacy input `strict` maps to `automatic` for settings and new checks. Historical checks retain their original mode. Manual skips automatic decisions. A technical failure or incomplete evidence keeps the decision pending even in Automatic. Temporary failures retry automatically. A manual override takes precedence. Completed decisions are unaffected by later settings changes.

Read `GET /api/v1/reviews/{review_id}/approval?offer_id={client_id}` for the current decision. The initial colour remains in `overall_status`. The optional `verification` includes the mode and state (`queued`, `checking`, `retrying`, `failed`, `attention`, `complete`, `overridden` or `cancelled`). Authorized management keys also receive the policy versions, independent assessment (`second`) and final assessment when required (`tie`). When an override exists, use the top-level decision.

## Shared advertiser decisions

Use a key with shared Kissterra history and `history:read` with `GET /reviews?offer_id=kissterra` for all reviews released to Kissterra, including portal and Buddy submissions. The unfiltered `GET /reviews` continues to list the key’s own submissions. For one row use `GET /reviews/{review_id}/approval?offer_id=kissterra`. Shared access is read-only and follows the advertiser’s release visibility.

Both responses include `file_name`, `review_id`, `offer_id`, `batch_id` (nullable), `created_at` (submission time), `overall_status` (the automated colour), `decision` (pending, approved or disapproved), `decided_at`, `reviewer`, `feedback_note`, and `feedback_reason`. Timestamps are Unix milliseconds. The reviewer identifies the automatic reviewer, portal login or API key that last changed the decision. Earlier decisions have no recorded reviewer. Missing attribution, feedback and decision times are null. Match the filename to a board card and save the review and offer IDs to distinguish repeat uploads.

For incremental sync, fetch the full list once and save the **first page’s** `sync_started_at` after every page has been stored successfully. On the next sync pass it as `updated_after` on the same offer (and vertical, if used). The inclusive millisecond filter returns currently visible reviews changed since that time, including changed decisions and resets. Follow `next_cursor` with the same filters until `has_more` is false, then advance to that run’s first-page timestamp. Upsert by review and offer ID. Periodically reconcile against a complete list to remove retracted or deleted reviews, which drop out of the visible set. Start with a full list to capture decisions that predate change tracking.

### Submit a decision as Kissterra

The [Kissterra integration guide](https://api.adchecked.com/docs/kissterra/#submit-a-decision-as-kissterra) includes approval and rejection examples.

Use the review ID from `GET /reviews?offer_id=kissterra`. Retrieve its `media_url` with the same Bearer key when present. After checking the creative, send one decision to AdChecked:

```bash
curl --fail-with-body -X PUT "https://api.adchecked.com/api/v1/reviews/${REVIEW_ID}/approval" \
  -H "Authorization: Bearer ${ADCHECKED_API_KEY}" \
  -H 'Content-Type: application/json' \
  --data '{"offer_id":"kissterra","decision":"disapproved","feedback_reason":"partner_preference","feedback_note":"Please remove the price claim."}'
```

Use `approved` or `disapproved`. The account needs shared history and a key with `advertiser:manage:{client_id}`. The existing `approvals:write:kissterra` permission also supports Kissterra decisions. A completed review must be visible to the advertiser. This permission is opt-in and only applies to that advertiser. A reader such as an internal reporting tool can continue to use the shared-history and approval GET endpoints.

The dashboard feedback rules apply to API decisions. Include `feedback_reason` when approving a red result or disapproving a green result. For `false_positive`, `confirmed_issue`, `missed_policy_issue`, or `partner_preference`, also send a trimmed `feedback_note` of at least three characters. For `one_off_exception` or `business_decision`, the note is optional. Notes accept up to 1,000 characters. Optionally send `feedback_scope` (`this_creative` or `similar_creatives`) and a zero-based `finding_index` for an existing finding (0–24).

HTTP 200 returns the saved decision in the same format as the approval GET endpoint. Both dashboards read that decision. Repeating identical decision and feedback preserves its original timestamp and attribution. A changed decision or feedback updates the record and retains the preceding decision in its history. After an uncertain response, read the current decision before resending if someone may have edited it in the portal.

A missing or invalid key returns 401, insufficient permission returns 403, an unavailable creative returns 404, and invalid feedback or unsupported decision values return 422. A 503 is temporary. Refresh from the approval GET endpoint before retrying.

## ACP shared-review dashboard

Use the shared-history endpoint to populate ACP's creative list. The filename is display metadata, not a media identifier; always use `review_id` and the protected URLs returned by the API.

```bash
curl 'https://api.adchecked.com/api/v1/reviews?offer_id=acp&limit=50' \
  -H 'Authorization: Bearer YOUR_API_KEY'
```

The same ACP access covers auto and home creatives. Add `vertical=auto-insurance`
or `vertical=home-insurance` to select one category; omit `vertical` to return both.
No new API key or `hcp` offer is needed. For example, to pull home creatives:

```bash
curl 'https://api.adchecked.com/api/v1/reviews?offer_id=acp&vertical=home-insurance&limit=50' \
  -H 'Authorization: Bearer YOUR_API_KEY'
```

`vertical` requires `offer_id` and the account's existing shared-history permission.
Using it without `offer_id` returns `400`; an unsupported category returns `422`.
Filtering happens before pagination. Follow `next_cursor` while `has_more` is true,
keeping `offer_id` and `vertical` unchanged; reset the cursor when changing filters.
Only creatives released to the selected advertiser are included. If no creatives match, the response has an empty `data` array, `has_more: false` and a null `next_cursor`.

Each completed row includes a compact, offer-specific result preview:

```json
{
  "access_type": "shared_offer",
  "review_id": "56b8e68d0c3c4d7b935b6d85055bee31",
  "file_name": "creative.mp4",
  "vertical": "auto-insurance",
  "batch_id": null,
  "status": "complete",
  "report_ready": true,
  "overall_status": "yellow",
  "summary": "Two claims need additional qualification.",
  "finding_count": 2,
  "top_findings": ["Claim one", "Claim two"],
  "result_url": "/api/v1/reviews/56b8e68d0c3c4d7b935b6d85055bee31/result?offer_id=acp",
  "thumbnail_url": "/api/v1/reviews/56b8e68d0c3c4d7b935b6d85055bee31/thumbnail",
  "media_url": "/api/v1/reviews/56b8e68d0c3c4d7b935b6d85055bee31/media"
}
```

`status` describes processing: `complete` means the analysis finished. `overall_status` is the compliance result and is always `green`, `yellow`, or `red` when a result is ready. While a review is processing, `overall_status`, `summary`, and `finding_count` are `null`, and `top_findings` is empty.

`vertical` is the creative's saved insurance category, using the same legacy filename
classification as the dashboard where necessary. It does not select a different policy.
`batch_id` is the originating batch ID, or `null` for a standalone review. Use it to
group the accessible rows in your dashboard; it does not grant access to the batch's
private creatives or to internal batch endpoints. Both fields also appear in review
status responses and in the `review` object returned with full results. Shared dashboard
creatives should use the returned `result_url`; `/jobs/{job_id}` remains limited to
batches and jobs owned by the API partner.

Returned paths are relative to `https://api.adchecked.com`. Use `summary` and `top_findings` in the list and request `result_url` only when a user opens the full detail view.

Thumbnail and media requests require the same Bearer header:

```bash
curl 'https://api.adchecked.com/api/v1/reviews/REVIEW_ID/thumbnail' \
  -H 'Authorization: Bearer YOUR_API_KEY' \
  --output thumbnail.jpg

curl 'https://api.adchecked.com/api/v1/reviews/REVIEW_ID/media' \
  -H 'Authorization: Bearer YOUR_API_KEY' \
  -H 'Range: bytes=0-1048575' \
  --output media-part.bin
```

The media endpoint supports `GET`, `HEAD`, and standard single HTTP byte ranges so video players can seek. It is available when a review retains a linked, downloadable Google Drive source; otherwise `media_url` is `null`.

Keep the API key in the ACP backend. Browser `<img>` and `<video>` elements cannot safely attach a secret Bearer header, so ACP should expose its own authenticated same-origin proxy. That proxy should forward the browser's `Range` header and preserve AdChecked's `200`/`206` status plus `Content-Type`, `Content-Length`, `Content-Range`, and `Accept-Ranges` response headers.

## LemmonMaxx batch jobs and asset cards

The four-endpoint workflow accepts **1–300 creatives per batch**, evaluates only the requested offer, and provides lightweight card colors plus full asset details. Existing API keys work with their existing scopes and account limits; no key rotation is needed.

### 1. Submit a batch for one offer

```bash
curl -X POST 'https://api.adchecked.com/api/v1/jobs' \
  -H 'Authorization: Bearer YOUR_API_KEY' \
  -H 'Content-Type: application/json' \
  -H 'Idempotency-Key: lemmonmaxx-batch-001' \
  --data '{
    "offer_name": "acp",
    "creatives": [
      {"asset_id":"asset_12345","creative_name":"Monday Video","media_url":"https://cdn.example.com/creative.mp4"},
      {"asset_id":"asset_12346","creative_name":"Monday Image","media_url":"https://cdn.example.com/creative.png"}
    ]
  }'
```

Required scope: `reviews:create`. `offer_name` accepts an enabled offer ID or its exact display name, ignoring case and repeated whitespace. Use authenticated `GET /api/v1/offers` (`reviews:read`) to discover valid `offer_id`, `offer_name`, and `policy_version` values. Unknown, ambiguous, or disabled names return `422`; an offer outside the account's entitlement returns `403`. There is no fallback to a different offer. The selected policy and override snapshot is frozen at submission and reused for retries. No other offer is evaluated or included in the batch's findings.

Each creative requires a nonempty `asset_id` (up to 200 characters), `creative_name` (300), and public HTTPS `media_url` (4,000). Asset IDs must be unique within a batch. Empty batches, more than 300 items, duplicate IDs, and unexpected fields return `422` before any job is created.

Batch admission is atomic: all creatives are saved in Convex with their ownership, IDs, policy snapshot, and quota reservation before HTTP `202`. Monthly and queued-submission limits count each creative; a batch exceeding either limit returns `429` with `Retry-After: 60`, and none of it is accepted. LemmonMaxx's unlimited admission settings allow 300-item batches while execution remains bounded by worker capacity.

The response includes:

```json
{
  "job_id": "batch_0123456789abcdef0123456789abcdef",
  "status": "queued",
  "total": 2,
  "counts": {"queued": 2, "processing": 0, "completed": 0, "failed": 0},
  "offer_id": "acp",
  "offer_name": "ACP",
  "progress": 0,
  "status_url": "/api/v1/jobs/batch_0123456789abcdef0123456789abcdef",
  "assets": [
    {
      "asset_id": "asset_12345",
      "review_id": "11111111111111111111111111111111",
      "job_id": "batch_0123456789abcdef0123456789abcdef",
      "creative_name": "Monday Video",
      "status": "queued",
      "color": null,
      "clean": null,
      "finding_count": null,
      "report_ready": false,
      "result_url": "/api/v1/assets/asset_12345/result?review_id=11111111111111111111111111111111"
    }
  ]
}
```

The example abbreviates `assets`; the real response includes every asset in submission order, plus offer metadata, progress, message, status URL, and timestamps on each card. Processing can start before the response is read, so some states may already be `processing`.

Always supply `Idempotency-Key` (visible ASCII, at most 200 characters). Repeating the same batch payload and key returns the original batch with its current status without downloading again, charging quota again, or creating duplicates. Reusing the key with a changed payload returns `409`. Retrying failed creative analysis requires a new key. Keys are isolated per partner; batch keys and legacy single-review keys use separate namespaces.

Media downloads happen **after** acceptance. URLs must stay publicly downloadable while queued and throughout automatic retries. Downloads verify public destinations, redirects, file signatures (MP4, JPG, PNG, WebP), and the account's file-size limit. An inaccessible or invalid file fails its asset, while other assets continue. A failed analysis is an execution failure, not a red compliance result.

### 2. Fetch batch status

```http
GET /api/v1/jobs/{job_id}
Authorization: Bearer YOUR_API_KEY
```

Required scope: `reviews:read`. Pass the returned `batch_…` ID. The response has the same batch/card shape as submission:

| Status | Meaning |
| --- | --- |
| `queued` | Every asset is waiting to execute. |
| `processing` | Some work has started and at least one asset remains unfinished. |
| `completed` | Every asset finished successfully, regardless of its compliance color. |
| `failed` | Every asset is terminal and at least one failed. Successful assets remain readable. |

`counts` and individual asset states distinguish partial failures. Individual assets can be opened before the entire batch finishes. Poll every five seconds or slower. A partner cannot read another partner's batch, even if it has shared-offer history access.

### 3. Refresh card colors

```bash
curl -X POST 'https://api.adchecked.com/api/v1/assets/status-colors' \
  -H 'Authorization: Bearer YOUR_API_KEY' \
  -H 'Content-Type: application/json' \
  --data '{"asset_ids":["asset_12345","asset_12346"],"offer_name":"acp"}'
```

Required scope: `reviews:read`. Accepts exactly one of `{"asset_id":"…"}` or `{"asset_ids":["…"]}`; a raw JSON array `["asset_12345","asset_12346"]` is also supported. Maximum 300 IDs per request. Optional `offer_name` selects the latest submission for that offer. Without it, the latest submission for each asset wins, including a newer pending or failed submission. Responses always use `data`, in request order:

```json
{
  "data": [
    {"asset_id":"asset_12345","status":"completed","color":"green","clean":true,"finding_count":0,"review_id":"11111111111111111111111111111111","job_id":"batch_0123456789abcdef0123456789abcdef","offer_id":"acp"},
    {"asset_id":"asset_12346","status":"processing","color":null,"clean":null,"finding_count":null,"review_id":"22222222222222222222222222222222","job_id":"batch_0123456789abcdef0123456789abcdef","offer_id":"acp"}
  ]
}
```

Completed analysis returns `green` (clean), `yellow` (needs review), or `red` (critical issue). `clean` is true only for a green result with zero findings. Legacy amber/orange results normalize to yellow. Queued, processing, failed, unknown, or deleted assets return `color: null`; they never appear clean by default. Unknown/deleted/other-partner assets use `status: "not_found"` and null IDs. This endpoint reads indexed compact records without loading transcripts, evidence, or full reports.

### 4. Open asset details

```http
GET /api/v1/jobs/{asset_id}/result
Authorization: Bearer YOUR_API_KEY
```

Required scopes: `reviews:read` and `evidence:read`. The equivalent, unambiguous path is `GET /api/v1/assets/{asset_id}/result`; the `result_url` returned for each card uses it and pins the exact `review_id`.

One asset can have many submissions over time or for different offers. A plain asset lookup selects its **latest submission**, even if unfinished. Add `offer_name` to select its latest submission for one offer, or `review_id` to pin an exact submission. The review ID must belong to both this asset and this API partner. URL-encode asset IDs; use the `/assets/` path for IDs containing slashes or resembling AdChecked's 32-character hexadecimal review IDs. On the legacy `/jobs/{id}/result` route, a 32-character hexadecimal ID without selectors is interpreted as a review job ID.

The response contains the asset card fields plus:

- `result`: complete structured evaluation for the requested offer, including summary, source-specific evaluation, risk assessment, and exact `findings` with policy references and remediation. A clean result has `overall_status: "green"` and `findings: []`.
- `transcript`: extracted timestamped audio transcript (also in `evidence.audio_transcript`); silent/image creatives may have no speech.
- `evidence`: media metadata, OCR, visual observations, limitations, submitted context, and protected frame URLs.
- `evidence_status`: `available`, `expired`, or `unavailable`; `evidence_expires_at` is a Unix timestamp in milliseconds or null.

An unfinished result returns `409` with `Retry-After: 5`; a failed result returns `409` without suggesting that a result will become ready. Unknown or foreign assets return `404`. Transcripts/evidence follow the partner's retention window. After expiry, the durable compliance report remains available while `transcript` and `evidence` are null and `evidence_status` is `expired`.

### Single-creative compatibility

The existing JSON object with `asset_id`, `creative_name`, and `media_url` remains supported. It now accepts optional `offer_name` to evaluate one offer. Omitting it preserves the original multi-offer behavior. A single submission still returns its review job ID, and `GET /jobs/{job_id}` plus `GET /jobs/{job_id}/result` retain their original contract and scopes. Single submissions validate and download the media before returning `202`; use a one-item batch for durable acceptance before download.

### Queue operation

The existing Cloudflare containers process durable batch jobs in their normal bounded worker slots. A scheduled dispatcher wakes the configured backend shards for waiting work. Convex claims, heartbeats, and fencing tokens recover interrupted work and prevent expired attempts from overwriting current status, reports, or evidence. Transient failures retry up to three total attempts; invalid media fails without repeated analysis. This reuses the configured compute capacity rather than requiring a new service or an unbounded number of concurrent model calls.

## LemmonMaxx live-creative scans

LemmonMaxx should download the media file that Meta is currently serving for an ad and send that file to `POST /scans/creative`. The stable `ad_id` must be Meta's ad ID or another immutable LemmonMaxx identifier—not the creative name.

```bash
curl -X POST 'https://api.adchecked.com/api/v1/scans/creative' \
  -H 'Authorization: Bearer YOUR_API_KEY' \
  -H 'X-Vibe-Ad-Id: 23851234567890123' \
  -F 'creative=@current-ad-1.mp4' \
  -F 'ad_id=23851234567890123' \
  -F 'creative_name=Ad 1' \
  -F 'campaign_id=23850000000000000' \
  -F 'ad_set_id=23851111111111111' \
  -F 'ad_copy=The primary text currently running on Meta' \
  -F 'headline=The current headline' \
  -F 'call_to_action=LEARN_MORE' \
  -F 'destination_url=https://example.com/landing-page'
```

`X-Vibe-Ad-Id` must exactly match the `ad_id` form field. The edge uses it to spread different ads across the configured backend shards while keeping repeated scans of one ad on a stable shard.

AdChecked streams the upload to temporary storage while calculating SHA-256 directly from the exact media bytes. This hash step does not run OCR, transcription, vision, or an LLM. A second hash covers the ad copy, headline, description, call to action, destination URL, review options, custom context, applicable offer-policy versions, and calibration snapshot.

The two hashes are combined and compared atomically with the last observation for the same API partner and `ad_id`:

- HTTP `202` with `review_created: true` means the ad is new, its media changed, a review field or policy changed, or a failed review needs a retry. The normal AdChecked pipeline is queued.
- HTTP `200` with `review_created: false` and `change_status: unchanged` means the content is unchanged. The existing review is returned and no AI pipeline runs.
- Every accepted request records a tenant-owned observation, including unchanged scans, so LemmonMaxx has an audit trail. Observation history follows the partner's configured retention window; the current state for each ad remains available.

The response always includes `media_sha256`, `fields_sha256`, `content_fingerprint`, `observation_id`, `review_id`, `status_url`, and `result_url`. Possible `change_status` values are `new`, `unchanged`, `media_changed`, `fields_changed`, `media_and_fields_changed`, and `retry`.

Read current and historical state with:

- `GET /scans/ads?limit=50&cursor=...`
- `GET /scans/ads/{ad_id}`
- `GET /scans/ads/{ad_id}/observations?limit=50&cursor=...`

All comparisons and history are isolated by API partner. A different partner cannot read, reuse, or infer another partner's ad or review. Exact-byte hashing is deliberately conservative: if Meta re-encodes an otherwise similar video, the bytes change and AdChecked runs a new review rather than risking a missed replacement.

## Submit and read a review

Send an `Idempotency-Key` on every submission. Reusing the same value for the same account returns the first review instead of creating another one.

```bash
curl -X POST 'https://api.adchecked.com/api/v1/reviews' \
  -H 'Authorization: Bearer YOUR_API_KEY' \
  -H 'Idempotency-Key: creative-2026-08-21-v1' \
  -F 'creative=@creative.mp4' \
  -F 'external_id=your-creative-id' \
  -F 'ad_copy=Optional accompanying platform copy'
```

Omit `creative` and provide non-empty `ad_copy` for a copy-only review. Optional fields are `policy_text`, `notes`, `manual_transcript`, `frame_interval_seconds`, and `scene_detection`. Custom `policy_text` is accepted only when the account has that entitlement. Offer eligibility is controlled by the administrator; an API caller cannot activate a disabled or unconfigured offer.

A successful request returns HTTP `202`:

```json
{
  "review_id": "ab12...",
  "external_id": "your-creative-id",
  "status": "queued",
  "progress": 0,
  "status_url": "/api/v1/reviews/ab12...",
  "result_url": "/api/v1/reviews/ab12.../result"
}
```

Poll the returned status URL. Once `report_ready` is `true`, retrieve:

- `GET /reviews/{review_id}/result` for status, the complete structured compliance report, and artifact links;
- `GET /reviews/{review_id}/evidence` for the submitted context, media metadata, timestamped transcript, OCR, visual observations, limitations, and protected frame URLs;
- `GET /reviews/{review_id}/report.json` for a downloadable JSON report;
- `GET /reviews/{review_id}/report.pdf?offer_id=...` for an offer-specific PDF;
- `GET /reviews/{review_id}/thumbnail` or `/frames/{filename}` for protected evidence images.
- `GET` or `HEAD /reviews/{review_id}/media` for a linked Google Drive creative with byte-range streaming.

Every access check is enforced server-side. A key receives `404` for another account's review unless its partner account has explicit shared-history access to an offer evaluated by that review. Shared access returns only an authorized offer's report; it never grants access to another offer result stored on the same review.

## Request advertiser approval

1. Use `GET /offers` for your client selector. Submit to `POST /jobs` with an `offer_name`, your own `asset_id`, and a downloadable media URL, or send `offer_name` with a file or copy to `POST /reviews`. Keep each creative’s `review_id` alongside your asset ID.
2. Wait for processing to complete. The completion webhook reports processing status. A green automated result alone does not record an advertiser decision.
3. Call `POST /reviews/{review_id}/release` with `{"offer_id":"kissterra"}` using the `reviews:release` scope. This releases one completed creative to that advertiser. Repeating the call is safe. A first release returns `released: 1` and a repeat returns `released: 0`.
4. For an optional manual invitation, call `POST /reviews/{review_id}/approval-email` with `{"offer_id":"kissterra","to":["reviewer@example.com"]}`, the `approval-emails:send` scope, and an `Idempotency-Key` unique to the invitation. AdChecked sends a link to the advertiser’s authenticated decision page. Reuse the same key and recipients after a timeout. A replay returns the saved delivery status. If delivery is `sending` or `uncertain`, check the original delivery before issuing another invitation. `sent` means the email provider accepted it.
5. Poll `GET /reviews/{review_id}/approval?offer_id=kissterra` with `reviews:read` while awaiting a decision (for example, once a minute). The response includes `external_id`, `released`, `decision` and `decided_at` (Unix milliseconds or null). A client may approve, disapprove or reset to pending. Forward to your downstream tool when `released` is true and `decision` is `approved`. Deduplicate the handoff using the review and offer IDs.

Release and email apply to your partner account’s own submissions and entitled offers. The approval read also supports reviews released to an explicitly shared offer. Shared-history access alone does not grant approval workflow permissions. The release and email scopes must be explicitly granted to a key. Send the Bearer token from your server.

## Resumable uploads

Use the chunk API for large or unreliable uploads:

1. `POST /uploads` with JSON `{ "file_name": "creative.mp4", "content_type": "video/mp4", "size": 123456 }`.
2. Upload every byte range to `PUT /uploads/{upload_id}/chunks/{chunk_index}` using the returned `chunk_size`.
3. Call `POST /uploads/{upload_id}/complete` as multipart form data with review fields and an `Idempotency-Key`.

Chunks are retryable and an already-complete chunk is accepted idempotently. Incomplete upload sessions expire after one hour. The configured account upload maximum and the platform maximum both apply.

## History, deletion, and retention

`GET /reviews?limit=50&cursor=...` returns cursor-paginated partner-owned history when the key has `history:read`. An internal account with configured shared-history access can add `offer_id`, for example `GET /reviews?offer_id=acp&limit=50`, to list durable reviews released to that offer across submission sources. History rows include the compact traffic-light preview and protected artifact URLs described above. Use the returned review ID with the normal status and report endpoints. On a shared multi-offer review, add `offer_id` to the result or JSON-report request to select one of the account's authorized offers.

CoveragePro is authorized for shared ACP history. LemmonMaxx is authorized for shared ACP, Kissterra, Lead Economy, and Smart Financial history. These permissions are attached to the partner accounts, so existing keys inherit them without rotation as long as the key has the required read scope.

Shared history is read-only. `DELETE /reviews/{review_id}` requires `reviews:delete` and still accepts only terminal reviews originally submitted by that API partner. Expanded evidence bundles are also owner-only; a shared dashboard review exposes its durable offer report and retained thumbnail/frame artifacts, not a reconstructed transcript or OCR bundle.

Reports remain in the normal durable review store. The expanded API evidence bundle follows the account's configured 1–365 day retention window and returns HTTP `410` after expiry. Uploaded media and working extraction files remain temporary and are removed after processing.

## Signed webhooks

Decision changes emit `approval.updated` to the submitting partner’s configured webhook and to the advertiser’s subscribed webhook. The payload’s `data` contains `review_id`, `offer_id`, `decision` and `automated`. Deduplicate using `event_id`. Before acting, read the latest decision to account for resets or out-of-order delivery. A completion event alone cannot authorize a release.

An administrator may save a public HTTPS webhook URL and create a signing secret. AdChecked sends `review.completed` or `review.failed` events. Redirects are not followed, private/local destinations are rejected, and failed deliveries are retried with backoff up to five attempts.

Webhook headers include:

```text
x-vibe-event-id: evt_...
x-vibe-timestamp: 1787328000
x-vibe-signature: v1=<hex HMAC-SHA256>
```

Verify the signature over the timestamp, a period, and the exact raw request body:

```python
import hashlib
import hmac

expected = hmac.new(
    WEBHOOK_SECRET.encode(),
    timestamp.encode() + b'.' + raw_body,
    hashlib.sha256,
).hexdigest()

if not hmac.compare_digest(f'v1={expected}', signature_header):
    raise ValueError('Invalid webhook signature')
```

Reject stale timestamps in the receiving application and deduplicate events with `x-vibe-event-id`. Return any `2xx` response only after the event has been durably accepted.

## Operational behavior

- Authentication failures return `401`; missing scopes and suspended access return `403`.
- Account quota or queued-submission limits return `429` with `Retry-After`.
- Results or evidence that are still processing return `409` with `Retry-After`.
- Media supports `HEAD` and one standard `Range: bytes=...` request; an invalid range returns `416`.
- Every V1 response includes `x-request-id` and `cache-control: no-store`.
- API keys must stay on a server. They are not safe to embed in a browser, mobile app, extension, or distributed desktop binary.
