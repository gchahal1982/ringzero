/**
 * Prism-routed Mnemoverse caller memory for RingZero.
 *
 * PRISM-FIRST RULE:
 *   All Mnemoverse calls route strictly through `${PRISM_BASE_URL}/v1/mnemoverse/{recall,retain}`
 *   using `X-Prism-Key`. RingZero NEVER holds a Mnemoverse vendor API key.
 *   Feature-flagged via `PRISM_MNEMOVERSE_ENABLED=true`; safe zero-fetch no-op when disabled.
 */

import type { Booking } from "./types.js";

export const DEFAULT_PRISM_BASE_URL = "https://prism.auraone.ai";
const RECALL_TIMEOUT_MS = 2500;
const RETAIN_TIMEOUT_MS = 4000;

export interface MnemoverseEnv {
  PRISM_API_KEY?: string;
  PRISM_BASE_URL?: string;
  PRISM_MNEMOVERSE_ENABLED?: string;
}

export interface CallerMemoryItem {
  text: string;
  score?: number;
  createdAt?: string;
}

export interface CallerMemory {
  phone: string;
  callerName?: string;
  summary?: string;
  facts: string[];
  memories: CallerMemoryItem[];
}

export interface CallerMemoryWrite {
  phone: string;
  tenantId?: string;
  callerName?: string;
  transcript: string;
  reply: string;
  booking?: Booking | null;
  notes?: string;
}

export function isFlagEnabled(value: string | undefined): boolean {
  if (!value) return false;
  const v = value.trim().toLowerCase();
  return v === "true" || v === "1" || v === "yes" || v === "on";
}

export function mnemoverseConfigured(env: MnemoverseEnv): { enabled: boolean; prismReady: boolean; active: boolean } {
  const enabled = isFlagEnabled(env.PRISM_MNEMOVERSE_ENABLED);
  const prismReady = Boolean(env.PRISM_API_KEY?.trim());
  return {
    enabled,
    prismReady,
    active: enabled && prismReady,
  };
}

/**
 * Normalize phone numbers to E.164-like canonical form (`+15125550148`) so repeat
 * callers match reliably across SIP, SMS, and browser transcripts.
 */
export function normalizeCallerPhone(raw: string | undefined | null): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const hasPlus = trimmed.startsWith("+");
  const digits = trimmed.replace(/\D/g, "");
  if (digits.length < 7 || digits.length > 15) return null;
  if (hasPlus) return "+" + digits;
  if (digits.length === 10) return "+1" + digits;
  if (digits.length === 11 && digits.startsWith("1")) return "+" + digits;
  return "+" + digits;
}

function prismBase(env: MnemoverseEnv): string {
  return (env.PRISM_BASE_URL?.trim() || DEFAULT_PRISM_BASE_URL).replace(/\/+$/, "");
}

function extractMemoryItems(payload: unknown): CallerMemoryItem[] {
  if (!payload || typeof payload !== "object") return [];
  const obj = payload as Record<string, unknown>;
  const list =
    (Array.isArray(obj.memories) && obj.memories) ||
    (Array.isArray(obj.items) && obj.items) ||
    (Array.isArray(obj.results) && obj.results) ||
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

export async function recallCallerMemory(
  env: MnemoverseEnv,
  params: {
    phone: string;
    query?: string;
    tenantId?: string;
    limit?: number;
  },
  fetchImpl: typeof fetch = fetch,
): Promise<CallerMemory | null> {
  if (!mnemoverseConfigured(env).active) return null;
  const phone = normalizeCallerPhone(params.phone);
  if (!phone) return null;

  try {
    const res = await fetchImpl(`${prismBase(env)}/v1/mnemoverse/recall`, {
      method: "POST",
      headers: {
        "X-Prism-Key": env.PRISM_API_KEY!.trim(),
        "content-type": "application/json",
      },
      body: JSON.stringify({
        namespace: "ringzero",
        entity_id: phone,
        ...(params.tenantId ? { tenant_id: params.tenantId } : {}),
        query: params.query?.trim() || "previous caller bookings and property notes",
        limit: Math.min(10, Math.max(1, params.limit ?? 5)),
      }),
      signal: AbortSignal.timeout(RECALL_TIMEOUT_MS),
    });
    if (!res.ok) return null;

    const payload = (await res.json()) as Record<string, unknown>;
    const memories = extractMemoryItems(payload);
    const summary = typeof payload.summary === "string" && payload.summary.trim() ? payload.summary.trim() : undefined;
    const callerName =
      (typeof payload.caller_name === "string" && payload.caller_name.trim()) ||
      (typeof payload.callerName === "string" && payload.callerName.trim()) ||
      undefined;
    const facts = memories.map((m) => m.text).slice(0, 5);
    if (!summary && !callerName && facts.length === 0) return null;

    return {
      phone,
      ...(callerName ? { callerName } : {}),
      ...(summary ? { summary } : {}),
      facts,
      memories,
    };
  } catch {
    return null;
  }
}

export async function retainCallerMemory(
  env: MnemoverseEnv,
  entry: CallerMemoryWrite,
  fetchImpl: typeof fetch = fetch,
): Promise<{ ok: boolean; skipped: boolean }> {
  if (!mnemoverseConfigured(env).active) {
    return { ok: true, skipped: true };
  }
  const phone = normalizeCallerPhone(entry.phone);
  if (!phone) {
    return { ok: true, skipped: true };
  }

  const lines: string[] = [];
  if (entry.callerName) lines.push(`Caller name: ${entry.callerName}`);
  lines.push(`Phone: ${phone}`);
  lines.push(`Caller said: ${entry.transcript}`);
  lines.push(`Assistant replied: ${entry.reply}`);
  if (entry.booking) {
    lines.push(
      `Booked appointment: ${entry.booking.dateLabel} (${entry.booking.slot}), booking ID ${entry.booking.id}`,
    );
  }
  if (entry.notes?.trim()) lines.push(`Notes: ${entry.notes.trim()}`);

  try {
    const res = await fetchImpl(`${prismBase(env)}/v1/mnemoverse/retain`, {
      method: "POST",
      headers: {
        "X-Prism-Key": env.PRISM_API_KEY!.trim(),
        "content-type": "application/json",
      },
      body: JSON.stringify({
        namespace: "ringzero",
        entity_id: phone,
        ...(entry.tenantId ? { tenant_id: entry.tenantId } : {}),
        content: lines.join("\n"),
        metadata: {
          app: "ringzero",
          phone,
          ...(entry.callerName ? { callerName: entry.callerName } : {}),
          ...(entry.booking
            ? {
                bookingId: entry.booking.id,
                slot: entry.booking.slot,
                dateKey: entry.booking.dateKey,
              }
            : {}),
        },
      }),
      signal: AbortSignal.timeout(RETAIN_TIMEOUT_MS),
    });
    return { ok: res.ok, skipped: false };
  } catch {
    return { ok: false, skipped: false };
  }
}

export function formatCallerMemoryPrompt(memory: CallerMemory | null | undefined): string | null {
  if (!memory) return null;
  const parts: string[] = [];
  if (memory.callerName) parts.push(`Caller name: ${memory.callerName}`);
  if (memory.summary) parts.push(`Summary: ${memory.summary}`);
  if (memory.facts.length > 0) {
    parts.push("Prior notes: " + memory.facts.slice(0, 4).join(" ; "));
  }
  if (parts.length === 0) return null;
  return (
    "Returning caller memory (recognize them naturally if relevant, without reciting raw metadata): " +
    parts.join(" | ")
  );
}
