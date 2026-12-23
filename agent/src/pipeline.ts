/**
 * Pure voice-turn pipeline for ringzero-livekit-agent.
 *
 * Bridges LiveKit room / SIP caller audio <-> Prism Voice (Deepgram Nova-3 /
 * Cartesia ink-whisper STT + Murf GEN3 / Cartesia sonic-3 TTS) and optional
 * LiveKit 7 x $1,000 Partner Inference Pools with Prism-first fallback <->
 * RingZero `/api/turn` desk booking callbacks.
 */

import type { AgentConfig } from "./config.js";
import { dispatchTurnToRingZeroDesk, type DeskCallbackResult } from "./desk-bridge.js";
import {
  buildPartnerInferencePlan,
  synthesizeViaLiveKitPartner,
  transcribeViaLiveKitPartner,
} from "./partner-inference.js";
import {
  recallCallerViaPrism,
  recallHindsightViaPrism,
  retainHindsightViaPrism,
  synthesizeViaPrism,
  transcribeViaPrism,
} from "./prism-voice.js";
import {
  emitAgentDatadogLog,
  emitAgentDatadogMetric,
  telemetryTargetFromConfig,
} from "./telemetry.js";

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
  sttRoute: string;
  desk: DeskCallbackResult;
  ttsWav: Uint8Array;
  ttsMs: number;
  ttsRoute: string;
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

async function resolveStt(
  cfg: AgentConfig,
  audioBytes: Uint8Array,
  mime: string,
  fetchImpl: typeof fetch,
  now: Date,
): Promise<{ text: string; sttMs: number; route: string }> {
  const plan = buildPartnerInferencePlan(cfg.partnerInference, now);
  if (plan.active && plan.sttModel && !plan.preferPrismFirst) {
    try {
      const partner = await transcribeViaLiveKitPartner({
        baseUrl: plan.baseUrl,
        apiKey: cfg.livekitApiKey,
        apiSecret: cfg.livekitApiSecret,
        model: plan.sttModel,
        audioBytes,
        mime,
        filename: "caller.wav",
        fetchImpl,
      });
      return { text: partner.text, sttMs: partner.sttMs, route: `livekit-partner:${partner.model}` };
    } catch {
      const prism = await transcribeViaPrism(cfg, audioBytes, mime, "caller.wav", fetchImpl);
      return { text: prism.text, sttMs: prism.sttMs, route: `prism:${prism.provider}:fallback` };
    }
  }

  try {
    const prism = await transcribeViaPrism(cfg, audioBytes, mime, "caller.wav", fetchImpl);
    return {
      text: prism.text,
      sttMs: prism.sttMs,
      route: `prism:${prism.provider}${prism.fallbackUsed ? ":fallback" : ""}`,
    };
  } catch (prismErr) {
    if (plan.active && plan.sttModel) {
      const partner = await transcribeViaLiveKitPartner({
        baseUrl: plan.baseUrl,
        apiKey: cfg.livekitApiKey,
        apiSecret: cfg.livekitApiSecret,
        model: plan.sttModel,
        audioBytes,
        mime,
        filename: "caller.wav",
        fetchImpl,
      });
      return { text: partner.text, sttMs: partner.sttMs, route: `livekit-partner:${partner.model}:fallback` };
    }
    throw prismErr;
  }
}

async function resolveTts(
  cfg: AgentConfig,
  reply: string,
  fetchImpl: typeof fetch,
  now: Date,
): Promise<{ wav: Uint8Array; ttsMs: number; route: string }> {
  const plan = buildPartnerInferencePlan(cfg.partnerInference, now);
  if (plan.active && plan.ttsModel && !plan.preferPrismFirst) {
    try {
      const partner = await synthesizeViaLiveKitPartner({
        baseUrl: plan.baseUrl,
        apiKey: cfg.livekitApiKey,
        apiSecret: cfg.livekitApiSecret,
        model: plan.ttsModel,
        text: reply,
        fetchImpl,
      });
      return { wav: partner.wav, ttsMs: partner.ttsMs, route: `livekit-partner:${partner.model}` };
    } catch {
      const prism = await synthesizeViaPrism(cfg, reply, fetchImpl);
      return { wav: prism.wav, ttsMs: prism.ttsMs, route: `prism:${prism.provider}:fallback` };
    }
  }

  try {
    const prism = await synthesizeViaPrism(cfg, reply, fetchImpl);
    return {
      wav: prism.wav,
      ttsMs: prism.ttsMs,
      route: `prism:${prism.provider}${prism.fallbackUsed ? ":fallback" : ""}`,
    };
  } catch (prismErr) {
    if (plan.active && plan.ttsModel) {
      const partner = await synthesizeViaLiveKitPartner({
        baseUrl: plan.baseUrl,
        apiKey: cfg.livekitApiKey,
        apiSecret: cfg.livekitApiSecret,
        model: plan.ttsModel,
        text: reply,
        fetchImpl,
      });
      return { wav: partner.wav, ttsMs: partner.ttsMs, route: `livekit-partner:${partner.model}:fallback` };
    }
    throw prismErr;
  }
}

export async function handleLiveKitVoiceTurn(
  cfg: AgentConfig,
  session: LiveKitRoomSessionContext,
  audioBytes: Uint8Array,
  mime = "audio/wav",
  fetchImpl: typeof fetch = fetch,
  now: Date = new Date(),
): Promise<VoiceTurnPipelineOutput> {
  const sttOut = await resolveStt(cfg, audioBytes, mime, fetchImpl, now);
  const [mnemoMemories, hindsightMemories] = session.callerPhone
    ? await Promise.all([
        recallCallerViaPrism(cfg, session.callerPhone, sttOut.text, session.tenantId, fetchImpl),
        recallHindsightViaPrism(cfg, session.callerPhone, sttOut.text, session.tenantId, fetchImpl, now),
      ])
    : [[], []];
  const priorMemories = Array.from(new Set([...mnemoMemories, ...hindsightMemories]));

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

  if (session.callerPhone && cfg.hindsightEnabled) {
    void retainHindsightViaPrism(
      cfg,
      {
        callerPhone: session.callerPhone,
        transcript: sttOut.text,
        reply: desk.reply,
        ...(session.tenantId ? { tenantId: session.tenantId } : {}),
        ...(desk.booking?.id ? { bookingId: desk.booking.id } : {}),
      },
      fetchImpl,
      now,
    ).catch(() => undefined);
  }

  const telemetryTarget = telemetryTargetFromConfig(cfg);
  if (telemetryTarget.ddEnabled && telemetryTarget.ddApiKey) {
    void emitAgentDatadogLog(
      telemetryTarget,
      {
        event: "ringzero_agent_voice_turn",
        message: `Handled voice turn in ${session.roomName}`,
        attributes: {
          roomName: session.roomName,
          sttRoute: sttOut.route,
          outcome: desk.outcome,
          booked: Boolean(desk.booking),
        },
      },
      fetchImpl,
    );
    void emitAgentDatadogMetric(
      telemetryTarget,
      {
        name: "ringzero.agent.voice_turns",
        value: 1,
        type: "count",
        tags: [`outcome:${desk.outcome}`, `stt_route:${sttOut.route}`],
      },
      fetchImpl,
    );
  }

  if (desk.audioBase64) {
    const buf = Uint8Array.from(Buffer.from(desk.audioBase64, "base64"));
    return {
      transcript: sttOut.text,
      sttMs: sttOut.sttMs,
      sttRoute: sttOut.route,
      desk,
      ttsWav: buf,
      ttsMs: 0,
      ttsRoute: "ringzero-desk",
      priorMemories,
    };
  }

  const ttsOut = await resolveTts(cfg, desk.reply, fetchImpl, now);
  return {
    transcript: sttOut.text,
    sttMs: sttOut.sttMs,
    sttRoute: sttOut.route,
    desk,
    ttsWav: ttsOut.wav,
    ttsMs: ttsOut.ttsMs,
    ttsRoute: ttsOut.route,
    priorMemories,
  };
}
