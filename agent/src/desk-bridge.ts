/**
 * RingZero desk prompt & booking callback bridge.
 *
 * Forwards LiveKit WebRTC / PSTN SIP caller transcripts directly to RingZero's
 * `/api/turn` endpoint so bookings, call records, KV DESK state, Mnemoverse
 * caller memory, PyAI confirmations, and Mixpanel/PostHog telemetry all stay
 * in sync across browser demo calls and live phone calls.
 */

import type { AgentConfig } from "./config.js";

export interface DeskCallbackInput {
  transcript: string;
  sttMs?: number;
  callerPhone?: string;
  roomName?: string;
  tenantId?: string;
}

export interface DeskCallbackResult {
  ok: boolean;
  reply: string;
  outcome: "booked" | "info";
  booking: {
    id: string;
    slot: string;
    dateKey: string;
    dateLabel: string;
    callerName?: string;
    phone?: string;
  } | null;
  audioBase64?: string;
  servedModel?: string;
}

export async function dispatchTurnToRingZeroDesk(
  cfg: AgentConfig,
  input: DeskCallbackInput,
  fetchImpl: typeof fetch = fetch,
): Promise<DeskCallbackResult> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    "x-ringzero-agent": cfg.agentName,
  };
  if (cfg.ringzeroCallbackToken) {
    headers["x-ringzero-agent-token"] = cfg.ringzeroCallbackToken;
  }

  const res = await fetchImpl(`${cfg.ringzeroApiUrl}/api/turn`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      transcript: input.transcript,
      ...(input.sttMs !== undefined ? { sttMs: input.sttMs } : {}),
      ...(input.callerPhone ? { callerPhone: input.callerPhone } : {}),
      ...(input.roomName ? { roomName: input.roomName } : {}),
      ...(input.tenantId ? { tenantId: input.tenantId } : {}),
    }),
    signal: AbortSignal.timeout(15_000),
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    throw new Error(`RingZero desk callback failed (HTTP ${res.status}): ${errText.slice(0, 160)}`);
  }

  const data = (await res.json()) as {
    ok?: boolean;
    call?: {
      reply?: string;
      outcome?: "booked" | "info";
      booking?: DeskCallbackResult["booking"];
      servedModel?: string;
    };
    audio?: { base64?: string } | null;
  };

  return {
    ok: Boolean(data.ok),
    reply: data.call?.reply || "Thanks for calling, let me connect you with dispatch.",
    outcome: data.call?.outcome === "booked" ? "booked" : "info",
    booking: data.call?.booking ?? null,
    ...(data.audio?.base64 ? { audioBase64: data.audio.base64 } : {}),
    ...(data.call?.servedModel ? { servedModel: data.call.servedModel } : {}),
  };
}
