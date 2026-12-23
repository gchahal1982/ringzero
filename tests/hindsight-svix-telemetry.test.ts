import { afterEach, describe, expect, it } from "vitest";
import { loadAgentConfig, readinessSummary } from "../agent/src/config.js";
import { handleLiveKitVoiceTurn } from "../agent/src/pipeline.js";
import {
  emitAgentDatadogLog,
  emitAgentDatadogMetric,
  reportAgentSentryError,
  telemetryTargetFromConfig,
} from "../agent/src/telemetry.js";
import { onRequest } from "../src/api/router.js";
import { runTurn } from "../src/core/desk.js";
import {
  buildHindsightBankId,
  hindsightConfigured,
  mergeCallerMemories,
  recallHindsightMemory,
  reflectHindsightMemory,
  retainHindsightMemory,
} from "../src/core/hindsight.js";
import { MemoryStore } from "../src/core/memoryStore.js";
import { recallCallerMemory, retainCallerMemory } from "../src/core/mnemoverse.js";
import {
  buildRingZeroSvixAppUid,
  dispatchWebhookEvent,
  isSvixDeliveryActive,
  resolveWebhookDeliveryProvider,
  SvixWebhookAdapter,
} from "../src/core/svix.js";
import {
  emitDatadogMetric,
  emitTelemetry,
  isDatadogEnabled,
  reportSentryError,
  telemetryConfigured,
} from "../src/core/telemetry.js";
import { makeWav, stubLlm } from "./helpers.js";

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe("hindsight: Prism-routed memory bank, 2027-02-22 cutoff & desk/agent integration", () => {
  it("sanitizes bank_id to Prism's ^[A-Za-z0-9._-]{1,128}$ rule and enforces cutoff & disabled no-op", async () => {
    expect(buildHindsightBankId({ phone: "(512) 555-0148", tenantId: "Apex HVAC / Austin" })).toBe(
      "ringzero-apex-hvac-austin-caller-15125550148",
    );
    expect(buildHindsightBankId({ phone: "+15125550148" })).toBe("ringzero-caller-15125550148");

    let called = false;
    const noCallFetch = (async () => {
      called = true;
      return new Response("{}");
    }) as typeof fetch;

    expect(
      hindsightConfigured(
        { PRISM_API_KEY: "pk", PRISM_HINDSIGHT_ENABLED: "true" },
        new Date("2027-02-22T00:00:00Z"),
      ).active,
    ).toBe(false);

    expect(
      await recallHindsightMemory(
        { PRISM_API_KEY: "pk", PRISM_HINDSIGHT_ENABLED: "false" },
        { phone: "+15125550148" },
        noCallFetch,
      ),
    ).toBeNull();
    expect(
      await retainHindsightMemory(
        { PRISM_API_KEY: "pk", PRISM_HINDSIGHT_ENABLED: "true" },
        { phone: "+15125550148", transcript: "hi", reply: "hello" },
        noCallFetch,
        new Date("2027-02-23T00:00:00Z"),
      ),
    ).toEqual({ ok: true, skipped: true, bankId: "ringzero-caller-15125550148" });
    expect(called).toBe(false);
  });

  it("calls Prism /v1/hindsight/{retain,recall,reflect}, auto-creates bank on 404, and degrades cleanly on 503", async () => {
    const calls: Array<{ method: string; url: string; body: Record<string, unknown>; key: string | null }> = [];
    let firstRetain = true;
    const fakeFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      const headers = new Headers(init?.headers);
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      calls.push({ method, url, body, key: headers.get("x-prism-key") });

      if (url.endsWith("/v1/hindsight/retain") && firstRetain) {
        firstRetain = false;
        return new Response(JSON.stringify({ error: "bank_not_found" }), { status: 404 });
      }
      if (url.includes("/v1/hindsight/v1/default/banks/")) {
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (url.endsWith("/v1/hindsight/retain")) {
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (url.endsWith("/v1/hindsight/recall")) {
        return new Response(
          JSON.stringify({
            results: [{ text: "Caller prefers afternoon visits after 2 PM", score: 0.91 }],
          }),
          { status: 200 },
        );
      }
      if (url.endsWith("/v1/hindsight/reflect")) {
        return new Response(
          JSON.stringify({
            text: "Repeat residential HVAC client with Carrier heat pump.",
            results: [{ text: "Carrier heat pump installed 2023" }],
          }),
          { status: 200 },
        );
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const env = {
      PRISM_API_KEY: "prism-hindsight-key",
      PRISM_HINDSIGHT_ENABLED: "true",
    };

    const retained = await retainHindsightMemory(
      env,
      {
        phone: "(512) 555-0148",
        tenantId: "apex",
        callerName: "Dana",
        transcript: "Afternoon visits work best for me",
        reply: "Noted, booked 2-4 PM.",
      },
      fakeFetch,
      new Date("2026-12-23T12:00:00Z"),
    );
    expect(retained).toMatchObject({ ok: true, skipped: false, bankId: "ringzero-apex-caller-15125550148" });
    expect(calls[0]!.url).toBe("https://prism.auraone.ai/v1/hindsight/retain");
    expect(Array.isArray(calls[0]!.body.items)).toBe(true);
    expect(calls[1]!.method).toBe("PUT");
    expect(calls[1]!.url).toBe(
      "https://prism.auraone.ai/v1/hindsight/v1/default/banks/ringzero-apex-caller-15125550148",
    );
    expect(calls[2]!.url).toBe("https://prism.auraone.ai/v1/hindsight/retain");

    const recalled = await recallHindsightMemory(
      env,
      { phone: "(512) 555-0148", tenantId: "apex", query: "preferred visit window" },
      fakeFetch,
      new Date("2026-12-23T12:00:00Z"),
    );
    expect(recalled?.facts).toEqual(["Caller prefers afternoon visits after 2 PM"]);

    const reflected = await reflectHindsightMemory(
      env,
      { phone: "(512) 555-0148", tenantId: "apex", query: "Summarize caller history", budget: "mid" },
      fakeFetch,
      new Date("2026-12-23T12:00:00Z"),
    );
    expect(reflected?.synthesis).toContain("Carrier heat pump");

    // Graceful 503 fallback never throws
    const fail503 = (async () => new Response(JSON.stringify({ error: "wind_down_cutoff_reached" }), { status: 503 })) as typeof fetch;
    expect(await recallHindsightMemory(env, { phone: "+15125550148" }, fail503)).toBeNull();
    expect(await reflectHindsightMemory(env, { phone: "+15125550148", query: "history" }, fail503)).toBeNull();
    expect(
      await retainHindsightMemory(env, { phone: "+15125550148", transcript: "x", reply: "y" }, fail503),
    ).toMatchObject({ ok: false, skipped: false, status: 503 });
  });

  it("merges Mnemoverse + Hindsight memories in desk.ts runTurn and LiveKit agent pipeline", async () => {
    const merged = mergeCallerMemories(
      { phone: "+15125550148", callerName: "Dana", facts: ["Has Carrier AC"], memories: [{ text: "Has Carrier AC" }] },
      {
        phone: "+15125550148",
        facts: ["Has Carrier AC", "Prefers 2-4 PM window"],
        memories: [{ text: "Has Carrier AC" }, { text: "Prefers 2-4 PM window" }],
      },
    );
    expect(merged?.facts).toEqual(["Has Carrier AC", "Prefers 2-4 PM window"]);

    const hits: string[] = [];
    const dualFetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      hits.push(url);
      if (url.endsWith("/v1/mnemoverse/recall")) {
        return new Response(JSON.stringify({ caller_name: "Dana", memories: [{ text: "Lives on Oak St" }] }), {
          status: 200,
        });
      }
      if (url.endsWith("/v1/hindsight/recall")) {
        return new Response(JSON.stringify({ results: [{ text: "Has Carrier heat pump" }] }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as typeof fetch;

    const env = {
      PRISM_API_KEY: "prism-dual",
      PRISM_MNEMOVERSE_ENABLED: "true",
      PRISM_HINDSIGHT_ENABLED: "true",
    };

    const store = new MemoryStore();
    const llm = stubLlm([
      {
        content: JSON.stringify({
          speech: "Hi Dana, we can check your Carrier heat pump today at 2 PM.",
          intent: "book",
          book: { slot: "2:00 PM – 4:00 PM" },
          caller_name: "Dana",
          phone: "+15125550148",
        }),
      },
    ]);

    const pending: Array<Promise<unknown>> = [];
    await runTurn({
      transcript: "My heat pump stopped working",
      callerPhone: "+15125550148",
      deps: {
        llm: llm.llm,
        store,
        waitUntil: (p) => pending.push(p),
        memory: {
          recall: (phone, query) => recallCallerMemory(env, { phone, query }, dualFetch),
          retain: (entry) => retainCallerMemory(env, entry, dualFetch),
        },
        hindsight: {
          recall: (phone, query) => recallHindsightMemory(env, { phone, query }, dualFetch, new Date("2026-12-23T12:00:00Z")),
          retain: (entry) => retainHindsightMemory(env, entry, dualFetch, new Date("2026-12-23T12:00:00Z")),
        },
        now: () => new Date("2026-12-23T18:00:00Z"),
        newId: () => "call-dual-1",
      },
    });
    await Promise.all(pending);

    const sysPrompt = llm.requests[0]![0]!.content;
    expect(sysPrompt).toContain("Lives on Oak St");
    expect(sysPrompt).toContain("Has Carrier heat pump");
    expect(hits).toContain("https://prism.auraone.ai/v1/mnemoverse/retain");
    expect(hits).toContain("https://prism.auraone.ai/v1/hindsight/retain");

    // Agent pipeline also recalls both Mnemoverse + Hindsight
    const agentCfg = loadAgentConfig({
      LIVEKIT_URL: "wss://lk.test",
      LIVEKIT_API_KEY: "lk_key",
      LIVEKIT_API_SECRET: "lk_secret_32bytes_long_value_here",
      PRISM_API_KEY: "prism-agent-key",
      PRISM_MNEMOVERSE_ENABLED: "true",
      PRISM_HINDSIGHT_ENABLED: "true",
      TTS_PROVIDER: "murf",
    });
    const agentFetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/v1/voice/cartesia/stt")) {
        return new Response(JSON.stringify({ text: "Check my AC" }), { status: 200 });
      }
      if (url.endsWith("/v1/mnemoverse/recall")) {
        return new Response(JSON.stringify({ memories: [{ text: "Mnemo note" }] }), { status: 200 });
      }
      if (url.endsWith("/v1/hindsight/recall")) {
        return new Response(JSON.stringify({ results: [{ text: "Hindsight note" }] }), { status: 200 });
      }
      if (url.endsWith("/api/turn")) {
        return new Response(
          JSON.stringify({ ok: true, call: { reply: "Got it!", outcome: "info", booking: null }, audio: null }),
          { status: 200 },
        );
      }
      if (url.endsWith("/v1/voice/tts")) {
        return new Response(makeWav(0.8) as unknown as BodyInit, {
          status: 200,
          headers: { "content-type": "audio/wav", "x-prism-voice-provider": "murf" },
        });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as typeof fetch;

    const agentOut = await handleLiveKitVoiceTurn(
      agentCfg,
      { roomName: "r1", participantIdentity: "p1", callerPhone: "+15125550148" },
      makeWav(0.5),
      "audio/wav",
      agentFetch,
      new Date("2026-12-23T12:00:00Z"),
    );
    expect(agentOut.priorMemories).toEqual(["Mnemo note", "Hindsight note"]);
  });
});

describe("svix: WEBHOOK_DELIVERY_PROVIDER=svix|native (defaults to native)", () => {
  it("defaults strictly to native even when SVIX_API_KEY is present, and supports signed native delivery", async () => {
    expect(resolveWebhookDeliveryProvider({})).toBe("native");
    expect(resolveWebhookDeliveryProvider({ SVIX_API_KEY: "svix_sk_test" })).toBe("native");
    expect(isSvixDeliveryActive({ SVIX_API_KEY: "svix_sk_test" })).toBe(false);
    expect(isSvixDeliveryActive({ WEBHOOK_DELIVERY_PROVIDER: "svix", SVIX_API_KEY: "svix_sk_test" })).toBe(true);
    expect(buildRingZeroSvixAppUid("tenant apex/1")).toBe("ringzero_tenant_apex_1");

    let called = false;
    const skipped = await dispatchWebhookEvent({
      env: { SVIX_API_KEY: "svix_sk_test" },
      tenantId: "tenant_1",
      eventId: "evt_1",
      eventType: "booking.created",
      data: { bookingId: "bk_1" },
      fetchImpl: (async () => {
        called = true;
        return new Response("{}");
      }) as typeof fetch,
    });
    expect(skipped).toEqual({
      ok: true,
      skipped: true,
      provider: "native",
      reason: "native_url_not_configured",
    });
    expect(called).toBe(false);

    // Native delivery with HMAC-SHA256 signature
    let capturedHeaders: Headers | null = null;
    const nativeRes = await dispatchWebhookEvent({
      env: {
        WEBHOOK_DELIVERY_PROVIDER: "native",
        RINGZERO_WEBHOOK_URL: "https://hooks.example.test/ringzero",
        RINGZERO_WEBHOOK_SECRET: "native_whsec_123",
      },
      tenantId: "tenant_1",
      eventId: "evt_native_1",
      eventType: "booking.created",
      data: { bookingId: "bk_1" },
      fetchImpl: (async (_url: RequestInfo | URL, init?: RequestInit) => {
        capturedHeaders = new Headers(init?.headers);
        return new Response("ok", { status: 200 });
      }) as typeof fetch,
    });
    expect(nativeRes).toMatchObject({ ok: true, skipped: false, provider: "native", status: 200 });
    expect(capturedHeaders!.get("x-ringzero-event")).toBe("booking.created");
    expect(capturedHeaders!.get("x-ringzero-signature")).toMatch(/^t=\d+,v1=[a-f0-9]{64}$/);
  });

  it("delivers via Svix REST API when WEBHOOK_DELIVERY_PROVIDER=svix and exposes /api/webhooks/dispatch", async () => {
    const calls: Array<{ url: string; auth: string | null; idempotency: string | null }> = [];
    const svixFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const headers = new Headers(init?.headers);
      calls.push({
        url,
        auth: headers.get("authorization"),
        idempotency: headers.get("idempotency-key"),
      });
      if (url.includes("/app?get_if_exists=true")) {
        return new Response(JSON.stringify({ id: "app_svix_1", uid: "ringzero_apex", name: "RingZero Tenant apex" }), {
          status: 200,
        });
      }
      if (url.includes("/app/app_svix_1/msg")) {
        return new Response(JSON.stringify({ id: "msg_svix_99", eventId: "evt_svix_1", eventType: "booking.created" }), {
          status: 202,
        });
      }
      if (url.includes("/auth/app-portal-access/")) {
        return new Response(JSON.stringify({ url: "https://app.svix.com/portal/x", token: "tok_p" }), { status: 200 });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const delivered = await dispatchWebhookEvent({
      env: { WEBHOOK_DELIVERY_PROVIDER: "svix", SVIX_API_KEY: "svix_live_key_test" },
      tenantId: "apex",
      eventId: "evt_svix_1",
      eventType: "booking.created",
      data: { bookingId: "bk_9" },
      fetchImpl: svixFetch,
    });
    expect(delivered).toEqual({
      ok: true,
      skipped: false,
      provider: "svix",
      appId: "app_svix_1",
      messageId: "msg_svix_99",
      eventId: "evt_svix_1",
      eventType: "booking.created",
    });
    expect(calls[0]!.url).toBe("https://api.us.svix.com/api/v1/app?get_if_exists=true");
    expect(calls[0]!.auth).toBe("Bearer svix_live_key_test");
    expect(calls[1]!.idempotency).toBe("evt_svix_1");

    const adapter = new SvixWebhookAdapter({ apiKey: "svix_live_key_test", fetchImpl: svixFetch });
    const portal = await adapter.createPortalUrl("app_svix_1", { readOnly: true });
    expect(portal.url).toContain("svix.com");

    // Router /api/webhooks/dispatch + /api/health
    globalThis.fetch = svixFetch;
    const healthRes = await onRequest({
      request: new Request("https://ringzero.auraone.ai/api/health"),
      env: { WEBHOOK_DELIVERY_PROVIDER: "svix", SVIX_API_KEY: "svix_secret_dont_leak" },
    });
    const health = await healthRes.json();
    expect(health.webhooks).toEqual({
      provider: "svix",
      svixConfigured: true,
      svixActive: true,
      nativeConfigured: false,
    });
    expect(JSON.stringify(health)).not.toContain("svix_secret_dont_leak");

    const dispatchRes = await onRequest({
      request: new Request("https://ringzero.auraone.ai/api/webhooks/dispatch", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ tenantId: "apex", eventType: "booking.created", eventId: "evt_svix_1", data: {} }),
      }),
      env: { WEBHOOK_DELIVERY_PROVIDER: "svix", SVIX_API_KEY: "svix_live_key_test" },
    });
    expect(dispatchRes.status).toBe(202);
    expect(await dispatchRes.json()).toMatchObject({ ok: true, provider: "svix", messageId: "msg_svix_99" });
  });
});

describe("telemetry: Datadog (DD_ENABLED) & Sentry (SENTRY_DSN) in core and agent", () => {
  it("is a complete zero-fetch no-op for Datadog when DD_ENABLED is false/unset even if DD_API_KEY is present", async () => {
    let fetchCount = 0;
    const fakeFetch = (async () => {
      fetchCount++;
      return new Response("{}", { status: 200 });
    }) as typeof fetch;

    expect(isDatadogEnabled({ DD_API_KEY: "dd_secret" })).toBe(false);
    expect(isDatadogEnabled({ DD_ENABLED: "false", DD_API_KEY: "dd_secret" })).toBe(false);
    expect(telemetryConfigured({ DD_API_KEY: "dd_secret" })).toMatchObject({
      datadog: false,
      datadogEnabled: false,
      sentry: false,
    });

    const pending: Array<Promise<unknown>> = [];
    emitTelemetry({ DD_API_KEY: "dd_secret" }, { event: "ringzero_demo_call" }, (p) => pending.push(p), fakeFetch);
    emitDatadogMetric({ DD_ENABLED: "false", DD_API_KEY: "dd_secret" }, { name: "ringzero.test", value: 1 }, (p) => pending.push(p), fakeFetch);
    expect(reportSentryError({}, new Error("no dsn"), {}, (p) => pending.push(p), fakeFetch)).toBe(false);
    await Promise.all(pending);
    expect(fetchCount).toBe(0);
  });

  it("forwards Datadog logs + /api/v2/series metrics when DD_ENABLED=true and Sentry envelopes when SENTRY_DSN is set", async () => {
    const seen: Array<{ url: string; headers: Headers; body: string }> = [];
    const fakeFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      seen.push({ url: String(input), headers: new Headers(init?.headers), body: String(init?.body ?? "") });
      return new Response("{}", { status: 202 });
    }) as typeof fetch;

    const env = {
      DD_ENABLED: "true",
      DD_API_KEY: "dd_live_test_key",
      DD_SITE: "datadoghq.com",
      DD_SERVICE: "ringzero",
      DD_ENV: "production",
      SENTRY_DSN: "https://pub123@o42.ingest.us.sentry.io/999",
    };

    const pending: Array<Promise<unknown>> = [];
    emitTelemetry(env, { event: "ringzero_demo_call", distinctId: "c1" }, (p) => pending.push(p), fakeFetch);
    emitDatadogMetric(env, { name: "ringzero.bookings.created", value: 1, type: "count" }, (p) => pending.push(p), fakeFetch);
    expect(
      reportSentryError(env, new Error("failure with sk_live_ABCDEFGHIJKL"), { route: "/api/turn", method: "POST" }, (p) => pending.push(p), fakeFetch),
    ).toBe(true);
    await Promise.all(pending);

    expect(seen.map((s) => s.url)).toEqual([
      "https://http-intake.logs.datadoghq.com/api/v2/logs",
      "https://api.datadoghq.com/api/v2/series",
      "https://o42.ingest.us.sentry.io/api/999/envelope/",
    ]);
    expect(seen[0]!.headers.get("dd-api-key")).toBe("dd_live_test_key");
    expect(seen[1]!.headers.get("dd-api-key")).toBe("dd_live_test_key");
    expect(JSON.parse(seen[1]!.body).series[0]).toMatchObject({ metric: "ringzero.bookings.created", type: 1 });
    expect(seen[2]!.headers.get("x-sentry-auth")).toContain("sentry_key=pub123");
    expect(seen[2]!.body).toContain("[redacted]");
    expect(seen[2]!.body).not.toContain("sk_live_ABCDEFGHIJKL");

    // Agent telemetry: no-op when DD_ENABLED=false, active when DD_ENABLED=true + SENTRY_DSN
    const agentOffCfg = loadAgentConfig({
      LIVEKIT_URL: "wss://lk.test",
      LIVEKIT_API_KEY: "lk_key",
      LIVEKIT_API_SECRET: "lk_secret_32bytes_long_value_here",
      PRISM_API_KEY: "prism-k",
      DD_ENABLED: "false",
      DD_API_KEY: "dd_hidden",
    });
    expect(await emitAgentDatadogLog(telemetryTargetFromConfig(agentOffCfg), { event: "boot", message: "hi" }, fakeFetch)).toBe(false);
    expect(await emitAgentDatadogMetric(telemetryTargetFromConfig(agentOffCfg), { name: "x", value: 1 }, fakeFetch)).toBe(false);
    expect(await reportAgentSentryError(telemetryTargetFromConfig(agentOffCfg), new Error("e"), {}, fakeFetch)).toBe(false);

    const agentOnCfg = loadAgentConfig({
      LIVEKIT_URL: "wss://lk.test",
      LIVEKIT_API_KEY: "lk_key",
      LIVEKIT_API_SECRET: "lk_secret_32bytes_long_value_here",
      PRISM_API_KEY: "prism-k",
      DD_ENABLED: "true",
      DD_API_KEY: "dd_agent_key",
      DD_SITE: "datadoghq.com",
      DD_SERVICE: "ringzero-livekit-agent",
      DD_ENV: "production",
      SENTRY_DSN: "https://pub999@o42.ingest.us.sentry.io/777",
    });
    expect(await emitAgentDatadogLog(telemetryTargetFromConfig(agentOnCfg), { event: "boot", message: "started" }, fakeFetch)).toBe(true);
    expect(await emitAgentDatadogMetric(telemetryTargetFromConfig(agentOnCfg), { name: "ringzero.agent.boot", value: 1 }, fakeFetch)).toBe(true);
    expect(await reportAgentSentryError(telemetryTargetFromConfig(agentOnCfg), new Error("boom"), {}, fakeFetch)).toBe(true);

    const summary = readinessSummary({
      PRISM_API_KEY: "prism-k",
      PRISM_HINDSIGHT_ENABLED: "true",
      DD_ENABLED: "false",
      DD_API_KEY: "never-leak-dd",
      SENTRY_DSN: "https://never-leak-sentry@o42.ingest.us.sentry.io/777",
    });
    expect(summary.hindsightEnabled).toBe(true);
    expect(summary.sentryConfigured).toBe(true);
    expect(JSON.stringify(summary)).not.toContain("never-leak");
  });
});
