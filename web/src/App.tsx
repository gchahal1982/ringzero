import { useCallback, useEffect, useRef, useState } from "react";
import { ApiCallError, fetchHealth, fetchState, postTurn } from "./api";
import { LiveSttSession } from "./lib/liveStt";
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
  const [liveText, setLiveText] = useState("");

  const sessionRef = useRef<LiveSttSession | null>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const startedAtRef = useRef<number | null>(null);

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
      sessionRef.current?.cancel();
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
      if (phase === "listening" || phase === "transcribing" || phase === "thinking") return;
      setInput("");
      startedAtRef.current = performance.now();
      setLiveText("");
      setTranscript(t);
      void runTurnRequest(t, undefined);
    },
    [input, phase, runTurnRequest],
  );

  const handleTalk = useCallback(() => {
    if (phase === "listening" || phase === "transcribing" || phase === "thinking") return;
    setError(null);
    setTranscript("");
    setLiveText("");
    setReply("");
    setRecord(null);
    setTtfwMs(null);
    setAudioUrl(null);
    audioRef.current?.pause();
    audioRef.current = null;
    setPhase("listening");

    const session = new LiveSttSession({
      onText: (text) => setLiveText(text),
      onAutoSubmit: ({ transcript: text, sttMs, speechEndAt }) => {
        if (sessionRef.current === session) sessionRef.current = null;
        setLiveText("");
        setTranscript(text);
        // Time-to-first-word starts when the caller's last speech frame ended.
        startedAtRef.current = speechEndAt;
        void runTurnRequest(text, sttMs);
      },
      onNoSpeech: () => {
        if (sessionRef.current === session) sessionRef.current = null;
        setLiveText("");
        setPhase("idle");
        setError({
          error: "no_speech",
          message: "I didn't hear anything — tap Talk and speak; it sends automatically when you pause.",
        });
      },
      onError: (err) => {
        if (sessionRef.current === session) sessionRef.current = null;
        setLiveText("");
        setError(err);
        setPhase("error");
      },
    });
    sessionRef.current = session;
    void session.start();
  }, [phase, runTurnRequest]);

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
          liveText={liveText}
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
          gateway is connected. Time-to-first-word is measured in the browser from the caller&rsquo;s last spoken frame to
          the agent audio becoming audible (it includes ~0.85s of end-of-speech silence detection); STT / Nexus Auto /
          Cartesia TTS timings are measured per call. Revenue math assumes an $8,000 average HVAC job.
        </div>
        <div>
          Stack: Cartesia ink-2 streaming STT (transcript renders live; &ldquo;ink-whisper&rdquo; batch fallback) &rarr;
          Fireworks <b>Nexus Auto</b> LLM + tool calls (open-weights-only) &rarr; Cartesia sonic-3 (TTS), all via Cloudflare
          Pages Functions holding the keys server-side. The mic sends when you pause &mdash; no Stop button.
        </div>
      </footer>
    </div>
  );
}
