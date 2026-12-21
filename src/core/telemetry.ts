/**
 * Non-blocking PostHog (project 309065) + Datadog telemetry for RingZero.
 *
 * All dispatches are scheduled via Cloudflare Pages `context.waitUntil(...)` so they
 * never add latency to voice turns or checkout responses, and fail silently if an upstream
 * collector is unreachable. When neither POSTHOG_API_KEY nor DD_API_KEY is configured,
 * zero outbound requests are made.
 */

export interface TelemetryEnv {
  POSTHOG_API_KEY?: string;
  POSTHOG_HOST?: string;
  DD_API_KEY?: string;
  DD_SITE?: string;
}

export interface TelemetryEvent {
  event: string;
  distinctId?: string;
  properties?: Record<string, string | number | boolean | null | undefined>;
}

export function telemetryConfigured(env: TelemetryEnv): { posthog: boolean; datadog: boolean } {
  return {
    posthog: Boolean(env.POSTHOG_API_KEY),
    datadog: Boolean(env.DD_API_KEY),
  };
}

export function emitTelemetry(
  env: TelemetryEnv,
  payload: TelemetryEvent,
  waitUntil?: (promise: Promise<unknown>) => void,
  fetchImpl: typeof fetch = fetch,
): void {
  const hasPosthog = Boolean(env.POSTHOG_API_KEY);
  const hasDatadog = Boolean(env.DD_API_KEY);
  if (!hasPosthog && !hasDatadog) return;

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
    const site = (env.DD_SITE || "datadoghq.com").replace(/^https?:\/\//, "").replace(/\/+$/, "");
    tasks.push(
      fetchImpl(`https://http-intake.logs.${site}/api/v2/logs`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "DD-API-KEY": env.DD_API_KEY,
        },
        body: JSON.stringify([
          {
            ddsource: "cloudflare-pages",
            ddtags: `env:prod,service:ringzero,event:${payload.event}`,
            hostname: "ringzero.auraone.ai",
            service: "ringzero",
            status: "info",
            message: `ringzero:${payload.event}`,
            distinct_id: distinctId,
            event: payload.event,
            attributes: props,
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
