import { describe, expect, it } from "vitest";
import { chatCompletion, mapUsage, NexusError, pickServedModel } from "../src/core/nexus.js";

function fakeFetch(handler: (url: string, init: RequestInit) => Response): { fetchImpl: typeof fetch; calls: Array<{ url: string; init: RequestInit }> } {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, init: init ?? {} });
    return handler(url, init ?? {});
  }) as typeof fetch;
  return { fetchImpl, calls };
}

describe("nexus: pickServedModel", () => {
  it("prefers x-firerouter-served-model, then other x-firerouter-*, then body/x-model", () => {
    expect(pickServedModel(new Headers({ "x-firerouter-served-model": "deepseek-v4p1-flash-1214-ultrafast" }), "auto")).toBe("deepseek-v4p1-flash-1214-ultrafast");
    expect(pickServedModel(new Headers({ "x-firerouter-model": "kimi-k3" }), "auto")).toBe("kimi-k3");
    expect(pickServedModel(new Headers({ "x-model": "x-model-name" }), undefined)).toBe("x-model-name");
    expect(pickServedModel(new Headers(), "auto")).toBe("auto");
  });
});

describe("nexus: mapUsage", () => {
  it("maps snake_case and camelCase usage fields", () => {
    expect(mapUsage({ prompt_tokens: 330, completion_tokens: 82, total_tokens: 412 })).toEqual({
      promptTokens: 330,
      completionTokens: 82,
      totalTokens: 412,
    });
    expect(mapUsage({ promptTokens: 10, completionTokens: 5 })).toEqual({ promptTokens: 10, completionTokens: 5 });
    expect(mapUsage(null)).toEqual({});
  });
});

describe("nexus: chatCompletion", () => {
  it("calls Fireworks model auto and captures served model + usage", async () => {
    const { fetchImpl, calls } = fakeFetch(() =>
      new Response(
        JSON.stringify({
          model: "auto",
          choices: [{ message: { content: '{"speech":"hi"}' } }],
          usage: { prompt_tokens: 330, completion_tokens: 82, total_tokens: 412 },
        }),
        {
          status: 200,
          headers: { "content-type": "application/json", "x-firerouter-served-model": "deepseek-v4p1-flash-1214-ultrafast" },
        },
      ),
    );
    const res = await chatCompletion(
      { apiKey: "fw-test", fetchImpl, maxTokens: 900 },
      [{ role: "user", content: "My AC is out" }],
    );
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("https://api.fireworks.ai/inference/v1/chat/completions");
    const headers = calls[0]!.init.headers as Record<string, string>;
    expect(headers.authorization).toBe("Bearer fw-test");
    const body = JSON.parse(String(calls[0]!.init.body)) as { model: string; max_tokens: number; temperature: number };
    expect(body.model).toBe("auto");
    expect(body.max_tokens).toBe(900);
    expect(body.temperature).toBe(0);
    expect(res.content).toBe('{"speech":"hi"}');
    expect(res.servedModel).toBe("deepseek-v4p1-flash-1214-ultrafast");
    expect(res.usage).toEqual({ promptTokens: 330, completionTokens: 82, totalTokens: 412 });
    expect(res.ms).toBeGreaterThanOrEqual(0);
  });

  it("throws NexusError with status, code and resetsAt on a 429 usage cap", async () => {
    const { fetchImpl } = fakeFetch(() =>
      new Response(
        JSON.stringify({
          error: {
            type: "usage_limit_reached",
            code: "usage_limit_reached",
            message: "Your Nexus plan's rolling 5-hour usage cap has been reached.",
            resets_at: 1797432358,
          },
        }),
        { status: 429, headers: { "content-type": "application/json" } },
      ),
    );
    await expect(chatCompletion({ apiKey: "fw-test", fetchImpl }, [{ role: "user", content: "hi" }])).rejects.toMatchObject({
      name: "NexusError",
      status: 429,
      code: "usage_limit_reached",
      resetsAt: 1797432358,
    });
    try {
      await chatCompletion({ apiKey: "fw-test", fetchImpl }, [{ role: "user", content: "hi" }]);
    } catch (err) {
      expect(err).toBeInstanceOf(NexusError);
    }
  });

  it("throws empty_content when the model returns no content", async () => {
    const { fetchImpl } = fakeFetch(() =>
      new Response(JSON.stringify({ choices: [{ message: { content: null } }] }), { status: 200 }),
    );
    await expect(chatCompletion({ apiKey: "fw-test", fetchImpl }, [{ role: "user", content: "hi" }])).rejects.toMatchObject({
      code: "empty_content",
    });
  });
});
