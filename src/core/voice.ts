// Prism voice lane (Cartesia sonic-3 TTS + ink-whisper STT) via the Prism proxy.
// Keys are passed in by the caller (env on the server); never bundled client-side.

export const DEFAULT_VOICE_ID = "6c6e47ac-862e-45ed-9c18-4b5882baa605"; // Jocelyn — Receptionist
export const DEFAULT_TTS_MODEL = "sonic-3";
export const DEFAULT_STT_MODEL = "ink-whisper";

export class VoiceError extends Error {
  status: number;
  code: string;

  constructor(message: string, opts: { status: number; code: string }) {
    super(message);
    this.name = "VoiceError";
    this.status = opts.status;
    this.code = opts.code;
  }
}

export interface VoiceConfig {
  apiKey: string;
  baseUrl?: string;
  voiceId?: string;
  modelId?: string;
  sttModel?: string;
  fetchImpl?: typeof fetch;
}

function baseOf(cfg: VoiceConfig): string {
  return (cfg.baseUrl ?? "https://prism.auraone.ai").replace(/\/+$/, "");
}

/** Playback duration of a PCM WAV built on 24 kHz/16-bit mono (or any WAV: reads the fmt byteRate). */
export function wavDurationSec(wav: Uint8Array): number | undefined {
  if (wav.byteLength < 44) return undefined;
  const tag = String.fromCharCode(wav[0] ?? 0, wav[1] ?? 0, wav[2] ?? 0, wav[3] ?? 0);
  if (tag !== "RIFF") return undefined;
  const dv = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);
  let off = 12;
  let byteRate: number | undefined;
  while (off + 8 <= wav.byteLength) {
    const id = String.fromCharCode(wav[off] ?? 0, wav[off + 1] ?? 0, wav[off + 2] ?? 0, wav[off + 3] ?? 0);
    let size = dv.getUint32(off + 4, true);
    if (id === "fmt " && off + 8 + 16 <= wav.byteLength) byteRate = dv.getUint32(off + 16, true);
    const dataStart = off + 8;
    if (id === "data") {
      // Streaming WAVs (e.g. Cartesia/Lavf) use 0xFFFFFFFF placeholders for RIFF/data sizes
      // and insert a LIST chunk before data — fall back to the real remaining byte count.
      const available = wav.byteLength - dataStart;
      if (size === 0xffffffff || size > available) size = available;
      return byteRate && byteRate > 0 ? Number((size / byteRate).toFixed(2)) : undefined;
    }
    if (size === 0xffffffff) return undefined;
    off = dataStart + size + (size % 2);
  }
  return undefined;
}

export interface TtsResult {
  wav: Uint8Array;
  mime: string;
  ms: number;
  durationSec?: number;
}

export async function tts(cfg: VoiceConfig, text: string): Promise<TtsResult> {
  const fetchImpl = cfg.fetchImpl ?? fetch;
  const started = performance.now();
  let res: Response;
  try {
    res = await fetchImpl(baseOf(cfg) + "/v1/voice/cartesia/tts/bytes", {
      method: "POST",
      headers: {
        "X-Prism-Key": cfg.apiKey,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        model_id: cfg.modelId ?? DEFAULT_TTS_MODEL,
        transcript: text,
        voice: { mode: "id", id: cfg.voiceId ?? DEFAULT_VOICE_ID },
        output_format: { container: "wav", sample_rate: 24000, encoding: "pcm_s16le" },
        language: "en",
      }),
    });
  } catch (err) {
    throw new VoiceError(
      "could not reach Prism voice: " + (err instanceof Error ? err.message : String(err)),
      { status: 0, code: "network_error" },
    );
  }
  const ms = Math.round(performance.now() - started);
  if (!res.ok) {
    let code = "http_" + res.status;
    try {
      const j = (await res.json()) as { error?: unknown };
      if (typeof j.error === "string") code = j.error;
    } catch {
      // keep the HTTP status code
    }
    throw new VoiceError("Prism TTS failed (HTTP " + res.status + ")", { status: res.status, code });
  }
  const buf = new Uint8Array(await res.arrayBuffer());
  if (buf.byteLength < 44) {
    throw new VoiceError("Prism TTS returned an empty body", { status: res.status, code: "empty_audio" });
  }
  const durationSec = wavDurationSec(buf);
  const out: TtsResult = { wav: buf, mime: res.headers.get("content-type") ?? "audio/wav", ms };
  if (durationSec !== undefined) out.durationSec = durationSec;
  return out;
}

export interface SttResult {
  text: string;
  ms: number;
  durationSec?: number;
}

export async function stt(
  cfg: VoiceConfig,
  audio: Uint8Array,
  mime = "audio/wav",
  filename = "caller.wav",
): Promise<SttResult> {
  const fetchImpl = cfg.fetchImpl ?? fetch;
  const started = performance.now();
  const form = new FormData();
  form.append("file", new Blob([audio as unknown as BlobPart], { type: mime }), filename);
  form.append("model", cfg.sttModel ?? DEFAULT_STT_MODEL);
  form.append("language", "en");

  let res: Response;
  try {
    res = await fetchImpl(baseOf(cfg) + "/v1/voice/cartesia/stt", {
      method: "POST",
      headers: { "X-Prism-Key": cfg.apiKey },
      body: form,
    });
  } catch (err) {
    throw new VoiceError(
      "could not reach Prism STT: " + (err instanceof Error ? err.message : String(err)),
      { status: 0, code: "network_error" },
    );
  }
  const ms = Math.round(performance.now() - started);
  if (!res.ok) {
    let code = "http_" + res.status;
    try {
      const j = (await res.json()) as { error?: unknown };
      if (typeof j.error === "string") code = j.error;
    } catch {
      // keep the HTTP status code
    }
    throw new VoiceError("Prism STT failed (HTTP " + res.status + ")", { status: res.status, code });
  }
  let body: { text?: unknown; duration?: unknown };
  try {
    body = (await res.json()) as typeof body;
  } catch {
    throw new VoiceError("Prism STT returned a non-JSON body", { status: res.status, code: "bad_json" });
  }
  const text = typeof body.text === "string" ? body.text.trim() : "";
  if (!text) throw new VoiceError("Prism STT returned no transcript", { status: res.status, code: "empty_transcript" });
  const out: SttResult = { text, ms };
  if (typeof body.duration === "number" && Number.isFinite(body.duration)) out.durationSec = body.duration;
  return out;
}
