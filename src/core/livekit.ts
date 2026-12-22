/**
 * LiveKit Cloud WebRTC token minting & SIP telephony provisioning for RingZero.
 *
 * Pure Web APIs + Web Crypto HMAC-SHA256 only (ZERO Node built-ins) so it runs
 * natively on Cloudflare Pages Functions and under Vitest / Node 20+.
 */

import type { SubscriberRecord, SubscriberStore } from "./billing.js";

export const DEFAULT_LIVEKIT_TOKEN_TTL_SEC = 900;
export const DEFAULT_LIVEKIT_AGENT_NAME = "ringzero-livekit-agent";

export interface LiveKitEnv {
  LIVEKIT_URL?: string;
  LIVEKIT_API_KEY?: string;
  LIVEKIT_API_SECRET?: string;
  LIVEKIT_SIP_DOMAIN?: string;
  LIVEKIT_SIP_TRUNK_ENABLED?: string;
}

export interface LiveKitVideoGrant {
  roomJoin?: boolean;
  room?: string;
  roomCreate?: boolean;
  canPublish?: boolean;
  canSubscribe?: boolean;
  canPublishData?: boolean;
  hidden?: boolean;
  agent?: boolean;
}

export interface LiveKitSipGrant {
  admin?: boolean;
  call?: boolean;
}

export interface LiveKitTokenClaims {
  iss: string;
  sub: string;
  jti: string;
  nbf: number;
  iat: number;
  exp: number;
  name?: string;
  metadata?: string;
  video?: LiveKitVideoGrant;
  sip?: LiveKitSipGrant;
}

export interface LiveKitTokenResult {
  token: string;
  url: string;
  roomName: string;
  identity: string;
  expiresIn: number;
  expiresAt: string;
}

export interface SipTenantRecord {
  tenantId: string;
  subscriptionId?: string;
  businessName: string;
  vertical?: string;
  plan?: string;
  phoneNumbers: string[];
  inboundTrunkId: string;
  dispatchRuleId: string;
  roomPrefix: string;
  agentName: string;
  livekitUrl: string;
  sipDomain?: string;
  provisionedAt: string;
}

export class LiveKitError extends Error {
  status: number;
  code: string;

  constructor(message: string, status: number, code = "livekit_error") {
    super(message);
    this.name = "LiveKitError";
    this.status = status;
    this.code = code;
  }
}

export function livekitConfigured(env: LiveKitEnv): { configured: boolean; sipReady: boolean } {
  const configured = Boolean(
    env.LIVEKIT_URL?.trim() && env.LIVEKIT_API_KEY?.trim() && env.LIVEKIT_API_SECRET?.trim(),
  );
  const sipExplicitlyDisabled = env.LIVEKIT_SIP_TRUNK_ENABLED?.trim().toLowerCase() === "false";
  return {
    configured,
    sipReady: configured && !sipExplicitlyDisabled,
  };
}

// ---------------------------------------------------------------------------
// Base64URL + Web Crypto HMAC-SHA256 JWT helpers (zero Node dependencies)
// ---------------------------------------------------------------------------

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function base64UrlToBytes(input: string): Uint8Array {
  const normalized = input.replace(/-/g, "+").replace(/_/g, "/");
  const pad = normalized.length % 4 === 0 ? "" : "=".repeat(4 - (normalized.length % 4));
  const binary = atob(normalized + pad);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

function encodeJsonBase64Url(value: unknown): string {
  const bytes = new TextEncoder().encode(JSON.stringify(value));
  return bytesToBase64Url(bytes);
}

function constantTimeEqualBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  let diff = 0;
  for (let i = 0; i < a.byteLength; i++) {
    diff |= (a[i] ?? 0) ^ (b[i] ?? 0);
  }
  return diff === 0;
}

async function hmacSha256(secret: string, message: string): Promise<Uint8Array> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(message));
  return new Uint8Array(sig);
}

export async function signLiveKitJwt(claims: LiveKitTokenClaims, apiSecret: string): Promise<string> {
  const headerPart = encodeJsonBase64Url({ alg: "HS256", typ: "JWT" });
  const payloadPart = encodeJsonBase64Url(claims);
  const signingInput = `${headerPart}.${payloadPart}`;
  const sigBytes = await hmacSha256(apiSecret, signingInput);
  return `${signingInput}.${bytesToBase64Url(sigBytes)}`;
}

export async function verifyLiveKitJwt(
  token: string,
  apiSecret: string,
  nowSec: number = Math.floor(Date.now() / 1000),
): Promise<{ valid: true; claims: LiveKitTokenClaims } | { valid: false; reason: string }> {
  const parts = token.split(".");
  if (parts.length !== 3) return { valid: false, reason: "malformed_jwt" };
  const [headerPart, payloadPart, sigPart] = parts;
  if (!headerPart || !payloadPart || !sigPart) return { valid: false, reason: "malformed_jwt" };

  let header: { alg?: unknown; typ?: unknown };
  let claims: LiveKitTokenClaims;
  try {
    header = JSON.parse(new TextDecoder().decode(base64UrlToBytes(headerPart))) as {
      alg?: unknown;
      typ?: unknown;
    };
    claims = JSON.parse(new TextDecoder().decode(base64UrlToBytes(payloadPart))) as LiveKitTokenClaims;
  } catch {
    return { valid: false, reason: "invalid_json" };
  }

  if (header.alg !== "HS256") return { valid: false, reason: "unsupported_alg" };

  let providedSig: Uint8Array;
  try {
    providedSig = base64UrlToBytes(sigPart);
  } catch {
    return { valid: false, reason: "invalid_signature_encoding" };
  }

  const expectedSig = await hmacSha256(apiSecret, `${headerPart}.${payloadPart}`);
  if (!constantTimeEqualBytes(providedSig, expectedSig)) {
    return { valid: false, reason: "signature_mismatch" };
  }

  if (typeof claims.exp !== "number" || nowSec >= claims.exp) {
    return { valid: false, reason: "token_expired" };
  }
  if (typeof claims.nbf === "number" && nowSec < claims.nbf - 5) {
    return { valid: false, reason: "token_not_yet_valid" };
  }

  return { valid: true, claims };
}

// ---------------------------------------------------------------------------
// Room Token Minting
// ---------------------------------------------------------------------------

const SAFE_ID_RE = /^[a-zA-Z0-9._:-]{1,96}$/;

function sanitizeIdentifier(raw: string | undefined, fallbackPrefix: string): string {
  const trimmed = raw?.trim();
  if (trimmed && SAFE_ID_RE.test(trimmed)) return trimmed;
  return `${fallbackPrefix}-${crypto.randomUUID().slice(0, 12)}`;
}

export async function mintLiveKitRoomToken(params: {
  env: LiveKitEnv;
  roomName?: string;
  identity?: string;
  participantName?: string;
  metadata?: Record<string, unknown>;
  ttlSeconds?: number;
  grants?: Partial<LiveKitVideoGrant>;
  nowSec?: number;
}): Promise<LiveKitTokenResult> {
  const url = params.env.LIVEKIT_URL?.trim();
  const apiKey = params.env.LIVEKIT_API_KEY?.trim();
  const apiSecret = params.env.LIVEKIT_API_SECRET?.trim();
  if (!url || !apiKey || !apiSecret) {
    throw new LiveKitError(
      "LIVEKIT_URL, LIVEKIT_API_KEY, and LIVEKIT_API_SECRET must be configured on the server.",
      503,
      "livekit_not_configured",
    );
  }

  const roomName = sanitizeIdentifier(params.roomName, "ringzero-room");
  const identity = sanitizeIdentifier(params.identity, "caller");
  const nowSec = params.nowSec ?? Math.floor(Date.now() / 1000);
  const ttlSeconds = Math.min(3600, Math.max(60, Math.round(params.ttlSeconds ?? DEFAULT_LIVEKIT_TOKEN_TTL_SEC)));

  const claims: LiveKitTokenClaims = {
    iss: apiKey,
    sub: identity,
    jti: identity,
    iat: nowSec,
    nbf: nowSec,
    exp: nowSec + ttlSeconds,
    ...(params.participantName?.trim() ? { name: params.participantName.trim().slice(0, 80) } : {}),
    ...(params.metadata ? { metadata: JSON.stringify(params.metadata) } : {}),
    video: {
      roomJoin: true,
      room: roomName,
      canPublish: true,
      canSubscribe: true,
      canPublishData: true,
      ...params.grants,
    },
  };

  const token = await signLiveKitJwt(claims, apiSecret);
  return {
    token,
    url,
    roomName,
    identity,
    expiresIn: ttlSeconds,
    expiresAt: new Date((nowSec + ttlSeconds) * 1000).toISOString(),
  };
}

// ---------------------------------------------------------------------------
// LiveKit SIP Inbound Trunk + Dispatch Rule Provisioning (Twirp REST API)
// ---------------------------------------------------------------------------

const E164_RE = /^\+[1-9]\d{6,14}$/;
const TENANT_ID_RE = /^[a-zA-Z0-9_-]{2,80}$/;

export interface SipProvisionInput {
  tenantId?: string;
  subscriptionId?: string;
  businessName?: string;
  vertical?: string;
  phoneNumbers: string[];
  allowedAddresses?: string[];
  roomPrefix?: string;
  agentName?: string;
  force?: boolean;
}

export function normalizeE164List(raw: unknown): string[] | null {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > 20) return null;
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") return null;
    const cleaned = item.trim().replace(/[\s()-]/g, "");
    const e164 = cleaned.startsWith("+") ? cleaned : /^\d{10}$/.test(cleaned) ? `+1${cleaned}` : cleaned;
    if (!E164_RE.test(e164)) return null;
    if (!out.includes(e164)) out.push(e164);
  }
  return out;
}

export function livekitHttpBase(livekitUrl: string): string {
  const trimmed = livekitUrl.trim().replace(/\/+$/, "");
  if (trimmed.startsWith("wss://")) return "https://" + trimmed.slice("wss://".length);
  if (trimmed.startsWith("ws://")) return "http://" + trimmed.slice("ws://".length);
  return trimmed;
}

async function mintSipAdminJwt(apiKey: string, apiSecret: string, nowSec?: number): Promise<string> {
  const now = nowSec ?? Math.floor(Date.now() / 1000);
  const claims: LiveKitTokenClaims = {
    iss: apiKey,
    sub: "ringzero-sip-admin",
    jti: crypto.randomUUID(),
    iat: now,
    nbf: now,
    exp: now + 120,
    sip: { admin: true, call: true },
  };
  return signLiveKitJwt(claims, apiSecret);
}

async function callLiveKitTwirp<T>(params: {
  httpBase: string;
  methodPath: string;
  jwt: string;
  body: Record<string, unknown>;
  fetchImpl: typeof fetch;
}): Promise<T> {
  let res: Response;
  try {
    res = await params.fetchImpl(`${params.httpBase}${params.methodPath}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${params.jwt}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(params.body),
    });
  } catch {
    throw new LiveKitError("Could not reach LiveKit SIP API.", 502, "livekit_network_error");
  }
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new LiveKitError(
      `LiveKit SIP API failed (HTTP ${res.status})${text ? `: ${text.slice(0, 160)}` : ""}`,
      502,
      "livekit_sip_api_error",
    );
  }
  return (await res.json()) as T;
}

export async function provisionLiveKitSipTenant(params: {
  env: LiveKitEnv;
  store: SubscriberStore;
  input: SipProvisionInput;
  fetchImpl?: typeof fetch;
}): Promise<{ idempotent: boolean; tenant: SipTenantRecord }> {
  const readiness = livekitConfigured(params.env);
  if (!readiness.sipReady) {
    throw new LiveKitError(
      "LiveKit SIP credentials (LIVEKIT_URL, LIVEKIT_API_KEY, LIVEKIT_API_SECRET) are not configured on the server.",
      503,
      "livekit_sip_not_configured",
    );
  }

  const url = params.env.LIVEKIT_URL!.trim();
  const apiKey = params.env.LIVEKIT_API_KEY!.trim();
  const apiSecret = params.env.LIVEKIT_API_SECRET!.trim();

  const subscriptionId = params.input.subscriptionId?.trim();
  let subscriber: SubscriberRecord | null = null;
  if (subscriptionId) {
    const rawSub = await params.store.get("sub:id:" + subscriptionId);
    if (!rawSub) {
      throw new LiveKitError(
        "Active $299/mo RingZero subscription is required before provisioning SIP telephony.",
        402,
        "subscription_required",
      );
    }
    try {
      subscriber = JSON.parse(rawSub) as SubscriberRecord;
    } catch {
      throw new LiveKitError("Subscriber record is invalid.", 500, "subscriber_corrupt");
    }
    if (subscriber.status !== "active" && subscriber.status !== "trialing") {
      throw new LiveKitError(
        `Subscription status '${subscriber.status}' is not eligible for SIP provisioning.`,
        402,
        "subscription_inactive",
      );
    }
  }

  const tenantId = (params.input.tenantId?.trim() || subscriptionId || "").trim();
  if (!TENANT_ID_RE.test(tenantId)) {
    throw new LiveKitError("tenantId or subscriptionId must be 2..80 alphanumeric/_/- characters.", 400, "invalid_tenant_id");
  }

  const businessName = (params.input.businessName?.trim() || subscriber?.businessName || "").trim();
  if (businessName.length < 2 || businessName.length > 120) {
    throw new LiveKitError("businessName must be between 2 and 120 characters.", 400, "invalid_business_name");
  }

  const phoneNumbers = normalizeE164List(params.input.phoneNumbers);
  if (!phoneNumbers) {
    throw new LiveKitError("phoneNumbers must be a non-empty array of valid E.164 phone numbers (e.g. +15125550148).", 400, "invalid_phone_numbers");
  }

  const kvKey = "sip:tenant:" + tenantId;
  if (!params.input.force) {
    const existingRaw = await params.store.get(kvKey);
    if (existingRaw) {
      try {
        const existing = JSON.parse(existingRaw) as SipTenantRecord;
        if (existing && existing.inboundTrunkId && existing.dispatchRuleId) {
          return { idempotent: true, tenant: existing };
        }
      } catch {
        // Re-provision if stored JSON is corrupt
      }
    }
  }

  const fetchImpl = params.fetchImpl ?? fetch;
  const httpBase = livekitHttpBase(url);
  const jwt = await mintSipAdminJwt(apiKey, apiSecret);
  const roomPrefix = (params.input.roomPrefix?.trim() || `ringzero-${tenantId}-`).slice(0, 64);
  const agentName = (params.input.agentName?.trim() || DEFAULT_LIVEKIT_AGENT_NAME).slice(0, 64);
  const vertical = params.input.vertical?.trim() || subscriber?.vertical;
  const plan = subscriber?.plan;

  const trunkMeta = JSON.stringify({
    app: "ringzero",
    tenantId,
    businessName,
    ...(vertical ? { vertical } : {}),
    ...(subscriptionId ? { subscriptionId } : {}),
  });

  const trunkResp = await callLiveKitTwirp<{ sip_trunk_id?: string; sipTrunkId?: string }>({
    httpBase,
    methodPath: "/twirp/livekit.SIP/CreateSIPInboundTrunk",
    jwt,
    body: {
      trunk: {
        name: `ringzero-${tenantId}`,
        numbers: phoneNumbers,
        metadata: trunkMeta,
        ...(params.input.allowedAddresses?.length
          ? { allowed_addresses: params.input.allowedAddresses }
          : {}),
      },
    },
    fetchImpl,
  });

  const inboundTrunkId = trunkResp.sip_trunk_id ?? trunkResp.sipTrunkId ?? "";
  if (!inboundTrunkId) {
    throw new LiveKitError("LiveKit SIP CreateSIPInboundTrunk returned no trunk ID.", 502, "livekit_missing_trunk_id");
  }

  const ruleResp = await callLiveKitTwirp<{ sip_dispatch_rule_id?: string; sipDispatchRuleId?: string }>({
    httpBase,
    methodPath: "/twirp/livekit.SIP/CreateSIPDispatchRule",
    jwt,
    body: {
      name: `ringzero-dispatch-${tenantId}`,
      trunk_ids: [inboundTrunkId],
      metadata: trunkMeta,
      rule: {
        dispatch_rule_individual: {
          room_prefix: roomPrefix,
        },
      },
      room_config: {
        agents: [
          {
            agent_name: agentName,
            metadata: trunkMeta,
          },
        ],
      },
    },
    fetchImpl,
  });

  const dispatchRuleId = ruleResp.sip_dispatch_rule_id ?? ruleResp.sipDispatchRuleId ?? "";
  if (!dispatchRuleId) {
    throw new LiveKitError("LiveKit SIP CreateSIPDispatchRule returned no dispatch rule ID.", 502, "livekit_missing_rule_id");
  }

  const tenant: SipTenantRecord = {
    tenantId,
    ...(subscriptionId ? { subscriptionId } : {}),
    businessName,
    ...(vertical ? { vertical } : {}),
    ...(plan ? { plan } : {}),
    phoneNumbers,
    inboundTrunkId,
    dispatchRuleId,
    roomPrefix,
    agentName,
    livekitUrl: url,
    ...(params.env.LIVEKIT_SIP_DOMAIN?.trim() ? { sipDomain: params.env.LIVEKIT_SIP_DOMAIN.trim() } : {}),
    provisionedAt: new Date().toISOString(),
  };

  await params.store.put(kvKey, JSON.stringify(tenant));
  return { idempotent: false, tenant };
}
