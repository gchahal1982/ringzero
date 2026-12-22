# RingZero LiveKit Agents Worker (`ringzero-livekit-agent`)

Persistent WebRTC & PSTN/SIP voice worker for **RingZero** (`https://ringzero.auraone.ai`), deployed on **Render** (`../render.yaml`, `plan: standard`, 2 GB RAM, ~$25/mo inside AuraOne's `$5,000` Render credit pool).

## Why This Worker Exists

Cloudflare Pages Functions handle RingZero's HTTP API, KV booking store (`DESK`), Stripe billing, and Web Crypto LiveKit JWT minting (`POST /api/voice/livekit-token`), but cannot maintain long-lived WebRTC or SIP media streams. This worker bridges:

1. **LiveKit Cloud Rooms & Inbound PSTN SIP Trunks** (`$17K` LiveKit Cloud pool, provisioned per `$299/mo` tenant via `POST /api/telephony/provision`).
2. **Kiro Prism Voice & Caller Memory** (`https://prism.auraone.ai/v1/voice/cartesia/*` for `ink-whisper` STT + `sonic-3` TTS and `/v1/mnemoverse/*` for repeat-caller recognition, authenticated strictly via `X-Prism-Key`).
3. **RingZero Desk Prompt & Booking Callback** (`POST https://ringzero.auraone.ai/api/turn`), keeping KV `DESK` slots, call logs, SMS confirmations, PyAI reminders, and Mixpanel/PostHog telemetry synchronized.

## Required Environment Variables (Set in Render as `sync: false`)

| Variable | Purpose |
|---|---|
| `LIVEKIT_URL` | LiveKit Cloud WebSocket URL (`wss://<project>.livekit.cloud`) |
| `LIVEKIT_API_KEY` | LiveKit Cloud API key |
| `LIVEKIT_API_SECRET` | LiveKit Cloud API secret |
| `PRISM_API_KEY` | Kiro Prism key (`X-Prism-Key` — routes Cartesia & Mnemoverse with zero vendor keys) |
| `FIREWORKS_API_KEY` | Optional direct Nexus fallback key |
| `RINGZERO_AGENT_CALLBACK_TOKEN` | Shared callback auth token for RingZero desk callbacks |
| `MIXPANEL_TOKEN` | Optional Mixpanel server telemetry token |
| `NANGO_SECRET_KEY` | Optional Nango secret for calendar/FSM booking sync |
| `PYAI_API_KEY` | Optional PyAI key for outbound booking confirmations |

Non-secret defaults (`PRISM_BASE_URL`, `RINGZERO_API_URL`, `LIVEKIT_AGENT_NAME`, `PRISM_MNEMOVERSE_ENABLED`) are set in `../render.yaml`.

## Local Development

```bash
cd agent
npm install
npm run typecheck
npm run build
npm run check:env
```

## Render Blueprint Deployment & Wind-Down Checkpoint

Deploy from repository root using `../render.yaml` via Render Blueprints:

- Service type: `worker` (`plan: standard`, 2 GB, `~$25/mo`, strictly within `$400/mo` combined Render cap).
- **Wind-down checkpoint (`2027-10-15`):** Audit remaining Render credit balance 16 days before the `2027-10-31` expiry and migrate or renew before any cash overage bills.
