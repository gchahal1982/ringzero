import { countdown, fmtMs, fmtResetTime, fmtSeconds, shortModel } from "../lib/format";
import type { ApiError, CallRecord, Phase, ToolCall } from "../types";

export interface CallPanelProps {
  phase: Phase;
  transcript: string;
  /** Live transcript rendered while the caller is speaking (before auto-submit). */
  liveText: string;
  reply: string;
  record: CallRecord | null;
  ttfwMs: number | null;
  audioUrl: string | null;
  error: ApiError | null;
  /** True while a live call is active (Talk toggles to End call; the mic stays open between answers). */
  inCall: boolean;
  input: string;
  onInputChange: (v: string) => void;
  onTypedSubmit: (text?: string) => void;
  onTalk: () => void;
  onReplay: () => void;
}

const QUICK = [
  "My AC is out, can someone come today?",
  "What's your diagnostic fee?",
  "Do you service Round Rock?",
];

const PHASE_LABEL: Record<Phase, string> = {
  idle: "Ready for the next call",
  listening: "Listening",
  transcribing: "Transcribing",
  thinking: "Thinking on Nexus Auto",
  speaking: "Speaking",
  done: "Call complete",
  error: "Call failed",
};

function MicIcon() {
  return (
    <svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <rect x="9" y="3" width="6" height="11" rx="3" />
      <path d="M5 11a7 7 0 0 0 14 0" />
      <line x1="12" y1="18" x2="12" y2="21" />
    </svg>
  );
}

function HangupIcon() {
  return (
    <svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M3.5 15.5c5-4.6 12-4.6 17 0l-2.3 2.4-3.1-1.6-.8 1.6c-1.6-.5-3.1-.5-4.6 0l-.8-1.6-3.1 1.6z" />
    </svg>
  );
}

function toolArg(tc: ToolCall): string {
  if (tc.name === "book_slot") return String(tc.args.slot ?? "");
  if (tc.name === "check_availability") return String(tc.args.date ?? "");
  if (tc.name === "send_sms") return "to " + String(tc.args.to ?? "caller");
  return JSON.stringify(tc.args);
}

function toolResult(tc: ToolCall): string {
  if (tc.name === "check_availability") {
    const r = tc.result as { available?: string[] } | null;
    const n = r && Array.isArray(r.available) ? r.available.length : 0;
    return n + " window" + (n === 1 ? "" : "s") + " open";
  }
  if (tc.name === "book_slot") {
    const r = tc.result as { ok?: boolean; reason?: string } | null;
    return r && r.ok ? "booked" : (r?.reason ?? "rejected");
  }
  if (tc.name === "send_sms") {
    const r = tc.result as { simulated?: boolean } | null;
    return r && r.simulated ? "confirmation (simulated)" : "sent";
  }
  return tc.ok ? "ok" : "failed";
}

const ERROR_TITLES: Record<string, string> = {
  nexus_key_missing: "Nexus key is not configured on the server",
  voice_key_missing: "Voice key is not configured on the server",
  mic_unavailable: "Microphone unavailable",
  stt_failed: "Transcription failed",
  network_error: "Network error",
  no_speech: "Didn't hear anything",
};

function ErrorBanner({ error }: { error: ApiError }) {
  if (error.error === "nexus_cap") {
    const time = fmtResetTime(error.resetsAt);
    const cd = countdown(error.resetsAt);
    return (
      <div className="banner banner-cap" data-testid="cap-banner">
        <div className="banner-title">Nexus Auto usage cap reached</div>
        <div>
          The plan&rsquo;s rolling 5-hour usage cap is active{time ? " and resets at " + time : ""}
          {cd ? " (in " + cd + ")" : ""}. No model call was made for this turn and nothing was faked &mdash; try
          again after the reset.
        </div>
      </div>
    );
  }
  return (
    <div className="banner banner-bad" data-testid="error-banner">
      <div className="banner-title">{ERROR_TITLES[error.error] ?? "Request failed"}</div>
      {error.message && <div>{error.message}</div>}
    </div>
  );
}

export function CallPanel(props: CallPanelProps) {
  const { phase, transcript, liveText, reply, record, ttfwMs, audioUrl, error, inCall, input, onInputChange, onTypedSubmit, onTalk, onReplay } = props;
  const listening = phase === "listening";
  const busy = phase === "transcribing" || phase === "thinking";
  const typeLocked = busy || listening || inCall;

  return (
    <section className="call-card">
      <div className="call-head">
        <div className="call-who">
          <div className="avatar" aria-hidden="true">A</div>
          <div>
            <div className="call-biz">Apex Air &amp; Heat</div>
            <div className="call-meta">Austin, TX &middot; HVAC &middot; demo line (512) 555-0148</div>
          </div>
        </div>
        <div className={"call-state call-state-" + phase}>
          <span className="state-dot" />
          {inCall && phase === "listening" ? "On call · listening" : PHASE_LABEL[phase]}
        </div>
      </div>

      <div className="call-stage">
        {!transcript && !liveText && !reply && phase !== "error" && (
          <div className="stage-hint">
            <div className="stage-hint-title">
              Press <span className="kbd">Talk</span> and ask the question every homeowner asks:
            </div>
            <div className="stage-hint-quote">&ldquo;My AC is out &mdash; can someone come today?&rdquo;</div>
            <div className="stage-hint-sub">
              Press Talk once and the call stays live: the transcript appears as you talk, sends itself when you
              pause, and RingZero answers out loud. Keep talking for follow-ups &mdash; the mic reopens after every
              answer until you tap End call. Or type it below.
            </div>
          </div>
        )}

        {transcript && !liveText && (
          <div className="bubble bubble-caller" data-testid="transcript">
            <div className="bubble-who">Caller</div>
            <div className="bubble-text">{transcript}</div>
          </div>
        )}

        {liveText && (
          <div className="bubble bubble-caller bubble-live" data-testid="live-transcript" aria-live="polite">
            <div className="bubble-who">
              Caller <span className="live-tag">live</span>
            </div>
            <div className="bubble-text">
              {liveText}
              <span className="caret" aria-hidden="true">
                &#9611;
              </span>
            </div>
          </div>
        )}

        {busy && (
          <div className="thinking-row">
            <span className="spinner" aria-hidden="true" />
            {phase === "transcribing" ? "Transcribing with Cartesia ink-2…" : "Nexus Auto is thinking…"}
          </div>
        )}

        {reply && (
          <div className={"bubble bubble-agent" + (phase === "speaking" ? " is-speaking" : "")} data-testid="reply">
            <div className="bubble-who">
              RingZero agent
              {record && (
                <span className="model-chip" title={record.servedModel}>
                  {shortModel(record.servedModel)}
                </span>
              )}
              {record?.booking && (
                <span className="booking-chip">Booked &middot; {record.booking.slot}</span>
              )}
            </div>
            <div className="bubble-text">{reply}</div>
            <div className="bubble-actions">
              <button className="replay-btn" type="button" onClick={onReplay} disabled={!audioUrl} data-testid="replay">
                ▶ Replay
              </button>
              {record?.audioDurationSec !== undefined && (
                <span className="audio-len">{record.audioDurationSec.toFixed(1)}s audio</span>
              )}
              {record && !audioUrl && (
                <span className="audio-len audio-missing">
                  no audio (TTS failed{record.error ? ": " + record.error.replace("tts_failed: ", "") : ""})
                </span>
              )}
            </div>
          </div>
        )}

        {listening && (
          <div className="listening-row" data-testid="listening-row">
            <span className="wave" aria-hidden="true"><i /><i /><i /><i /><i /></span>
            {liveText
              ? "Listening — transcript updates live; sending when you pause"
              : inCall
                ? "Call live — listening… say your next question whenever you're ready; it sends when you pause"
                : "Listening… say what the caller needs; sending when you pause"}
          </div>
        )}

        {error && <ErrorBanner error={error} />}
      </div>

      <div className="controls">
        <div className="talk-wrap">
          <button
            className={"talk-btn" + (listening ? " is-listening" : "") + (inCall ? " is-incall" : "")}
            type="button"
            onClick={onTalk}
            disabled={inCall ? false : busy}
            data-testid="talk-btn"
            aria-busy={listening || undefined}
            aria-pressed={inCall}
          >
            <span className="talk-ring" aria-hidden="true" />
            <span className="talk-icon" aria-hidden="true">{inCall ? <HangupIcon /> : <MicIcon />}</span>
            <span className="talk-label">{inCall ? "End call" : "Talk"}</span>
          </button>
          <div className="talk-caption" data-testid="talk-caption">
            {inCall
              ? listening
                ? "Live call — speak whenever you're ready; it sends when you pause. End call hangs up."
                : phase === "speaking"
                  ? "Speaking — the mic reopens for your next question automatically."
                  : "Live call — Nexus Auto is thinking… tap End call to hang up."
              : "Tap Talk once: the call stays live, and the mic reopens after every answer."}
          </div>
        </div>

        <div className="type-block">
          <div className="or-line">
            <span>or type the caller&rsquo;s words</span>
          </div>
          <form
            className="type-row"
            onSubmit={(e) => {
              e.preventDefault();
              onTypedSubmit();
            }}
          >
            <input
              data-testid="call-input"
              value={input}
              onChange={(e) => onInputChange(e.target.value)}
              placeholder="My AC is out, can someone come today?"
              aria-label="Caller question"
              disabled={typeLocked}
            />
            <button className="send-btn" type="submit" disabled={typeLocked || !input.trim()} data-testid="call-submit">
              Call &rarr;
            </button>
          </form>
          <div className="quick-row">
            {QUICK.map((q) => (
              <button key={q} type="button" className="quick-chip" onClick={() => onTypedSubmit(q)} disabled={typeLocked}>
                {q}
              </button>
            ))}
          </div>
        </div>
      </div>

      {record && (
        <div className="telemetry" data-testid="telemetry">
          <div className="ttff">
            <div className="ttff-label">Time to first word</div>
            <div className="ttff-value" data-testid="ttfw">{fmtSeconds(ttfwMs)}</div>
            <div className="ttff-sub">caller stops speaking &rarr; agent audio is audible</div>
          </div>
          <div className="breakdown">
            <div className="bd-cell">
              <div className="bd-label">STT <span className="bd-tool">Cartesia</span></div>
              <div className="bd-value">{record.timings.sttMs !== undefined ? fmtMs(record.timings.sttMs) : "typed"}</div>
            </div>
            <div className="bd-cell">
              <div className="bd-label">Nexus Auto <span className="bd-tool">tool call + reply</span></div>
              <div className="bd-value">{fmtMs(record.timings.llmMs)}</div>
            </div>
            <div className="bd-cell">
              <div className="bd-label">TTS <span className="bd-tool">Cartesia sonic-3</span></div>
              <div className="bd-value">{record.timings.ttsMs !== undefined ? fmtMs(record.timings.ttsMs) : "—"}</div>
            </div>
            <div className="bd-cell">
              <div className="bd-label">Tokens <span className="bd-tool">served model</span></div>
              <div className="bd-value bd-value-small">
                {record.usage.totalTokens ?? "—"} &middot; {shortModel(record.servedModel)}
              </div>
            </div>
          </div>
        </div>
      )}

      {record && record.toolCalls.length > 0 && (
        <div className="tools" data-testid="tools">
          <div className="section-label">Tool calls</div>
          <ol className="tool-list">
            {record.toolCalls.map((tc, i) => (
              <li key={i} className={"tool-row " + (tc.ok ? "tool-ok" : "tool-fail")}>
                <span className="tool-mark">{tc.ok ? "✓" : "✕"}</span>
                <span className="tool-name">{tc.name}</span>
                <span className="tool-arg">{toolArg(tc)}</span>
                <span className="tool-res">{toolResult(tc)}</span>
                <span className="tool-ms">{tc.ms}ms</span>
              </li>
            ))}
          </ol>
        </div>
      )}

      {record && record.sms && (
        <div className="sms-card" data-testid="sms">
          <div className="sms-head">
            <span className="sms-icon" aria-hidden="true">✉</span> SMS confirmation
            <span className="sms-sim">simulated in demo</span>
          </div>
          <div className="sms-body">{record.sms}</div>
        </div>
      )}
    </section>
  );
}
