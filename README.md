# RingZero

**Answer on the first ring.** An AI voice front desk for local service businesses that answers every call, books the job, and never puts anyone on hold — and shows you the real latency, millisecond by millisecond.

> When your AC dies in July, you call three HVAC companies. Whoever answers wins the $8,000 job. RingZero picks up every call, books the job, and never puts anyone on hold.

**Live demo:** https://ringzero.pages.dev — press **Talk** once, ask *"My AC is out, can someone come today?"*, and just pause: the transcript streams live while you talk, the turn sends itself when you stop (no Stop button), and you watch (and hear) the answer, the booking, and the real latency numbers. The call stays live — after the answer the mic reopens for your next question; keep talking, then tap **End call** when you're done.

## What it does

1. **Listens** — one click on **Talk**; 16 kHz PCM streams over a Cartesia `ink-2` STT WebSocket (authenticated by a 5-minute, STT-only access token minted server-side via `/api/stt/token`) and **transcript chunks render live as the caller talks**. A local RMS voice-activity detector hears the pause (~0.85 s of silence), sends `finalize`, and auto-submits the turn — there is no Stop button. If the socket cannot open, the same PCM is posted as a WAV to `/api/stt` (`ink-whisper` batch) on pause; auto-send still works, without live partials. One Talk click starts a **live call**: after the reply audio ends, the mic reopens automatically for the next utterance (no second click) and the button reads **End call**; a quiet stretch reopens the mic rather than hanging up, and only **End call** (or a failed turn / STT error) ends the call.
2. **Thinks on Fireworks Nexus Auto** — one chat-completions call (model `"auto"`, Fireworks-hosted open-weight routing) returns a short spoken reply plus a JSON decision for the booking tools.
3. **Calls real tools** — `check_availability` (today's open windows) → `book_slot` (books an open window; retries once if the model picked a taken slot) → `send_sms` (confirmation; simulated in this demo). The booking is persisted in Cloudflare KV.
4. **Speaks** — the reply is synthesized by Cartesia `sonic-3` (Jocelyn — Receptionist) through Prism and played in the browser.
5. **Shows the receipts** — time-to-first-word (measured in the browser from the caller's last spoken frame to the agent's audio being audible; it includes the ~0.85 s end-of-speech silence window), per-step latency (STT / Nexus Auto / TTS), the served model from `x-firerouter-served-model`, token usage, a tool-call timeline, the booked slot, SMS card, call log, and recovered-revenue counter.

The dashboard is also the product surface: today's calendar, call log with transcripts, booked jobs, and recovered revenue (`$299/mo`; one recovered `$8,000` HVAC job pays for 26 months).

## How it uses Fireworks Nexus

Every turn is served by **Nexus Auto** (`model: "auto"`, Fireworks-hosted open-weight models only) via the OpenAI-compatible Fireworks API. RingZero records the served model per turn from the `x-firerouter-served-model` response header, along with token usage (`body.usage`) and wall-clock latency — so the telemetry shows exactly which open model served the call and how fast.

## Measured live run (2026-12-16, after the Nexus cap reset at 14:45:58 UTC)

Everything below is from real live calls on the deployed stack; raw files are in [`evidence/`](evidence/).

| Turn | Served model (Nexus Auto) | Tokens | Nexus Auto | Cartesia TTS | Cartesia STT | Browser time to first word | Outcome |
|---|---|---|---|---|---|---|---|
| CLI live call 14:54:29 UTC (`evidence/runs/call-…099e7066.json`) | `deepseek-v4p1-flash-1214-ultrafast` | 492 | 2.15s | 0.88s | — (typed) | — (CLI, no browser audio) | booked 2:00 PM – 4:00 PM · 5.06s audio |
| Deployed `POST /api/turn` 14:54:33 UTC (`evidence/runs/deployed-call-…117Z.json`) | `deepseek-v4p1-flash-1214-ultrafast` | 485 | 1.96s | 0.88s | — | — | HTTP 200 · booked 2:00 PM – 4:00 PM · 4.13s audio |
| Live browser mic call 14:58 UTC (`evidence/live-browser-session.json`) | `deepseek-v4p1-flash-1214-ultrafast` | 485 | 3.95s | 0.79s | 0.37s | **6.10s** | booked 2:00 PM – 4:00 PM |
| Live browser typed call 14:58 UTC | `deepseek-v4p1-flash-1214-ultrafast` | — | 1.71s | 0.62s | — (typed) | **2.96s** | answered $89 diagnostic fee · no booking |
| Live browser **one-click auto-send** 15:21 UTC (`evidence/live-browser-autosend.json`) | `deepseek-v4p1-flash-1214-ultrafast` | 485 | 1.08s | 1.00s | 0.11s (finalize → last chunk) | **4.16s** (incl. ~0.85s silence detection; first live transcript chunk at 3.0s) | booked 2:00 PM – 4:00 PM · 4.4s audio · no second click |
| Live browser typed call 15:21 UTC | `deepseek-v4p1-flash-1214-ultrafast` | — | 1.71s* | 0.62s* | — (typed) | **2.82s** | answered $89 diagnostic fee · no booking |
| Live browser **continuous call** 15:46 UTC (`evidence/live-browser-continuous.json`) — turn 1 / turn 2 | `deepseek-v4p1-flash-1214-ultrafast` | — | 1.44s / 1.41s | 0.98s / 0.84s | 0.07s / 0.09s (finalize → last chunk) | **4.36s / 4.42s** (incl. ~0.85s silence detection each) | one Talk click: booked 2:00 PM – 4:00 PM → mic auto-reopened at 12.2s (no click) → booked 4:00 PM – 6:00 PM → End call → CALL COMPLETE; 2 calls, $16,000 recovered |

An earlier browser mic call at 14:55 UTC measured **3.17s** time-to-first-word (STT 0.49s, Nexus Auto 1.15s, TTS 0.74s).

In the 15:46 UTC **continuous-call** run the caller clicked **Talk** once (two clicks total: Talk and End call). Turn 1 booked 2:00 PM – 4:00 PM. When the reply audio ended — 12.2 s after the click — the card returned to `ON CALL · LISTENING` on its own with the previous reply still on screen and the button reading **End call**. The next utterance streamed live from 14.7 s and auto-booked 4:00 PM – 6:00 PM at 19.7 s (TTFF 4.42 s). One click on **End call** produced `CALL COMPLETE`, the button reverted to **Talk**, and the call stayed ended for the next 11 s (no new turns). Final state: 2 calls, 2 bookings, $16,000 recovered.

In the 15:21 UTC one-click run, the live transcript rendered while the caller was still speaking — `My` at 3.0s, `My AC's out` at 3.5s, `My AC's out, can someone come` at 4.1s (after clicking Talk) — the Talk button read `Listening` (disabled, no Stop), and the turn auto-submitted when the caller paused. Final transcript: `My AC's out, can someone come today?` → booked 2:00 PM – 4:00 PM. The typed info call's per-step timings come from the previous typed capture (`evidence/live-browser-session.json`, marked `*`); the 2.82s TTFF is from the 15:21 run.

**Honest read of the speed.** Across these live calls Nexus Auto took **1.2–4.0s** per turn and Cartesia sonic-3 added **0.6–1.2s**; browser-measured time-to-first-word ranged **2.7–6.1s** (typical ≈3s). With streaming STT the transcription itself is fast (the last transcript chunk lands ~0.1s after `finalize`, and partial chunks start arriving while the caller is still talking), but auto-send adds the ~0.85 s silence-detection window to the browser clock. That is the real performance on the event's Nexus Auto open-weight route — it is **not** sub-second, and the dashboard shows the measured number rather than claiming one. Nexus Auto did serve every call with a `deepseek-v4p1-flash-1214-ultrafast` open-weight model (`x-firerouter-served-model`), picked per call by the router.

Live screenshots: `evidence/screenshots/live3-live-transcript.png` (live transcript while on call), `evidence/screenshots/live3-turn1-booked.png` (turn 1 booked 2–4 PM), `evidence/screenshots/live3-relisten.png` (mic auto-reopened, End call button visible), `evidence/screenshots/live3-turn2-booked.png` (turn 2 booked 4–6 PM), `evidence/screenshots/live3-ended.png` (End call → call complete), `evidence/screenshots/live2-listening.png` / `live2-reply.png` / `live2-info.png` (single-turn streaming captures), `evidence/screenshots/live-mic.png` / `live-info.png` (pre-streaming capture), `evidence/screenshots/pre-reset/rz-*.png` (pre-reset honest 429 cap state).

## Architecture

```
Browser (dashboard, web/)                Cloudflare Pages Functions (src/api/router.ts)
┌───────────────────────┐  POST /api/stt/token  ┌───────────────────────────────────────┐
│ Talk ▸ AudioWorklet    │ ─────────────────────▶ │ mints a 5-min, STT-only Cartesia      │
│ local VAD (RMS energy) │ ◀───────────────────── │ access token via Prism (key stays here)│
│ live transcript        │    { token }           └───────────────────────────────────────┘
│   │ PCM chunks + "finalize"
│   └──────────────────────────▶ wss://api.cartesia.ai/stt/websocket (ink-2)
│   ◀── transcript chunks (live render; auto-submit on ~0.85s silence)
│ POST /api/turn ────────┼───────────────▶│ Nexus Auto (model "auto")  LLM + decision   │
│ (fallback: POST /api/stt│               │ tools: check_availability / book_slot / sms │
│  batch ink-whisper WAV) │               │ KV: DESK (bookings, call log)               │
│ ◀── call + WAV audio ──┼────────────────│ Prism Cartesia TTS (sonic-3, WAV 24 kHz)     │
└───────────────────────┘                └──────────────────────────────────────────────┘
```

If the STT socket cannot open, the same PCM buffer is posted as a WAV to `/api/stt` (`ink-whisper` batch) when the caller pauses — auto-send still works, just without live partials. The loop is continuous: after a reply's WAV audio `ended` event, the browser starts a new listening session automatically until the caller taps **End call**. Keys (`FIREWORKS_API_KEY`, `PRISM_API_KEY`) live only as Cloudflare Pages secrets injected into the Function's `env`. They are never in the client bundle, never in `wrangler.toml`, never committed. The browser only ever sees the short-lived STT-only token. See `docs/web.md` for endpoint details.

## Quick start

```bash
npm install && npm run build && npm test     # engine: tsc + 35 vitest tests (stubbed I/O, no network)
cd web && npm install && npm run build && npm test   # dashboard: tsc + vite + 11 tests (incl. VAD state machine)
```

Live call from the CLI (needs `FIREWORKS_API_KEY` and `PRISM_API_KEY` in the environment):

```bash
node dist/src/cli.js call --text "My AC is out, can someone come today?" --out evidence/runs
node dist/src/cli.js transcribe --audio recording.wav
node dist/src/cli.js call --audio recording.wav --out evidence/runs
```

Or capture the full live evidence set (CLI + deployed turn): `bash scripts/live-evidence.sh`.

Local dev: `npx wrangler pages dev web/dist --project-name ringzero` (API on :8788, simulated KV) and `cd web && npm run dev` (proxies `/api` to :8788).

## Repo map

`src/core/` — Nexus client, voice client, desk brain, tools, memory store, types.
`src/api/router.ts` — the Cloudflare Pages Function (routes + KV store).
`src/cli.ts` — live call / transcribe CLI.
`functions/api/[[route]].ts` — Pages Functions entry (re-exports `onRequest`).
`tests/` — 30 vitest tests (Nexus parsing, voice client, desk booking/retry/info flows, Functions routes).
`web/` — the dashboard (Vite + React + TS, plain CSS).
`evidence/` — real run logs, audio, screenshots, notes.
`FACTS.md` — verified event + technical facts. `DEMO-SCRIPT.md` — video beat sheet. `SUBMISSION.md` — HackerSquad packet.

## Submission (Buildathon Rules §6)

| Field | Value |
|---|---|
| Event | Fireworks Ultra-fast Buildathon (Dec 14–20, 2026) |
| Builder | Gurbaksh Chahal (solo) |
| Track | Startup |
| Coding agent | Nexus-connected agent harness (opencode + deepseek harnesses via Nexus Auto) and the orchestrating coding agent used to build this repo |
| Nexus model option | Nexus Auto — Fireworks-hosted open weights only |
| Live hosting | https://ringzero.pages.dev — Cloudflare Pages + Pages Functions + DESK KV (`$0` tier, no embedded developer keys) |
| Public repo | https://github.com/gchahal1982/ringzero |
| Demo video | linked in the HackerSquad submission (human speaker, Gurbaksh's own voice) |
| Nexus usage proof | redacted Nexus dashboard screenshot + per-call served-model telemetry in `evidence/` |

## Honest limits

- **Demo business:** Apex Air & Heat is a fictional demo business; its calendar is today's two demo windows (2–4 PM, 4–6 PM) stored in Cloudflare KV. Caller names/phones are only stored if the caller says them.
- **SMS confirmation is simulated in-app** — no SMS gateway is connected; the UI labels it "simulated in demo".
- **Time-to-first-word** is measured in the browser from the caller's last spoken frame (the VAD's `lastSpeechAt`, so it includes the ~0.85 s silence-detection window; for typed input, the Call click) to the moment the audio element starts playing. It therefore includes end-of-speech detection, finalize + STT (streaming `sttMs` = `finalize` → last transcript chunk; batch fallback = full `/api/stt`), Nexus Auto, and TTS round trips. Nexus Auto / TTS timings are measured server-side per call. All numbers come from real runs; nothing is estimated.
- **Voice activity detection** is local RMS energy (adaptive noise floor from the first 250 ms): speech onset after 2 consecutive frames above threshold, turn ends after 850 ms below threshold (15 s monologue cap; 8 s with no speech reopens the mic in a live call). If the STT stream delivers text before the VAD hears onset, the stream starts the turn.
- **Continuous call**: one Talk click starts a live call; after each reply audio ends the browser opens a fresh mic session for the next utterance, so the caller never presses Talk again. **End call** (the same button while in call) cancels the mic and playback and ignores stale in-flight work via a call-generation guard. A failed turn or a mic/STT error ends the live call with the error banner. In-call typing is locked; call history stays in the Call log.
- **Typed input** is offered as an accessible alternative to the microphone (clearly labeled in the UI) and is locked while listening; it runs the same server pipeline minus STT.
- **Nexus 429 usage cap:** while the Fireworks Nexus plan's rolling 5-hour cap is active, `/api/turn` returns HTTP 429 `{ error: "nexus_cap", resetsAt }` and the UI shows an honest banner. No reply, booking, or audio is fabricated.
- **Revenue math** assumes a `$8,000` average HVAC job (configurable; labeled in the UI) and a `$299/mo` RingZero subscription.
- The tool-calling protocol is a strict JSON decision schema (not OpenAI native function calling) so it works reliably on routed open-weight models; the booking and SMS "tools" are real server-side operations (the SMS transport itself is simulated).
- Node 26 / Vite 8 / TS 7 are used in development; the deployed Function has no Node dependencies.

## AI assistance disclosure

The product and repo were built with AI coding agents: an orchestrating coding agent and its subagents wrote the code; Fireworks Nexus Auto is the model loop inside the product. All AI assistance is disclosed here; measured claims come only from recorded live runs in `evidence/`. The demo video narration is a human speaker — no AI voiceover.
