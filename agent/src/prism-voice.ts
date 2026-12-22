/**
 * Prism voice & caller-memory transport for ringzero-livekit-agent.
 *
 * Routes:
 *   - STT: Deepgram Nova-3 (`POST /v1/voice/transcribe`) with automatic Cartesia `ink-whisper` fallback
 *   - TTS: Murf GEN3 (`POST /v1/voice/tts`) with automatic Cartesia `sonic-3` fallback
 *   - Caller memory: Mnemoverse recall strictly through Kiro Prism (`X-Prism-Key`).
 */

import type { AgentConfig, AgentSttProvider, AgentTtsProvider } from "./config.js";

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

export async function synthesizeViaPrism(
  cfg: AgentConfig,
  transcript: string,
  fetchImpl: typeof fetch = fetch,
): Promise<PrismTtsOutput> {
  if (cfg.ttsProvider === "murf") {
    try {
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
          fallback_provider: "cartesia",
        }),
        signal: AbortSignal.timeout(10_000),
      });
      const ttsMs = Math.round(performance.now() - started);
      if (!res.ok) {
        throw new Error(`Prism Murf TTS failed (HTTP ${res.status})`);
      }
      const ct = (res.headers.get("content-type") ?? "audio/wav").toLowerCase();
      let wav: Uint8Array;
      let mime = res.headers.get("content-type") ?? "audio/wav";
      let servedProvider: AgentTtsProvider = "murf";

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
        if (!b64) throw new Error("Prism Murf TTS returned empty audio payload");
        wav = Uint8Array.from(Buffer.from(b64.replace(/^data:[^;]+;base64,/, ""), "base64"));
        if (typeof body.content_type === "string") mime = body.content_type;
        else if (typeof body.mime === "string") mime = body.mime;
        if (body.provider === "cartesia") servedProvider = "cartesia";
      } else {
        wav = new Uint8Array(await res.arrayBuffer());
        if (res.headers.get("x-prism-voice-provider")?.toLowerCase() === "cartesia") {
          servedProvider = "cartesia";
        }
      }
      if (wav.byteLength < 44) {
        throw new Error("Prism Murf TTS returned empty audio");
      }
      return {
        wav,
        mime,
        ttsMs,
        provider: servedProvider,
        ...(servedProvider !== "murf" ? { fallbackUsed: true } : {}),
      };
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
