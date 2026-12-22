/**
 * LiveKit 7 x $1,000 Partner Inference Pools routing & guardrails (Task 1.9).
 *
 * Inside AuraOne's $17,000 LiveKit Startup Credit (expires 2027-11-20),
 * LiveKit provides 7 separate $1,000 partner inference pools ($7,000 total)
 * accessible via the LiveKit Cloud Inference gateway using the existing
 * LIVEKIT_API_KEY / LIVEKIT_API_SECRET credentials (zero raw vendor AI keys).
 *
 * Safety & Cost Guardrails:
 *   - Default OFF (`LIVEKIT_PARTNER_INFERENCE_ENABLED=false`) until explicitly toggled on.
 *   - Prism-first fallback: whenever disabled, unconfigured, past the pre-expiry cutoff
 *     (`2027-11-18T00:00:00Z`), or on any gateway error (402/429/5xx/network), traffic
 *     falls back seamlessly to Kiro Prism (`https://prism.auraone.ai/v1/voice/*`).
 *   - Mandatory downgrade reminder (`2027-11-05`) 15 days before the 2027-11-20 Scale
 *     plan ($500/mo) billing cliff.
 */

import { createHmac } from "node:crypto";

export const LIVEKIT_INFERENCE_DEFAULT_BASE_URL = "https://agent-gateway.livekit.cloud/v1";
export const LIVEKIT_CREDIT_EXPIRY_ISO = "2027-11-20T00:00:00Z";
export const LIVEKIT_PARTNER_CUTOFF_ISO = "2027-11-18T00:00:00Z";
export const LIVEKIT_SCALE_DOWNGRADE_REMINDER_ISO = "2027-11-05T00:00:00Z";

export type PartnerCapability = "stt" | "tts" | "llm";

export interface LiveKitPartnerPoolSpec {
  id: string;
  partner: string;
  capability: PartnerCapability;
  defaultModel: string;
  grantUsd: number;
  hardCapUsd: number;
  expiryDate: string;
}

/**
 * 7 x $1,000 LiveKit Cloud partner inference pools ($7,000 combined) with 95% ($950)
 * internal stop thresholds prior to the 2027-11-20 expiry cliff.
 */
export const LIVEKIT_PARTNER_POOLS: readonly LiveKitPartnerPoolSpec[] = [
  {
    id: "lk-pool-deepgram",
    partner: "deepgram",
    capability: "stt",
    defaultModel: "deepgram/nova-3",
    grantUsd: 1000,
    hardCapUsd: 950,
    expiryDate: "2027-11-20",
  },
  {
    id: "lk-pool-assemblyai",
    partner: "assemblyai",
    capability: "stt",
    defaultModel: "assemblyai/universal-streaming",
    grantUsd: 1000,
    hardCapUsd: 950,
    expiryDate: "2027-11-20",
  },
  {
    id: "lk-pool-cartesia",
    partner: "cartesia",
    capability: "tts",
    defaultModel: "cartesia/sonic-3",
    grantUsd: 1000,
    hardCapUsd: 950,
    expiryDate: "2027-11-20",
  },
  {
    id: "lk-pool-elevenlabs",
    partner: "elevenlabs",
    capability: "tts",
    defaultModel: "elevenlabs/eleven_turbo_v2_5",
    grantUsd: 1000,
    hardCapUsd: 950,
    expiryDate: "2027-11-20",
  },
  {
    id: "lk-pool-inworld",
    partner: "inworld",
    capability: "tts",
    defaultModel: "inworld/inworld-tts-1",
    grantUsd: 1000,
    hardCapUsd: 950,
    expiryDate: "2027-11-20",
  },
  {
    id: "lk-pool-openai",
    partner: "openai",
    capability: "llm",
    defaultModel: "openai/gpt-4.1-mini",
    grantUsd: 1000,
    hardCapUsd: 950,
    expiryDate: "2027-11-20",
  },
  {
    id: "lk-pool-google",
    partner: "google",
    capability: "llm",
    defaultModel: "google/gemini-2.5-flash",
    grantUsd: 1000,
    hardCapUsd: 950,
    expiryDate: "2027-11-20",
  },
] as const;

export interface PartnerInferenceConfig {
  enabled: boolean;
  baseUrl: string;
  sttModel?: string;
  ttsModel?: string;
  llmModel?: string;
  preferPrismFirst: boolean;
  downgradeReminderDate: string;
  cutoffIso: string;
}

export interface PartnerInferencePlan {
  enabled: boolean;
  active: boolean;
  reason: string;
  baseUrl: string;
  preferPrismFirst: boolean;
  sttModel: string | null;
  ttsModel: string | null;
  llmModel: string | null;
  matchedPools: string[];
  totalPoolGrantUsd: number;
  downgradeReminderDate: string;
  downgradeReminderDue: boolean;
  fallbackTarget: "prism";
}

function base64Url(input: Buffer | string): string {
  const buf = typeof input === "string" ? Buffer.from(input, "utf8") : input;
  return buf.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

/**
 * Mint a short-lived HS256 LiveKit Inference JWT signed with LIVEKIT_API_KEY / LIVEKIT_API_SECRET.
 */
export function mintLiveKitInferenceJwt(params: {
  apiKey: string;
  apiSecret: string;
  ttlSeconds?: number;
  nowSec?: number;
}): string {
  const nowSec = params.nowSec ?? Math.floor(Date.now() / 1000);
  const ttl = Math.min(600, Math.max(30, Math.round(params.ttlSeconds ?? 120)));
  const header = base64Url(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const payload = base64Url(
    JSON.stringify({
      iss: params.apiKey,
      sub: "ringzero-livekit-agent",
      iat: nowSec,
      nbf: nowSec,
      exp: nowSec + ttl,
      inference: true,
    }),
  );
  const signingInput = `${header}.${payload}`;
  const sig = base64Url(createHmac("sha256", params.apiSecret).update(signingInput).digest());
  return `${signingInput}.${sig}`;
}

export function resolvePartnerPoolId(model: string | undefined): string | null {
  if (!model?.trim()) return null;
  const vendor = model.trim().toLowerCase().split("/")[0] || "";
  const match = LIVEKIT_PARTNER_POOLS.find((pool) => pool.partner === vendor);
  return match ? match.id : null;
}

export function buildPartnerInferencePlan(
  cfg: PartnerInferenceConfig,
  now: Date = new Date(),
): PartnerInferencePlan {
  const nowMs = now.getTime();
  const cutoffMs = Date.parse(cfg.cutoffIso || LIVEKIT_PARTNER_CUTOFF_ISO);
  const reminderMs = Date.parse(LIVEKIT_SCALE_DOWNGRADE_REMINDER_ISO);
  const pastCutoff = Number.isFinite(cutoffMs) && nowMs >= cutoffMs;
  const downgradeReminderDue = Number.isFinite(reminderMs) && nowMs >= reminderMs;

  const sttModel = cfg.sttModel?.trim() || null;
  const ttsModel = cfg.ttsModel?.trim() || null;
  const llmModel = cfg.llmModel?.trim() || null;

  const matchedPools = Array.from(
    new Set(
      [resolvePartnerPoolId(sttModel ?? undefined), resolvePartnerPoolId(ttsModel ?? undefined), resolvePartnerPoolId(llmModel ?? undefined)].filter(
        (id): id is string => Boolean(id),
      ),
    ),
  );

  let active = false;
  let reason = "disabled";
  if (!cfg.enabled) {
    reason = "disabled";
  } else if (pastCutoff) {
    reason = "pre_expiry_cutoff_reached";
  } else if (!sttModel && !ttsModel && !llmModel) {
    reason = "no_models_configured";
  } else {
    active = true;
    reason = cfg.preferPrismFirst ? "active_prism_first_fallback" : "active_partner_primary_prism_fallback";
  }

  return {
    enabled: cfg.enabled,
    active,
    reason,
    baseUrl: cfg.baseUrl,
    preferPrismFirst: cfg.preferPrismFirst,
    sttModel,
    ttsModel,
    llmModel,
    matchedPools,
    totalPoolGrantUsd: LIVEKIT_PARTNER_POOLS.reduce((sum, p) => sum + p.grantUsd, 0),
    downgradeReminderDate: cfg.downgradeReminderDate,
    downgradeReminderDue,
    fallbackTarget: "prism",
  };
}

export async function transcribeViaLiveKitPartner(params: {
  baseUrl: string;
  apiKey: string;
  apiSecret: string;
  model: string;
  audioBytes: Uint8Array;
  mime?: string;
  filename?: string;
  fetchImpl?: typeof fetch;
}): Promise<{ text: string; sttMs: number; model: string; poolId: string | null }> {
  const fetchImpl = params.fetchImpl ?? fetch;
  const started = performance.now();
  const jwt = mintLiveKitInferenceJwt({ apiKey: params.apiKey, apiSecret: params.apiSecret });
  const form = new FormData();
  form.append(
    "file",
    new Blob([params.audioBytes as unknown as BlobPart], { type: params.mime ?? "audio/wav" }),
    params.filename ?? "caller.wav",
  );
  form.append("model", params.model);
  form.append("language", "en");

  const res = await fetchImpl(`${params.baseUrl.replace(/\/+$/, "")}/audio/transcriptions`, {
    method: "POST",
    headers: { Authorization: `Bearer ${jwt}` },
    body: form,
    signal: AbortSignal.timeout(10_000),
  });
  const sttMs = Math.round(performance.now() - started);
  if (!res.ok) {
    throw new Error(`LiveKit partner inference STT failed (HTTP ${res.status})`);
  }
  const body = (await res.json()) as { text?: unknown; transcript?: unknown };
  const text =
    typeof body.text === "string"
      ? body.text.trim()
      : typeof body.transcript === "string"
        ? body.transcript.trim()
        : "";
  if (!text) {
    throw new Error("LiveKit partner inference STT returned empty transcript");
  }
  return { text, sttMs, model: params.model, poolId: resolvePartnerPoolId(params.model) };
}

export async function synthesizeViaLiveKitPartner(params: {
  baseUrl: string;
  apiKey: string;
  apiSecret: string;
  model: string;
  text: string;
  voice?: string;
  fetchImpl?: typeof fetch;
}): Promise<{ wav: Uint8Array; mime: string; ttsMs: number; model: string; poolId: string | null }> {
  const fetchImpl = params.fetchImpl ?? fetch;
  const started = performance.now();
  const jwt = mintLiveKitInferenceJwt({ apiKey: params.apiKey, apiSecret: params.apiSecret });

  const res = await fetchImpl(`${params.baseUrl.replace(/\/+$/, "")}/audio/speech`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${jwt}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      model: params.model,
      input: params.text,
      ...(params.voice ? { voice: params.voice } : {}),
      response_format: "wav",
    }),
    signal: AbortSignal.timeout(10_000),
  });
  const ttsMs = Math.round(performance.now() - started);
  if (!res.ok) {
    throw new Error(`LiveKit partner inference TTS failed (HTTP ${res.status})`);
  }
  const wav = new Uint8Array(await res.arrayBuffer());
  if (wav.byteLength < 44) {
    throw new Error("LiveKit partner inference TTS returned empty audio");
  }
  return {
    wav,
    mime: res.headers.get("content-type") ?? "audio/wav",
    ttsMs,
    model: params.model,
    poolId: resolvePartnerPoolId(params.model),
  };
}

export async function completeViaLiveKitPartner(params: {
  baseUrl: string;
  apiKey: string;
  apiSecret: string;
  model: string;
  messages: Array<{ role: "system" | "user" | "assistant"; content: string }>;
  maxTokens?: number;
  fetchImpl?: typeof fetch;
}): Promise<{ text: string; llmMs: number; model: string; poolId: string | null }> {
  const fetchImpl = params.fetchImpl ?? fetch;
  const started = performance.now();
  const jwt = mintLiveKitInferenceJwt({ apiKey: params.apiKey, apiSecret: params.apiSecret });

  const res = await fetchImpl(`${params.baseUrl.replace(/\/+$/, "")}/chat/completions`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${jwt}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      model: params.model,
      messages: params.messages,
      max_tokens: params.maxTokens ?? 400,
    }),
    signal: AbortSignal.timeout(12_000),
  });
  const llmMs = Math.round(performance.now() - started);
  if (!res.ok) {
    throw new Error(`LiveKit partner inference LLM failed (HTTP ${res.status})`);
  }
  const body = (await res.json()) as {
    choices?: Array<{ message?: { content?: unknown } }>;
  };
  const text = typeof body.choices?.[0]?.message?.content === "string" ? body.choices[0].message.content.trim() : "";
  if (!text) {
    throw new Error("LiveKit partner inference LLM returned empty completion");
  }
  return { text, llmMs, model: params.model, poolId: resolvePartnerPoolId(params.model) };
}
