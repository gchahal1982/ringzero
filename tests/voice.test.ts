import { describe, expect, it } from "vitest";
import {
  DEFAULT_FISH_AUDIO_MODEL,
  DEFAULT_VOICE_ID,
  parseTtsProvider,
  stt,
  tts,
  VoiceError,
  wavDurationSec,
} from "../src/core/voice.js";

/** Build a valid 24 kHz / 16-bit mono PCM WAV of the given duration. */
export function makeWav(seconds: number, sampleRate = 24000): Uint8Array {
  const dataSize = Math.round(seconds * sampleRate) * 2;
  const buf = new ArrayBuffer(44 + dataSize);
  const dv = new DataView(buf);
  const w = (off: number, s: string) => { for (let i = 0; i < s.length; i++) dv.setUint8(off + i, s.charCodeAt(i)); };
  w(0, "RIFF");
  dv.setUint32(4, 36 + dataSize, true);
  w(8, "WAVE");
  w(12, "fmt ");
  dv.setUint32(16, 16, true);
  dv.setUint16(20, 1, true);
  dv.setUint16(22, 1, true);
  dv.setUint32(24, sampleRate, true);
  dv.setUint32(28, sampleRate * 2, true);
  dv.setUint16(32, 2, true);
  dv.setUint16(34, 16, true);
  w(36, "data");
  dv.setUint32(40, dataSize, true);
  return new Uint8Array(buf);
}

/** Streaming-style WAV: RIFF/data sizes 0xFFFFFFFF (as Cartesia/Lavf sends), with a LIST chunk before data. */
function makeStreamingWav(seconds: number, sampleRate = 24000): Uint8Array {
  const pcm = Math.round(seconds * sampleRate) * 2;
  const buf = new ArrayBuffer(64 + pcm);
  const dv = new DataView(buf);
  const bytes = new Uint8Array(buf);
  const w = (off: number, s: string) => {
    for (let i = 0; i < s.length; i++) bytes[off + i] = s.charCodeAt(i);
  };
  w(0, "RIFF");
  dv.setUint32(4, 0xffffffff, true);
  w(8, "WAVE");
  w(12, "fmt ");
  dv.setUint32(16, 16, true);
  dv.setUint16(20, 1, true);
  dv.setUint16(22, 1, true);
  dv.setUint32(24, sampleRate, true);
  dv.setUint32(28, sampleRate * 2, true);
  dv.setUint16(32, 2, true);
  dv.setUint16(34, 16, true);
  w(36, "LIST");
  dv.setUint32(40, 12, true);
  w(44, "INFOISFT");
  w(56, "data");
  dv.setUint32(60, 0xffffffff, true);
  return bytes;
}

describe("voice: wavDurationSec", () => {
  it("computes duration from the WAV header", () => {
    expect(wavDurationSec(makeWav(1.5))).toBe(1.5);
    expect(wavDurationSec(new Uint8Array([1, 2, 3]))).toBeUndefined();
    expect(wavDurationSec(new Uint8Array(60))).toBeUndefined();
  });

  it("handles streaming WAV headers with 0xFFFFFFFF sizes and a LIST chunk", () => {
    expect(wavDurationSec(makeStreamingWav(2.5))).toBe(2.5);
    expect(wavDurationSec(makeStreamingWav(0.5))).toBe(0.5);
  });
});

describe("voice: tts", () => {
  it("calls the Prism Cartesia tts/bytes lane with sonic-3 and returns WAV + duration", async () => {
    const wav = makeWav(1.5);
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ url: String(input), init: init ?? {} });
      return new Response(wav as unknown as BodyInit, { status: 200, headers: { "content-type": "audio/wav" } });
    }) as typeof fetch;

    const res = await tts({ apiKey: "prism-test", fetchImpl }, "Yes, we can come today.");
    expect(calls[0]!.url).toBe("https://prism.auraone.ai/v1/voice/cartesia/tts/bytes");
    const headers = calls[0]!.init.headers as Record<string, string>;
    expect(headers["X-Prism-Key"]).toBe("prism-test");
    const body = JSON.parse(String(calls[0]!.init.body)) as {
      model_id: string;
      transcript: string;
      voice: { mode: string; id: string };
      output_format: { container: string; sample_rate: number; encoding: string };
    };
    expect(body.model_id).toBe("sonic-3");
    expect(body.transcript).toBe("Yes, we can come today.");
    expect(body.voice).toEqual({ mode: "id", id: DEFAULT_VOICE_ID });
    expect(body.output_format).toEqual({ container: "wav", sample_rate: 24000, encoding: "pcm_s16le" });
    expect(res.wav.byteLength).toBe(wav.byteLength);
    expect(res.mime).toBe("audio/wav");
    expect(res.durationSec).toBe(1.5);
  });

  it("throws VoiceError on a provider failure", async () => {
    const fetchImpl = (async () => new Response(JSON.stringify({ error: "outcome_unknown" }), { status: 409 })) as typeof fetch;
    await expect(tts({ apiKey: "prism-test", fetchImpl }, "hi")).rejects.toBeInstanceOf(VoiceError);
  });
});

describe("voice: stt", () => {
  it("uploads multipart audio to the Prism Cartesia stt lane and returns text", async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ url: String(input), init: init ?? {} });
      return new Response(JSON.stringify({ type: "transcript", text: "My AC is out, can someone come today?", duration: 2.1 }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;

    const res = await stt({ apiKey: "prism-test", fetchImpl }, makeWav(1), "audio/wav", "caller.wav");
    expect(calls[0]!.url).toBe("https://prism.auraone.ai/v1/voice/cartesia/stt");
    const headers = calls[0]!.init.headers as Record<string, string>;
    expect(headers["X-Prism-Key"]).toBe("prism-test");
    const form = calls[0]!.init.body as FormData;
    expect(form.get("model")).toBe("ink-whisper");
    expect(form.get("language")).toBe("en");
    expect(form.get("file")).toBeTruthy();
    expect(res.text).toBe("My AC is out, can someone come today?");
    expect(res.durationSec).toBe(2.1);
  });

  it("throws VoiceError when STT returns no text", async () => {
    const fetchImpl = (async () => new Response(JSON.stringify({ text: "" }), { status: 200 })) as typeof fetch;
    await expect(stt({ apiKey: "prism-test", fetchImpl }, makeWav(1))).rejects.toMatchObject({ code: "empty_transcript" });
  });

  it("routes TTS_PROVIDER=murf through Prism POST /v1/voice/tts (GEN3) and falls back cleanly to Cartesia sonic-3 on error", async () => {
    const wav = makeWav(1.0);
    const urls: string[] = [];
    const murfFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      urls.push(String(input));
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      expect(body.provider).toBe("murf");
      expect(body.model).toBe("GEN3");
      return new Response(wav as unknown as BodyInit, {
        status: 200,
        headers: { "content-type": "audio/wav" },
      });
    }) as typeof fetch;

    const okRes = await tts({ apiKey: "prism-test", ttsProvider: "murf", fetchImpl: murfFetch }, "Booking confirmed.");
    expect(urls).toEqual(["https://prism.auraone.ai/v1/voice/tts"]);
    expect(okRes.provider).toBe("murf");
    expect(okRes.fallbackUsed).toBeUndefined();

    // Waterfall step 1 -> 2: Murf 503 falls back to Fish Audio (s3-pro) first!
    const fishFallbackBodies: Array<Record<string, unknown>> = [];
    const murfToFishFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      fishFallbackBodies.push(body);
      if (url.endsWith("/v1/voice/tts") && body.provider === "murf") {
        return new Response(JSON.stringify({ error: "murf_cutoff_reached" }), { status: 503 });
      }
      return new Response(wav as unknown as BodyInit, {
        status: 200,
        headers: { "content-type": "audio/wav", "x-prism-voice-provider": "fish-audio" },
      });
    }) as typeof fetch;

    const fishFbRes = await tts(
      { apiKey: "prism-test", ttsProvider: "murf", fetchImpl: murfToFishFetch },
      "Booking confirmed.",
    );
    expect(fishFallbackBodies.map((b) => b.provider)).toEqual(["murf", "fish-audio"]);
    expect(fishFallbackBodies[1]!.model).toBe(DEFAULT_FISH_AUDIO_MODEL);
    expect(fishFbRes.provider).toBe("fish-audio");
    expect(fishFbRes.fallbackUsed).toBe(true);

    // Waterfall step 1 -> 2 -> 3: When both Murf and Fish Audio fail, fall back to Cartesia sonic-3 automatically
    const fallbackCalls: Array<{ url: string; provider?: unknown }> = [];
    const fallbackFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      fallbackCalls.push({ url, ...(body.provider ? { provider: body.provider } : {}) });
      if (url.endsWith("/v1/voice/tts")) {
        return new Response(JSON.stringify({ error: "upstream_unavailable" }), { status: 503 });
      }
      return new Response(wav as unknown as BodyInit, {
        status: 200,
        headers: { "content-type": "audio/wav" },
      });
    }) as typeof fetch;

    const fbRes = await tts({ apiKey: "prism-test", ttsProvider: "murf", fetchImpl: fallbackFetch }, "Booking confirmed.");
    expect(fallbackCalls).toEqual([
      { url: "https://prism.auraone.ai/v1/voice/tts", provider: "murf" },
      { url: "https://prism.auraone.ai/v1/voice/tts", provider: "fish-audio" },
      { url: "https://prism.auraone.ai/v1/voice/cartesia/tts/bytes" },
    ]);
    expect(fbRes.provider).toBe("cartesia");
    expect(fbRes.fallbackUsed).toBe(true);

    // Explicit fish-audio provider with s3-pro and Cartesia fallback
    expect(parseTtsProvider("fish-audio")).toBe("fish-audio");
    expect(parseTtsProvider("fish_audio")).toBe("fish-audio");
    const directFishBodies: Array<Record<string, unknown>> = [];
    const directFishFetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      directFishBodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
      return new Response(wav as unknown as BodyInit, {
        status: 200,
        headers: { "content-type": "audio/wav", "x-prism-voice-provider": "fish-audio" },
      });
    }) as typeof fetch;
    const directFish = await tts(
      {
        apiKey: "prism-test",
        ttsProvider: "fish-audio",
        fishAudioReferenceId: "ref_fish_01",
        fetchImpl: directFishFetch,
      },
      "Fish Audio primary.",
    );
    expect(directFish.provider).toBe("fish-audio");
    expect(directFish.fallbackUsed).toBeUndefined();
    expect(directFishBodies[0]).toMatchObject({
      provider: "fish-audio",
      model: "s3-pro",
      reference_id: "ref_fish_01",
      fallback: true,
    });
  });

  it("routes STT_PROVIDER=deepgram through Prism POST /v1/voice/transcribe (nova-3) and falls back cleanly to Cartesia ink-whisper", async () => {
    const urls: string[] = [];
    const dgFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      urls.push(String(input));
      const form = init?.body as FormData;
      expect(form.get("provider")).toBe("deepgram");
      expect(form.get("model")).toBe("nova-3");
      expect(form.get("diarize")).toBe("true");
      return new Response(
        JSON.stringify({
          provider: "deepgram",
          text: "Need a plumber at 3 PM.",
          duration: 1.8,
          utterances: [{ speaker: "0", start: 0, end: 1.8, text: "Need a plumber at 3 PM." }],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as typeof fetch;

    const dgRes = await stt({ apiKey: "prism-test", sttProvider: "deepgram", fetchImpl: dgFetch }, makeWav(1));
    expect(urls).toEqual(["https://prism.auraone.ai/v1/voice/transcribe"]);
    expect(dgRes.provider).toBe("deepgram");
    expect(dgRes.text).toBe("Need a plumber at 3 PM.");
    expect(dgRes.utterances).toHaveLength(1);

    // When Prism Deepgram fails closed (e.g. 503 awaiting key), automatically fall back to Cartesia ink-whisper
    const fbUrls: string[] = [];
    const fbFetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      fbUrls.push(url);
      if (url.endsWith("/v1/voice/transcribe")) {
        return new Response(JSON.stringify({ error: "deepgram_not_configured" }), { status: 503 });
      }
      return new Response(JSON.stringify({ text: "Fallback transcript from Cartesia", duration: 1.4 }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;

    const fbRes = await stt({ apiKey: "prism-test", sttProvider: "deepgram", fetchImpl: fbFetch }, makeWav(1));
    expect(fbUrls).toEqual([
      "https://prism.auraone.ai/v1/voice/transcribe",
      "https://prism.auraone.ai/v1/voice/cartesia/stt",
    ]);
    expect(fbRes.provider).toBe("cartesia");
    expect(fbRes.fallbackUsed).toBe(true);
    expect(fbRes.text).toBe("Fallback transcript from Cartesia");
  });
});
