# RingZero — API + dashboard

The dashboard is the Vite + React + TS app in `web/` (built to `web/dist`). The API is one Cloudflare
Pages Function: `functions/api/[[route]].ts` re-exports `onRequest` from `src/api/router.ts` (unit-tested in
`tests/functions.test.ts`).

## Endpoints

| Route | Method | Behavior |
|---|---|---|
| `/api/health` | GET | `{ ok, hasNexusKey, hasVoiceKey, model: "auto", voice: "cartesia/sonic-3", business }` — booleans only, never key values |
| `/api/state` | GET | `{ ok, business, date: { dateKey, dateLabel }, slots: [{ slot, available }], bookings, calls, stats: { bookedJobs, recoveredRevenue } }` (KV `DESK`, capped at 20 latest calls) |
| `/api/stt/token` | POST | Mints a short-lived (300 s) Cartesia access token via Prism (`grants: { stt: true }`, `Cartesia-Version: 2026-08-14`) → `{ ok, token, expiresIn, model: "ink-2", cartesiaVersion, sampleRateMin: 8000, sampleRateMax: 48000 }`. The Prism key never leaves the server; the token only opens STT connections. No request body. |
| `/api/stt` | POST | Raw audio body (`audio/webm`, `audio/wav`, `audio/ogg`, `audio/mpeg`; ≤ 8 MB) → Prism Cartesia STT (`ink-whisper` batch; used by the CLI `--audio` path and as the browser fallback when the STT WebSocket cannot open) → `{ ok, text, sttMs, durationSec }` |
| `/api/turn` | POST | `{ transcript, sttMs? }` (transcript 1..800 chars) → Nexus Auto JSON decision → tools → Cartesia TTS → `{ ok, call, audio: { base64, mime, durationSec } \| null, stats, slots }` |

All responses are JSON. Bad bodies → 400 / 413. CORS is **same-origin only** (a cross-site `Origin` → 403; no
`Access-Control-Allow-Origin`). Unknown routes → 404; wrong method → 405.

## The turn pipeline (`POST /api/turn`)

1. Load today's bookings from KV (`book:<YYYY-MM-DD>`, date in `America/Chicago`) → compute available slots.
2. Record the `check_availability` tool call (args `{ date }`, result `{ available, booked }`).
3. Call Fireworks `POST {FIREWORKS_BASE_URL}/inference/v1/chat/completions` with model **`auto`**
   (Nexus Auto), temperature 0, `max_tokens` 900, and a fixed system prompt that lists the available
   windows and asks for ONE JSON object:
   `{"speech": "<spoken reply>", "intent": "...", "book": {"slot": "<exact available window>"} | null, "caller_name": ..., "phone": ...}`.
   The served model is read from `x-firerouter-served-model` (then any `x-firerouter-*`, then body model);
   usage from `body.usage`; latency measured around the fetch. Non-JSON replies fall back to the raw text as
   speech with no booking (never fabricated).
4. If `book.slot` is present and available → persist the booking (KV `book:<date>`), record `book_slot` ✓,
   build the SMS confirmation text and record `send_sms` (simulated in this demo). If the slot was taken →
   record `book_slot` ✗ and retry the LLM once with the updated availability (max 2 LLM calls).
5. If a Prism key is present: call `POST {PRISM_BASE_URL}/v1/voice/cartesia/tts/bytes` (model `sonic-3`,
   voice Jocelyn — Receptionist, `output_format: { container: "wav", sample_rate: 24000, encoding: "pcm_s16le" }`).
   TTS failure does not lose the booking: the call record carries `error: "tts_failed: …"` and `audio: null`.
6. Store the `CallRecord` in KV (`call:<id>`) and return it with the WAV (base64) and updated stats.

## Error shapes (honest failures)

| HTTP | Body | When |
|---|---|---|
| 429 | `{ error: "nexus_cap", message, code: "usage_limit_reached", resetsAt }` | Nexus plan rolling 5-hour cap is active — the UI shows a "cap reached" banner; nothing is fabricated |
| 502 | `{ error: "nexus_error", message, code, status }` | other Fireworks failure |
| 503 | `{ error: "nexus_key_missing" }` / `{ error: "voice_key_missing" }` | server secret not configured |
| 502 | `{ error: "stt_failed" \| "voice_error", message, code, status }` | Prism voice failure |

The browser converts `resetsAt` to local time + a countdown and shows it in the banner. Error bodies never
include the key or the raw provider body (HTTP status + our own message only).

## Secrets + bindings

| Name | Kind | Where |
|---|---|---|
| `FIREWORKS_API_KEY` | Pages secret | `wrangler pages secret put FIREWORKS_API_KEY --project-name ringzero` |
| `PRISM_API_KEY` | Pages secret | `wrangler pages secret put PRISM_API_KEY --project-name ringzero` (value from `~/prism/.prism_key.txt`, piped via stdin) |
| `DESK` | KV namespace | `wrangler kv namespace create DESK` → id in `wrangler.toml` |
| `FIREWORKS_BASE_URL` | plain var | `https://api.fireworks.ai` |
| `PRISM_BASE_URL` | plain var | `https://prism.auraone.ai` |

No secrets live in `wrangler.toml`, `web/`, or any committed file. The Pages Function contains no dynamic
evaluation (`eval` / `new Function`), so no experimental Workers compatibility flag is needed.

## Local development

```bash
npm install && npm run build && npm test          # engine (tsc + 30 vitest tests)
cd web && npm install && npm run build && npm test # dashboard (tsc + vite + 3 tests)
npx wrangler pages dev web/dist --project-name ringzero   # API on :8788 (simulated KV, secrets from .dev.vars or none)
cd web && npm run dev                              # Vite on :5173, proxies /api to :8788
```

Without keys locally: `/api/health` reports `hasNexusKey:false / hasVoiceKey:false`; `/api/turn` returns 503
`nexus_key_missing` and the UI shows the error banner (no canned data path — the product is honest about
missing keys).

## Deploy (Cloudflare Pages)

```bash
source ~/.config/auraone/cloudflare-env.sh
wrangler pages project create ringzero --production-branch main
wrangler kv namespace create DESK            # put the returned id into wrangler.toml
security find-generic-password -s FireworksAI -a fireworks-api-key -w | wrangler pages secret put FIREWORKS_API_KEY --project-name ringzero
cat ~/prism/.prism_key.txt | tr -d '\n' | wrangler pages secret put PRISM_API_KEY --project-name ringzero
wrangler pages deploy web/dist --project-name ringzero --branch main
curl -s https://ringzero.pages.dev/api/health   # check hasNexusKey + hasVoiceKey
```

Secrets can take a short while to propagate to the active deployment; re-run `/api/health` (or redeploy) if a
freshly-set secret still reads false.

## Dashboard behavior (`web/`)

- **Talk = start a live call (auto-send, continuous, End call to hang up)**: one click calls `getUserMedia` and
  captures 16 kHz mono PCM via an `AudioWorklet` (ScriptProcessor fallback). `LiveSttSession`
  (`web/src/lib/liveStt.ts`) does three things at once: (1) streams binary PCM chunks over a Cartesia STT WebSocket
  (`ink-2`, `pcm_s16le`, `cartesia_version=2026-08-14`) authenticated with a 5-minute STT-only access token from
  `/api/stt/token` — transcript chunks (`type: "transcript", is_final: true`) render live in the Caller bubble while
  the caller speaks; (2) runs `VadDetector` (adaptive RMS voice-activity detection) — after 850 ms of silence below
  threshold it sends `finalize` to the socket, waits for the last chunk, and auto-submits the transcript to
  `/api/turn` (15 s monologue cap; 8 s with no speech simply reopens the mic, keeping the call live); (3) keeps the
  PCM for a batch fallback — if the token or socket fails, the buffered WAV is posted to `/api/stt` when the caller
  pauses and auto-send still works (without live partials).
- **Continuous call**: when the reply audio's `ended` event fires (or a reply has no audio), the app immediately
  starts a new `LiveSttSession` for the next utterance — the caller keeps talking without pressing Talk again. The
  previous turn stays on screen while re-listening (with the listening row below it) and its bubbles are replaced
  when the next utterance's live transcript begins; completed turns stay in the Call log and in KV. While a call is
  live the Talk button becomes **End call** (mic icon → hang-up icon; red pulse while listening, calm dark while
  thinking/speaking). Ending the call cancels the mic session, pauses playback, bumps a call-generation counter (stale
  turns, audio callbacks and sessions are ignored), and sets phase `done` (or `idle` if no turn happened). A failed
  turn (e.g. 429 cap) or a mic/STT error also ends the live call with a banner. Typed input is locked during a live
  call. Best-effort note: on unsupported browsers (`AudioWorklet` missing) capture falls back to `ScriptProcessor`.
- **Typed call** (only when not in a live call): the input + `Call →` (or the quick example chips) submit the text
  straight to `/api/turn`; when the reply audio ends the phase becomes `done`.
- **Telemetry**: `Time to first word` is measured in the browser from the caller's last spoken frame (VAD
  `lastSpeechAt`, so it includes the ~0.85 s silence-detection window; for typed calls, the Call click) to the audio
  element's first `playing` event — so it includes finalize + STT + Nexus Auto + TTS. Server timings come back in
  `call.timings` (`sttMs`, `llmMs`, `ttsMs`, `serverMs`); with streaming STT `sttMs` is `finalize` → last
  transcript chunk (partials already arrived during speech), while the batch fallback reports the full `/api/stt`
  call. The served model and token usage come from the Nexus response. Tool calls render as a timeline; the SMS card
  is labeled "simulated in demo".
- **Side panel**: recovered revenue (`bookings × $8,000`, says "assumes a $8,000 average HVAC job"), today's
  calendar (open/booked), and the call log (transcript, outcome badge, served model).
- **Static preview** (Pages unreachable): the page still renders; health shows "connecting…" and an error
  banner explains the API is unreachable. No fake data is injected.
