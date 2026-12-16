# RingZero — HackerSquad submission packet

> Everything here is ready to paste into the HackerSquad submission form when it opens **Fri Dec 18**.
> Hard deadline: **Sun Dec 20, 11:59 PM PT = Mon Dec 21, 07:59 UTC.** Submit early and save a timestamped copy.

## Form fields

| Field | Value |
|---|---|
| Project name | **RingZero** |
| Tagline | Answer on the first ring — an AI voice front desk that answers every call, books the job, and never puts anyone on hold, with real latency measured on screen. |
| Event | Fireworks Ultra-fast Buildathon (Dec 14–20, 2026) |
| Track | **Startup** |
| Model option | **Nexus Auto — open-weights-only** (Fireworks-hosted open models) |
| Builder | Gurbaksh Chahal (solo) |
| Registration email | gchahal@auraone.ai (registered & approved Dec 11; Nexus Pass claimed Dec 15) |
| Coding agent | Nexus-connected agent harness (opencode + deepseek harnesses via Nexus Auto) and the orchestrating coding agent used to build this repo |
| Public repo | https://github.com/gchahal1982/ringzero |
| Live app | https://ringzero.pages.dev |
| Demo video | **[TO RECORD — human speaker, Gurbaksh's own voice; upload and paste link here]** |

## Project overview (copy-paste)

**The problem — and who has it.** When your AC dies in July, you call three HVAC companies. Whoever answers
wins the $8,000 job; the other two just paid for a missed call. Local service businesses — HVAC, plumbing,
electrical — live or die by the phone, and they miss a large share of calls.

**What RingZero does.** RingZero is an AI voice front desk for those businesses. A caller presses Talk once
(or calls the line) and asks a question: "My AC is out, can someone come today?" Cartesia **ink-2** streams the
transcript live over a WebSocket (via a 5-minute, STT-only token minted server-side) while the caller talks; a
local voice-activity detector hears the pause and sends the turn automatically — there is no Stop button. The
call stays live: after each spoken answer the mic reopens by itself, so the caller can keep asking follow-ups
without pressing Talk again, until they tap **End call**.
Fireworks **Nexus Auto** (`model: "auto"`, Fireworks-hosted open-weight models) reads the caller's words and
returns a short spoken answer plus a structured decision for the booking tools, the server runs
`check_availability` → `book_slot` → `send_sms`, and Cartesia **sonic-3** speaks the reply back. The dashboard
shows the live transcript, the agent's reply, the real **time-to-first-word** meter, per-step latency
(STT / Nexus Auto / TTS), the served model from the `x-firerouter-served-model` header, token usage, a
tool-call timeline, the booked slot, the SMS confirmation, a call log, and a recovered-revenue counter
(`$299/mo`; one recovered `$8,000` job pays for 26 months).

**How we used Fireworks Nexus.** Every turn is served by Nexus Auto on the OpenAI-compatible Fireworks API;
the product records which open model served the step from the response header, with latency and tokens. The
build itself is agent-driven: opencode + deepseek harnesses routed through Nexus Auto were used alongside the
orchestrating coding agent, with an orchestrating agent and subagents writing the repo. Keys live only as
Cloudflare Pages secrets in the Pages Function; nothing is exposed to the client.

**Honest limits.** Apex Air & Heat is a fictional demo business; its calendar is today's two demo windows
(2–4 PM, 4–6 PM) in KV. The SMS confirmation is simulated in-app (no SMS gateway). Time-to-first-word is
measured in the browser from the caller's last spoken frame (including the ~0.85s end-of-speech silence window)
to the audio element playing; STT / Nexus Auto / TTS timings are measured per call (with streaming STT, `sttMs`
is finalize → last transcript chunk; the batch fallback reports the full `/api/stt` call).
While the Nexus plan's rolling 5-hour usage cap is active, `/api/turn` returns 429 and the UI shows an honest
"cap reached" banner — nothing is fabricated. Typed input is offered as an accessible alternative to the mic.
Revenue math assumes an $8,000 average HVAC job. Measured live on 2026-12-16: browser time-to-first-word
2.7–6.1s, including a one-click auto-send run at 4.16s (silence detection ~0.85s + STT finalize 0.11s + Nexus
Auto 1.08s + TTS 1.00s), with live transcript chunks rendering at 3.0–4.1s while the caller was still speaking,
and a continuous-call run (one Talk click, two turns, End call) at 4.36s / 4.42s — the dashboard shows these
measured values on screen; it is not sub-second and does not claim to be. See `evidence/` for the real logs.

## Required submission materials (rules §6) — status

- [x] **Project overview** — above.
- [x] **Public GitHub repository** — https://github.com/gchahal1982/ringzero (public).
- [ ] **Demo video on HackerSquad** — MUST include a human speaker; AI-generated voiceover makes the entry
      ineligible. Record from `DEMO-SCRIPT.md` (4 required beats); run the project on screen with a real
      input; say "My favorite feature about Fireworks Nexus is…" with an example from the build. **Owner: Gurbaksh.**
- [x] **Builder + track info** — table above.
- [ ] **Private Nexus usage proof** — redacted Nexus dashboard screenshot from the registered account showing
      models used, usage/spend during the build window, and estimated savings, plus a short note linking the
      builder's Nexus activity to the project. Capture from https://app.fireworks.ai/nexus/home + settings/billing,
      redact email/payment details, attach through the organizers' private channel. **Owner: Gurbaksh.**
- [x] **Honest evidence + limits** — `evidence/`, README "Honest limits", AI-assistance disclosure.
- [x] **Timestamped copy** — tag the submitted commit: `git tag submission-2026-12-xx <sha>`.

## Files for the submission

| What | Where |
|---|---|
| Live dashboard | https://ringzero.pages.dev |
| Source | https://github.com/gchahal1982/ringzero |
| Evidence (live run record, WAV, screenshots, telemetry) | repo `evidence/` |
| Verified event + technical facts | repo `FACTS.md` |
| Demo video script (4 required beats) | repo `DEMO-SCRIPT.md` |
| Registration proof summary | repo `evidence/registration.md` |

## Submit steps (when the form is live)

1. Open the HackerSquad submission form from the organizer email / Discord.
2. Pick **Startup** track + **Nexus Auto — open-weights-only**; builder Gurbaksh Chahal.
3. Paste the project overview; paste the repo + live URL; paste the demo video link.
4. Upload/link the redacted Nexus dashboard screenshot via the private channel.
5. Submit, screenshot the confirmation, and record UTC time.
6. Keep the submitted commit accessible and unchanged through judging (Dec 21).

## Verify before submitting

```bash
curl -s https://ringzero.pages.dev/api/health   # {"ok":true,"hasNexusKey":true,"hasVoiceKey":true,...}
curl -sI https://github.com/gchahal1982/ringzero | head -1   # HTTP/2 200
```
