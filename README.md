# RingZero

**Answer on the first ring.** An AI voice front desk for local service businesses that answers every call, books the job, and never puts anyone on hold — and shows you the real latency, millisecond by millisecond.

> When your AC dies in July, you call three HVAC companies. Whoever answers wins the $8,000 job. RingZero picks up every call, books the job, and never puts anyone on hold.

**Live demo:** https://ringzero.pages.dev — press **Talk**, ask *"My AC is out, can someone come today?"*, and watch (and hear) the answer, the booking, and the real latency numbers.

## What it does

1. **Listens** — the caller speaks; audio goes to Cartesia `ink-whisper` STT (through the server, key never in the browser).
2. **Thinks on Fireworks Nexus Auto** — one chat-completions call (model `"auto"`, Fireworks-hosted open-weight routing) returns a short spoken reply plus a JSON decision for the booking tools.
3. **Calls real tools** — `check_availability` (today's open windows) → `book_slot` (books an open window; retries once if the model picked a taken slot) → `send_sms` (confirmation; simulated in this demo). The booking is persisted in Cloudflare KV.
4. **Speaks** — the reply is synthesized by Cartesia `sonic-3` (Jocelyn — Receptionist) through Prism and played in the browser.
5. **Shows the receipts** — time-to-first-word (measured in the browser from the caller stopping speaking to the agent's audio being audible), per-step latency (STT / Nexus Auto / TTS), the served model from `x-firerouter-served-model`, token usage, a tool-call timeline, the booked slot, SMS card, call log, and recovered-revenue counter.

The dashboard is also the product surface: today's calendar, call log with transcripts, booked jobs, and recovered revenue (`$299/mo`; one recovered `$8,000` HVAC job pays for 26 months).

## How it uses Fireworks Nexus

Every turn is served by **Nexus Auto** (`model: "auto"`, Fireworks-hosted open-weight models only) via the OpenAI-compatible Fireworks API. RingZero records the served model per turn from the `x-firerouter-served-model` response header, along with token usage (`body.usage`) and wall-clock latency — so the telemetry shows exactly which open model served the call and how fast. Measured live-run numbers are in [`evidence/`](evidence/).

## Architecture

```
Browser (dashboard, web/)                Cloudflare Pages Functions (src/api/router.ts)
┌───────────────────────┐   raw audio    ┌──────────────────────────────────────────────┐
│ Talk ▸ MediaRecorder   │ ─────────────▶ │ POST /api/stt  → Prism Cartesia STT         │
│ transcript + telemetry │ ◀───────────── │                (ink-whisper)                 │
│                        │  {transcript}  │                                              │
│ POST /api/turn ────────┼───────────────▶│ Nexus Auto (model "auto")  LLM + decision   │
│                        │                │ tools: check_availability / book_slot / sms │
│                        │                │ KV: DESK (bookings, call log)               │
│ ◀── call + WAV audio ──┼────────────────│ Prism Cartesia TTS (sonic-3, WAV 24 kHz)     │
└───────────────────────┘                └──────────────────────────────────────────────┘
```

Keys (`FIREWORKS_API_KEY`, `PRISM_API_KEY`) live only as Cloudflare Pages secrets injected into the Function's `env`. They are never in the client bundle, never in `wrangler.toml`, never committed. See `docs/web.md` for endpoint details.

## Quick start

```bash
npm install && npm run build && npm test     # engine: tsc + 30 vitest tests (stubbed I/O, no network)
cd web && npm install && npm run build && npm test   # dashboard: tsc + vite + 3 tests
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

- **Demo business:** Apex Air & Heat is a fictional demo business; its calendar is today's three demo windows (10–12, 2–4, 4–6) stored in Cloudflare KV. Caller names/phones are only stored if the caller says them.
- **SMS confirmation is simulated in-app** — no SMS gateway is connected; the UI labels it "simulated in demo".
- **Time-to-first-word** is measured in the browser from the moment the caller's utterance is submitted (Talk ▸ Stop, or the Call button for typed input) to the moment the audio element starts playing. It includes the audio upload, STT (for mic calls), Nexus Auto, and TTS round trips. STT / Nexus Auto / TTS timings are measured server-side per call. All numbers come from real runs; nothing is estimated.
- **Typed input** is offered as an accessible alternative to the microphone (clearly labeled in the UI); it runs the same server pipeline minus STT.
- **Nexus 429 usage cap:** while the Fireworks Nexus plan's rolling 5-hour cap is active, `/api/turn` returns HTTP 429 `{ error: "nexus_cap", resetsAt }` and the UI shows an honest banner. No reply, booking, or audio is fabricated.
- **Revenue math** assumes a `$8,000` average HVAC job (configurable; labeled in the UI) and a `$299/mo` RingZero subscription.
- The tool-calling protocol is a strict JSON decision schema (not OpenAI native function calling) so it works reliably on routed open-weight models; the booking and SMS "tools" are real server-side operations (the SMS transport itself is simulated).
- Node 26 / Vite 8 / TS 7 are used in development; the deployed Function has no Node dependencies.

## AI assistance disclosure

The product and repo were built with AI coding agents: an orchestrating coding agent and its subagents wrote the code; Fireworks Nexus Auto is the model loop inside the product. All AI assistance is disclosed here; measured claims come only from recorded live runs in `evidence/`. The demo video narration is a human speaker — no AI voiceover.
