import { describe, expect, it } from "vitest";
import { DEFAULT_VOICE_ID, stt, tts, VoiceError, wavDurationSec } from "../src/core/voice.js";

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
});
