/**
 * Nango customer calendar & Field Service Management (FSM) sync helper for RingZero.
 *
 * Connects paying $299/mo SMB customers' Google Calendar, Cal.com, ServiceTitan,
 * or Jobber accounts via Nango REST API (`https://api.nango.dev`) so RingZero
 * voice bookings write directly onto the business's dispatch calendar.
 *
 * Pure fetch (zero Node dependencies) — runs natively on Cloudflare Pages Functions.
 */

import { BUSINESS } from "./business.js";
import type { Booking } from "./types.js";

export const DEFAULT_NANGO_BASE_URL = "https://api.nango.dev";

export const NANGO_CALENDAR_PROVIDERS = [
  "google-calendar",
  "cal-com",
  "servicetitan",
  "jobber",
] as const;

export type NangoCalendarProvider = (typeof NANGO_CALENDAR_PROVIDERS)[number];

export interface NangoEnv {
  NANGO_SECRET_KEY?: string;
  NANGO_BASE_URL?: string;
}

export interface NangoIntegrationSummary {
  unique_key: string;
  provider: string;
}

export interface NangoConnectionSummary {
  id?: number | string;
  connection_id: string;
  provider_config_key: string;
  provider?: string;
  created?: string;
  end_user?: { id?: string; email?: string; display_name?: string };
}

export interface NangoConnectSessionResult {
  token: string;
  connectLink?: string;
  expiresAt?: string;
}

export type CalendarSyncResult =
  | {
      ok: true;
      skipped: true;
      reason: "nango_not_configured";
      provider: NangoCalendarProvider;
    }
  | {
      ok: true;
      skipped: false;
      provider: NangoCalendarProvider;
      connectionId: string;
      externalId?: string;
      endpoint: string;
    }
  | {
      ok: false;
      skipped: false;
      provider: NangoCalendarProvider;
      error: string;
      status?: number;
    };

export class NangoError extends Error {
  status: number;
  code: string;

  constructor(message: string, status: number, code = "nango_error") {
    super(message);
    this.name = "NangoError";
    this.status = status;
    this.code = code;
  }
}

export function isNangoCalendarProvider(value: string): value is NangoCalendarProvider {
  return (NANGO_CALENDAR_PROVIDERS as readonly string[]).includes(value);
}

export function nangoConfigured(env: NangoEnv): {
  configured: boolean;
  baseUrl: string;
  providers: readonly NangoCalendarProvider[];
} {
  return {
    configured: Boolean(env.NANGO_SECRET_KEY?.trim()),
    baseUrl: (env.NANGO_BASE_URL?.trim() || DEFAULT_NANGO_BASE_URL).replace(/\/+$/, ""),
    providers: NANGO_CALENDAR_PROVIDERS,
  };
}

function requireNangoAuth(env: NangoEnv): { secretKey: string; baseUrl: string } {
  const secretKey = env.NANGO_SECRET_KEY?.trim();
  if (!secretKey) {
    throw new NangoError("NANGO_SECRET_KEY is not configured on the server.", 503, "nango_not_configured");
  }
  return {
    secretKey,
    baseUrl: (env.NANGO_BASE_URL?.trim() || DEFAULT_NANGO_BASE_URL).replace(/\/+$/, ""),
  };
}

/**
 * List configured Nango integrations (`GET /integrations` -> `{ data: [...] }`).
 */
export async function listNangoIntegrations(
  env: NangoEnv,
  fetchImpl: typeof fetch = fetch,
): Promise<{ status: number; integrations: NangoIntegrationSummary[] }> {
  const { secretKey, baseUrl } = requireNangoAuth(env);
  let res: Response;
  try {
    res = await fetchImpl(`${baseUrl}/integrations`, {
      method: "GET",
      headers: {
        authorization: `Bearer ${secretKey}`,
        accept: "application/json",
      },
    });
  } catch {
    throw new NangoError("Could not reach Nango API.", 502, "nango_network_error");
  }
  if (!res.ok) {
    throw new NangoError(`Nango GET /integrations failed (HTTP ${res.status}).`, 502, "nango_http_error");
  }
  const body = (await res.json()) as { data?: unknown };
  const integrations = Array.isArray(body.data) ? (body.data as NangoIntegrationSummary[]) : [];
  return { status: res.status, integrations };
}

/**
 * List active customer connections (`GET /connections` -> `{ connections: [...] }`).
 */
export async function listNangoConnections(
  env: NangoEnv,
  opts: { connectionId?: string; integrationId?: string } = {},
  fetchImpl: typeof fetch = fetch,
): Promise<{ status: number; connections: NangoConnectionSummary[] }> {
  const { secretKey, baseUrl } = requireNangoAuth(env);
  const qs = new URLSearchParams();
  if (opts.connectionId?.trim()) qs.set("connectionId", opts.connectionId.trim());
  if (opts.integrationId?.trim()) qs.set("integrationId", opts.integrationId.trim());
  const suffix = qs.toString() ? `?${qs.toString()}` : "";

  let res: Response;
  try {
    res = await fetchImpl(`${baseUrl}/connections${suffix}`, {
      method: "GET",
      headers: {
        authorization: `Bearer ${secretKey}`,
        accept: "application/json",
      },
    });
  } catch {
    throw new NangoError("Could not reach Nango API.", 502, "nango_network_error");
  }
  if (!res.ok) {
    throw new NangoError(`Nango GET /connections failed (HTTP ${res.status}).`, 502, "nango_http_error");
  }
  const body = (await res.json()) as { connections?: unknown; data?: unknown };
  const list = Array.isArray(body.connections)
    ? body.connections
    : Array.isArray(body.data)
      ? body.data
      : [];
  return { status: res.status, connections: list as NangoConnectionSummary[] };
}

/**
 * Create a Nango Connect UI session so a paying SMB customer can authorize
 * Google Calendar, Cal.com, ServiceTitan, or Jobber in 2 clicks.
 */
export async function createNangoConnectSession(
  env: NangoEnv,
  params: {
    endUserId: string;
    endUserEmail?: string;
    endUserDisplayName?: string;
    allowedIntegrations?: readonly NangoCalendarProvider[];
  },
  fetchImpl: typeof fetch = fetch,
): Promise<NangoConnectSessionResult> {
  const { secretKey, baseUrl } = requireNangoAuth(env);
  const allowed = params.allowedIntegrations?.length
    ? [...params.allowedIntegrations]
    : [...NANGO_CALENDAR_PROVIDERS];

  let res: Response;
  try {
    res = await fetchImpl(`${baseUrl}/connect/sessions`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${secretKey}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        end_user: {
          id: params.endUserId,
          ...(params.endUserEmail ? { email: params.endUserEmail } : {}),
          ...(params.endUserDisplayName ? { display_name: params.endUserDisplayName } : {}),
        },
        allowed_integrations: allowed,
      }),
    });
  } catch {
    throw new NangoError("Could not reach Nango Connect API.", 502, "nango_network_error");
  }

  if (!res.ok) {
    throw new NangoError(`Nango POST /connect/sessions failed (HTTP ${res.status}).`, 502, "nango_connect_error");
  }

  const parsed = (await res.json()) as {
    data?: { token?: string; connect_link?: string; expires_at?: string };
    token?: string;
  };
  const token = parsed.data?.token ?? parsed.token;
  if (!token) {
    throw new NangoError("Nango Connect session response had no token.", 502, "nango_empty_token");
  }

  return {
    token,
    ...(parsed.data?.connect_link ? { connectLink: parsed.data.connect_link } : {}),
    ...(parsed.data?.expires_at ? { expiresAt: parsed.data.expires_at } : {}),
  };
}

function parseSlotWindowIso(dateKey: string, slot: string): { startIso: string; endIso: string } {
  const match = slot.match(/(\d{1,2}):(\d{2})\s*(AM|PM)\s*[–-]\s*(\d{1,2}):(\d{2})\s*(AM|PM)/i);
  if (!match) {
    return {
      startIso: `${dateKey}T14:00:00Z`,
      endIso: `${dateKey}T16:00:00Z`,
    };
  }
  const to24 = (hRaw: string, mRaw: string, apRaw: string): string => {
    let h = Number(hRaw);
    const ap = apRaw.toUpperCase();
    if (ap === "PM" && h < 12) h += 12;
    if (ap === "AM" && h === 12) h = 0;
    return `${String(h).padStart(2, "0")}:${mRaw}:00`;
  };
  const startClock = to24(match[1]!, match[2]!, match[3]!);
  const endClock = to24(match[4]!, match[5]!, match[6]!);
  return {
    startIso: `${dateKey}T${startClock}Z`,
    endIso: `${dateKey}T${endClock}Z`,
  };
}

export function buildProviderBookingPayload(params: {
  provider: NangoCalendarProvider;
  booking: Booking;
  businessName?: string;
  timeZone?: string;
  summary?: string;
  serviceTitanTenantId?: string;
}): { endpoint: string; body: Record<string, unknown> } {
  const biz = params.businessName ?? BUSINESS.name;
  const tz = params.timeZone ?? BUSINESS.timeZone;
  const { startIso, endIso } = parseSlotWindowIso(params.booking.dateKey, params.booking.slot);
  const title =
    params.summary ||
    `${biz} Dispatch — ${params.booking.callerName || "Service Call"} (${params.booking.slot})`;
  const description = [
    `Booked by RingZero AI Front Desk (Booking ID: ${params.booking.id})`,
    params.booking.callerName ? `Caller: ${params.booking.callerName}` : null,
    params.booking.phone ? `Phone: ${params.booking.phone}` : null,
    `Window: ${params.booking.dateLabel} ${params.booking.slot}`,
  ]
    .filter(Boolean)
    .join("\n");

  switch (params.provider) {
    case "google-calendar":
      return {
        endpoint: "/proxy/calendar/v3/calendars/primary/events",
        body: {
          summary: title,
          description,
          start: { dateTime: startIso, timeZone: tz },
          end: { dateTime: endIso, timeZone: tz },
          extendedProperties: {
            private: {
              ringzeroBookingId: params.booking.id,
              source: "ringzero",
            },
          },
        },
      };
    case "cal-com":
      return {
        endpoint: "/proxy/v2/bookings",
        body: {
          start: startIso,
          end: endIso,
          title,
          description,
          attendee: {
            name: params.booking.callerName || "RingZero Caller",
            ...(params.booking.phone ? { phoneNumber: params.booking.phone } : {}),
            timeZone: tz,
          },
          metadata: {
            ringzeroBookingId: params.booking.id,
            source: "ringzero",
          },
        },
      };
    case "servicetitan": {
      const tenantSegment = params.serviceTitanTenantId?.trim() || "default";
      return {
        endpoint: `/proxy/jpm/v2/tenant/${encodeURIComponent(tenantSegment)}/jobs`,
        body: {
          summary: title,
          notes: description,
          scheduledStart: startIso,
          scheduledEnd: endIso,
          externalId: params.booking.id,
          caller: {
            name: params.booking.callerName || "Unknown Caller",
            ...(params.booking.phone ? { phone: params.booking.phone } : {}),
          },
        },
      };
    }
    case "jobber":
      return {
        endpoint: "/proxy/api/graphql",
        body: {
          query:
            "mutation RingZeroCreateRequest($input: RequestCreateInput!) { requestCreate(input: $input) { request { id title } userErrors { message } } }",
          variables: {
            input: {
              title,
              details: description,
              scheduledStart: startIso,
              scheduledEnd: endIso,
              externalReference: params.booking.id,
            },
          },
        },
      };
  }
}

/**
 * Push a confirmed RingZero booking into the customer's connected calendar/FSM
 * through Nango Proxy. Performs a graceful no-op when `NANGO_SECRET_KEY` is unset.
 */
export async function syncBookingToCustomerCalendar(params: {
  env: NangoEnv;
  provider: NangoCalendarProvider;
  connectionId: string;
  providerConfigKey?: string;
  booking: Booking;
  businessName?: string;
  timeZone?: string;
  serviceTitanTenantId?: string;
  fetchImpl?: typeof fetch;
}): Promise<CalendarSyncResult> {
  const secretKey = params.env.NANGO_SECRET_KEY?.trim();
  if (!secretKey) {
    return { ok: true, skipped: true, reason: "nango_not_configured", provider: params.provider };
  }

  const baseUrl = (params.env.NANGO_BASE_URL?.trim() || DEFAULT_NANGO_BASE_URL).replace(/\/+$/, "");
  const providerConfigKey = params.providerConfigKey?.trim() || params.provider;
  const { endpoint, body } = buildProviderBookingPayload({
    provider: params.provider,
    booking: params.booking,
    ...(params.businessName ? { businessName: params.businessName } : {}),
    ...(params.timeZone ? { timeZone: params.timeZone } : {}),
    ...(params.serviceTitanTenantId ? { serviceTitanTenantId: params.serviceTitanTenantId } : {}),
  });

  const fetchImpl = params.fetchImpl ?? fetch;
  let res: Response;
  try {
    res = await fetchImpl(`${baseUrl}${endpoint}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${secretKey}`,
        "connection-id": params.connectionId,
        "provider-config-key": providerConfigKey,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    });
  } catch {
    return { ok: false, skipped: false, provider: params.provider, error: "nango_network_error" };
  }

  if (!res.ok) {
    return {
      ok: false,
      skipped: false,
      provider: params.provider,
      error: `nango_proxy_http_${res.status}`,
      status: res.status,
    };
  }

  let externalId: string | undefined;
  try {
    const parsed = (await res.json()) as {
      id?: unknown;
      data?: { id?: unknown; requestCreate?: { request?: { id?: unknown } } };
    };
    const candidate =
      parsed.id ?? parsed.data?.id ?? parsed.data?.requestCreate?.request?.id;
    if (typeof candidate === "string" || typeof candidate === "number") {
      externalId = String(candidate);
    }
  } catch {
    // non-JSON or empty response is fine on 2xx
  }

  return {
    ok: true,
    skipped: false,
    provider: params.provider,
    connectionId: params.connectionId,
    ...(externalId ? { externalId } : {}),
    endpoint,
  };
}
