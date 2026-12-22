/**
 * Prism voice & caller-memory transport for ringzero-livekit-agent.
 *
 * Routes Cartesia STT (`ink-whisper`), Cartesia TTS (`sonic-3`), and Mnemoverse
 * caller recall/retain strictly through Kiro Prism (`https://prism.auraone.ai`)
 * using `X-Prism-Key`.
 */

import type { AgentConfig } from "./config.js";

export interface PrismSttOutput {
  text: string;
  sttMs: number;
  durationSec?: number;
}

export interface PrismTtsOutput {
  wav: Uint8Array;
  mime: string;
  ttsMs: number;
}

export async function transcribeViaPrism(
  cfg: AgentConfig,
  audioBytes: Uint8Array,
  mime = "audio/wav",
  filename = "caller.wav",
  fetchImpl: typeof fetch = fetch,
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
    ...(typeof body.duration === "number" && Number.isFinite(body.duration) ? { durationSec: body.duration } : {}),
  };
}

export async function synthesizeViaPrism(
  cfg: AgentConfig,
  transcript: string,
  fetchImpl: typeof fetch = fetch,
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
  };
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
