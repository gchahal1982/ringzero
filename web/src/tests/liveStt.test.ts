import { describe, expect, it } from "vitest";
import {
  computeRms,
  encodeWavPcm16,
  int16FromFloat32,
  normalizeTranscript,
  VadDetector,
} from "../lib/liveStt";

describe("helpers: rms / int16 / wav / normalize", () => {
  it("computes RMS and clamps int16 samples", () => {
    expect(computeRms(new Float32Array([]))).toBe(0);
    expect(computeRms(new Float32Array([0.5, -0.5, 0.5, -0.5]))).toBeCloseTo(0.5, 6);
    const pcm = int16FromFloat32(new Float32Array([0, 1, -1, 2, -2, 0.5]));
    expect(Array.from(pcm)).toEqual([0, 32767, -32768, 32767, -32768, 16384]);
  });

  it("encodes a valid 16-bit mono WAV header and samples", () => {
    const chunks = [new Int16Array([1, -1, 2, -2]), new Int16Array([3])];
    const wav = encodeWavPcm16(chunks, 16000);
    expect(wav.byteLength).toBe(44 + 10);
    const ascii = (b: Uint8Array, s: number, e: number): string => {
      let out = "";
      for (let i = s; i < e; i++) out += String.fromCharCode(b[i] ?? 0);
      return out;
    };
    expect(ascii(wav, 0, 4)).toBe("RIFF");
    expect(ascii(wav, 8, 12)).toBe("WAVE");
    const dv = new DataView(wav.buffer);
    expect(dv.getUint32(24, true)).toBe(16000);
    expect(dv.getUint16(22, true)).toBe(1);
    expect(dv.getUint16(34, true)).toBe(16);
    expect(dv.getUint32(40, true)).toBe(10);
    expect(dv.getInt16(44, true)).toBe(1);
    expect(dv.getInt16(46, true)).toBe(-1);
    expect(dv.getInt16(52, true)).toBe(3);
  });

  it("normalizes only the assembled transcript (collapses whitespace, trims ends)", () => {
    // Cartesia chunks like " My" + " AC's out" join raw; normalize runs once at the end.
    expect(normalizeTranscript(" My" + " AC's out" + ", can someone come today" + "?")).toBe("My AC's out, can someone come today?");
    expect(normalizeTranscript("  hello   world \n")).toBe("hello world");
  });
});

describe("VadDetector: ends the turn on silence", () => {
  const frame = 32; // ms per RMS window

  it("calibrates, detects speech onset, then ends after ~silenceMs of quiet", () => {
    const vad = new VadDetector({ calibrateMs: 250, onsetFrames: 2, silenceMs: 850 });
    let now = 1000;
    const events: string[] = [];
    let speechStoppedAt = 0;
    // 300ms of quiet calibration
    for (let i = 0; i < 10; i++) events.push(String(vad.push(0.001, (now += frame))));
    // 600ms of speech
    for (let i = 0; i < 19; i++) {
      events.push(String(vad.push(0.08, (now += frame))));
      speechStoppedAt = now;
    }
    expect(events).toContain("start");
    expect(vad.current).toBe("speaking");
    // quiet from here; should not end before silenceMs has elapsed
    let endedAt = 0;
    for (let i = 0; i < 60 && !endedAt; i++) {
      const ev = vad.push(0.001, (now += frame));
      if (ev === "end") endedAt = now;
    }
    expect(endedAt).toBeGreaterThan(0);
    expect(endedAt - speechStoppedAt).toBeGreaterThanOrEqual(850);
    expect(endedAt - speechStoppedAt).toBeLessThan(850 + 2 * frame);
    expect(vad.lastSpeechAt).toBe(speechStoppedAt);
    expect(vad.current).toBe("done");
    // terminal: no further events
    expect(vad.push(0.5, (now += frame))).toBeNull();
  });

  it("does not trigger on quiet noise (below adaptive threshold)", () => {
    const vad = new VadDetector({ calibrateMs: 250, noSpeechMs: 3000 });
    let now = 0;
    let events = 0;
    for (let i = 0; i < 200 && vad.current !== "done"; i++) {
      const ev = vad.push(0.002 + (i % 3) * 0.0005, (now += frame));
      if (ev) events++;
    }
    expect(vad.current).toBe("done");
    expect(events).toBe(1); // only nospeech fired — quiet noise never started a turn
  });

  it("gives up with nospeech when the caller says nothing", () => {
    const vad = new VadDetector({ calibrateMs: 250, noSpeechMs: 2000 });
    let now = 0;
    let event = null as string | null;
    for (let i = 0; i < 200 && !event; i++) event = vad.push(0.001, (now += frame));
    expect(event).toBe("nospeech");
    expect(vad.current).toBe("done");
  });

  it("caps a monologue at maxUtteranceMs with maxlen", () => {
    const vad = new VadDetector({ calibrateMs: 250, maxUtteranceMs: 1500 });
    let now = 0;
    let event = null as string | null;
    for (let i = 0; i < 200 && event !== "maxlen"; i++) {
      const ev = vad.push(0.08, (now += frame));
      if (ev === "start" || ev === "maxlen") event = ev;
    }
    expect(event).toBe("maxlen");
  });

  it("noteSpeech starts the turn when STT text arrives before VAD onset", () => {
    const vad = new VadDetector({ calibrateMs: 0, silenceMs: 100 });
    vad.push(0.001, 0); // first frame finishes calibration
    expect(vad.current).toBe("waiting");
    expect(vad.noteSpeech(500)).toBe("start");
    expect(vad.current).toBe("speaking");
    expect(vad.lastSpeechAt).toBe(500);
    expect(vad.noteSpeech(600)).toBeNull();
  });
});
