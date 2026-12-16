import { afterEach, describe, expect, it } from "vitest";
import { onRequest } from "../src/api/router.js";
import { makeWav } from "./helpers.js";

function wavBody(seconds: number): BodyInit {
  return makeWav(seconds) as unknown as BodyInit;
}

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

function baseEnv(extra: Record<string, unknown> = {}) {
  return { FIREWORKS_API_KEY: "fw-test-secret", PRISM_API_KEY: "prism-test-secret", DESK: new FakeKV(), ...extra } as {
    FIREWORKS_API_KEY?: string;
    PRISM_API_KEY?: string;
    DESK?: FakeKV;
  };
}

function req(path: string, init?: RequestInit): Request {
  return new Request("https://ringzero.pages.dev" + path, init);
}

const originalFetch = globalThis.fetch;
let fetchCalls: Array<{ url: string; init?: RequestInit }> = [];

function installFetch(
  opts: { nexusStatus?: number; ttsFails?: boolean; tokenStatus?: number; tokenEmpty?: boolean } = {},
): void {
  fetchCalls = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    fetchCalls.push({ url, ...(init ? { init } : {}) });
    if (url.includes("/inference/v1/chat/completions")) {
      if (opts.nexusStatus === 429) {
        return new Response(
          JSON.stringify({
            error: {
              type: "usage_limit_reached",
              code: "usage_limit_reached",
              message: "Your Nexus plan's rolling 5-hour usage cap has been reached.",
              resets_at: 1797432358,
            },
          }),
          { status: 429, headers: { "content-type": "application/json" } },
        );
      }
      const reply = {
        speech: "Yes, we can get a tech out today between 2 and 4 PM. You're booked, and I'm texting your confirmation now.",
        intent: "book",
        book: { slot: "2:00 PM – 4:00 PM" },
        caller_name: null,
        phone: null,
      };
      return new Response(
        JSON.stringify({
          model: "auto",
          choices: [{ message: { content: JSON.stringify(reply) } }],
          usage: { prompt_tokens: 350, completion_tokens: 90, total_tokens: 440 },
        }),
        { status: 200, headers: { "content-type": "application/json", "x-firerouter-served-model": "deepseek-v4p1-flash-1214-ultrafast" } },
      );
    }
    if (url.includes("/v1/voice/cartesia/tts/bytes")) {
      if (opts.ttsFails) return new Response(JSON.stringify({ error: "outcome_unknown" }), { status: 409 });
      return new Response(wavBody(1.2), { status: 200, headers: { "content-type": "audio/wav" } });
    }
    if (url.includes("/v1/voice/cartesia/access-token")) {
      if (opts.tokenStatus && opts.tokenStatus !== 200) {
        return new Response(JSON.stringify({ error: "outcome_unknown" }), { status: opts.tokenStatus });
      }
      if (opts.tokenEmpty) return new Response(JSON.stringify({}), { status: 200 });
      return new Response(JSON.stringify({ token: "ephemeral-stt-token" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (url.includes("/v1/voice/cartesia/stt")) {
      return new Response(JSON.stringify({ type: "transcript", text: "My AC is out, can someone come today?", duration: 1.9 }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    throw new Error("unexpected fetch: " + url);
  }) as typeof fetch;
}

afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe("functions: health", () => {
  it("reports key presence as booleans only", async () => {
    const res = await onRequest({ request: req("/api/health"), env: baseEnv() });
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data).toMatchObject({ ok: true, hasNexusKey: true, hasVoiceKey: true, model: "auto", voice: "cartesia/sonic-3" });
    expect(JSON.stringify(data)).not.toContain("fw-test-secret");
    expect(JSON.stringify(data)).not.toContain("prism-test-secret");
  });

  it("reports missing keys honestly", async () => {
    const res = await onRequest({ request: req("/api/health"), env: {} });
    const data = await res.json();
    expect(data).toMatchObject({ ok: true, hasNexusKey: false, hasVoiceKey: false });
  });
});

describe("functions: turn + state", () => {
  it("runs a full turn: Nexus Auto -> book_slot -> send_sms -> Cartesia TTS, and persists the call", async () => {
    installFetch();
    const env = baseEnv();
    const res = await onRequest({
      request: req("/api/turn", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ transcript: "My AC is out, can someone come today?" }),
      }),
      env,
    });
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.ok).toBe(true);
    expect(data.call.outcome).toBe("booked");
    expect(data.call.booking.slot).toBe("2:00 PM – 4:00 PM");
    expect(data.call.servedModel).toBe("deepseek-v4p1-flash-1214-ultrafast");
    expect(data.call.servedModel).not.toBe("stub-served-model");
    expect(data.call.toolCalls.map((t: { name: string }) => t.name)).toEqual(["check_availability", "book_slot", "send_sms"]);
    expect(data.audio).not.toBeNull();
    expect(data.audio.mime).toBe("audio/wav");
    expect(Buffer.from(data.audio.base64, "base64").byteLength).toBeGreaterThan(44);
    expect(data.stats).toEqual({ bookedJobs: 1, recoveredRevenue: 8000 });
    expect(data.slots.find((s: { slot: string }) => s.slot === "2:00 PM – 4:00 PM").available).toBe(false);

    const stateRes = await onRequest({ request: req("/api/state"), env });
    const state = await stateRes.json();
    expect(state.ok).toBe(true);
    expect(state.calls).toHaveLength(1);
    expect(state.bookings).toHaveLength(1);
    expect(state.stats.recoveredRevenue).toBe(8000);
    expect(state.business.name).toBe("Apex Air & Heat");
  });

  it("returns an honest nexus_cap 429 with resetsAt and records nothing", async () => {
    installFetch({ nexusStatus: 429 });
    const env = baseEnv();
    const res = await onRequest({
      request: req("/api/turn", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ transcript: "My AC is out, can someone come today?" }),
      }),
      env,
    });
    expect(res.status).toBe(429);
    const data = await res.json();
    expect(data.error).toBe("nexus_cap");
    expect(data.resetsAt).toBe(1797432358);
    const state = await (await onRequest({ request: req("/api/state"), env })).json();
    expect(state.calls).toHaveLength(0);
    expect(state.bookings).toHaveLength(0);
  });

  it("still books when TTS fails, with an honest tts_failed error and no audio", async () => {
    installFetch({ ttsFails: true });
    const env = baseEnv();
    const res = await onRequest({
      request: req("/api/turn", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ transcript: "My AC is out, can someone come today?" }),
      }),
      env,
    });
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.call.outcome).toBe("booked");
    expect(data.audio).toBeNull();
    expect(data.call.error).toContain("tts_failed");
  });

  it("returns 503 nexus_key_missing without a key", async () => {
    const env = baseEnv({ FIREWORKS_API_KEY: undefined });
    const res = await onRequest({
      request: req("/api/turn", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ transcript: "hello" }),
      }),
      env,
    });
    expect(res.status).toBe(503);
    expect((await res.json()).error).toBe("nexus_key_missing");
  });
});

describe("functions: stt", () => {
  it("proxies raw audio bytes to Prism STT and returns the transcript", async () => {
    installFetch();
    const env = baseEnv();
    const res = await onRequest({
      request: req("/api/stt", { method: "POST", headers: { "content-type": "audio/webm" }, body: wavBody(1) }),
      env,
    });
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.ok).toBe(true);
    expect(data.text).toBe("My AC is out, can someone come today?");
    expect(typeof data.sttMs).toBe("number");
    const sttCall = fetchCalls.find((c) => c.url.includes("/v1/voice/cartesia/stt"));
    expect(sttCall).toBeDefined();
  });

  it("rejects empty audio and missing voice key", async () => {
    installFetch();
    const empty = await onRequest({ request: req("/api/stt", { method: "POST", body: new Uint8Array(0) }), env: baseEnv() });
    expect(empty.status).toBe(400);
    const noKey = await onRequest({
      request: req("/api/stt", { method: "POST", body: wavBody(1) }),
      env: baseEnv({ PRISM_API_KEY: undefined }),
    });
    expect(noKey.status).toBe(503);
    expect((await noKey.json()).error).toBe("voice_key_missing");
  });
});


describe("functions: stt token mint (/api/stt/token)", () => {
  it("mints a short-lived STT-only Cartesia token through Prism with the right request", async () => {
    installFetch();
    const res = await onRequest({ request: req("/api/stt/token", { method: "POST" }), env: baseEnv() });
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data).toMatchObject({
      ok: true,
      token: "ephemeral-stt-token",
      expiresIn: 300,
      model: "ink-2",
      cartesiaVersion: "2026-08-14",
    });
    // never leaks the Prism key
    expect(JSON.stringify(data)).not.toContain("prism-test-secret");

    const call = fetchCalls.find((c) => c.url.endsWith("/v1/voice/cartesia/access-token"));
    expect(call).toBeDefined();
    expect(call!.url).toBe("https://prism.auraone.ai/v1/voice/cartesia/access-token");
    const headers = call!.init?.headers as Record<string, string>;
    expect(headers["X-Prism-Key"]).toBe("prism-test-secret");
    expect(headers["Cartesia-Version"]).toBe("2026-08-14");
    const body = JSON.parse(String(call!.init?.body)) as { grants: { stt: boolean }; expires_in: number };
    expect(body.grants).toEqual({ stt: true });
    expect(body.expires_in).toBe(300);
  });

  it("returns 503 voice_key_missing without a Prism key", async () => {
    installFetch();
    const res = await onRequest({
      request: req("/api/stt/token", { method: "POST" }),
      env: baseEnv({ PRISM_API_KEY: undefined }),
    });
    expect(res.status).toBe(503);
    expect((await res.json()).error).toBe("voice_key_missing");
  });

  it("returns an honest 502 voice_error when Prism fails or returns no token", async () => {
    installFetch({ tokenStatus: 500 });
    const failed = await onRequest({ request: req("/api/stt/token", { method: "POST" }), env: baseEnv() });
    expect(failed.status).toBe(502);
    expect((await failed.json()).error).toBe("voice_error");

    installFetch({ tokenEmpty: true });
    const empty = await onRequest({ request: req("/api/stt/token", { method: "POST" }), env: baseEnv() });
    expect(empty.status).toBe(502);
    expect((await empty.json()).code).toBe("empty_token");
  });

  it("rejects non-POST methods", async () => {
    installFetch();
    const res = await onRequest({ request: req("/api/stt/token", { method: "GET" }), env: baseEnv() });
    expect(res.status).toBe(405);
  });
});

describe("functions: routing + guards", () => {
  it("blocks cross-origin requests", async () => {
    const res = await onRequest({
      request: req("/api/health", { headers: { origin: "https://evil.example" } }),
      env: baseEnv(),
    });
    expect(res.status).toBe(403);
  });

  it("rejects bad bodies and unknown routes", async () => {
    const badBody = await onRequest({
      request: req("/api/turn", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ transcript: "" }) }),
      env: baseEnv(),
    });
    expect(badBody.status).toBe(400);
    const badJson = await onRequest({
      request: req("/api/turn", { method: "POST", body: "not json" }),
      env: baseEnv(),
    });
    expect(badJson.status).toBe(400);
    const notFound = await onRequest({ request: req("/api/nope"), env: baseEnv() });
    expect(notFound.status).toBe(404);
    const method = await onRequest({ request: req("/api/turn", { method: "GET" }), env: baseEnv() });
    expect(method.status).toBe(405);
  });
});
