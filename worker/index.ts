import { handleDemoApi } from './demo';
import { prepareSignup } from './signup';
import { hasLocalWork, planPartnerDispatch, type ShardHeartbeat } from "./scaling";
import { Container } from "@cloudflare/containers";
import { deliverPublisherRelease, deliverReleaseEmail, emailRoute } from './release-emails';
import { fetchReviewRead, recordEdgeRead } from './review-reads';
import { drainInternalResponse, readInternalJson } from './internal-responses';
import {
  ADMIN_HOST,
  API_HOST,
  CLIENT_HOST,
  PUBLIC_HOST,
  WWW_HOST,
  apiRequestAllowed,
  authRateLimitKey,
  hostSurface,
  isAdminPagePath,
  isAdminSessionPath,
  isContainerUnavailableMessage,
  isClientPagePath,
  isDriveReviewSubmission,
  isStaticAssetPath,
  legacyDestination,
  shouldRedirectAdminPathToClient,
  type HostSurface,
} from "./routing";

type OptionalSecrets = Env & {
  ACP_CLIENT_PASSWORD?: string;
  ACP_CLIENT_USERNAME?: string;
  ADMIN_PASSWORD?: string;
  APP_PASSWORD?: string;
  APP_PUBLIC_URL?: string;
  CLIENT_ADMIN_PASSWORD?: string;
  CLIENT_ADMIN_USERNAME?: string;
  EMPLOYEE_ADMIN_PASSWORD?: string;
  KISSTERRA_CLIENT_PASSWORD?: string;
  KISSTERRA_CLIENT_USERNAME?: string;
  LEAD_ECONOMY_CLIENT_PASSWORD?: string;
  LEAD_ECONOMY_CLIENT_USERNAME?: string;
  SMART_FINANCIAL_CLIENT_PASSWORD?: string;
  SMART_FINANCIAL_CLIENT_USERNAME?: string;
  SESSION_SECRET?: string;
  TELEGRAM_BOT_TOKEN?: string;
  TELEGRAM_CHAT_ID?: string;
  TELEGRAM_MESSAGE_THREAD_ID?: string;
};

const BACKEND_SHARD_HEADER = "x-vibe-backend-shard";
const ADMIN_ORIGIN = `https://${ADMIN_HOST}`;
const API_ORIGIN = `https://${API_HOST}`;
const CLIENT_ORIGIN = `https://${CLIENT_HOST}`;
const PUBLIC_ORIGIN = `https://${PUBLIC_HOST}`;
const MAX_BACKEND_SHARDS = 50;
const DRIVE_REVIEW_CAPACITY_RETRY_DELAYS_MS = [250, 500, 1_000, 2_000, 4_000, 8_000] as const;

const DOCUMENT_SECURITY_POLICY = [
  "default-src 'self'",
  "base-uri 'self'",
  "connect-src 'self' https://api.adchecked.com",
  "font-src 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
  "img-src 'self' data: blob:",
  "media-src 'self' blob:",
  "object-src 'none'",
  "script-src 'self' https://static.cloudflareinsights.com",
  "style-src 'self' 'unsafe-inline'",
].join("; ");

function redirectResponse(destination: URL | string, status = 308): Response {
  return new Response(null, {
    status,
    headers: { location: destination.toString() },
  });
}

function notFoundResponse(): Response {
  return Response.json(
    { error: "Not found" },
    { status: 404, headers: { "cache-control": "no-store" } },
  );
}

function unsupportedHostResponse(): Response {
  return Response.json(
    { error: "Misdirected request" },
    { status: 421, headers: { "cache-control": "no-store" } },
  );
}

function rateLimitedResponse(): Response {
  return Response.json(
    { error: "Too many sign-in attempts. Try again in one minute." },
    {
      status: 429,
      headers: {
        "cache-control": "no-store",
        "retry-after": "60",
      },
    },
  );
}

function secureResponse(response: Response, surface: HostSurface): Response {
  const secured = new Response(response.body, response);
  secured.headers.set("referrer-policy", surface === "public" ? "strict-origin-when-cross-origin" : "no-referrer");
  secured.headers.set("x-content-type-options", "nosniff");
  secured.headers.set("x-frame-options", "DENY");
  secured.headers.set("permissions-policy", "camera=(), geolocation=(), microphone=(), payment=(), usb=()");
  secured.headers.set("strict-transport-security", "max-age=31536000; includeSubDomains");
  if (surface !== "public") {
    secured.headers.set("x-robots-tag", "noindex, nofollow, noarchive");
  }
  const contentType = secured.headers.get("content-type") ?? "";
  if (contentType.includes("text/html")) {
    secured.headers.set("content-security-policy", DOCUMENT_SECURITY_POLICY);
    secured.headers.set("cache-control", "no-cache");
  }
  return secured;
}

function legacyPartnerDocumentationView(pathname: string): "guide" | "reference" | null {
  if (pathname === "/api/v1/docs" || pathname === "/api/v1/docs/") return "guide";
  if (
    pathname === "/api/v1/reference"
    || pathname === "/api/v1/reference/"
    || pathname === "/developers/reference"
    || pathname === "/developers/reference/"
  ) return "reference";
  return null;
}

function isPartnerDocumentationHub(pathname: string): boolean {
  return pathname === "/developers/api" || pathname === "/developers/api/";
}

function backendSlot(env: Env): string {
  return env.BACKEND_SLOT || "primary-v25";
}

function backendShardCount(env: Env): number {
  const configured = Number.parseInt(env.REVIEW_BACKEND_SHARDS || "1", 10);
  if (!Number.isFinite(configured)) return 1;
  return Math.max(1, Math.min(configured, MAX_BACKEND_SHARDS));
}

function stableShardIndex(value: string, shardCount: number): number {
  let hash = 2166136261;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0) % shardCount;
}

function backendName(env: Env, shardKey = "default"): string {
  const slot = backendSlot(env);
  const shardCount = backendShardCount(env);
  if (shardCount === 1) return slot;
  return `${slot}-${stableShardIndex(shardKey, shardCount)}`;
}

function requestShardKey(request: Request): string {
  const supplied = request.headers.get(BACKEND_SHARD_HEADER)?.trim();
  if (supplied) return supplied.slice(0, 200);
  const url = new URL(request.url);
  if (url.pathname.startsWith("/api/v1/")) {
    const authorization = request.headers.get("authorization")?.trim();
    if (authorization?.toLowerCase().startsWith("bearer ")) {
      if (url.pathname === "/api/v1/scans/creative") {
        const adId = request.headers.get("x-vibe-ad-id")?.trim();
        if (adId) return `scan:${authorization.slice(7, 207)}:${adId.slice(0, 200)}`;
      }
      // Stable per API key so a resumable upload stays on one container shard.
      return authorization.slice(7, 207);
    }
  }
  return "default";
}

async function isContainerUnavailableResponse(response: Response): Promise<boolean> {
  if (response.status < 500) return false;
  try {
    return isContainerUnavailableMessage(await response.clone().text());
  } catch {
    return false;
  }
}

async function fetchBackend(env: Env, request: Request): Promise<Response> {
  const primaryName = backendName(env, requestShardKey(request));
  if (!isDriveReviewSubmission(request)) {
    return env.REVIEW_BACKEND.getByName(primaryName).fetch(request);
  }

  // The cron-maintenance shard is normally already provisioned. If Cloudflare
  // cannot start a newly selected shard, send the small, retry-safe Drive
  // submission there so it can enter that container's internal job queue.
  const warmFallbackName = backendName(env);
  let targetName = primaryName;
  let lastError: unknown;
  let lastResponse: Response | undefined;

  for (let attempt = 0; attempt <= DRIVE_REVIEW_CAPACITY_RETRY_DELAYS_MS.length; attempt += 1) {
    if (attempt > 0) {
      await new Promise((resolve) => setTimeout(
        resolve,
        DRIVE_REVIEW_CAPACITY_RETRY_DELAYS_MS[attempt - 1],
      ));
      targetName = warmFallbackName;
    }

    try {
      const response = await env.REVIEW_BACKEND.getByName(targetName).fetch(request.clone());
      if (!await isContainerUnavailableResponse(response)) {
        if (attempt > 0) {
          console.warn(JSON.stringify({
            event: "drive_review_capacity_fallback",
            attempts: attempt + 1,
            primaryBackend: primaryName,
            fallbackBackend: targetName,
          }));
        }
        return response;
      }
      lastResponse = response;
    } catch (error) {
      if (!isContainerUnavailableMessage(error)) throw error;
      lastError = error;
    }
  }

  if (lastResponse) return lastResponse;
  throw lastError;
}

type AutomationSchedule = {
  days_of_week: number[];
  last_run_status?: string | null;
  last_scheduled_for?: string | null;
  time_of_day: string;
  timezone: string;
};

const WEEKDAY_INDEX: Record<string, number> = {
  Mon: 0,
  Tue: 1,
  Wed: 2,
  Thu: 3,
  Fri: 4,
  Sat: 5,
  Sun: 6,
};

function dueScheduleKey(automation: AutomationSchedule, now = new Date()): string | null {
  const parts = new Intl.DateTimeFormat("en-CA", {
    day: "2-digit",
    hour: "2-digit",
    hourCycle: "h23",
    minute: "2-digit",
    month: "2-digit",
    timeZone: automation.timezone,
    weekday: "short",
    year: "numeric",
  }).formatToParts(now);
  const value = (type: Intl.DateTimeFormatPartTypes) =>
    parts.find((part) => part.type === type)?.value ?? "";
  const weekday = WEEKDAY_INDEX[value("weekday")];
  if (!automation.days_of_week.includes(weekday)) return null;
  const currentTime = `${value("hour")}:${value("minute")}`;
  if (currentTime < automation.time_of_day) return null;
  return `${value("year")}-${value("month")}-${value("day")}@${automation.time_of_day}`;
}

async function hasDueAutomations(env: Env): Promise<boolean> {
  const now = Date.now();
  const response = await fetch(`${env.CONVEX_URL.replace(/\/$/, "")}/api/query`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({
      path: "automations:tickState",
      args: { secret: env.CONVEX_HTTP_SECRET, now },
      format: "json",
    }),
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) {
    throw new Error(`Automation eligibility check failed with status ${response.status}`);
  }
  const payload = await response.json() as { status?: string; value?: unknown };
  if (payload.status !== "success") {
    throw new Error("Automation eligibility check returned an invalid response");
  }
  const state = payload.value as {
    automations?: AutomationSchedule[];
    needs_maintenance?: boolean;
    needs_api_maintenance?: boolean;
    needs_notification?: boolean;
    needs_recovery?: boolean;
    needs_review_recovery?: boolean;
  } | null;
  if (!state || typeof state !== "object") return false;
  if (
    state.needs_maintenance
    || state.needs_api_maintenance
    || state.needs_recovery
    || state.needs_review_recovery
    || state.needs_notification
  ) return true;
  return (state.automations ?? []).some((automation) => {
    if (automation.last_run_status === "failed" && automation.last_scheduled_for) {
      return true;
    }
    if (["running", "queued"].includes(automation.last_run_status ?? "")) {
      return false;
    }
    const scheduleKey = dueScheduleKey(automation);
    if (!scheduleKey) return false;
    if (automation.last_scheduled_for !== scheduleKey) return true;
    return false;
  });
}

async function dispatchPartnerJobs(env: Env): Promise<void> {
  const response = await fetch(`${env.CONVEX_URL.replace(/\/$/, "")}/api/query`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ path: "apiJobs:dispatchState", args: { secret: env.CONVEX_HTTP_SECRET, now: Date.now() }, format: "json" }),
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) throw new Error(`Partner queue check failed: ${response.status}`);
  const result = await response.json() as { status?: string; value?: { pending: number; instances: ShardHeartbeat[] } };
  if (result.status !== "success") throw new Error("Partner queue check failed");
  if (!result.value?.pending) return;
  const count = backendShardCount(env);
  const shards = Array.from({ length: count }, (_, index) => {
    const name = count === 1 ? backendSlot(env) : `${backendSlot(env)}-${index}`;
    return { name, objectId: env.REVIEW_BACKEND.idFromName(name).toString() };
  });
  const selected = planPartnerDispatch(result.value.pending, shards, result.value.instances,
    Number(env.JOB_WORKER_CONCURRENCY) || 5, Date.now());
  const results = await Promise.allSettled(selected.map(async ({ name }) => {
    const drained = await env.REVIEW_BACKEND.getByName(name).fetch(new Request(
      new URL("/api/internal/partner-jobs", ADMIN_ORIGIN),
      { method: "POST", headers: { "x-automation-secret": env.CONVEX_HTTP_SECRET } },
    ));
    await drainInternalResponse(drained, 'Partner queue drain');
  }));
  console.log(JSON.stringify({ event: "partner_queue_dispatch", shards: selected.length, configuredShards: count, pending: result.value.pending,
    failed: results.filter(result => result.status === "rejected").length }));
}

export class ReviewBackend extends Container<Env> {
  defaultPort = 8000;
  sleepAfter = "5m";

  constructor(ctx: DurableObjectState<{}>, env: Env) {
    super(ctx, env);
    const optionalSecrets = env as OptionalSecrets;
    this.envVars = {
      ACP_CLIENT_PASSWORD: optionalSecrets.ACP_CLIENT_PASSWORD ?? "",
      ACP_CLIENT_USERNAME: optionalSecrets.ACP_CLIENT_USERNAME ?? "acp",
      ADMIN_PASSWORD: optionalSecrets.ADMIN_PASSWORD ?? "",
      API_PUBLIC_URL: env.API_PUBLIC_URL,
      BACKEND_OBJECT_ID: ctx.id.toString(),
      APP_PASSWORD: optionalSecrets.APP_PASSWORD ?? "",
      APP_ADMIN_HOSTS: env.APP_ADMIN_HOSTS,
      APP_ALLOWED_HOSTS: env.APP_ALLOWED_HOSTS,
      APP_LEGACY_HOSTS: env.APP_LEGACY_HOSTS,
      APP_PUBLIC_URL: optionalSecrets.APP_PUBLIC_URL ?? "",
      CLIENT_ADMIN_PASSWORD: optionalSecrets.CLIENT_ADMIN_PASSWORD ?? "",
      CLIENT_ADMIN_USERNAME: optionalSecrets.CLIENT_ADMIN_USERNAME ?? "admin",
      EMPLOYEE_ADMIN_PASSWORD: optionalSecrets.EMPLOYEE_ADMIN_PASSWORD ?? "",
      CONVEX_HTTP_SECRET: env.CONVEX_HTTP_SECRET,
      CONVEX_URL: env.CONVEX_URL,
      CORS_ALLOWED_ORIGINS: env.CORS_ALLOWED_ORIGINS,
      GOOGLE_AD_COPY_SHEET_URL: env.GOOGLE_AD_COPY_SHEET_URL,
      GOOGLE_DRIVE_ADDITIONAL_FOLDERS_JSON: env.GOOGLE_DRIVE_ADDITIONAL_FOLDERS_JSON,
      GOOGLE_DRIVE_FOLDER_ID: env.GOOGLE_DRIVE_FOLDER_ID,
      GOOGLE_DRIVE_SERVICE_ACCOUNT_JSON: env.GOOGLE_DRIVE_SERVICE_ACCOUNT_JSON,
      JOB_DATA_DIR: env.JOB_DATA_DIR,
      JOB_MAX_ATTEMPTS: env.JOB_MAX_ATTEMPTS,
      JOB_PROCESSING_TIMEOUT_SECONDS: env.JOB_PROCESSING_TIMEOUT_SECONDS,
      JOB_WORKER_CONCURRENCY: env.JOB_WORKER_CONCURRENCY,
      KISSTERRA_CLIENT_PASSWORD: optionalSecrets.KISSTERRA_CLIENT_PASSWORD ?? "",
      KISSTERRA_CLIENT_USERNAME: optionalSecrets.KISSTERRA_CLIENT_USERNAME ?? "kissterra",
      LEAD_ECONOMY_CLIENT_PASSWORD: optionalSecrets.LEAD_ECONOMY_CLIENT_PASSWORD ?? "",
      LEAD_ECONOMY_CLIENT_USERNAME: optionalSecrets.LEAD_ECONOMY_CLIENT_USERNAME ?? "lead-economy",
      MAX_UPLOAD_MB: env.MAX_UPLOAD_MB,
      OPENROUTER_API_KEY: env.OPENROUTER_API_KEY,
      OPENROUTER_DATA_COLLECTION: env.OPENROUTER_DATA_COLLECTION,
      OPENROUTER_MAX_ATTEMPTS: env.OPENROUTER_MAX_ATTEMPTS,
      OPENROUTER_MODEL: env.OPENROUTER_MODEL,
      OPENROUTER_PROVIDER_SORT: env.OPENROUTER_PROVIDER_SORT,
      OPENROUTER_RETRY_BASE_SECONDS: env.OPENROUTER_RETRY_BASE_SECONDS,
      OPENROUTER_REQUEST_TIMEOUT_SECONDS: env.OPENROUTER_REQUEST_TIMEOUT_SECONDS,
      OPENROUTER_VISION_ENABLED: env.OPENROUTER_VISION_ENABLED,
      OPENROUTER_VISION_MODEL: env.OPENROUTER_VISION_MODEL,
      OPENROUTER_VISION_MAX_FRAMES: env.OPENROUTER_VISION_MAX_FRAMES,
      OPENROUTER_VISION_MAX_IMAGE_EDGE: env.OPENROUTER_VISION_MAX_IMAGE_EDGE,
      OPENROUTER_VISION_JPEG_QUALITY: env.OPENROUTER_VISION_JPEG_QUALITY,
      OPENROUTER_VISION_MAX_ATTEMPTS: env.OPENROUTER_VISION_MAX_ATTEMPTS,
      OPENROUTER_STT_MODEL: env.OPENROUTER_STT_MODEL,
      OPENROUTER_STT_LANGUAGE: env.OPENROUTER_STT_LANGUAGE,
      OPENROUTER_STT_CHUNK_SECONDS: env.OPENROUTER_STT_CHUNK_SECONDS,
      OPENROUTER_STT_CHUNK_CONCURRENCY: env.OPENROUTER_STT_CHUNK_CONCURRENCY,
      OPENROUTER_STT_MAX_CHUNKS: env.OPENROUTER_STT_MAX_CHUNKS,
      OPENROUTER_STT_WHOLE_AUDIO_MAX_SECONDS: env.OPENROUTER_STT_WHOLE_AUDIO_MAX_SECONDS,
      OPENROUTER_ZDR: env.OPENROUTER_ZDR,
      REVIEW_BACKEND_SHARDS: env.REVIEW_BACKEND_SHARDS,
      SESSION_SECRET: optionalSecrets.SESSION_SECRET ?? "",
      SESSION_TTL_SECONDS: env.SESSION_TTL_SECONDS,
      SMART_FINANCIAL_CLIENT_PASSWORD: optionalSecrets.SMART_FINANCIAL_CLIENT_PASSWORD ?? "",
      SMART_FINANCIAL_CLIENT_USERNAME: optionalSecrets.SMART_FINANCIAL_CLIENT_USERNAME ?? "smart-financial",
      TELEGRAM_BOT_TOKEN: optionalSecrets.TELEGRAM_BOT_TOKEN ?? "",
      TELEGRAM_CHAT_ID: optionalSecrets.TELEGRAM_CHAT_ID ?? "",
      TELEGRAM_MESSAGE_THREAD_ID: optionalSecrets.TELEGRAM_MESSAGE_THREAD_ID ?? "",
    };
  }

  override onStart(): void {
    console.log(JSON.stringify({ event: "review_backend_started" }));
  }

  override onStop(
    { exitCode, reason }: Parameters<Container<Env>["onStop"]>[0],
  ): void {
    console.log(JSON.stringify({
      event: "review_backend_stopped",
      exitCode,
      reason,
    }));
  }

  override onError(error: unknown): never {
    console.error(JSON.stringify({
      event: "review_backend_error",
      errorMessage: error instanceof Error ? error.message.slice(0, 500) : "",
      errorType: error instanceof Error ? error.name : typeof error,
    }));
    throw error;
  }

  override async onActivityExpired(): Promise<void> {
    const optionalSecrets = this.env as OptionalSecrets;
    const headers = new Headers({
      "x-automation-secret": this.env.CONVEX_HTTP_SECRET,
    });
    if (optionalSecrets.APP_PASSWORD) {
      headers.set("x-app-password", optionalSecrets.APP_PASSWORD);
    }
    try {
      const response = await this.containerFetch(
        "http://localhost/api/internal/queue-state",
        { headers },
      );
      const state = await readInternalJson<{ active?: number; pending?: number; background?: number }>(response, 'Queue state');
      if (hasLocalWork(state)) {
        this.renewActivityTimeout();
        console.log(JSON.stringify({
          event: "review_backend_kept_awake",
          active: state.active ?? 0,
          pending: state.pending ?? 0,
        }));
        return;
      }
    } catch (error) {
      console.error(JSON.stringify({
        event: "review_backend_idle_check_failed",
        errorType: error instanceof Error ? error.name : typeof error,
      }));
      this.renewActivityTimeout();
      return;
    }
    await this.stop();
  }
}

export default {
  async fetch(request: Request, env, ctx): Promise<Response> {
    const url = new URL(request.url);
    const surface = hostSurface(url.hostname);
    if (surface === "unknown") return secureResponse(unsupportedHostResponse(), surface);

    if (url.hostname === WWW_HOST) {
      return secureResponse(
        redirectResponse(new URL(url.pathname + url.search, PUBLIC_ORIGIN)),
        surface,
      );
    }

    if (surface === "legacy" && !url.pathname.startsWith("/api/")) {
      return secureResponse(redirectResponse(legacyDestination(url)), surface);
    }

    const legacyDocumentationView = legacyPartnerDocumentationView(url.pathname);

    if (url.pathname === '/signup' && (surface === 'public' || surface === 'admin')) {
      return secureResponse(redirectResponse(new URL('/signup' + url.search, CLIENT_ORIGIN)), surface);
    }

    if (legacyDocumentationView) {
      const destination = new URL("/developers/api", ADMIN_ORIGIN);
      destination.searchParams.set("view", legacyDocumentationView);
      return secureResponse(redirectResponse(destination), surface);
    }

    if (isPartnerDocumentationHub(url.pathname) && (surface === "workers" || surface === "api")) {
      return secureResponse(
        redirectResponse(new URL(`${url.pathname}${url.search}`, ADMIN_ORIGIN)),
        surface,
      );
    }

    // Demo routes terminate here: no customer reads, container calls, or email transport.
    if (url.pathname.startsWith('/api/demo/')) {
      if (surface !== 'client' && surface !== 'admin') return secureResponse(notFoundResponse(), surface);
      return secureResponse((await handleDemoApi(request, env))!, surface);
    }
    if (url.pathname === '/demo' || url.pathname.startsWith('/demo/')) {
      if (surface === 'public') return secureResponse(redirectResponse(new URL('/demo', CLIENT_ORIGIN)), surface);
      if ((surface === 'client' || surface === 'admin') && request.method === 'GET') return secureResponse(await env.ASSETS.fetch(request), surface);
      return secureResponse(notFoundResponse(), surface);
    }

    if (url.pathname.startsWith("/api/")) {
      if (!apiRequestAllowed(surface, url.pathname)) {
        return secureResponse(notFoundResponse(), surface);
      }
      const isClientSignIn = surface === "client" && (
        ['/api/client/session', '/api/client/signup', '/api/client/invitations/accept', '/api/client/advertiser-invitations/accept'].includes(url.pathname) && request.method === "POST"
      );
      const isAdminSignIn = surface === "admin"
        && isAdminSessionPath(url.pathname)
        && request.method === "POST";
      const isLegacyScannerRequest = surface === "legacy" && (
        url.pathname === "/api/live-scans/observe"
        || url.pathname === "/api/live-scans/creative"
      );
      if (isClientSignIn || isAdminSignIn) {
        const limiter = surface === "admin" ? env.ADMIN_AUTH_RATE_LIMITER : env.AUTH_RATE_LIMITER;
        const { success } = await limiter.limit({
          key: authRateLimitKey(request, surface),
        });
        if (!success) return secureResponse(rateLimitedResponse(), surface);
      }
      if (url.pathname === '/api/client/signup') {
        const prepared = await prepareSignup(request, env.CONVEX_HTTP_SECRET);
        if (prepared instanceof Response) return secureResponse(prepared, surface);
        request = prepared;
      }
      const backendStartedAt = Date.now();
      const releaseEmailRoute = emailRoute(url.pathname);
      if ((releaseEmailRoute === 'send' || releaseEmailRoute === 'release') && request.method === 'POST') {
        const headers = new Headers(request.headers);
        headers.delete('x-release-email-transport');
        if (releaseEmailRoute === 'send' || (env.RELEASE_EMAIL_FROM && env.RELEASE_EMAIL))
          headers.set('x-release-email-transport', env.CONVEX_HTTP_SECRET);
        request = new Request(request, { headers });
      }
      const edgeRead = await fetchReviewRead(request, env);
      if (edgeRead && edgeRead.status !== 401) {
        ctx.waitUntil(recordEdgeRead(env).catch(() => {
          console.warn(JSON.stringify({ event: 'edge_traffic_recording_failed' }));
        }));
      }
      let response = edgeRead ?? await fetchBackend(env, request);
      if (response.ok && releaseEmailRoute === 'options' && request.method === 'GET') {
        const data = await response.json() as Record<string, unknown>;
        response = Response.json({ ...data, sender: env.RELEASE_EMAIL_FROM, sending_enabled: Boolean(env.RELEASE_EMAIL_FROM && env.RELEASE_EMAIL) }, { headers: { 'cache-control': 'no-store' } });
      }
      if (response.ok && (releaseEmailRoute === 'send' || releaseEmailRoute === 'release') && request.method === 'POST') {
        const delivery = releaseEmailRoute === 'release'
          ? deliverPublisherRelease(env, await response.json<Parameters<typeof deliverPublisherRelease>[1]>())
          : deliverReleaseEmail(env, await response.json<Parameters<typeof deliverReleaseEmail>[1]>());
        ctx.waitUntil(delivery.then(() => undefined));
        const sent = await delivery;
        for (const name of ['access-control-allow-origin', 'access-control-allow-credentials', 'access-control-expose-headers', 'vary']) {
          const value = response.headers.get(name);
          if (value) sent.headers.set(name, value);
        }
        response = sent;
      }
      if (surface === "admin" && url.pathname === "/api/admin/platform" && response.ok) {
        const data = await response.json() as Record<string, unknown>;
        response = Response.json({ ...data, cloudflare: { status: "reachable", backend_latency_ms: Date.now() - backendStartedAt, configured_shards: backendShardCount(env), active_slot: backendSlot(env) } }, { headers: { "cache-control": "no-store" } });
      }
      if (
        (surface === "admin" || isLegacyScannerRequest)
        && response.status === 401
        && !isAdminSessionPath(url.pathname)
      ) {
        const { success } = await env.ADMIN_AUTH_RATE_LIMITER.limit({
          key: authRateLimitKey(request, surface),
        });
        if (!success) {
          await response.body?.cancel();
          return secureResponse(rateLimitedResponse(), surface);
        }
      }
      return secureResponse(response, surface);
    }

    if (surface === "api") {
      if (url.pathname === "/docs/kissterra" || url.pathname === "/docs/kissterra/" || isStaticAssetPath(url.pathname)) {
        return secureResponse(await env.ASSETS.fetch(request), surface);
      }
      return secureResponse(redirectResponse(new URL("/developers/api", ADMIN_ORIGIN)), surface);
    }

    if (surface === "workers") {
      return secureResponse(
        redirectResponse(new URL(url.pathname + url.search, API_ORIGIN)),
        surface,
      );
    }

    if (isStaticAssetPath(url.pathname)) {
      return secureResponse(await env.ASSETS.fetch(request), surface);
    }

    if (surface === "public") {
      if (url.pathname === "/" || url.pathname === "/pricing") return secureResponse(await env.ASSETS.fetch(request), surface);
      if (url.pathname === "/login") {
        return secureResponse(redirectResponse(new URL("/login", CLIENT_ORIGIN)), surface);
      }
      if (url.pathname === "/admin") {
        return secureResponse(redirectResponse(new URL("/login", ADMIN_ORIGIN)), surface);
      }
      if (url.pathname === "/developers/api") {
        return secureResponse(redirectResponse(new URL(url.pathname + url.search, ADMIN_ORIGIN)), surface);
      }
      return secureResponse(notFoundResponse(), surface);
    }

    if (surface === "client") {
      if (!isClientPagePath(url.pathname)) return secureResponse(notFoundResponse(), surface);
      return secureResponse(await env.ASSETS.fetch(request), surface);
    }

    if (surface === "admin") {
      if (shouldRedirectAdminPathToClient(url.pathname)) {
        return secureResponse(
          redirectResponse(new URL(url.pathname + url.search, CLIENT_ORIGIN)),
          surface,
        );
      }
      if (!isAdminPagePath(url.pathname)) return secureResponse(notFoundResponse(), surface);
      return secureResponse(await env.ASSETS.fetch(request), surface);
    }

    return secureResponse(notFoundResponse(), surface);
  },
  scheduled(_controller, env, ctx): void {
    ctx.waitUntil(dispatchPartnerJobs(env));
    const optionalSecrets = env as OptionalSecrets;
    const headers = new Headers({
      "content-type": "application/json",
      "x-automation-secret": env.CONVEX_HTTP_SECRET,
    });
    if (optionalSecrets.APP_PASSWORD) {
      headers.set("x-app-password", optionalSecrets.APP_PASSWORD);
    }
    const baseUrl = optionalSecrets.APP_PUBLIC_URL || ADMIN_ORIGIN;
    const request = new Request(new URL("/api/automations/internal/tick", baseUrl), {
      method: "POST",
      headers,
    });
    ctx.waitUntil((async () => {
      // Eligibility stays at the edge so an idle platform can scale to zero.
      if (!await hasDueAutomations(env)) return;
      const backend = env.REVIEW_BACKEND.getByName(backendName(env));
      const recoveryResponse = await backend.fetch(new Request(
        new URL("/api/internal/review-recovery", baseUrl),
        { method: "POST", headers },
      ));
      const recoveryResult = await readInternalJson<{
        already_draining?: boolean;
        drained?: boolean;
        queue?: { active?: number; pending?: number };
        recovered?: { failed?: number; requeued?: number };
      }>(recoveryResponse, 'Review recovery');
      console.log(JSON.stringify({
        event: "review_recovery_tick",
        alreadyDraining: recoveryResult.already_draining ?? false,
        drained: recoveryResult.drained ?? false,
        active: recoveryResult.queue?.active ?? 0,
        pending: recoveryResult.queue?.pending ?? 0,
        failed: recoveryResult.recovered?.failed ?? 0,
        requeued: recoveryResult.recovered?.requeued ?? 0,
      }));
      const response = await backend.fetch(request);
      await drainInternalResponse(response, 'Automation tick');
    })());
  },
} satisfies ExportedHandler<Env>;
