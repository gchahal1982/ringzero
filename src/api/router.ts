/**
 * RingZero — Cloudflare Pages Functions API (single catch-all at /api/*).
 *
 * Routes:
 *   GET  /api/health  -> { ok, hasNexusKey, hasVoiceKey, model, voice }
 *   GET  /api/state   -> business profile, today's slots, bookings, recent calls, stats
 *   POST /api/stt     -> raw audio body (webm/wav/ogg/mp3) -> Prism Cartesia STT transcript
 *   POST /api/turn    -> { transcript, sttMs? } -> Nexus Auto (JSON decision) + booking
 *                        tools + Prism Cartesia TTS; returns { call, audio, stats, slots }
 *
 * Security:
 *   - FIREWORKS_API_KEY and PRISM_API_KEY are read only from env here; never
 *     echoed, logged, or returned to clients, and never present in web/ code.
 *   - Same-origin only (no open CORS); JSON everywhere; 4xx on bad bodies.
 *   - No dynamic evaluation in this Function (deployed Workers block it).
 *   - Honest failures: a Nexus 429 returns { error: "nexus_cap", resetsAt };
 *     nothing is fabricated.
 */

import { BUSINESS, dateParts } from "../../src/core/business.js";
import { runTurn, type DeskStore } from "../../src/core/desk.js";
import { MemoryStore } from "../../src/core/memoryStore.js";
import { chatCompletion, NexusError } from "../../src/core/nexus.js";
import type { Booking, CallRecord } from "../../src/core/types.js";
import { stt, tts, VoiceError } from "../../src/core/voice.js";

interface KVListResult {
  keys: Array<{ name: string }>;
}

interface KVLike {
  get(key: string): Promise<string | null>;
  put(key: string, value: string): Promise<void>;
  list(opts?: { prefix?: string }): Promise<KVListResult>;
}

interface Env {
  FIREWORKS_API_KEY?: string;
  PRISM_API_KEY?: string;
  FIREWORKS_BASE_URL?: string;
  PRISM_BASE_URL?: string;
  DESK?: KVLike;
}

interface PagesContext {
  request: Request;
  env: Env;
  params?: Record<string, string | string[] | undefined>;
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

function makeStore(env: Env): DeskStore {
  return env.DESK ? kvStore(env.DESK) : memoryStore;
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
// Handlers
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
  try {
    const r = await stt(
      {
        apiKey: env.PRISM_API_KEY,
        ...(env.PRISM_BASE_URL ? { baseUrl: env.PRISM_BASE_URL } : {}),
      },
      buf,
      mime,
      filename,
    );
    return json({ ok: true, text: r.text, sttMs: r.ms, durationSec: r.durationSec ?? null });
  } catch (err) {
    if (err instanceof VoiceError) {
      return json({ error: "stt_failed", message: err.message, code: err.code, status: err.status }, 502);
    }
    return json({ error: "stt_failed", message: "unknown error" }, 500);
  }
}

async function handleTurn(request: Request, env: Env): Promise<Response> {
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

  if (!env.FIREWORKS_API_KEY) {
    return json({ error: "nexus_key_missing", message: "FIREWORKS_API_KEY is not configured on the server" }, 503);
  }

  const store = makeStore(env);
  const nexusKey = env.FIREWORKS_API_KEY;
  const voiceKey = env.PRISM_API_KEY;

  try {
    const result = await runTurn({
      transcript,
      ...(sttMs !== undefined ? { sttMs } : {}),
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
                const t = await tts(
                  {
                    apiKey: voiceKey,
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
        store,
      },
    });

    const snap = await snapshot(env);
    const audio = result.audio
      ? { base64: bytesToBase64(result.audio.wav), mime: result.audio.mime, durationSec: result.audio.durationSec ?? null }
      : null;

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
      return json({ error: "voice_error", message: err.message, code: err.code, status: err.status }, 502);
    }
    return json({ error: "turn_failed", message: err instanceof Error ? err.message : "unknown error" }, 500);
  }
}

// ---------------------------------------------------------------------------
// Router
// ---------------------------------------------------------------------------

export async function onRequest(context: PagesContext): Promise<Response> {
  const { request, env } = context;
  if (!sameOrigin(request)) {
    return json({ error: "cross_origin_forbidden", message: "cross-origin requests are not allowed" }, 403);
  }
  const url = new URL(request.url);
  let route = url.pathname;
  if (route.startsWith("/api/")) route = route.slice("/api/".length);
  else route = "";
  while (route.endsWith("/")) route = route.slice(0, -1);
  const method = request.method.toUpperCase();

  if (route === "health") {
    if (method !== "GET") return methodNotAllowed();
    return json({
      ok: true,
      hasNexusKey: Boolean(env.FIREWORKS_API_KEY),
      hasVoiceKey: Boolean(env.PRISM_API_KEY),
      model: "auto",
      voice: "cartesia/sonic-3",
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
  if (route === "turn") {
    if (method !== "POST") return methodNotAllowed();
    return handleTurn(request, env);
  }
  return json(
    {
      error: "not_found",
      routes: ["GET /api/health", "GET /api/state", "POST /api/stt", "POST /api/stt/token", "POST /api/turn"],
    },
    404,
  );
}
