/**
 * RingZero — Cloudflare Pages Functions API (single catch-all at /api/*).
 *
 * Routes:
 *   GET  /api/health                       -> live service + voice + billing + LiveKit + PyAI + Mnemoverse + Nango + telemetry readiness
 *   GET  /api/state                        -> business profile, today's slots, bookings, recent calls, stats
 *   POST /api/stt                          -> raw audio body (webm/wav/ogg/mp3) -> Prism Cartesia STT transcript
 *   POST /api/stt/token                    -> short-lived STT-only Cartesia WebSocket access token via Prism
 *   POST /api/voice/livekit-token          -> Web Crypto HMAC-SHA256 LiveKit room JWT for full-duplex WebRTC calls
 *   POST /api/telephony/provision          -> idempotent LiveKit SIP inbound trunk + dispatch rule per paying tenant
 *   POST /api/telephony/outbound-reminder  -> PyAI outbound confirmation/reminder call + Tranche-2 ledger metering
 *   GET  /api/telephony/pyai-ledger        -> PyAI org spend/minute ledger toward $2,000 Tranche-2 unlock
 *   GET  /api/integrations/calendar/status -> Nango calendar/FSM readiness & supported providers
 *   POST /api/integrations/calendar/sync   -> sync booking to Google Calendar / Cal.com / ServiceTitan / Jobber via Nango
 *   POST /api/turn                         -> { transcript, sttMs?, callerPhone? } -> Nexus Auto + Mnemoverse + booking tools + Cartesia TTS
 *   GET  /api/billing/plans                -> commercial subscription plans ($299/mo, $2,990/yr) & verticals
 *   POST /api/billing/checkout             -> creates live Stripe Checkout subscription session (cs_live_)
 *   POST /api/billing/webhook              -> verifies Stripe-Signature HMAC-SHA256 & persists subscribers in KV DESK
 *   POST /api/events                       -> same-origin allowlisted funnel telemetry (PostHog + Datadog + Mixpanel)
 *
 * Security:
 *   - All secrets (FIREWORKS_API_KEY, PRISM_API_KEY, STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET,
 *     POSTHOG_API_KEY, DD_API_KEY) live strictly in server env; never echoed or returned to clients.
 *   - Same-origin enforced on browser API routes; /api/billing/webhook is authenticated by
 *     cryptographic Stripe-Signature HMAC-SHA256 (fail-closed 400).
 *   - No dynamic evaluation in this Function; zero Cloudflare Workers AI bindings.
 */

import {
  BillingError,
  RINGZERO_PLANS,
  RINGZERO_VERTICALS,
  createCheckoutSession,
  processStripeWebhookEvent,
  validateCheckoutInput,
  verifyStripeSignature,
  type StripeWebhookEvent,
  type SubscriberStore,
} from "../../src/core/billing.js";
import { BUSINESS, dateParts } from "../../src/core/business.js";
import { runTurn, type DeskStore } from "../../src/core/desk.js";
import {
  hindsightConfigured,
  recallHindsightMemory,
  retainHindsightMemory,
} from "../../src/core/hindsight.js";
import {
  LiveKitError,
  livekitConfigured,
  mintLiveKitRoomToken,
  provisionLiveKitSipTenant,
} from "../../src/core/livekit.js";
import { MemoryStore } from "../../src/core/memoryStore.js";
import {
  mnemoverseConfigured,
  recallCallerMemory,
  retainCallerMemory,
} from "../../src/core/mnemoverse.js";
import {
  isNangoCalendarProvider,
  nangoConfigured,
  syncBookingToCustomerCalendar,
} from "../../src/core/nangoCalendar.js";
import { chatCompletion, NexusError } from "../../src/core/nexus.js";
import {
  getPyaiLedger,
  pyaiConfigured,
  triggerPyaiOutboundCall,
  type PyaiCallKind,
} from "../../src/core/pyai.js";
import {
  dispatchWebhookEvent,
  isRingZeroWebhookEvent,
  isSvixDeliveryActive,
  webhookDeliveryConfigured,
} from "../../src/core/svix.js";
import {
  emitDatadogMetric,
  emitTelemetry,
  reportSentryError,
  telemetryConfigured,
} from "../../src/core/telemetry.js";
import type { Booking, CallRecord } from "../../src/core/types.js";
import {
  DEFAULT_DEEPGRAM_STT_MODEL,
  DEFAULT_FISH_AUDIO_MODEL,
  DEFAULT_MURF_TTS_MODEL,
  parseSttProvider,
  parseTtsProvider,
  stt,
  tts,
  VoiceError,
} from "../../src/core/voice.js";

interface KVListResult {
  keys: Array<{ name: string }>;
}

interface KVLike {
  get(key: string): Promise<string | null>;
  put(key: string, value: string): Promise<void>;
  list(opts?: { prefix?: string }): Promise<KVListResult>;
}

export interface Env {
  FIREWORKS_API_KEY?: string;
  PRISM_API_KEY?: string;
  FIREWORKS_BASE_URL?: string;
  PRISM_BASE_URL?: string;
  PRISM_MNEMOVERSE_ENABLED?: string;
  PRISM_HINDSIGHT_ENABLED?: string;
  TTS_PROVIDER?: string;
  MURF_VOICE_ID?: string;
  MURF_TTS_MODEL?: string;
  FISH_AUDIO_VOICE_ID?: string;
  FISH_AUDIO_TTS_MODEL?: string;
  FISH_AUDIO_MODEL?: string;
  FISH_AUDIO_REFERENCE_ID?: string;
  STT_PROVIDER?: string;
  DEEPGRAM_STT_MODEL?: string;
  LIVEKIT_URL?: string;
  LIVEKIT_API_KEY?: string;
  LIVEKIT_API_SECRET?: string;
  LIVEKIT_SIP_DOMAIN?: string;
  LIVEKIT_SIP_TRUNK_ENABLED?: string;
  PYAI_API_KEY?: string;
  PYAI_ORG_ID?: string;
  PYAI_BASE_URL?: string;
  PYAI_COST_PER_MINUTE_USD?: string;
  PYAI_HARD_CAP_USD?: string;
  NANGO_SECRET_KEY?: string;
  NANGO_BASE_URL?: string;
  WEBHOOK_DELIVERY_PROVIDER?: string;
  SVIX_API_KEY?: string;
  SVIX_AUTH_TOKEN?: string;
  SVIX_API_URL?: string;
  RINGZERO_WEBHOOK_URL?: string;
  RINGZERO_WEBHOOK_SECRET?: string;
  STRIPE_SECRET_KEY?: string;
  STRIPE_WEBHOOK_SECRET?: string;
  STRIPE_PRICE_MONTHLY?: string;
  STRIPE_PRICE_ANNUAL?: string;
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
  DESK?: KVLike;
}

export interface PagesContext {
  request: Request;
  env: Env;
  params?: Record<string, string | string[] | undefined>;
  waitUntil?: (promise: Promise<unknown>) => void;
}

// ---------------------------------------------------------------------------
// Store (KV when bound; in-isolate memory otherwise, e.g. KV-less local dev)
// ---------------------------------------------------------------------------

function kvStore(kv: KVLike): DeskStore {
  async function getBookings(dateKey: string): Promise<Booking[]> {
    try {
      const raw = await kv.get("book:" + dateKey);
      if (!raw) return [];
      const arr: unknown = JSON.parse(raw);
      return Array.isArray(arr) ? (arr as Booking[]) : [];
    } catch {
      return [];
    }
  }
  async function readIndex(): Promise<CallRecord[]> {
    try {
      const raw = await kv.get("calls:recent");
      if (!raw) return [];
      const arr: unknown = JSON.parse(raw);
      return Array.isArray(arr) ? (arr as CallRecord[]) : [];
    } catch {
      return [];
    }
  }
  return {
    getBookings,
    async addBooking(booking: Booking): Promise<void> {
      const list = await getBookings(booking.dateKey);
      list.push(booking);
      await kv.put("book:" + booking.dateKey, JSON.stringify(list));
    },
    async addCall(call: CallRecord): Promise<void> {
      await kv.put("call:" + call.id, JSON.stringify(call));
      // Keep a small same-key index so the call log is readable immediately after a call
      // (KV list() can lag behind writes for a short while).
      try {
        const index = await readIndex();
        const next = [call, ...index.filter((c) => c.id !== call.id)]
          .sort((a, b) => (b.startedAt ?? "").localeCompare(a.startedAt ?? ""))
          .slice(0, 20);
        await kv.put("calls:recent", JSON.stringify(next));
      } catch {
        // index is best-effort; listCalls falls back to list(prefix "call:")
      }
    },
    async listCalls(): Promise<CallRecord[]> {
      const index = await readIndex();
      if (index.length > 0) return index.slice(0, 20);
      const calls: CallRecord[] = [];
      try {
        const listed = await kv.list({ prefix: "call:" });
        const names = (listed?.keys ?? []).map((k) => k.name).slice(0, 40);
        for (const name of names) {
          const raw = await kv.get(name);
          if (!raw) continue;
          try {
            const c = JSON.parse(raw) as CallRecord;
            if (c && typeof c.id === "string") calls.push(c);
          } catch {
            // skip corrupt entries
          }
        }
      } catch {
        // KV errors -> empty list (never 500s the dashboard)
      }
      calls.sort((a, b) => (b.startedAt ?? "").localeCompare(a.startedAt ?? ""));
      return calls.slice(0, 20);
    },
  };
}

const memoryStore = new MemoryStore();
const memorySubMap = new Map<string, string>();
const memorySubStore: SubscriberStore = {
  async get(key: string): Promise<string | null> {
    return memorySubMap.get(key) ?? null;
  },
  async put(key: string, value: string): Promise<void> {
    memorySubMap.set(key, value);
  },
};

function makeStore(env: Env): DeskStore {
  return env.DESK ? kvStore(env.DESK) : memoryStore;
}

function makeSubscriberStore(env: Env): SubscriberStore {
  return env.DESK ?? memorySubStore;
}

// ---------------------------------------------------------------------------
// HTTP helpers
// ---------------------------------------------------------------------------

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      vary: "Origin",
    },
  });
}

function badRequest(message: string): Response {
  return json({ error: "bad_request", message }, 400);
}

function methodNotAllowed(): Response {
  return json({ error: "method_not_allowed" }, 405);
}

/** Same-origin only (no open CORS). Browsers send Origin on cross-site calls. */
function sameOrigin(request: Request): boolean {
  const origin = request.headers.get("origin");
  if (!origin) return true;
  try {
    return new URL(origin).host === new URL(request.url).host;
  } catch {
    return false;
  }
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function requestOrigin(request: Request): string {
  try {
    return new URL(request.url).origin;
  } catch {
    return "https://ringzero.auraone.ai";
  }
}

// ---------------------------------------------------------------------------
// Snapshot
// ---------------------------------------------------------------------------

async function snapshot(env: Env) {
  const store = makeStore(env);
  const { dateKey, dateLabel } = dateParts(new Date(), BUSINESS.timeZone);
  const bookings = await store.getBookings(dateKey);
  const calls = await store.listCalls();
  const slots = BUSINESS.slots.map((slot) => ({
    slot,
    available: !bookings.some((b) => b.slot === slot),
  }));
  return {
    business: {
      name: BUSINESS.name,
      city: BUSINESS.city,
      phone: BUSINESS.phone,
      timeZone: BUSINESS.timeZone,
      services: BUSINESS.services,
      slots: BUSINESS.slots,
      monthlyPrice: BUSINESS.monthlyPrice,
      avgJobValue: BUSINESS.avgJobValue,
      avgJobValueNote: BUSINESS.avgJobValueNote,
    },
    date: { dateKey, dateLabel },
    slots,
    bookings,
    calls,
    stats: {
      bookedJobs: bookings.length,
      recoveredRevenue: bookings.length * BUSINESS.avgJobValue,
    },
  };
}

// ---------------------------------------------------------------------------
// Handlers — Voice & Turn
// ---------------------------------------------------------------------------

/**
 * Mint a short-lived Cartesia access token (stt grant only, 5 min) via the Prism
 * lane so the browser can open a direct STT WebSocket for live transcripts.
 * The Prism key never leaves the server; the token is ephemeral and STT-only.
 */
const STT_CARTESIA_VERSION = "2026-08-14";
const STT_TOKEN_TTL_SECONDS = 300;

async function handleSttToken(env: Env, fetchImpl: typeof fetch = fetch): Promise<Response> {
  if (!env.PRISM_API_KEY) {
    return json({ error: "voice_key_missing", message: "PRISM_API_KEY is not configured on the server" }, 503);
  }
  const base = (env.PRISM_BASE_URL || "https://prism.auraone.ai").replace(/\/+$/, "");
  let upstream: Response;
  try {
    upstream = await fetchImpl(base + "/v1/voice/cartesia/access-token", {
      method: "POST",
      headers: {
        "X-Prism-Key": env.PRISM_API_KEY,
        "content-type": "application/json",
        "Cartesia-Version": STT_CARTESIA_VERSION,
      },
      body: JSON.stringify({ grants: { stt: true }, expires_in: STT_TOKEN_TTL_SECONDS }),
    });
  } catch {
    return json({ error: "voice_error", message: "Prism access-token request failed", code: "network_error" }, 502);
  }
  if (!upstream.ok) {
    return json(
      { error: "voice_error", message: "Prism access-token failed with HTTP " + upstream.status, code: "http_" + upstream.status, status: upstream.status },
      502,
    );
  }
  let token = "";
  try {
    const data = (await upstream.json()) as { token?: unknown };
    if (data && typeof data.token === "string") token = data.token;
  } catch {
    // fall through to the "no token" response
  }
  if (!token) {
    return json({ error: "voice_error", message: "Prism returned no access token", code: "empty_token" }, 502);
  }
  return json({
    ok: true,
    token,
    expiresIn: STT_TOKEN_TTL_SECONDS,
    model: "ink-2",
    cartesiaVersion: STT_CARTESIA_VERSION,
    sampleRateMin: 8000,
    sampleRateMax: 48000,
  });
}

async function handleStt(request: Request, env: Env): Promise<Response> {
  if (!env.PRISM_API_KEY) {
    return json({ error: "voice_key_missing", message: "PRISM_API_KEY is not configured on the server" }, 503);
  }
  const buf = new Uint8Array(await request.arrayBuffer());
  if (buf.byteLength === 0) return badRequest("audio body is empty");
  if (buf.byteLength > 8 * 1024 * 1024) {
    return json({ error: "audio_too_large", message: "audio body must be at most 8 MB" }, 413);
  }
  const mime = request.headers.get("content-type") || "audio/wav";
  const filename = mime.includes("webm")
    ? "caller.webm"
    : mime.includes("ogg")
      ? "caller.ogg"
      : mime.includes("mpeg") || mime.includes("mp3")
        ? "caller.mp3"
        : "caller.wav";
  const sttProvider = parseSttProvider(env.STT_PROVIDER);
  try {
    const r = await stt(
      {
        apiKey: env.PRISM_API_KEY,
        sttProvider,
        ...(env.DEEPGRAM_STT_MODEL ? { deepgramModel: env.DEEPGRAM_STT_MODEL } : {}),
        ...(env.PRISM_BASE_URL ? { baseUrl: env.PRISM_BASE_URL } : {}),
      },
      buf,
      mime,
      filename,
    );
    return json({
      ok: true,
      text: r.text,
      sttMs: r.ms,
      durationSec: r.durationSec ?? null,
      provider: r.provider ?? sttProvider,
      fallbackUsed: Boolean(r.fallbackUsed),
    });
  } catch (err) {
    if (err instanceof VoiceError) {
      return json({ error: "stt_failed", message: err.message, code: err.code, status: err.status }, 502);
    }
    return json({ error: "stt_failed", message: "unknown error" }, 500);
  }
}

async function handleTurn(
  request: Request,
  env: Env,
  waitUntil?: (promise: Promise<unknown>) => void,
): Promise<Response> {
  let body: Record<string, unknown>;
  try {
    const parsed: unknown = await request.json();
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return badRequest("body must be a JSON object");
    body = parsed as Record<string, unknown>;
  } catch {
    return badRequest("body must be JSON");
  }

  const transcript = typeof body.transcript === "string" ? body.transcript.trim() : "";
  if (transcript.length === 0 || transcript.length > 800) {
    return badRequest("transcript must be 1..800 characters");
  }
  const sttMs =
    typeof body.sttMs === "number" && Number.isFinite(body.sttMs) && body.sttMs >= 0 && body.sttMs <= 60000
      ? Math.round(body.sttMs)
      : undefined;
  const callerPhone =
    typeof body.callerPhone === "string" && body.callerPhone.trim().length > 0 && body.callerPhone.trim().length <= 40
      ? body.callerPhone.trim()
      : undefined;

  if (!env.FIREWORKS_API_KEY) {
    return json({ error: "nexus_key_missing", message: "FIREWORKS_API_KEY is not configured on the server" }, 503);
  }

  const store = makeStore(env);
  const nexusKey = env.FIREWORKS_API_KEY;
  const voiceKey = env.PRISM_API_KEY;
  const memoryActive = mnemoverseConfigured(env).active;
  const hindsightActive = hindsightConfigured(env).active;
  const tenantId =
    typeof body.tenantId === "string" && body.tenantId.trim().length > 0 && body.tenantId.trim().length <= 80
      ? body.tenantId.trim()
      : undefined;

  try {
    const result = await runTurn({
      transcript,
      ...(sttMs !== undefined ? { sttMs } : {}),
      ...(callerPhone ? { callerPhone } : {}),
      deps: {
        llm: (messages) =>
          chatCompletion(
            {
              apiKey: nexusKey,
              maxTokens: 900,
              ...(env.FIREWORKS_BASE_URL ? { baseUrl: env.FIREWORKS_BASE_URL } : {}),
            },
            messages,
          ),
        ...(voiceKey
          ? {
              tts: async (text: string) => {
                const ttsProvider = parseTtsProvider(env.TTS_PROVIDER);
                const fishModel = env.FISH_AUDIO_TTS_MODEL?.trim() || env.FISH_AUDIO_MODEL?.trim();
                const t = await tts(
                  {
                    apiKey: voiceKey,
                    ttsProvider,
                    ...(env.MURF_VOICE_ID ? { murfVoiceId: env.MURF_VOICE_ID } : {}),
                    ...(env.MURF_TTS_MODEL ? { murfModel: env.MURF_TTS_MODEL } : {}),
                    ...(env.FISH_AUDIO_VOICE_ID ? { fishAudioVoiceId: env.FISH_AUDIO_VOICE_ID } : {}),
                    ...(fishModel ? { fishAudioModel: fishModel } : {}),
                    ...(env.FISH_AUDIO_REFERENCE_ID ? { fishAudioReferenceId: env.FISH_AUDIO_REFERENCE_ID } : {}),
                    ...(env.PRISM_BASE_URL ? { baseUrl: env.PRISM_BASE_URL } : {}),
                  },
                  text,
                );
                return {
                  wav: t.wav,
                  mime: t.mime,
                  ms: t.ms,
                  ...(t.durationSec !== undefined ? { durationSec: t.durationSec } : {}),
                };
              },
            }
          : {}),
        ...(memoryActive
          ? {
              memory: {
                recall: (phone, query) =>
                  recallCallerMemory(env, { phone, query, ...(tenantId ? { tenantId } : {}) }),
                retain: (entry) =>
                  retainCallerMemory(env, { ...entry, ...(tenantId ? { tenantId } : {}) }),
              },
            }
          : {}),
        ...(hindsightActive
          ? {
              hindsight: {
                recall: (phone, query) =>
                  recallHindsightMemory(env, {
                    phone,
                    query,
                    businessName: BUSINESS.name,
                    ...(tenantId ? { tenantId } : {}),
                  }),
                retain: (entry) =>
                  retainHindsightMemory(env, {
                    ...entry,
                    businessName: BUSINESS.name,
                    ...(tenantId ? { tenantId } : {}),
                  }),
              },
            }
          : {}),
        ...(waitUntil ? { waitUntil } : {}),
        store,
      },
    });

    const snap = await snapshot(env);
    const audio = result.audio
      ? { base64: bytesToBase64(result.audio.wav), mime: result.audio.mime, durationSec: result.audio.durationSec ?? null }
      : null;

    emitTelemetry(
      env,
      {
        event: "ringzero_demo_call",
        distinctId: result.record.id,
        properties: {
          outcome: result.record.outcome,
          booked: Boolean(result.record.booking),
          servedModel: result.record.servedModel,
          llmMs: result.record.timings.llmMs,
          ttsMs: result.record.timings.ttsMs,
          sttMs: result.record.timings.sttMs,
          serverMs: result.record.timings.serverMs,
          inputMode: sttMs !== undefined ? "voice" : "typed",
        },
      },
      waitUntil,
    );

    if (result.record.booking) {
      emitTelemetry(
        env,
        {
          event: "ringzero_demo_booking",
          distinctId: result.record.booking.id,
          properties: {
            slot: result.record.booking.slot,
            dateKey: result.record.booking.dateKey,
            recoveredRevenueUsd: BUSINESS.avgJobValue,
          },
        },
        waitUntil,
      );

      emitDatadogMetric(
        env,
        {
          name: "ringzero.bookings.created",
          value: 1,
          type: "count",
          tags: [`slot:${result.record.booking.slot}`],
        },
        waitUntil,
      );

      if (isSvixDeliveryActive(env) || Boolean(env.RINGZERO_WEBHOOK_URL?.trim())) {
        const webhookTask = dispatchWebhookEvent({
          env,
          tenantId: tenantId ?? "default",
          eventId: `evt_booking_${result.record.booking.id}`,
          eventType: "booking.created",
          data: {
            callId: result.record.id,
            booking: result.record.booking,
            businessName: BUSINESS.name,
          },
        }).catch(() => undefined);
        if (waitUntil) waitUntil(webhookTask);
        else void webhookTask;
      }

      const outboundPhone = result.record.booking.phone ?? callerPhone;
      if (outboundPhone && pyaiConfigured(env).configured) {
        const pyaiTask = triggerPyaiOutboundCall({
          env,
          store: makeSubscriberStore(env),
          input: {
            kind: "booking_confirmation",
            toPhone: outboundPhone,
            businessName: BUSINESS.name,
            slot: result.record.booking.slot,
            dateLabel: result.record.booking.dateLabel,
            bookingId: result.record.booking.id,
            ...(result.record.booking.callerName ? { callerName: result.record.booking.callerName } : {}),
          },
        }).catch(() => undefined);
        if (waitUntil) waitUntil(pyaiTask);
        else void pyaiTask;
      }
    }

    return json({
      ok: true,
      call: result.record,
      audio,
      stats: snap.stats,
      slots: snap.slots,
    });
  } catch (err) {
    if (err instanceof NexusError) {
      if (err.status === 429 || err.code === "usage_limit_reached") {
        return json(
          { error: "nexus_cap", message: err.message, code: err.code, resetsAt: err.resetsAt ?? null },
          429,
        );
      }
      return json({ error: "nexus_error", message: err.message, code: err.code, status: err.status }, 502);
    }
    if (err instanceof VoiceError) {
      reportSentryError(env, err, { route: "/api/turn", method: "POST", tags: { error_kind: "voice" } }, waitUntil);
      return json({ error: "voice_error", message: err.message, code: err.code, status: err.status }, 502);
    }
    reportSentryError(env, err, { route: "/api/turn", method: "POST", tags: { error_kind: "turn_failed" } }, waitUntil);
    return json({ error: "turn_failed", message: err instanceof Error ? err.message : "unknown error" }, 500);
  }
}

// ---------------------------------------------------------------------------
// Handlers — LiveKit WebRTC, SIP Telephony, PyAI Outbound & Nango Calendar Sync
// ---------------------------------------------------------------------------

async function handleLiveKitToken(
  request: Request,
  env: Env,
  waitUntil?: (promise: Promise<unknown>) => void,
): Promise<Response> {
  if (!livekitConfigured(env).configured) {
    return json(
      {
        error: "livekit_not_configured",
        message: "LIVEKIT_URL, LIVEKIT_API_KEY, and LIVEKIT_API_SECRET must be configured on the server.",
      },
      503,
    );
  }

  let body: Record<string, unknown> = {};
  const rawText = await request.text();
  if (rawText.trim().length > 0) {
    try {
      const parsed: unknown = JSON.parse(rawText);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return badRequest("body must be a JSON object");
      }
      body = parsed as Record<string, unknown>;
    } catch {
      return badRequest("body must be JSON");
    }
  }

  const roomName = typeof body.roomName === "string" ? body.roomName : undefined;
  const identity = typeof body.identity === "string" ? body.identity : undefined;
  const participantName = typeof body.callerName === "string" ? body.callerName : undefined;
  const ttlSeconds =
    typeof body.ttlSeconds === "number" && Number.isFinite(body.ttlSeconds) ? body.ttlSeconds : undefined;
  const metadata: Record<string, unknown> = { app: "ringzero" };
  if (typeof body.tenantId === "string" && body.tenantId.trim()) metadata.tenantId = body.tenantId.trim().slice(0, 80);
  if (typeof body.callerPhone === "string" && body.callerPhone.trim()) {
    metadata.callerPhone = body.callerPhone.trim().slice(0, 40);
  }

  try {
    const minted = await mintLiveKitRoomToken({
      env,
      ...(roomName ? { roomName } : {}),
      ...(identity ? { identity } : {}),
      ...(participantName ? { participantName } : {}),
      ...(ttlSeconds !== undefined ? { ttlSeconds } : {}),
      metadata,
    });

    emitTelemetry(
      env,
      {
        event: "ringzero_livekit_token_minted",
        distinctId: minted.identity,
        properties: {
          roomName: minted.roomName,
          expiresIn: minted.expiresIn,
        },
      },
      waitUntil,
    );

    return json({ ok: true, ...minted });
  } catch (err) {
    if (err instanceof LiveKitError) {
      return json({ error: err.code, message: err.message }, err.status);
    }
    return json({ error: "livekit_token_failed", message: "Could not mint LiveKit room token." }, 500);
  }
}

async function handleTelephonyProvision(
  request: Request,
  env: Env,
  waitUntil?: (promise: Promise<unknown>) => void,
): Promise<Response> {
  if (!livekitConfigured(env).sipReady) {
    return json(
      {
        error: "livekit_sip_not_configured",
        message: "LiveKit SIP credentials (LIVEKIT_URL, LIVEKIT_API_KEY, LIVEKIT_API_SECRET) are not configured on the server.",
      },
      503,
    );
  }

  let body: Record<string, unknown>;
  try {
    const parsed: unknown = await request.json();
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return badRequest("body must be a JSON object");
    body = parsed as Record<string, unknown>;
  } catch {
    return badRequest("body must be JSON");
  }

  const phoneNumbers = Array.isArray(body.phoneNumbers)
    ? body.phoneNumbers.filter((x): x is string => typeof x === "string")
    : typeof body.phoneNumber === "string"
      ? [body.phoneNumber]
      : [];

  try {
    const provisioned = await provisionLiveKitSipTenant({
      env,
      store: makeSubscriberStore(env),
      input: {
        ...(typeof body.tenantId === "string" ? { tenantId: body.tenantId } : {}),
        ...(typeof body.subscriptionId === "string" ? { subscriptionId: body.subscriptionId } : {}),
        ...(typeof body.businessName === "string" ? { businessName: body.businessName } : {}),
        ...(typeof body.vertical === "string" ? { vertical: body.vertical } : {}),
        phoneNumbers,
        ...(Array.isArray(body.allowedAddresses)
          ? { allowedAddresses: body.allowedAddresses.filter((x): x is string => typeof x === "string") }
          : {}),
        ...(typeof body.roomPrefix === "string" ? { roomPrefix: body.roomPrefix } : {}),
        ...(typeof body.agentName === "string" ? { agentName: body.agentName } : {}),
        ...(body.force === true ? { force: true } : {}),
      },
    });

    emitTelemetry(
      env,
      {
        event: "ringzero_telephony_provisioned",
        distinctId: provisioned.tenant.tenantId,
        properties: {
          idempotent: provisioned.idempotent,
          phoneCount: provisioned.tenant.phoneNumbers.length,
          inboundTrunkId: provisioned.tenant.inboundTrunkId,
          dispatchRuleId: provisioned.tenant.dispatchRuleId,
        },
      },
      waitUntil,
    );

    return json({ ok: true, ...provisioned }, provisioned.idempotent ? 200 : 201);
  } catch (err) {
    if (err instanceof LiveKitError) {
      return json({ error: err.code, message: err.message }, err.status);
    }
    return json({ error: "telephony_provision_failed", message: "Could not provision LiveKit SIP telephony." }, 500);
  }
}

async function handlePyaiOutboundReminder(
  request: Request,
  env: Env,
  waitUntil?: (promise: Promise<unknown>) => void,
): Promise<Response> {
  let body: Record<string, unknown>;
  try {
    const parsed: unknown = await request.json();
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return badRequest("body must be a JSON object");
    body = parsed as Record<string, unknown>;
  } catch {
    return badRequest("body must be JSON");
  }

  const toPhone = typeof body.toPhone === "string" ? body.toPhone.trim() : "";
  const slot = typeof body.slot === "string" ? body.slot.trim() : "";
  const dateLabel = typeof body.dateLabel === "string" ? body.dateLabel.trim() : "";
  if (!toPhone || !slot || !dateLabel) {
    return badRequest("toPhone, slot, and dateLabel are required");
  }

  const kind: PyaiCallKind =
    body.kind === "appointment_reminder" ? "appointment_reminder" : "booking_confirmation";
  const businessName =
    typeof body.businessName === "string" && body.businessName.trim() ? body.businessName.trim() : BUSINESS.name;

  const outcome = await triggerPyaiOutboundCall({
    env,
    store: makeSubscriberStore(env),
    input: {
      kind,
      toPhone,
      businessName,
      slot,
      dateLabel,
      ...(typeof body.bookingId === "string" && body.bookingId.trim() ? { bookingId: body.bookingId.trim() } : {}),
      ...(typeof body.callerName === "string" && body.callerName.trim() ? { callerName: body.callerName.trim() } : {}),
      ...(typeof body.estimatedMinutes === "number" && Number.isFinite(body.estimatedMinutes)
        ? { estimatedMinutes: body.estimatedMinutes }
        : {}),
    },
  });

  if (!outcome.ok) {
    return json({ error: outcome.error, status: outcome.status ?? 502 }, 502);
  }

  if (!outcome.skipped) {
    emitTelemetry(
      env,
      {
        event: "ringzero_pyai_outbound_call",
        distinctId: outcome.callId,
        properties: {
          kind: outcome.kind,
          orgId: outcome.orgId,
          estimatedSpendUsd: outcome.ledger.estimatedSpendUsd,
          tranche2Unlocked: outcome.ledger.tranche2Unlocked,
        },
      },
      waitUntil,
    );
  }

  return json(outcome, outcome.skipped ? 200 : 202);
}

async function handleCalendarSync(
  request: Request,
  env: Env,
  waitUntil?: (promise: Promise<unknown>) => void,
): Promise<Response> {
  if (!nangoConfigured(env).configured) {
    return json(
      { error: "nango_not_configured", message: "NANGO_SECRET_KEY is not configured on the server." },
      503,
    );
  }

  let body: Record<string, unknown>;
  try {
    const parsed: unknown = await request.json();
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return badRequest("body must be a JSON object");
    body = parsed as Record<string, unknown>;
  } catch {
    return badRequest("body must be JSON");
  }

  const provider = typeof body.provider === "string" ? body.provider.trim() : "";
  const connectionId = typeof body.connectionId === "string" ? body.connectionId.trim() : "";
  const rawBooking = body.booking;
  if (!isNangoCalendarProvider(provider)) {
    return badRequest("provider must be one of google-calendar, cal-com, servicetitan, jobber");
  }
  if (!connectionId) {
    return badRequest("connectionId is required");
  }
  if (!rawBooking || typeof rawBooking !== "object" || Array.isArray(rawBooking)) {
    return badRequest("booking object is required");
  }
  const b = rawBooking as Record<string, unknown>;
  if (typeof b.id !== "string" || typeof b.slot !== "string" || typeof b.dateKey !== "string" || typeof b.dateLabel !== "string") {
    return badRequest("booking must include id, slot, dateKey, and dateLabel");
  }

  const booking: Booking = {
    id: b.id,
    slot: b.slot,
    dateKey: b.dateKey,
    dateLabel: b.dateLabel,
    createdAt: typeof b.createdAt === "string" ? b.createdAt : new Date().toISOString(),
    ...(typeof b.callerName === "string" ? { callerName: b.callerName } : {}),
    ...(typeof b.phone === "string" ? { phone: b.phone } : {}),
  };

  const result = await syncBookingToCustomerCalendar({
    env,
    provider,
    connectionId,
    ...(typeof body.providerConfigKey === "string" ? { providerConfigKey: body.providerConfigKey } : {}),
    booking,
    ...(typeof body.businessName === "string" ? { businessName: body.businessName } : {}),
    ...(typeof body.timeZone === "string" ? { timeZone: body.timeZone } : {}),
    ...(typeof body.serviceTitanTenantId === "string" ? { serviceTitanTenantId: body.serviceTitanTenantId } : {}),
  });

  if (!result.ok) {
    return json({ error: result.error, provider: result.provider, status: result.status ?? 502 }, 502);
  }

  if (!result.skipped) {
    emitTelemetry(
      env,
      {
        event: "ringzero_calendar_synced",
        distinctId: booking.id,
        properties: {
          provider: result.provider,
          connectionId: result.connectionId,
          externalId: result.externalId ?? null,
        },
      },
      waitUntil,
    );
  }

  return json(result);
}

async function handleWebhookDispatch(
  request: Request,
  env: Env,
  waitUntil?: (promise: Promise<unknown>) => void,
): Promise<Response> {
  let body: Record<string, unknown>;
  try {
    const parsed: unknown = await request.json();
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return badRequest("body must be a JSON object");
    body = parsed as Record<string, unknown>;
  } catch {
    return badRequest("body must be JSON");
  }

  const tenantId = typeof body.tenantId === "string" && body.tenantId.trim() ? body.tenantId.trim() : "default";
  const eventType = typeof body.eventType === "string" ? body.eventType.trim() : "";
  if (!isRingZeroWebhookEvent(eventType)) {
    return badRequest("eventType must be one of call.completed, booking.created, telephony.provisioned, reminder.sent");
  }
  const eventId =
    typeof body.eventId === "string" && body.eventId.trim()
      ? body.eventId.trim()
      : `evt_${crypto.randomUUID().slice(0, 12)}`;
  const data =
    body.data && typeof body.data === "object" && !Array.isArray(body.data)
      ? (body.data as Record<string, unknown>)
      : {};
  const nativeUrl = typeof body.nativeUrl === "string" && body.nativeUrl.trim() ? body.nativeUrl.trim() : undefined;

  const outcome = await dispatchWebhookEvent({
    env,
    tenantId,
    eventId,
    eventType,
    data,
    ...(nativeUrl ? { nativeUrl } : {}),
  });

  if (!outcome.ok) {
    return json({ error: outcome.error, provider: outcome.provider, status: outcome.status ?? 502 }, 502);
  }

  if (!outcome.skipped) {
    emitTelemetry(
      env,
      {
        event: "ringzero_webhook_dispatched",
        distinctId: eventId,
        properties: { provider: outcome.provider, eventType, tenantId },
      },
      waitUntil,
    );
  }

  return json(outcome, outcome.skipped ? 200 : 202);
}

// ---------------------------------------------------------------------------
// Handlers — Commercial Billing & Funnel Telemetry
// ---------------------------------------------------------------------------

async function handleBillingCheckout(
  request: Request,
  env: Env,
  waitUntil?: (promise: Promise<unknown>) => void,
): Promise<Response> {
  if (!env.STRIPE_SECRET_KEY) {
    return json(
      { error: "billing_not_configured", message: "Billing is not configured on this deployment yet." },
      503,
    );
  }

  let parsed: unknown;
  try {
    parsed = await request.json();
  } catch {
    return badRequest("body must be JSON");
  }

  const validated = validateCheckoutInput(parsed);
  if (!validated.ok) return badRequest(validated.message);

  const origin = requestOrigin(request);
  const priceId = validated.value.plan === "annual" ? env.STRIPE_PRICE_ANNUAL : env.STRIPE_PRICE_MONTHLY;

  try {
    const session = await createCheckoutSession({
      stripeSecretKey: env.STRIPE_SECRET_KEY,
      input: validated.value,
      ...(priceId ? { priceId } : {}),
      successUrl: `${origin}/?checkout=success&session_id={CHECKOUT_SESSION_ID}`,
      cancelUrl: `${origin}/?checkout=cancelled`,
    });

    emitTelemetry(
      env,
      {
        event: "ringzero_checkout_started",
        distinctId: validated.value.email || session.id,
        properties: {
          plan: session.plan,
          vertical: validated.value.vertical,
          amountCents: session.amountCents,
          interval: session.interval,
          sessionId: session.id,
        },
      },
      waitUntil,
    );

    return json({
      ok: true,
      id: session.id,
      url: session.url,
      plan: session.plan,
      amountCents: session.amountCents,
      interval: session.interval,
    });
  } catch (err) {
    if (err instanceof BillingError) {
      return json({ error: err.code, message: err.message }, err.status);
    }
    return json({ error: "checkout_failed", message: "Checkout could not be opened. Please try again shortly." }, 500);
  }
}

async function handleBillingWebhook(
  request: Request,
  env: Env,
  waitUntil?: (promise: Promise<unknown>) => void,
): Promise<Response> {
  if (!env.STRIPE_WEBHOOK_SECRET) {
    return json({ error: "webhook_not_configured", message: "Stripe webhook secret is not configured." }, 400);
  }

  const rawBody = await request.text();
  const sigHeader = request.headers.get("stripe-signature");
  const valid = await verifyStripeSignature(rawBody, sigHeader, env.STRIPE_WEBHOOK_SECRET);
  if (!valid) {
    return json({ error: "invalid_signature", message: "Invalid Stripe webhook signature." }, 400);
  }

  let event: StripeWebhookEvent;
  try {
    event = JSON.parse(rawBody) as StripeWebhookEvent;
  } catch {
    return json({ error: "invalid_payload", message: "Webhook body is not valid JSON." }, 400);
  }

  const outcome = await processStripeWebhookEvent(event, makeSubscriberStore(env));

  emitTelemetry(
    env,
    {
      event: "ringzero_billing_webhook",
      distinctId: typeof outcome.body.subscriberId === "string" ? outcome.body.subscriberId : (event.id || "stripe"),
      properties: {
        eventType: event.type ?? "unknown",
        recorded: Boolean(outcome.body.recorded),
        duplicate: Boolean(outcome.body.duplicate),
      },
    },
    waitUntil,
  );

  return json(outcome.body, outcome.status);
}

const ALLOWED_CLIENT_EVENTS = new Set(["checkout_modal_opened", "demo_call_started"]);

async function handleClientEvent(
  request: Request,
  env: Env,
  waitUntil?: (promise: Promise<unknown>) => void,
): Promise<Response> {
  let body: Record<string, unknown>;
  try {
    const parsed: unknown = await request.json();
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return badRequest("body must be a JSON object");
    body = parsed as Record<string, unknown>;
  } catch {
    return badRequest("body must be JSON");
  }

  const name = typeof body.event === "string" ? body.event.trim() : "";
  if (!ALLOWED_CLIENT_EVENTS.has(name)) {
    return badRequest("unsupported telemetry event");
  }

  const props: Record<string, string | number | boolean> = {};
  if (typeof body.source === "string" && body.source.length <= 64) props.source = body.source;
  if (typeof body.plan === "string" && body.plan.length <= 32) props.plan = body.plan;

  emitTelemetry(
    env,
    {
      event: "ringzero_" + name,
      distinctId: "ringzero-web",
      properties: props,
    },
    waitUntil,
  );

  return json({ ok: true }, 202);
}

// ---------------------------------------------------------------------------
// Router
// ---------------------------------------------------------------------------

export async function onRequest(context: PagesContext): Promise<Response> {
  const { request, env } = context;
  const waitUntil = typeof context.waitUntil === "function" ? context.waitUntil.bind(context) : undefined;
  const url = new URL(request.url);
  let route = url.pathname;
  if (route.startsWith("/api/")) route = route.slice("/api/".length);
  else route = "";
  while (route.endsWith("/")) route = route.slice(0, -1);
  const method = request.method.toUpperCase();

  // Stripe webhook is authenticated via cryptographic HMAC-SHA256 signature rather than Origin.
  if (route === "billing/webhook") {
    if (method !== "POST") return methodNotAllowed();
    return handleBillingWebhook(request, env, waitUntil);
  }

  if (!sameOrigin(request)) {
    return json({ error: "cross_origin_forbidden", message: "cross-origin requests are not allowed" }, 403);
  }

  if (route === "health") {
    if (method !== "GET") return methodNotAllowed();
    return json({
      ok: true,
      service: "ringzero",
      hasNexusKey: Boolean(env.FIREWORKS_API_KEY),
      hasVoiceKey: Boolean(env.PRISM_API_KEY),
      voiceReady: Boolean(env.FIREWORKS_API_KEY && env.PRISM_API_KEY),
      livekit: livekitConfigured(env),
      pyai: pyaiConfigured(env),
      mnemoverse: mnemoverseConfigured(env),
      hindsight: hindsightConfigured(env),
      webhooks: webhookDeliveryConfigured(env),
      nango: {
        configured: nangoConfigured(env).configured,
        providers: nangoConfigured(env).providers,
      },
      billing: {
        configured: Boolean(env.STRIPE_SECRET_KEY && env.STRIPE_WEBHOOK_SECRET),
        stripe: Boolean(env.STRIPE_SECRET_KEY),
        webhook: Boolean(env.STRIPE_WEBHOOK_SECRET),
        monthlyPriceUsd: 299,
        annualPriceUsd: 2990,
      },
      telemetry: telemetryConfigured(env),
      model: "auto",
      voice:
        parseTtsProvider(env.TTS_PROVIDER) === "murf"
          ? `murf/${env.MURF_TTS_MODEL?.trim() || DEFAULT_MURF_TTS_MODEL}`
          : parseTtsProvider(env.TTS_PROVIDER) === "fish-audio"
            ? `fish-audio/${env.FISH_AUDIO_TTS_MODEL?.trim() || env.FISH_AUDIO_MODEL?.trim() || DEFAULT_FISH_AUDIO_MODEL}`
            : "cartesia/sonic-3",
      voiceProviders: {
        tts: parseTtsProvider(env.TTS_PROVIDER),
        stt: parseSttProvider(env.STT_PROVIDER),
        sttModel:
          parseSttProvider(env.STT_PROVIDER) === "deepgram"
            ? env.DEEPGRAM_STT_MODEL?.trim() || DEFAULT_DEEPGRAM_STT_MODEL
            : "ink-whisper",
        fallback: "cartesia",
      },
      business: { name: BUSINESS.name, city: BUSINESS.city },
    });
  }
  if (route === "state") {
    if (method !== "GET") return methodNotAllowed();
    return json({ ok: true, ...(await snapshot(env)) });
  }
  if (route === "stt") {
    if (method !== "POST") return methodNotAllowed();
    return handleStt(request, env);
  }
  if (route === "stt/token") {
    if (method !== "POST") return methodNotAllowed();
    return handleSttToken(env);
  }
  if (route === "voice/livekit-token") {
    if (method !== "POST") return methodNotAllowed();
    return handleLiveKitToken(request, env, waitUntil);
  }
  if (route === "telephony/provision") {
    if (method !== "POST") return methodNotAllowed();
    return handleTelephonyProvision(request, env, waitUntil);
  }
  if (route === "telephony/outbound-reminder") {
    if (method !== "POST") return methodNotAllowed();
    return handlePyaiOutboundReminder(request, env, waitUntil);
  }
  if (route === "telephony/pyai-ledger") {
    if (method !== "GET") return methodNotAllowed();
    const ledger = await getPyaiLedger(makeSubscriberStore(env), env);
    return json({ ok: true, configured: pyaiConfigured(env).configured, ledger });
  }
  if (route === "integrations/calendar/status") {
    if (method !== "GET") return methodNotAllowed();
    const status = nangoConfigured(env);
    return json({ ok: true, configured: status.configured, providers: status.providers });
  }
  if (route === "integrations/calendar/sync") {
    if (method !== "POST") return methodNotAllowed();
    return handleCalendarSync(request, env, waitUntil);
  }
  if (route === "webhooks/dispatch") {
    if (method !== "POST") return methodNotAllowed();
    return handleWebhookDispatch(request, env, waitUntil);
  }
  if (route === "turn") {
    if (method !== "POST") return methodNotAllowed();
    return handleTurn(request, env, waitUntil);
  }
  if (route === "billing/plans") {
    if (method !== "GET") return methodNotAllowed();
    return json({
      ok: true,
      enabled: Boolean(env.STRIPE_SECRET_KEY),
      currency: "usd",
      plans: RINGZERO_PLANS,
      verticals: RINGZERO_VERTICALS,
    });
  }
  if (route === "billing/checkout") {
    if (method !== "POST") return methodNotAllowed();
    return handleBillingCheckout(request, env, waitUntil);
  }
  if (route === "events") {
    if (method !== "POST") return methodNotAllowed();
    return handleClientEvent(request, env, waitUntil);
  }
  return json(
    {
      error: "not_found",
      routes: [
        "GET /api/health",
        "GET /api/state",
        "POST /api/stt",
        "POST /api/stt/token",
        "POST /api/voice/livekit-token",
        "POST /api/telephony/provision",
        "POST /api/telephony/outbound-reminder",
        "GET /api/telephony/pyai-ledger",
        "GET /api/integrations/calendar/status",
        "POST /api/integrations/calendar/sync",
        "POST /api/webhooks/dispatch",
        "POST /api/turn",
        "GET /api/billing/plans",
        "POST /api/billing/checkout",
        "POST /api/billing/webhook",
        "POST /api/events",
      ],
    },
    404,
  );
}
