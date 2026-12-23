import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { onRequest, type Env } from "../src/api/router.js";
import {
  livekitHttpBase,
  mintLiveKitRoomToken,
  normalizeE164List,
  verifyLiveKitJwt,
} from "../src/core/livekit.js";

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

function lkEnv(extra: Partial<Omit<Env, "DESK">> = {}): Omit<Env, "DESK"> & { DESK: FakeKV } {
  return {
    LIVEKIT_URL: "wss://ringzero-test.livekit.cloud",
    LIVEKIT_API_KEY: "APIkeyTest12345",
    LIVEKIT_API_SECRET: "super-secret-livekit-hmac-signing-key-32bytes",
    DESK: new FakeKV(),
    ...extra,
  };
}

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe("livekit: Web Crypto HMAC-SHA256 JWT minting & verification", () => {
  it("mints a valid HS256 LiveKit room token and verifies claims with zero Node deps", async () => {
    const env = lkEnv();
    const nowSec = 1_800_000_000;
    const result = await mintLiveKitRoomToken({
      env,
      roomName: "ringzero-demo-42",
      identity: "caller-sarah",
      participantName: "Sarah Connor",
      metadata: { callerPhone: "+15125550148" },
      ttlSeconds: 600,
      nowSec,
    });

    expect(result.url).toBe("wss://ringzero-test.livekit.cloud");
    expect(result.roomName).toBe("ringzero-demo-42");
    expect(result.identity).toBe("caller-sarah");
    expect(result.expiresIn).toBe(600);
    expect(result.token.split(".")).toHaveLength(3);

    const verified = await verifyLiveKitJwt(result.token, env.LIVEKIT_API_SECRET!, nowSec + 10);
    expect(verified.valid).toBe(true);
    if (verified.valid) {
      expect(verified.claims.iss).toBe("APIkeyTest12345");
      expect(verified.claims.sub).toBe("caller-sarah");
      expect(verified.claims.name).toBe("Sarah Connor");
      expect(verified.claims.exp).toBe(nowSec + 600);
      expect(verified.claims.video).toEqual({
        roomJoin: true,
        room: "ringzero-demo-42",
        canPublish: true,
        canSubscribe: true,
        canPublishData: true,
      });
    }

    // Wrong secret fails verification
    const wrongSecret = await verifyLiveKitJwt(result.token, "wrong-secret", nowSec + 10);
    expect(wrongSecret).toEqual({ valid: false, reason: "signature_mismatch" });

    // Tampered payload fails verification
    const [h, p, s] = result.token.split(".");
    const tampered = `${h}.${p!.slice(0, -2)}aa.${s}`;
    const tamperedResult = await verifyLiveKitJwt(tampered, env.LIVEKIT_API_SECRET!, nowSec + 10);
    expect(tamperedResult.valid).toBe(false);

    // Expired token fails verification
    const expired = await verifyLiveKitJwt(result.token, env.LIVEKIT_API_SECRET!, nowSec + 601);
    expect(expired).toEqual({ valid: false, reason: "token_expired" });
  });

  it("exposes POST /api/voice/livekit-token returning { token, url, roomName, identity } and clean 503 when unconfigured", async () => {
    const unconfigured = await onRequest({
      request: req("/api/voice/livekit-token", { method: "POST" }),
      env: { DESK: new FakeKV() },
    });
    expect(unconfigured.status).toBe(503);
    expect((await unconfigured.json()).error).toBe("livekit_not_configured");

    const env = lkEnv();
    const res = await onRequest({
      request: req("/api/voice/livekit-token", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ roomName: "hvac-call-1", identity: "caller-1", callerName: "Mike" }),
      }),
      env,
    });
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data).toMatchObject({
      ok: true,
      url: "wss://ringzero-test.livekit.cloud",
      roomName: "hvac-call-1",
      identity: "caller-1",
    });
    expect(typeof data.token).toBe("string");
    expect(JSON.stringify(data)).not.toContain(env.LIVEKIT_API_SECRET);

    const check = await verifyLiveKitJwt(data.token, env.LIVEKIT_API_SECRET!);
    expect(check.valid).toBe(true);
  });

  it("normalizes E.164 phone numbers and converts ws/wss URLs to http/https", () => {
    expect(normalizeE164List(["(512) 555-0148", "+1-512-555-0199"])).toEqual(["+15125550148", "+15125550199"]);
    expect(normalizeE164List(["not-a-phone"])).toBeNull();
    expect(livekitHttpBase("wss://abc.livekit.cloud/")).toBe("https://abc.livekit.cloud");
    expect(livekitHttpBase("ws://localhost:7880")).toBe("http://localhost:7880");
  });
});

describe("livekit: POST /api/telephony/provision (SIP inbound trunk + dispatch rule)", () => {
  it("fails closed with 503 when LiveKit SIP credentials are unconfigured", async () => {
    const res = await onRequest({
      request: req("/api/telephony/provision", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          tenantId: "tenant_apex",
          businessName: "Apex Air & Heat",
          phoneNumbers: ["+15125550148"],
        }),
      }),
      env: { DESK: new FakeKV() },
    });
    expect(res.status).toBe(503);
    expect((await res.json()).error).toBe("livekit_sip_not_configured");
  });

  it("provisions LiveKit SIP inbound trunk + dispatch rule once per paying tenant and returns idempotent KV record on replay", async () => {
    const twirpCalls: Array<{ url: string; auth: string | null; body: Record<string, unknown> }> = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const headers = new Headers(init?.headers);
      if (url.endsWith("/twirp/livekit.SIP/CreateSIPInboundTrunk")) {
        twirpCalls.push({
          url,
          auth: headers.get("authorization"),
          body: JSON.parse(String(init?.body)) as Record<string, unknown>,
        });
        return new Response(JSON.stringify({ sip_trunk_id: "ST_inbound_001" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.endsWith("/twirp/livekit.SIP/CreateSIPDispatchRule")) {
        twirpCalls.push({
          url,
          auth: headers.get("authorization"),
          body: JSON.parse(String(init?.body)) as Record<string, unknown>,
        });
        return new Response(JSON.stringify({ sip_dispatch_rule_id: "SDR_rule_001" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ status: 1 }), { status: 200 });
    }) as typeof fetch;

    const env = lkEnv({ MIXPANEL_TOKEN: "mp_test_token_32chars" });
    // Seed an active $299/mo subscriber record in KV
    await env.DESK.put(
      "sub:id:sub_live_apex",
      JSON.stringify({
        id: "sub_live_apex",
        subscriptionId: "sub_live_apex",
        businessName: "Apex Air & Heat",
        vertical: "HVAC",
        plan: "monthly",
        status: "active",
        updatedAt: "2026-12-22T00:00:00Z",
      }),
    );

    const pending: Array<Promise<unknown>> = [];
    const first = await onRequest({
      request: req("/api/telephony/provision", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          subscriptionId: "sub_live_apex",
          phoneNumbers: ["(512) 555-0148"],
        }),
      }),
      env,
      waitUntil: (p) => pending.push(p),
    });

    expect(first.status).toBe(201);
    const firstBody = await first.json();
    expect(firstBody).toMatchObject({
      ok: true,
      idempotent: false,
      tenant: {
        tenantId: "sub_live_apex",
        subscriptionId: "sub_live_apex",
        businessName: "Apex Air & Heat",
        phoneNumbers: ["+15125550148"],
        inboundTrunkId: "ST_inbound_001",
        dispatchRuleId: "SDR_rule_001",
        roomPrefix: "ringzero-sub_live_apex-",
        agentName: "ringzero-livekit-agent",
      },
    });
    expect(twirpCalls).toHaveLength(2);
    // Verify SIP admin JWT signed with LIVEKIT_API_SECRET
    const bearerJwt = twirpCalls[0]!.auth!.replace(/^Bearer\s+/i, "");
    const verifiedSipJwt = await verifyLiveKitJwt(bearerJwt, env.LIVEKIT_API_SECRET!);
    expect(verifiedSipJwt.valid).toBe(true);
    if (verifiedSipJwt.valid) {
      expect(verifiedSipJwt.claims.sip).toEqual({ admin: true, call: true });
    }

    // Second call is idempotent from KV — zero extra LiveKit Twirp calls!
    const replay = await onRequest({
      request: req("/api/telephony/provision", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          subscriptionId: "sub_live_apex",
          phoneNumbers: ["+15125550148"],
        }),
      }),
      env,
    });
    expect(replay.status).toBe(200);
    const replayBody = await replay.json();
    expect(replayBody.idempotent).toBe(true);
    expect(replayBody.tenant.inboundTrunkId).toBe("ST_inbound_001");
    expect(twirpCalls).toHaveLength(2);

    await Promise.all(pending);
  });

  it("rejects inactive or unknown subscriptionId with 402", async () => {
    const env = lkEnv();
    const missingSub = await onRequest({
      request: req("/api/telephony/provision", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          subscriptionId: "sub_nonexistent",
          phoneNumbers: ["+15125550148"],
        }),
      }),
      env,
    });
    expect(missingSub.status).toBe(402);
    expect((await missingSub.json()).error).toBe("subscription_required");

    await env.DESK.put(
      "sub:id:sub_canceled",
      JSON.stringify({ id: "sub_canceled", businessName: "Canceled Co", status: "canceled", updatedAt: "x" }),
    );
    const canceledSub = await onRequest({
      request: req("/api/telephony/provision", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          subscriptionId: "sub_canceled",
          phoneNumbers: ["+15125550148"],
        }),
      }),
      env,
    });
    expect(canceledSub.status).toBe(402);
    expect((await canceledSub.json()).error).toBe("subscription_inactive");
  });
});

describe("render.yaml: RingZero LiveKit Agents Render Blueprint invariants", () => {
  it("declares ringzero-livekit-agent worker on plan: standard with sync: false secrets and 2027-10-15 wind-down note", () => {
    const yaml = readFileSync(new URL("../render.yaml", import.meta.url), "utf8");
    expect(yaml).toContain("type: worker");
    expect(yaml).toContain("name: ringzero-livekit-agent");
    expect(yaml).toContain("plan: standard");
    expect(yaml).toContain("rootDir: agent");
    expect(yaml).toContain("2027-10-15");
    expect(yaml).toMatch(/key:\s*TTS_PROVIDER\s*\n\s*value:\s*murf/);
    expect(yaml).toMatch(/key:\s*PRISM_MNEMOVERSE_ENABLED\s*\n\s*value:\s*"true"/);
    expect(yaml).toMatch(/key:\s*PRISM_HINDSIGHT_ENABLED\s*\n\s*value:\s*"true"/);
    expect(yaml).toMatch(/key:\s*LIVEKIT_PARTNER_INFERENCE_ENABLED\s*\n\s*value:\s*"true"/);
    expect(yaml).toMatch(/key:\s*WEBHOOK_DELIVERY_PROVIDER\s*\n\s*value:\s*native/);
    expect(yaml).toMatch(/key:\s*DD_ENABLED\s*\n\s*value:\s*"false"/);
    expect(yaml).toMatch(/key:\s*DD_SITE\s*\n\s*value:\s*datadoghq\.com/);
    expect(yaml).toMatch(/key:\s*DD_SERVICE\s*\n\s*value:\s*ringzero-livekit-agent/);
    expect(yaml).toMatch(/key:\s*DD_ENV\s*\n\s*value:\s*production/);
    for (const secretKey of [
      "LIVEKIT_URL",
      "LIVEKIT_API_KEY",
      "LIVEKIT_API_SECRET",
      "PRISM_API_KEY",
      "FIREWORKS_API_KEY",
      "MIXPANEL_TOKEN",
      "NANGO_SECRET_KEY",
      "PYAI_API_KEY",
      "DD_API_KEY",
      "SVIX_API_KEY",
      "SENTRY_DSN",
    ]) {
      expect(yaml).toMatch(new RegExp(`key:\\s*${secretKey}\\s*\\n\\s*sync:\\s*false`));
    }
  });
});
