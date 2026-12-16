// Live voice capture -> end-of-speech detection -> streaming transcript.
//
// Pipeline (browser only; the mic never leaves the device except as audio to the STT lane):
//   getUserMedia -> AudioContext (16 kHz) -> AudioWorklet/ScriptProcessor -> Int16 PCM frames
//     |- VadDetector (RMS energy) -> speech start + the silence that ends the turn
//     |- Cartesia STT WebSocket (ink-2, short-lived access token from /api/stt/token)
//     |     <- transcript chunks (is_final: true) streamed while the caller talks
//     |- PCM kept in memory for the batch fallback (/api/stt, ink-whisper) if the socket fails
//
// When the caller pauses for ~850 ms the session sends "finalize", collects the last transcript
// chunk, and calls onAutoSubmit({ transcript, sttMs, speechEndAt }). There is no Stop button.

import { ApiCallError, fetchSttToken, postStt } from "../api";
import type { ApiError } from "../types";

export const CARTESIA_STT_WS = "wss://api.cartesia.ai/stt/websocket";

export interface VadOptions {
  calibrateMs?: number;
  onsetFrames?: number;
  silenceMs?: number;
  noSpeechMs?: number;
  maxUtteranceMs?: number;
  minThreshold?: number;
  maxThreshold?: number;
}

export type VadEvent = "start" | "end" | "nospeech" | "maxlen" | null;

type VadState = "calibrating" | "waiting" | "speaking" | "done";

/**
 * Energy-based voice-activity detector over RMS levels (0..1).
 * calibrating -> waiting -> speaking -> done.
 *  - calibrating: learns the noise floor for calibrateMs
 *  - waiting:     speech onset = onsetFrames consecutive levels >= threshold; gives up after
 *                 noSpeechMs with no speech ("nospeech")
 *  - speaking:    silence = silenceMs without a level >= threshold * 0.6 ("end");
 *                 hard cap maxUtteranceMs ("maxlen")
 *  - done:        terminal
 */
export class VadDetector {
  private readonly calibrateMs: number;
  private readonly onsetFrames: number;
  private readonly silenceMs: number;
  private readonly noSpeechMs: number;
  private readonly maxUtteranceMs: number;
  private readonly minThreshold: number;
  private readonly maxThreshold: number;

  private state: VadState = "calibrating";
  private t0: number | null = null;
  private levels: number[] = [];
  private threshold: number;
  private onset = 0;
  private speechStart = 0;
  /** Time of the last frame that counted as speech (performance.now() clock). */
  public lastSpeechAt = 0;
  public thresholdValue = 0;

  constructor(opts: VadOptions = {}) {
    this.calibrateMs = opts.calibrateMs ?? 250;
    this.onsetFrames = opts.onsetFrames ?? 2;
    this.silenceMs = opts.silenceMs ?? 850;
    this.noSpeechMs = opts.noSpeechMs ?? 8000;
    this.maxUtteranceMs = opts.maxUtteranceMs ?? 15000;
    this.minThreshold = opts.minThreshold ?? 0.012;
    this.maxThreshold = opts.maxThreshold ?? 0.05;
    this.threshold = this.minThreshold;
    this.thresholdValue = this.threshold;
  }

  get current(): VadState {
    return this.state;
  }

  private calibrate(): void {
    const sorted = [...this.levels].sort((a, b) => a - b);
    const take = Math.max(1, Math.floor(sorted.length / 2));
    let sum = 0;
    for (let i = 0; i < take; i++) sum += sorted[i] ?? 0;
    const noiseFloor = sum / take;
    const t = noiseFloor * 3 + 0.004;
    this.threshold = Math.min(this.maxThreshold, Math.max(this.minThreshold, t));
    this.thresholdValue = this.threshold;
  }

  /** Feed one RMS level (0..1) sampled at nowMs (performance.now() clock). */
  push(level: number, nowMs: number): VadEvent {
    if (this.t0 === null) this.t0 = nowMs;
    const elapsed = nowMs - this.t0;

    if (this.state === "calibrating") {
      this.levels.push(level);
      if (elapsed < this.calibrateMs) return null;
      this.calibrate();
      this.state = "waiting";
    }

    if (this.state === "waiting") {
      if (level >= this.threshold) {
        this.onset++;
        if (this.onset >= this.onsetFrames) {
          this.state = "speaking";
          this.speechStart = nowMs;
          this.lastSpeechAt = nowMs;
          return "start";
        }
      } else {
        this.onset = 0;
      }
      if (elapsed >= this.noSpeechMs) {
        this.state = "done";
        return "nospeech";
      }
      return null;
    }

    if (this.state === "speaking") {
      if (level >= this.threshold * 0.6) this.lastSpeechAt = nowMs;
      if (nowMs - this.lastSpeechAt >= this.silenceMs) {
        this.state = "done";
        return "end";
      }
      if (nowMs - this.speechStart >= this.maxUtteranceMs) {
        this.state = "done";
        return "maxlen";
      }
      return null;
    }
    return null;
  }

  /** The STT stream delivered text while VAD was still waiting (quiet voice): start the turn. */
  noteSpeech(nowMs: number): VadEvent {
    if (this.state !== "waiting") return null;
    this.state = "speaking";
    this.speechStart = nowMs;
    this.lastSpeechAt = nowMs;
    return "start";
  }
}

/** RMS of a float PCM frame (0..1). */
export function computeRms(frame: Float32Array): number {
  let sum = 0;
  for (let i = 0; i < frame.length; i++) {
    const v = frame[i] ?? 0;
    sum += v * v;
  }
  return frame.length > 0 ? Math.sqrt(sum / frame.length) : 0;
}

/** Clamp float samples (-1..1) to int16 PCM. */
export function int16FromFloat32(frame: Float32Array): Int16Array {
  const out = new Int16Array(frame.length);
  for (let i = 0; i < frame.length; i++) {
    const s = Math.max(-1, Math.min(1, frame[i] ?? 0));
    out[i] = s < 0 ? Math.round(s * 0x8000) : Math.round(s * 0x7fff);
  }
  return out;
}

/** Assemble 16-bit mono PCM chunks into a WAV file. */
export function encodeWavPcm16(chunks: Int16Array[], sampleRate: number): Uint8Array {
  let dataBytes = 0;
  for (const c of chunks) dataBytes += c.length * 2;
  const out = new Uint8Array(44 + dataBytes);
  const dv = new DataView(out.buffer);
  const w = (off: number, s: string): void => {
    for (let i = 0; i < s.length; i++) out[off + i] = s.charCodeAt(i);
  };
  w(0, "RIFF");
  dv.setUint32(4, 36 + dataBytes, true);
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
  dv.setUint32(40, dataBytes, true);
  let off = 44;
  for (const c of chunks) {
    for (let i = 0; i < c.length; i++) {
      dv.setInt16(off, c[i] ?? 0, true);
      off += 2;
    }
  }
  return out;
}

/** Collapse whitespace and trim - applied ONCE to the assembled transcript, never per chunk. */
export function normalizeTranscript(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

export interface AutoSubmitResult {
  transcript: string;
  /** stream: finalize -> last transcript chunk (ms). batch: full /api/stt call (ms). */
  sttMs: number;
  /** performance.now() of the caller's last speech frame (the TTFF clock starts here). */
  speechEndAt: number;
}

export interface LiveSttCallbacks {
  /** Live transcript so far while the caller speaks (may be partial). */
  onText: (text: string) => void;
  /** Fired once when the caller pauses and the transcript is final. */
  onAutoSubmit: (result: AutoSubmitResult) => void;
  /** No speech was detected for noSpeechMs after Talk. */
  onNoSpeech?: () => void;
  onError?: (err: ApiError) => void;
  /** "stream" = live WebSocket partials; "batch" = fallback (/api/stt after pause). */
  onMode?: (mode: "stream" | "batch") => void;
  /** Live input level 0..1. */
  onLevel?: (level: number) => void;
}

const WORKLET_SOURCE = [
  "class RzCapture extends AudioWorkletProcessor {",
  "  constructor() { super(); this.buf = new Float32Array(512); this.len = 0; }",
  "  process(inputs) {",
  "    const ch = inputs[0] && inputs[0][0];",
  "    if (ch && ch.length > 0) {",
  "      for (let i = 0; i < ch.length; i++) {",
  "        this.buf[this.len++] = ch[i];",
  "        if (this.len >= this.buf.length) {",
  "          this.port.postMessage(this.buf.slice(0));",
  "          this.len = 0;",
  "        }",
  "      }",
  "    }",
  "    return true;",
  "  }",
  "}",
  "registerProcessor('rz-capture', RzCapture);",
].join("\n");

function errToApiError(err: unknown): ApiError {
  if (err instanceof ApiCallError) return err.info;
  return { error: "stt_failed", message: err instanceof Error ? err.message : String(err) };
}

/**
 * One Talk session: starts the mic, streams PCM to Cartesia STT, tracks voice activity,
 * and auto-submits when the caller stops talking. Create a new session for every Talk press.
 */
export class LiveSttSession {
  private readonly cb: LiveSttCallbacks;
  private readonly vad = new VadDetector();

  private stream: MediaStream | null = null;
  private ctx: AudioContext | null = null;
  private source: MediaStreamAudioSourceNode | null = null;
  private worklet: AudioWorkletNode | null = null;
  private proc: ScriptProcessorNode | null = null;
  private ws: WebSocket | null = null;

  private finalText = "";
  private partialTail = "";
  private preopen: ArrayBuffer[] = [];
  private flushQueue: Uint8Array[] = [];
  private flushQueuedBytes = 0;
  private wsReady = false;
  private wsFailed = false;
  private mode: "stream" | "batch" = "stream";
  private modeNotified: "stream" | "batch" | null = null;
  private stopped = false;
  private finalizing = false;
  private flushWaiters: Array<() => void> = [];
  private pcmChunks: Int16Array[] = [];
  private sampleRate = 16000;

  constructor(cb: LiveSttCallbacks) {
    this.cb = cb;
  }

  get active(): boolean {
    return !this.stopped;
  }

  async start(): Promise<void> {
    if (typeof navigator === "undefined" || !navigator.mediaDevices?.getUserMedia) {
      this.cb.onError?.({
        error: "mic_unavailable",
        message: "Microphone is not available here — type the caller's words below.",
      });
      return;
    }
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, channelCount: 1 },
      });
    } catch {
      this.cb.onError?.({
        error: "mic_unavailable",
        message: "Microphone permission was denied or unavailable — type the caller's words below.",
      });
      return;
    }
    this.stream = stream;
    if (this.stopped) {
      this.teardown();
      return;
    }

    let ctx: AudioContext;
    try {
      ctx = new AudioContext({ sampleRate: 16000 });
    } catch {
      ctx = new AudioContext();
    }
    this.ctx = ctx;
    this.sampleRate = ctx.sampleRate;
    try {
      if (ctx.state === "suspended") await ctx.resume();
    } catch {
      // ignore - capture still works once the context is allowed to run
    }

    // The STT socket connects in parallel; captured PCM is buffered until it opens.
    void this.connectStream();

    let captured = false;
    if (typeof AudioWorkletNode !== "undefined" && ctx.audioWorklet) {
      try {
        const url = URL.createObjectURL(new Blob([WORKLET_SOURCE], { type: "application/javascript" }));
        try {
          await ctx.audioWorklet.addModule(url);
        } finally {
          URL.revokeObjectURL(url);
        }
        const node = new AudioWorkletNode(ctx, "rz-capture");
        const source = ctx.createMediaStreamSource(stream);
        node.port.onmessage = (ev: MessageEvent) => this.onFrame(ev.data as Float32Array, performance.now());
        const silent = ctx.createGain();
        silent.gain.value = 0;
        source.connect(node);
        node.connect(silent);
        silent.connect(ctx.destination);
        this.source = source;
        this.worklet = node;
        captured = true;
      } catch {
        captured = false;
      }
    }
    if (!captured) {
      const proc = ctx.createScriptProcessor(2048, 1, 1);
      proc.onaudioprocess = (ev: AudioProcessingEvent) => {
        const data = ev.inputBuffer.getChannelData(0);
        this.onFrame(new Float32Array(data), performance.now());
      };
      const source = ctx.createMediaStreamSource(stream);
      const silent = ctx.createGain();
      silent.gain.value = 0;
      source.connect(proc);
      proc.connect(silent);
      silent.connect(ctx.destination);
      this.source = source;
      this.proc = proc;
    }
  }

  cancel(): void {
    this.teardown();
  }

  private setMode(m: "stream" | "batch"): void {
    this.mode = m;
    if (this.modeNotified !== m) {
      this.modeNotified = m;
      this.cb.onMode?.(m);
    }
  }

  private useBatch(): void {
    this.wsFailed = true;
    this.preopen = [];
    this.setMode("batch");
  }

  private async connectStream(): Promise<void> {
    let token: Awaited<ReturnType<typeof fetchSttToken>>;
    try {
      token = await fetchSttToken();
    } catch {
      if (!this.stopped) this.useBatch();
      return;
    }
    if (this.stopped || this.finalizing) return;
    const params = new URLSearchParams({
      model: token.model || "ink-2",
      encoding: "pcm_s16le",
      sample_rate: String(this.sampleRate),
      cartesia_version: token.cartesiaVersion || "2026-08-14",
      access_token: token.token,
    });
    let ws: WebSocket;
    try {
      ws = new WebSocket(CARTESIA_STT_WS + "?" + params.toString());
    } catch {
      this.useBatch();
      return;
    }
    this.ws = ws;
    ws.binaryType = "arraybuffer";
    ws.onopen = () => {
      if (this.stopped) {
        try {
          ws.close();
        } catch {
          // ignore
        }
        return;
      }
      this.wsReady = true;
      for (const b of this.preopen) {
        try {
          ws.send(b);
        } catch {
          // ignore
        }
      }
      this.preopen = [];
      this.setMode("stream");
    };
    ws.onmessage = (ev: MessageEvent) => this.onWsMessage(ev);
    ws.onerror = () => {
      if (!this.wsReady) this.useBatch();
    };
    ws.onclose = () => {
      if (this.finalizing) this.resolveFlush();
    };
  }

  private onWsMessage(ev: MessageEvent): void {
    if (typeof ev.data !== "string") return;
    let msg: { type?: unknown; is_final?: unknown; text?: unknown };
    try {
      msg = JSON.parse(ev.data) as typeof msg;
    } catch {
      return;
    }
    if (!msg || typeof msg !== "object") return;
    if (msg.type === "transcript") {
      const text = typeof msg.text === "string" ? msg.text : "";
      if (msg.is_final === true) {
        this.finalText += text;
        this.partialTail = "";
      } else if (text.length > 0) {
        this.partialTail = text;
      }
      if (this.finalText.length > 0 || this.partialTail.length > 0) {
        const now = performance.now();
        if (this.vad.current === "waiting") this.vad.noteSpeech(now);
        const live = normalizeTranscript(this.finalText + this.partialTail);
        if (live.length > 0 && !this.finalizing) this.cb.onText(live);
      }
    } else if (msg.type === "flush_done") {
      this.resolveFlush();
    }
  }

  private onFrame(frame: Float32Array, nowMs: number): void {
    if (this.stopped || this.finalizing) return;
    const rms = computeRms(frame);
    this.cb.onLevel?.(rms);
    const pcm = int16FromFloat32(frame);
    this.pcmChunks.push(pcm);
    if (this.mode === "stream" && !this.wsFailed) this.queuePcm(pcm);

    const ev = this.vad.push(rms, nowMs);
    this.handleVadEvent(ev, nowMs);
  }

  private handleVadEvent(ev: VadEvent, nowMs: number): void {
    if (ev === "nospeech") {
      this.teardown();
      this.cb.onNoSpeech?.();
      return;
    }
    if (ev === "end") {
      void this.finishUtterance(this.vad.lastSpeechAt || nowMs);
    } else if (ev === "maxlen") {
      void this.finishUtterance(nowMs);
    }
  }

  private queuePcm(pcm: Int16Array): void {
    const ws = this.ws;
    if (ws && this.wsReady && ws.readyState === WebSocket.OPEN) {
      this.flushQueue.push(new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength));
      this.flushQueuedBytes += pcm.byteLength;
      if (this.flushQueuedBytes >= 3200) this.flushWsAudio(); // ~100 ms @ 16 kHz mono s16le
    } else if (!this.wsFailed) {
      const copy = new Uint8Array(pcm.byteLength);
      copy.set(new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength));
      this.preopen.push(copy.buffer);
    }
  }

  private flushWsAudio(): void {
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN || this.flushQueue.length === 0) return;
    let total = 0;
    for (const c of this.flushQueue) total += c.byteLength;
    const merged = new Uint8Array(total);
    let off = 0;
    for (const c of this.flushQueue) {
      merged.set(c, off);
      off += c.byteLength;
    }
    this.flushQueue = [];
    this.flushQueuedBytes = 0;
    try {
      ws.send(merged);
    } catch {
      // ignore
    }
  }

  private resolveFlush(): void {
    const waiters = this.flushWaiters.splice(0);
    for (const w of waiters) w();
  }

  private waitFlush(timeoutMs: number): Promise<void> {
    return new Promise((resolve) => {
      let done = false;
      const finish = (): void => {
        if (done) return;
        done = true;
        resolve();
      };
      this.flushWaiters.push(finish);
      setTimeout(finish, timeoutMs);
    });
  }

  private async batchTranscribe(): Promise<{ text: string; sttMs: number }> {
    const wav = encodeWavPcm16(this.pcmChunks, this.sampleRate);
    const blob = new Blob([wav as unknown as BlobPart], { type: "audio/wav" });
    const r = await postStt(blob);
    return { text: r.text, sttMs: r.sttMs };
  }

  private async finishUtterance(speechEndAt: number): Promise<void> {
    if (this.finalizing || this.stopped) return;
    this.finalizing = true;
    const stopAt = performance.now();
    const speechEnd = Math.min(speechEndAt || stopAt, stopAt);

    let transcript = "";
    let sttMs = 0;

    const ws = this.ws;
    if (this.mode === "stream" && ws && ws.readyState === WebSocket.OPEN) {
      try {
        this.flushWsAudio();
        ws.send("finalize");
      } catch {
        // ignore
      }
      await this.waitFlush(900);
      transcript = normalizeTranscript(this.finalText + this.partialTail);
      sttMs = Math.round(performance.now() - stopAt);
    }

    if (!transcript) {
      try {
        const r = await this.batchTranscribe();
        transcript = normalizeTranscript(r.text);
        sttMs = r.sttMs;
        this.setMode("batch");
      } catch (err) {
        this.teardown();
        this.cb.onError?.(errToApiError(err));
        return;
      }
    }

    if (this.stopped) return;
    this.teardown();
    if (transcript.length === 0) {
      this.cb.onNoSpeech?.();
      return;
    }
    this.cb.onAutoSubmit({ transcript, sttMs, speechEndAt: speechEnd });
  }

  private teardown(): void {
    this.stopped = true;
    const ws = this.ws;
    this.ws = null;
    if (ws) {
      try {
        ws.close();
      } catch {
        // ignore
      }
    }
    try {
      this.source?.disconnect();
    } catch {
      // ignore
    }
    try {
      this.worklet?.disconnect();
    } catch {
      // ignore
    }
    try {
      this.proc?.disconnect();
    } catch {
      // ignore
    }
    if (this.stream) {
      try {
        for (const t of this.stream.getTracks()) t.stop();
      } catch {
        // ignore
      }
    }
    this.stream = null;
    if (this.ctx) {
      try {
        void this.ctx.close();
      } catch {
        // ignore
      }
    }
    this.ctx = null;
  }
}
