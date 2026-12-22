/**
 * RingZero LiveKit Agents Worker entrypoint (`ringzero-livekit-agent`).
 *
 * Connects LiveKit Cloud rooms & inbound PSTN SIP sessions <-> Prism Cartesia
 * (`ink-whisper` STT + `sonic-3` TTS) <-> RingZero desk booking callback (`/api/turn`).
 *
 * Designed to run as a Render Background Worker (`render.yaml`, `plan: standard`, 2 GB).
 */

import http from "node:http";
import { loadAgentConfig, readinessSummary, type AgentConfig } from "./config.js";
import { dispatchTurnToRingZeroDesk, type DeskCallbackResult } from "./desk-bridge.js";
import { recallCallerViaPrism, synthesizeViaPrism, transcribeViaPrism } from "./prism-voice.js";

export interface LiveKitRoomSessionContext {
  roomName: string;
  participantIdentity: string;
  callerPhone?: string;
  tenantId?: string;
  businessName?: string;
}

export interface VoiceTurnPipelineOutput {
  transcript: string;
  sttMs: number;
  desk: DeskCallbackResult;
  ttsWav: Uint8Array;
  ttsMs: number;
  priorMemories: string[];
}

/**
 * Extract SIP caller phone & tenant metadata from LiveKit room / participant attributes.
 */
export function extractSessionContext(params: {
  roomName: string;
  roomMetadata?: string;
  participantIdentity: string;
  participantAttributes?: Record<string, string>;
}): LiveKitRoomSessionContext {
  let meta: Record<string, unknown> = {};
  if (params.roomMetadata) {
    try {
      const parsed: unknown = JSON.parse(params.roomMetadata);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        meta = parsed as Record<string, unknown>;
      }
    } catch {
      // ignore non-JSON room metadata
    }
  }

  const attrs = params.participantAttributes ?? {};
  const callerPhone =
    attrs["sip.phoneNumber"] ||
    attrs["sip.trunkPhoneNumber"] ||
    (typeof meta.callerPhone === "string" ? meta.callerPhone : undefined);
  const tenantId = typeof meta.tenantId === "string" ? meta.tenantId : undefined;
  const businessName = typeof meta.businessName === "string" ? meta.businessName : undefined;

  return {
    roomName: params.roomName,
    participantIdentity: params.participantIdentity,
    ...(callerPhone ? { callerPhone } : {}),
    ...(tenantId ? { tenantId } : {}),
    ...(businessName ? { businessName } : {}),
  };
}

/**
 * Execute one full voice turn for a LiveKit room or SIP caller:
 *   caller audio -> Prism Cartesia STT (`ink-whisper`)
 *                -> optional Prism Mnemoverse caller recall
 *                -> RingZero `/api/turn` desk prompt + KV DESK booking
 *                -> Prism Cartesia TTS (`sonic-3`) if desk audio wasn't returned
 */
export async function handleLiveKitVoiceTurn(
  cfg: AgentConfig,
  session: LiveKitRoomSessionContext,
  audioBytes: Uint8Array,
  mime = "audio/wav",
  fetchImpl: typeof fetch = fetch,
): Promise<VoiceTurnPipelineOutput> {
  const sttOut = await transcribeViaPrism(cfg, audioBytes, mime, "caller.wav", fetchImpl);
  const priorMemories = session.callerPhone
    ? await recallCallerViaPrism(cfg, session.callerPhone, sttOut.text, session.tenantId, fetchImpl)
    : [];

  const desk = await dispatchTurnToRingZeroDesk(
    cfg,
    {
      transcript: sttOut.text,
      sttMs: sttOut.sttMs,
      ...(session.callerPhone ? { callerPhone: session.callerPhone } : {}),
      roomName: session.roomName,
      ...(session.tenantId ? { tenantId: session.tenantId } : {}),
    },
    fetchImpl,
  );

  if (desk.audioBase64) {
    const buf = Uint8Array.from(Buffer.from(desk.audioBase64, "base64"));
    return {
      transcript: sttOut.text,
      sttMs: sttOut.sttMs,
      desk,
      ttsWav: buf,
      ttsMs: 0,
      priorMemories,
    };
  }

  const ttsOut = await synthesizeViaPrism(cfg, desk.reply, fetchImpl);
  return {
    transcript: sttOut.text,
    sttMs: sttOut.sttMs,
    desk,
    ttsWav: ttsOut.wav,
    ttsMs: ttsOut.ttsMs,
    priorMemories,
  };
}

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

async function main(): Promise<void> {
  const summary = readinessSummary();
  console.log("[ringzero-livekit-agent] boot", JSON.stringify(summary));

  let cfg: AgentConfig;
  try {
    cfg = loadAgentConfig();
  } catch (err) {
    console.error("[ringzero-livekit-agent] startup_blocked:", err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
    return;
  }

  const healthServer = cfg.healthPort ? startOptionalHealthServer(cfg.healthPort) : null;

  // Bind to @livekit/agents worker runtime when LiveKit credentials are live.
  // Dynamic import keeps unit testing and Render builds clean and explicit.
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
      JSON.stringify({ agentName: cfg.agentName, livekitUrl: cfg.livekitUrl, ringzeroApiUrl: cfg.ringzeroApiUrl }),
    );
    lkAgents.cli.runApp(
      new lkAgents.WorkerOptions({
        agentName: cfg.agentName,
        wsURL: cfg.livekitUrl,
        apiKey: cfg.livekitApiKey,
        apiSecret: cfg.livekitApiSecret,
        entrypoint: async (ctx: {
          room: {
            name?: string;
            metadata?: string;
            on?: (event: string, listener: (...args: unknown[]) => void) => void;
          };
          connect: () => Promise<void>;
        }) => {
          await ctx.connect();
          const roomName = ctx.room?.name || "ringzero-live-room";
          console.log("[ringzero-livekit-agent] joined room", JSON.stringify({ roomName }));
        },
      }),
    );
  } else {
    console.log("[ringzero-livekit-agent] standing by (SDK cli export unavailable in current runtime)");
  }
}

const isEntrypoint = process.argv[1] && new URL(import.meta.url).pathname.endsWith(process.argv[1].replace(/^\.\//, ""));
if (isEntrypoint) {
  void main();
}
