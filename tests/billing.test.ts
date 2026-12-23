import { afterEach, describe, expect, it } from "vitest";
import { onRequest, type Env } from "../src/api/router.js";
import { signStripePayload, verifyStripeSignature } from "../src/core/billing.js";
import { makeWav } from "./helpers.js";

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

function makeEnv(extra: Partial<Omit<Env, "DESK">> = {}): Omit<Env, "DESK"> & { DESK: FakeKV } {
  return {
    FIREWORKS_API_KEY: "fw-test-secret",
    PRISM_API_KEY: "prism-test-secret",
    STRIPE_SECRET_KEY: "sk_live_test_placeholder",
    STRIPE_WEBHOOK_SECRET: "whsec_test_placeholder_secret",
    STRIPE_PRICE_MONTHLY: "price_monthly_test",
    STRIPE_PRICE_ANNUAL: "price_annual_test",
    DESK: new FakeKV(),
    ...extra,
  };
}

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe("billing: health & plans", () => {
  it("reports billing & telemetry readiness without leaking secrets", async () => {
    const env = makeEnv({ POSTHOG_API_KEY: "phc_secret_val", DD_ENABLED: "true", DD_API_KEY: "dd_secret_val" });
    const res = await onRequest({ request: req("/api/health"), env });
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data).toMatchObject({
      ok: true,
      service: "ringzero",
      voiceReady: true,
      billing: { configured: true, stripe: true, webhook: true, monthlyPriceUsd: 299, annualPriceUsd: 2990 },
      telemetry: { posthog: true, datadog: true },
    });
    const raw = JSON.stringify(data);
    expect(raw).not.toContain("sk_live_test_placeholder");
    expect(raw).not.toContain("whsec_test_placeholder_secret");
    expect(raw).not.toContain("phc_secret_val");
    expect(raw).not.toContain("dd_secret_val");
  });

  it("returns $299/mo and $2,990/yr commercial plans on GET /api/billing/plans", async () => {
    const res = await onRequest({ request: req("/api/billing/plans"), env: makeEnv() });
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.ok).toBe(true);
    expect(data.enabled).toBe(true);
    expect(data.plans.map((p: { id: string; amountCents: number }) => [p.id, p.amountCents])).toEqual([
      ["monthly", 29900],
      ["annual", 299000],
    ]);
    expect(data.verticals).toContain("HVAC");
    expect(data.verticals).toContain("Plumbing");
    expect(data.verticals).toContain("Dental");
    expect(data.verticals).toContain("Legal");
  });
});

describe("billing: checkout", () => {
  it("creates a Stripe subscription Checkout session and emits waitUntil PostHog + Datadog telemetry", async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      calls.push({ url, ...(init ? { init } : {}) });
      if (url === "https://api.stripe.com/v1/checkout/sessions") {
        return new Response(
          JSON.stringify({
            id: "cs_live_mock123",
            url: "https://checkout.stripe.com/c/pay/cs_live_mock123",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ status: 1 }), { status: 200 });
    }) as typeof fetch;

    const pending: Array<Promise<unknown>> = [];
    const env = makeEnv({ POSTHOG_API_KEY: "phc_test_key", POSTHOG_HOST: "https://us.i.posthog.com", DD_ENABLED: "true", DD_API_KEY: "dd_test_key", DD_SITE: "datadoghq.com" });
    const res = await onRequest({
      request: req("/api/billing/checkout", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          plan: "monthly",
          businessName: "Summit Plumbing Co",
          vertical: "Plumbing",
          email: "owner@summitplumbing.test",
          phone: "(512) 555-0199",
        }),
      }),
      env,
      waitUntil: (p) => pending.push(p),
    });

    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data).toMatchObject({
      ok: true,
      id: "cs_live_mock123",
      url: "https://checkout.stripe.com/c/pay/cs_live_mock123",
      plan: "monthly",
      amountCents: 29900,
      interval: "month",
    });

    const stripeCall = calls.find((c) => c.url === "https://api.stripe.com/v1/checkout/sessions");
    expect(stripeCall).toBeDefined();
    const form = new URLSearchParams(String(stripeCall!.init?.body));
    expect(form.get("mode")).toBe("subscription");
    expect(form.get("line_items[0][price]")).toBe("price_monthly_test");
    expect(form.get("customer_email")).toBe("owner@summitplumbing.test");
    expect(form.get("metadata[business_name]")).toBe("Summit Plumbing Co");
    expect(form.get("metadata[vertical]")).toBe("Plumbing");
    expect(form.get("metadata[phone]")).toBe("(512) 555-0199");

    await Promise.all(pending);
    expect(calls.some((c) => c.url === "https://us.i.posthog.com/capture/")).toBe(true);
    expect(calls.some((c) => c.url === "https://http-intake.logs.datadoghq.com/api/v2/logs")).toBe(true);
  });

  it("validates checkout payload and fails closed when STRIPE_SECRET_KEY is unset", async () => {
    const bad = await onRequest({
      request: req("/api/billing/checkout", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ plan: "monthly", businessName: "A" }),
      }),
      env: makeEnv(),
    });
    expect(bad.status).toBe(400);

    const noKey = await onRequest({
      request: req("/api/billing/checkout", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ plan: "monthly", businessName: "Apex Air & Heat" }),
      }),
      env: makeEnv({ STRIPE_SECRET_KEY: undefined }),
    });
    expect(noKey.status).toBe(503);
  });
});

describe("billing: webhook HMAC-SHA256 & KV subscriber persistence", () => {
  it("verifies and rejects Stripe signatures in constant time", async () => {
    const secret = "whsec_unit_test_secret";
    const body = JSON.stringify({ id: "evt_1", type: "checkout.session.completed" });
    const nowSec = Math.floor(Date.now() / 1000);
    const sig = await signStripePayload(String(nowSec), body, secret);
    expect(await verifyStripeSignature(body, `t=${nowSec},v1=${sig}`, secret)).toBe(true);
    expect(await verifyStripeSignature(body, `t=${nowSec},v1=${"0".repeat(64)}`, secret)).toBe(false);
    expect(await verifyStripeSignature(body, `t=${nowSec - 999},v1=${sig}`, secret)).toBe(false);
    expect(await verifyStripeSignature(body, null, secret)).toBe(false);
  });

  it("rejects unsigned webhook with 400 and persists signed checkout.session.completed in KV DESK", async () => {
    const env = makeEnv();
    const unsigned = await onRequest({
      request: req("/api/billing/webhook", {
        method: "POST",
        headers: { "content-type": "application/json", origin: "https://stripe.com" },
        body: JSON.stringify({ id: "evt_unsigned", type: "checkout.session.completed" }),
      }),
      env,
    });
    expect(unsigned.status).toBe(400);
    expect((await unsigned.json()).error).toBe("invalid_signature");

    const payload = JSON.stringify({
      id: "evt_live_sub_1",
      type: "checkout.session.completed",
      data: {
        object: {
          id: "cs_live_paid_1",
          payment_status: "paid",
          customer: "cus_live_1",
          subscription: "sub_live_1",
          amount_total: 29900,
          currency: "usd",
          customer_details: { email: "ops@apexhvac.com", phone: "+15125550148" },
          metadata: {
            app: "ringzero",
            plan: "monthly",
            business_name: "Apex Air & Heat",
            vertical: "HVAC",
          },
        },
      },
    });
    const ts = String(Math.floor(Date.now() / 1000));
    const v1 = await signStripePayload(ts, payload, env.STRIPE_WEBHOOK_SECRET!);

    const signed = await onRequest({
      request: req("/api/billing/webhook", {
        method: "POST",
        headers: { "content-type": "application/json", "stripe-signature": `t=${ts},v1=${v1}` },
        body: payload,
      }),
      env,
    });
    expect(signed.status).toBe(200);
    const body = await signed.json();
    expect(body).toMatchObject({ ok: true, received: true, recorded: true, subscriberId: "sub_live_1" });

    const storedRaw = await env.DESK.get("sub:id:sub_live_1");
    expect(storedRaw).not.toBeNull();
    const stored = JSON.parse(storedRaw!);
    expect(stored).toMatchObject({
      subscriptionId: "sub_live_1",
      sessionId: "cs_live_paid_1",
      businessName: "Apex Air & Heat",
      vertical: "HVAC",
      email: "ops@apexhvac.com",
      status: "active",
      amountTotal: 29900,
    });

    // Duplicate delivery is idempotent
    const dup = await onRequest({
      request: req("/api/billing/webhook", {
        method: "POST",
        headers: { "content-type": "application/json", "stripe-signature": `t=${ts},v1=${v1}` },
        body: payload,
      }),
      env,
    });
    expect(dup.status).toBe(200);
    expect((await dup.json()).duplicate).toBe(true);
  });
});

describe("telemetry: turn + client events", () => {
  it("emits non-blocking PostHog + Datadog events on booked demo turns and allowlisted client events", async () => {
    const telemetryCalls: Array<{ url: string; body: string }> = [];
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
                    caller_name: null,
                    phone: null,
                  }),
                },
              },
            ],
            usage: { total_tokens: 200 },
          }),
          { status: 200, headers: { "content-type": "application/json", "x-firerouter-served-model": "deepseek-v4" } },
        );
      }
      if (url.includes("/v1/voice/cartesia/tts/bytes")) {
        return new Response(makeWav(1.0) as unknown as BodyInit, { status: 200, headers: { "content-type": "audio/wav" } });
      }
      telemetryCalls.push({ url, body: String(init?.body ?? "") });
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as typeof fetch;

    const pending: Array<Promise<unknown>> = [];
    const env = makeEnv({ POSTHOG_API_KEY: "phc_test", DD_ENABLED: "true", DD_API_KEY: "dd_test" });

    const turnRes = await onRequest({
      request: req("/api/turn", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ transcript: "My AC is out, can someone come today?" }),
      }),
      env,
      waitUntil: (p) => pending.push(p),
    });
    expect(turnRes.status).toBe(200);

    const evtRes = await onRequest({
      request: req("/api/events", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ event: "checkout_modal_opened", source: "header" }),
      }),
      env,
      waitUntil: (p) => pending.push(p),
    });
    expect(evtRes.status).toBe(202);

    const badEvt = await onRequest({
      request: req("/api/events", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ event: "arbitrary_unlisted_event" }),
      }),
      env,
    });
    expect(badEvt.status).toBe(400);

    await Promise.all(pending);
    expect(telemetryCalls.filter((c) => c.url.includes("posthog.com/capture/")).length).toBe(3);
    expect(telemetryCalls.filter((c) => c.url.includes("http-intake.logs.datadoghq.com")).length).toBe(3);
  });
});
