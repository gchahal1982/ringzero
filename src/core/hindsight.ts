/**
 * Prism-routed Hindsight memory bank adapter for RingZero.
 *
 * PRISM-FIRST RULE:
 *   All Hindsight calls route strictly through `${PRISM_BASE_URL}/v1/hindsight/{retain,recall,reflect}`
 *   using `X-Prism-Key`. RingZero NEVER holds a Hindsight vendor API key.
 *   Feature-flagged via `PRISM_HINDSIGHT_ENABLED=true`; safe zero-fetch no-op when disabled
 *   or past the 2027-02-22 wind-down cutoff, with graceful fallback on HTTP 503/402/network error.
 */

import {
  DEFAULT_PRISM_BASE_URL,
  isFlagEnabled,
  normalizeCallerPhone,
  type CallerMemory,
  type CallerMemoryItem,
  type CallerMemoryWrite,
} from "./mnemoverse.js";

export const HINDSIGHT_CUTOFF_ISO = "2027-02-22T00:00:00Z";
const RECALL_TIMEOUT_MS = 2500;
const RETAIN_TIMEOUT_MS = 4000;
const REFLECT_TIMEOUT_MS = 4500;

export interface HindsightEnv {
  PRISM_API_KEY?: string;
  PRISM_BASE_URL?: string;
  PRISM_HINDSIGHT_ENABLED?: string;
}

export interface HindsightBankInput {
  phone?: string | null;
  tenantId?: string | null;
  businessName?: string | null;
  bankId?: string | null;
}

export interface HindsightRetainResult {
  ok: boolean;
  skipped: boolean;
  bankId: string;
  status?: number;
}

export interface HindsightReflectResult {
  bankId: string;
  synthesis: string | null;
  items: CallerMemoryItem[];
}

function sanitizeBankSegment(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
}

/**
 * Build a Prism/Hindsight-compliant bank_id (`^[A-Za-z0-9._-]{1,128}$`) scoped per
 * business/tenant and/or caller phone.
 */
export function buildHindsightBankId(input: HindsightBankInput): string {
  if (input.bankId?.trim()) {
    const cleaned = sanitizeBankSegment(input.bankId).slice(0, 128);
    if (cleaned) return cleaned;
  }
  const parts: string[] = ["ringzero"];
  const tenantSeg = input.tenantId ? sanitizeBankSegment(input.tenantId) : "";
  const bizSeg = !tenantSeg && input.businessName ? sanitizeBankSegment(input.businessName) : "";
  if (tenantSeg) parts.push(tenantSeg.slice(0, 40));
  else if (bizSeg) parts.push(bizSeg.slice(0, 40));

  const normalizedPhone = normalizeCallerPhone(input.phone);
  if (normalizedPhone) {
    parts.push("caller-" + normalizedPhone.replace(/\D/g, ""));
  }
  return parts.join("-").slice(0, 128);
}

export function hindsightConfigured(
  env: HindsightEnv,
  now: Date = new Date(),
): { enabled: boolean; prismReady: boolean; cutoffReached: boolean; active: boolean } {
  const enabled = isFlagEnabled(env.PRISM_HINDSIGHT_ENABLED);
  const prismReady = Boolean(env.PRISM_API_KEY?.trim());
  const cutoffReached = now.getTime() >= Date.parse(HINDSIGHT_CUTOFF_ISO);
  return {
    enabled,
    prismReady,
    cutoffReached,
    active: enabled && prismReady && !cutoffReached,
  };
}

function prismBase(env: HindsightEnv): string {
  return (env.PRISM_BASE_URL?.trim() || DEFAULT_PRISM_BASE_URL).replace(/\/+$/, "");
}

function extractHindsightItems(payload: unknown): CallerMemoryItem[] {
  if (!payload || typeof payload !== "object") return [];
  const obj = payload as Record<string, unknown>;
  const list =
    (Array.isArray(obj.results) && obj.results) ||
    (Array.isArray(obj.items) && obj.items) ||
    (Array.isArray(obj.memories) && obj.memories) ||
    (Array.isArray(obj.data) && obj.data) ||
    [];

  const out: CallerMemoryItem[] = [];
  for (const raw of list) {
    if (typeof raw === "string" && raw.trim()) {
      out.push({ text: raw.trim() });
      continue;
    }
    if (!raw || typeof raw !== "object") continue;
    const item = raw as Record<string, unknown>;
    const text =
      (typeof item.text === "string" && item.text.trim()) ||
      (typeof item.content === "string" && item.content.trim()) ||
      (typeof item.memory === "string" && item.memory.trim()) ||
      (typeof item.summary === "string" && item.summary.trim()) ||
      "";
    if (!text) continue;
    out.push({
      text,
      ...(typeof item.score === "number" && Number.isFinite(item.score) ? { score: item.score } : {}),
      ...(typeof item.created_at === "string"
        ? { createdAt: item.created_at }
        : typeof item.createdAt === "string"
          ? { createdAt: item.createdAt }
          : {}),
    });
  }
  return out;
}

export async function ensureHindsightBank(
  env: HindsightEnv,
  bankId: string,
  opts: { name?: string; mission?: string } = {},
  fetchImpl: typeof fetch = fetch,
  now: Date = new Date(),
): Promise<{ ok: boolean; skipped: boolean; bankId: string }> {
  const cleanId = buildHindsightBankId({ bankId });
  if (!hindsightConfigured(env, now).active) {
    return { ok: true, skipped: true, bankId: cleanId };
  }
  try {
    const res = await fetchImpl(
      `${prismBase(env)}/v1/hindsight/v1/default/banks/${encodeURIComponent(cleanId)}`,
      {
        method: "PUT",
        headers: {
          "X-Prism-Key": env.PRISM_API_KEY!.trim(),
          "content-type": "application/json",
        },
        body: JSON.stringify({
          name: opts.name?.trim() || cleanId,
          ...(opts.mission?.trim() ? { mission: opts.mission.trim() } : {}),
        }),
        signal: AbortSignal.timeout(RETAIN_TIMEOUT_MS),
      },
    );
    return { ok: res.ok, skipped: false, bankId: cleanId };
  } catch {
    return { ok: false, skipped: false, bankId: cleanId };
  }
}

export async function retainHindsightMemory(
  env: HindsightEnv,
  entry: CallerMemoryWrite & { bankId?: string; businessName?: string; documentId?: string },
  fetchImpl: typeof fetch = fetch,
  now: Date = new Date(),
): Promise<HindsightRetainResult> {
  const phone = normalizeCallerPhone(entry.phone);
  const bankId = buildHindsightBankId({
    ...(entry.bankId ? { bankId: entry.bankId } : {}),
    ...(entry.tenantId ? { tenantId: entry.tenantId } : {}),
    ...(entry.businessName ? { businessName: entry.businessName } : {}),
    ...(phone ? { phone } : {}),
  });

  if (!hindsightConfigured(env, now).active) {
    return { ok: true, skipped: true, bankId };
  }
  if (!phone && !entry.tenantId && !entry.bankId) {
    return { ok: true, skipped: true, bankId };
  }

  const lines: string[] = [];
  if (entry.callerName) lines.push(`Caller name: ${entry.callerName}`);
  if (phone) lines.push(`Phone: ${phone}`);
  lines.push(`Caller said: ${entry.transcript}`);
  lines.push(`Assistant replied: ${entry.reply}`);
  if (entry.booking) {
    lines.push(
      `Booked appointment: ${entry.booking.dateLabel} (${entry.booking.slot}), booking ID ${entry.booking.id}`,
    );
  }
  if (entry.notes?.trim()) lines.push(`Notes: ${entry.notes.trim()}`);

  const metadata: Record<string, string> = {
    app: "ringzero",
    ...(phone ? { phone } : {}),
    ...(entry.tenantId ? { tenantId: entry.tenantId } : {}),
    ...(entry.callerName ? { callerName: entry.callerName } : {}),
    ...(entry.booking
      ? {
          bookingId: entry.booking.id,
          slot: entry.booking.slot,
          dateKey: entry.booking.dateKey,
        }
      : {}),
  };

  const body = JSON.stringify({
    bank_id: bankId,
    items: [
      {
        content: lines.join("\n"),
        context: "ringzero_call",
        ...(entry.documentId ? { document_id: entry.documentId } : {}),
        metadata,
      },
    ],
  });

  try {
    let res = await fetchImpl(`${prismBase(env)}/v1/hindsight/retain`, {
      method: "POST",
      headers: {
        "X-Prism-Key": env.PRISM_API_KEY!.trim(),
        "content-type": "application/json",
      },
      body,
      signal: AbortSignal.timeout(RETAIN_TIMEOUT_MS),
    });

    if (res.status === 404) {
      const ensured = await ensureHindsightBank(
        env,
        bankId,
        {
          name: entry.businessName || bankId,
          mission: "Retain caller details, equipment history, and appointment preferences for RingZero.",
        },
        fetchImpl,
        now,
      );
      if (ensured.ok) {
        res = await fetchImpl(`${prismBase(env)}/v1/hindsight/retain`, {
          method: "POST",
          headers: {
            "X-Prism-Key": env.PRISM_API_KEY!.trim(),
            "content-type": "application/json",
          },
          body,
          signal: AbortSignal.timeout(RETAIN_TIMEOUT_MS),
        });
      }
    }

    return { ok: res.ok, skipped: false, bankId, status: res.status };
  } catch {
    return { ok: false, skipped: false, bankId };
  }
}

export async function recallHindsightMemory(
  env: HindsightEnv,
  params: {
    phone?: string;
    tenantId?: string;
    businessName?: string;
    bankId?: string;
    query?: string;
    budget?: "low" | "mid" | "high";
    limit?: number;
  },
  fetchImpl: typeof fetch = fetch,
  now: Date = new Date(),
): Promise<CallerMemory | null> {
  if (!hindsightConfigured(env, now).active) return null;
  const phone = normalizeCallerPhone(params.phone);
  if (!phone && !params.tenantId && !params.bankId) return null;

  const bankId = buildHindsightBankId({
    ...(params.bankId ? { bankId: params.bankId } : {}),
    ...(params.tenantId ? { tenantId: params.tenantId } : {}),
    ...(params.businessName ? { businessName: params.businessName } : {}),
    ...(phone ? { phone } : {}),
  });

  try {
    const res = await fetchImpl(`${prismBase(env)}/v1/hindsight/recall`, {
      method: "POST",
      headers: {
        "X-Prism-Key": env.PRISM_API_KEY!.trim(),
        "content-type": "application/json",
      },
      body: JSON.stringify({
        bank_id: bankId,
        query: params.query?.trim() || "previous caller bookings, equipment details, and preferences",
        budget: params.budget ?? "low",
        limit: Math.min(10, Math.max(1, params.limit ?? 5)),
      }),
      signal: AbortSignal.timeout(RECALL_TIMEOUT_MS),
    });
    if (!res.ok) return null;

    const payload = (await res.json()) as Record<string, unknown>;
    const memories = extractHindsightItems(payload);
    const summary =
      (typeof payload.summary === "string" && payload.summary.trim()) ||
      (typeof payload.text === "string" && payload.text.trim()) ||
      undefined;
    const callerName =
      (typeof payload.caller_name === "string" && payload.caller_name.trim()) ||
      (typeof payload.callerName === "string" && payload.callerName.trim()) ||
      undefined;
    const facts = memories.map((m) => m.text).slice(0, 5);
    if (!summary && !callerName && facts.length === 0) return null;

    return {
      phone: phone ?? bankId,
      ...(callerName ? { callerName } : {}),
      ...(summary ? { summary } : {}),
      facts,
      memories,
    };
  } catch {
    return null;
  }
}

export async function reflectHindsightMemory(
  env: HindsightEnv,
  params: {
    phone?: string;
    tenantId?: string;
    businessName?: string;
    bankId?: string;
    query: string;
    budget?: "low" | "mid" | "high";
  },
  fetchImpl: typeof fetch = fetch,
  now: Date = new Date(),
): Promise<HindsightReflectResult | null> {
  if (!hindsightConfigured(env, now).active) return null;
  const query = params.query.trim();
  if (!query) return null;

  const phone = normalizeCallerPhone(params.phone);
  const bankId = buildHindsightBankId({
    ...(params.bankId ? { bankId: params.bankId } : {}),
    ...(params.tenantId ? { tenantId: params.tenantId } : {}),
    ...(params.businessName ? { businessName: params.businessName } : {}),
    ...(phone ? { phone } : {}),
  });

  try {
    const res = await fetchImpl(`${prismBase(env)}/v1/hindsight/reflect`, {
      method: "POST",
      headers: {
        "X-Prism-Key": env.PRISM_API_KEY!.trim(),
        "content-type": "application/json",
      },
      body: JSON.stringify({
        bank_id: bankId,
        query,
        budget: params.budget ?? "low",
      }),
      signal: AbortSignal.timeout(REFLECT_TIMEOUT_MS),
    });
    if (!res.ok) return null;

    const payload = (await res.json()) as Record<string, unknown>;
    const synthesis =
      (typeof payload.text === "string" && payload.text.trim()) ||
      (typeof payload.reflection === "string" && payload.reflection.trim()) ||
      (typeof payload.answer === "string" && payload.answer.trim()) ||
      (typeof payload.summary === "string" && payload.summary.trim()) ||
      null;
    const items = extractHindsightItems(payload);
    return { bankId, synthesis, items };
  } catch {
    return null;
  }
}

/**
 * Merge caller memory records from Mnemoverse and Hindsight without duplicating facts.
 */
export function mergeCallerMemories(
  primary: CallerMemory | null | undefined,
  secondary: CallerMemory | null | undefined,
): CallerMemory | null {
  if (!primary && !secondary) return null;
  if (!primary) return secondary ?? null;
  if (!secondary) return primary;

  const seenFacts = new Set<string>();
  const facts: string[] = [];
  const memories: CallerMemoryItem[] = [];

  for (const src of [primary, secondary]) {
    for (const mem of src.memories) {
      const key = mem.text.trim().toLowerCase();
      if (!key || seenFacts.has(key)) continue;
      seenFacts.add(key);
      memories.push(mem);
      facts.push(mem.text.trim());
    }
    for (const fact of src.facts) {
      const key = fact.trim().toLowerCase();
      if (!key || seenFacts.has(key)) continue;
      seenFacts.add(key);
      facts.push(fact.trim());
    }
  }

  const summaries = [primary.summary, secondary.summary].filter(
    (s): s is string => typeof s === "string" && s.trim().length > 0,
  );
  const uniqueSummaries = Array.from(new Set(summaries));
  const callerName = primary.callerName || secondary.callerName;

  return {
    phone: primary.phone || secondary.phone,
    ...(callerName ? { callerName } : {}),
    ...(uniqueSummaries.length > 0 ? { summary: uniqueSummaries.join(" | ") } : {}),
    facts: facts.slice(0, 8),
    memories: memories.slice(0, 8),
  };
}
