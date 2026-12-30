import { pageUrl } from '@/lib/demo';
import { useState } from 'react';
import {
  ArrowRight,
  Check,
  Clipboard,
  Code2,
  Fingerprint,
  KeyRound,
  ScanSearch,
  ShieldCheck,
} from 'lucide-react';

import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/ui/card';
import { Separator } from '@/components/ui/separator';

type Method = 'GET' | 'POST' | 'PUT';
const API_BASE_URL = 'https://api.adchecked.com/api/v1';

const endpoints: Array<{
  description: string;
  method: Method;
  path: string;
  scope: string;
  title: string;
}> = [
  {
    description: 'Send offer_name and 1–300 creatives with asset_id, creative_name, and media_url. For a self-service offer, copy its API offer ID from Offers and send it as offer_name. Existing advertiser IDs keep their default routing. The batch is saved before downloading begins.',
    method: 'POST',
    path: '/jobs',
    scope: 'reviews:create',
    title: '1. Submit a batch',
  },
  {
    description: 'Poll by job_id. Status is always queued, processing, completed, or failed.',
    method: 'GET',
    path: '/jobs/{job_id}',
    scope: 'reviews:read',
    title: '2. Get job status',
  },
  {
    description: 'Refresh up to 300 card colors without loading reports. Pending, failed, or unknown assets have color=null.',
    method: 'POST',
    path: '/assets/status-colors',
    scope: 'reviews:read',
    title: '3. Refresh colors',
  },
  {
    description: 'Read the latest owned asset’s offer analysis, exact findings, transcript, and evidence. Use review_id to pin a submission.',
    method: 'GET',
    path: '/jobs/{asset_id}/result',
    scope: 'reviews:read + evidence:read',
    title: '4. Open asset details',
  },
  {
    description: 'Upload the currently running media. AdChecked hashes the bytes and only creates a review when something relevant changed.',
    method: 'POST',
    path: '/scans/creative',
    scope: 'scans:write',
    title: 'Observe a live creative',
  },
  {
    description: 'Read the latest fingerprint, scan count, and linked review for one of your own ad IDs.',
    method: 'GET',
    path: '/scans/ads/{ad_id}',
    scope: 'scans:read',
    title: 'Read an ad’s current state',
  },
  {
    description: 'Read the audit trail showing every observation and whether it was new, changed, retried, or unchanged.',
    method: 'GET',
    path: '/scans/ads/{ad_id}/observations',
    scope: 'scans:read',
    title: 'List scan observations',
  },
  {
    description: 'List shared creatives with overall_status, summary, finding_count, top_findings, and protected media links.',
    method: 'GET',
    path: '/reviews?offer_id=acp',
    scope: 'history:read',
    title: 'List shared offer history',
  },
  {
    description: 'Poll an owned review until report_ready is true.',
    method: 'GET',
    path: '/reviews/{review_id}',
    scope: 'reviews:read',
    title: 'Check review status',
  },
  {
    method: 'GET', path: '/advertisers/{client_id}/guidelines', scope: 'advertiser:manage:{client_id}', title: 'Read advertiser guidelines',
    description: 'Read the current policy and version. PUT saves official_guidelines, internal_overrides, enabled and expected_version. Use /verticals to read category rules and /guidelines/versions/{version} to preview history.',
  },
  {
    method: 'PUT', path: '/advertisers/{client_id}/approval-settings', scope: 'advertiser:manage:{client_id}', title: 'Control automatic approvals',
    description: 'GET returns the advertiser default mode and version. PUT accepts mode (automatic, balanced or manual), expected_version and optional subscribe for signed approval.updated events. Publisher overrides stay in effect.',
  },
  {
    method: 'POST', path: '/reviews/{review_id}/release', scope: 'reviews:release', title: 'Release for client approval',
    description: 'Send offer_id to give the selected advertiser access to a completed review you submitted.',
  },
  {
    method: 'POST', path: '/reviews/{review_id}/approval-email', scope: 'approval-emails:send', title: 'Email the advertiser',
    description: 'Send offer_id and a to array of email addresses. Reuse the same Idempotency-Key when retrying an invitation.',
  },
  {
    method: 'GET', path: '/reviews/{review_id}/approval?offer_id=kissterra', scope: 'reviews:read', title: 'Read client approval',
    description: 'Read the current advertiser decision for the creative and offer. Forward to downstream tools when decision is approved.',
  },
  {
    method: 'PUT', path: '/reviews/{review_id}/approval', scope: 'advertiser:manage:{client_id}', title: 'Override an advertiser decision',
    description: 'Send offer_id and decision=approved or disapproved for a released creative. The existing approvals:write:kissterra grant still supports Kissterra decisions. Include feedback_reason when overriding a green or red result.',
  },
  {
    description: 'Return the complete offer-specific compliance report once processing finishes.',
    method: 'GET',
    path: '/reviews/{review_id}/result?offer_id=acp',
    scope: 'reviews:read',
    title: 'Read review results',
  },
  {
    description: 'Return transcript, OCR, visual observations, limitations, and protected links to evidence frames.',
    method: 'GET',
    path: '/reviews/{review_id}/evidence',
    scope: 'evidence:read',
    title: 'Read evidence and frames',
  },
  {
    description: 'Return the first available evidence frame as a protected thumbnail image.',
    method: 'GET',
    path: '/reviews/{review_id}/thumbnail',
    scope: 'evidence:read',
    title: 'Download a thumbnail',
  },
  {
    description: 'Stream the linked Google Drive creative with HTTP Range support for video seeking.',
    method: 'GET',
    path: '/reviews/{review_id}/media',
    scope: 'evidence:read',
    title: 'Stream creative media',
  },
];

const referenceControls = [
  ['API key', 'Paste the token once. It stays only in this browser tab’s memory and is added as the Bearer header to live requests.'],
  ['Open endpoint', 'Expand a clean request card to see its purpose, required permission, request fields, and cURL example.'],
  ['Copy cURL', 'Copy an implementation-ready command. It always uses YOUR_API_KEY so the token you loaded is never copied accidentally.'],
  ['Send request', 'Call the real production API using the values in that card. A scan can upload media and create a real review.'],
  ['Clear', 'Reset that endpoint’s fields, chosen file, and displayed response. It does not delete server data.'],
  ['Download response', 'Save an authenticated PDF, image frame, or other binary artifact returned by the endpoint.'],
];

function CopyButton({ label, value }: { label: string; value: string }) {
  const [copied, setCopied] = useState(false);

  async function copy() {
    await navigator.clipboard.writeText(value);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1_500);
  }

  return (
    <Button type="button" variant="outline" onClick={copy}>
      {copied ? <Check /> : <Clipboard />}
      {copied ? 'Copied' : label}
    </Button>
  );
}

function CodeBlock({ code, label = 'Shell' }: { code: string; label?: string }) {
  return (
    <div className="relative overflow-hidden rounded-xl border bg-zinc-950 text-zinc-100 shadow-sm">
      <div className="flex items-center justify-between border-b border-white/10 px-4 py-2 text-xs text-zinc-400">
        <span>{label}</span>
        <CopyButton label="Copy" value={code} />
      </div>
      <pre className="overflow-x-auto p-4 text-[13px] leading-6"><code>{code}</code></pre>
    </div>
  );
}

function MethodBadge({ method }: { method: Method }) {
  return (
    <Badge variant={method === 'GET' ? 'secondary' : 'default'} className="font-mono">
      {method}
    </Badge>
  );
}

export function ApiDocsPage({ embedded = false }: { embedded?: boolean }) {
  const baseUrl = API_BASE_URL;
  const jobExample = `curl -X POST '${baseUrl}/jobs' \\
  -H 'Authorization: Bearer YOUR_API_KEY' \\
  -H 'Content-Type: application/json' \\
  -H 'Idempotency-Key: lemmonmaxx-monday-001' \\
  --data '{"offer_name":"acp","creatives":[{"asset_id":"asset_12345","creative_name":"Monday Creative","media_url":"https://cdn.example.com/creative.mp4"}]}'`;
  const sharedHistoryExample = `curl '${baseUrl}/reviews?offer_id=acp&limit=50' \\
  -H 'Authorization: Bearer YOUR_API_KEY'`;
  const homeHistoryExample = `curl '${baseUrl}/reviews?offer_id=acp&vertical=home-insurance&limit=50' \\
  -H 'Authorization: Bearer YOUR_API_KEY'`;
  const sharedHistoryResponse = `{
  "data": [{
    "review_id": "56b8e68d0c3c4d7b935b6d85055bee31",
    "file_name": "creative.mp4",
    "vertical": "auto-insurance",
    "batch_id": null,
    "status": "complete",
    "overall_status": "yellow",
    "summary": "Two claims need additional qualification.",
    "finding_count": 2,
    "top_findings": ["Claim one", "Claim two"],
    "result_url": "/api/v1/reviews/56b8e68d0c3c4d7b935b6d85055bee31/result?offer_id=acp",
    "thumbnail_url": "/api/v1/reviews/56b8e68d0c3c4d7b935b6d85055bee31/thumbnail",
    "media_url": "/api/v1/reviews/56b8e68d0c3c4d7b935b6d85055bee31/media"
  }],
  "has_more": false,
  "next_cursor": null
}`;

  return (
    <div className={embedded ? 'grid min-w-0 gap-6 pb-16' : 'grid gap-8 pb-16'}>
      <section className="relative overflow-hidden rounded-3xl border bg-card p-5 shadow-sm sm:p-8">
        <div className="pointer-events-none absolute -right-24 -top-32 size-80 rounded-full bg-chart-2/10 blur-3xl" />
        <div className="relative grid max-w-4xl gap-5">
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant="outline">API v1</Badge>
            <Badge variant="outline"><ShieldCheck /> Server to server</Badge>
          </div>
          <div className="grid gap-3">
            <h2 className="max-w-3xl font-heading text-2xl font-semibold tracking-tight sm:text-4xl">
              Integrate creative reviews
            </h2>
            <p className="max-w-3xl text-base leading-7 text-muted-foreground sm:text-lg">
              Submit new creatives or list an authorized offer’s existing reviews with traffic-light results,
              concise explanations, thumbnails, streaming media, and full reports.
            </p>
          </div>
          <div className="flex flex-wrap gap-2">
            <CopyButton label="Copy base URL" value={baseUrl} />
          </div>
        </div>
      </section>

      <section className="grid gap-4 lg:grid-cols-3">
        {[
          [Fingerprint, '1. Accept', 'Submit up to 300 creatives for one offer. AdChecked saves the batch and returns job_id before downloading media.'],
          [ScanSearch, '2. Process', 'Poll by job_id and receive only queued, processing, completed, or failed while the full pipeline runs.'],
          [ArrowRight, '3. Retrieve', 'Refresh lightweight card colors and fetch a completed asset’s full analysis and transcript when its detail view opens.'],
        ].map(([Icon, title, description]) => {
          const StepIcon = Icon as typeof Fingerprint;
          return (
            <Card key={String(title)}>
              <CardHeader>
                <div className="mb-2 grid size-10 place-items-center rounded-xl bg-secondary"><StepIcon /></div>
                <CardTitle>{String(title)}</CardTitle>
                <CardDescription className="leading-6">{String(description)}</CardDescription>
              </CardHeader>
            </Card>
          );
        })}
      </section>

      <Alert>
        <KeyRound />
        <AlertTitle>Keep the key in your backend</AlertTitle>
        <AlertDescription>
          Never ship it to browser JavaScript. Submission and polling need
          <code className="mx-1 rounded bg-muted px-1.5 py-0.5">reviews:create</code> and
          <code className="mr-1 rounded bg-muted px-1.5 py-0.5">reviews:read</code>.
          Full asset details also require <code>evidence:read</code>.
        </AlertDescription>
      </Alert>

      <Card id="browser-access">
        <CardHeader>
          <CardTitle>Browser access and media URLs</CardTitle>
          <CardDescription>
            Configure each partner in Settings → API access → Allowed websites (CORS).
            Add exact origins such as https://lemonmaxx.com and http://localhost:9002, one per line.
            This allows browser access with that partner’s key; it does not grant access to another partner’s reviews.
          </CardDescription>
        </CardHeader>
        <CardContent className="grid min-w-0 gap-3 wrap-anywhere text-sm leading-6">
          <p>
            Resolve returned media_url and frame url fields against <code>https://api.adchecked.com</code>.
            Media uses <code>/api/v1/reviews/&#123;review_id&#125;/media</code>; frames use
            <code> /api/v1/reviews/&#123;review_id&#125;/frames/&#123;filename&#125;</code>.
            Both require the Bearer key and <code>evidence:read</code>.
          </p>
          <p>
            A filename or <code>/tmp/...</code> path is metadata, not a downloadable URL.
            Adding an allowed website cannot make that path work. For production, have your backend
            fetch the protected URL and serve it to your frontend, forwarding video Range headers.
          </p>
        </CardContent>
      </Card>

      <section id="quick-start" className="grid gap-4">
        <div>
          <p className="text-sm font-medium text-muted-foreground">Quick start</p>
          <h2 className="font-heading text-2xl font-semibold tracking-tight">Submit creatives for one offer</h2>
        </div>
        <CodeBlock code={jobExample} />
        <h3 className="text-lg font-semibold">Compare the same creative across offers</h3>
        <p className="text-sm leading-6 text-muted-foreground">
          Get the IDs available to your key with <code>GET /offers?expand=true</code>. Send 2–10 distinct IDs in
          <code> offer_ids</code> and omit <code>offer_name</code>. You can choose several offers from the same advertiser.
          This example uses Digital Nudge’s Auto Coverage Pro and Home Coverage Pro.
        </p>
        <CodeBlock code={`curl -X POST '${baseUrl}/jobs' \\
  -H 'Authorization: Bearer YOUR_API_KEY' \\
  -H 'Content-Type: application/json' \\
  -H 'Idempotency-Key: comparison-001' \\
  --data '{"offer_ids":["offer:acp","directory:hcp"],"asset_id":"asset_12345","creative_name":"Monday Creative","media_url":"https://cdn.example.com/creative.mp4"}'`} />
        <p className="text-sm leading-6 text-muted-foreground">
          Each creative and offer pair counts as one review, up to 300 per request. Poll <code>status_url</code>.
          Each item in <code>assets</code> has its own <code>offer_id</code>, <code>review_id</code>, color and <code>result_url</code>.
          Follow that exact URL to retrieve the matching result. You can also send <code>offer_ids</code> as a JSON array
          string with a file or ad copy on <code>POST /reviews</code> or when completing a chunked upload.
        </p>
        <div className="grid gap-3 sm:grid-cols-3">
          <Card>
            <CardHeader>
              <CardTitle>HTTP 202 — accepted</CardTitle>
              <CardDescription>
                Receive a batch job_id, counts, status_url, and ordered assets with stable review_id and result_url values.
              </CardDescription>
            </CardHeader>
          </Card>
          <Card>
            <CardHeader>
              <CardTitle>GET status — poll</CardTitle>
              <CardDescription>
                Continue while queued or processing. Once all assets finish, the batch is completed if all succeeded, or failed if any failed. Successful assets remain readable.
              </CardDescription>
            </CardHeader>
          </Card>
          <Card>
            <CardHeader>
              <CardTitle>GET result — complete</CardTitle>
              <CardDescription>
                Use the returned result_url for offer-specific findings, transcript, and evidence. Green means clean; yellow needs review; red indicates a critical issue.
              </CardDescription>
            </CardHeader>
          </Card>
        </div>
        <p className="text-sm leading-6 text-muted-foreground">
          Get valid IDs and exact names from <code>GET /offers</code>. Each batch uses a frozen snapshot of that offer’s policies.
          Duplicate asset IDs, unknown fields, or more than 300 creatives are rejected before acceptance.
          Reuse the same Idempotency-Key and payload to retry; a changed payload returns 409. Account quotas apply per creative to the whole batch.
        </p>
        <CodeBlock code={`curl -X POST '${baseUrl}/assets/status-colors' -H 'Authorization: Bearer YOUR_API_KEY' -H 'Content-Type: application/json' --data '{"asset_ids":["asset_12345"],"offer_name":"acp"}'`} />
        <p className="text-sm leading-6 text-muted-foreground">
          The color response contains <code>data</code> in request order. Queued, processing, failed, and unknown assets return a null color;
          unknown assets have <code>status: not_found</code>. Detail requests return 409 until ready.
          Asset lookup uses the latest submission, even while it is processing. Use <code>/assets/&#123;asset_id&#125;/result?review_id=…</code>
          to select a specific submission or disambiguate an asset ID shaped like a review ID. Expired transcripts return null with
          <code> evidence_status: expired</code>; the compliance result remains available.
          Existing single-creative requests and result lookup by review job_id remain supported.
        </p>
      </section>

      <Separator />

      <section id="shared-history" className="grid gap-4">
        <div>
          <p className="text-sm font-medium text-muted-foreground">ACP dashboard</p>
          <h2 className="font-heading text-2xl font-semibold tracking-tight">List results, then open media or details</h2>
          <p className="mt-1 max-w-3xl text-sm leading-6 text-muted-foreground">
            Use the review ID and returned URLs; do not construct a Google Drive URL from the filename.
            The list response is scoped to the requested offer and includes only results released to that advertiser. New uploads stay private until the uploader confirms a release in AdChecked.
          </p>
        </div>
        <CodeBlock code={sharedHistoryExample} />
        <p className="max-w-3xl text-sm leading-6 text-muted-foreground">
          The same ACP key covers auto and home creatives. Add <code>vertical=auto-insurance</code> or
          <code> vertical=home-insurance</code> with <code>offer_id=acp</code> to select one category;
          omit it for both. An empty list means no matching released creatives are available.
          Follow <code>next_cursor</code> with the same filters while <code>has_more</code> is true.
          Reset the cursor when changing category.
        </p>
        <CodeBlock code={homeHistoryExample} label="Home insurance only" />
        <CodeBlock code={sharedHistoryResponse} label="Example response" />
        <p className="max-w-3xl text-sm leading-6 text-muted-foreground">
          Each row includes its <code>vertical</code> and a <code>batch_id</code> for grouping
          accessible creatives. Standalone reviews have <code>batch_id: null</code>.
          Open the returned <code>result_url</code> for each creative; batch grouping does not
          expose private creatives or grant access to internal dashboard batches.
        </p>
        <div className="grid gap-3 md:grid-cols-3">
          <Card>
            <CardHeader>
              <CardTitle>Processing vs. result</CardTitle>
              <CardDescription className="leading-6">
                <code>status: complete</code> means processing finished. Use <code>overall_status</code> for green, yellow, or red.
              </CardDescription>
            </CardHeader>
          </Card>
          <Card>
            <CardHeader>
              <CardTitle>Keep listings compact</CardTitle>
              <CardDescription className="leading-6">
                Render summary and preview findings in the list. Call <code>result_url</code> only when the user opens full details.
              </CardDescription>
            </CardHeader>
          </Card>
          <Card>
            <CardHeader>
              <CardTitle>Proxy protected media</CardTitle>
              <CardDescription className="leading-6">
                The ACP backend should call thumbnail and media URLs with the Bearer key and forward video Range headers. Never expose the key to browser code.
              </CardDescription>
            </CardHeader>
          </Card>
        </div>
      </section>

      <Separator />

      <section className="grid gap-4">
        <div>
          <p className="text-sm font-medium text-muted-foreground">Endpoints</p>
          <h2 className="font-heading text-2xl font-semibold tracking-tight">The partner integration surface</h2>
        </div>
        <div className="grid gap-3">
          {endpoints.map((endpoint) => (
            <Card key={`${endpoint.method}-${endpoint.path}`} size="sm">
              <CardHeader>
                <div className="flex min-w-0 flex-wrap items-center gap-2">
                  <MethodBadge method={endpoint.method} />
                  <code className="break-all text-sm font-medium">{endpoint.path}</code>
                </div>
                <CardDescription className="leading-6">{endpoint.description}</CardDescription>
                <CardAction><Badge variant="outline">{endpoint.scope}</Badge></CardAction>
              </CardHeader>
              <CardContent className="text-sm font-medium">{endpoint.title}</CardContent>
            </Card>
          ))}
        </div>
      </section>

      <section className="grid gap-4">
        <div>
          <p className="text-sm font-medium text-muted-foreground">Interactive reference</p>
          <h2 className="font-heading text-2xl font-semibold tracking-tight">What the buttons mean</h2>
          <p className="mt-1 max-w-3xl text-sm leading-6 text-muted-foreground">
            The reference is a custom shadcn testing console for the production API. Treat Send request as a real production request.
          </p>
        </div>
        <div className="grid gap-3 md:grid-cols-2">
          {referenceControls.map(([label, description]) => (
            <Card key={label} size="sm">
              <CardHeader>
                <CardTitle>{label}</CardTitle>
                <CardDescription className="leading-6">{description}</CardDescription>
              </CardHeader>
            </Card>
          ))}
        </div>
      </section>

      <section className="rounded-2xl border bg-muted/30 p-6">
        <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <div className="flex items-center gap-2 font-heading text-lg font-semibold"><Code2 /> Ready to test?</div>
            <p className="mt-1 text-sm text-muted-foreground">Start with one direct public MP4, JPG, PNG, or WebP URL and use the returned job_id.</p>
          </div>
          <Button nativeButton={false} render={<a href={pageUrl("/developers/api?view=reference")} />}>
            Open API reference <ArrowRight />
          </Button>
        </div>
      </section>
    </div>
  );
}
