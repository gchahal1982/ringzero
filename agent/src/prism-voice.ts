/**
 * Prism voice & caller-memory transport for ringzero-livekit-agent.
 *
 * Routes:
 *   - STT: Deepgram Nova-3 (`POST /v1/voice/transcribe`) with automatic Cartesia `ink-whisper` fallback
 *   - TTS: Murf GEN3 -> Fish Audio (`s3-pro`) -> Cartesia `sonic-3` via Prism `POST /v1/voice/tts`
 *   - Caller memory: Mnemoverse & Hindsight memory banks strictly through Kiro Prism (`X-Prism-Key`).
 */

import type { AgentConfig, AgentSttProvider, AgentTtsProvider } from "./config.js";

const HINDSIGHT_CUTOFF_ISO = "2027-02-22T00:00:00Z";

export interface PrismSttOutput {
  text: string;
  sttMs: number;
  durationSec?: number;
  provider: AgentSttProvider;
  fallbackUsed?: boolean;
}

export interface PrismTtsOutput {
  wav: Uint8Array;
  mime: string;
  ttsMs: number;
  provider: AgentTtsProvider;
  fallbackUsed?: boolean;
}

function normalizeServedTtsProvider(raw: unknown, fallback: AgentTtsProvider): AgentTtsProvider {
  if (typeof raw !== "string") return fallback;
  const v = raw.trim().toLowerCase();
  if (v === "murf") return "murf";
  if (v === "fish-audio" || v === "fish_audio" || v === "fish") return "fish-audio";
  if (v === "cartesia") return "cartesia";
  return fallback;
}

async function transcribeCartesiaViaPrism(
  cfg: AgentConfig,
  audioBytes: Uint8Array,
  mime: string,
  filename: string,
  fetchImpl: typeof fetch,
  fallbackUsed: boolean,
): Promise<PrismSttOutput> {
  const started = performance.now();
  const form = new FormData();
  form.append("file", new Blob([audioBytes as unknown as BlobPart], { type: mime }), filename);
  form.append("model", cfg.cartesiaSttModel);
  form.append("language", "en");

  const res = await fetchImpl(`${cfg.prismBaseUrl}/v1/voice/cartesia/stt`, {
    method: "POST",
    headers: { "X-Prism-Key": cfg.prismApiKey },
    body: form,
    signal: AbortSignal.timeout(10_000),
  });
  const sttMs = Math.round(performance.now() - started);
  if (!res.ok) {
    throw new Error(`Prism Cartesia STT failed (HTTP ${res.status})`);
  }
  const body = (await res.json()) as { text?: unknown; duration?: unknown };
  const text = typeof body.text === "string" ? body.text.trim() : "";
  if (!text) throw new Error("Prism Cartesia STT returned empty transcript");
  return {
    text,
    sttMs,
    provider: "cartesia",
    ...(fallbackUsed ? { fallbackUsed: true } : {}),
    ...(typeof body.duration === "number" && Number.isFinite(body.duration) ? { durationSec: body.duration } : {}),
  };
}

export async function transcribeViaPrism(
  cfg: AgentConfig,
  audioBytes: Uint8Array,
  mime = "audio/wav",
  filename = "caller.wav",
  fetchImpl: typeof fetch = fetch,
): Promise<PrismSttOutput> {
  if (cfg.sttProvider === "deepgram") {
    try {
      const started = performance.now();
      const form = new FormData();
      form.append("file", new Blob([audioBytes as unknown as BlobPart], { type: mime }), filename);
      form.append("provider", "deepgram");
      form.append("model", cfg.deepgramSttModel);
      form.append("language", "en");
      form.append("diarize", "true");
      form.append("smart_format", "true");
      form.append("fallback_provider", "cartesia");

      const res = await fetchImpl(`${cfg.prismBaseUrl}/v1/voice/transcribe`, {
        method: "POST",
        headers: { "X-Prism-Key": cfg.prismApiKey },
        body: form,
        signal: AbortSignal.timeout(10_000),
      });
      const sttMs = Math.round(performance.now() - started);
      if (!res.ok) {
        throw new Error(`Prism Deepgram STT failed (HTTP ${res.status})`);
      }
      const body = (await res.json()) as {
        text?: unknown;
        transcript?: unknown;
        duration?: unknown;
        duration_seconds?: unknown;
        provider?: unknown;
        results?: { channels?: Array<{ alternatives?: Array<{ transcript?: unknown }> }> };
      };
      const rawText =
        typeof body.text === "string"
          ? body.text
          : typeof body.transcript === "string"
            ? body.transcript
            : typeof body.results?.channels?.[0]?.alternatives?.[0]?.transcript === "string"
              ? body.results.channels[0].alternatives[0].transcript
              : "";
      const text = rawText.trim();
      if (!text) throw new Error("Prism Deepgram STT returned empty transcript");
      const durationSec =
        typeof body.duration === "number" && Number.isFinite(body.duration)
          ? body.duration
          : typeof body.duration_seconds === "number" && Number.isFinite(body.duration_seconds)
            ? body.duration_seconds
            : undefined;
      const servedProvider: AgentSttProvider = body.provider === "cartesia" ? "cartesia" : "deepgram";
      return {
        text,
        sttMs,
        provider: servedProvider,
        ...(servedProvider !== "deepgram" ? { fallbackUsed: true } : {}),
        ...(durationSec !== undefined ? { durationSec } : {}),
      };
    } catch {
      return transcribeCartesiaViaPrism(cfg, audioBytes, mime, filename, fetchImpl, true);
    }
  }
  return transcribeCartesiaViaPrism(cfg, audioBytes, mime, filename, fetchImpl, false);
}

async function synthesizeCartesiaViaPrism(
  cfg: AgentConfig,
  transcript: string,
  fetchImpl: typeof fetch,
  fallbackUsed: boolean,
): Promise<PrismTtsOutput> {
  const started = performance.now();
  const res = await fetchImpl(`${cfg.prismBaseUrl}/v1/voice/cartesia/tts/bytes`, {
    method: "POST",
    headers: {
      "X-Prism-Key": cfg.prismApiKey,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      model_id: cfg.cartesiaTtsModel,
      transcript,
      voice: { mode: "id", id: cfg.cartesiaVoiceId },
      output_format: { container: "wav", sample_rate: 24000, encoding: "pcm_s16le" },
      language: "en",
    }),
    signal: AbortSignal.timeout(10_000),
  });
  const ttsMs = Math.round(performance.now() - started);
  if (!res.ok) {
    throw new Error(`Prism Cartesia TTS failed (HTTP ${res.status})`);
  }
  const wav = new Uint8Array(await res.arrayBuffer());
  if (wav.byteLength < 44) {
    throw new Error("Prism Cartesia TTS returned empty audio");
  }
  return {
    wav,
    mime: res.headers.get("content-type") ?? "audio/wav",
    ttsMs,
    provider: "cartesia",
    ...(fallbackUsed ? { fallbackUsed: true } : {}),
  };
}

async function parseUnifiedTtsResponse(
  res: Response,
  requestedProvider: AgentTtsProvider,
  ttsMs: number,
  fallbackUsed: boolean,
): Promise<PrismTtsOutput> {
  const ct = (res.headers.get("content-type") ?? "audio/wav").toLowerCase();
  let wav: Uint8Array;
  let mime = res.headers.get("content-type") ?? "audio/wav";
  let servedProvider: AgentTtsProvider = requestedProvider;

  if (ct.includes("application/json")) {
    const body = (await res.json()) as {
      audio_base64?: unknown;
      encodedAudio?: unknown;
      audio?: unknown;
      content_type?: unknown;
      mime?: unknown;
      provider?: unknown;
    };
    const b64 =
      typeof body.audio_base64 === "string"
        ? body.audio_base64
        : typeof body.encodedAudio === "string"
          ? body.encodedAudio
          : typeof body.audio === "string"
            ? body.audio
            : "";
    if (!b64) throw new Error(`Prism ${requestedProvider} TTS returned empty audio payload`);
    wav = Uint8Array.from(Buffer.from(b64.replace(/^data:[^;]+;base64,/, ""), "base64"));
    if (typeof body.content_type === "string") mime = body.content_type;
    else if (typeof body.mime === "string") mime = body.mime;
    servedProvider = normalizeServedTtsProvider(body.provider, requestedProvider);
  } else {
    wav = new Uint8Array(await res.arrayBuffer());
    const providerHdr = res.headers.get("x-prism-voice-provider");
    if (providerHdr) servedProvider = normalizeServedTtsProvider(providerHdr, requestedProvider);
  }
  if (wav.byteLength < 44) {
    throw new Error(`Prism ${requestedProvider} TTS returned empty audio`);
  }
  const usedFallback = fallbackUsed || servedProvider !== requestedProvider;
  return {
    wav,
    mime,
    ttsMs,
    provider: servedProvider,
    ...(usedFallback ? { fallbackUsed: true } : {}),
  };
}

async function synthesizeMurfViaPrism(
  cfg: AgentConfig,
  transcript: string,
  fetchImpl: typeof fetch,
): Promise<PrismTtsOutput> {
  const started = performance.now();
  const res = await fetchImpl(`${cfg.prismBaseUrl}/v1/voice/tts`, {
    method: "POST",
    headers: {
      "X-Prism-Key": cfg.prismApiKey,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      provider: "murf",
      text: transcript,
      model: cfg.murfTtsModel,
      voice_id: cfg.murfVoiceId,
      format: "wav",
      sample_rate: 24000,
      language: "en",
      fallback: true,
      fallback_provider: "fish-audio",
      fallback_voices: {
        cartesia: cfg.cartesiaVoiceId,
        ...(cfg.fishAudioVoiceId ? { "fish-audio": cfg.fishAudioVoiceId } : {}),
      },
    }),
    signal: AbortSignal.timeout(10_000),
  });
  const ttsMs = Math.round(performance.now() - started);
  if (!res.ok) {
    throw new Error(`Prism Murf TTS failed (HTTP ${res.status})`);
  }
  return parseUnifiedTtsResponse(res, "murf", ttsMs, false);
}

async function synthesizeFishAudioViaPrism(
  cfg: AgentConfig,
  transcript: string,
  fetchImpl: typeof fetch,
  fallbackUsed: boolean,
): Promise<PrismTtsOutput> {
  const started = performance.now();
  const refId = cfg.fishAudioReferenceId || cfg.fishAudioVoiceId;
  const res = await fetchImpl(`${cfg.prismBaseUrl}/v1/voice/tts`, {
    method: "POST",
    headers: {
      "X-Prism-Key": cfg.prismApiKey,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      provider: "fish-audio",
      text: transcript,
      model: cfg.fishAudioModel,
      ...(cfg.fishAudioVoiceId ? { voice_id: cfg.fishAudioVoiceId } : {}),
      ...(refId ? { reference_id: refId } : {}),
      format: "wav",
      sample_rate: 24000,
      language: "en",
      fallback: true,
      fallback_provider: "cartesia",
      fallback_voices: {
        cartesia: cfg.cartesiaVoiceId,
      },
    }),
    signal: AbortSignal.timeout(10_000),
  });
  const ttsMs = Math.round(performance.now() - started);
  if (!res.ok) {
    throw new Error(`Prism Fish Audio TTS failed (HTTP ${res.status})`);
  }
  return parseUnifiedTtsResponse(res, "fish-audio", ttsMs, fallbackUsed);
}

export async function synthesizeViaPrism(
  cfg: AgentConfig,
  transcript: string,
  fetchImpl: typeof fetch = fetch,
): Promise<PrismTtsOutput> {
  if (cfg.ttsProvider === "murf") {
    try {
      return await synthesizeMurfViaPrism(cfg, transcript, fetchImpl);
    } catch {
      try {
        return await synthesizeFishAudioViaPrism(cfg, transcript, fetchImpl, true);
      } catch {
        return synthesizeCartesiaViaPrism(cfg, transcript, fetchImpl, true);
      }
    }
  }
  if (cfg.ttsProvider === "fish-audio") {
    try {
      return await synthesizeFishAudioViaPrism(cfg, transcript, fetchImpl, false);
    } catch {
      return synthesizeCartesiaViaPrism(cfg, transcript, fetchImpl, true);
    }
  }
  return synthesizeCartesiaViaPrism(cfg, transcript, fetchImpl, false);
}

export async function recallCallerViaPrism(
  cfg: AgentConfig,
  callerPhone: string,
  query: string,
  tenantId?: string,
  fetchImpl: typeof fetch = fetch,
): Promise<string[]> {
  if (!cfg.mnemoverseEnabled || !callerPhone.trim()) return [];
  try {
    const res = await fetchImpl(`${cfg.prismBaseUrl}/v1/mnemoverse/recall`, {
      method: "POST",
      headers: {
        "X-Prism-Key": cfg.prismApiKey,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        namespace: "ringzero",
        entity_id: callerPhone.trim(),
        ...(tenantId ? { tenant_id: tenantId } : {}),
        query,
        limit: 5,
      }),
      signal: AbortSignal.timeout(2_500),
    });
    if (!res.ok) return [];
    const data = (await res.json()) as {
      memories?: Array<{ text?: string; content?: string } | string>;
    };
    const items = Array.isArray(data.memories) ? data.memories : [];
    return items
      .map((item) => (typeof item === "string" ? item : item.text || item.content || ""))
      .filter((s) => s.trim().length > 0);
  } catch {
    return [];
  }
}

export function buildAgentHindsightBankId(callerPhone?: string, tenantId?: string): string {
  const cleanSeg = (raw: string) =>
    raw
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, "-")
      .replace(/-+/g, "-")
      .replace(/^-|-$/g, "");
  const parts = ["ringzero"];
  if (tenantId?.trim()) parts.push(cleanSeg(tenantId).slice(0, 40));
  if (callerPhone?.trim()) {
    const digits = callerPhone.replace(/\D/g, "");
    if (digits.length >= 7) parts.push("caller-" + digits);
  }
  return parts.join("-").slice(0, 128);
}

export async function recallHindsightViaPrism(
  cfg: AgentConfig,
  callerPhone: string,
  query: string,
  tenantId?: string,
  fetchImpl: typeof fetch = fetch,
  now: Date = new Date(),
): Promise<string[]> {
  if (!cfg.hindsightEnabled || !callerPhone.trim()) return [];
  if (now.getTime() >= Date.parse(HINDSIGHT_CUTOFF_ISO)) return [];

  const bankId = buildAgentHindsightBankId(callerPhone, tenantId);
  try {
    const res = await fetchImpl(`${cfg.prismBaseUrl}/v1/hindsight/recall`, {
      method: "POST",
      headers: {
        "X-Prism-Key": cfg.prismApiKey,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        bank_id: bankId,
        query: query.trim() || "previous caller notes and bookings",
        budget: "low",
        limit: 5,
      }),
      signal: AbortSignal.timeout(2_500),
    });
    if (!res.ok) return [];
    const data = (await res.json()) as {
      results?: Array<{ text?: string; content?: string } | string>;
      items?: Array<{ text?: string; content?: string } | string>;
      memories?: Array<{ text?: string; content?: string } | string>;
    };
    const items = data.results ?? data.items ?? data.memories ?? [];
    if (!Array.isArray(items)) return [];
    return items
      .map((item) => (typeof item === "string" ? item : item.text || item.content || ""))
      .filter((s) => s.trim().length > 0);
  } catch {
    return [];
  }
}

export async function retainHindsightViaPrism(
  cfg: AgentConfig,
  params: {
    callerPhone: string;
    transcript: string;
    reply: string;
    tenantId?: string;
    bookingId?: string;
  },
  fetchImpl: typeof fetch = fetch,
  now: Date = new Date(),
): Promise<boolean> {
  if (!cfg.hindsightEnabled || !params.callerPhone.trim()) return false;
  if (now.getTime() >= Date.parse(HINDSIGHT_CUTOFF_ISO)) return false;

  const bankId = buildAgentHindsightBankId(params.callerPhone, params.tenantId);
  try {
    const res = await fetchImpl(`${cfg.prismBaseUrl}/v1/hindsight/retain`, {
      method: "POST",
      headers: {
        "X-Prism-Key": cfg.prismApiKey,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        bank_id: bankId,
        items: [
          {
            content: `Caller (${params.callerPhone}): ${params.transcript}\nAssistant: ${params.reply}`,
            context: "ringzero_livekit_call",
            metadata: {
              app: "ringzero",
              source: "livekit-agent",
              phone: params.callerPhone,
              ...(params.tenantId ? { tenantId: params.tenantId } : {}),
              ...(params.bookingId ? { bookingId: params.bookingId } : {}),
            },
          },
        ],
      }),
      signal: AbortSignal.timeout(3_500),
    });
    return res.ok;
  } catch {
    return false;
  }
}
