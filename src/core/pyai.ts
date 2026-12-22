/**
 * PyAI outbound appointment confirmation & reminder client for RingZero.
 *
 * Uses PyAI ($2,500 Tranche 1 in org_4307a2ca..., auto-unlocking +$2,500 Tranche 2
 * upon crossing $2,000 metered usage). Maintains a KV spend/minute ledger per org
 * and performs a graceful no-op when PYAI_API_KEY is unconfigured.
 */

import type { SubscriberStore } from "./billing.js";
import { normalizeCallerPhone } from "./mnemoverse.js";

export const DEFAULT_PYAI_BASE_URL = "https://api.pyai.io";
export const DEFAULT_PYAI_ORG_ID = "org_4307a2ca";
export const PYAI_TRANCHE_1_CREDIT_USD = 2500;
export const PYAI_TRANCHE_2_THRESHOLD_USD = 2000;
export const PYAI_TRANCHE_2_BONUS_USD = 2500;
export const PYAI_DEFAULT_HARD_CAP_USD = 4900;
export const PYAI_DEFAULT_COST_PER_MINUTE_USD = 0.12;

export interface PyaiEnv {
  PYAI_API_KEY?: string;
  PYAI_ORG_ID?: string;
  PYAI_BASE_URL?: string;
  PYAI_COST_PER_MINUTE_USD?: string;
  PYAI_HARD_CAP_USD?: string;
}

export interface PyaiLedger {
  orgId: string;
  totalCalls: number;
  totalMinutes: number;
  estimatedSpendUsd: number;
  tranche1CreditUsd: number;
  tranche2ThresholdUsd: number;
  tranche2BonusUsd: number;
  tranche2Unlocked: boolean;
  remainingToTranche2Usd: number;
  hardCapUsd: number;
  lastCallAt?: string;
  updatedAt: string;
}

export type PyaiCallKind = "booking_confirmation" | "appointment_reminder";

export interface PyaiOutboundCallInput {
  kind: PyaiCallKind;
  toPhone: string;
  businessName: string;
  slot: string;
  dateLabel: string;
  bookingId?: string;
  callerName?: string;
  estimatedMinutes?: number;
}

export type PyaiOutboundResult =
  | {
      ok: true;
      skipped: true;
      reason: "pyai_not_configured" | "invalid_phone" | "hard_cap_reached";
      ledger?: PyaiLedger;
    }
  | {
      ok: true;
      skipped: false;
      callId: string;
      status: string;
      orgId: string;
      toPhone: string;
      kind: PyaiCallKind;
      ledger: PyaiLedger;
    }
  | {
      ok: false;
      skipped: false;
      error: string;
      status?: number;
    };

export function pyaiConfigured(env: PyaiEnv): { configured: boolean; orgId: string } {
  return {
    configured: Boolean(env.PYAI_API_KEY?.trim()),
    orgId: env.PYAI_ORG_ID?.trim() || DEFAULT_PYAI_ORG_ID,
  };
}

function parsePositiveNumber(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function roundUsd(value: number): number {
  return Math.round(value * 10000) / 10000;
}

function emptyLedger(orgId: string, hardCapUsd: number): PyaiLedger {
  return {
    orgId,
    totalCalls: 0,
    totalMinutes: 0,
    estimatedSpendUsd: 0,
    tranche1CreditUsd: PYAI_TRANCHE_1_CREDIT_USD,
    tranche2ThresholdUsd: PYAI_TRANCHE_2_THRESHOLD_USD,
    tranche2BonusUsd: PYAI_TRANCHE_2_BONUS_USD,
    tranche2Unlocked: false,
    remainingToTranche2Usd: PYAI_TRANCHE_2_THRESHOLD_USD,
    hardCapUsd,
    updatedAt: new Date().toISOString(),
  };
}

export function pyaiLedgerKey(orgId: string): string {
  return "pyai:ledger:" + orgId;
}

export async function getPyaiLedger(
  store: SubscriberStore,
  env: PyaiEnv,
): Promise<PyaiLedger> {
  const orgId = env.PYAI_ORG_ID?.trim() || DEFAULT_PYAI_ORG_ID;
  const hardCapUsd = parsePositiveNumber(env.PYAI_HARD_CAP_USD, PYAI_DEFAULT_HARD_CAP_USD);
  const raw = await store.get(pyaiLedgerKey(orgId));
  if (!raw) return emptyLedger(orgId, hardCapUsd);
  try {
    const parsed = JSON.parse(raw) as Partial<PyaiLedger>;
    const spend = typeof parsed.estimatedSpendUsd === "number" && Number.isFinite(parsed.estimatedSpendUsd)
      ? roundUsd(parsed.estimatedSpendUsd)
      : 0;
    const minutes = typeof parsed.totalMinutes === "number" && Number.isFinite(parsed.totalMinutes)
      ? Math.round(parsed.totalMinutes * 100) / 100
      : 0;
    const calls = typeof parsed.totalCalls === "number" && Number.isFinite(parsed.totalCalls)
      ? Math.max(0, Math.round(parsed.totalCalls))
      : 0;
    return {
      orgId,
      totalCalls: calls,
      totalMinutes: minutes,
      estimatedSpendUsd: spend,
      tranche1CreditUsd: PYAI_TRANCHE_1_CREDIT_USD,
      tranche2ThresholdUsd: PYAI_TRANCHE_2_THRESHOLD_USD,
      tranche2BonusUsd: PYAI_TRANCHE_2_BONUS_USD,
      tranche2Unlocked: spend >= PYAI_TRANCHE_2_THRESHOLD_USD,
      remainingToTranche2Usd: roundUsd(Math.max(0, PYAI_TRANCHE_2_THRESHOLD_USD - spend)),
      hardCapUsd,
      ...(typeof parsed.lastCallAt === "string" ? { lastCallAt: parsed.lastCallAt } : {}),
      updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : new Date().toISOString(),
    };
  } catch {
    return emptyLedger(orgId, hardCapUsd);
  }
}

export async function recordPyaiUsage(params: {
  store: SubscriberStore;
  env: PyaiEnv;
  minutes: number;
  costUsd?: number;
  nowIso?: string;
}): Promise<PyaiLedger> {
  const current = await getPyaiLedger(params.store, params.env);
  const costPerMin = parsePositiveNumber(params.env.PYAI_COST_PER_MINUTE_USD, PYAI_DEFAULT_COST_PER_MINUTE_USD);
  const safeMinutes = Number.isFinite(params.minutes) && params.minutes > 0 ? params.minutes : 0;
  const addedCost =
    typeof params.costUsd === "number" && Number.isFinite(params.costUsd) && params.costUsd >= 0
      ? params.costUsd
      : safeMinutes * costPerMin;

  const totalMinutes = Math.round((current.totalMinutes + safeMinutes) * 100) / 100;
  const estimatedSpendUsd = roundUsd(current.estimatedSpendUsd + addedCost);
  const nowIso = params.nowIso ?? new Date().toISOString();

  const updated: PyaiLedger = {
    ...current,
    totalCalls: current.totalCalls + 1,
    totalMinutes,
    estimatedSpendUsd,
    tranche2Unlocked: estimatedSpendUsd >= PYAI_TRANCHE_2_THRESHOLD_USD,
    remainingToTranche2Usd: roundUsd(Math.max(0, PYAI_TRANCHE_2_THRESHOLD_USD - estimatedSpendUsd)),
    lastCallAt: nowIso,
    updatedAt: nowIso,
  };

  await params.store.put(pyaiLedgerKey(current.orgId), JSON.stringify(updated));
  return updated;
}

export function buildOutboundScript(input: PyaiOutboundCallInput): string {
  const greeting = input.callerName?.trim() ? `Hi ${input.callerName.trim()}` : "Hello";
  if (input.kind === "appointment_reminder") {
    return `${greeting}, this is a quick reminder from ${input.businessName} about your service appointment on ${input.dateLabel} during the ${input.slot} window. Reply or call back if you need to reschedule.`;
  }
  return `${greeting}, this is ${input.businessName} confirming your appointment on ${input.dateLabel} for the ${input.slot} window. Our technician will text when on the way.`;
}

export async function triggerPyaiOutboundCall(params: {
  env: PyaiEnv;
  store: SubscriberStore;
  input: PyaiOutboundCallInput;
  fetchImpl?: typeof fetch;
}): Promise<PyaiOutboundResult> {
  const apiKey = params.env.PYAI_API_KEY?.trim();
  if (!apiKey) {
    return { ok: true, skipped: true, reason: "pyai_not_configured" };
  }

  const normalizedPhone = normalizeCallerPhone(params.input.toPhone);
  if (!normalizedPhone) {
    return { ok: true, skipped: true, reason: "invalid_phone" };
  }

  const ledger = await getPyaiLedger(params.store, params.env);
  if (ledger.estimatedSpendUsd >= ledger.hardCapUsd) {
    return { ok: true, skipped: true, reason: "hard_cap_reached", ledger };
  }

  const baseUrl = (params.env.PYAI_BASE_URL?.trim() || DEFAULT_PYAI_BASE_URL).replace(/\/+$/, "");
  const orgId = ledger.orgId;
  const fetchImpl = params.fetchImpl ?? fetch;
  const script = buildOutboundScript(params.input);

  let res: Response;
  try {
    res = await fetchImpl(`${baseUrl}/v1/calls/outbound`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${apiKey}`,
        "x-pyai-org-id": orgId,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        org_id: orgId,
        to: normalizedPhone,
        kind: params.input.kind,
        script,
        max_duration_seconds: 180,
        metadata: {
          app: "ringzero",
          businessName: params.input.businessName,
          slot: params.input.slot,
          dateLabel: params.input.dateLabel,
          ...(params.input.bookingId ? { bookingId: params.input.bookingId } : {}),
          ...(params.input.callerName ? { callerName: params.input.callerName } : {}),
        },
      }),
    });
  } catch {
    return { ok: false, skipped: false, error: "pyai_network_error" };
  }

  if (!res.ok) {
    return { ok: false, skipped: false, error: `pyai_http_${res.status}`, status: res.status };
  }

  let data: { id?: unknown; call_id?: unknown; status?: unknown; estimated_minutes?: unknown } = {};
  try {
    data = (await res.json()) as typeof data;
  } catch {
    // Allow minimal 200/202 responses
  }

  const callId =
    (typeof data.call_id === "string" && data.call_id) ||
    (typeof data.id === "string" && data.id) ||
    `pyai_${crypto.randomUUID().slice(0, 10)}`;
  const status = typeof data.status === "string" && data.status ? data.status : "queued";
  const minutes =
    typeof data.estimated_minutes === "number" && Number.isFinite(data.estimated_minutes) && data.estimated_minutes > 0
      ? data.estimated_minutes
      : (params.input.estimatedMinutes ?? 1.5);

  const updatedLedger = await recordPyaiUsage({
    store: params.store,
    env: params.env,
    minutes,
  });

  return {
    ok: true,
    skipped: false,
    callId,
    status,
    orgId,
    toPhone: normalizedPhone,
    kind: params.input.kind,
    ledger: updatedLedger,
  };
}
