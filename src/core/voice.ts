// Prism voice lane:
//   - TTS: Murf GEN3 -> Fish Audio (s3-pro) -> Cartesia sonic-3 via Prism POST /v1/voice/tts
//   - STT: optional Deepgram Nova-3 via Prism POST /v1/voice/transcribe (automatic fallback to Cartesia ink-whisper)
// Keys are passed in by the caller (env on the server); never bundled client-side.

export const DEFAULT_VOICE_ID = "6c6e47ac-862e-45ed-9c18-4b5882baa605"; // Jocelyn — Receptionist
export const DEFAULT_TTS_MODEL = "sonic-3";
export const DEFAULT_STT_MODEL = "ink-whisper";

export const DEFAULT_MURF_VOICE_ID = "en-US-natalie";
export const DEFAULT_MURF_TTS_MODEL = "GEN3";
export const DEFAULT_FISH_AUDIO_MODEL = "s3-pro";
export const DEFAULT_DEEPGRAM_STT_MODEL = "nova-3";

export type TtsProvider = "cartesia" | "murf" | "fish-audio";
export type SttProvider = "cartesia" | "deepgram";

export function parseTtsProvider(raw?: string): TtsProvider {
  const v = raw?.trim().toLowerCase();
  if (v === "murf") return "murf";
  if (v === "fish-audio" || v === "fish_audio" || v === "fish") return "fish-audio";
  return "cartesia";
}

export function parseSttProvider(raw?: string): SttProvider {
  return raw?.trim().toLowerCase() === "deepgram" ? "deepgram" : "cartesia";
}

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
  ttsProvider?: TtsProvider;
  murfVoiceId?: string;
  murfModel?: string;
  fishAudioVoiceId?: string;
  fishAudioModel?: string;
  fishAudioReferenceId?: string;
  sttProvider?: SttProvider;
  deepgramModel?: string;
  diarize?: boolean;
  fetchImpl?: typeof fetch;
}

function baseOf(cfg: VoiceConfig): string {
  return (cfg.baseUrl ?? "https://prism.auraone.ai").replace(/\/+$/, "");
}

function base64ToBytes(b64: string): Uint8Array {
  const clean = b64.replace(/^data:[^;]+;base64,/, "").trim();
  const binary = atob(clean);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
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
  provider?: TtsProvider;
  fallbackUsed?: boolean;
}

async function ttsCartesia(cfg: VoiceConfig, text: string, fallbackUsed = false): Promise<TtsResult> {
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
  const out: TtsResult = {
    wav: buf,
    mime: res.headers.get("content-type") ?? "audio/wav",
    ms,
    provider: "cartesia",
    ...(fallbackUsed ? { fallbackUsed: true } : {}),
  };
  if (durationSec !== undefined) out.durationSec = durationSec;
  return out;
}

function normalizeServedTtsProvider(raw: unknown, defaultProvider: TtsProvider): TtsProvider {
  if (typeof raw !== "string") return defaultProvider;
  const v = raw.trim().toLowerCase();
  if (v === "murf") return "murf";
  if (v === "fish-audio" || v === "fish_audio" || v === "fish") return "fish-audio";
  if (v === "cartesia") return "cartesia";
  return defaultProvider;
}

async function parsePrismUnifiedTtsResponse(
  res: Response,
  requestedProvider: TtsProvider,
  ms: number,
  fallbackUsed: boolean,
): Promise<TtsResult> {
  const contentType = (res.headers.get("content-type") ?? "audio/wav").toLowerCase();
  let buf: Uint8Array;
  let mime = res.headers.get("content-type") ?? "audio/wav";
  let servedProvider: TtsProvider = requestedProvider;

  if (contentType.includes("application/json")) {
    const payload = (await res.json()) as {
      audio_base64?: unknown;
      encodedAudio?: unknown;
      audio?: unknown;
      content_type?: unknown;
      mime?: unknown;
      provider?: unknown;
    };
    const b64 =
      typeof payload.audio_base64 === "string"
        ? payload.audio_base64
        : typeof payload.encodedAudio === "string"
          ? payload.encodedAudio
          : typeof payload.audio === "string"
            ? payload.audio
            : "";
    if (!b64) {
      throw new VoiceError(`Prism ${requestedProvider} TTS returned no audio payload`, {
        status: res.status,
        code: "empty_audio",
      });
    }
    buf = base64ToBytes(b64);
    if (typeof payload.content_type === "string") mime = payload.content_type;
    else if (typeof payload.mime === "string") mime = payload.mime;
    servedProvider = normalizeServedTtsProvider(payload.provider, requestedProvider);
  } else {
    buf = new Uint8Array(await res.arrayBuffer());
    const providerHdr = res.headers.get("x-prism-voice-provider");
    if (providerHdr) servedProvider = normalizeServedTtsProvider(providerHdr, requestedProvider);
  }

  if (buf.byteLength < 44) {
    throw new VoiceError(`Prism ${requestedProvider} TTS returned an empty body`, {
      status: res.status,
      code: "empty_audio",
    });
  }

  const durationSec = wavDurationSec(buf);
  const usedFallback = fallbackUsed || servedProvider !== requestedProvider;
  const out: TtsResult = {
    wav: buf,
    mime,
    ms,
    provider: servedProvider,
    ...(usedFallback ? { fallbackUsed: true } : {}),
  };
  if (durationSec !== undefined) out.durationSec = durationSec;
  return out;
}

async function ttsMurfViaPrism(cfg: VoiceConfig, text: string): Promise<TtsResult> {
  const fetchImpl = cfg.fetchImpl ?? fetch;
  const started = performance.now();
  let res: Response;
  try {
    res = await fetchImpl(baseOf(cfg) + "/v1/voice/tts", {
      method: "POST",
      headers: {
        "X-Prism-Key": cfg.apiKey,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        provider: "murf",
        text,
        model: cfg.murfModel ?? DEFAULT_MURF_TTS_MODEL,
        voice_id: cfg.murfVoiceId ?? DEFAULT_MURF_VOICE_ID,
        format: "wav",
        sample_rate: 24000,
        language: "en",
        fallback: true,
        fallback_provider: "fish-audio",
        fallback_voices: {
          cartesia: cfg.voiceId ?? DEFAULT_VOICE_ID,
          ...(cfg.fishAudioVoiceId ? { "fish-audio": cfg.fishAudioVoiceId } : {}),
        },
      }),
    });
  } catch (err) {
    throw new VoiceError(
      "could not reach Prism Murf TTS: " + (err instanceof Error ? err.message : String(err)),
      { status: 0, code: "network_error" },
    );
  }
  const ms = Math.round(performance.now() - started);
  if (!res.ok) {
    throw new VoiceError("Prism Murf TTS failed (HTTP " + res.status + ")", {
      status: res.status,
      code: "http_" + res.status,
    });
  }
  return parsePrismUnifiedTtsResponse(res, "murf", ms, false);
}

async function ttsFishAudioViaPrism(
  cfg: VoiceConfig,
  text: string,
  fallbackUsed = false,
): Promise<TtsResult> {
  const fetchImpl = cfg.fetchImpl ?? fetch;
  const started = performance.now();
  const referenceId = cfg.fishAudioReferenceId?.trim() || cfg.fishAudioVoiceId?.trim();
  let res: Response;
  try {
    res = await fetchImpl(baseOf(cfg) + "/v1/voice/tts", {
      method: "POST",
      headers: {
        "X-Prism-Key": cfg.apiKey,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        provider: "fish-audio",
        text,
        model: cfg.fishAudioModel ?? DEFAULT_FISH_AUDIO_MODEL,
        ...(cfg.fishAudioVoiceId?.trim() ? { voice_id: cfg.fishAudioVoiceId.trim() } : {}),
        ...(referenceId ? { reference_id: referenceId } : {}),
        format: "wav",
        sample_rate: 24000,
        language: "en",
        fallback: true,
        fallback_provider: "cartesia",
        fallback_voices: {
          cartesia: cfg.voiceId ?? DEFAULT_VOICE_ID,
        },
      }),
    });
  } catch (err) {
    throw new VoiceError(
      "could not reach Prism Fish Audio TTS: " + (err instanceof Error ? err.message : String(err)),
      { status: 0, code: "network_error" },
    );
  }
  const ms = Math.round(performance.now() - started);
  if (!res.ok) {
    throw new VoiceError("Prism Fish Audio TTS failed (HTTP " + res.status + ")", {
      status: res.status,
      code: "http_" + res.status,
    });
  }
  return parsePrismUnifiedTtsResponse(res, "fish-audio", ms, fallbackUsed);
}

export async function tts(cfg: VoiceConfig, text: string): Promise<TtsResult> {
  if (cfg.ttsProvider === "murf") {
    try {
      return await ttsMurfViaPrism(cfg, text);
    } catch {
      try {
        return await ttsFishAudioViaPrism(cfg, text, true);
      } catch {
        return ttsCartesia(cfg, text, true);
      }
    }
  }
  if (cfg.ttsProvider === "fish-audio") {
    try {
      return await ttsFishAudioViaPrism(cfg, text, false);
    } catch {
      return ttsCartesia(cfg, text, true);
    }
  }
  return ttsCartesia(cfg, text, false);
}

export interface SttUtterance {
  speaker?: string;
  startSec?: number;
  endSec?: number;
  text: string;
}

export interface SttResult {
  text: string;
  ms: number;
  durationSec?: number;
  provider?: SttProvider;
  fallbackUsed?: boolean;
  utterances?: SttUtterance[];
}

function extractTranscriptAndMeta(body: Record<string, unknown>): {
  text: string;
  durationSec?: number;
  provider?: SttProvider;
  utterances?: SttUtterance[];
} {
  let text = "";
  if (typeof body.text === "string" && body.text.trim()) {
    text = body.text.trim();
  } else if (typeof body.transcript === "string" && body.transcript.trim()) {
    text = body.transcript.trim();
  } else {
    const results = body.results as
      | {
          channels?: Array<{ alternatives?: Array<{ transcript?: unknown }> }>;
        }
      | undefined;
    const alt = results?.channels?.[0]?.alternatives?.[0]?.transcript;
    if (typeof alt === "string" && alt.trim()) text = alt.trim();
  }

  let durationSec: number | undefined;
  if (typeof body.duration === "number" && Number.isFinite(body.duration)) {
    durationSec = body.duration;
  } else if (typeof body.duration_seconds === "number" && Number.isFinite(body.duration_seconds)) {
    durationSec = body.duration_seconds;
  } else {
    const meta = body.metadata as { duration?: unknown } | undefined;
    if (typeof meta?.duration === "number" && Number.isFinite(meta.duration)) {
      durationSec = meta.duration;
    }
  }

  const rawUtterances = Array.isArray(body.utterances)
    ? body.utterances
    : Array.isArray((body.results as { utterances?: unknown } | undefined)?.utterances)
      ? ((body.results as { utterances: unknown[] }).utterances)
      : [];

  const utterances: SttUtterance[] = [];
  for (const item of rawUtterances) {
    if (!item || typeof item !== "object") continue;
    const u = item as { speaker?: unknown; start?: unknown; end?: unknown; transcript?: unknown; text?: unknown };
    const line = typeof u.transcript === "string" ? u.transcript.trim() : typeof u.text === "string" ? u.text.trim() : "";
    if (!line) continue;
    utterances.push({
      ...(u.speaker !== undefined && u.speaker !== null ? { speaker: String(u.speaker) } : {}),
      ...(typeof u.start === "number" && Number.isFinite(u.start) ? { startSec: u.start } : {}),
      ...(typeof u.end === "number" && Number.isFinite(u.end) ? { endSec: u.end } : {}),
      text: line,
    });
  }

  const provider: SttProvider | undefined =
    body.provider === "deepgram" ? "deepgram" : body.provider === "cartesia" ? "cartesia" : undefined;

  return {
    text,
    ...(durationSec !== undefined ? { durationSec } : {}),
    ...(provider ? { provider } : {}),
    ...(utterances.length > 0 ? { utterances } : {}),
  };
}

async function sttCartesia(
  cfg: VoiceConfig,
  audio: Uint8Array,
  mime: string,
  filename: string,
  fallbackUsed = false,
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
  const out: SttResult = {
    text,
    ms,
    provider: "cartesia",
    ...(fallbackUsed ? { fallbackUsed: true } : {}),
  };
  if (typeof body.duration === "number" && Number.isFinite(body.duration)) out.durationSec = body.duration;
  return out;
}

async function sttDeepgramViaPrism(
  cfg: VoiceConfig,
  audio: Uint8Array,
  mime: string,
  filename: string,
): Promise<SttResult> {
  const fetchImpl = cfg.fetchImpl ?? fetch;
  const started = performance.now();
  const form = new FormData();
  form.append("file", new Blob([audio as unknown as BlobPart], { type: mime }), filename);
  form.append("provider", "deepgram");
  form.append("model", cfg.deepgramModel ?? DEFAULT_DEEPGRAM_STT_MODEL);
  form.append("language", "en");
  form.append("diarize", String(cfg.diarize ?? true));
  form.append("smart_format", "true");
  form.append("fallback_provider", "cartesia");

  let res: Response;
  try {
    res = await fetchImpl(baseOf(cfg) + "/v1/voice/transcribe", {
      method: "POST",
      headers: { "X-Prism-Key": cfg.apiKey },
      body: form,
    });
  } catch (err) {
    throw new VoiceError(
      "could not reach Prism Deepgram STT: " + (err instanceof Error ? err.message : String(err)),
      { status: 0, code: "network_error" },
    );
  }
  const ms = Math.round(performance.now() - started);
  if (!res.ok) {
    throw new VoiceError("Prism Deepgram STT failed (HTTP " + res.status + ")", {
      status: res.status,
      code: "http_" + res.status,
    });
  }
  let body: Record<string, unknown>;
  try {
    body = (await res.json()) as Record<string, unknown>;
  } catch {
    throw new VoiceError("Prism Deepgram STT returned non-JSON body", { status: res.status, code: "bad_json" });
  }
  const extracted = extractTranscriptAndMeta(body);
  if (!extracted.text) {
    throw new VoiceError("Prism Deepgram STT returned no transcript", {
      status: res.status,
      code: "empty_transcript",
    });
  }
  const servedProvider = extracted.provider ?? "deepgram";
  return {
    text: extracted.text,
    ms,
    provider: servedProvider,
    ...(servedProvider !== "deepgram" ? { fallbackUsed: true } : {}),
    ...(extracted.durationSec !== undefined ? { durationSec: extracted.durationSec } : {}),
    ...(extracted.utterances ? { utterances: extracted.utterances } : {}),
  };
}

export async function stt(
  cfg: VoiceConfig,
  audio: Uint8Array,
  mime = "audio/wav",
  filename = "caller.wav",
): Promise<SttResult> {
  if (cfg.sttProvider === "deepgram") {
    try {
      return await sttDeepgramViaPrism(cfg, audio, mime, filename);
    } catch {
      return sttCartesia(cfg, audio, mime, filename, true);
    }
  }
  return sttCartesia(cfg, audio, mime, filename, false);
}
