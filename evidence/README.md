# Evidence — RingZero

Everything here comes from real, live runs against the deployed stack (Fireworks Nexus Auto + Prism Cartesia
voice). Nothing is canned or estimated.

- `runs/` — committed live-run records: call JSON (transcript, reply, served model, tokens, timings, tool
  calls, booking, SMS) and the synthesized WAV from the CLI; the deployed `/api/turn` record summary + WAV.
- `screenshots/` — headless-Chromium captures of the live dashboard, before and after the live run.
- `registration.md` — registration + Nexus Pass email evidence summary (no secrets).
- `raw/` — gitignored scratch output.

See `FACTS.md` for the verified timeline and `README.md` → "Measured live run" for numbers.
