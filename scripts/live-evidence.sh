#!/usr/bin/env bash
# Capture live RingZero evidence:
#   1) CLI: Fireworks Nexus Auto + Prism Cartesia voice -> evidence/runs/call-*.json/.wav
#   2) Deployed: POST /api/turn once (records a real booking in the dashboard DESK KV),
#      saves a trimmed record + the WAV to evidence/runs/.
# Requires FIREWORKS_API_KEY and PRISM_API_KEY in the environment (never stored here).
set -euo pipefail
cd "$(dirname "$0")/.."

if [ -z "${FIREWORKS_API_KEY:-}" ] || [ -z "${PRISM_API_KEY:-}" ]; then
  echo "set FIREWORKS_API_KEY and PRISM_API_KEY first" >&2
  exit 2
fi

npm run build --silent
node dist/src/cli.js call --text "My AC is out, can someone come today?" --out evidence/runs

mkdir -p evidence/raw evidence/runs
curl -sS --max-time 90 -o evidence/raw/deployed-turn-full.json -w "deployed /api/turn HTTP %{http_code} time %{time_total}s\n" \
  -X POST https://ringzero.pages.dev/api/turn \
  -H 'content-type: application/json' \
  -d '{"transcript":"My AC is out, can someone come today?"}'

node - <<'NODE'
const fs = require("node:fs");
const full = JSON.parse(fs.readFileSync("evidence/raw/deployed-turn-full.json", "utf8"));
if (!full.ok) {
  console.error("deployed turn failed:", JSON.stringify(full).slice(0, 400));
  process.exit(1);
}
const stamp = String(full.call.startedAt).replace(/[:.]/g, "-");
const base = "evidence/runs/deployed-call-" + stamp;
const audioBytes = full.audio ? Buffer.from(full.audio.base64, "base64") : null;
fs.writeFileSync(
  base + ".json",
  JSON.stringify(
    {
      source: "deployed https://ringzero.pages.dev/api/turn",
      call: full.call,
      stats: full.stats,
      slots: full.slots,
      audio: full.audio ? { mime: full.audio.mime, durationSec: full.audio.durationSec, bytes: audioBytes.length } : null,
    },
    null,
    2,
  ) + "\n",
);
if (audioBytes) fs.writeFileSync(base + ".wav", audioBytes);
console.log(
  "saved deployed evidence",
  full.call.id.slice(0, 8),
  "· booking:",
  full.call.booking ? full.call.booking.slot : "(none)",
  "· served:",
  full.call.servedModel,
);
NODE
