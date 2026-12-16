# FACTS — RingZero (Fireworks Ultra-fast Buildathon)

Verified 2026-12-16 (PT). Sources: live mailbox via Composio Workgroup (`gchahal@auraone.ai`), the official
rules/homepage, and measured API probes (below). No secrets or tokenized links are reproduced here.

## Event

- **Fireworks Ultra-fast Buildathon** — Fireworks AI × HackerSquad, online, **Dec 14–20 2026**.
- Submissions due **Sun Dec 20 11:59 PM PT = Mon Dec 21 07:59 UTC**. HackerSquad form scheduled to open **Fri Dec 18**.
- Tracks: Indie or Startup (solo or up to 5). Model options: Nexus Auto (open + closed) or **Nexus Auto — open-weights-only**.
- Prizes: up to $100K. Startup open-weight stream: 1st $16,000 / 2nd $7,000 / 3rd $4,000. Token count/spend/savings earn **zero** judging points.
- Required (§6): project overview; public GitHub repo; demo video on HackerSquad — **human speaker required, AI voiceover disqualifies**; builder/track info; redacted Nexus dashboard screenshot (models, usage/spend, estimated savings) + note; honest evidence; prior-work + AI-assistance disclosure; links live through judging.
- Video beats (official /what-to-submit): (1) the problem; (2) walkthrough incl. how Fireworks Nexus was used with the coding agent + model option; (3) working demo with a real input; (4) say "My favorite feature about Fireworks Nexus is…" + an example from the build.

## Registration state (from the live mailbox)

- Registration **approved** — "Your Fireworks Ultra-fast Buildathon registration is approved!" (2026-12-11 22:46 UTC).
- Registration mailbox: `gchahal@auraone.ai` (Nexus account email).
- **Nexus Pass active** — "Welcome to Nexus Pass" (2026-12-15 01:39 UTC): free week of Nexus Pro through **Tue Dec 22 2026 23:59 UTC**, no card charge.
- Today's organizer email (2026-12-16 09:42 UTC): **Builder Intro video due 7 PM PT today** → Nexus Reset; 100 intros keeps Ultra-fast on through Sunday.
- **Human-only items (flag, not automated):** Builder Intro (7 PM PT today), demo video narration (Gurbaksh's real voice — AI voiceover disqualifies), redacted Nexus dashboard screenshot, final HackerSquad submission (form opens Dec 18).
- Naming: `firstring.pages.dev` already belongs to an existing AI voice dispatch product — the product was named **RingZero** (`ringzero.pages.dev`, `gchahal1982/ringzero`).

## Measured technical facts (2026-12-16 probes)

- **Nexus Auto:** POST `https://api.fireworks.ai/inference/v1/chat/completions`, model `"auto"`. Served model from response header `x-firerouter-served-model`; usage from `body.usage`. A 1-token probe earlier in the day routed to `deepseek-v4p1-flash-1214-ultrafast`.
- **Nexus rolling 5-hour usage cap** hit 2026-12-16: HTTP 429 `usage_limit_reached`, `resets_at = 1797432358` → **2026-12-16 14:45:58 UTC (6:45:58 AM PT)**.
- **Prism voice lanes** (header `X-Prism-Key`; base `https://prism.auraone.ai`):
  - Cartesia voices: GET `/v1/voice/cartesia/voices` → 200 in ~345 ms. Selected **Jocelyn — Receptionist (Realistic)**, id `6c6e47ac-862e-45ed-9c18-4b5882baa605`.
  - Cartesia TTS: POST `/v1/voice/cartesia/tts/bytes` with `model_id: "sonic-3"` and `output_format: { container: "wav", sample_rate: 24000, encoding: "pcm_s16le" }` (encoding is required; omitting it → provider 400). `"Yes, we can come today."` → 200 `audio/wav` in **407 ms**; a 2-sentence reply ~590–900 ms. `/tts/sse` first chunk 460–590 ms (not needed for single-shot playback).
  - Cartesia STT (batch): POST `/v1/voice/cartesia/stt` multipart (`file`, `model=ink-whisper`, `language=en`) → 200 in **263–381 ms**; accepts 24 kHz WAV and **webm/opus** (Chrome MediaRecorder) — `"Yes, we can come today."` transcribed exactly. Still used by the CLI `--audio` path and as the browser fallback.
  - Cartesia STT (streaming, browser): `POST /v1/voice/cartesia/access-token` via Prism with header `Cartesia-Version: 2026-08-14` and body `{"grants":{"stt":true},"expires_in":300}` → `{`token`}` (JWT, len 260). Browser opens `wss://api.cartesia.ai/stt/websocket?model=ink-2&encoding=pcm_s16le&sample_rate=<ctx>&cartesia_version=2026-08-14&access_token=<token>`, sends raw binary PCM chunks (~100 ms), then text `"finalize"`. `ink-2` emits cumulative `{type:"transcript", is_final:true, text}` chunks roughly every 0.6–1 s while the caller speaks (probe: " My" @2.6s, " AC's out" @3.2s, ", can someone come today" @4.3s, "?" after finalize) plus `flush_done`; it does NOT finalize on silence by itself → local VAD + `finalize`. `ink-whisper` on the WS emits a single final after `max_silence_duration_secs` (no partials). `ink-2` in the 16:1xx probe heard "AC's out" as "AC's out"; the live browser run's final transcript was exact: "My AC's out, can someone come today?".
- **Cloudflare:** account `bd3fbe37a66521e496ea1b90f669f8b7` (VeerOne); Pages project `ringzero`; KV binding `DESK`; both secrets set; `GET /api/health` → `{ hasNexusKey: true, hasVoiceKey: true }`.

## Live run log (measured only, after cap reset 2026-12-16 14:45:58 UTC)

- **CLI live call 14:54:29 UTC** (`evidence/runs/call-2026-12-16T14-54-29-856Z-099e7066.json` + `.wav`): reply "You're booked for 2:00 PM to 4:00 PM today. The text confirmation is on the way." · served `deepseek-v4p1-flash-1214-ultrafast` · tokens 492 (383 in / 109 out) · llm 2154ms · tts 881ms · server 3154ms · booked 2:00 PM – 4:00 PM · audio 5.06s.
- **Deployed `POST /api/turn` 14:54:33 UTC** (`evidence/runs/deployed-call-2026-12-16T14-54-33-117Z.json` + `.wav`): HTTP 200 · 485 tokens · llm 1959ms · tts 880ms · server 3184ms · booked 2:00 PM – 4:00 PM · audio 4.13s.
- **Live browser session 14:58 UTC** (`evidence/live-browser-session.json`, screenshots `evidence/screenshots/live-*.png`): mic call — STT 370ms, Nexus Auto 3.95s, TTS 788ms, time-to-first-word 6.10s, booked 2–4 PM, reply "You're booked for 2:00 to 4:00 PM today. The text confirmation is on the way."; typed info call — TTFF 2.96s, answer "$89, credited toward your repair", no booking; call log 2 entries, recovered $8,000.
- **Earlier browser mic call 14:55 UTC**: STT 485ms, Nexus Auto 1.15s, TTS 741ms, TTFF 3.17s, booked 2–4 PM.
- **Live browser one-click auto-send 15:21 UTC** (`evidence/live-browser-autosend.json`, screenshots `evidence/screenshots/live2-listening.png`, `live2-reply.png`, `live2-info.png`): clicked Talk once; live transcript rendered while speaking at 3.0s `My`, 3.5s `My AC's out`, 4.1s `My AC's out, can someone come`; button showed `Listening` (disabled, no Stop); auto-submitted on ~0.85s silence with no second click; final transcript "My AC's out, can someone come today?"; reply "You're booked for 2:00 to 4:00 PM today. The text confirmation is on the way."; booked 2:00 PM – 4:00 PM; TTFF **4.16s** (STT finalize→last chunk 105ms, Nexus Auto 1.08s, TTS 997ms; 485 tokens; served `deepseek-v4p1-flash-1214-ultrafast`); audio 4.4s; recovered $8,000. Typed info call same session: TTFF 2.82s, "$89, credited toward your repair", no booking.
- **Live browser continuous call 15:46 UTC** (`evidence/live-browser-continuous.json`, screenshots `evidence/screenshots/live3-*.png`): 2 clicks total (Talk, then End call). Turn 1: live transcript "my" @2.9s → "my AC's out" @3.4s → auto-submitted ~4.1s; booked 2:00 PM – 4:00 PM; TTFF 4.36s (STT finalize 70ms, Nexus Auto 1437ms, TTS 983ms); 4.3s audio. Reply audio ended at ~12.2s → UI auto-returned to `ON CALL · LISTENING` with the previous reply still visible and button "End call" (no click). Turn 2: live transcript from 14.7s → auto-booked 4:00 PM – 6:00 PM at 19.7s; TTFF 4.42s (STT 90ms, Nexus 1414ms, TTS 835ms); 6.1s audio. Click End call at ~30.8s → `CALL COMPLETE`, button back to "Talk", input enabled; 11s later still ended (no re-listen, no new turns). Final KV: 2 calls, 2 bookings, $16,000 recovered.
- **Measured range**: Nexus Auto 1.2–4.0s · Cartesia TTS 0.6–1.2s · browser time-to-first-word 2.7–6.1s (typical ≈3s; the auto-send run adds the ~0.85s silence-detection window to the browser clock). Not sub-second — reported honestly on screen.
- **KV note**: Cloudflare KV `list()` lagged the write during the first browser capture; fixed by also writing a `calls:recent` index key and merging the returned call client-side, so the call log shows immediately.
