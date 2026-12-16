# Demo video script — RingZero (Buildathon Rules §6 beat order)

Requirements: explain the problem, run the project on screen with a real input, show a specific way Nexus
was used. **A human speaker is mandatory — AI voiceover disqualifies the entry.** Speak in your own words;
this is a beat sheet, not a teleprompter. Target ~3 minutes, 1080p+.

Have open: https://ringzero.pages.dev in a logged-out browser, mic allowed, and the repo (README) in a tab.
Before recording: make sure the demo calendar is fresh for the day (the calendar is per-day; if the
2–4 PM window is already booked from a prior run, the agent will offer the next open window — fine, or clear
the KV key below to get the 2–4 PM slot on camera):

```bash
# optional: clear today's demo bookings (fresh calendar)
source ~/.config/auraone/cloudflare-env.sh
wrangler kv key list --binding DESK --prefix "book:" --remote   # inspect
wrangler kv key delete --binding DESK --key "book:YYYY-MM-DD" --remote
```

## Beat 1 — The problem (~30s)

> When your AC dies in July, you call three HVAC companies. Whoever answers wins the $8,000 job. The other
> two businesses just paid for a missed call. Local service businesses — HVAC, plumbing, electrical — live or
> die by the phone, and they miss a quarter of their calls.

Show: the hero ("Answer on the first ring.") and the missed-call math card ($8,000 job vs $299/mo).

## Beat 2 — Walkthrough and how Nexus is used (~45s)

> RingZero is an AI voice front desk. You press Talk and say a question — the audio is transcribed by
> Cartesia ink-whisper, then Fireworks Nexus Auto — model "auto", open-weights-only routing — reads the
> caller's words and makes the booking decision through my tools. Cartesia sonic-3 speaks the answer back.
> The keys stay server-side in Cloudflare Pages Functions. Every turn records which model Nexus routed to,
> from the x-firerouter-served-model header, plus latency and tokens.

Show: scroll to the tool-call timeline and the telemetry strip; point at "Nexus Auto" and the served-model chip.

## Beat 3 — Working demo with a real input (~75s)

Do: press **Talk** in the browser, say *"My AC is out, can someone come today?"* — tap **Stop**.

Narrate as it happens:
- the transcript appears,
- the agent answers out loud and the booked slot chip appears (e.g. *Booked · 2:00 PM – 4:00 PM*),
- point at the **Time to first word** meter — read the measured number on screen (live runs 2026-12-16 measured 2.7–6.1s; Nexus Auto is 1.2–4.0s of that),
- the tool timeline: `check_availability → book_slot(2:00 PM – 4:00 PM) ✓ → send_sms`,
- the SMS confirmation card (say honestly: "the text is simulated in this demo"),
- the Recovered revenue card flipping to **$8,000** and the Call log entry.

Optional second call — type *"What's your diagnostic fee?"* → the agent answers without booking, showing it
only books when there is a job.

Then show the repo README / tests: `npx vitest run` — 31 passing.

## Beat 4 — "My favorite feature about Fireworks Nexus is…" (~30s)

> My favorite feature about Fireworks Nexus is Auto — I never picked a model, and Nexus routed this call
> to a Fireworks-hosted open-weight model, deepseek-v4p1-flash-1214-ultrafast, chosen per call by the router.
> The x-firerouter-served-model header told me exactly which model served the step, with token usage and
> latency — and a single turn still checked the calendar, booked 2–4 PM, queued the text confirmation and
> spoke the answer back.

## Close (~10s)

> RingZero: answer on the first ring. Repo and live demo are linked in the submission.

## Pre-record checklist

- [ ] Dashboard warm: https://ringzero.pages.dev shows "Nexus Auto live" + "Cartesia sonic-3 live"
- [ ] Demo calendar fresh for today (no leftover bookings blocking 2–4 PM) if you want the exact 2–4 PM line
- [ ] Mic allowed; speakers audible in screen recording (system audio captured)
- [ ] Know the actual served model + measured time-to-first-word from `evidence/live-browser-session.json` (live runs 2026-12-16: 2.7–6.1s, typical ≈3s)
- [ ] Human speaker — you, natural, unscripted; no AI voiceover
- [ ] No secrets on screen (no keychain, no .prism_key.txt, no terminal with env values)
- [ ] Upload to HackerSquad with the repo + live links; keep a timestamped copy
