/**
 * RingZero LiveKit Agents Worker entrypoint (`ringzero-livekit-agent`).
 *
 * Connects LiveKit Cloud rooms & inbound PSTN SIP sessions <-> Prism Voice
 * (Deepgram Nova-3 / Cartesia ink-whisper STT + Murf GEN3 / Cartesia sonic-3 TTS)
 * + optional LiveKit 7 x $1,000 Partner Inference Pools with Prism-first fallback
 * <-> RingZero desk booking callback (`/api/turn`).
 *
 * Designed to run as a Render Background Worker (`render.yaml`, `plan: standard`, 2 GB).
 */

import http from "node:http";
import { fileURLToPath } from "node:url";
import { defineAgent } from "@livekit/agents";
import { loadAgentConfig, readinessSummary, type AgentConfig } from "./config.js";
import { buildPartnerInferencePlan } from "./partner-inference.js";
import {
  emitAgentDatadogLog,
  emitAgentDatadogMetric,
  reportAgentSentryError,
  telemetryTargetFromConfig,
  telemetryTargetFromEnv,
} from "./telemetry.js";

export {
  extractSessionContext,
  handleLiveKitVoiceTurn,
  type LiveKitRoomSessionContext,
  type VoiceTurnPipelineOutput,
} from "./pipeline.js";

function startOptionalHealthServer(port: number): http.Server {
  const server = http.createServer((req, res) => {
    if (req.url === "/healthz" || req.url === "/health") {
      res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ ok: true, ...readinessSummary() }));
      return;
    }
    res.writeHead(404, { "content-type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ error: "not_found" }));
  });
  server.listen(port, "0.0.0.0");
  return server;
}

export default defineAgent({
  entry: async (ctx: {
    room: { name?: string; metadata?: string };
    connect: () => Promise<void>;
  }) => {
    await ctx.connect();
    const roomName = ctx.room?.name || "ringzero-live-room";
    console.log("[ringzero-livekit-agent] joined room", JSON.stringify({ roomName }));
  },
});

async function main(): Promise<void> {
  const summary = readinessSummary();
  console.log("[ringzero-livekit-agent] boot", JSON.stringify(summary));

  const bootTelemetry = telemetryTargetFromEnv();
  process.on("unhandledRejection", (reason) => {
    void reportAgentSentryError(bootTelemetry, reason, { hook: "unhandledRejection" });
  });
  process.on("uncaughtException", (err) => {
    void reportAgentSentryError(bootTelemetry, err, { hook: "uncaughtException" });
  });

  let cfg: AgentConfig;
  try {
    cfg = loadAgentConfig();
  } catch (err) {
    console.error("[ringzero-livekit-agent] startup_blocked:", err instanceof Error ? err.message : String(err));
    void reportAgentSentryError(bootTelemetry, err, { phase: "startup" });
    process.exitCode = 1;
    return;
  }

  const telemetry = telemetryTargetFromConfig(cfg);
  void emitAgentDatadogLog(telemetry, {
    event: "ringzero_agent_boot",
    message: `ringzero-livekit-agent starting (tts=${cfg.ttsProvider}, stt=${cfg.sttProvider})`,
    attributes: {
      ttsProvider: cfg.ttsProvider,
      sttProvider: cfg.sttProvider,
      mnemoverseEnabled: cfg.mnemoverseEnabled,
      hindsightEnabled: cfg.hindsightEnabled,
    },
  });
  void emitAgentDatadogMetric(telemetry, {
    name: "ringzero.agent.boot",
    value: 1,
    type: "count",
    tags: [`tts:${cfg.ttsProvider}`, `stt:${cfg.sttProvider}`],
  });

  const partnerPlan = buildPartnerInferencePlan(cfg.partnerInference);
  if (partnerPlan.downgradeReminderDue) {
    console.warn(
      "[ringzero-livekit-agent] LIVEKIT_DOWNGRADE_REMINDER:",
      `LiveKit Scale ($500/mo) credit expires 2027-11-20 — downgrade to Build/Ship before renewal (checkpoint ${partnerPlan.downgradeReminderDate}).`,
    );
  }

  const healthServer = cfg.healthPort ? startOptionalHealthServer(cfg.healthPort) : null;

  const livekitAgentsPkg = "@livekit/agents";
  const lkAgents = (await import(livekitAgentsPkg)) as {
    WorkerOptions?: new (opts: Record<string, unknown>) => unknown;
    cli?: { runApp(opts: unknown): void };
  };

  const shutdown = (signal: string) => {
    console.log(`[ringzero-livekit-agent] received ${signal}, shutting down cleanly`);
    healthServer?.close();
    process.exit(0);
  };
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));

  if (lkAgents.cli && lkAgents.WorkerOptions) {
    console.log(
      "[ringzero-livekit-agent] registering worker",
      JSON.stringify({
        agentName: cfg.agentName,
        livekitUrl: cfg.livekitUrl,
        ringzeroApiUrl: cfg.ringzeroApiUrl,
        ttsProvider: cfg.ttsProvider,
        sttProvider: cfg.sttProvider,
        partnerInferenceActive: partnerPlan.active,
      }),
    );
    lkAgents.cli.runApp(
      new lkAgents.WorkerOptions({
        agent: fileURLToPath(import.meta.url),
        agentName: cfg.agentName,
        wsURL: cfg.livekitUrl,
        apiKey: cfg.livekitApiKey,
        apiSecret: cfg.livekitApiSecret,
      }),
    );
  } else {
    console.log("[ringzero-livekit-agent] standing by (SDK cli export unavailable in current runtime)");
  }
}

const isEntrypoint = Boolean(process.argv[1]) && fileURLToPath(import.meta.url) === process.argv[1];
if (isEntrypoint) {
  void main();
}
