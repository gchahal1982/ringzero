import { afterEach, describe, expect, it } from "vitest";
import { onRequest, type Env } from "../src/api/router.js";
import { buildSystemPrompt, runTurn } from "../src/core/desk.js";
import { MemoryStore } from "../src/core/memoryStore.js";
import {
  normalizeCallerPhone,
  recallCallerMemory,
  retainCallerMemory,
} from "../src/core/mnemoverse.js";
import {
  createNangoConnectSession,
  listNangoConnections,
  listNangoIntegrations,
  syncBookingToCustomerCalendar,
} from "../src/core/nangoCalendar.js";
import {
  getPyaiLedger,
  PYAI_TRANCHE_2_THRESHOLD_USD,
  recordPyaiUsage,
  triggerPyaiOutboundCall,
} from "../src/core/pyai.js";
import { emitTelemetry } from "../src/core/telemetry.js";
import type { Booking } from "../src/core/types.js";
import { makeWav, stubLlm } from "./helpers.js";

class FakeKV {
  map = new Map<string, string>();
  async get(key: string): Promise<string | null> {
    return this.map.get(key) ?? null;
  }
  async put(key: string, value: string): Promise<void> {
    this.map.set(key, value);
  }
  async list(opts?: { prefix?: string }): Promise<{ keys: Array<{ name: string }> }> {
    const prefix = opts?.prefix ?? "";
    return { keys: [...this.map.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name })) };
  }
}

function req(path: string, init?: RequestInit): Request {
  return new Request("https://ringzero.auraone.ai" + path, init);
}

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe("pyai: outbound confirmations, reminders & $2,000 Tranche-2 ledger metering", () => {
  it("performs a graceful zero-fetch no-op when PYAI_API_KEY is unconfigured", async () => {
    let called = false;
    const kv = new FakeKV();
    const res = await triggerPyaiOutboundCall({
      env: {},
      store: kv,
      input: {
        kind: "booking_confirmation",
        toPhone: "(512) 555-0148",
        businessName: "Apex Air & Heat",
        slot: "2:00 PM – 4:00 PM",
        dateLabel: "Tue, Dec 22",
      },
      fetchImpl: (async () => {
        called = true;
        return new Response("{}");
      }) as typeof fetch,
    });
    expect(res).toEqual({ ok: true, skipped: true, reason: "pyai_not_configured" });
    expect(called).toBe(false);
  });

  it("places outbound calls via PyAI, meters KV spend/minutes, and flags Tranche-2 unlock at $2,000", async () => {
    const kv = new FakeKV();
    const env = {
      PYAI_API_KEY: "pyai_test_key",
      PYAI_ORG_ID: "org_4307a2ca999",
      PYAI_COST_PER_MINUTE_USD: "0.20",
    };

    // Pre-seed $1,999.60 of prior metered usage
    await recordPyaiUsage({ store: kv, env, minutes: 9998, costUsd: 1999.6 });
    const before = await getPyaiLedger(kv, env);
    expect(before.tranche2Unlocked).toBe(false);
    expect(before.remainingToTranche2Usd).toBe(0.4);

    let capturedUrl = "";
    let capturedHeaders: Headers | null = null;
    let capturedBody: Record<string, unknown> = {};

    const result = await triggerPyaiOutboundCall({
      env,
      store: kv,
      input: {
        kind: "appointment_reminder",
        toPhone: "(512) 555-0148",
        callerName: "Sarah",
        businessName: "Apex Air & Heat",
        slot: "2:00 PM – 4:00 PM",
        dateLabel: "Tue, Dec 22",
        bookingId: "bk_1234",
        estimatedMinutes: 2.5,
      },
      fetchImpl: (async (url: RequestInfo | URL, init?: RequestInit) => {
        capturedUrl = String(url);
        capturedHeaders = new Headers(init?.headers);
        capturedBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return new Response(JSON.stringify({ call_id: "pyai_call_88", status: "queued", estimated_minutes: 2.5 }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }) as typeof fetch,
    });

    expect(capturedUrl).toBe("https://api.pyai.io/v1/calls/outbound");
    expect(capturedHeaders!.get("authorization")).toBe("Bearer pyai_test_key");
    expect(capturedHeaders!.get("x-pyai-org-id")).toBe("org_4307a2ca999");
    expect(capturedBody.to).toBe("+15125550148");
    expect(capturedBody.kind).toBe("appointment_reminder");

    expect(result.ok).toBe(true);
    if (result.ok && !result.skipped) {
      expect(result.callId).toBe("pyai_call_88");
      expect(result.ledger.tranche2ThresholdUsd).toBe(PYAI_TRANCHE_2_THRESHOLD_USD);
      expect(result.ledger.estimatedSpendUsd).toBe(2000.1);
      expect(result.ledger.tranche2Unlocked).toBe(true);
      expect(result.ledger.remainingToTranche2Usd).toBe(0);
    }

    // Route test: GET /api/telephony/pyai-ledger
    const ledgerRes = await onRequest({
      request: req("/api/telephony/pyai-ledger"),
      env: { ...env, DESK: kv },
    });
    expect(ledgerRes.status).toBe(200);
    const ledgerBody = await ledgerRes.json();
    expect(ledgerBody.configured).toBe(true);
    expect(ledgerBody.ledger.tranche2Unlocked).toBe(true);
  });
});

describe("mnemoverse: Prism-routed caller memory (no-op + active path + desk.ts)", () => {
  it("normalizes caller phone numbers cleanly", () => {
    expect(normalizeCallerPhone("(512) 555-0148")).toBe("+15125550148");
    expect(normalizeCallerPhone("512-555-0148")).toBe("+15125550148");
    expect(normalizeCallerPhone("+15125550148")).toBe("+15125550148");
    expect(normalizeCallerPhone("123")).toBeNull();
  });

  it("is a strict zero-fetch no-op when PRISM_MNEMOVERSE_ENABLED is disabled or PRISM_API_KEY is missing", async () => {
    let called = false;
    const fakeFetch = (async () => {
      called = true;
      return new Response("{}");
    }) as typeof fetch;

    const recalledDisabled = await recallCallerMemory(
      { PRISM_API_KEY: "prism-key" },
      { phone: "(512) 555-0148" },
      fakeFetch,
    );
    expect(recalledDisabled).toBeNull();

    const retainedDisabled = await retainCallerMemory(
      { PRISM_API_KEY: "prism-key", PRISM_MNEMOVERSE_ENABLED: "false" },
      { phone: "(512) 555-0148", transcript: "hi", reply: "hello" },
      fakeFetch,
    );
    expect(retainedDisabled).toEqual({ ok: true, skipped: true });
    expect(called).toBe(false);
  });

  it("calls Prism /v1/mnemoverse/{recall,retain} strictly via X-Prism-Key and wires into desk.ts", async () => {
    const calls: Array<{ url: string; prismKey: string | null; body: Record<string, unknown> }> = [];
    const fakeFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const headers = new Headers(init?.headers);
      calls.push({
        url,
        prismKey: headers.get("x-prism-key"),
        body: JSON.parse(String(init?.body)) as Record<string, unknown>,
      });
      if (url.endsWith("/v1/mnemoverse/recall")) {
        return new Response(
          JSON.stringify({
            caller_name: "Sarah",
            memories: [{ text: "Has a Carrier AC unit at 402 Oak Street" }],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as typeof fetch;

    const env = {
      PRISM_API_KEY: "prism-only-key",
      PRISM_BASE_URL: "https://prism.auraone.ai",
      PRISM_MNEMOVERSE_ENABLED: "true",
    };

    const store = new MemoryStore();
    const llm = stubLlm([
      {
        content: JSON.stringify({
          speech: "Hi Sarah, we've got you booked for 2 to 4 PM for the Oak Street unit.",
          intent: "book",
          book: { slot: "2:00 PM – 4:00 PM" },
          caller_name: "Sarah",
          phone: "(512) 555-0148",
        }),
      },
    ]);

    const pending: Array<Promise<unknown>> = [];
    const turn = await runTurn({
      transcript: "My AC is acting up again today",
      callerPhone: "(512) 555-0148",
      deps: {
        llm: llm.llm,
        store,
        waitUntil: (p) => pending.push(p),
        memory: {
          recall: (phone, query) => recallCallerMemory(env, { phone, query }, fakeFetch),
          retain: (entry) => retainCallerMemory(env, entry, fakeFetch),
        },
        now: () => new Date("2026-12-22T18:00:00Z"),
        newId: () => "call-mem-01",
      },
    });

    await Promise.all(pending);

    expect(turn.record.outcome).toBe("booked");
    // System prompt injected recalled caller memory
    const systemPrompt = llm.requests[0]![0]!.content;
    expect(systemPrompt).toContain("Sarah");
    expect(systemPrompt).toContain("402 Oak Street");

    // Verify Prism-first contract (both recall + retain hit Prism with X-Prism-Key)
    expect(calls).toHaveLength(2);
    expect(calls[0]!.url).toBe("https://prism.auraone.ai/v1/mnemoverse/recall");
    expect(calls[0]!.prismKey).toBe("prism-only-key");
    expect(calls[0]!.body.entity_id).toBe("+15125550148");

    expect(calls[1]!.url).toBe("https://prism.auraone.ai/v1/mnemoverse/retain");
    expect(calls[1]!.prismKey).toBe("prism-only-key");
    expect(calls[1]!.body.entity_id).toBe("+15125550148");
    expect(String(calls[1]!.body.content)).toContain("2:00 PM – 4:00 PM");

    // Prompt without memory stays clean & unchanged
    const plain = buildSystemPrompt({ dateLabel: "Tue, Dec 22", available: ["2:00 PM – 4:00 PM"] });
    expect(plain).not.toContain("Returning caller memory");
  });
});

describe("nangoCalendar: customer calendar/FSM sync (google-calendar, cal-com, servicetitan, jobber)", () => {
  const sampleBooking: Booking = {
    id: "bk_sync_01",
    slot: "2:00 PM – 4:00 PM",
    dateKey: "2026-12-22",
    dateLabel: "Tue, Dec 22",
    createdAt: "2026-12-22T18:00:00Z",
    callerName: "Sarah",
    phone: "+15125550148",
  };

  it("returns graceful no-op when NANGO_SECRET_KEY is unset and lists integrations/connections when configured", async () => {
    const skipped = await syncBookingToCustomerCalendar({
      env: {},
      provider: "google-calendar",
      connectionId: "conn_1",
      booking: sampleBooking,
    });
    expect(skipped).toEqual({
      ok: true,
      skipped: true,
      reason: "nango_not_configured",
      provider: "google-calendar",
    });

    const fakeFetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/integrations")) {
        return new Response(JSON.stringify({ data: [{ unique_key: "google-calendar", provider: "google-calendar" }] }), {
          status: 200,
        });
      }
      if (url.includes("/connections")) {
        return new Response(
          JSON.stringify({ connections: [{ connection_id: "conn_apex", provider_config_key: "google-calendar" }] }),
          { status: 200 },
        );
      }
      if (url.endsWith("/connect/sessions")) {
        return new Response(JSON.stringify({ data: { token: "nango_sess_tok", connect_link: "https://connect.nango.dev/x" } }), {
          status: 200,
        });
      }
      return new Response("{}", { status: 404 });
    }) as typeof fetch;

    const env = { NANGO_SECRET_KEY: "nango_test_secret" };
    const ints = await listNangoIntegrations(env, fakeFetch);
    expect(ints.status).toBe(200);
    expect(ints.integrations).toHaveLength(1);

    const conns = await listNangoConnections(env, { integrationId: "google-calendar" }, fakeFetch);
    expect(conns.status).toBe(200);
    expect(conns.connections[0]!.connection_id).toBe("conn_apex");

    const sess = await createNangoConnectSession(env, { endUserId: "tenant_apex" }, fakeFetch);
    expect(sess.token).toBe("nango_sess_tok");
  });

  it("syncs bookings across all 4 calendar/FSM providers via Nango Proxy headers", async () => {
    const providers = ["google-calendar", "cal-com", "servicetitan", "jobber"] as const;
    const seen: Array<{ url: string; connId: string | null; providerKey: string | null }> = [];

    const fakeFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      seen.push({
        url: String(input),
        connId: headers.get("connection-id"),
        providerKey: headers.get("provider-config-key"),
      });
      return new Response(JSON.stringify({ id: "ext_999" }), { status: 200 });
    }) as typeof fetch;

    for (const provider of providers) {
      const out = await syncBookingToCustomerCalendar({
        env: { NANGO_SECRET_KEY: "nango_test_secret", NANGO_BASE_URL: "https://api.nango.dev" },
        provider,
        connectionId: `conn_${provider}`,
        booking: sampleBooking,
        fetchImpl: fakeFetch,
      });
      expect(out.ok).toBe(true);
      if (out.ok && !out.skipped) {
        expect(out.externalId).toBe("ext_999");
      }
    }

    expect(seen.map((s) => s.providerKey)).toEqual([...providers]);
    expect(seen[0]!.url).toContain("/proxy/calendar/v3/calendars/primary/events");
    expect(seen[1]!.url).toContain("/proxy/v2/bookings");
    expect(seen[2]!.url).toContain("/proxy/jpm/v2/tenant/default/jobs");
    expect(seen[3]!.url).toContain("/proxy/api/graphql");
  });

  it("exposes /api/integrations/calendar/status and fails closed 503 on /sync when unconfigured", async () => {
    const statusRes = await onRequest({
      request: req("/api/integrations/calendar/status"),
      env: { DESK: new FakeKV() },
    });
    expect(statusRes.status).toBe(200);
    expect(await statusRes.json()).toMatchObject({
      ok: true,
      configured: false,
      providers: ["google-calendar", "cal-com", "servicetitan", "jobber"],
    });

    const syncRes = await onRequest({
      request: req("/api/integrations/calendar/sync", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ provider: "google-calendar", connectionId: "c1", booking: sampleBooking }),
      }),
      env: { DESK: new FakeKV() },
    });
    expect(syncRes.status).toBe(503);
    expect((await syncRes.json()).error).toBe("nango_not_configured");
  });
});

describe("mixpanel: non-blocking server telemetry forwarding & /api/health readiness", () => {
  it("forwards Mixpanel /track events when MIXPANEL_TOKEN is set and makes zero calls when unset", async () => {
    const captured: Array<{ url: string; body: unknown }> = [];
    const fakeFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      captured.push({ url: String(input), body: JSON.parse(String(init?.body)) });
      return new Response("1", { status: 200 });
    }) as typeof fetch;

    const pending: Array<Promise<unknown>> = [];
    emitTelemetry({}, { event: "ringzero_demo_call", distinctId: "c0" }, (p) => pending.push(p), fakeFetch);
    await Promise.all(pending);
    expect(captured).toHaveLength(0);

    emitTelemetry(
      { MIXPANEL_TOKEN: "0123456789abcdef0123456789abcdef" },
      { event: "ringzero_demo_booking", distinctId: "bk_1", properties: { slot: "2:00 PM – 4:00 PM" } },
      (p) => pending.push(p),
      fakeFetch,
    );
    await Promise.all(pending);

    expect(captured).toHaveLength(1);
    expect(captured[0]!.url).toBe("https://api.mixpanel.com/track");
    const events = captured[0]!.body as Array<{ event: string; properties: Record<string, unknown> }>;
    expect(events[0]!.event).toBe("ringzero_demo_booking");
    expect(events[0]!.properties).toMatchObject({
      token: "0123456789abcdef0123456789abcdef",
      distinct_id: "bk_1",
      app: "ringzero",
      slot: "2:00 PM – 4:00 PM",
    });
  });

  it("emits Mixpanel events on /api/turn bookings and reports full non-secret readiness on /api/health", async () => {
    const mixpanelEvents: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/inference/v1/chat/completions")) {
        return new Response(
          JSON.stringify({
            model: "auto",
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    speech: "Booked for 2 to 4 PM today!",
                    intent: "book",
                    book: { slot: "2:00 PM – 4:00 PM" },
                    caller_name: "Alex",
                    phone: "+15125550148",
                  }),
                },
              },
            ],
            usage: { total_tokens: 180 },
          }),
          { status: 200, headers: { "content-type": "application/json", "x-firerouter-served-model": "deepseek-v4" } },
        );
      }
      if (url.includes("/v1/voice/cartesia/tts/bytes")) {
        return new Response(makeWav(1.0) as unknown as BodyInit, { status: 200, headers: { "content-type": "audio/wav" } });
      }
      if (url === "https://api.mixpanel.com/track") {
        const parsed = JSON.parse(String(init?.body)) as Array<{ event: string }>;
        mixpanelEvents.push(...parsed.map((e) => e.event));
        return new Response("1", { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as typeof fetch;

    const env: Env = {
      FIREWORKS_API_KEY: "fw-secret",
      PRISM_API_KEY: "prism-secret",
      PRISM_MNEMOVERSE_ENABLED: "false",
      LIVEKIT_URL: "wss://lk.livekit.cloud",
      LIVEKIT_API_KEY: "lk-key",
      LIVEKIT_API_SECRET: "lk-secret-dont-leak",
      PYAI_API_KEY: "pyai-secret-dont-leak",
      NANGO_SECRET_KEY: "nango-secret-dont-leak",
      MIXPANEL_TOKEN: "mixpanel-secret-dont-leak",
      DESK: new FakeKV(),
    };

    const healthRes = await onRequest({ request: req("/api/health"), env });
    expect(healthRes.status).toBe(200);
    const health = await healthRes.json();
    expect(health).toMatchObject({
      ok: true,
      livekit: { configured: true, sipReady: true },
      pyai: { configured: true },
      mnemoverse: { enabled: false, prismReady: true, active: false },
      nango: { configured: true },
      telemetry: { mixpanel: true },
    });
    const serialized = JSON.stringify(health);
    expect(serialized).not.toContain("dont-leak");

    const pending: Array<Promise<unknown>> = [];
    const turnRes = await onRequest({
      request: req("/api/turn", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ transcript: "My AC stopped cooling, can you come today?" }),
      }),
      env,
      waitUntil: (p) => pending.push(p),
    });
    expect(turnRes.status).toBe(200);
    await Promise.all(pending);
    expect(mixpanelEvents).toContain("ringzero_demo_call");
    expect(mixpanelEvents).toContain("ringzero_demo_booking");
  });
});
