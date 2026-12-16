import { describe, expect, it } from "vitest";
import { BUSINESS, dateParts, smsConfirmation } from "../src/core/business.js";
import { buildSystemPrompt, extractJsonObject, parseDecision, runTurn } from "../src/core/desk.js";
import { MemoryStore } from "../src/core/memoryStore.js";
import { availableSlots } from "../src/core/tools.js";
import type { Booking } from "../src/core/types.js";
import { makeWav, stubLlm } from "./helpers.js";

const NOW = () => new Date("2026-12-16T18:00:00Z"); // 12:00 PM in Austin

function bookingJson(slot: string | null, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({
    speech: slot
      ? "Yes, we can get a tech out today between 2 and 4 PM. You're booked, and I'm texting your confirmation now."
      : "Our diagnostic fee is $89, credited toward the repair.",
    intent: slot ? "book" : "question",
    book: slot ? { slot } : null,
    caller_name: null,
    phone: null,
    ...extra,
  });
}

describe("business: dateParts + sms", () => {
  it("formats the date in the business timezone", () => {
    expect(dateParts(NOW(), BUSINESS.timeZone)).toEqual({ dateKey: "2026-12-16", dateLabel: "Wed, Dec 16" });
  });
  it("builds the SMS confirmation", () => {
    const sms = smsConfirmation({ dateLabel: "Wed, Dec 16", slot: "2:00 PM – 4:00 PM" });
    expect(sms).toContain("Apex Air & Heat");
    expect(sms).toContain("2:00 PM – 4:00 PM");
    expect(sms.startsWith("Hi there")).toBe(true);
    expect(smsConfirmation({ name: "Gurbaksh", dateLabel: "Wed, Dec 16", slot: "2:00 PM – 4:00 PM" }).startsWith("Hi Gurbaksh")).toBe(true);
  });
  it("availableSlots excludes booked slots", () => {
    const bookings: Booking[] = [{ id: "b1", slot: "2:00 PM – 4:00 PM", dateKey: "2026-12-16", dateLabel: "Wed, Dec 16", createdAt: "x" }];
    expect(availableSlots(BUSINESS.slots, bookings)).toEqual(["10:00 AM – 12:00 PM", "4:00 PM – 6:00 PM"]);
  });
});

describe("desk: prompt + parsing", () => {
  it("system prompt lists only available slots and demands JSON", () => {
    const p = buildSystemPrompt({ dateLabel: "Wed, Dec 16", available: ["10:00 AM – 12:00 PM", "4:00 PM – 6:00 PM"] });
    expect(p).toContain("Apex Air & Heat");
    expect(p).toContain("10:00 AM – 12:00 PM | 4:00 PM – 6:00 PM");
    expect(p).not.toContain("2:00 PM – 4:00 PM");
    expect(p).toContain("Return ONLY a JSON object");
  });

  it("extracts JSON from plain, fenced and prose-wrapped replies", () => {
    const payload = JSON.stringify({ speech: "hi", book: null });
    expect(extractJsonObject(payload)).toEqual({ speech: "hi", book: null });
    expect(extractJsonObject("```json\n" + payload + "\n```")).toEqual({ speech: "hi", book: null });
    expect(extractJsonObject("sure! " + payload + " done")).toEqual({ speech: "hi", book: null });
    expect(extractJsonObject("no json here")).toBeNull();
    const tricky = JSON.stringify({ speech: 'quote " } not end' });
    expect(extractJsonObject("prefix " + tricky + " tail")).toEqual({ speech: 'quote " } not end' });
  });

  it("parses a decision and tolerates non-JSON with honest fallback speech", () => {
    const d = parseDecision(bookingJson("2:00 PM – 4:00 PM"));
    expect(d.book).toEqual({ slot: "2:00 PM – 4:00 PM" });
    expect(d.speech).toContain("between 2 and 4");
    const raw = parseDecision("Sorry, I did not catch that.");
    expect(raw.book).toBeNull();
    expect(raw.speech).toBe("Sorry, I did not catch that.");
  });
});

describe("desk: runTurn", () => {
  it("books the slot, texts the confirmation, speaks via TTS and records telemetry", async () => {
    const store = new MemoryStore();
    const llm = stubLlm([{ content: bookingJson("2:00 PM – 4:00 PM"), servedModel: "deepseek-v4p1-flash-1214-ultrafast", ms: 310 }]);
    let ttsText = "";
    const result = await runTurn({
      transcript: "My AC is out, can someone come today?",
      deps: {
        llm: llm.llm,
        tts: async (text) => {
          ttsText = text;
          return { wav: makeWav(1.5), mime: "audio/wav", ms: 420, durationSec: 1.5 };
        },
        store,
        now: NOW,
        newId: () => "call-test-0001",
      },
    });
    const rec = result.record;
    expect(rec.outcome).toBe("booked");
    expect(rec.booking).not.toBeNull();
    expect(rec.booking!.slot).toBe("2:00 PM – 4:00 PM");
    expect(rec.booking!.dateKey).toBe("2026-12-16");
    expect(rec.sms).toContain("2:00 PM – 4:00 PM");
    expect(ttsText).toBe(rec.reply);
    expect(result.audio).toBeDefined();
    expect(result.audio!.wav.byteLength).toBeGreaterThan(44);
    expect(rec.audioDurationSec).toBe(1.5);
    expect(rec.servedModel).toBe("deepseek-v4p1-flash-1214-ultrafast");
    expect(rec.usage.totalTokens).toBe(380);
    expect(rec.timings.llmMs).toBe(310);
    expect(rec.timings.ttsMs).toBe(420);
    expect(rec.toolCalls.map((t) => t.name)).toEqual(["check_availability", "book_slot", "send_sms"]);
    expect(rec.toolCalls.every((t) => t.ok)).toBe(true);
    expect(rec.toolCalls[0]!.result).toEqual({ available: BUSINESS.slots, booked: [] });
    expect(rec.toolCalls[2]!.result).toMatchObject({ simulated: true });
    expect(await store.getBookings("2026-12-16")).toHaveLength(1);
    expect(await store.listCalls()).toHaveLength(1);
  });

  it("retries once when the model picks a slot already booked, then books an available one", async () => {
    const store = new MemoryStore();
    await store.addBooking({ id: "b0", slot: "2:00 PM – 4:00 PM", dateKey: "2026-12-16", dateLabel: "Wed, Dec 16", createdAt: "x" });
    const llm = stubLlm([
      { content: bookingJson("2:00 PM – 4:00 PM"), ms: 100 },
      { content: bookingJson("4:00 PM – 6:00 PM"), ms: 120 },
    ]);
    const result = await runTurn({
      transcript: "My AC is out, can someone come today?",
      deps: { llm: llm.llm, store, now: NOW, newId: () => "call-test-0002" },
    });
    const rec = result.record;
    expect(llm.callCount()).toBe(2);
    expect(rec.booking!.slot).toBe("4:00 PM – 6:00 PM");
    expect(rec.toolCalls.map((t) => [t.name, t.ok])).toEqual([
      ["check_availability", true],
      ["book_slot", false],
      ["book_slot", true],
      ["send_sms", true],
    ]);
    expect(rec.timings.llmMs).toBe(220);
    const promptSeen = llm.requests[1]!;
    expect(promptSeen.some((m) => m.content.includes("Available windows today"))).toBe(true);
    expect(promptSeen.some((m) => m.content.includes("10:00 AM – 12:00 PM, 4:00 PM – 6:00 PM"))).toBe(true);
    expect(await store.getBookings("2026-12-16")).toHaveLength(2);
  });

  it("answers an info question without booking", async () => {
    const store = new MemoryStore();
    const llm = stubLlm([{ content: bookingJson(null) }]);
    const result = await runTurn({
      transcript: "What's your diagnostic fee?",
      deps: { llm: llm.llm, store, now: NOW, newId: () => "call-test-0003" },
    });
    const rec = result.record;
    expect(rec.outcome).toBe("info");
    expect(rec.booking).toBeNull();
    expect(rec.sms).toBeNull();
    expect(rec.toolCalls.map((t) => t.name)).toEqual(["check_availability"]);
    expect(rec.reply).toContain("$89");
    expect(result.audio).toBeUndefined();
    expect(await store.getBookings("2026-12-16")).toHaveLength(0);
  });

  it("records an honest tts_failed error instead of failing the booking", async () => {
    const store = new MemoryStore();
    const llm = stubLlm([{ content: bookingJson("10:00 AM – 12:00 PM") }]);
    const result = await runTurn({
      transcript: "My AC is out, can someone come today?",
      deps: {
        llm: llm.llm,
        tts: async () => {
          throw new Error("Prism TTS failed (HTTP 409)");
        },
        store,
        now: NOW,
        newId: () => "call-test-0004",
      },
    });
    expect(result.record.outcome).toBe("booked");
    expect(result.record.error).toContain("tts_failed");
    expect(result.audio).toBeUndefined();
  });
});
