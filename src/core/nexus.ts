// Fireworks Nexus Auto client (OpenAI-compatible chat completions, model "auto").
// Captures the served model per call from x-firerouter-served-model and usage from body.usage.

import type { Usage } from "./types.js";

export interface ChatMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

export interface LlmResult {
  content: string;
  servedModel: string;
  usage: Usage;
  ms: number;
}

export class NexusError extends Error {
  status: number;
  code: string;
  resetsAt?: number;

  constructor(message: string, opts: { status: number; code: string; resetsAt?: number }) {
    super(message);
    this.name = "NexusError";
    this.status = opts.status;
    this.code = opts.code;
    if (opts.resetsAt !== undefined) this.resetsAt = opts.resetsAt;
  }
}

export interface NexusConfig {
  apiKey: string;
  baseUrl?: string;
  model?: string;
  maxTokens?: number;
  temperature?: number;
  fetchImpl?: typeof fetch;
}

/** Served model: x-firerouter-served-model, then any x-firerouter-*, then body model / x-model. */
export function pickServedModel(headers: Headers, bodyModel?: string): string {
  const named = headers.get("x-firerouter-served-model");
  if (named) return named;
  for (const [key, value] of headers.entries()) {
    if (value && key.toLowerCase().startsWith("x-firerouter-")) return value;
  }
  return bodyModel ?? headers.get("x-model") ?? "auto";
}

function num(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

export function mapUsage(usage: unknown): Usage {
  if (!usage || typeof usage !== "object") return {};
  const u = usage as Record<string, unknown>;
  const promptTokens = num(u.prompt_tokens) ?? num(u.promptTokens);
  const completionTokens = num(u.completion_tokens) ?? num(u.completionTokens);
  const totalTokens = num(u.total_tokens) ?? num(u.totalTokens);
  const out: Usage = {};
  if (promptTokens !== undefined) out.promptTokens = promptTokens;
  if (completionTokens !== undefined) out.completionTokens = completionTokens;
  if (totalTokens !== undefined) out.totalTokens = totalTokens;
  return out;
}

export async function chatCompletion(cfg: NexusConfig, messages: ChatMessage[]): Promise<LlmResult> {
  const base = (cfg.baseUrl ?? "https://api.fireworks.ai").replace(/\/+$/, "");
  const fetchImpl = cfg.fetchImpl ?? fetch;
  const started = performance.now();

  let res: Response;
  try {
    res = await fetchImpl(base + "/inference/v1/chat/completions", {
      method: "POST",
      headers: {
        authorization: "Bearer " + cfg.apiKey,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        model: cfg.model ?? "auto",
        messages,
        temperature: cfg.temperature ?? 0,
        max_tokens: cfg.maxTokens ?? 900,
      }),
    });
  } catch (err) {
    throw new NexusError(
      "could not reach Fireworks: " + (err instanceof Error ? err.message : String(err)),
      { status: 0, code: "network_error" },
    );
  }

  if (!res.ok) {
    let code = "http_" + res.status;
    let message = "Fireworks request failed with HTTP " + res.status;
    let resetsAt: number | undefined;
    try {
      const parsed = (await res.json()) as { error?: { code?: unknown; message?: unknown; resets_at?: unknown } };
      const e = parsed && typeof parsed === "object" ? parsed.error : undefined;
      if (e && typeof e === "object") {
        if (typeof e.code === "string" && e.code.length > 0) code = e.code;
        if (typeof e.resets_at === "number") resetsAt = e.resets_at;
        if (typeof e.message === "string" && e.message.length > 0) message = e.message;
      }
    } catch {
      // keep the HTTP-level defaults
    }
    throw new NexusError(message, {
      status: res.status,
      code,
      ...(resetsAt !== undefined ? { resetsAt } : {}),
    });
  }

  let body: {
    model?: unknown;
    choices?: Array<{ message?: { content?: unknown } }>;
    usage?: unknown;
  };
  try {
    body = (await res.json()) as typeof body;
  } catch {
    throw new NexusError("Fireworks returned a non-JSON body", { status: res.status, code: "bad_json" });
  }

  const content = body.choices?.[0]?.message?.content;
  const ms = Math.round(performance.now() - started);
  if (typeof content !== "string" || content.trim().length === 0) {
    throw new NexusError("Fireworks returned no message content", { status: res.status, code: "empty_content" });
  }

  return {
    content,
    servedModel: pickServedModel(res.headers, typeof body.model === "string" ? body.model : undefined),
    usage: mapUsage(body.usage),
    ms,
  };
}
