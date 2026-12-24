# AdChecked

[![Deploy](https://github.com/AliKhairreddin/vibe-check/actions/workflows/deploy.yml/badge.svg)](https://github.com/AliKhairreddin/vibe-check/actions/workflows/deploy.yml)

AdChecked is a cloud-native ad-compliance review system for video, image, and copy-only creatives. It converts raw media into compact, traceable evidence—metadata, sampled frames, OCR, transcript segments, and visual observations—then produces a structured decision-support report against saved publisher guidance and optional campaign-specific policies.

**Production:** [adchecked.com](https://adchecked.com) · [Client portal](https://app.adchecked.com/login) · [Admin console](https://admin.adchecked.com/login) · [Partner API](https://api.adchecked.com/api/v1)

> **Status:** Deployed internal MVP. Reports support human review; they are not official publisher approval and should not be treated as legal advice.

## Why This Project Exists

Creative review is slow when a reviewer must separately inspect video frames, on-screen text, spoken claims, captions, and policy documents. AdChecked turns that fragmented process into a repeatable pipeline while preserving the evidence behind every result.

The system is intentionally hybrid:

- deterministic media tooling extracts observable facts;
- bounded AI stages interpret only compact evidence;
- durable job records make batch progress and final reports recoverable;
- uncertain or ambiguous source matches fail safely instead of guessing.

## Interactive demo

[Explore the demo](https://app.adchecked.com/demo) without signing up. Choose a publisher, advertiser, administrator, or employee experience with private fictional data. Edits persist for 24 hours; external actions and AI processing are simulated. See [demo isolation, lifecycle, and limits](docs/demo-workspaces.md).

## What It Does

- Accepts MP4, JPG, PNG and WebP creatives. Publishers can also submit standalone headlines or public HTTPS landing pages in batches of up to 300, one item per non-empty line. Ad copy keeps multiple paragraphs together.
- Reviews static HTML text and up to six content images on each landing page, including OCR and visual observations. Requests follow validated public HTTPS redirects. The worker skips scripts, linked pages, interactive states and layout. Pages that cannot be read fail explicitly. Incomplete image coverage requires review.
- Saves each submitted page snapshot as private review evidence. Reading a report reuses that capture. Submit the URL again to review a changed page. Avoid signed URLs, private links and credentials.
- Extracts media metadata with `ffprobe`, audio and frames with `ffmpeg`, and OCR-ready imagery with Pillow/OpenCV.
- Runs PaddleOCR PP-OCRv6 small, timestamped speech-to-text, and a capped sampled-frame vision pass.
- Produces strict JSON reports with separate creative and ad-copy results.
- Evaluates one evidence bundle against every active offer with saved guidelines; inactive or unconfigured offers remain visible as N/A.
- Applies offer-scoped current internal rules above source guidelines on exact conflicts, while recording every permitted exception that changes a run decision.
- Uses a three-level action model: green for ready-to-run results including optional recommendations, yellow for routine fixes or review, and red only when a deterministic server guard verifies an approved severe consequence in the controlling effective policy.
- Handles files up to 400 MB through retryable 8 MB chunks.
- Admits up to ten browser uploads at once and processes production review jobs with five workers (configurable from one to eight).
- Persists batches, job state, report JSON, and source metadata in Convex.
- Supports folder-first Google Drive browsing, whole-folder selection, drill-down file selection, and exact-ID deduplication.
- Sends client-by-client red/yellow/green Telegram totals with filtered review links after every batch item finishes, plus durable lifecycle and issue alerts. See [Telegram notification coverage](docs/telegram-notifications.md).
- Generates combined PDFs with offer labels and partner-specific PDFs without the partner name inside the pages; partner names remain in download filenames.
- Provides an offer-filtered dashboard, cursor-paginated history, recoverable history removal, and direct report/source links.
- Saves disabled-by-default Drive review automations with timezone, weekday, time, subfolder, and filename-glob controls.
- Accepts automatic live-ad observations from the bundled Chrome extension, deduplicates media by normalized creative name, and reviews each unique primary text separately as copy-only evidence.
- Shows accounts observed by media buyers today on a dedicated Live Scans page and sends completed live creative/copy findings to Telegram.
- Exposes a versioned, account-isolated Partner API with scoped keys, resumable uploads, signed completion webhooks, durable expanded evidence, retention controls, and optional unlimited internal usage.

## Architecture

```mermaid
flowchart LR
    U["React review workspace"] --> W["Cloudflare Worker"]
    W --> C["FastAPI container"]
    C --> M["ffmpeg / ffprobe"]
    C --> O["OCR + speech-to-text"]
    C --> V["Capped vision pass"]
    M --> E["Compact evidence bundle"]
    O --> E
    V --> E
    E --> L["Structured LLM review"]
    C <--> D["Convex jobs and reports"]
    C <--> G["Google Drive read-only import"]
    C --> T["Telegram batch notification"]
```

### Runtime Boundaries

- **Cloudflare Worker:** serves the built frontend and proxies `/api/*` requests.
- **Cloudflare Container:** runs FastAPI plus native media/OCR dependencies.
- **Convex:** stores durable workflow state and report data, not uploaded media.
- **Temporary container storage:** holds uploaded creatives and derived artifacts only while a job is running.

R2 is intentionally not required. Uploaded creatives, extracted audio, frames, OCR intermediates, and visual-observation artifacts are removed after processing.

## Engineering Highlights

### Bounded Concurrency

Heavy jobs may run ffmpeg, OCR, vision, transcription, and final analysis. The queue therefore uses a configurable semaphore rather than launching an unbounded task for every upload. Browser admission and backend processing are both parallelized without overwhelming a single container. Video transcription starts as soon as audio extraction completes and overlaps frame extraction, OCR, and vision analysis. Short audio is transcribed in one timestamped request; longer audio retains bounded chunking with concurrent requests.

The Worker consistently shards new review submissions across named container instances with `REVIEW_BACKEND_SHARDS`. Upload requests carry a per-review shard key so every chunk and completion request reaches the same container. Production configures 40 `standard-4` shards with five review workers each, providing up to 200 job slots as demand wakes containers. The browser admits up to ten uploads at once. Convex remains the durable source of job, report, batch, artifact, and processing-timing state across shards.

OCR uses two persistent PP-OCRv6 small predictors per container, with two ONNX Runtime CPU threads per predictor. Each predictor handles one frame at a time; concurrent creative jobs share the bounded pool. The image bundles checksum-verified detection and recognition models at pinned revisions, so cold starts need no model downloads. OCR errors receive up to three attempts with short backoff; exhausted frames are skipped while successful text is retained. Model initialization gets up to three attempts per creative. A failed startup preload keeps job workers available, while deployment health checks still require a ready OCR engine. Reviews continue with available evidence and explicit OCR coverage limitations in the model input, reports, and Partner API evidence. Incomplete OCR evidence is excluded from automatic learning validation. Pixel-identical frames within one creative reuse successful OCR results. Configure `OCR_WORKER_CONCURRENCY` and `OCR_CPU_THREADS` only after measuring container throughput; both default to two.

### Evidence and Cost Control

The final analysis receives deduplicated OCR, timestamped transcript chunks, a capped number of resized frames, and compact visual observations. This reduces repeated tokens and prevents full-resolution media from being forwarded unnecessarily.

### Source Integrity

Drive imports retain the selected file ID. Filename-based lookups are constrained to the configured folder and use file size to disambiguate new uploads; missing or ambiguous matches never produce a guessed link.

### Failure-Aware Batch State

Batches are registered before item uploads begin. Upload failures become terminal records, so one broken item cannot leave the entire batch or Telegram notification waiting forever.

Policy review requests start with a 180-second wall-clock deadline. After a timeout, recovery attempts get 360 and then at most 600 seconds and prefer lower-latency providers for the same model, with the same schema and privacy requirements. The HTTP read timeout allows those recovery attempts to finish. Retries use jittered backoff and honor provider `Retry-After` headers; a requested cooldown over five minutes stops the attempt for a later retry instead of calling early. Empty, truncated, filtered, and error-bearing responses (including errors inside HTTP 200 responses) cannot become policy verdicts. Provider/generation identifiers and finish reasons are logged without prompt content or raw provider error messages. The existing whole-job deadline still bounds processing. See the [October 22 incident investigation](docs/review-timeout-incident-2026-10-22.md).

### Regression Coverage

The repository includes more than 200 backend and routing tests covering pipeline behavior, consequence-based red enforcement, multi-offer eligibility and N/A snapshots, multi-offer dashboard statistics, effective-policy precedence, internal rules and exceptions, partner-specific PDFs, scheduled automation claims and retries, live-scan ingestion, fingerprint scans, Telegram output, folder selection, deletion/statistics, session authorization, Partner API ownership isolation, webhook signing, host routing, media-URL safety, size limits, chunked uploads, parallel processing, Drive boundaries, durable state, source links, and failure handling.

## Technology

| Layer | Technologies |
| --- | --- |
| Frontend | React, TypeScript, Vite, TanStack Router/Query, Tailwind CSS |
| API | FastAPI, Pydantic, Python |
| Media | ffmpeg, ffprobe, OpenCV, Pillow, PaddleOCR / ONNX Runtime |
| AI | OpenRouter chat, vision, and speech-to-text models |
| Runtime | Cloudflare Workers, Static Assets, Containers |
| State | Convex |
| Delivery | GitHub Actions, Wrangler, Docker |

## Repository Layout

```text
backend/app/                 FastAPI entry point and review pipeline
backend/tests/               Pipeline and API regression tests
frontend/src/                Review workspace and report UI
extension/                   Unpacked Chrome extension for automatic Meta Ads Manager observation
worker/                      Cloudflare Worker router/container binding
convex/                      Durable batch and review state
scripts/                     Verification helpers
Dockerfile                   Container image with native media tooling
wrangler.jsonc               Worker, assets, container, and route config
```

## Local Development

### Prerequisites

- Python 3.12
- Node.js and pnpm
- ffmpeg/ffprobe
- Docker, when testing the production container shape

```bash
cp .env.example .env
python3.12 -m venv .venv
. .venv/bin/activate
pip install -r backend/requirements.txt
python scripts/prepare-ocr-models.py
pnpm install
uvicorn backend.app.main:app --reload --port 8000
pnpm --dir frontend dev
```

The frontend creates one review job per selected creative. With no creative selected, every non-empty ad-copy line becomes a separate job. Operators can quickly include or exclude enabled, configured offers for each review; the server rejects disabled or unconfigured selections.

## Configuration

Use [`.env.example`](.env.example) as the source of truth. Important groups include:

- `OPENROUTER_*` for final analysis, vision, speech-to-text, throughput-first provider routing, and per-request ZDR/data-collection enforcement on chat and vision calls;
- `CONVEX_URL`, `CONVEX_DEPLOYMENT`, and `CONVEX_HTTP_SECRET` for durable state;
- `LEMONMAXX_PARTNER_ID` and `LEMONMAXX_API_TOKEN` on Convex for [Offer decision status sync](docs/lemonmaxx-status-sync.md);
- `GOOGLE_DRIVE_SERVICE_ACCOUNT_JSON`, `GOOGLE_DRIVE_FOLDER_ID`, and optional named roots in `GOOGLE_DRIVE_ADDITIONAL_FOLDERS_JSON` for folder-scoped import;
- `TELEGRAM_*` for release, advertiser-completion, and daily-roundup notifications; see [Telegram notifications](docs/telegram-notifications.md) for triggers and the Convex-side schedule;
- `ADMIN_PASSWORD` for full owner access to protected guideline, internal-rule,
  revision, automation, integration, and history-removal actions;
- `CLIENT_ADMIN_PASSWORD`, `KISSTERRA_CLIENT_PASSWORD`, `ACP_CLIENT_PASSWORD`,
  `LEAD_ECONOMY_CLIENT_PASSWORD`, and `SMART_FINANCIAL_CLIENT_PASSWORD` for the
  role-scoped client review portal. Usernames default to `admin`, `kissterra`,
  `acp`, `lead-economy`, and `smart-financial` and can be overridden with the
  matching `*_CLIENT_USERNAME` variables;
- `EMPLOYEE_ADMIN_PASSWORD` for the separate password-only employee
  admin-console login. Employees can submit and inspect reviews but
  cannot change settings, offers, integrations, or automations;
- `MAX_UPLOAD_MB`, `JOB_WORKER_CONCURRENCY`, and `REVIEW_BACKEND_SHARDS` for resource limits and container distribution.

Each review writes its latest processing-attempt timing to one `reviewProcessingMetrics` document after it finishes. The document separates queue wait from per-stage time and supports overlapping stages, so p50/p90 measurements can distinguish Cloudflare CPU work, OpenRouter calls, Convex persistence, and report-artifact generation without adding a Convex mutation at every progress update. Keep OpenRouter's account-wide ZDR setting enabled as well: its transcription endpoint does not currently accept the same per-request provider-routing controls as chat and vision.

Secrets belong in Convex or Cloudflare runtime configuration, never in the browser bundle or repository. Browser sign-in exchanges a password for a signed, host-only, HttpOnly, `SameSite=Strict` session cookie; passwords are not retained in browser storage or replayed on API calls. Credential fingerprints invalidate existing sessions when a password is rotated. Configure `ADMIN_PASSWORD`, `EMPLOYEE_ADMIN_PASSWORD`, `CLIENT_ADMIN_PASSWORD`, the individual client passwords, and `SESSION_SECRET` as Cloudflare Worker secrets.

Production uses separate SaaS surfaces: `adchecked.com` for the public product site, `app.adchecked.com` for shared client sign-in and offer-scoped dashboards, `admin.adchecked.com` for the private admin console, and `api.adchecked.com` for server-to-server integrations. `ADMIN_PASSWORD` opens the full owner workspace and remains independent from all other credentials. The employee admin credential opens review submission, history, reports, and live scans, while settings and automation configuration are hidden in the UI and rejected server-side. `CLIENT_ADMIN_PASSWORD` is accepted only by the client portal, where the client admin account can switch between Kissterra, ACP, Lead Economy, and Smart Financial; each client account is enforced server-side to its own offer. Client approve/disapprove decisions remain separate from the automated verdict. Advertiser decisions can include a structured reason, a specific finding, and whether the feedback applies to future similar creatives. Explained, reusable decisions feed an automatic validation process that publishes separate, versioned learned clarifications only after independent historical and later-decision checks pass. The admin Learning page exposes evidence, exact diffs, immutable versions, pause/disable controls, and restoration. Official guidelines and internal rules remain authoritative, and completed automated verdicts are never rewritten. See [Advertiser learning](docs/advertiser-learning.md) for thresholds, processing, and failure behavior. The former `vibe-check.thatcanadian.dev` and `/kissterra` entry points redirect into the appropriate new surface.

New reviews from browser uploads, Drive automations, and the partner API start private. Processing completion does not release them to advertisers. Admin/media buyers use **Release** in history, batch reports, or completed review reports; publishers use it in **Uploads & progress**. The blue **Release** button becomes purple **Manage** once any advertiser has access, including existing reviews that retain their original visibility. Hovering or focusing **Manage** shows “Manage releases.” History shows only processing progress in the Status column; release details appear in the dialog. Select one or more evaluated offers (or all), review the recipients, then confirm. Release is additive: other offers remain private and can be released later. The first explicit release protects that creative from deletion through both browser and API endpoints. Private results remain available to their uploader/API owner; advertiser lists, reports, media, public shares, and shared-offer API history enforce the release selection. Existing reviews retain their previous visibility and admin cleanup behavior unless explicitly changed. Release state and audit events are stored in Convex; release requests fail closed if that storage is unavailable.

**Publisher Review queue** has whole-batch Release, Send email, and Share actions. Completed private batches show a blue **Release batch** button; batches with existing releases show purple **Manage**, matching admin. Select whole batches to combine them in one email. Uploads & progress stays focused on individual upload status and review links. **Send email** is also available in admin Review history and after release (or from Manage releases). Choose one advertiser and up to ten released batches, including Auto and Home together. Each batch gets an editable link label and its own advertiser-scoped public link. Set To, CC, reply-to, subject, message, and signature, then preview the email before explicitly sending it. Recipients, reply-to, and signature default to the last sent email for the same sender workspace and advertiser. Previewing creates revocable links but does not send mail; links expire 30 days after preview creation and remain manageable in Shared links. Recent emails show previews, sent messages, and attempts needing delivery checks. Batches still processing or partially released to the selected advertiser are excluded. Publishers can only include batches they own.

Email delivery uses the Cloudflare `RELEASE_EMAIL` binding and `RELEASE_EMAIL_FROM` (`releases@adchecked.com`), with Cloudflare Email Sending enabled for `adchecked.com`. The required sending DNS records are on `cf-bounce` and `_domainkey`; incoming mail delivery is independent. Replies use the team address entered in the composer. To change the sender, onboard its domain using `pnpm exec wrangler email sending enable <domain>` and update both the configured sender and the binding’s allowed sender addresses before the normal GitHub deployment. No live emails are sent by deploys or automated tests.

Convex stores email previews, an atomic send claim, and the provider message ID. A preview may be sent within 24 hours. Immediately before claiming, the server rechecks that the links are active and the creatives remain released. Duplicate send requests never call the provider again. Provider timeouts remain `uncertain` (or `sending` if the status write fails); these attempts are not retried automatically because delivery may already have happened. Inspect Cloudflare Email Service and the `release_email_delivery_uncertain` / `release_email_audit_pending` Worker events before preparing another email. Provider acceptance is recorded as sent; it is not an inbox-delivery receipt. The local FastAPI server supports previews but requires the deployed Worker for delivery.

Convex updates Telegram delivery records in the same transaction as the email state. Each scheduled transaction refreshes one page of release summaries for one batch. Unexpected email-state failures return HTTP 503 and log `release_email_storage_error` with the operation, email ID, and available Convex request ID. Use that ID to investigate Convex logs without exposing recipients, credentials, or review links.


## API Overview

The server-to-server Partner API is rooted at `https://api.adchecked.com/api/v1`. The dedicated API hostname keeps machine traffic separate from the browser application. Human-facing documentation lives at `https://admin.adchecked.com/developers/api`, with URL-backed **Guide** and **Interactive reference** views. Administrators manage partner accounts, unlimited or bounded usage, offer entitlements, scoped keys, expiry/revocation, evidence retention, and signed webhooks in **Settings → API access**. See [the Partner API guide](docs/partner-api.md) for the full integration flow.

| Endpoint | Purpose |
| --- | --- |
| `GET /api/v1/offers` | Discover entitled offer IDs and exact names |
| `POST /api/v1/jobs` | Atomically queue 1–300 creatives with `offer_name`, or submit a legacy single creative |
| `GET /api/v1/jobs/{job_id}` | Read `queued/processing/completed/failed` status, batch counts, and asset cards |
| `POST /api/v1/assets/status-colors` | Refresh up to 300 asset colors without loading full reports |
| `GET /api/v1/jobs/{asset_id}/result` | Read owned asset analysis, transcript, and issue breakdown; legacy review job IDs remain supported |
| `GET /api/v1/assets/{asset_id}/result` | Unambiguous asset details; optional `review_id` pins an exact submission |
| `POST /api/v1/reviews` | Submit a creative or ad copy with an optional offer selection |
| `POST /api/v1/reviews/{review_id}/release` | Release an owned creative to the selected advertiser |
| `POST /api/v1/reviews/{review_id}/approval-email` | Email a signed-in decision link with idempotent delivery |
| `GET /api/v1/reviews/{review_id}/approval?offer_id=...` | Read the release state and current advertiser decision |
| `GET /api/v1/reviews?offer_id=acp` | Browse authorized offer history with traffic-light results, summaries, preview findings, and artifact URLs |
| `POST /api/v1/scans/creative` | Hash currently served ad media and review it only when media, copy, or policy changed |
| `GET /api/v1/scans/ads/{ad_id}` | Read tenant-owned current fingerprint and linked review state |
| `GET /api/v1/scans/ads/{ad_id}/observations` | Browse the tenant-owned scan audit trail |
| `POST /api/v1/uploads` | Start an authenticated resumable creative upload |
| `GET /api/v1/reviews/{job_id}/result` | Read an owned or explicitly shared offer report and artifact links |
| `GET /api/v1/reviews/{job_id}/evidence` | Read owned transcript, OCR, visual observations, and protected frames |
| `GET /api/v1/reviews/{job_id}/thumbnail` | Download a protected thumbnail for an owned or explicitly shared review |
| `GET /api/v1/reviews/{job_id}/media` | Stream linked Google Drive media with HTTP byte-range support |
| `POST /api/reviews` | Create a creative or copy-only review |
| `POST /api/batches` | Register a durable multi-item batch |
| `GET /api/batches/{batch_id}` | Read aggregate and item progress |
| `GET /api/reviews/history` | Browse cursor-paginated history |
| `GET /api/reviews/stats` | Read offer-filtered dashboard totals |
| `DELETE /api/reviews/{job_id}` | Admin-only soft removal of a terminal review from history and stats |
| `GET /api/reviews/{job_id}` | Read job state |
| `GET /api/reviews/{job_id}/report` | Read structured report JSON |
| `GET /api/reviews/{job_id}/source` | Resolve safe creative/copy source links |
| `GET /api/reviews/{job_id}/evidence` | List durable timestamped evidence frames |
| `POST /api/client/session` | Exchange client credentials for a protected browser session |
| `GET /api/client/session` | Return the signed-in account and allowed client scopes |
| `DELETE /api/client/session` | Sign out and clear the client session |
| `GET /api/client/{client_id}/reviews` | Read the signed-in account’s reviews. Use `view=queue` for paginated history, `view=overview` for totals, or `batch_id` for a complete accessible batch |
| `PUT /api/client/{client_id}/reviews/{job_id}/decision` | Save or reset a client approval decision |
| `POST /api/live-scans/observe` | Ingest live Meta ad observations and queue unseen primary-text reviews |
| `POST /api/live-scans/creative` | Upload an unseen live creative requested by name |
| `GET /api/live-scans?date=YYYY-MM-DD` | Read accounts and findings observed live on a date |
| `GET /api/drive/browse` | Browse direct Drive folder children |
| `POST /api/drive/selection/resolve` | Expand and deduplicate selected folders/files |
| `GET /api/offers/catalog` | List safe offer metadata for review selection and dashboard filters |
| `GET /api/offers` | Admin-only list of complete saved offer profiles |
| `GET /api/offers/{offer_id}/versions/{version}` | Admin-only immutable policy revision lookup |
| `PUT /api/offers/{offer_id}` | Admin-only save of official guidelines and scoped internal rules |
| `GET /api/automations` | Admin-only list of saved review schedules |
| `PUT /api/automations/{automation_id}` | Admin-only create or update of a disabled-by-default Drive schedule |
| `POST /api/automations/{automation_id}/run` | Admin-only manual scan and queue of new/changed matches |
| `DELETE /api/automations/{automation_id}` | Admin-only deletion of a saved schedule |

The bundled source policies in `backend/app/review_pipeline/guidelines/` cover ACP, Kissterra, Lead Economy/Coverage Professor, and Smart Financial. The curated July 2026 current internal rules live in `backend/app/review_pipeline/policy_seeds.py`. Settings persists source policy, current internal rules, and activation state in Convex; optional per-review policy supplements remain a separate input.

Cloudflare Cron checks Convex once per minute and only wakes the review container when an automation is due. Runs are claimed idempotently by schedule with bounded recovery for failed or abandoned scans, and Drive files are claimed by automation, file ID, and modified time so an unchanged successful creative is not reviewed again. Failed review jobs release their file-version claim for a future retry. Filename globs support `{date}`, `{YYYY}`, `{MM}`, and `{DD}` placeholders. No automation is seeded or enabled by deployment.

The client queue uses `view=queue` and follows `nextCursor` with `cursor`. Each page targets 100 reviews and finishes the last batch. Search matches file names, batch names, IDs and preview summaries across saved history. The queue returns complete accessible batches and identifies matching creatives in `matchedIds`. Filtered selection applies to loaded matches only. The dashboard and queue summarize the entire selected upload date range for the current workspace and publisher. `start` is inclusive and `end` is exclusive, both in Unix milliseconds. The UI uses local calendar days and a single batch upload timestamp. Direct batch views and PDFs use the batch index regardless of the date range. The legacy unpaged endpoint remains capped for older clients.

Admin review status and report JSON reads go from the Worker directly to the existing Convex queries, so report refreshes do not keep an OCR container awake. The Worker verifies the same signed admin/employee cookie and password fingerprint as FastAPI, returns uncached current data, and retains the existing backend as a fallback for transport failures or unfamiliar legacy payloads. The frontend refresh intervals are unchanged; uploads, processing, media, PDFs, client portals, public shares, and Partner API routes keep their existing handlers. Successful edge responses carry `x-adchecked-read-path: edge` for diagnostics. Platform traffic totals include edge reads through bounded, sharded hourly counters without registering a container instance.

The Worker response contract is generated from the FastAPI models by `scripts/generate-read-contract.py`. After changing `JobRecord`, `ComplianceReport`, or their nested models, regenerate it using the backend Python environment. Regression tests check the generated contract and compare real FastAPI responses and Python-issued login cookies with the Worker path. Internal automation, recovery, queue-state and dispatch responses are fully consumed, including error bodies, so abandoned internal response streams cannot hold the container's request counter open.

The Chrome extension is installed from `extension/` as an unpacked internal extension. It observes Ads Manager network responses and visible live rows without requiring a scan button. The ad name is the creative identity: file extensions, punctuation, letter case, and whitespace are normalized before matching. Different primary texts do not cause another media review; each exact normalized primary text receives its own deterministic copy-only job. The extension never sends Facebook cookies or session tokens. When a Meta CDN media URL is available, the extension transfers that media to the existing temporary review pipeline and AdChecked removes it after processing.

## Verification

```bash
pnpm run verify
```

The verification gate regenerates Worker types, type-checks the Worker, runs backend tests, and builds the production frontend.

## Deployment

```bash
pnpm run convex:deploy
scripts/sync-offer-policies.py
```

Pushes to `main` trigger `.github/workflows/deploy.yml`, which verifies the repository, deploys Convex, builds the Docker-backed container image, and deploys Cloudflare. The container release intentionally runs in GitHub Actions because the runner has Docker available. Run the policy sync only when intentionally publishing the source-controlled offer-policy bundle; `--dry-run` validates it without changing Convex.

## Known Limitations

- Client authorization is currently offer-scoped rather than organization-scoped. Add an explicit tenant/organization identity before onboarding unrelated customers that share the same offer.
- Frame sampling can miss very short visual disclosures.
- OCR may miss small, stylized, moving, or obstructed text.
- Speech timestamps are approximate chunk ranges rather than word-level alignment.
- Long audio can exceed upstream transcription timeouts; short advertising creatives are the intended path.
- Vision review sees capped, resized samples rather than every frame.
- Review quality still depends on the supplied policy context and selected models.

### Advertiser guidelines

Advertisers manage **Guidelines** in their own portal at `/client/guidelines`, also linked from Settings and Publishers. It is available before payment. The old `/client/setup` link redirects here. Official text supports up to 200,000 characters with PDF, DOCX, TXT, and Markdown imports. Advertisers can add, disable, or remove their own internal rules; enabled rules take precedence for their specific issue. Publishers cannot read or edit this management endpoint and their submissions automatically use the advertiser's saved offer policy.

The signed session resolves the offer; the browser cannot change offer identity, workspace name, or platform default. Saving is atomic and checks the loaded version to reject stale edits, records immutable policy revisions, and revalidates learned clarifications. Existing reports retain their original policy version. Each self-serve workspace starts with a separate blank policy. Pausing the policy prevents new reviews until it is enabled again.

### Advertiser subscriptions

New advertiser workspaces use Stripe Managed Payments; the four existing advertiser workspaces retain free access. See [billing setup and operations](docs/billing.md) for live account configuration, catalog provisioning, webhook synchronization, and deployment checks.


Advertisers activate publisher verticals from a 61-category catalog or add custom categories. Publisher uploads require one active vertical per upload (all files in that upload share it), which is stored on the review. Each vertical has a separate, versioned policy and internal rules. It can explicitly include the default policy; newly configured verticals do not inherit it automatically. The existing four internal workspaces retain their previous Auto/Home availability and exact default policy until an advertiser edits them. No policy migration rewrites those documents. Publisher menus expose active names/IDs only, never the private policies.

The review snapshots only the selected vertical and any explicitly included default policy. Other vertical policies never enter the prompt. Custom vertical policies do not apply or train the existing default-policy learned clarifications, whose validation scope does not include them. Reports record the vertical policy version; completed reviews are not reinterpreted when a vertical changes or is deactivated.

Document imports are drafts, never automatic saves. Files are limited to 10 MB, PDFs to 100 pages, and scanned pages to ten per import. Empty PDF text pages use the existing OCR engine. Word paragraphs, tables, headers, footers, and footnotes are extracted; images/embedded objects and automatic numbering may need manual review. Optional **Clean up & organize** uses the configured OpenRouter model and existing provider privacy settings to group exact source blocks and propose removing clutter. Every source block must be either retained or displayed in proposed removals; incomplete model output is rejected. Advertisers explicitly choose original or organized text, apply it, then save. Source files and transient cleanup results are not retained; accepted policy text is saved in Convex with the existing access controls.


### Advertiser decisions and creative downloads

Automatic approves verified green and final yellow results and rejects confirmed red results. Balanced leaves final yellow results for the advertiser. Manual skips automated decisions. A first yellow triggers independent verification and arbitration. Missing evidence or an unavailable reviewer leaves the decision pending. The old Strict setting is accepted as an alias for Automatic on new checks. Completed decisions keep their original mode and outcome.

New reports keep optional advice in `recommendations`, separate from findings. The review and verification passes use the same evidence standards. Named public figures require high confidence and corroboration from the creative itself. The backend checks tagged monthly price and discount comparisons against the selected policy’s recognized limits. Specific enabled team exceptions take priority over general restrictions for the same issue, including Kissterra’s advisory monthly expenditure and testimonial disclosures. Advertiser source documents and historical reports remain unchanged.

Yellow (needs review) creatives accept Approve or Disapprove immediately. Decisions that override a red or green recommendation open a focused feedback panel. Saving shows progress per creative; failures remain next to the action, retain the feedback, and allow a retry. Existing decisions and automated assessments remain separate.

Shared links and signed-in review details show saved spoken transcripts, extracted on-screen text, and submitted ad copy under **Video script & creative text**. Missing text is identified as unavailable, and partial OCR is labeled. These are the original saved extraction results, not newly generated scripts. No transcription or OCR is rerun when opening the page.

**Download creatives (.ZIP)** on a shared link or its signed-in queue downloads only that link's selected originals and their saved creative text (up to 1 GB combined). Each video or image includes a UTF-8 `.txt` companion with the same base filename, for example `001-creative.mp4` and `001-creative.txt`. The text file contains the saved transcript and on-screen text, plus submitted ad copy when available; missing text and partial OCR are labeled explicitly. Copy-only creatives remain text files. Downloads reuse saved extraction results without rerunning transcription or OCR. The archive is prepared on demand with at most two builds per backend process, checks access again before delivery, and fails without returning a partial archive if an original is missing or incomplete. Temporary archives are removed after delivery. Original Drive file links remain available for individual downloads.
