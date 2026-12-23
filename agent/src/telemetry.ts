/**
 * Self-contained Datadog (`DD_ENABLED`) + Sentry (`SENTRY_DSN`) telemetry client
 * for `ringzero-livekit-agent` (Render background worker).
 *
 * - Datadog HTTP logs (`/api/v2/logs`) & metrics (`/api/v2/series`) are complete no-ops
 *   when `DD_ENABLED` is false/unset or `DD_API_KEY` is missing.
 * - Sentry envelope capture is a complete no-op when `SENTRY_DSN` is unset or invalid.
 * - Never blocks calls or throws on collector failure; scrubs secrets before dispatch.
 */

import { randomBytes } from "node:crypto";
import type { AgentConfig } from "./config.js";

const SECRET_PATTERNS: RegExp[] = [
  /\b(sk|pk|rk|whsec|sk_car|sk_live|sk_test)[-_][A-Za-z0-9_-]{8,}/g,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\b(?:postgres(?:ql)?|mysql|redis):\/\/[^\s"']+/gi,
];

function scrub(text: string): string {
  let out = text;
  for (const re of SECRET_PATTERNS) out = out.replace(re, "[redacted]");
  return out.slice(0, 8_000);
}

export interface AgentTelemetryTarget {
  ddEnabled: boolean;
  ddApiKey?: string;
  ddSite: string;
  ddService: string;
  ddEnv: string;
  sentryDsn?: string;
  sentryEnvironment: string;
}

export function telemetryTargetFromEnv(env: NodeJS.ProcessEnv = process.env): AgentTelemetryTarget {
  const rawDd = env.DD_ENABLED?.trim().toLowerCase();
  const ddEnabled = rawDd === "true" || rawDd === "1" || rawDd === "yes" || rawDd === "on";
  const ddApiKey = env.DD_API_KEY?.trim();
  const sentryDsn = env.SENTRY_DSN?.trim();
  return {
    ddEnabled,
    ...(ddApiKey ? { ddApiKey } : {}),
    ddSite: (env.DD_SITE?.trim() || "datadoghq.com").replace(/^https?:\/\//, "").replace(/\/+$/, ""),
    ddService: env.DD_SERVICE?.trim() || "ringzero-livekit-agent",
    ddEnv: env.DD_ENV?.trim() || env.NODE_ENV?.trim() || "production",
    ...(sentryDsn ? { sentryDsn } : {}),
    sentryEnvironment: env.SENTRY_ENVIRONMENT?.trim() || env.DD_ENV?.trim() || env.NODE_ENV?.trim() || "production",
  };
}

export function telemetryTargetFromConfig(cfg: AgentConfig): AgentTelemetryTarget {
  return {
    ddEnabled: cfg.ddEnabled,
    ...(cfg.ddApiKey ? { ddApiKey: cfg.ddApiKey } : {}),
    ddSite: cfg.ddSite,
    ddService: cfg.ddService,
    ddEnv: cfg.ddEnv,
    ...(cfg.sentryDsn ? { sentryDsn: cfg.sentryDsn } : {}),
    sentryEnvironment: cfg.sentryEnvironment,
  };
}

export function isAgentDatadogActive(target: AgentTelemetryTarget): boolean {
  return target.ddEnabled && Boolean(target.ddApiKey?.trim());
}

export async function emitAgentDatadogLog(
  target: AgentTelemetryTarget,
  input: {
    event: string;
    message: string;
    status?: "info" | "warn" | "error";
    attributes?: Record<string, string | number | boolean | null | undefined>;
  },
  fetchImpl: typeof fetch = fetch,
): Promise<boolean> {
  if (!isAgentDatadogActive(target) || !target.ddApiKey) return false;
  try {
    const res = await fetchImpl(`https://http-intake.logs.${target.ddSite}/api/v2/logs`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "DD-API-KEY": target.ddApiKey,
      },
      body: JSON.stringify([
        {
          ddsource: "render-worker",
          ddtags: `env:${target.ddEnv},service:${target.ddService},event:${input.event}`,
          service: target.ddService,
          status: input.status ?? "info",
          message: scrub(input.message),
          event: input.event,
          attributes: input.attributes ?? {},
        },
      ]),
      signal: AbortSignal.timeout(4_000),
    });
    return res.ok;
  } catch {
    return false;
  }
}

export async function emitAgentDatadogMetric(
  target: AgentTelemetryTarget,
  input: {
    name: string;
    value: number;
    type?: "count" | "gauge" | "rate";
    tags?: string[];
  },
  fetchImpl: typeof fetch = fetch,
): Promise<boolean> {
  if (!isAgentDatadogActive(target) || !target.ddApiKey) return false;
  if (!input.name.trim() || !Number.isFinite(input.value)) return false;

  const ddType = input.type === "rate" ? 2 : input.type === "gauge" ? 3 : 1;
  const tags = Array.from(new Set([`env:${target.ddEnv}`, `service:${target.ddService}`, ...(input.tags ?? [])]));
  try {
    const res = await fetchImpl(`https://api.${target.ddSite}/api/v2/series`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "DD-API-KEY": target.ddApiKey,
      },
      body: JSON.stringify({
        series: [
          {
            metric: input.name.trim(),
            type: ddType,
            points: [{ timestamp: Math.floor(Date.now() / 1000), value: input.value }],
            tags,
          },
        ],
      }),
      signal: AbortSignal.timeout(4_000),
    });
    return res.ok;
  } catch {
    return false;
  }
}

function parseDsn(dsn: string | undefined): { envelopeUrl: string; publicKey: string; dsn: string } | null {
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

export async function reportAgentSentryError(
  target: AgentTelemetryTarget,
  error: unknown,
  tags: Record<string, string> = {},
  fetchImpl: typeof fetch = fetch,
): Promise<boolean> {
  const parsed = parseDsn(target.sentryDsn);
  if (!parsed) return false;

  const eventId = randomBytes(16).toString("hex");
  const now = new Date();
  const type = error instanceof Error ? error.name || "Error" : "NonError";
  const value = scrub(error instanceof Error ? error.message : String(error));
  const envelope = [
    JSON.stringify({ event_id: eventId, dsn: parsed.dsn, sent_at: now.toISOString() }),
    JSON.stringify({ type: "event" }),
    JSON.stringify({
      event_id: eventId,
      timestamp: now.getTime() / 1000,
      platform: "node",
      level: "error",
      logger: target.ddService,
      server_name: target.ddService,
      environment: target.sentryEnvironment,
      tags: { service: target.ddService, ...tags },
      exception: { values: [{ type, value }] },
    }),
  ].join("\n") + "\n";

  try {
    const res = await fetchImpl(parsed.envelopeUrl, {
      method: "POST",
      headers: {
        "content-type": "application/x-sentry-envelope",
        "x-sentry-auth": `Sentry sentry_version=7, sentry_key=${parsed.publicKey}, sentry_client=ringzero-livekit-agent/0.1`,
      },
      body: envelope,
      signal: AbortSignal.timeout(4_000),
    });
    return res.ok;
  } catch {
    return false;
  }
}
