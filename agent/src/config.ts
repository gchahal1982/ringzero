/**
 * Environment configuration for ringzero-livekit-agent.
 *
 * Security invariant:
 *   - Prism-first rule: Cartesia/Murf/Fish Audio/Deepgram voice and Mnemoverse/Hindsight
 *     caller memory ONLY call `${PRISM_BASE_URL}/v1/...` with `X-Prism-Key`. Zero vendor AI keys live here.
 *   - Optional LiveKit Partner Inference pools (7 x $1,000 inside LiveKit $17K grant)
 *     authenticate solely with LiveKit credentials and fall back to Prism automatically.
 *   - Datadog is strictly gated on `DD_ENABLED=true` + `DD_API_KEY`; Sentry on `SENTRY_DSN`.
 *   - Never log raw credentials.
 */

import {
  buildPartnerInferencePlan,
  LIVEKIT_INFERENCE_DEFAULT_BASE_URL,
  LIVEKIT_PARTNER_CUTOFF_ISO,
  type PartnerInferenceConfig,
} from "./partner-inference.js";

export type AgentTtsProvider = "cartesia" | "murf" | "fish-audio";
export type AgentSttProvider = "cartesia" | "deepgram";
export type AgentWebhookProvider = "native" | "svix";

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
  hindsightEnabled: boolean;
  mixpanelToken?: string;
  ddEnabled: boolean;
  ddApiKey?: string;
  ddSite: string;
  ddService: string;
  ddEnv: string;
  sentryDsn?: string;
  sentryEnvironment: string;
  webhookDeliveryProvider: AgentWebhookProvider;
  svixConfigured: boolean;
  ttsProvider: AgentTtsProvider;
  murfVoiceId: string;
  murfTtsModel: string;
  fishAudioModel: string;
  fishAudioVoiceId?: string;
  fishAudioReferenceId?: string;
  sttProvider: AgentSttProvider;
  deepgramSttModel: string;
  cartesiaVoiceId: string;
  cartesiaTtsModel: string;
  cartesiaSttModel: string;
  partnerInference: PartnerInferenceConfig;
  healthPort?: number;
}

export const DEFAULT_CARTESIA_VOICE_ID = "6c6e47ac-862e-45ed-9c18-4b5882baa605"; // Jocelyn — Receptionist
export const DEFAULT_CARTESIA_TTS_MODEL = "sonic-3";
export const DEFAULT_CARTESIA_STT_MODEL = "ink-whisper";
export const DEFAULT_MURF_VOICE_ID = "en-US-natalie";
export const DEFAULT_MURF_TTS_MODEL = "GEN3";
export const DEFAULT_FISH_AUDIO_MODEL = "s3-pro";
export const DEFAULT_DEEPGRAM_STT_MODEL = "nova-3";
export const DEFAULT_DD_SITE = "datadoghq.com";

function flagEnabled(raw: string | undefined, defaultValue = false): boolean {
  if (!raw || !raw.trim()) return defaultValue;
  const v = raw.trim().toLowerCase();
  if (v === "true" || v === "1" || v === "yes" || v === "on") return true;
  if (v === "false" || v === "0" || v === "no" || v === "off") return false;
  return defaultValue;
}

export function parseAgentTtsProvider(raw: string | undefined): AgentTtsProvider {
  const v = raw?.trim().toLowerCase();
  if (v === "murf") return "murf";
  if (v === "fish-audio" || v === "fish_audio" || v === "fish") return "fish-audio";
  return "cartesia";
}

export function parseAgentSttProvider(raw: string | undefined): AgentSttProvider {
  return raw?.trim().toLowerCase() === "deepgram" ? "deepgram" : "cartesia";
}

export function parseAgentWebhookProvider(raw: string | undefined): AgentWebhookProvider {
  return raw?.trim().toLowerCase() === "svix" ? "svix" : "native";
}

export function loadPartnerInferenceConfig(env: NodeJS.ProcessEnv = process.env): PartnerInferenceConfig {
  const sttModel = env.LIVEKIT_INFERENCE_STT_MODEL?.trim();
  const ttsModel = env.LIVEKIT_INFERENCE_TTS_MODEL?.trim();
  const llmModel = env.LIVEKIT_INFERENCE_LLM_MODEL?.trim();
  return {
    enabled: flagEnabled(env.LIVEKIT_PARTNER_INFERENCE_ENABLED, false),
    baseUrl: (env.LIVEKIT_INFERENCE_BASE_URL?.trim() || LIVEKIT_INFERENCE_DEFAULT_BASE_URL).replace(/\/+$/, ""),
    ...(sttModel ? { sttModel } : {}),
    ...(ttsModel ? { ttsModel } : {}),
    ...(llmModel ? { llmModel } : {}),
    preferPrismFirst: flagEnabled(env.LIVEKIT_INFERENCE_PREFER_PRISM_FIRST, true),
    downgradeReminderDate: "2027-11-05",
    cutoffIso: LIVEKIT_PARTNER_CUTOFF_ISO,
  };
}

export function readinessSummary(env: NodeJS.ProcessEnv = process.env): Record<string, unknown> {
  const partnerCfg = loadPartnerInferenceConfig(env);
  const partnerPlan = buildPartnerInferencePlan(partnerCfg);
  const prismReady = Boolean(env.PRISM_API_KEY?.trim());
  const ddEnabled = flagEnabled(env.DD_ENABLED, false);
  const ddKeyPresent = Boolean(env.DD_API_KEY?.trim());
  const webhookProvider = parseAgentWebhookProvider(env.WEBHOOK_DELIVERY_PROVIDER);
  const svixConfigured = Boolean((env.SVIX_API_KEY || env.SVIX_AUTH_TOKEN)?.trim());

  return {
    service: env.DD_SERVICE?.trim() || env.LIVEKIT_AGENT_NAME?.trim() || "ringzero-livekit-agent",
    livekitConfigured: Boolean(
      env.LIVEKIT_URL?.trim() && env.LIVEKIT_API_KEY?.trim() && env.LIVEKIT_API_SECRET?.trim(),
    ),
    prismConfigured: prismReady,
    mnemoverseEnabled: flagEnabled(env.PRISM_MNEMOVERSE_ENABLED) && prismReady,
    hindsightEnabled: flagEnabled(env.PRISM_HINDSIGHT_ENABLED) && prismReady,
    mixpanelConfigured: Boolean(env.MIXPANEL_TOKEN?.trim()),
    datadog: {
      enabled: ddEnabled,
      active: ddEnabled && ddKeyPresent,
      site: (env.DD_SITE?.trim() || DEFAULT_DD_SITE).replace(/^https?:\/\//, "").replace(/\/+$/, ""),
      service: env.DD_SERVICE?.trim() || "ringzero-livekit-agent",
      env: env.DD_ENV?.trim() || env.NODE_ENV?.trim() || "production",
    },
    sentryConfigured: Boolean(env.SENTRY_DSN?.trim()),
    webhookDeliveryProvider: webhookProvider,
    svixActive: webhookProvider === "svix" && svixConfigured,
    ttsProvider: parseAgentTtsProvider(env.TTS_PROVIDER),
    fishAudioModel: (env.FISH_AUDIO_TTS_MODEL || env.FISH_AUDIO_MODEL)?.trim() || DEFAULT_FISH_AUDIO_MODEL,
    sttProvider: parseAgentSttProvider(env.STT_PROVIDER),
    partnerInference: {
      enabled: partnerPlan.enabled,
      active: partnerPlan.active,
      reason: partnerPlan.reason,
      preferPrismFirst: partnerPlan.preferPrismFirst,
      sttModel: partnerPlan.sttModel,
      ttsModel: partnerPlan.ttsModel,
      llmModel: partnerPlan.llmModel,
      matchedPools: partnerPlan.matchedPools,
      downgradeReminderDate: partnerPlan.downgradeReminderDate,
      fallbackTarget: partnerPlan.fallbackTarget,
    },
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
  const ddSite = (env.DD_SITE?.trim() || DEFAULT_DD_SITE).replace(/^https?:\/\//, "").replace(/\/+$/, "");
  const fishVoice = env.FISH_AUDIO_VOICE_ID?.trim();
  const fishRef = env.FISH_AUDIO_REFERENCE_ID?.trim();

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
    hindsightEnabled: flagEnabled(env.PRISM_HINDSIGHT_ENABLED),
    ...(env.MIXPANEL_TOKEN?.trim() ? { mixpanelToken: env.MIXPANEL_TOKEN.trim() } : {}),
    ddEnabled: flagEnabled(env.DD_ENABLED, false),
    ...(env.DD_API_KEY?.trim() ? { ddApiKey: env.DD_API_KEY.trim() } : {}),
    ddSite,
    ddService: env.DD_SERVICE?.trim() || "ringzero-livekit-agent",
    ddEnv: env.DD_ENV?.trim() || env.NODE_ENV?.trim() || "production",
    ...(env.SENTRY_DSN?.trim() ? { sentryDsn: env.SENTRY_DSN.trim() } : {}),
    sentryEnvironment: env.SENTRY_ENVIRONMENT?.trim() || env.DD_ENV?.trim() || env.NODE_ENV?.trim() || "production",
    webhookDeliveryProvider: parseAgentWebhookProvider(env.WEBHOOK_DELIVERY_PROVIDER),
    svixConfigured: Boolean((env.SVIX_API_KEY || env.SVIX_AUTH_TOKEN)?.trim()),
    ttsProvider: parseAgentTtsProvider(env.TTS_PROVIDER),
    murfVoiceId: env.MURF_VOICE_ID?.trim() || DEFAULT_MURF_VOICE_ID,
    murfTtsModel: env.MURF_TTS_MODEL?.trim() || DEFAULT_MURF_TTS_MODEL,
    fishAudioModel: (env.FISH_AUDIO_TTS_MODEL || env.FISH_AUDIO_MODEL)?.trim() || DEFAULT_FISH_AUDIO_MODEL,
    ...(fishVoice ? { fishAudioVoiceId: fishVoice } : {}),
    ...(fishRef ? { fishAudioReferenceId: fishRef } : {}),
    sttProvider: parseAgentSttProvider(env.STT_PROVIDER),
    deepgramSttModel: env.DEEPGRAM_STT_MODEL?.trim() || DEFAULT_DEEPGRAM_STT_MODEL,
    cartesiaVoiceId: env.CARTESIA_VOICE_ID?.trim() || DEFAULT_CARTESIA_VOICE_ID,
    cartesiaTtsModel: env.CARTESIA_TTS_MODEL?.trim() || DEFAULT_CARTESIA_TTS_MODEL,
    cartesiaSttModel: env.CARTESIA_STT_MODEL?.trim() || DEFAULT_CARTESIA_STT_MODEL,
    partnerInference: loadPartnerInferenceConfig(env),
    ...(parsedPort && Number.isFinite(parsedPort) && parsedPort > 0 ? { healthPort: parsedPort } : {}),
  };
}
