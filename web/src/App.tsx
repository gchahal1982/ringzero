import { useCallback, useEffect, useRef, useState } from "react";
import { ApiCallError, fetchHealth, fetchState, postStt, postTurn } from "./api";
import { CallPanel } from "./components/CallPanel";
import { Header } from "./components/Header";
import { SidePanel } from "./components/SidePanel";
import type { ApiError, CallRecord, Health, Phase, StateResponse, TurnResponse } from "./types";

function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export default function App() {
  const [health, setHealth] = useState<Health | null>(null);
  const [state, setState] = useState<StateResponse | null>(null);
  const [phase, setPhase] = useState<Phase>("idle");
  const [transcript, setTranscript] = useState("");
  const [reply, setReply] = useState("");
  const [record, setRecord] = useState<CallRecord | null>(null);
  const [ttfwMs, setTtfwMs] = useState<number | null>(null);
  const [audioUrl, setAudioUrl] = useState<string | null>(null);
  const [error, setError] = useState<ApiError | null>(null);
  const [input, setInput] = useState("");

  const recorderRef = useRef<MediaRecorder | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const startedAtRef = useRef<number | null>(null);
  const stopTimerRef = useRef<number | null>(null);

  const refreshState = useCallback(async () => {
    const s = await fetchState();
    if (!s) return;
    setState((prev) => {
      if (!prev) return s;
      // Calls created in this browser session may lag behind KV propagation for a moment;
      // keep them until the server catches up (deduped by id).
      const known = new Set(s.calls.map((c) => c.id));
      const pending = prev.calls.filter((c) => !known.has(c.id));
      if (pending.length === 0) return s;
      return {
        ...s,
        calls: [...s.calls, ...pending].sort((a, b) => (a.startedAt < b.startedAt ? 1 : -1)).slice(0, 20),
      };
    });
  }, []);

  useEffect(() => {
    void fetchHealth().then(setHealth);
    void refreshState();
    return () => {
      if (stopTimerRef.current) window.clearTimeout(stopTimerRef.current);
      audioRef.current?.pause();
    };
  }, [refreshState]);

  const startAudio = useCallback(
    (base64: string, mime: string, onFirstPlay: () => void, onEnd: () => void) => {
      const bytes = base64ToBytes(base64);
      const blob = new Blob([bytes as unknown as BlobPart], { type: mime });
      const url = URL.createObjectURL(blob);
      setAudioUrl(url);
      const a = new Audio(url);
      audioRef.current = a;
      let fired = false;
      a.addEventListener("playing", () => {
        if (!fired) {
          fired = true;
          onFirstPlay();
        }
      });
      a.addEventListener("ended", () => onEnd());
      a.play().catch(() => onEnd());
    },
    [],
  );

  const runTurnRequest = useCallback(
    async (text: string, sttMs: number | undefined) => {
      setPhase("thinking");
      setError(null);
      setReply("");
      setRecord(null);
      setTtfwMs(null);
      setAudioUrl(null);
      audioRef.current?.pause();
      audioRef.current = null;
      try {
        const data: TurnResponse = await postTurn(text, sttMs);
        setRecord(data.call);
        setReply(data.call.reply);
        setState((prev) =>
          prev
            ? {
                ...prev,
                stats: data.stats,
                slots: data.slots,
                calls: [data.call, ...prev.calls.filter((c) => c.id !== data.call.id)].slice(0, 20),
              }
            : prev,
        );
        if (data.audio) {
          startAudio(
            data.audio.base64,
            data.audio.mime,
            () => {
              if (startedAtRef.current !== null) {
                setTtfwMs(Math.round(performance.now() - startedAtRef.current));
              }
              setPhase("speaking");
            },
            () => {
              setPhase("done");
              void refreshState();
            },
          );
        } else {
          setPhase("done");
          void refreshState();
        }
      } catch (err) {
        if (err instanceof ApiCallError) setError(err.info);
        else setError({ error: "network_error", message: err instanceof Error ? err.message : String(err) });
        setPhase("error");
      }
    },
    [refreshState, startAudio],
  );

  const submitTyped = useCallback(
    (text?: string) => {
      const t = (text ?? input).trim();
      if (!t) return;
      if (phase === "listening") {
        if (stopTimerRef.current) {
          window.clearTimeout(stopTimerRef.current);
          stopTimerRef.current = null;
        }
        recorderRef.current?.stop();
        return;
      }
      if (phase === "transcribing" || phase === "thinking") return;
      setInput("");
      startedAtRef.current = performance.now();
      setTranscript(t);
      void runTurnRequest(t, undefined);
    },
    [input, phase, runTurnRequest],
  );

  const handleRecorded = useCallback(
    async (blob: Blob) => {
      startedAtRef.current = performance.now();
      setPhase("transcribing");
      try {
        const d = await postStt(blob);
        setTranscript(d.text);
        await runTurnRequest(d.text, d.sttMs);
      } catch (err) {
        if (err instanceof ApiCallError) setError(err.info);
        else setError({ error: "stt_failed", message: err instanceof Error ? err.message : String(err) });
        setPhase("error");
      }
    },
    [runTurnRequest],
  );

  const handleTalk = useCallback(async () => {
    if (phase === "listening") {
      if (stopTimerRef.current) {
        window.clearTimeout(stopTimerRef.current);
        stopTimerRef.current = null;
      }
      recorderRef.current?.stop();
      return;
    }
    if (phase === "transcribing" || phase === "thinking") return;
    if (typeof navigator === "undefined" || !navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === "undefined") {
      setError({ error: "mic_unavailable", message: "Microphone is not available here — type the caller's words below." });
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
      const rec = new MediaRecorder(stream);
      chunksRef.current = [];
      rec.ondataavailable = (e) => {
        if (e.data.size > 0) chunksRef.current.push(e.data);
      };
      rec.onstop = () => {
        if (stopTimerRef.current) {
          window.clearTimeout(stopTimerRef.current);
          stopTimerRef.current = null;
        }
        stream.getTracks().forEach((t) => t.stop());
        const blob = new Blob(chunksRef.current, { type: rec.mimeType || "audio/webm" });
        void handleRecorded(blob);
      };
      rec.start();
      recorderRef.current = rec;
      setError(null);
      setTranscript("");
      setReply("");
      setRecord(null);
      setTtfwMs(null);
      setAudioUrl(null);
      audioRef.current?.pause();
      audioRef.current = null;
      setPhase("listening");
      stopTimerRef.current = window.setTimeout(() => {
        if (recorderRef.current === rec && rec.state === "recording") rec.stop();
      }, 15000);
    } catch {
      setError({ error: "mic_unavailable", message: "Microphone permission was denied or unavailable — type the caller's words below." });
    }
  }, [phase, handleRecorded]);

  const replay = useCallback(() => {
    const a = audioRef.current;
    if (!a) return;
    a.currentTime = 0;
    void a.play().catch(() => undefined);
  }, []);

  const months = state ? Math.floor(state.stats.recoveredRevenue / state.business.monthlyPrice) : 0;

  return (
    <div className="app">
      <Header health={health} />

      <section className="hero">
        <div className="hero-left">
          <div className="eyebrow">Fireworks Ultra-fast Buildathon &middot; Startup track &middot; Nexus Auto (open weights)</div>
          <h1>
            Answer on the <span className="hl">first ring.</span>
          </h1>
          <p className="hero-sub">
            When your AC dies in July, you call three HVAC companies. Whoever answers wins the $8,000 job.
            RingZero answers every call, books the job, and never puts anyone on hold — and shows you the real
            latency, millisecond by millisecond.
          </p>
        </div>
        <div className="hero-card">
          <div className="hero-card-title">The missed-call math</div>
          <div className="math-row">
            <span>One missed call</span>
            <span className="math-val">1 lost job</span>
          </div>
          <div className="math-row">
            <span>Average HVAC job</span>
            <span className="math-val">$8,000</span>
          </div>
          <div className="math-row">
            <span>RingZero</span>
            <span className="math-val accent">$299<span className="unit">/mo</span></span>
          </div>
          <div className="math-foot">
            One recovered job pays for <b>{months > 0 ? months : 26}</b> months.
          </div>
        </div>
      </section>

      <main className="grid">
        <CallPanel
          phase={phase}
          transcript={transcript}
          reply={reply}
          record={record}
          ttfwMs={ttfwMs}
          audioUrl={audioUrl}
          error={error}
          input={input}
          onInputChange={setInput}
          onTypedSubmit={submitTyped}
          onTalk={() => void handleTalk()}
          onReplay={replay}
        />
        <SidePanel state={state} />
      </main>

      <footer className="foot">
        <div>
          <b>Apex Air &amp; Heat</b> is a fictional demo business. SMS confirmation is simulated in-app &mdash; no SMS
          gateway is connected. Time-to-first-word is measured in the browser (caller stops speaking &rarr; agent audio
          audible); STT / Nexus Auto / Cartesia TTS timings are measured server-side per call. Revenue math assumes an
          $8,000 average HVAC job.
        </div>
        <div>
          Stack: Cartesia ink-whisper (STT) &rarr; Fireworks <b>Nexus Auto</b> LLM + tool calls (open-weights-only) &rarr;
          Cartesia sonic-3 (TTS), all via Cloudflare Pages Functions holding the keys server-side.
        </div>
      </footer>
    </div>
  );
}
