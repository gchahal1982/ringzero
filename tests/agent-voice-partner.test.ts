import { afterEach, describe, expect, it } from "vitest";
import { loadAgentConfig, readinessSummary } from "../agent/src/config.js";
import {
  buildPartnerInferencePlan,
  completeViaLiveKitPartner,
  LIVEKIT_PARTNER_POOLS,
  mintLiveKitInferenceJwt,
  resolvePartnerPoolId,
} from "../agent/src/partner-inference.js";
import { handleLiveKitVoiceTurn } from "../agent/src/pipeline.js";
import { synthesizeViaPrism, transcribeViaPrism } from "../agent/src/prism-voice.js";
import { onRequest } from "../src/api/router.js";
import { makeWav } from "./helpers.js";

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

function baseAgentEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return {
    LIVEKIT_URL: "wss://ringzero-test.livekit.cloud",
    LIVEKIT_API_KEY: "APIkeyTest12345",
    LIVEKIT_API_SECRET: "super-secret-livekit-hmac-signing-key-32bytes",
    PRISM_API_KEY: "prism-test-only",
    PRISM_BASE_URL: "https://prism.auraone.ai",
    RINGZERO_API_URL: "https://ringzero.auraone.ai",
    ...extra,
  };
}

describe("ringzero router: TTS_PROVIDER=murf & STT_PROVIDER=deepgram env toggles", () => {
  it("reports voiceProviders in /api/health and routes /api/stt & /api/turn through Prism voice lanes with fallback", async () => {
    const calls: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      calls.push(url);
      if (url.endsWith("/v1/voice/transcribe")) {
        return new Response(JSON.stringify({ provider: "deepgram", text: "Water heater is leaking", duration: 1.5 }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.includes("/inference/v1/chat/completions")) {
        return new Response(
          JSON.stringify({
            model: "auto",
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    speech: "We can dispatch a technician at 2 PM today.",
                    intent: "book",
                    book: { slot: "2:00 PM – 4:00 PM" },
                    caller_name: "Jamie",
                    phone: null,
                  }),
                },
              },
            ],
            usage: { total_tokens: 120 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.endsWith("/v1/voice/tts")) {
        return new Response(makeWav(1.0) as unknown as BodyInit, {
          status: 200,
          headers: { "content-type": "audio/wav" },
        });
      }
      throw new Error("unexpected url: " + url);
    }) as typeof fetch;

    const env = {
      FIREWORKS_API_KEY: "fw-test",
      PRISM_API_KEY: "prism-test",
      TTS_PROVIDER: "murf",
      STT_PROVIDER: "deepgram",
    };

    const healthRes = await onRequest({
      request: new Request("https://ringzero.auraone.ai/api/health"),
      env,
    });
    const health = await healthRes.json();
    expect(health.voice).toBe("murf/GEN3");
    expect(health.voiceProviders).toEqual({
      tts: "murf",
      stt: "deepgram",
      sttModel: "nova-3",
      fallback: "cartesia",
    });

    const sttRes = await onRequest({
      request: new Request("https://ringzero.auraone.ai/api/stt", {
        method: "POST",
        headers: { "content-type": "audio/wav" },
        body: makeWav(1.0) as unknown as BodyInit,
      }),
      env,
    });
    expect(sttRes.status).toBe(200);
    expect(await sttRes.json()).toMatchObject({
      ok: true,
      text: "Water heater is leaking",
      provider: "deepgram",
      fallbackUsed: false,
    });

    const turnRes = await onRequest({
      request: new Request("https://ringzero.auraone.ai/api/turn", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ transcript: "Water heater is leaking" }),
      }),
      env,
    });
    expect(turnRes.status).toBe(200);
    expect(calls).toContain("https://prism.auraone.ai/v1/voice/transcribe");
    expect(calls).toContain("https://prism.auraone.ai/v1/voice/tts");
  });
});

describe("ringzero agent: Prism Murf/Deepgram & LiveKit 7 x $1,000 Partner Inference Pools (Task 1.9)", () => {
  it("models all 7 x $1,000 partner pools ($7,000 total) and enforces 2027-11-05 reminder & 2027-11-18 cutoff", () => {
    expect(LIVEKIT_PARTNER_POOLS).toHaveLength(7);
    expect(LIVEKIT_PARTNER_POOLS.reduce((s, p) => s + p.grantUsd, 0)).toBe(7000);
    expect(resolvePartnerPoolId("deepgram/nova-3")).toBe("lk-pool-deepgram");
    expect(resolvePartnerPoolId("cartesia/sonic-3")).toBe("lk-pool-cartesia");
    expect(resolvePartnerPoolId("openai/gpt-4.1-mini")).toBe("lk-pool-openai");

    const cfg = loadAgentConfig(
      baseAgentEnv({
        LIVEKIT_PARTNER_INFERENCE_ENABLED: "true",
        LIVEKIT_INFERENCE_STT_MODEL: "deepgram/nova-3",
        LIVEKIT_INFERENCE_TTS_MODEL: "cartesia/sonic-3",
        LIVEKIT_INFERENCE_LLM_MODEL: "openai/gpt-4.1-mini",
      }),
    );

    const activePlan = buildPartnerInferencePlan(cfg.partnerInference, new Date("2026-12-22T18:00:00Z"));
    expect(activePlan.active).toBe(true);
    expect(activePlan.preferPrismFirst).toBe(true);
    expect(activePlan.matchedPools).toEqual(["lk-pool-deepgram", "lk-pool-cartesia", "lk-pool-openai"]);
    expect(activePlan.downgradeReminderDue).toBe(false);
    expect(activePlan.fallbackTarget).toBe("prism");

    const reminderPlan = buildPartnerInferencePlan(cfg.partnerInference, new Date("2027-11-06T00:00:00Z"));
    expect(reminderPlan.active).toBe(true);
    expect(reminderPlan.downgradeReminderDue).toBe(true);

    // Automatically disables partner inference at pre-expiry cutoff (2027-11-18 UTC) before 2027-11-20 cliff
    const cutoffPlan = buildPartnerInferencePlan(cfg.partnerInference, new Date("2027-11-18T00:00:01Z"));
    expect(cutoffPlan.active).toBe(false);
    expect(cutoffPlan.reason).toBe("pre_expiry_cutoff_reached");

    const summary = readinessSummary(
      baseAgentEnv({
        TTS_PROVIDER: "murf",
        STT_PROVIDER: "deepgram",
        LIVEKIT_PARTNER_INFERENCE_ENABLED: "true",
        LIVEKIT_INFERENCE_STT_MODEL: "deepgram/nova-3",
      }),
    );
    expect(summary.ttsProvider).toBe("murf");
    expect(summary.sttProvider).toBe("deepgram");
    expect(JSON.stringify(summary)).not.toContain("super-secret");
  });

  it("supports Prism Murf -> Fish Audio (s3-pro) -> Cartesia TTS waterfall & Deepgram STT fallback in agent/src/prism-voice.ts", async () => {
    const cfg = loadAgentConfig(baseAgentEnv({ TTS_PROVIDER: "murf", STT_PROVIDER: "deepgram" }));
    const calls: Array<{ url: string; provider?: unknown; model?: unknown }> = [];
    const fakeFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      let body: Record<string, unknown> = {};
      if (typeof init?.body === "string") {
        body = JSON.parse(init.body) as Record<string, unknown>;
      }
      calls.push({
        url,
        ...(body.provider ? { provider: body.provider } : {}),
        ...(body.model ? { model: body.model } : {}),
      });
      if (url.endsWith("/v1/voice/transcribe")) {
        return new Response(JSON.stringify({ error: "deepgram_key_pending" }), { status: 503 });
      }
      if (url.endsWith("/v1/voice/cartesia/stt")) {
        return new Response(JSON.stringify({ text: "Furnace making noise", duration: 1.3 }), { status: 200 });
      }
      if (url.endsWith("/v1/voice/tts")) {
        return new Response(JSON.stringify({ error: "upstream_unavailable" }), { status: 503 });
      }
      if (url.endsWith("/v1/voice/cartesia/tts/bytes")) {
        return new Response(makeWav(1.0) as unknown as BodyInit, {
          status: 200,
          headers: { "content-type": "audio/wav" },
        });
      }
      throw new Error("unexpected url: " + url);
    }) as typeof fetch;

    const sttRes = await transcribeViaPrism(cfg, makeWav(1.0), "audio/wav", "caller.wav", fakeFetch);
    expect(sttRes.provider).toBe("cartesia");
    expect(sttRes.fallbackUsed).toBe(true);
    expect(sttRes.text).toBe("Furnace making noise");

    const ttsRes = await synthesizeViaPrism(cfg, "We can send a tech today.", fakeFetch);
    expect(ttsRes.provider).toBe("cartesia");
    expect(ttsRes.fallbackUsed).toBe(true);
    expect(ttsRes.wav.byteLength).toBeGreaterThan(44);

    expect(calls).toEqual([
      { url: "https://prism.auraone.ai/v1/voice/transcribe" },
      { url: "https://prism.auraone.ai/v1/voice/cartesia/stt" },
      { url: "https://prism.auraone.ai/v1/voice/tts", provider: "murf", model: "GEN3" },
      { url: "https://prism.auraone.ai/v1/voice/tts", provider: "fish-audio", model: "s3-pro" },
      { url: "https://prism.auraone.ai/v1/voice/cartesia/tts/bytes" },
    ]);

    // When Murf returns 503 and Fish Audio succeeds, agent returns fish-audio with fallbackUsed=true
    const fishCfg = loadAgentConfig(baseAgentEnv({ TTS_PROVIDER: "murf", FISH_AUDIO_VOICE_ID: "fish_voice_1" }));
    const fishOnlyFetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      if (body.provider === "murf") return new Response("murf down", { status: 503 });
      expect(body.provider).toBe("fish-audio");
      expect(body.model).toBe("s3-pro");
      expect(body.voice_id).toBe("fish_voice_1");
      return new Response(makeWav(1.0) as unknown as BodyInit, {
        status: 200,
        headers: { "content-type": "audio/wav", "x-prism-voice-provider": "fish-audio" },
      });
    }) as typeof fetch;

    const fishRes = await synthesizeViaPrism(fishCfg, "Fish fallback test.", fishOnlyFetch);
    expect(fishRes.provider).toBe("fish-audio");
    expect(fishRes.fallbackUsed).toBe(true);
  });

  it("executes LiveKit partner inference pools with Prism fallback and mints valid HS256 inference JWTs", async () => {
    const jwt = mintLiveKitInferenceJwt({
      apiKey: "APIkeyTest12345",
      apiSecret: "super-secret-livekit-hmac-signing-key-32bytes",
      nowSec: 1_800_000_000,
    });
    expect(jwt.split(".")).toHaveLength(3);

    // Partner primary mode (preferPrismFirst=false): calls LiveKit partner gateway, falls back to Prism on gateway error
    const cfg = loadAgentConfig(
      baseAgentEnv({
        LIVEKIT_PARTNER_INFERENCE_ENABLED: "true",
        LIVEKIT_INFERENCE_PREFER_PRISM_FIRST: "false",
        LIVEKIT_INFERENCE_STT_MODEL: "deepgram/nova-3",
        LIVEKIT_INFERENCE_TTS_MODEL: "cartesia/sonic-3",
        LIVEKIT_INFERENCE_LLM_MODEL: "openai/gpt-4.1-mini",
      }),
    );

    const seen: string[] = [];
    const fetchImpl = (async (input: RequestInfo | URL) => {
      const url = String(input);
      seen.push(url);
      if (url.endsWith("/audio/transcriptions")) {
        return new Response(JSON.stringify({ text: "Book me at 4 PM" }), { status: 200 });
      }
      if (url.endsWith("/api/turn")) {
        return new Response(
          JSON.stringify({
            ok: true,
            call: { reply: "Booked for 4 PM!", outcome: "booked", booking: null },
            audio: null,
          }),
          { status: 200 },
        );
      }
      if (url.endsWith("/audio/speech")) {
        // Simulate partner TTS pool exhausted -> must fall back seamlessly to Prism Cartesia!
        return new Response(JSON.stringify({ error: "pool_exhausted" }), { status: 402 });
      }
      if (url.endsWith("/v1/voice/cartesia/tts/bytes")) {
        return new Response(makeWav(0.8) as unknown as BodyInit, {
          status: 200,
          headers: { "content-type": "audio/wav" },
        });
      }
      if (url.endsWith("/chat/completions")) {
        return new Response(
          JSON.stringify({ choices: [{ message: { content: "LiveKit partner LLM reply" } }] }),
          { status: 200 },
        );
      }
      throw new Error("unexpected url: " + url);
    }) as typeof fetch;

    const turn = await handleLiveKitVoiceTurn(
      cfg,
      { roomName: "ringzero-call-1", participantIdentity: "caller-1" },
      makeWav(1.0),
      "audio/wav",
      fetchImpl,
      new Date("2026-12-22T18:00:00Z"),
    );

    expect(turn.transcript).toBe("Book me at 4 PM");
    expect(turn.sttRoute).toBe("livekit-partner:deepgram/nova-3");
    expect(turn.ttsRoute).toBe("prism:cartesia:fallback");
    expect(turn.ttsWav.byteLength).toBeGreaterThan(44);
    expect(seen).toEqual([
      "https://agent-gateway.livekit.cloud/v1/audio/transcriptions",
      "https://ringzero.auraone.ai/api/turn",
      "https://agent-gateway.livekit.cloud/v1/audio/speech",
      "https://prism.auraone.ai/v1/voice/cartesia/tts/bytes",
    ]);

    const llmOut = await completeViaLiveKitPartner({
      baseUrl: cfg.partnerInference.baseUrl,
      apiKey: cfg.livekitApiKey,
      apiSecret: cfg.livekitApiSecret,
      model: "openai/gpt-4.1-mini",
      messages: [{ role: "user", content: "Hello" }],
      fetchImpl,
    });
    expect(llmOut.text).toBe("LiveKit partner LLM reply");
    expect(llmOut.poolId).toBe("lk-pool-openai");
  });
});
