/**
 * Environment configuration for ringzero-livekit-agent.
 *
 * Security invariant:
 *   - Prism-first rule: Cartesia STT/TTS and Mnemoverse caller memory ONLY call
 *     `${PRISM_BASE_URL}/v1/...` with `X-Prism-Key`. Zero vendor AI keys live here.
 *   - Never log raw credentials.
 */

export interface AgentConfig {
  agentName: string;
  livekitUrl: string;
  livekitApiKey: string;
  livekitApiSecret: string;
  prismBaseUrl: string;
  prismApiKey: string;
  ringzeroApiUrl: string;
  ringzeroCallbackToken?: string;
  mnemoverseEnabled: boolean;
  mixpanelToken?: string;
  cartesiaVoiceId: string;
  cartesiaTtsModel: string;
  cartesiaSttModel: string;
  healthPort?: number;
}

export const DEFAULT_CARTESIA_VOICE_ID = "6c6e47ac-862e-45ed-9c18-4b5882baa605"; // Jocelyn — Receptionist
export const DEFAULT_CARTESIA_TTS_MODEL = "sonic-3";
export const DEFAULT_CARTESIA_STT_MODEL = "ink-whisper";

function flagEnabled(raw: string | undefined): boolean {
  if (!raw) return false;
  const v = raw.trim().toLowerCase();
  return v === "true" || v === "1" || v === "yes" || v === "on";
}

export function readinessSummary(env: NodeJS.ProcessEnv = process.env): Record<string, unknown> {
  return {
    service: env.LIVEKIT_AGENT_NAME?.trim() || "ringzero-livekit-agent",
    livekitConfigured: Boolean(
      env.LIVEKIT_URL?.trim() && env.LIVEKIT_API_KEY?.trim() && env.LIVEKIT_API_SECRET?.trim(),
    ),
    prismConfigured: Boolean(env.PRISM_API_KEY?.trim()),
    mnemoverseEnabled: flagEnabled(env.PRISM_MNEMOVERSE_ENABLED) && Boolean(env.PRISM_API_KEY?.trim()),
    mixpanelConfigured: Boolean(env.MIXPANEL_TOKEN?.trim()),
    ringzeroApiUrl: (env.RINGZERO_API_URL?.trim() || "https://ringzero.auraone.ai").replace(/\/+$/, ""),
    prismBaseUrl: (env.PRISM_BASE_URL?.trim() || "https://prism.auraone.ai").replace(/\/+$/, ""),
  };
}

export function loadAgentConfig(env: NodeJS.ProcessEnv = process.env): AgentConfig {
  const missing: string[] = [];
  const livekitUrl = env.LIVEKIT_URL?.trim() || "";
  const livekitApiKey = env.LIVEKIT_API_KEY?.trim() || "";
  const livekitApiSecret = env.LIVEKIT_API_SECRET?.trim() || "";
  const prismApiKey = env.PRISM_API_KEY?.trim() || "";

  if (!livekitUrl) missing.push("LIVEKIT_URL");
  if (!livekitApiKey) missing.push("LIVEKIT_API_KEY");
  if (!livekitApiSecret) missing.push("LIVEKIT_API_SECRET");
  if (!prismApiKey) missing.push("PRISM_API_KEY");

  if (missing.length > 0) {
    throw new Error(`ringzero-livekit-agent missing required env vars: ${missing.join(", ")}`);
  }

  const parsedPort = env.HEALTH_PORT ? Number(env.HEALTH_PORT) : undefined;
  return {
    agentName: env.LIVEKIT_AGENT_NAME?.trim() || "ringzero-livekit-agent",
    livekitUrl,
    livekitApiKey,
    livekitApiSecret,
    prismBaseUrl: (env.PRISM_BASE_URL?.trim() || "https://prism.auraone.ai").replace(/\/+$/, ""),
    prismApiKey,
    ringzeroApiUrl: (env.RINGZERO_API_URL?.trim() || "https://ringzero.auraone.ai").replace(/\/+$/, ""),
    ...(env.RINGZERO_AGENT_CALLBACK_TOKEN?.trim()
      ? { ringzeroCallbackToken: env.RINGZERO_AGENT_CALLBACK_TOKEN.trim() }
      : {}),
    mnemoverseEnabled: flagEnabled(env.PRISM_MNEMOVERSE_ENABLED),
    ...(env.MIXPANEL_TOKEN?.trim() ? { mixpanelToken: env.MIXPANEL_TOKEN.trim() } : {}),
    cartesiaVoiceId: env.CARTESIA_VOICE_ID?.trim() || DEFAULT_CARTESIA_VOICE_ID,
    cartesiaTtsModel: env.CARTESIA_TTS_MODEL?.trim() || DEFAULT_CARTESIA_TTS_MODEL,
    cartesiaSttModel: env.CARTESIA_STT_MODEL?.trim() || DEFAULT_CARTESIA_STT_MODEL,
    ...(parsedPort && Number.isFinite(parsedPort) && parsedPort > 0 ? { healthPort: parsedPort } : {}),
  };
}
