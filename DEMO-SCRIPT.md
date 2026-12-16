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
> Cartesia ink-2 streams the transcript live while the caller talks, then Fireworks Nexus Auto — model "auto",
> open-weights-only routing — reads the caller's words and makes the booking decision through my tools. When the
> caller pauses for about a second, the turn sends itself — no Stop button. Cartesia sonic-3 speaks the answer
> back. The keys stay server-side in Cloudflare Pages Functions; the browser only ever gets a five-minute STT-only
> token. Every turn records which model Nexus routed to, from the x-firerouter-served-model header, plus latency
> and tokens.

Show: scroll to the tool-call timeline and the telemetry strip; point at "Nexus Auto" and the served-model chip.

## Beat 3 — Working demo with a real input (~75s)

Do: press **Talk** in the browser and say *"My AC is out, can someone come today?"* — then pause and don't touch anything. The transcript streams live while you talk, and the turn sends itself on the pause (there is no Stop button). After the answer plays, don't press Talk again — just keep talking: say *"What's your diagnostic fee?"* and pause; the call stays live and auto-sends the follow-up. Tap **End call** to hang up.

Narrate as it happens:
- the Caller bubble fills in live while you are still speaking ("My" → "My AC's out" → "My AC's out, can someone come…"),
- you pause for about a second and it sends itself — no click,
- the agent answers out loud and the booked slot chip appears (e.g. *Booked · 2:00 PM – 4:00 PM*),
- point at the **Time to first word** meter — read the measured number on screen (live runs 2026-12-16 measured 2.7–6.1s; Nexus Auto is 1.2–4.0s of that),
- the tool timeline: `check_availability → book_slot(2:00 PM – 4:00 PM) ✓ → send_sms`,
- the SMS confirmation card (say honestly: "the text is simulated in this demo"),
- the Recovered revenue card flipping to **$8,000** and the Call log entry,
- then the mic reopens by itself (the card shows `ON CALL · LISTENING` and the button now reads **End call**) —
  say a follow-up without touching Talk: *"What's your diagnostic fee?"* → the agent answers without booking,
  showing it only books when there is a job.
- tap **End call** once → `CALL COMPLETE`; the button returns to **Talk**.

Typed alternative (only when not in a call): type *"What's your diagnostic fee?"* → the same turn pipeline minus STT.

Then show the repo README / tests: `npx vitest run` — 35 passing (root; 11 more in `web/`).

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
- [ ] Say the sentence, then just pause (~1s) — the turn auto-sends and the live transcript fills in while you speak (no Stop button exists)
- [ ] After the answer, keep talking for the follow-up without clicking Talk; the button reads **End call** until you tap it
- [ ] Know the actual served model + measured time-to-first-word from `evidence/live-browser-continuous.json` (continuous call 15:46 UTC: turn 1 4.36s, turn 2 4.42s incl. ~0.85s silence detection each; auto re-listen 12.2s after the Talk click; live runs 2026-12-16: 2.7–6.1s, typical ≈3s)
- [ ] Human speaker — you, natural, unscripted; no AI voiceover
- [ ] No secrets on screen (no keychain, no .prism_key.txt, no terminal with env values)
- [ ] Upload to HackerSquad with the repo + live links; keep a timestamped copy
