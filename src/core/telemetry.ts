/**
 * Non-blocking PostHog (project 309065) + Datadog (gated on DD_ENABLED) + Mixpanel
 * + Sentry (gated on SENTRY_DSN) telemetry for RingZero.
 *
 * All dispatches are scheduled via Cloudflare Pages `context.waitUntil(...)` so they
 * never add latency to voice turns or checkout responses, and fail silently if an upstream
 * collector is unreachable.
 *
 * Cost / safety guardrails:
 *   - Datadog logs & metrics are a complete no-op unless `DD_ENABLED=true` AND `DD_API_KEY` is set.
 *   - Sentry error envelopes are a complete no-op unless `SENTRY_DSN` is configured and valid.
 */

export interface TelemetryEnv {
  POSTHOG_API_KEY?: string;
  POSTHOG_HOST?: string;
  DD_ENABLED?: string;
  DD_API_KEY?: string;
  DD_SITE?: string;
  DD_SERVICE?: string;
  DD_ENV?: string;
  MIXPANEL_TOKEN?: string;
  MIXPANEL_HOST?: string;
  SENTRY_DSN?: string;
  SENTRY_ENVIRONMENT?: string;
  SENTRY_RELEASE?: string;
}

export interface TelemetryEvent {
  event: string;
  distinctId?: string;
  properties?: Record<string, string | number | boolean | null | undefined>;
}

export interface DatadogMetricInput {
  name: string;
  value: number;
  type?: "count" | "gauge" | "rate";
  tags?: string[];
  timestampSec?: number;
}

export interface SentryErrorContext {
  route?: string;
  method?: string;
  tags?: Record<string, string>;
  extra?: Record<string, string | number | boolean | null | undefined>;
}

export interface ParsedSentryDsn {
  envelopeUrl: string;
  publicKey: string;
  dsn: string;
}

const SECRET_PATTERNS: RegExp[] = [
  /\b(sk|pk|rk|whsec|sk_car|sk_live|sk_test)[-_][A-Za-z0-9_-]{8,}/g,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\b(?:postgres(?:ql)?|mysql|redis):\/\/[^\s"']+/gi,
];

function isTruthyFlag(raw: string | undefined): boolean {
  if (!raw) return false;
  const v = raw.trim().toLowerCase();
  return v === "true" || v === "1" || v === "yes" || v === "on";
}

export function scrubTelemetryText(text: string): string {
  let out = text;
  for (const re of SECRET_PATTERNS) out = out.replace(re, "[redacted]");
  return out.slice(0, 8_000);
}

export function isDatadogEnabled(env: TelemetryEnv): boolean {
  return isTruthyFlag(env.DD_ENABLED) && Boolean(env.DD_API_KEY?.trim());
}

export function resolveDatadogSite(env: TelemetryEnv): string {
  return (env.DD_SITE?.trim() || "datadoghq.com").replace(/^https?:\/\//, "").replace(/\/+$/, "");
}

export function parseSentryDsn(dsn: string | undefined): ParsedSentryDsn | null {
  if (!dsn?.trim()) return null;
  try {
    const url = new URL(dsn.trim());
    const projectId = url.pathname.split("/").filter(Boolean).pop();
    if (!url.username || !projectId || !/^\d+$/.test(projectId)) return null;
    const prefix = url.pathname.slice(0, url.pathname.lastIndexOf("/"));
    return {
      envelopeUrl: `${url.protocol}//${url.host}${prefix}/api/${projectId}/envelope/`,
      publicKey: url.username,
      dsn: dsn.trim(),
    };
  } catch {
    return null;
  }
}

export function isSentryConfigured(env: TelemetryEnv): boolean {
  return parseSentryDsn(env.SENTRY_DSN) !== null;
}

export function telemetryConfigured(env: TelemetryEnv): {
  posthog: boolean;
  datadog: boolean;
  datadogEnabled: boolean;
  mixpanel: boolean;
  sentry: boolean;
} {
  return {
    posthog: Boolean(env.POSTHOG_API_KEY?.trim()),
    datadog: isDatadogEnabled(env),
    datadogEnabled: isTruthyFlag(env.DD_ENABLED),
    mixpanel: Boolean(env.MIXPANEL_TOKEN?.trim()),
    sentry: isSentryConfigured(env),
  };
}

export function emitTelemetry(
  env: TelemetryEnv,
  payload: TelemetryEvent,
  waitUntil?: (promise: Promise<unknown>) => void,
  fetchImpl: typeof fetch = fetch,
): void {
  const hasPosthog = Boolean(env.POSTHOG_API_KEY?.trim());
  const hasDatadog = isDatadogEnabled(env);
  const hasMixpanel = Boolean(env.MIXPANEL_TOKEN?.trim());
  if (!hasPosthog && !hasDatadog && !hasMixpanel) return;

  const props: Record<string, string | number | boolean | null> = {};
  for (const [k, v] of Object.entries(payload.properties ?? {})) {
    if (v !== undefined) props[k] = v;
  }
  const distinctId = payload.distinctId || "ringzero-anon";
  const tasks: Array<Promise<unknown>> = [];

  if (hasPosthog && env.POSTHOG_API_KEY) {
    const host = (env.POSTHOG_HOST || "https://us.i.posthog.com").replace(/\/+$/, "");
    tasks.push(
      fetchImpl(host + "/capture/", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          api_key: env.POSTHOG_API_KEY,
          event: payload.event,
          distinct_id: distinctId,
          properties: {
            app: "ringzero",
            service: "ringzero",
            posthog_project_id: 309065,
            $lib: "ringzero-pages",
            ...props,
          },
        }),
      }).catch(() => undefined),
    );
  }

  if (hasDatadog && env.DD_API_KEY) {
    const site = resolveDatadogSite(env);
    const service = env.DD_SERVICE?.trim() || "ringzero";
    const ddEnv = env.DD_ENV?.trim() || "production";
    tasks.push(
      fetchImpl(`https://http-intake.logs.${site}/api/v2/logs`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "DD-API-KEY": env.DD_API_KEY.trim(),
        },
        body: JSON.stringify([
          {
            ddsource: "cloudflare-pages",
            ddtags: `env:${ddEnv},service:${service},event:${payload.event}`,
            hostname: "ringzero.auraone.ai",
            service,
            status: "info",
            message: `${service}:${payload.event}`,
            distinct_id: distinctId,
            event: payload.event,
            attributes: props,
          },
        ]),
      }).catch(() => undefined),
    );
  }

  if (hasMixpanel && env.MIXPANEL_TOKEN) {
    const mixpanelHost = (env.MIXPANEL_HOST || "https://api.mixpanel.com").replace(/\/+$/, "");
    const insertId =
      typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
        ? crypto.randomUUID()
        : `rz-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
    tasks.push(
      fetchImpl(`${mixpanelHost}/track`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "text/plain",
        },
        body: JSON.stringify([
          {
            event: payload.event,
            properties: {
              token: env.MIXPANEL_TOKEN,
              distinct_id: distinctId,
              time: Math.floor(Date.now() / 1000),
              $insert_id: insertId,
              app: "ringzero",
              service: "ringzero",
              $lib: "ringzero-pages",
              ...props,
            },
          },
        ]),
      }).catch(() => undefined),
    );
  }

  const all = Promise.allSettled(tasks).then(() => undefined);
  if (typeof waitUntil === "function") {
    waitUntil(all);
  } else {
    void all;
  }
}

/**
 * Forward a Datadog v2 metric series point (`https://api.${DD_SITE}/api/v2/series`).
 * Complete zero-fetch no-op unless `DD_ENABLED=true` AND `DD_API_KEY` is configured.
 */
export function emitDatadogMetric(
  env: TelemetryEnv,
  metric: DatadogMetricInput,
  waitUntil?: (promise: Promise<unknown>) => void,
  fetchImpl: typeof fetch = fetch,
): void {
  if (!isDatadogEnabled(env) || !env.DD_API_KEY) return;
  if (!metric.name.trim() || !Number.isFinite(metric.value)) return;

  const site = resolveDatadogSite(env);
  const service = env.DD_SERVICE?.trim() || "ringzero";
  const ddEnv = env.DD_ENV?.trim() || "production";
  const ddType = metric.type === "rate" ? 2 : metric.type === "gauge" ? 3 : 1;
  const timestamp = metric.timestampSec ?? Math.floor(Date.now() / 1000);
  const tags = Array.from(new Set([`env:${ddEnv}`, `service:${service}`, ...(metric.tags ?? [])]));

  const task = fetchImpl(`https://api.${site}/api/v2/series`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "DD-API-KEY": env.DD_API_KEY.trim(),
    },
    body: JSON.stringify({
      series: [
        {
          metric: metric.name.trim(),
          type: ddType,
          points: [{ timestamp, value: metric.value }],
          tags,
        },
      ],
    }),
  }).catch(() => undefined);

  if (typeof waitUntil === "function") {
    waitUntil(task);
  } else {
    void task;
  }
}

function hex32(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function parseStackFrames(stack: string | undefined) {
  if (!stack) return undefined;
  const frames = stack
    .split("\n")
    .slice(1, 40)
    .map((line) => {
      const m = /at (?:(.+?) \()?(.+?):(\d+):(\d+)\)?$/.exec(line.trim());
      if (!m) return null;
      return { function: m[1] ?? "?", filename: m[2], lineno: Number(m[3]), colno: Number(m[4]) };
    })
    .filter(Boolean)
    .reverse();
  return frames.length ? { frames } : undefined;
}

export function buildSentryEnvelope(
  dsn: ParsedSentryDsn,
  error: unknown,
  ctx: SentryErrorContext,
  env: TelemetryEnv,
  now: Date = new Date(),
): string {
  const eventId = hex32();
  const type = error instanceof Error ? error.name || "Error" : "NonError";
  const value = scrubTelemetryText(error instanceof Error ? error.message : String(error));
  const stack = error instanceof Error && error.stack ? scrubTelemetryText(error.stack) : undefined;
  const service = env.DD_SERVICE?.trim() || "ringzero";

  const event = {
    event_id: eventId,
    timestamp: now.getTime() / 1000,
    platform: "javascript",
    level: "error",
    logger: service,
    server_name: service,
    environment: env.SENTRY_ENVIRONMENT?.trim() || env.DD_ENV?.trim() || "production",
    ...(env.SENTRY_RELEASE?.trim() ? { release: env.SENTRY_RELEASE.trim() } : {}),
    ...(ctx.route ? { transaction: ctx.route } : {}),
    tags: { service, ...(ctx.tags ?? {}) },
    ...(ctx.extra ? { extra: ctx.extra } : {}),
    ...(ctx.route ? { request: { url: ctx.route, ...(ctx.method ? { method: ctx.method } : {}) } } : {}),
    exception: { values: [{ type, value, stacktrace: parseStackFrames(stack) }] },
  };
  const header = { event_id: eventId, dsn: dsn.dsn, sent_at: now.toISOString() };
  return `${JSON.stringify(header)}\n${JSON.stringify({ type: "event" })}\n${JSON.stringify(event)}\n`;
}

/**
 * Lightweight, non-blocking Sentry error envelope reporter.
 * Complete zero-fetch no-op when `SENTRY_DSN` is unset or invalid. Never throws.
 */
export function reportSentryError(
  env: TelemetryEnv,
  error: unknown,
  ctx: SentryErrorContext = {},
  waitUntil?: (promise: Promise<unknown>) => void,
  fetchImpl: typeof fetch = fetch,
): boolean {
  const dsn = parseSentryDsn(env.SENTRY_DSN);
  if (!dsn) return false;

  const task = fetchImpl(dsn.envelopeUrl, {
    method: "POST",
    headers: {
      "content-type": "application/x-sentry-envelope",
      "x-sentry-auth": `Sentry sentry_version=7, sentry_key=${dsn.publicKey}, sentry_client=ringzero/0.1`,
    },
    body: buildSentryEnvelope(dsn, error, ctx, env),
    signal: AbortSignal.timeout(5_000),
  }).catch(() => undefined);

  if (typeof waitUntil === "function") {
    waitUntil(task);
  } else {
    void task;
  }
  return true;
}
