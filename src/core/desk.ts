// RingZero front desk brain: availability -> Nexus Auto (JSON decision) -> tools
// (book_slot, send_sms) -> Cartesia TTS. Pure orchestration; all I/O is injected.

import { BUSINESS, dateParts, smsConfirmation } from "./business.js";
import { mergeCallerMemories } from "./hindsight.js";
import {
  formatCallerMemoryPrompt,
  type CallerMemory,
  type CallerMemoryWrite,
} from "./mnemoverse.js";
import type { ChatMessage, LlmResult } from "./nexus.js";
import { availableSlots } from "./tools.js";
import type { Booking, CallRecord, ToolCall, Usage } from "./types.js";

export type { CallerMemory, CallerMemoryWrite };

export interface CallerMemoryHook {
  recall(phone: string, query: string): Promise<CallerMemory | null>;
  retain(entry: CallerMemoryWrite): Promise<unknown>;
}

export interface DeskStore {
  getBookings(dateKey: string): Promise<Booking[]>;
  addBooking(booking: Booking): Promise<void>;
  addCall(call: CallRecord): Promise<void>;
  listCalls(): Promise<CallRecord[]>;
}

export interface DeskTtsResult {
  wav: Uint8Array;
  mime?: string;
  ms: number;
  durationSec?: number;
}

export interface TurnDeps {
  llm: (messages: ChatMessage[]) => Promise<LlmResult>;
  tts?: (text: string) => Promise<DeskTtsResult>;
  store: DeskStore;
  memory?: CallerMemoryHook;
  hindsight?: CallerMemoryHook;
  waitUntil?: (promise: Promise<unknown>) => void;
  now?: () => Date;
  newId?: () => string;
}

export interface TurnResult {
  record: CallRecord;
  audio?: { wav: Uint8Array; mime: string; durationSec?: number };
}

export interface ModelDecision {
  speech: string;
  book: { slot: string } | null;
  callerName?: string;
  phone?: string;
  intent?: string;
}

export function buildSystemPrompt(args: {
  dateLabel: string;
  available: string[];
  callerMemory?: CallerMemory | null;
}): string {
  const slots = args.available.length > 0 ? args.available.join(" | ") : "(fully booked today)";
  const memoryLine = formatCallerMemoryPrompt(args.callerMemory);
  return [
    "You are the AI voice front desk for " + BUSINESS.name + ", an HVAC company in " + BUSINESS.city + ".",
    "You answer on the first ring, 24/7. Every call you answer is a job a competitor did not get.",
    "Today is " + args.dateLabel + ". Available appointment windows today: " + slots + ".",
    ...(memoryLine ? ["", memoryLine] : []),
    "",
    "You are on a PHONE CALL. Keep \"speech\" under 16 words: one or two short spoken sentences. No lists, no markdown, no emojis.",
    "When the caller describes a problem (AC out, heat out, etc.) and wants service today, book the FIRST available window in the list immediately. Never ask permission, and never ask for the caller's name or phone number before booking — just confirm the booking and say the text confirmation is on the way.",
    "Only book a window from the available list, using its exact text. If the caller asks anything else (pricing, hours, maintenance plans, service area), answer briefly and helpfully: we service the greater Austin area, maintenance plans start at $19/mo, and the diagnostic fee is $89, credited toward the repair.",
    "If the caller gives their name or phone number, capture it.",
    "Return ONLY a JSON object (no markdown, no prose outside it) with this exact shape:",
    "{\"speech\": \"<what you say to the caller>\", \"intent\": \"book\" | \"question\" | \"other\", \"book\": {\"slot\": \"<exact available window>\"} | null, \"caller_name\": string | null, \"phone\": string | null}",
  ].join("\n");
}

export function extractJsonObject(text: string): Record<string, unknown> | null {
  const trimmed = text.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  try {
    const v: unknown = JSON.parse(trimmed);
    if (v && typeof v === "object" && !Array.isArray(v)) return v as Record<string, unknown>;
  } catch {
    // fall through to brace scan
  }
  const start = trimmed.indexOf("{");
  if (start < 0) return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) {
        try {
          const v: unknown = JSON.parse(trimmed.slice(start, i + 1));
          if (v && typeof v === "object" && !Array.isArray(v)) return v as Record<string, unknown>;
        } catch {
          return null;
        }
        return null;
      }
    }
  }
  return null;
}

export function parseDecision(text: string): ModelDecision {
  const obj = extractJsonObject(text);
  if (!obj) {
    const raw = text.trim().slice(0, 800);
    return { speech: raw.length > 0 ? raw : "…", book: null };
  }
  let speech = typeof obj.speech === "string" ? obj.speech.trim() : "";
  if (!speech) speech = "…";
  let book: { slot: string } | null = null;
  const rawBook = obj.book;
  if (rawBook && typeof rawBook === "object" && !Array.isArray(rawBook)) {
    const slot = (rawBook as Record<string, unknown>).slot;
    if (typeof slot === "string" && slot.trim().length > 0) book = { slot: slot.trim() };
  }
  const decision: ModelDecision = { speech, book };
  if (typeof obj.caller_name === "string" && obj.caller_name.trim()) decision.callerName = obj.caller_name.trim();
  if (typeof obj.phone === "string" && obj.phone.trim()) decision.phone = obj.phone.trim();
  if (typeof obj.intent === "string" && obj.intent.trim()) decision.intent = obj.intent.trim();
  return decision;
}

export async function runTurn(input: {
  transcript: string;
  sttMs?: number;
  callerPhone?: string;
  callerMemory?: CallerMemory | null;
  deps: TurnDeps;
}): Promise<TurnResult> {
  const { deps } = input;
  const now = (deps.now ?? (() => new Date()))();
  const { dateKey, dateLabel } = dateParts(now, BUSINESS.timeZone);
  const id = deps.newId ? deps.newId() : crypto.randomUUID();
  const callStartedAt = new Date().toISOString();
  const serverStart = performance.now();
  const toolCalls: ToolCall[] = [];

  const tAvail = performance.now();
  const bookings = await deps.store.getBookings(dateKey);
  const available = availableSlots(BUSINESS.slots, bookings);
  const bookedSlots = BUSINESS.slots.filter((s) => !available.includes(s));
  toolCalls.push({
    name: "check_availability",
    args: { date: dateKey },
    result: { available, booked: bookedSlots },
    ok: true,
    ms: Math.round(performance.now() - tAvail),
    at: new Date().toISOString(),
  });

  let callerMemory: CallerMemory | null = input.callerMemory ?? null;
  if (!callerMemory && input.callerPhone && (deps.memory || deps.hindsight)) {
    const [mnemoRes, hindsightRes] = await Promise.all([
      deps.memory
        ? deps.memory.recall(input.callerPhone, input.transcript).catch(() => null)
        : Promise.resolve(null),
      deps.hindsight
        ? deps.hindsight.recall(input.callerPhone, input.transcript).catch(() => null)
        : Promise.resolve(null),
    ]);
    callerMemory = mergeCallerMemories(mnemoRes, hindsightRes);
  }

  const messages: ChatMessage[] = [
    { role: "system", content: buildSystemPrompt({ dateLabel, available, callerMemory }) },
    { role: "user", content: input.transcript },
  ];

  let llm: LlmResult = await deps.llm(messages);
  let llmTotalMs = llm.ms;
  let decision = parseDecision(llm.content);
  let booking: Booking | null = null;

  for (let attempt = 0; attempt < 2; attempt++) {
    const slot = decision.book?.slot;
    if (!slot) break;
    if (available.includes(slot)) {
      const tBook = performance.now();
      booking = {
        id: "bk_" + id.slice(0, 8),
        slot,
        dateKey,
        dateLabel,
        createdAt: new Date().toISOString(),
        ...(decision.callerName ? { callerName: decision.callerName } : {}),
        ...(decision.phone ? { phone: decision.phone } : {}),
      };
      await deps.store.addBooking(booking);
      toolCalls.push({
        name: "book_slot",
        args: { slot },
        result: { ok: true, bookingId: booking.id },
        ok: true,
        ms: Math.round(performance.now() - tBook),
        at: new Date().toISOString(),
      });
      break;
    }
    toolCalls.push({
      name: "book_slot",
      args: { slot },
      result: { ok: false, reason: "slot_unavailable", available },
      ok: false,
      ms: 0,
      at: new Date().toISOString(),
    });
    if (attempt === 0) {
      messages.push({ role: "assistant", content: llm.content });
      messages.push({
        role: "user",
        content:
          'The window "' + slot + '" is already booked. Available windows today: ' +
          (available.join(", ") || "none") + ". Reply again in the same JSON shape, booking one of the available windows or none.",
      });
      llm = await deps.llm(messages);
      llmTotalMs += llm.ms;
      decision = parseDecision(llm.content);
    }
  }

  let sms: string | null = null;
  if (booking) {
    const tSms = performance.now();
    sms = smsConfirmation({
      ...(booking.callerName ? { name: booking.callerName } : {}),
      dateLabel,
      slot: booking.slot,
    });
    toolCalls.push({
      name: "send_sms",
      args: { to: booking.phone ?? "caller" },
      result: { ok: true, simulated: true, body: sms },
      ok: true,
      ms: Math.round(performance.now() - tSms),
      at: new Date().toISOString(),
    });
  }

  let audio: TurnResult["audio"];
  let ttsMs: number | undefined;
  let ttsError: string | undefined;
  if (deps.tts) {
    try {
      const t = await deps.tts(decision.speech);
      audio = {
        wav: t.wav,
        mime: t.mime ?? "audio/wav",
        ...(t.durationSec !== undefined ? { durationSec: t.durationSec } : {}),
      };
      ttsMs = t.ms;
    } catch (err) {
      ttsError = err instanceof Error ? err.message : String(err);
    }
  }

  const timings: CallRecord["timings"] = {
    ...(input.sttMs !== undefined ? { sttMs: Math.round(input.sttMs) } : {}),
    llmMs: Math.round(llmTotalMs),
    ...(ttsMs !== undefined ? { ttsMs: Math.round(ttsMs) } : {}),
    serverMs: Math.round(performance.now() - serverStart),
  };

  const usage: Usage = { ...llm.usage };

  const record: CallRecord = {
    id,
    startedAt: callStartedAt,
    transcript: input.transcript,
    reply: decision.speech,
    servedModel: llm.servedModel,
    usage,
    timings,
    toolCalls,
    booking,
    sms,
    outcome: booking ? "booked" : "info",
    ...(audio?.durationSec !== undefined ? { audioDurationSec: audio.durationSec } : {}),
    ...(ttsError ? { error: "tts_failed: " + ttsError } : {}),
  };
  await deps.store.addCall(record);

  const memoryPhone = decision.phone ?? input.callerPhone;
  if ((deps.memory || deps.hindsight) && memoryPhone) {
    const callerName = decision.callerName ?? callerMemory?.callerName;
    const entry: CallerMemoryWrite = {
      phone: memoryPhone,
      ...(callerName ? { callerName } : {}),
      transcript: input.transcript,
      reply: decision.speech,
      booking,
    };
    const writes: Array<Promise<unknown>> = [];
    if (deps.memory) {
      writes.push(Promise.resolve().then(() => deps.memory!.retain(entry)).catch(() => undefined));
    }
    if (deps.hindsight) {
      writes.push(Promise.resolve().then(() => deps.hindsight!.retain(entry)).catch(() => undefined));
    }
    const writePromise = Promise.allSettled(writes).then(() => undefined);
    if (typeof deps.waitUntil === "function") {
      deps.waitUntil(writePromise);
    } else {
      void writePromise;
    }
  }

  const result: TurnResult = { record };
  if (audio) result.audio = audio;
  return result;
}
