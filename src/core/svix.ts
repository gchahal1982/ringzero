/**
 * Zero-dependency Svix REST webhook delivery adapter for RingZero.
 *
 * SAFETY GATE: `WEBHOOK_DELIVERY_PROVIDER` MUST default to `"native"` for instant
 * 1-env-var rollback. Svix calls are ONLY made when `WEBHOOK_DELIVERY_PROVIDER=svix`
 * and `SVIX_API_KEY` (or `SVIX_AUTH_TOKEN`) is configured.
 *
 * Pure Web APIs (fetch + Web Crypto) — runs natively on Cloudflare Pages Functions & Node.
 */

export const DEFAULT_SVIX_API_URL = "https://api.us.svix.com/api/v1";
const DEFAULT_TIMEOUT_MS = 10_000;

export type WebhookDeliveryProvider = "native" | "svix";

export const RINGZERO_WEBHOOK_EVENTS = [
  "call.completed",
  "booking.created",
  "telephony.provisioned",
  "reminder.sent",
] as const;

export type RingZeroWebhookEvent = (typeof RINGZERO_WEBHOOK_EVENTS)[number];

const RINGZERO_WEBHOOK_EVENT_SET: ReadonlySet<string> = new Set(RINGZERO_WEBHOOK_EVENTS);

export function isRingZeroWebhookEvent(eventType: string): eventType is RingZeroWebhookEvent {
  return RINGZERO_WEBHOOK_EVENT_SET.has(eventType);
}

export interface SvixEnv {
  WEBHOOK_DELIVERY_PROVIDER?: string;
  SVIX_API_KEY?: string;
  SVIX_AUTH_TOKEN?: string;
  SVIX_API_URL?: string;
  RINGZERO_WEBHOOK_URL?: string;
  RINGZERO_WEBHOOK_SECRET?: string;
}

/** Always defaults to `"native"` unless explicitly configured as `"svix"`. */
export function resolveWebhookDeliveryProvider(env: SvixEnv = {}): WebhookDeliveryProvider {
  return env.WEBHOOK_DELIVERY_PROVIDER?.trim().toLowerCase() === "svix" ? "svix" : "native";
}

export function resolveSvixApiKey(env: SvixEnv = {}): string | null {
  return env.SVIX_API_KEY?.trim() || env.SVIX_AUTH_TOKEN?.trim() || null;
}

export function resolveSvixApiUrl(env: SvixEnv = {}): string {
  return (env.SVIX_API_URL?.trim() || DEFAULT_SVIX_API_URL).replace(/\/+$/, "");
}

export function isSvixDeliveryActive(env: SvixEnv = {}): boolean {
  return resolveWebhookDeliveryProvider(env) === "svix" && resolveSvixApiKey(env) !== null;
}

export function webhookDeliveryConfigured(env: SvixEnv = {}): {
  provider: WebhookDeliveryProvider;
  svixConfigured: boolean;
  svixActive: boolean;
  nativeConfigured: boolean;
} {
  const provider = resolveWebhookDeliveryProvider(env);
  const svixConfigured = resolveSvixApiKey(env) !== null;
  return {
    provider,
    svixConfigured,
    svixActive: provider === "svix" && svixConfigured,
    nativeConfigured: Boolean(env.RINGZERO_WEBHOOK_URL?.trim()),
  };
}

export function buildRingZeroSvixAppUid(tenantId: string): string {
  const cleaned = tenantId.trim().replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 200);
  if (!cleaned) {
    throw new Error("buildRingZeroSvixAppUid requires a non-empty tenantId.");
  }
  return `ringzero_${cleaned}`;
}

export class SvixApiError extends Error {
  readonly code = "SVIX_API_ERROR";
  constructor(
    readonly status: number,
    readonly endpoint: string,
    readonly detail: string,
  ) {
    super(`Svix API ${endpoint} failed with HTTP ${status}: ${detail.slice(0, 300)}`);
    this.name = "SvixApiError";
  }
}

export interface SvixApplication {
  id: string;
  uid?: string | null;
  name: string;
  metadata?: Record<string, string>;
}

export interface SvixMessageResponse {
  id: string;
  eventId?: string | null;
  eventType: string;
  timestamp?: string;
}

export interface SvixPortalAccessResponse {
  url: string;
  token: string;
}

export interface SvixWebhookAdapterOptions {
  apiKey?: string;
  apiUrl?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export class SvixWebhookAdapter {
  private readonly apiKey: string;
  private readonly apiUrl: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(options: SvixWebhookAdapterOptions = {}) {
    const key = options.apiKey?.trim() || "";
    if (!key) {
      throw new Error("SvixWebhookAdapter requires SVIX_API_KEY (or SVIX_AUTH_TOKEN).");
    }
    this.apiKey = key;
    this.apiUrl = (options.apiUrl?.trim() || DEFAULT_SVIX_API_URL).replace(/\/+$/, "");
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  private async request<T>(
    method: "GET" | "POST" | "DELETE",
    path: string,
    options: { body?: unknown; idempotencyKey?: string } = {},
  ): Promise<T> {
    const normalizedPath = path.startsWith("/") ? path : `/${path}`;
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.apiKey}`,
      Accept: "application/json",
    };
    if (options.idempotencyKey) {
      headers["idempotency-key"] = options.idempotencyKey;
    }

    let bodyStr: string | undefined;
    if (options.body !== undefined) {
      headers["Content-Type"] = "application/json";
      bodyStr = JSON.stringify(options.body);
    }

    const init: RequestInit = {
      method,
      headers,
      signal: AbortSignal.timeout(this.timeoutMs),
    };
    if (bodyStr !== undefined) {
      init.body = bodyStr;
    }

    const response = await this.fetchImpl(`${this.apiUrl}${normalizedPath}`, init);
    const text = await response.text().catch(() => "");
    if (!response.ok) {
      throw new SvixApiError(response.status, normalizedPath, text || response.statusText);
    }
    if (!text) return {} as T;
    return JSON.parse(text) as T;
  }

  async upsertApplication(input: {
    uid: string;
    name: string;
    metadata?: Record<string, string>;
  }): Promise<SvixApplication> {
    try {
      return await this.request<SvixApplication>("POST", "/app?get_if_exists=true", {
        body: {
          uid: input.uid,
          name: input.name,
          ...(input.metadata ? { metadata: input.metadata } : {}),
        },
      });
    } catch (error) {
      if (error instanceof SvixApiError && error.status === 409) {
        return this.request<SvixApplication>("GET", `/app/${encodeURIComponent(input.uid)}`);
      }
      throw error;
    }
  }

  async deleteApplication(appIdOrUid: string): Promise<{ deleted: true }> {
    await this.request<unknown>("DELETE", `/app/${encodeURIComponent(appIdOrUid)}`);
    return { deleted: true };
  }

  async sendMessage(input: {
    appIdOrUid: string;
    eventType: string;
    payload: Record<string, unknown>;
    eventId?: string;
    channels?: string[];
  }): Promise<SvixMessageResponse> {
    return this.request<SvixMessageResponse>(
      "POST",
      `/app/${encodeURIComponent(input.appIdOrUid)}/msg`,
      {
        ...(input.eventId ? { idempotencyKey: input.eventId } : {}),
        body: {
          eventType: input.eventType,
          payload: input.payload,
          ...(input.eventId ? { eventId: input.eventId } : {}),
          ...(input.channels?.length ? { channels: input.channels } : {}),
        },
      },
    );
  }

  async createPortalUrl(
    appIdOrUid: string,
    options: { readOnly?: boolean } = {},
  ): Promise<SvixPortalAccessResponse> {
    return this.request<SvixPortalAccessResponse>(
      "POST",
      `/auth/app-portal-access/${encodeURIComponent(appIdOrUid)}`,
      {
        body: {
          ...(options.readOnly !== undefined ? { readOnly: options.readOnly } : {}),
        },
      },
    );
  }

  async deliverRingZeroEvent(input: {
    tenantId: string;
    eventId: string;
    eventType: RingZeroWebhookEvent;
    data: Record<string, unknown>;
    createdAt?: Date | string;
  }): Promise<{ appId: string; messageId: string; eventId: string; eventType: RingZeroWebhookEvent }> {
    if (!isRingZeroWebhookEvent(input.eventType)) {
      throw new Error(`Unsupported RingZero webhook eventType: ${String(input.eventType)}`);
    }
    const uid = buildRingZeroSvixAppUid(input.tenantId);
    const app = await this.upsertApplication({
      uid,
      name: `RingZero Tenant ${input.tenantId}`,
      metadata: { tenantId: input.tenantId, service: "ringzero" },
    });
    const createdAtIso =
      input.createdAt instanceof Date
        ? input.createdAt.toISOString()
        : typeof input.createdAt === "string"
          ? input.createdAt
          : new Date().toISOString();

    const message = await this.sendMessage({
      appIdOrUid: app.id || uid,
      eventType: input.eventType,
      eventId: input.eventId,
      payload: {
        eventId: input.eventId,
        eventType: input.eventType,
        createdAt: createdAtIso,
        data: input.data,
      },
    });
    return {
      appId: app.id,
      messageId: message.id,
      eventId: message.eventId ?? input.eventId,
      eventType: input.eventType,
    };
  }
}

export function createSvixWebhookAdapter(env: SvixEnv, fetchImpl?: typeof fetch): SvixWebhookAdapter {
  const apiKey = resolveSvixApiKey(env);
  if (!apiKey) {
    throw new Error("SVIX_API_KEY (or SVIX_AUTH_TOKEN) is not configured.");
  }
  return new SvixWebhookAdapter({
    apiKey,
    apiUrl: resolveSvixApiUrl(env),
    ...(fetchImpl ? { fetchImpl } : {}),
  });
}

async function hmacSha256Hex(secret: string, message: string): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(message));
  return Array.from(new Uint8Array(sig), (b) => b.toString(16).padStart(2, "0")).join("");
}

export type WebhookDispatchResult =
  | {
      ok: true;
      skipped: true;
      provider: WebhookDeliveryProvider;
      reason: "native_url_not_configured" | "svix_not_configured";
    }
  | {
      ok: true;
      skipped: false;
      provider: "svix";
      appId: string;
      messageId: string;
      eventId: string;
      eventType: RingZeroWebhookEvent;
    }
  | {
      ok: true;
      skipped: false;
      provider: "native";
      status: number;
      eventId: string;
      eventType: RingZeroWebhookEvent;
    }
  | {
      ok: false;
      skipped: false;
      provider: WebhookDeliveryProvider;
      error: string;
      status?: number;
    };

/**
 * Dispatch a RingZero webhook event through either Svix (only when
 * `WEBHOOK_DELIVERY_PROVIDER=svix` and `SVIX_API_KEY` is configured) or native HTTP POST.
 */
export async function dispatchWebhookEvent(params: {
  env: SvixEnv;
  tenantId: string;
  eventId: string;
  eventType: RingZeroWebhookEvent;
  data: Record<string, unknown>;
  nativeUrl?: string;
  nativeSecret?: string;
  createdAt?: Date | string;
  fetchImpl?: typeof fetch;
}): Promise<WebhookDispatchResult> {
  const provider = resolveWebhookDeliveryProvider(params.env);
  const fetchImpl = params.fetchImpl ?? fetch;

  if (provider === "svix") {
    const apiKey = resolveSvixApiKey(params.env);
    if (!apiKey) {
      return { ok: true, skipped: true, provider: "svix", reason: "svix_not_configured" };
    }
    try {
      const adapter = new SvixWebhookAdapter({
        apiKey,
        apiUrl: resolveSvixApiUrl(params.env),
        fetchImpl,
      });
      const delivered = await adapter.deliverRingZeroEvent({
        tenantId: params.tenantId,
        eventId: params.eventId,
        eventType: params.eventType,
        data: params.data,
        ...(params.createdAt ? { createdAt: params.createdAt } : {}),
      });
      return {
        ok: true,
        skipped: false,
        provider: "svix",
        ...delivered,
      };
    } catch (err) {
      if (err instanceof SvixApiError) {
        return { ok: false, skipped: false, provider: "svix", error: err.message, status: err.status };
      }
      return {
        ok: false,
        skipped: false,
        provider: "svix",
        error: err instanceof Error ? err.message : "svix_delivery_failed",
      };
    }
  }

  const targetUrl = (params.nativeUrl ?? params.env.RINGZERO_WEBHOOK_URL)?.trim();
  if (!targetUrl) {
    return { ok: true, skipped: true, provider: "native", reason: "native_url_not_configured" };
  }

  const createdAtIso =
    params.createdAt instanceof Date
      ? params.createdAt.toISOString()
      : typeof params.createdAt === "string"
        ? params.createdAt
        : new Date().toISOString();

  const body = JSON.stringify({
    eventId: params.eventId,
    eventType: params.eventType,
    tenantId: params.tenantId,
    createdAt: createdAtIso,
    data: params.data,
  });

  const headers: Record<string, string> = {
    "content-type": "application/json",
    "x-ringzero-event": params.eventType,
    "x-ringzero-event-id": params.eventId,
  };
  const secret = (params.nativeSecret ?? params.env.RINGZERO_WEBHOOK_SECRET)?.trim();
  if (secret) {
    const ts = String(Math.floor(Date.now() / 1000));
    const sig = await hmacSha256Hex(secret, `${ts}.${body}`);
    headers["x-ringzero-signature"] = `t=${ts},v1=${sig}`;
  }

  try {
    const res = await fetchImpl(targetUrl, {
      method: "POST",
      headers,
      body,
      signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
    });
    if (!res.ok) {
      return {
        ok: false,
        skipped: false,
        provider: "native",
        error: `native_webhook_http_${res.status}`,
        status: res.status,
      };
    }
    return {
      ok: true,
      skipped: false,
      provider: "native",
      status: res.status,
      eventId: params.eventId,
      eventType: params.eventType,
    };
  } catch (err) {
    return {
      ok: false,
      skipped: false,
      provider: "native",
      error: err instanceof Error ? err.message : "native_webhook_network_error",
    };
  }
}
