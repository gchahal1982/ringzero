import { useCallback, useEffect, useRef, useState } from "react";
import { ApiCallError, fetchBillingPlans, fetchHealth, fetchState, postTurn, trackClientEvent } from "./api";
import { LiveSttSession } from "./lib/liveStt";
import { CallPanel } from "./components/CallPanel";
import { CheckoutModal } from "./components/CheckoutModal";
import { Header } from "./components/Header";
import { SidePanel } from "./components/SidePanel";
import type { ApiError, BillingPlansResponse, CallRecord, Health, Phase, StateResponse, TurnResponse } from "./types";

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
  /** True from the first Talk click until the caller taps End call. */
  const [inCall, setInCall] = useState(false);
  const [plansData, setPlansData] = useState<BillingPlansResponse | null>(null);
  const [checkoutOpen, setCheckoutOpen] = useState(false);
  const [checkoutBanner, setCheckoutBanner] = useState<"success" | "cancelled" | null>(null);

  const sessionRef = useRef<LiveSttSession | null>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const startedAtRef = useRef<number | null>(null);
  const inCallRef = useRef(false);
  /** Incremented whenever a call starts or ends; stale async work checks it and stops. */
  const callGenRef = useRef(0);
  const hadTurnRef = useRef(false);
  const liveStartedRef = useRef(false);
  /** Latest beginListening, so the end-of-audio handler can reopen the mic for the next turn. */
  const listenRef = useRef<(gen: number) => void>(() => {});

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
    void fetchBillingPlans().then(setPlansData);
    void refreshState();
    const params = new URLSearchParams(window.location.search);
    const status = params.get("checkout");
    if (status === "success" || status === "cancelled") {
      setCheckoutBanner(status);
      params.delete("checkout");
      params.delete("session_id");
      const nextSearch = params.toString();
      const nextUrl = window.location.pathname + (nextSearch ? "?" + nextSearch : "") + window.location.hash;
      window.history.replaceState(null, "", nextUrl);
    }
    return () => {
      sessionRef.current?.cancel();
      audioRef.current?.pause();
    };
  }, [refreshState]);

  const openCheckout = useCallback((source: string) => {
    setCheckoutOpen(true);
    trackClientEvent("checkout_modal_opened", { source });
  }, []);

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

  /** Hang up: stop the mic, stop playback, invalidate in-flight call work. */
  const abortCall = useCallback(() => {
    callGenRef.current += 1;
    inCallRef.current = false;
    setInCall(false);
    const s = sessionRef.current;
    sessionRef.current = null;
    s?.cancel();
    audioRef.current?.pause();
    setLiveText("");
  }, []);

  /**
   * One turn: Nexus Auto + tools + TTS. For a live call (gen defined) the reply audio plays,
   * and when it ends the mic reopens automatically for the caller's next utterance.
   */
  const runTurnRequest = useCallback(
    async (text: string, sttMs: number | undefined, gen?: number) => {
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
        // The caller hung up while Nexus Auto was thinking: the turn is logged, but don't
        // resurrect the call UI or reopen the mic.
        if (gen !== undefined && callGenRef.current !== gen) {
          void refreshState();
          return;
        }
        setRecord(data.call);
        setReply(data.call.reply);
        const resume = (): void => {
          void refreshState();
          if (gen !== undefined && inCallRef.current && callGenRef.current === gen) {
            listenRef.current(gen); // continuous call: listen for the next thing the caller says
          } else {
            setPhase("done");
          }
        };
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
            resume,
          );
        } else {
          resume();
        }
      } catch (err) {
        if (err instanceof ApiCallError) setError(err.info);
        else setError({ error: "network_error", message: err instanceof Error ? err.message : String(err) });
        if (gen !== undefined) abortCall(); // a failed turn ends the live call; the banner explains why
        setPhase("error");
      }
    },
    [refreshState, startAudio, abortCall],
  );

  /** Open the mic for one caller utterance; auto-submit sends it and the turn handles the rest. */
  const beginListening = useCallback(
    (gen: number) => {
      if (!inCallRef.current || callGenRef.current !== gen) return;
      sessionRef.current?.cancel();
      sessionRef.current = null;
      setError(null);
      setLiveText("");
      liveStartedRef.current = false;
      setPhase("listening");
      const session = new LiveSttSession({
        onText: (text) => {
          if (callGenRef.current !== gen) return;
          if (!liveStartedRef.current) {
            liveStartedRef.current = true;
            // Follow-up utterance started: clear the previous answer's bubbles while the live
            // transcript fills in (the previous turn stays in the call log; telemetry stays visible).
            setTranscript("");
            setReply("");
            setTtfwMs(null);
            setAudioUrl(null);
            audioRef.current = null;
          }
          setLiveText(text);
        },
        onAutoSubmit: ({ transcript: text, sttMs, speechEndAt }) => {
          if (sessionRef.current === session) sessionRef.current = null;
          if (callGenRef.current !== gen) return;
          setLiveText("");
          setTranscript(text);
          hadTurnRef.current = true;
          // Time-to-first-word starts when the caller's last speech frame ended.
          startedAtRef.current = speechEndAt;
          void runTurnRequest(text, sttMs, gen);
        },
        onNoSpeech: () => {
          if (sessionRef.current === session) sessionRef.current = null;
          if (callGenRef.current !== gen || !inCallRef.current) return;
          setLiveText("");
          // The call stays live after a quiet stretch: reopen the mic without needing another click.
          listenRef.current(gen);
        },
        onError: (err) => {
          if (sessionRef.current === session) sessionRef.current = null;
          if (callGenRef.current !== gen) return;
          setLiveText("");
          abortCall();
          setError(err);
          setPhase("error");
        },
      });
      sessionRef.current = session;
      void session.start();
    },
    [runTurnRequest, abortCall],
  );

  useEffect(() => {
    listenRef.current = beginListening;
  }, [beginListening]);

  const submitTyped = useCallback(
    (text?: string) => {
      const t = (text ?? input).trim();
      if (!t) return;
      if (inCallRef.current) return; // a live voice call owns the mic; hang up to type instead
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
    // While a call is live the same button hangs up; the mic stays open between answers.
    if (inCallRef.current) {
      abortCall();
      setPhase(hadTurnRef.current ? "done" : "idle");
      return;
    }
    if (phase === "transcribing" || phase === "thinking") return; // a typed turn is in flight
    setError(null);
    setTranscript("");
    setLiveText("");
    setReply("");
    setRecord(null);
    setTtfwMs(null);
    setAudioUrl(null);
    audioRef.current?.pause();
    audioRef.current = null;
    hadTurnRef.current = false;
    liveStartedRef.current = false;
    const gen = callGenRef.current + 1;
    callGenRef.current = gen;
    inCallRef.current = true;
    setInCall(true);
    trackClientEvent("demo_call_started", { source: "talk_button" });
    beginListening(gen);
  }, [phase, abortCall, beginListening]);

  const replay = useCallback(() => {
    const a = audioRef.current;
    if (!a) return;
    a.currentTime = 0;
    void a.play().catch(() => undefined);
  }, []);

  const months = state ? Math.floor(state.stats.recoveredRevenue / state.business.monthlyPrice) : 0;

  return (
    <div className="app">
      <Header health={health} onOpenCheckout={() => openCheckout("header")} />

      {checkoutBanner === "success" && (
        <div className="checkout-banner checkout-banner-ok" role="status">
          <div>
            <b>Welcome to RingZero.</b> Your AI receptionist subscription is active &mdash; check your email for your
            Stripe receipt and dedicated line onboarding details.
          </div>
          <button type="button" className="checkout-banner-close" onClick={() => setCheckoutBanner(null)} aria-label="Dismiss">
            ✕
          </button>
        </div>
      )}

      {checkoutBanner === "cancelled" && (
        <div className="checkout-banner checkout-banner-muted" role="status">
          <div>
            Checkout cancelled &mdash; no charge was made. Test another live call below or resume anytime.
          </div>
          <button type="button" className="checkout-banner-close" onClick={() => setCheckoutBanner(null)} aria-label="Dismiss">
            ✕
          </button>
        </div>
      )}

      <section className="hero">
        <div className="hero-left">
          <div className="eyebrow">24/7 AI Receptionist &middot; HVAC &middot; Plumbing &middot; Dental &middot; Legal</div>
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
          <button
            type="button"
            className="cta-primary cta-block hero-cta"
            onClick={() => openCheckout("hero_math_card")}
            data-testid="hero-get-ringzero"
          >
            Get RingZero ($299/mo) &rarr;
          </button>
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
          inCall={inCall}
          input={input}
          onInputChange={setInput}
          onTypedSubmit={submitTyped}
          onTalk={() => void handleTalk()}
          onReplay={replay}
        />
        <SidePanel state={state} onOpenCheckout={() => openCheckout("side_revenue_card")} />
      </main>

      <CheckoutModal open={checkoutOpen} plansData={plansData} onClose={() => setCheckoutOpen(false)} />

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
          Pages Functions holding the keys server-side. One Talk click starts a live call: the mic sends when you
          pause and reopens after every answer until you tap End call.
        </div>
      </footer>
    </div>
  );
}
