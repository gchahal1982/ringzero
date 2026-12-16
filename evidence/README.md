# Evidence — RingZero

Everything here comes from real, live runs against the deployed stack (Fireworks Nexus Auto + Prism Cartesia
voice). Nothing is canned or estimated.

- `runs/` — committed live-run records: call JSON (transcript, reply, served model, tokens, timings, tool
  calls, booking, SMS) and the synthesized WAV from the CLI; the deployed `/api/turn` record summary + WAV.
- `screenshots/` — headless-Chromium captures of the live dashboard, before and after the live run. `live3-*.png`
  show the continuous call: live transcript, turn 1 booked 2–4 PM, mic auto-reopened with **End call**, turn 2
  booked 4–6 PM, and the ended call.
- `live-browser-continuous.json` — DOM-state timeline of the continuous-call headless run (one Talk click,
  auto re-listen after the reply audio, second turn auto-booked, **End call** → call complete, stayed ended).
- `registration.md` — registration + Nexus Pass email evidence summary (no secrets).
- `raw/` — gitignored scratch output.

See `FACTS.md` for the verified timeline and `README.md` → "Measured live run" for numbers.
