import type {
  ApiError,
  BillingPlanId,
  BillingPlansResponse,
  CheckoutResponse,
  Health,
  StateResponse,
  SttResponse,
  SttTokenResponse,
  TurnResponse,
} from "./types";

async function parseJson<T>(res: Response): Promise<T | null> {
  try {
    return (await res.json()) as T;
  } catch {
    return null;
  }
}

export class ApiCallError extends Error {
  info: ApiError;

  constructor(info: ApiError) {
    super(info.message ?? info.error);
    this.name = "ApiCallError";
    this.info = info;
  }
}

export async function fetchHealth(): Promise<Health | null> {
  try {
    const res = await fetch("/api/health");
    if (!res.ok) return null;
    return (await res.json()) as Health;
  } catch {
    return null;
  }
}

export async function fetchState(): Promise<StateResponse | null> {
  try {
    const res = await fetch("/api/state");
    if (!res.ok) return null;
    const data = (await res.json()) as StateResponse;
    return data && data.ok ? data : null;
  } catch {
    return null;
  }
}

export async function postTurn(transcript: string, sttMs?: number): Promise<TurnResponse> {
  let res: Response;
  try {
    res = await fetch("/api/turn", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ transcript, ...(sttMs !== undefined ? { sttMs } : {}) }),
    });
  } catch {
    throw new ApiCallError({ error: "network_error", message: "Could not reach /api/turn — check your connection." });
  }
  const data = await parseJson<TurnResponse | ApiError>(res);
  if (!res.ok || !data || !("call" in data)) {
    const info: ApiError =
      data && "error" in data
        ? data
        : { error: "http_" + res.status, message: "Request failed (HTTP " + res.status + ")" };
    throw new ApiCallError({ ...info, status: res.status });
  }
  return data;
}

export async function fetchSttToken(): Promise<SttTokenResponse> {
  let res: Response;
  try {
    res = await fetch("/api/stt/token", { method: "POST" });
  } catch {
    throw new ApiCallError({ error: "network_error", message: "Could not reach /api/stt/token" });
  }
  const data = await parseJson<SttTokenResponse | ApiError>(res);
  if (!res.ok || !data || !("token" in data) || typeof data.token !== "string") {
    const info: ApiError =
      data && "error" in data
        ? data
        : { error: "http_" + res.status, message: "Token request failed (HTTP " + res.status + ")" };
    throw new ApiCallError({ ...info, status: res.status });
  }
  return data;
}

export async function postStt(blob: Blob): Promise<SttResponse> {
  let res: Response;
  try {
    res = await fetch("/api/stt", {
      method: "POST",
      headers: { "content-type": blob.type || "audio/webm" },
      body: blob,
    });
  } catch {
    throw new ApiCallError({ error: "network_error", message: "Could not reach /api/stt — check your connection." });
  }
  const data = await parseJson<SttResponse | ApiError>(res);
  if (!res.ok || !data || !("text" in data)) {
    const info: ApiError =
      data && "error" in data
        ? data
        : { error: "http_" + res.status, message: "Transcription failed (HTTP " + res.status + ")" };
    throw new ApiCallError({ ...info, status: res.status });
  }
  return data;
}

export async function fetchBillingPlans(): Promise<BillingPlansResponse | null> {
  try {
    const res = await fetch("/api/billing/plans");
    if (!res.ok) return null;
    const data = (await res.json()) as BillingPlansResponse;
    return data && data.ok ? data : null;
  } catch {
    return null;
  }
}

export async function createBillingCheckout(payload: {
  plan: BillingPlanId;
  businessName: string;
  vertical: string;
  email?: string;
  phone?: string;
}): Promise<CheckoutResponse> {
  let res: Response;
  try {
    res = await fetch("/api/billing/checkout", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    });
  } catch {
    throw new ApiCallError({ error: "network_error", message: "Could not reach /api/billing/checkout — check your connection." });
  }
  const data = await parseJson<CheckoutResponse | ApiError>(res);
  if (!res.ok || !data || !("url" in data) || typeof data.url !== "string") {
    const info: ApiError =
      data && "error" in data
        ? data
        : { error: "http_" + res.status, message: "Checkout could not be opened (HTTP " + res.status + ")" };
    throw new ApiCallError({ ...info, status: res.status });
  }
  return data;
}

export function trackClientEvent(
  event: "checkout_modal_opened" | "demo_call_started",
  meta?: { source?: string; plan?: string },
): void {
  void fetch("/api/events", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ event, ...meta }),
    keepalive: true,
  }).catch(() => undefined);
}
